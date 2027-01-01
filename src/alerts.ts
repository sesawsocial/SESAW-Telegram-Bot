export interface AlertScope {
  kind: "all" | "province" | "municipality" | "union";
  code?: string;
  municipality?: string;
  unionName?: string;
}

interface PublicAlertZone {
  zone_code: string;
  idraulico?: string | null;
  idrogeologico?: string | null;
  temporali?: string | null;
  vento?: string | null;
  neve?: string | null;
  temperature?: string | null;
  ghiacciogela?: string | null;
  mareggiate?: string | null;
  mare?: string | null;
}
interface PublicAlertDocument {
  id: number;
  identifier?: string | null;
  title?: string | null;
  description?: string | null;
  issued_at?: string | null;
  valid_from?: string | null;
  valid_to?: string | null;
  alert_level?: string | null;
  pdf_url?: string | null;
  source_url?: string | null;
  tipo_documento?: string | null;
  zones?: PublicAlertZone[];
}
interface AlertsDocument {
  generated_at?: string;
  documents: PublicAlertDocument[];
}
interface TerritoryMunicipality {
  municipality_id: number;
  municipality_name: string;
  province_code: string;
  province_name?: string;
  alert_zone: string;
  unione?: string | null;
}
interface TerritoryDocument {
  municipalities: TerritoryMunicipality[];
}
interface PublicManifest {
  files?: {
    allerte?: { path?: string };
    territorio?: { path?: string };
  };
}
interface PublicData {
  alerts: AlertsDocument;
  territory: TerritoryDocument;
  expiresAt: number;
}

const BASE_URL = "https://sesaw-dati-pubblici.pages.dev";
const CACHE_TTL_MS = 5 * 60 * 1000;
const PHENOMENA: Record<string, string> = {
  idraulico: "Rischio idraulico",
  idrogeologico: "Rischio idrogeologico",
  temporali: "Temporali",
  vento: "Vento",
  neve: "Neve",
  temperature: "Temperature estreme",
  ghiacciogela: "Ghiaccio e gelate",
  mareggiate: "Mareggiate",
  mare: "Stato del mare"
};
const LEVEL_PRIORITY: Record<string, number> = {
  green: 0, yellow: 1, orange: 2, red: 3
};
const LEVEL_LABEL: Record<string, string> = {
  green: "VERDE", yellow: "GIALLA", orange: "ARANCIONE", red: "ROSSA"
};
const LEVEL_ICON: Record<string, string> = {
  green: "🟢", yellow: "🟡", orange: "🟠", red: "🔴"
};

let cache: PublicData | null = null;
let loading: Promise<PublicData> | null = null;

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Errore lettura dati allerte SESAW: HTTP ${response.status}`);
  return await response.json() as T;
}

function safePublicUrl(path: string): string {
  if (!path.startsWith("/") || path.includes("..")) {
    throw new Error("Percorso dati non valido nel manifest pubblico.");
  }
  const url = new URL(path, BASE_URL);
  if (url.origin !== BASE_URL) throw new Error("Origine dati pubblici non valida.");
  return url.toString();
}

async function getData(): Promise<PublicData> {
  if (cache && cache.expiresAt > Date.now()) return cache;
  if (!loading) {
    loading = (async () => {
      const manifest = await fetchJson<PublicManifest>(`${BASE_URL}/manifest.json`);
      const alertsPath = manifest.files?.allerte?.path;
      const territoryPath = manifest.files?.territorio?.path;
      if (!alertsPath || !territoryPath) {
        throw new Error("Nel manifest SESAW mancano i percorsi dei dati allerte o territorio.");
      }
      const [alerts, territory] = await Promise.all([
        fetchJson<AlertsDocument>(safePublicUrl(alertsPath)),
        fetchJson<TerritoryDocument>(safePublicUrl(territoryPath))
      ]);
      if (!Array.isArray(alerts.documents) || !Array.isArray(territory.municipalities)) {
        throw new Error("Formato dei JSON pubblici allerte/territorio non valido.");
      }
      if (territory.municipalities.some((item) => !item.alert_zone)) {
        throw new Error("Il territorio pubblico contiene Comuni senza zona di allerta.");
      }
      return { alerts, territory, expiresAt: Date.now() + CACHE_TTL_MS };
    })();
  }
  try {
    cache = await loading;
    return cache;
  } finally {
    loading = null;
  }
}

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

// Stessa regola del Centro notifiche SESAW: valid_from obbligatorio,
// valid_to nullo significa che non è stata indicata una scadenza.
function isCurrentlyValid(document: PublicAlertDocument, now: number): boolean {
  const start = timestamp(document.valid_from);
  const end = timestamp(document.valid_to);
  if (start === null || start > now) return false;
  if (end !== null && end < now) return false;
  return true;
}

function normalizeLevel(value: string | null | undefined): string | null {
  const level = value?.toLowerCase();
  return level && Object.prototype.hasOwnProperty.call(LEVEL_PRIORITY, level) ? level : null;
}

function highestLevel(values: Array<string | null | undefined>): string {
  let highest = "green";
  for (const value of values) {
    const level = normalizeLevel(value);
    if (level && LEVEL_PRIORITY[level] > LEVEL_PRIORITY[highest]) highest = level;
  }
  return highest;
}

function getZoneLevel(zone: PublicAlertZone): string {
  return highestLevel(Object.entries(zone)
    .filter(([key]) => key !== "zone_code" && Object.prototype.hasOwnProperty.call(PHENOMENA, key))
    .map(([, value]) => value));
}

function getZonePhenomena(zone: PublicAlertZone): Array<{ name: string; level: string }> {
  return Object.entries(PHENOMENA)
    .map(([key, name]) => ({ name, level: normalizeLevel(zone[key as keyof PublicAlertZone]) ?? "green" }))
    .filter((item) => item.level !== "green");
}


function localDateKey(value: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(value));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return get("year") + "-" + get("month") + "-" + get("day");
}

function selectAlertForDay(documents: PublicAlertDocument[], dayOffset: number): PublicAlertDocument | null {
  const today = localDateKey(Date.now());
  const [year, month, day] = today.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1, day + dayOffset)).toISOString().slice(0, 10);
  return documents
    .filter((document) => {
      if (document.tipo_documento !== "ALLERTA") return false;
      const start = timestamp(document.valid_from);
      const end = timestamp(document.valid_to);
      if (start === null) return false;
      const startDay = localDateKey(start);
      const endDay = end === null ? null : localDateKey(end);
      return startDay <= target && (endDay === null || endDay >= target);
    })
    .sort((a, b) =>
      (timestamp(b.valid_from) ?? 0) - (timestamp(a.valid_from) ?? 0) ||
      (b.id ?? 0) - (a.id ?? 0)
    )[0] ?? null;
}

function selectCurrentAlert(documents: PublicAlertDocument[], now: number): PublicAlertDocument | null {
  // La mappa territoriale SESAW usa l'ultima ALLERTA valida: una nuova
  // emissione sostituisce la precedente anche quando valid_to è null.
  return documents
    .filter((document) => document.tipo_documento === "ALLERTA" && isCurrentlyValid(document, now))
    .sort((a, b) =>
      (timestamp(b.valid_from) ?? 0) - (timestamp(a.valid_from) ?? 0) ||
      (b.id ?? 0) - (a.id ?? 0)
    )[0] ?? null;
}

function formatDate(value: string | null | undefined): string {
  const parsed = timestamp(value);
  if (parsed === null) return "non disponibile";
  return new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", dateStyle: "short", timeStyle: "short"
  }).format(parsed);
}

function scopeTitle(scope: AlertScope, municipalities: TerritoryMunicipality[]): string {
  if (scope.kind === "province") return `Provincia di ${municipalities[0]?.province_name ?? scope.code}`;
  if (scope.kind === "municipality") return scope.municipality ?? "Comune";
  if (scope.kind === "union") return scope.unionName ?? "Unione";
  return "Emilia-Romagna";
}

function selectMunicipalities(rows: TerritoryMunicipality[], scope: AlertScope): TerritoryMunicipality[] {
  if (scope.kind === "province") return rows.filter((item) => item.province_code.toUpperCase() === scope.code?.toUpperCase());
  if (scope.kind === "municipality") return rows.filter((item) => item.municipality_name.toLocaleLowerCase("it") === (scope.municipality ?? "").toLocaleLowerCase("it"));
  if (scope.kind === "union") return rows.filter((item) => (item.unione ?? "").toLocaleLowerCase("it") === (scope.unionName ?? "").toLocaleLowerCase("it"));
  return rows;
}

export async function buildAlertSummary(scope: AlertScope, dayOffset = 0): Promise<string> {
  const { alerts, territory } = await getData();
  const rows = selectMunicipalities(territory.municipalities, scope);
  const title = scopeTitle(scope, rows);
  if (!rows.length) return `Non trovo Comuni associati a ${title} nei dati territoriali SESAW.`;

  const now = Date.now();
  const document = dayOffset === 0 ? selectCurrentAlert(alerts.documents, now) : selectAlertForDay(alerts.documents, dayOffset);
  if (!document) {
    const period = dayOffset === 1 ? "per domani" : "per la data richiesta";
    return `🚨 ALLERTE — ${title}\n\nNon risulta un documento ALLERTA valido ${period} nei dati pubblici SESAW.\n\nDati SESAW aggiornati: ${formatDate(alerts.generated_at)}`;
  }

  const zonesByCode = new Map<string, PublicAlertZone>((document.zones ?? []).map((zone) => [zone.zone_code.trim().toUpperCase(), zone] as const));
  const scopedZones = [...new Set(rows.map((item) => item.alert_zone.trim().toUpperCase()))]
    .map((code) => zonesByCode.get(code))
    .filter((zone): zone is PublicAlertZone => Boolean(zone));

  if (!scopedZones.length) {
    return `🚨 ALLERTE — ${title}\n\nIl documento ${document.identifier ?? document.id} non contiene zone abbinate al territorio selezionato.\n\nFonte: ${document.pdf_url || document.source_url || "Protezione Civile / ARPAE"}`;
  }

  const affectedRows = rows.filter((municipality) => {
    const zone = zonesByCode.get(municipality.alert_zone.trim().toUpperCase());
    return Boolean(zone && getZoneLevel(zone) !== "green");
  });
  const scopedLevel = highestLevel(scopedZones.map(getZoneLevel));
  const documentLevel = normalizeLevel(document.alert_level) ?? "green";
  const overallLevel = scope.kind === "all" ? highestLevel([documentLevel, ...scopedZones.map(getZoneLevel)]) : scopedLevel;

  const lines = [
    `🚨 ALLERTE METEO — ${title}`,
    `${LEVEL_ICON[overallLevel]} Livello massimo: ${LEVEL_LABEL[overallLevel]}`,
    ...(dayOffset === 1 ? ["Situazione prevista per domani."] : []),
    document.title ?? "Bollettino di allerta",
    `Validità dalle: ${formatDate(document.valid_from)}`,
    ""
  ];

  if (scope.kind === "municipality") {
    const zone = zonesByCode.get(rows[0].alert_zone.trim().toUpperCase());
    const phenomena = zone ? getZonePhenomena(zone) : [];
    lines.push(`Zona di allerta: ${rows[0].alert_zone}`);
    if (phenomena.length) {
      lines.push("Fenomeni:");
      for (const item of phenomena) lines.push(`• ${LEVEL_ICON[item.level]} ${item.name}: ${LEVEL_LABEL[item.level]}`);
    } else {
      lines.push("Nessun fenomeno con livello giallo, arancione o rosso nella zona del Comune.");
    }
  } else {
    lines.push(`Comuni interessati: ${affectedRows.length} su ${rows.length}`);
    const provinceGroups = new Map<string, { name: string; count: number; level: string }>();
    for (const municipality of affectedRows) {
      const current = provinceGroups.get(municipality.province_code) ?? {
        name: municipality.province_name ?? municipality.province_code,
        count: 0,
        level: "green"
      };
      current.count += 1;
      const zone = zonesByCode.get(municipality.alert_zone.trim().toUpperCase());
      if (zone) current.level = highestLevel([current.level, getZoneLevel(zone)]);
      provinceGroups.set(municipality.province_code, current);
    }
    for (const item of [...provinceGroups.values()].sort((a, b) => a.name.localeCompare(b.name, "it"))) {
      lines.push(`• ${LEVEL_ICON[item.level]} ${item.name}: ${item.count} Comuni`);
    }
    const phenomenonLevels = new Map<string, string>();
    for (const zone of scopedZones) {
      for (const item of getZonePhenomena(zone)) {
        phenomenonLevels.set(item.name, highestLevel([phenomenonLevels.get(item.name), item.level]));
      }
    }
    if (phenomenonLevels.size) {
      lines.push("", "Fenomeni segnalati:");
      for (const [name, level] of phenomenonLevels) lines.push(`• ${LEVEL_ICON[level]} ${name}: ${LEVEL_LABEL[level]}`);
    } else {
      lines.push("", "Nessun fenomeno con livello giallo, arancione o rosso nelle zone selezionate.");
    }
  }

  lines.push("", `Documento: ${document.identifier ?? document.id}`);
  lines.push(`Emesso: ${formatDate(document.issued_at)}`);
  lines.push(`Dati SESAW aggiornati: ${formatDate(alerts.generated_at)}`);
  const source = document.pdf_url || document.source_url;
  if (source) lines.push(`Fonte ufficiale: ${source}`);
  return lines.join("\n");
}
