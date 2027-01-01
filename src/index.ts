import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";
import { findMunicipalityAtCoordinates, findMunicipalitySuggestions, getAdjacentMunicipalities, getMunicipalitiesInUnion, getUnionNameByIndex, normalizeMunicipalityName, resolveMunicipality, resolveProvinceCode, resolveUnion } from "./territory";
import { buildWeatherDaySummary, buildWeatherPhenomenonSummary, buildWeatherSummary, detectRainIntensity, detectWeatherPhenomenon } from "./weather";
import { buildAlertSummary, type AlertScope } from "./alerts";

interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  WEBHOOK_SETUP_KEY: string;
}

interface TrafficIncident {
  id: number;
  external_id?: string | null;
  source?: string | null;
  event_code?: number | null;
  event_description?: string | null;
  localized_description?: string | null;
  time_validity?: string | null;
  is_historical?: boolean | null;
  start_time?: string | null;
  end_time?: string | null;
  location_from?: string | null;
  location_to?: string | null;
  road_numbers?: string[] | null;
  municipality_name?: string | null;
  province_code?: string | null;
  traffic_event_type_category?: string | null;
  notes?: string | null;
  source_url?: string | null;
}

interface TrafficDocument {
  generated_at?: string;
  content_hash?: string;
  incidents: TrafficIncident[];
}

interface PublicManifest {
  files?: {
    viabilita?: {
      path?: string;
      sha256?: string;
      updated_at?: string;
    };
  };
}

const PUBLIC_DATA_BASE_URL = "https://sesaw-dati-pubblici.pages.dev";
const SESAW_WEB_APP_BASE_URL = "https://sesaw-web-app-vs1-ckh7.bolt.host";
const EMILIA_ROMAGNA_PROVINCES = new Set([
  "BO", "FE", "FC", "MO", "PR", "PC", "RA", "RE", "RN"
]);
const TRAFFIC_CACHE_TTL_MS = 2 * 60 * 1000;
const RESULTS_PER_PAGE = 8;

let trafficCache: { data: TrafficDocument; expiresAt: number } | null = null;
let trafficLoadPromise: Promise<TrafficDocument> | null = null;
let pendingLocationModes = new Map<number, "traffic" | "closures" | "weather">();

type ConversationContext = { prefix: string; updatedAt: number };

// Contesto temporaneo per chat; non memorizza coordinate né dati personali.
const conversationContexts = new Map<number, ConversationContext>();
const CONVERSATION_CONTEXT_TTL_MS = 2 * 60 * 60 * 1000;

async function expandFollowUpMessage(chatId: number, message: string): Promise<string> {
  const context = conversationContexts.get(chatId);
  if (!context) return message;
  if (Date.now() - context.updatedAt > CONVERSATION_CONTEXT_TTL_MS) {
    conversationContexts.delete(chatId);
    return message;
  }
  const followUp = message.replace(/[?!.,;:]+/g, " ").replace(/\s+/g, " ").trim();
  const match = followUp.match(/^(?:(?:e|ma)\s+)?(?:(?:invece|anche)\s+)?(?:(?:a|ad|in|per)\s+|(?:nel|nella|nello)\s+comune\s+di\s+|(?:la\s+)?provincia\s+di\s+|(?:nella|in)\s+provincia\s+di\s+)(.+)$/i);
  if (match) {
    const location = match[1].trim();
    if (location && !/^(?:domani|oggi|dopodomani|ora|adesso|grazie|ok)$/i.test(location)) {
      return `${context.prefix} ${location}`;
    }
  }
  if (context.prefix === "Allerte domani" && followUp &&
      !/^(?:ciao|salve|buongiorno|buonasera|grazie|ok|si|sì|no|aiuto)$/i.test(followUp)) {
    const scope = await resolveTrafficScope(followUp);
    if (scope) return `Allerte domani ${followUp}`;
  }
  return message;
}

function rememberConversation(chatId: number, prefix: string): void {
  conversationContexts.set(chatId, { prefix, updatedAt: Date.now() });
}

function getTrafficContextPrefix(category: string): string {
  const labels: Record<string, string> = {
    chiusure: "Chiusure", lavori: "Lavori", corsie: "Limitazioni di corsia",
    imprevisti: "Incidenti", traffico: "Traffico"
  };
  return labels[category] ?? "Viabilità";
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    throw new Error(`Errore lettura dati pubblici: HTTP ${response.status}`);
  }
  return await response.json() as T;
}

async function getPublicTrafficData(): Promise<TrafficDocument> {
  if (trafficCache && trafficCache.expiresAt > Date.now()) {
    return trafficCache.data;
  }
  if (trafficLoadPromise) return trafficLoadPromise;

  trafficLoadPromise = (async () => {
    const manifest = await fetchJson<PublicManifest>(
      `${PUBLIC_DATA_BASE_URL}/manifest.json`
    );
    const path = manifest.files?.viabilita?.path;
    if (!path || !path.startsWith("/") || path.includes("..")) {
      throw new Error("Percorso viabilità non valido nel manifest pubblico.");
    }

    const dataUrl = new URL(path, PUBLIC_DATA_BASE_URL);
    if (dataUrl.origin !== PUBLIC_DATA_BASE_URL) {
      throw new Error("Origine dati viabilità non valida.");
    }

    const data = await fetchJson<TrafficDocument>(dataUrl.toString());
    if (!Array.isArray(data.incidents)) {
      throw new Error("Formato del JSON viabilità non valido.");
    }

    trafficCache = {
      data,
      expiresAt: Date.now() + TRAFFIC_CACHE_TTL_MS
    };
    return data;
  })();

  try {
    return await trafficLoadPromise;
  } finally {
    trafficLoadPromise = null;
  }
}

function toTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isInEmiliaRomagna(incident: TrafficIncident): boolean {
  const provinceCode = incident.province_code?.trim().toUpperCase();
  return Boolean(provinceCode && EMILIA_ROMAGNA_PROVINCES.has(provinceCode));
}

/**
 * Riprende i controlli temporali già usati dal centro notifiche SESAW:
 * niente eventi storici, non presenti, futuri, scaduti o iniziati da oltre un anno.
 */
function isCurrentlyValid(incident: TrafficIncident, now: number): boolean {
  if (incident.is_historical === true) return false;
  if (
    incident.time_validity &&
    incident.time_validity.toLowerCase() !== "present"
  ) return false;

  const start = toTimestamp(incident.start_time);
  const end = toTimestamp(incident.end_time);
  if (start === null || start > now) return false;
  if (end !== null && end < now) return false;

  const oneYearAgo = new Date(now);
  oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
  if (start < oneYearAgo.getTime()) return false;

  return true;
}

/** Stessa classificazione di fallback già presente nella pagina Viabilità SESAW. */
function getTrafficCategory(incident: TrafficIncident): string {
  const explicitCategory = incident.traffic_event_type_category?.trim().toLowerCase();
  if (explicitCategory === "incidenti") return "imprevisti";
  if (["chiusure", "lavori", "corsie", "traffico", "imprevisti", "altro"].includes(explicitCategory ?? "")) {
    return explicitCategory as string;
  }
  const code = incident.event_code;
  if ([24, 25, 401].includes(code ?? -1)) return "chiusure";
  if ([701, 703].includes(code ?? -1)) return "lavori";
  if ([500, 501, 513, 518].includes(code ?? -1)) return "corsie";
  if ([101, 108, 115, 122].includes(code ?? -1)) return "traffico";
  if ([211, 901, 916, 922, 1472, 1710].includes(code ?? -1)) return "imprevisti";
  const text = [incident.localized_description, incident.event_description].filter(Boolean).join(" ").toLowerCase();
  if (/roadwork|work|lavori|cantiere|manutenzione/.test(text)) return "lavori";
  if (/corsia|corsie|restringimento|senso unico alternato/.test(text)) return "corsie";
  if (/code|coda|rallent|traffico|congestion/.test(text)) return "traffico";
  if (/incident|collision|crash|tampon|scontro|avaria|ostruzion|oggetti|animali/.test(text)) return "imprevisti";
  if (/closed|closure|chius|blocked|bloccata|bloccato/.test(text)) return "chiusure";
  return "altro";
}

function formatItalianDate(value: string | null | undefined): string {
  const timestamp = toTimestamp(value);
  if (timestamp === null) return "data non disponibile";
  return new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome",
    dateStyle: "short",
    timeStyle: "short"
  }).format(timestamp);
}

function getActiveClosures(data: TrafficDocument, now = Date.now()): TrafficIncident[] {
  return data.incidents
    .filter((incident) =>
      isInEmiliaRomagna(incident) &&
      isCurrentlyValid(incident, now) &&
      getTrafficCategory(incident) === "chiusure"
    )
    .sort((a, b) =>
      (toTimestamp(b.start_time) ?? 0) - (toTimestamp(a.start_time) ?? 0)
    );
}

function getClosurePlace(incident: TrafficIncident): string {
  const municipality = incident.municipality_name?.trim();
  const province = incident.province_code?.trim().toUpperCase();
  return municipality
    ? `${municipality}${province ? ` (${province})` : ""}`
    : province || "Emilia-Romagna";
}

function getClosureDescription(incident: TrafficIncident): string {
  return incident.localized_description ||
    incident.event_description ||
    "Chiusura stradale";
}

function formatClosure(incident: TrafficIncident, index: number): string {
  const roads = incident.road_numbers?.filter(Boolean).join(", ");
  const route = [incident.location_from, incident.location_to]
    .filter(Boolean)
    .join(" → ");

  return [
    `${index}. ℹ️ ${getClosureDescription(incident)}`,
    `📍 ${getClosurePlace(incident)}`,
    roads ? `🛣 ${roads}` : null,
    route ? `Tratto: ${route}` : null,
    `Inizio: ${formatItalianDate(incident.start_time)}`
  ].filter(Boolean).join("\n");
}

function formatClosureDetails(incident: TrafficIncident): string {
  const roads = incident.road_numbers?.filter(Boolean).join(", ");
  const route = [incident.location_from, incident.location_to]
    .filter(Boolean)
    .join(" → ");
  const description = getClosureDescription(incident);
  const originalDescription = incident.event_description &&
    incident.event_description !== description
      ? incident.event_description
      : null;

  const category = getTrafficCategory(incident);
  const categoryEmoji: Record<string, string> = {
    chiusure: "⛔", lavori: "🚧", corsie: "🚦", traffico: "🚗",
    imprevisti: "⚠️", altro: "ℹ️"
  };
  return [
    `ℹ️ ${categoryEmoji[category] ?? "🚗"} ${description}`,
    "",
    `📍 Comune: ${getClosurePlace(incident)}`,
    roads ? `🛣 Strada: ${roads}` : null,
    route ? `📌 Tratto: ${route}` : null,
    originalDescription ? `Descrizione originale: ${originalDescription}` : null,
    `🕒 Inizio: ${formatItalianDate(incident.start_time)}`,
    incident.end_time ? `🏁 Fine prevista: ${formatItalianDate(incident.end_time)}` : "🏁 Fine prevista: non indicata",
    incident.notes ? `ℹ️ Note: ${incident.notes.slice(0, 2500)}${incident.notes.length > 2500 ? "…" : ""}` : null,
    incident.source ? `Fonte: ${incident.source}` : null,
    incident.source_url ? `Fonte verificata: ${incident.source_url}` : null,
    `ID segnalazione SESAW: ${incident.id}`,
    "",
    "Informazioni automatiche: verificare sempre la segnaletica e le comunicazioni degli enti competenti."
  ].filter((line) => line !== null).join("\n");
}

type ClosureScope =
  | { kind: "all" }
  | { kind: "province"; code: string; label: string }
  | { kind: "municipality"; municipality: string; includeNeighbors: boolean }
  | { kind: "union"; unionIndex: number };
const PROVINCE_LABELS: Record<string, string> = {
  BO:"Bologna",FE:"Ferrara",FC:"Forlì-Cesena",MO:"Modena",PR:"Parma",PC:"Piacenza",RA:"Ravenna",RE:"Reggio Emilia",RN:"Rimini"
};
function encodeScope(scope: ClosureScope): string {
  if(scope.kind==="province") return `p-${scope.code}`;
  if(scope.kind==="municipality") return `${scope.includeNeighbors?"n":"m"}-${encodeURIComponent(scope.municipality)}`;
  if(scope.kind==="union") return `u-${scope.unionIndex}`;
  return "a";
}
function decodeScope(key:string|undefined):ClosureScope {
  if(!key||key==="a") return {kind:"all"};
  if(key.startsWith("p-")) { const code=key.slice(2).toUpperCase(); return {kind:"province",code,label:PROVINCE_LABELS[code]??code}; }
  if(key.startsWith("u-")) { const index=Number.parseInt(key.slice(2),10); return Number.isInteger(index)&&index>=0?{kind:"union",unionIndex:index}:{kind:"all"}; }
  if(key.startsWith("m-")||key.startsWith("n-")) {
    try { return {kind:"municipality",municipality:decodeURIComponent(key.slice(2)),includeNeighbors:key.startsWith("n-")}; }
    catch { return {kind:"all"}; }
  }
  return {kind:"all"};
}
async function filterClosuresByScope(closures:TrafficIncident[],scope:ClosureScope):Promise<TrafficIncident[]> {
  if(scope.kind==="all") return closures;
  if(scope.kind==="province") return closures.filter(x=>x.province_code?.trim().toUpperCase()===scope.code);
  if(scope.kind==="union") { const unionName=await getUnionNameByIndex(scope.unionIndex); if(!unionName) return []; const allowed=new Set((await getMunicipalitiesInUnion(unionName)).map(normalizeMunicipalityName)); return closures.filter(x=>Boolean(x.municipality_name)&&allowed.has(normalizeMunicipalityName(x.municipality_name as string))); }
  const allowed=new Set([normalizeMunicipalityName(scope.municipality)]);
  if(scope.includeNeighbors) for(const n of await getAdjacentMunicipalities(scope.municipality)) allowed.add(normalizeMunicipalityName(n));
  return closures.filter(x=>Boolean(x.municipality_name)&&allowed.has(normalizeMunicipalityName(x.municipality_name as string)));
}
async function scopeHeading(scope:ClosureScope):Promise<string> {
  if(scope.kind==="union") return `UNIONE ${(await getUnionNameByIndex(scope.unionIndex)??"DI COMUNI").toLocaleUpperCase("it")}`;
  if(scope.kind==="province") return `PROVINCIA DI ${scope.label.toLocaleUpperCase("it")}`;
  if(scope.kind==="municipality") return scope.includeNeighbors
    ? `COMUNE DI ${scope.municipality.toLocaleUpperCase("it")} E COMUNI CONFINANTI`
    : `COMUNE DI ${scope.municipality.toLocaleUpperCase("it")}`;
  return "EMILIA-ROMAGNA";
}

async function buildClosureList(data:TrafficDocument,page:number,scopeKey="a"):Promise<{text:string;keyboard:InlineKeyboard}> {
  const scope=decodeScope(scopeKey);
  const closures=await filterClosuresByScope(getActiveClosures(data),scope);
  const totalPages=Math.max(1,Math.ceil(closures.length/RESULTS_PER_PAGE));
  const safePage=Math.min(Math.max(1,page),totalPages);
  const startIndex=(safePage-1)*RESULTS_PER_PAGE;
  const pageItems=closures.slice(startIndex,startIndex+RESULTS_PER_PAGE);
  const keyboard=new InlineKeyboard();
  pageItems.forEach((incident,index)=>{
    const label=`ℹ️ ${startIndex+index+1}. ${getClosureDescription(incident)} — ${getClosurePlace(incident)}`;
    keyboard.url(label.slice(0,60),`${SESAW_WEB_APP_BASE_URL}/?segnalazione=${encodeURIComponent(String(incident.id))}`).text("ℹ️ Info",`incidentinfo:${incident.id}`).row();
  });
  if(safePage>1) keyboard.text("← Precedente",`page:${safePage-1}:${scopeKey}`);
  if(safePage<totalPages) keyboard.text("Successiva →",`page:${safePage+1}:${scopeKey}`);
  const heading=`⛔ CHIUSURE STRADALI — ${await scopeHeading(scope)}\nSegnalazioni attive: ${closures.length}\nPagina ${safePage}/${totalPages}\n\n`;
  const body=pageItems.map((incident,index)=>formatClosure(incident,startIndex+index+1)).join("\n\n");
  const footer=`\n\nDati SESAW aggiornati: ${formatItalianDate(data.generated_at)}\n`+
    (safePage<totalPages?"Seleziona una segnalazione oppure passa alla pagina successiva.":"Apri una segnalazione per visualizzarne il dettaglio direttamente su SESAW.");
  return {text:closures.length?heading+body+footer:`Al momento non risultano chiusure stradali attive per ${await scopeHeading(scope)}.`,keyboard};
}

const TRAFFIC_CATEGORY_LABELS: Record<string, string> = {
  chiusure: "CHIUSURE",
  lavori: "LAVORI IN CORSO",
  corsie: "LIMITAZIONI DI CORSIA",
  traffico: "TRAFFICO E RALLENTAMENTI",
  imprevisti: "IMPREVISTI STRADALI",
  altro: "ALTRE SITUAZIONI"
};

async function buildTrafficList(data: TrafficDocument, page: number, scopeKey = "a", category = "all"): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const scope = decodeScope(scopeKey);
  let incidents = data.incidents.filter(x => isInEmiliaRomagna(x) && isCurrentlyValid(x, Date.now()));
  incidents = await filterClosuresByScope(incidents, scope);
  if (category !== "all") incidents = incidents.filter(x => getTrafficCategory(x) === category);
  incidents.sort((a,b) => (toTimestamp(b.start_time) ?? 0) - (toTimestamp(a.start_time) ?? 0));
  const totalPages = Math.max(1, Math.ceil(incidents.length / RESULTS_PER_PAGE));
  const safePage = Math.min(Math.max(1,page),totalPages);
  const startIndex = (safePage-1)*RESULTS_PER_PAGE;
  const pageItems = incidents.slice(startIndex,startIndex+RESULTS_PER_PAGE);
  const keyboard = new InlineKeyboard();
  pageItems.forEach((incident,index) => {
    const label = `ℹ️ ${startIndex+index+1}. ${getClosureDescription(incident)} — ${getClosurePlace(incident)}`;
    keyboard.url(label.slice(0,60), `${SESAW_WEB_APP_BASE_URL}/?segnalazione=${encodeURIComponent(String(incident.id))}`).text("ℹ️ Info",`incidentinfo:${incident.id}`).row();
  });
  if(safePage>1) keyboard.text("← Precedente",`trafficpage:${safePage-1}:${scopeKey}:${category}`);
  if(safePage<totalPages) keyboard.text("Successiva →",`trafficpage:${safePage+1}:${scopeKey}:${category}`);
  const categoryLabel = category==="all" ? "TUTTE LE SITUAZIONI" : (TRAFFIC_CATEGORY_LABELS[category] ?? category.toUpperCase());
  const heading = `🚗 VIABILITÀ — ${categoryLabel}\n${await scopeHeading(scope)}\nSegnalazioni attive: ${incidents.length}\nPagina ${safePage}/${totalPages}\n\n`;
  const body = pageItems.map((x,i) => [
    `ℹ️ ${startIndex+i+1}. ${getClosureDescription(x)}`,
    `📍 ${getClosurePlace(x)}`,
    x.road_numbers?.filter(Boolean).length ? `🛣 ${x.road_numbers.filter(Boolean).join(", ")}` : null,
    [x.location_from,x.location_to].filter(Boolean).length ? `Tratto: ${[x.location_from,x.location_to].filter(Boolean).join(" → ")}` : null,
    `Inizio: ${formatItalianDate(x.start_time)}`
  ].filter(Boolean).join("\n")).join("\n\n");
  const footer = `\n\nDati SESAW aggiornati: ${formatItalianDate(data.generated_at)}\nApri una segnalazione per visualizzarne il dettaglio sul sito SESAW.`;
  return {text: incidents.length ? heading+body+footer : `Non risultano situazioni stradali attive per ${await scopeHeading(scope)}.`, keyboard};
}

async function resolveTrafficScope(value: string): Promise<ClosureScope | null> {
  let territory = value.trim().replace(/[?!.,;:]+$/g, "").trim();
  const explicitProvince = /^(?:(?:nella|nello|nel|in)\s+)?(?:provincia\s+di|provincia)\s+/i.test(territory);
  territory = territory
    .replace(/^nell['’]unione\s+/i, "Unione ")
    .replace(/^in unione\s+/i, "Unione ")
    .replace(/^(?:(?:nella|nello|nel|in)\s+)?(?:provincia\s+di|provincia)\s+/i, "")
    .replace(/^(?:(?:nel|nella)\s+)?(?:comune\s+di)\s+/i, "")
    .trim();

  if (!territory || /^(?:emilia[- ]?romagna|tutta la regione)$/i.test(territory)) {
    return { kind: "all" };
  }

  // La provincia prevale solo quando viene richiesta esplicitamente.
  if (explicitProvince) {
    const provinceCode = await resolveProvinceCode(territory);
    return provinceCode
      ? { kind: "province", code: provinceCode, label: PROVINCE_LABELS[provinceCode] ?? provinceCode }
      : null;
  }

  const union = await resolveUnion(territory);
  if (union) return { kind: "union", unionIndex: union.index };

  // Un nome semplice come "Modena" indica prima il comune, non la provincia.
  const municipality = await resolveMunicipality(territory);
  if (municipality) {
    return { kind: "municipality", municipality: municipality.name, includeNeighbors: false };
  }

  const provinceCode = await resolveProvinceCode(territory);
  if (provinceCode) {
    return { kind: "province", code: provinceCode, label: PROVINCE_LABELS[provinceCode] ?? provinceCode };
  }

  return null;
}

async function toAlertScope(scope: ClosureScope): Promise<AlertScope> {
  if (scope.kind === "province") return { kind: "province", code: scope.code };
  if (scope.kind === "municipality") return { kind: "municipality", municipality: scope.municipality };
  if (scope.kind === "union") return { kind: "union", unionName: await getUnionNameByIndex(scope.unionIndex) ?? "" };
  return { kind: "all" };
}

async function buildMunicipalityOverview(municipality: string): Promise<string> {
  const scope: ClosureScope = { kind: "municipality", municipality, includeNeighbors: false };
  const traffic = await getPublicTrafficData();
  const incidents = await filterClosuresByScope(
    traffic.incidents.filter((item) => isInEmiliaRomagna(item) && isCurrentlyValid(item, Date.now())),
    scope
  );
  const categories = [
    ["chiusure", "Chiusure"], ["lavori", "Lavori in corso"],
    ["corsie", "Limitazioni"], ["traffico", "Traffico e rallentamenti"],
    ["imprevisti", "Imprevisti stradali"], ["altro", "Altre situazioni"]
  ] as const;
  const lines = ["📍 QUADRO GENERALE — " + municipality, "", "🚗 VIABILITÀ"];
  if (!incidents.length) lines.push("Nessuna segnalazione stradale attiva.");
  else {
    lines.push("Segnalazioni attive: " + incidents.length);
    for (const [key, label] of categories) {
      const count = incidents.filter((item) => getTrafficCategory(item) === key).length;
      if (count) lines.push("• " + label + ": " + count);
    }
  }
  const weatherScope = { kind: "municipality" as const, municipality };
  const [weatherSummary, alertSummary] = await Promise.all([
    buildWeatherSummary(weatherScope),
    buildAlertSummary({ kind: "municipality", municipality })
  ]);
  lines.push("", weatherSummary, "", alertSummary);
  lines.push("", "Dati viabilità SESAW aggiornati: " + formatItalianDate(traffic.generated_at));
  return lines.join("\n");
}


async function unknownTerritoryReply(value: string): Promise<string> {
  const suggestions = await findMunicipalitySuggestions(value);
  if (suggestions.length) {
    const choices = suggestions.map((name) => `• ${name}`).join("\n");
    return `Non ho trovato un comune con il nome esatto «${value}». Forse intendevi:\n${choices}\n\nRiprova scrivendo il nome completo, ad esempio «Viabilità ${suggestions[0]}».`;
  }
  return "Non riconosco il territorio. Indica il nome di un comune, di una provincia o di un'Unione. Scrivi /aiuto per gli esempi.";
}

async function parseNaturalTrafficRequest(value: string): Promise<{ scope: ClosureScope | null; category: string; unresolvedTerritory?: string } | null> {
  const cleaned = value.replace(/[?!.,;:]+/g, " ").replace(/\s+/g, " ").trim();
  const lower = cleaned.toLocaleLowerCase("it");
  let category = "all";
  if (/chius|ponte chiuso|galleria chiusa|strada bloccata|strade bloccate/.test(lower)) category = "chiusure";
  else if (/lavor|cantier|manutenzion|asfaltatur/.test(lower)) category = "lavori";
  else if (/corsia|corsie|restringimento|senso unico alternato|carreggiata ridotta/.test(lower)) category = "corsie";
  else if (/incident|tampon|scontro|avaria|ostruzion|veicolo in panne|auto in panne/.test(lower)) category = "imprevisti";
  else if (/coda|code|rallent|traffico|congestion|intas/.test(lower)) category = "traffico";

  const locationText = cleaned
    .replace(/^(?:per favore\s+)?(?:mi dici|dimmi|mostrami|fammi vedere|ci sono|c'è|come va|com'è|qual è|quali sono|come sono)\s+/i, "")
          .replace(/^(?:il |la |le |lo )?(?:previsioni meteo|previsioni|meteo)\s*(?:di|del|della)?\s*/i, "")
    .replace(/^(?:il |la |le |lo )?(?:traffico|viabilità|viabilita|situazioni stradali|situazione stradale|strade|condizioni delle strade|chiusure|chiusura|lavori|lavori in corso|cantiere|cantieri|limitazioni di corsia|incidenti|code|rallentamenti)\s*/i, "")
    .replace(/^(?:nel comune di|comune di)\s+/i, "")
    .replace(/^nell['’]unione(?: dei comuni)?\s+/i, "Unione ")
    .replace(/^in unione\s+/i, "Unione ")
    .replace(/^(?:a|ad|in)\s+/i, "")
    .trim();

  // Il correttore automatico può inserire "viabilità" anche senza una località.
  if (!locationText && /^(?:traffico|viabilità|viabilita|situazioni stradali|chiusure|lavori in corso)$/i.test(cleaned)) {
    return { scope: { kind: "all" }, category };
  }

  const scope = await resolveTrafficScope(locationText);
  if (scope) return { scope, category };
  if (locationText) return { scope: null, category, unresolvedTerritory: locationText };
  return null;
}

function createBot(token: string) {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "Benvenuto nel bot Telegram SESAW!\n\n" +
      "Il collegamento è attivo. Puoi consultare la viabilità, le chiusure stradali e le previsioni meteo dei Comuni con i comandi disponibili.\n\n" +
      "Usa /help per vedere i comandi disponibili."
    );
  });

  const helpMessage =
    "SESAW — ASSISTENTE INFORMATIVO\n\n" +
    "Ecco cosa puoi chiedermi.\n\n" +
    "🚗 VIABILITÀ\n" +
    "/viabilita — Tutte le situazioni stradali\n" +
    "/chiusure — Solo le strade chiuse\n\n" +
    "📍 SCEGLI IL TERRITORIO\n" +
    "Aggiungi al comando il nome di:\n" +
    "• un comune: /viabilita Vignola\n" +
    "• una provincia: /viabilita Provincia Modena\n" +
    "• un'Unione: /viabilita Unione Terre di Castelli\n" +
    "• oppure: /viabilita vicino a me\n\n" +
    "💬 SCRIVI COME PARLI\n" +
    "• Traffico a Vignola\n" +
    "• Viabilità nella provincia di Modena\n" +
    "• Lavori in corso a Bologna\n" +
    "• Chiusure nell'Unione Terre di Castelli\n\n" +
    "🌦 METEO\n" +
    "/meteo — Condizioni meteo per Comune, Provincia o Unione\n" +
    "Esempi: /meteo Vignola, /meteo Provincia Modena, /meteo vicino a me\n" +
    "• Meteo domani oppure /meteo domani Bologna\n\n" +
    "🚨 ALLERTE\n" +
    "/allerte — Allerte meteo ufficiali per Regione, Provincia, Comune o Unione\n" +
    "Esempi: /allerte, /allerte Bologna, /allerte Provincia Modena\n" +
    "Puoi anche chiedere: «Ci sono allerte a Bologna?».\n\n" +
    "Puoi anche scrivere direttamente il nome di un Comune per ricevere il quadro generale.\n\n" +
    "Scrivi /comandi in qualsiasi momento per rivedere queste istruzioni.";

  bot.command(["help", "aiuto", "comandi"], async (ctx) => {
    await ctx.reply(helpMessage);
  });

  bot.command(["allerte", "allerta"], async (ctx) => {
    try {
      const argument = String(ctx.match ?? "").trim();
      const asksTomorrow = /\bdomani\b/i.test(argument);
      const location = argument.replace(/\b(?:domani|oggi|dopodomani)\b/gi, " ").replace(/\s+/g, " ").trim();
      const scope = location ? await resolveTrafficScope(location) : { kind: "all" as const };
      if (!scope) {
        await ctx.reply(await unknownTerritoryReply(argument));
        return;
      }
      await ctx.reply(await buildAlertSummary(await toAlertScope(scope), asksTomorrow ? 1 : 0));
    } catch (error) {
      console.error("Errore consultazione allerte SESAW:", error);
      await ctx.reply("Non riesco a leggere in questo momento le allerte pubbliche SESAW. Riprova tra qualche minuto.");
    }
  });

  bot.command("viabilita", async (ctx) => {
    try {
      const argument = String(ctx.match ?? "").trim();
      if (/^vicino a me$/i.test(argument)) {
        pendingLocationModes.set(ctx.chat.id, "traffic");
        if (ctx.chat.type !== "private") {
          await ctx.reply("Per condividere la posizione, apri una chat privata con SESAW e ripeti /viabilita vicino a me.");
          return;
        }
        await ctx.reply("Condividi la posizione attuale: la userò solo per individuare il tuo comune e i comuni confinanti. Non viene salvata.", {
          reply_markup: new Keyboard().requestLocation("📍 Condividi la posizione").resized().oneTime()
        });
        return;
      }
      const scope = argument ? await resolveTrafficScope(argument) : { kind: "all" as const };
      if (!scope) {
        await ctx.reply(await unknownTerritoryReply(argument));
        return;
      }
      const result = await buildTrafficList(await getPublicTrafficData(),1,encodeScope(scope));
      await ctx.reply(result.text,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore consultazione viabilità SESAW:",error);
      await ctx.reply("Non riesco a leggere in questo momento i dati pubblici della viabilità SESAW. Riprova tra qualche minuto.");
    }
  });

  bot.command("meteo", async (ctx) => {
    try {
      const argument = String(ctx.match ?? "").trim();
      if (/^vicino a me$/i.test(argument)) {
        pendingLocationModes.set(ctx.chat.id, "weather");
        if (ctx.chat.type !== "private") {
          await ctx.reply("Per condividere la posizione, apri una chat privata con SESAW e ripeti /meteo vicino a me.");
          return;
        }
        await ctx.reply("Condividi la posizione attuale: la userò solo per individuare il tuo Comune e consultare le relative previsioni. Non viene salvata.", {
          reply_markup: new Keyboard().requestLocation("📍 Condividi la posizione").resized().oneTime()
        });
        return;
      }
      const phenomenon = detectWeatherPhenomenon(argument);
      const asksTomorrow = /\bdomani\b/i.test(argument);
      const location = argument
        .replace(/\b(?:dove|sta|stai|posso|vedere|previsioni|meteo|neve|nevica|nevicare|nevicate|nevischio|pioggia|piove|piovera|debole|leggera|moderata|forte|rovesci|acquazzoni|temporali?|temporalesco|fulmini|nebbia|foschia|vento|ventoso|raffiche|gelo|gelate|ghiaccio)\b/gi, " ")
        .replace(/\b(?:domani|oggi|dopodomani)\b/gi, " ")
        .replace(/^(?:in|nel|nella|nello|a|ad|per)\s+/i, "")
        .replace(/\s+/g, " ").trim();
      const scope = location ? await resolveTrafficScope(location) : { kind: "all" as const };
      if (!scope) { await ctx.reply(await unknownTerritoryReply(location)); return; }
      const weatherScope = scope.kind === "province" ? { kind: "province" as const, code: scope.code }
        : scope.kind === "municipality" ? { kind: "municipality" as const, municipality: scope.municipality }
        : scope.kind === "union" ? { kind: "union" as const, unionName: await getUnionNameByIndex(scope.unionIndex) ?? "" }
        : { kind: "all" as const };
      const reply = asksTomorrow
        ? await buildWeatherDaySummary(weatherScope, 1)
        : phenomenon
          ? await buildWeatherPhenomenonSummary(weatherScope, phenomenon, detectRainIntensity(argument))
          : await buildWeatherSummary(weatherScope);
      await ctx.reply(reply);
    } catch (error) {
      console.error("Errore consultazione meteo SESAW:", error);
      await ctx.reply("Non riesco a leggere in questo momento le previsioni meteo SESAW. Riprova tra qualche minuto.");
    }
  });
  bot.command("chiusure", async (ctx) => {
    try {
      const argument=String(ctx.match??"").trim();
      const pageMatch=argument.match(/^\d+$/);
      if(/^vicino a me$/i.test(argument)) {
        pendingLocationModes.set(ctx.chat.id, "closures");
        if(ctx.chat.type!=="private") {
          await ctx.reply("Per condividere la posizione, apri una chat privata con SESAW e ripeti /chiusure vicino a me.");
          return;
        }
        await ctx.reply("Condividi la posizione attuale: la userò solo per individuare il tuo comune e i comuni confinanti. Non viene salvata.",{
          reply_markup:new Keyboard().requestLocation("📍 Condividi la posizione").resized().oneTime()
        });
        return;
      }
      let scope:ClosureScope={kind:"all"};
      if(!pageMatch&&argument) {
        const provinceCode=await resolveProvinceCode(argument);
        if(provinceCode) scope={kind:"province",code:provinceCode,label:PROVINCE_LABELS[provinceCode]??provinceCode};
        else {
          const union=await resolveUnion(argument);
          if(union) scope={kind:"union",unionIndex:union.index};
          else {
            const municipality=await resolveMunicipality(argument);
            if(!municipality) {
              await ctx.reply("Non riconosco provincia, comune o Unione. Prova /chiusure Provincia Modena, /chiusure Vignola oppure /chiusure Unione Terre di Castelli.");
              return;
            }
            scope={kind:"municipality",municipality:municipality.name,includeNeighbors:false};
          }
        }
      }
      const data=await getPublicTrafficData();
      const result=await buildClosureList(data,pageMatch?Number.parseInt(argument,10):1,encodeScope(scope));
      await ctx.reply(result.text,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore consultazione chiusure SESAW:",error);
      await ctx.reply("Non riesco a leggere in questo momento i dati pubblici della viabilità SESAW. Riprova tra qualche minuto.");
    }
  });

  bot.on("message:text", async (ctx, next) => {
    const originalText = ctx.message.text.trim();
    if (!originalText || originalText.startsWith("/")) return next();
    try {
      const text = await expandFollowUpMessage(ctx.chat.id, originalText);
      const lowerText = text.toLocaleLowerCase("it");
      const helpIntent = /^(?:comandi(?: disponibili)?|quali sono i comandi|cosa puoi fare|che cosa puoi fare|cosa sai fare|che cosa sai fare|aiuto|mi puoi aiutare)[?!.,\s]*$/i.test(lowerText);
      if (helpIntent) {
        await ctx.reply(helpMessage);
        return;
      }

      const greetingIntent = /^(?:ciao|salve|buongiorno|buonasera|buon pomeriggio|buona sera|hey|ehi|hola)[!,. \s]*$/i.test(lowerText);
      if (greetingIntent) {
        await ctx.reply("Ciao! 👋 Sono l’assistente informativo SESAW. Posso aiutarti con viabilità, chiusure stradali, meteo e allerte dell’Emilia-Romagna.\n\nScrivimi, ad esempio, «Traffico a Bologna» oppure «Che tempo fa a Modena?». Per tutti gli esempi scrivi /aiuto.");
        return;
      }

      const thanksIntent = /^(?:grazie|grazie mille|ti ringrazio|molte grazie|ok grazie|perfetto grazie)[!,. \s]*$/i.test(lowerText);
      if (thanksIntent) {
        await ctx.reply("Di nulla! 😊 Quando vuoi, chiedimi informazioni su viabilità, meteo o allerte in Emilia-Romagna.");
        return;
      }

      const bareMunicipalityText = text.replace(/[?!.,;:]+$/g, "").trim();
      const bareMunicipality = await resolveMunicipality(bareMunicipalityText);
      if (bareMunicipality) {
        await ctx.reply(await buildMunicipalityOverview(bareMunicipality.name));
        rememberConversation(ctx.chat.id, "Quadro generale");
        return;
      }

      const alertIntent = /\b(allerta|allerte|allertamento)\b/i.test(lowerText);
      if (alertIntent) {
        const asksTomorrow = /\bdomani\b/i.test(text);
        const location = text
          .replace(/[?!.,;:]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .replace(/^(?:per favore\s+)?(?:mi dici|dimmi|mostrami|fammi vedere|vorrei sapere|sai dirmi|ci sono|c'è|ci sono delle|quali sono)\s+/i, "")
          .replace(/^(?:le\s+)?allerte?(?:\s+meteo)?\s*/i, "")
          .replace(/\b(?:domani|oggi|dopodomani)\b/gi, " ")
          .replace(/^(?:nella|nello|nel|in|a|ad|per)\s+/i, "")
          .replace(/\s+/g, " ")
          .trim();
        const scope = !location || /^(?:emilia[- ]?romagna|tutta la regione|regione)$/i.test(location)
          ? { kind: "all" as const }
          : await resolveTrafficScope(location);
        if (!scope) {
          await ctx.reply(await unknownTerritoryReply(location));
          return;
        }
        await ctx.reply(await buildAlertSummary(await toAlertScope(scope), asksTomorrow ? 1 : 0));
        rememberConversation(ctx.chat.id, asksTomorrow ? "Allerte domani" : "Allerte");
        return;
      }

      const asksTomorrow = /\bdomani\b/i.test(text);
      const weatherIntent = /\b(meteo|previsioni|che tempo|tempo fa|tempo farà|tempo fara|piover|piove|piogg|piovigg|rovesci|acquazz|precipitaz|nevic|neve|nevischio|tempor|fulmin|nebbia|foschia|vento|raffich|gelo|gelate|temperature|fa caldo|fa freddo|dove)\b/i.test(lowerText);
      if (weatherIntent) {
        let location = text
          .replace(/[?!.,;:]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .replace(/^(?:per favore\s+)?(?:mi dici|dimmi|mostrami|fammi vedere|vorrei sapere|sai dirmi)\s+/i, "")
          .replace(/^(?:(?:il|la|le|lo)\s+)?(?:previsioni meteo|previsioni|meteo)\s*(?:di|del|della)?\s*/i, "")
          .replace(/^(?:che tempo (?:fa|farà|fara)|com'è il tempo|come sarà il tempo|come sara il tempo|dove sta piovendo|dove piove|dove nevica|dove|pioverà|piovera|piover|piove|nevica|temperature|vento)\s*/i, "")
          .replace(/^(?:nel comune di|comune di)\s+/i, "")
          .replace(/^nell['’]unione(?: dei comuni)?\s+/i, "Unione ")
          .replace(/^in unione\s+/i, "Unione ")
          .replace(/^(?:nella|nello|nel|in)\s+/i, "")
          .replace(/^(?:a|ad|per)\s+/i, "")
          .replace(/^(?:dove|in quali comuni|quali comuni)\s+/i, "")
          .replace(/\b(?:c'è|ce|ci sono|si verifica|si verificano)\b/gi, " ")
          .replace(/\b(?:neve|nevica|nevicare|nevicate|nevischio|pioggia|piove|piovera|piovendo|pioviggine|debole|leggera|moderata|forte|rovesci|acquazzoni|precipitazioni|temporali?|temporalesco|fulmini|nebbia|foschia|vento|raffiche|gelo|gelate|ghiaccio)\b/gi, " ")
          .replace(/\b(?:domani|oggi|dopodomani)\b/gi, " ")
          .replace(/^(?:nella|nello|nel|in|a|ad|per|di)\s+/i, "")
          .replace(/\s+/g, " ")
          .trim();
        // La regione intera e le richieste senza località usano il riepilogo regionale.
        const asksWholeRegion = /emilia[- ]?romagna|tutta la regione/i.test(text);
        const scope = asksWholeRegion || !location
          ? { kind: "all" as const }
          : await resolveTrafficScope(location);
        if (!scope) { await ctx.reply(await unknownTerritoryReply(location)); return; }
        const weatherScope = scope.kind === "province" ? { kind: "province" as const, code: scope.code }
          : scope.kind === "municipality" ? { kind: "municipality" as const, municipality: scope.municipality }
          : scope.kind === "union" ? { kind: "union" as const, unionName: await getUnionNameByIndex(scope.unionIndex) ?? "" }
          : { kind: "all" as const };
        const phenomenon = detectWeatherPhenomenon(text);
        const reply = asksTomorrow
          ? await buildWeatherDaySummary(weatherScope, 1)
          : phenomenon
            ? await buildWeatherPhenomenonSummary(weatherScope, phenomenon, detectRainIntensity(text))
            : await buildWeatherSummary(weatherScope);
        await ctx.reply(reply);
        const weatherPrefix: Record<string, string> = {
          snow: "Neve", rain: "Pioggia", storm: "Temporali",
          fog: "Nebbia", wind: "Vento", frost: "Gelo"
        };
        const intensity = detectRainIntensity(text);
        const prefix = phenomenon === "rain" && intensity
          ? `${intensity === "weak" ? "Pioggia debole" : intensity === "moderate" ? "Pioggia moderata" : "Pioggia forte"}`
          : phenomenon ? weatherPrefix[phenomenon] : "Meteo";
        rememberConversation(ctx.chat.id, prefix);
        return;
      }
      const parsed = await parseNaturalTrafficRequest(text);
      if (!parsed) {
        await ctx.reply("Scrivi il nome di un Comune per il quadro generale, oppure chiedimi viabilità, meteo, previsioni di domani o allerte. Scrivi /aiuto per gli esempi.");
        return;
      }
      if (!parsed.scope) {
        await ctx.reply(await unknownTerritoryReply(parsed.unresolvedTerritory ?? ""));
        return;
      }
      const result = await buildTrafficList(await getPublicTrafficData(),1,encodeScope(parsed.scope),parsed.category);
      await ctx.reply(result.text,{reply_markup:result.keyboard});
      rememberConversation(ctx.chat.id, getTrafficContextPrefix(parsed.category));
    } catch(error) {
      console.error("Errore interpretazione richiesta SESAW:",error);
      await ctx.reply("Non riesco a elaborare la richiesta in questo momento. Prova con /viabilita oppure /aiuto.");
    }
  });

  bot.on("message:location",async(ctx)=>{
    try {
      const {latitude,longitude}=ctx.message.location;
      const municipality=await findMunicipalityAtCoordinates(latitude,longitude);
      if(!municipality) {
        await ctx.reply("Non riesco a individuare un comune dell'Emilia-Romagna in questa posizione. Puoi usare /chiusure seguito dal nome di un comune o di una provincia.",{reply_markup:new Keyboard().remove()});
        return;
      }
      const scope:ClosureScope={kind:"municipality",municipality,includeNeighbors:true};
      const mode = pendingLocationModes.get(ctx.chat.id) ?? "closures";
      pendingLocationModes.delete(ctx.chat.id);
      if (mode === "weather") {
        const result = await buildWeatherSummary({ kind: "municipality", municipality });
        await ctx.reply(`📍 Posizione individuata: ${municipality}.\n\n${result}`, { reply_markup: new Keyboard().remove() });
        return;
      }
      const data=await getPublicTrafficData();
      if (mode === "traffic") {
        const result = await buildTrafficList(data,1,encodeScope(scope));
        await ctx.reply(`📍 Posizione individuata: ${municipality}. Sono incluse anche le segnalazioni dei comuni confinanti.\n\n${result.text}`,{reply_markup:result.keyboard});
      } else {
        const result=await buildClosureList(data,1,encodeScope(scope));
        await ctx.reply(`📍 Posizione individuata: ${municipality}. Sono incluse anche le segnalazioni dei comuni confinanti.\n\n${result.text}`,{reply_markup:result.keyboard});
      }
    } catch(error) {
      console.error("Errore elaborazione posizione SESAW:",error);
      await ctx.reply("Non riesco a elaborare la posizione. Riprova oppure indica direttamente il comune con /chiusure.",{reply_markup:new Keyboard().remove()});
    }
  });

  bot.callbackQuery(/^incidentinfo:(-?\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const id = Number.parseInt(ctx.match[1], 10);
      const data = await getPublicTrafficData();
      const incident = data.incidents.find((item) => item.id === id);
      if (!incident) {
        await ctx.reply("Questa segnalazione non è più presente nei dati pubblici SESAW.");
        return;
      }
      await ctx.reply(formatClosureDetails(incident));
    } catch (error) {
      console.error("Errore apertura dettagli segnalazione SESAW:", error);
      await ctx.reply("Non riesco a recuperare i dettagli della segnalazione. Riprova tra poco.");
    }
  });

  bot.callbackQuery(/^trafficpage:(\d+):([^:]+):([^:]+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const result = await buildTrafficList(await getPublicTrafficData(),Number.parseInt(ctx.match[1],10),ctx.match[2],ctx.match[3]);
      await ctx.editMessageText(result.text,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore cambio pagina viabilità SESAW:",error);
      await ctx.reply("Non riesco ad aggiornare l'elenco. Riprova con /viabilita.");
    }
  });

  bot.callbackQuery(/^page:(\d+)(?::(.+))?$/,async(ctx)=>{
    await ctx.answerCallbackQuery();
    try {
      const data=await getPublicTrafficData();
      const result=await buildClosureList(data,Number.parseInt(ctx.match[1],10),ctx.match[2]??"a");
      await ctx.editMessageText(result.text,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore cambio pagina chiusure SESAW:",error);
      await ctx.reply("Non riesco ad aggiornare l'elenco. Riprova con /chiusure.");
    }
  });

  bot.command("stop", async (ctx) => {
    await ctx.reply(
      "Le notifiche automatiche non sono ancora attive. " +
      "Quando saranno disponibili potrai gestirle da qui."
    );
  });

  bot.catch((error) => {
    console.error("Errore durante la gestione di un aggiornamento Telegram:", error);
  });

  return bot;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return new Response("SESAW Telegram Bot online", {
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    // Diagnostica temporanea: mostra solo la presenza dei segreti, mai i loro valori.
    if (url.pathname === "/health/config" && request.method === "GET") {
      return Response.json({
        botToken: Boolean(env.TELEGRAM_BOT_TOKEN),
        webhookSecret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        setupKey: Boolean(env.WEBHOOK_SETUP_KEY)
      });
    }

    if (url.pathname === "/admin/register-webhook" && request.method === "POST") {
      if (
        !env.WEBHOOK_SETUP_KEY ||
        request.headers.get("authorization") !== `Bearer ${env.WEBHOOK_SETUP_KEY}`
      ) {
        return new Response("Non autorizzato", { status: 401 });
      }

      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Configurazione Telegram incompleta", { status: 503 });
      }

      const webhookUrl = `${url.origin}/telegram/webhook`;
      const telegramResponse = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: webhookUrl,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET,
            allowed_updates: ["message", "callback_query"]
          })
        }
      );

      const result = await telegramResponse.text();
      return new Response(result, {
        status: telegramResponse.ok ? 200 : 502,
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Configurazione Telegram incompleta", { status: 503 });
      }

      const bot = createBot(env.TELEGRAM_BOT_TOKEN);
      const handleUpdate = webhookCallback(bot, "cloudflare-mod", {
        secretToken: env.TELEGRAM_WEBHOOK_SECRET
      });

      return handleUpdate(request);
    }

    return new Response("Not found", { status: 404 });
  }
};

// SESAW-CLOUDFLARE-DEPLOY-TEST-2026-12-22
