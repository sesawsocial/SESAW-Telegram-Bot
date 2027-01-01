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
  weather_description?: string | null;
  precipitation_amount?: number | null;
  precipitation_probability?: number | null;
  wind_speed?: number | null;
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

export type RainIntensity = "weak" | "moderate" | "strong";

export function detectRainIntensity(value: string): RainIntensity | null {
  const text = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("it");
  if (/debole|leggera|leggero|piovigg|drizzle|light rain/.test(text)) return "weak";
  if (/moderata|moderato|moderate/.test(text)) return "moderate";
  if (/forte|intensa|intenso|heavy|torrential/.test(text)) return "strong";
  return null;
}

function formatForecastTime(value: string): string {
  const date = new Date(value);
  return new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" }).format(date);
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

export type WeatherPhenomenon = "snow" | "rain" | "storm" | "fog" | "wind" | "frost";

export function detectWeatherPhenomenon(value: string): WeatherPhenomenon | null {
  const text = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("it");
  if (/\b(neve|nevica|nevicare|nevichera|nevicata|nevicate|nevischio|fiocchi)\b/.test(text)) return "snow";
  if (/\b(temporale|temporali|temporalesco|temporalesca|fulmini|tuoni)\b/.test(text)) return "storm";
  if (/\b(pioggia|piove|piovera|piovere|piovendo|pioviggine|pioviggina|piogge|piovoso|piovosa|rovesci|acquazzoni|precipitazioni|pioviggine|drizzle|rain|shower)\b/.test(text)) return "rain";
  if (/\b(nebbia|nebbioso|nebbiosa|foschia|mist|fog)\b/.test(text)) return "fog";
  if (/\b(vento|ventoso|ventosa|raffiche|raffica|burrasca)\b/.test(text)) return "wind";
  if (/\b(gelo|gelate|gelata|ghiaccio|ghiacciate|sotto zero)\b/.test(text)) return "frost";
  return null;
}

function classifyWeather(value: string | null | undefined, icon?: string | null): { key: string; label: string; icon: string } {
  const text = (value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("it");
  const code = (icon ?? "").slice(0, 2);
  if (code === "13" || /neve|nevicat|nevisch|snow|sleet/.test(text)) return { key: "snow", label: "Neve", icon: "❄️" };
  if (code === "11" || /tempor|thunder|fulmin/.test(text)) return { key: "storm", label: "Temporali", icon: "⛈️" };
  if (["09", "10"].includes(code) || /piogg|piov|rovesc|acquazz|drizzle|rain|shower/.test(text)) return { key: "rain", label: "Pioggia", icon: "🌧️" };
  if (code === "50" || /nebbia|foschia|mist|fog/.test(text)) return { key: "fog", label: "Nebbia e foschia", icon: "🌫️" };
  if (/sereno|sole|limpid|clear sky/.test(text)) return { key: "clear", label: "Sereno o poco nuvoloso", icon: "☀️" };
  if (/nuvol|coperto|nubi|cloud/.test(text)) return { key: "cloud", label: "Nuvoloso", icon: "☁️" };
  return { key: "variable", label: "Condizioni variabili", icon: "🌤️" };
}

function matchesPhenomenon(forecast: ForecastPoint, phenomenon: WeatherPhenomenon): boolean {
  const category = classifyWeather(forecast.weather, forecast.icon);
  if (phenomenon === "frost") return typeof forecast.temperature === "number" && forecast.temperature <= 0;
  if (phenomenon === "wind") return /vento|ventos|raffich|burrasc|wind/.test((forecast.weather ?? "").toLocaleLowerCase("it"));
  return category.key === phenomenon;
}

function getNextForecast(forecasts: ForecastPoint[], now: number): ForecastPoint | null {
  const candidates = forecasts.filter((item) =>
    item.forecast_status === "ok" && Number.isFinite(new Date(item.forecast_time).getTime())
  );
  if (!candidates.length) return null;
  const future = candidates.filter((item) => new Date(item.forecast_time).getTime() >= now);
  return future.length
    ? future.reduce((best, item) => new Date(item.forecast_time).getTime() < new Date(best.forecast_time).getTime() ? item : best)
    : candidates.reduce((best, item) => new Date(item.forecast_time).getTime() > new Date(best.forecast_time).getTime() ? item : best);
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


function getLocalDateKey(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

export async function buildWeatherDaySummary(scope: WeatherScope, dayOffset = 1): Promise<string> {
  const { weather, territory } = await getData();
  const today = getLocalDateKey(new Date());
  const [year, month, day] = today.split("-").map(Number);
  const targetDate = new Date(Date.UTC(year, month - 1, day + dayOffset));
  const targetKey = targetDate.toISOString().slice(0, 10);
  const dateLabel = new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", weekday: "long", day: "numeric", month: "long"
  }).format(new Date(targetKey + "T12:00:00Z"));

  const rows = territory.municipalities.filter((item) => {
    if (scope.kind === "province") return item.province_code.toUpperCase() === scope.code;
    if (scope.kind === "municipality") return item.municipality_name.toLocaleLowerCase("it") === (scope.municipality ?? "").toLocaleLowerCase("it");
    if (scope.kind === "union") return (item.unione ?? "").toLocaleLowerCase("it") === (scope.unionName ?? "").toLocaleLowerCase("it");
    return true;
  });
  const title = scope.kind === "province" ? "Provincia di " + (rows[0]?.province_name ?? scope.code)
    : scope.kind === "municipality" ? scope.municipality ?? "Comune"
    : scope.kind === "union" ? scope.unionName ?? "Unione"
    : "Emilia-Romagna";
  if (!rows.length) return "Non trovo Comuni associati a " + title + " nei dati territoriali SESAW.";

  const weatherById = new Map(weather.municipalities.map((item) => [item.municipality_id, item]));
  const groups = new Map<string, { label: string; icon: string; places: string[] }>();
  let withoutForecast = 0;
  for (const municipality of rows) {
    const candidates = (weatherById.get(municipality.municipality_id)?.forecasts ?? [])
      .filter((item) => item.forecast_status === "ok" && Number.isFinite(new Date(item.forecast_time).getTime()))
      .filter((item) => getLocalDateKey(item.forecast_time) === targetKey);
    if (!candidates.length) { withoutForecast += 1; continue; }
    const localHour = (value: string) => Number(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Rome", hour: "2-digit", hourCycle: "h23"
    }).format(new Date(value)));
    const selected = candidates.reduce((best, item) =>
      Math.abs(localHour(item.forecast_time) - 12) <
      Math.abs(localHour(best.forecast_time) - 12) ? item : best
    );
    const category = classifyWeather(selected.weather, selected.icon);
    if (!groups.has(category.key)) groups.set(category.key, { label: category.label, icon: category.icon, places: [] });
    groups.get(category.key)!.places.push(municipality.municipality_name + " (" +
      formatTemperature(selected.temperature) + ", " + formatForecastTime(selected.forecast_time) + ")");
  }

  if (!groups.size) return "🌦️ PREVISIONI METEO — " + title + "\n" + dateLabel +
    "\n\nLe previsioni per questa giornata non sono ancora disponibili nei dati SESAW.\n\nDati SESAW aggiornati: " +
    formatUpdate(weather.generated_at);
  const lines = ["🌦️ PREVISIONI METEO — " + title, dateLabel,
    "Previsione indicativa intorno alle ore centrali della giornata:", ""];
  for (const group of groups.values()) {
    const places = group.places.sort((a, b) => a.localeCompare(b, "it"));
    const shown = places.slice(0, scope.kind === "all" ? 12 : 20);
    lines.push(group.icon + " " + group.label);
    lines.push(shown.join(" · ") + (places.length > shown.length ? " · e altri " + (places.length - shown.length) : ""));
    lines.push("");
  }
  if (withoutForecast) lines.push("Previsioni non disponibili per " + withoutForecast + " Comuni.");
  lines.push("Dati SESAW aggiornati: " + formatUpdate(weather.generated_at));
  lines.push("Riepilogo basato sulla previsione disponibile più vicina alle ore 12:00 locali per ciascun Comune.");
  return lines.join("\n").trim();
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

  // Per la regione intera il riepilogo è aggregato per Provincia, non per singolo Comune.
  if (scope.kind === "all") {
    const provinces = new Map<string, { name: string; categories: Map<string, { label: string; icon: string; count: number }> }>();
    for (const municipality of territoryRows) {
      const current = getNextForecast(weatherById.get(municipality.municipality_id)?.forecasts ?? [], now);
      if (!current) { withoutForecast += 1; continue; }
      const code = municipality.province_code.toUpperCase();
      const province = provinces.get(code) ?? { name: municipality.province_name ?? code, categories: new Map() };
      const category = classifyWeather(current.weather, current.icon);
      const group = province.categories.get(category.key) ?? { label: category.label, icon: category.icon, count: 0 };
      group.count += 1;
      province.categories.set(category.key, group);
      provinces.set(code, province);
    }
    const lines = ["🌦️ METEO — Emilia-Romagna", "Situazione per Provincia:", ""];
    for (const province of [...provinces.values()].sort((a,b) => a.name.localeCompare(b.name, "it"))) {
      const dominant = [...province.categories.values()].sort((a,b) => b.count-a.count)[0];
      if (dominant) lines.push(`${dominant.icon} ${province.name}: ${dominant.label}`);
    }
    if (withoutForecast) lines.push("", `Previsioni non disponibili per ${withoutForecast} Comuni.`);
    lines.push("", `Dati SESAW aggiornati: ${formatUpdate(weather.generated_at)}`);
    return lines.join("\n");
  }

  for (const municipality of territoryRows) {
    const record = weatherById.get(municipality.municipality_id);
    const current = getNextForecast(record?.forecasts ?? [], now);
    if (!current) { withoutForecast += 1; continue; }
    const category = classifyWeather(current.weather, current.icon);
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


export async function buildWeatherPhenomenonSummary(scope: WeatherScope, phenomenon: WeatherPhenomenon, requestedIntensity?: RainIntensity | null): Promise<string> {
  const { weather, territory } = await getData();
  const territoryRows = territory.municipalities.filter((item) => {
    if (scope.kind === "province") return item.province_code.toUpperCase() === scope.code;
    if (scope.kind === "municipality") return item.municipality_name.toLocaleLowerCase("it") === (scope.municipality ?? "").toLocaleLowerCase("it");
    if (scope.kind === "union") return (item.unione ?? "").toLocaleLowerCase("it") === (scope.unionName ?? "").toLocaleLowerCase("it");
    return true;
  });
  const title = scope.kind === "province" ? `Provincia di ${territoryRows[0]?.province_name ?? scope.code}`
    : scope.kind === "municipality" ? scope.municipality ?? "Comune"
    : scope.kind === "union" ? scope.unionName ?? "Unione"
    : "Emilia-Romagna";
  if (!territoryRows.length) return `Non trovo Comuni associati a ${title} nei dati territoriali SESAW.`;

  const labels: Record<WeatherPhenomenon, { label: string; icon: string }> = {
    snow: { label: "Neve", icon: "❄️" }, rain: { label: "Pioggia", icon: "🌧️" },
    storm: { label: "Temporali", icon: "⛈️" }, fog: { label: "Nebbia e foschia", icon: "🌫️" },
    wind: { label: "Vento", icon: "💨" }, frost: { label: "Gelo", icon: "🥶" }
  };
  const weatherById = new Map(weather.municipalities.map((item) => [item.municipality_id, item]));
  const now = Date.now();
  const end = now + 24 * 60 * 60 * 1000;
  const matches: string[] = [];
  for (const municipality of territoryRows) {
    const forecasts = (weatherById.get(municipality.municipality_id)?.forecasts ?? [])
      .filter((item) => item.forecast_status === "ok")
      .filter((item) => {
        const time = new Date(item.forecast_time).getTime();
        return Number.isFinite(time) && time >= now && time <= end;
      })
      .sort((a,b) => new Date(a.forecast_time).getTime() - new Date(b.forecast_time).getTime());
    const matching = forecasts.find((item) => {
      if (!matchesPhenomenon(item, phenomenon)) return false;
      if (phenomenon !== "rain" || !requestedIntensity) return true;
      const description = `${item.weather ?? ""} ${item.weather_description ?? ""}`;
      return detectRainIntensity(description) === requestedIntensity;
    });
    if (matching) {
      matches.push(`${municipality.municipality_name} (${formatTemperature(matching.temperature)}, ${formatForecastTime(matching.forecast_time)})`);
    }
  }

  const general = await buildWeatherSummary(scope);
  const heading = `${labels[phenomenon].icon} ${labels[phenomenon].label.toLocaleUpperCase("it")}${requestedIntensity ? requestedIntensity === "weak" ? " DEBOLE" : requestedIntensity === "moderate" ? " MODERATA" : " FORTE" : ""} — ${title}`;
  const phenomenonLabel = `${labels[phenomenon].label.toLocaleLowerCase("it")}${requestedIntensity ? requestedIntensity === "weak" ? " debole" : requestedIntensity === "moderate" ? " moderata" : " forte" : ""}`;
  const result = matches.length
    ? `${heading}\nComuni interessati nelle prossime 24 ore (orario locale):\n\n${matches.sort((a,b)=>a.localeCompare(b,"it")).join(" · ")}`
    : `${heading}\n\nIn ${title} non risulta ${phenomenonLabel} nelle prossime 24 ore.`;
  return `${result}\n\n🌦️ SITUAZIONE METEO PER PROVINCIA\n${general.split("\n").slice(1).join("\n").trim()}`;
}
