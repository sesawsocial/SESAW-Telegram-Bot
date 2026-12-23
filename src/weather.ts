export interface WeatherScope {
  kind: "all" | "province" | "municipality" | "union";
  code?: string;
  municipality?: string;
  unionName?: string;
}

interface ForecastPoint {
  forecast_time: string;
  temperature?: number | null;
  weather?: string | null;
  icon?: string | null;
  forecast_status?: string | null;
}
interface WeatherDocument {
  generated_at?: string;
  municipalities: { municipality_id: number; forecasts: ForecastPoint[] }[];
}
interface TerritoryDocument {
  municipalities: {
    municipality_id: number;
    municipality_name: string;
    province_code: string;
    province_name?: string;
    unione?: string | null;
  }[];
}
interface WeatherGroup {
  label: string;
  icon: string;
  places: string[];
}

const BASE_URL = "https://sesaw-dati-pubblici.pages.dev";
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { weather: WeatherDocument; territory: TerritoryDocument; expiresAt: number } | null = null;
let loading: Promise<{ weather: WeatherDocument; territory: TerritoryDocument }> | null = null;

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Errore lettura dati meteo: HTTP ${response.status}`);
  return await response.json() as T;
}

async function getData() {
  if (cache && cache.expiresAt > Date.now()) return cache;
  if (!loading) {
    loading = (async () => {
      const [weather, territory] = await Promise.all([
        fetchJson<WeatherDocument>(`${BASE_URL}/meteo.json`),
        fetchJson<TerritoryDocument>(`${BASE_URL}/territorio.json`)
      ]);
      if (!Array.isArray(weather.municipalities) || !Array.isArray(territory.municipalities)) {
        throw new Error("Formato dei dati meteo o territoriali non valido.");
      }
      return { weather, territory };
    })();
  }
  try {
    const data = await loading;
    cache = { ...data, expiresAt: Date.now() + CACHE_TTL_MS };
    return cache;
  } finally {
    loading = null;
  }
}

function classifyWeather(value: string | null | undefined): { key: string; label: string; icon: string } {
  const text = (value ?? "").toLocaleLowerCase("it");
  if (/neve|nevicat|fiocc/.test(text)) return { key: "snow", label: "Neve", icon: "❄️" };
  if (/tempor|temporales|fulmin/.test(text)) return { key: "storm", label: "Temporali", icon: "⛈️" };
  if (/piogg|rovesc|acquazz/.test(text)) return { key: "rain", label: "Pioggia", icon: "🌧️" };
  if (/nebbia|foschia/.test(text)) return { key: "fog", label: "Nebbia e foschia", icon: "🌫️" };
  if (/sereno|sole|limpid/.test(text)) return { key: "clear", label: "Sereno o poco nuvoloso", icon: "☀️" };
  if (/nuvol|coperto|nubi/.test(text)) return { key: "cloud", label: "Nuvoloso", icon: "☁️" };
  return { key: "variable", label: "Condizioni variabili", icon: "🌤️" };
}

function formatTemperature(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value)}°` : "n.d.";
}

function formatUpdate(value: string | undefined): string {
  if (!value) return "non disponibile";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "non disponibile";
  return new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", dateStyle: "short", timeStyle: "short"
  }).format(date);
}

export async function buildWeatherSummary(scope: WeatherScope): Promise<string> {
  const { weather, territory } = await getData();
  const territoryRows = territory.municipalities.filter((item) => {
    if (scope.kind === "province") return item.province_code.toUpperCase() === scope.code;
    if (scope.kind === "municipality") {
      return item.municipality_name.toLocaleLowerCase("it") === (scope.municipality ?? "").toLocaleLowerCase("it");
    }
    if (scope.kind === "union") {
      return (item.unione ?? "").toLocaleLowerCase("it") === (scope.unionName ?? "").toLocaleLowerCase("it");
    }
    return true;
  });
  const weatherById = new Map(weather.municipalities.map((item) => [item.municipality_id, item]));
  const now = Date.now();
  const groups = new Map<string, WeatherGroup>();
  let withoutForecast = 0;

  for (const municipality of territoryRows) {
    const record = weatherById.get(municipality.municipality_id);
    const candidates = (record?.forecasts ?? []).filter((item) =>
      item.forecast_status === "ok" && Number.isFinite(new Date(item.forecast_time).getTime())
    );
    if (!candidates.length) { withoutForecast += 1; continue; }
    const future = candidates.filter((item) => new Date(item.forecast_time).getTime() >= now);
    const current = future.length
      ? future.reduce((best, item) => new Date(item.forecast_time).getTime() < new Date(best.forecast_time).getTime() ? item : best)
      : candidates.reduce((best, item) => new Date(item.forecast_time).getTime() > new Date(best.forecast_time).getTime() ? item : best);
    const category = classifyWeather(current.weather);
    if (!groups.has(category.key)) groups.set(category.key, { label: category.label, icon: category.icon, places: [] });
    groups.get(category.key)!.places.push(`${municipality.municipality_name} (${formatTemperature(current.temperature)})`);
  }

  const title = scope.kind === "province" ? `Provincia di ${territoryRows[0]?.province_name ?? scope.code}`
    : scope.kind === "municipality" ? scope.municipality ?? "Comune"
    : scope.kind === "union" ? scope.unionName ?? "Unione"
    : "Emilia-Romagna";
  if (!territoryRows.length) return `Non trovo Comuni associati a ${title} nei dati territoriali SESAW.`;
  if (!groups.size) return `Al momento non sono disponibili previsioni meteo utilizzabili per ${title}.`;

  const lines = [`🌦️ METEO — ${title}`, "Prossima previsione disponibile per Comune:", ""];
  for (const group of groups.values()) {
    const places = group.places.sort((a, b) => a.localeCompare(b, "it"));
    const shown = places.slice(0, 18);
    lines.push(`${group.icon} ${group.label}`);
    lines.push(shown.join(" · ") + (places.length > shown.length ? ` · e altri ${places.length - shown.length}` : ""));
    lines.push("");
  }
  if (withoutForecast) lines.push(`Previsioni non disponibili per ${withoutForecast} Comuni.`);
  lines.push(`Dati SESAW aggiornati: ${formatUpdate(weather.generated_at)}`);
  lines.push("Riepilogo ottenuto raggruppando le previsioni dei singoli Comuni.");
  return lines.join("\n").trim();
}
