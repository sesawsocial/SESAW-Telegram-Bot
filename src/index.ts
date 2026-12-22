import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";
import { findMunicipalityAtCoordinates, getAdjacentMunicipalities, getMunicipalitiesInUnion, getUnionNameByIndex, normalizeMunicipalityName, resolveMunicipality, resolveProvinceCode, resolveUnion } from "./territory";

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
const EMILIA_ROMAGNA_PROVINCES = new Set([
  "BO", "FE", "FC", "MO", "PR", "PC", "RA", "RE", "RN"
]);
const TRAFFIC_CACHE_TTL_MS = 2 * 60 * 1000;
const RESULTS_PER_PAGE = 8;

let trafficCache: { data: TrafficDocument; expiresAt: number } | null = null;
let trafficLoadPromise: Promise<TrafficDocument> | null = null;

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
  const text = [
    incident.localized_description,
    incident.event_description
  ].filter(Boolean).join(" ").toLowerCase();

  if (/incident|collision|crash|tampon|scontro/.test(text)) {
    return "incidenti";
  }
  if (/roadwork|work|lavori|cantiere|manutenzione/.test(text)) {
    return "lavori";
  }
  if (
    /closed|closure|chius|blocked|bloccata|bloccato|senso unico alternato|restringimento|corsie strette|corsia stretta/.test(text)
  ) {
    return "chiusure";
  }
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
    `${index}. ${getClosureDescription(incident)}`,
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

  return [
    `⛔ ${description}`,
    "",
    `📍 Comune: ${getClosurePlace(incident)}`,
    roads ? `🛣 Strada: ${roads}` : null,
    route ? `📌 Tratto: ${route}` : null,
    originalDescription ? `Descrizione originale: ${originalDescription}` : null,
    `🕒 Inizio: ${formatItalianDate(incident.start_time)}`,
    incident.end_time ? `🏁 Fine prevista: ${formatItalianDate(incident.end_time)}` : "🏁 Fine prevista: non indicata",
    incident.source ? `Fonte: ${incident.source}` : null,
    `ID segnalazione SESAW: ${incident.id}`,
    "",
    "Informazioni automatiche: verificare sempre la segnaletica e le comunicazioni degli enti competenti."
  ].filter((line) => line !== null).join("\n");
}

type ClosureScope =
  | { kind: "all" }
  | { kind: "province"; code: string; label: string }
  | { kind: "municipality"; municipality: string; includeNeighbors: boolean }\n  | { kind: "union"; unionIndex: number };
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
  if(key.startsWith("u-")) { const index=Number.parseInt(key.slice(2),10); return Number.isInteger(index)&&index>=0?{kind:"union",unionIndex:index}:{kind:"all"}; }\n  if(key.startsWith("m-")||key.startsWith("n-")) {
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
async function scopeHeading(scope:ClosureScope):Promise<string> {\n  if(scope.kind==="union") return `UNIONE ${(await getUnionNameByIndex(scope.unionIndex)??"DI COMUNI").toLocaleUpperCase("it")}`;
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
    const label=`${startIndex+index+1}. ${getClosureDescription(incident)} — ${getClosurePlace(incident)}`;
    keyboard.text(label.slice(0,60),`detail:${incident.id}:${safePage}:${scopeKey}`).row();
  });
  if(safePage>1) keyboard.text("← Precedente",`page:${safePage-1}:${scopeKey}`);
  if(safePage<totalPages) keyboard.text("Successiva →",`page:${safePage+1}:${scopeKey}`);
  const heading=`⛔ CHIUSURE STRADALI — ${await scopeHeading(scope)}\nSegnalazioni attive: ${closures.length}\nPagina ${safePage}/${totalPages}\n\n`;
  const body=pageItems.map((incident,index)=>formatClosure(incident,startIndex+index+1)).join("\n\n");
  const footer=`\n\nDati SESAW aggiornati: ${formatItalianDate(data.generated_at)}\n`+
    (safePage<totalPages?"Seleziona una segnalazione oppure passa alla pagina successiva.":"Seleziona una segnalazione per aprire i dettagli.");
  return {text:closures.length?heading+body+footer:`Al momento non risultano chiusure stradali attive per ${await scopeHeading(scope)}.`,keyboard};
}

function createBot(token: string) {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "Benvenuto nel bot Telegram SESAW!\n\n" +
      "Il collegamento è attivo. Puoi già consultare le chiusure stradali attualmente valide in Emilia-Romagna con /chiusure.\n\n" +
      "Usa /help per vedere i comandi disponibili."
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      "Comandi disponibili:\n" +
      "/start – Avvia il bot\n" +
      "/help – Mostra i comandi disponibili\n" +
      "/chiusure – Tutta Emilia-Romagna\n" +
      "/chiusure Provincia Modena – Filtra per provincia\n" +
      "/chiusure Vignola – Filtra per comune\n" +\n      "/chiusure Unione Terre di Castelli – Filtra per Unione di Comuni\n" +
      "/chiusure vicino a me – Posizione e comuni confinanti\n" +
      "/chiusure 2 – Mostra la pagina successiva\n" +
      "/stop – Gestione notifiche"
    );
  });

  bot.command("chiusure", async (ctx) => {
    try {
      const argument=String(ctx.match??"").trim();
      const pageMatch=argument.match(/^\d+$/);
      if(/^vicino a me$/i.test(argument)) {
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

  bot.on("message:location",async(ctx)=>{
    try {
      const {latitude,longitude}=ctx.message.location;
      const municipality=await findMunicipalityAtCoordinates(latitude,longitude);
      if(!municipality) {
        await ctx.reply("Non riesco a individuare un comune dell'Emilia-Romagna in questa posizione. Puoi usare /chiusure seguito dal nome di un comune o di una provincia.",{reply_markup:new Keyboard().remove()});
        return;
      }
      const data=await getPublicTrafficData();
      const scope:ClosureScope={kind:"municipality",municipality,includeNeighbors:true};
      const result=await buildClosureList(data,1,encodeScope(scope));
      await ctx.reply(`📍 Posizione individuata: ${municipality}. Sono incluse anche le segnalazioni dei comuni confinanti.\n\n${result.text}`,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore elaborazione posizione SESAW:",error);
      await ctx.reply("Non riesco a elaborare la posizione. Riprova oppure indica direttamente il comune con /chiusure.",{reply_markup:new Keyboard().remove()});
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

  bot.callbackQuery(/^detail:(\d+):(\d+)(?::(.+))?$/,async(ctx)=>{
    await ctx.answerCallbackQuery();
    try {
      const id=Number.parseInt(ctx.match[1],10);
      const page=Number.parseInt(ctx.match[2],10);
      const scopeKey=ctx.match[3]??"a";
      const data=await getPublicTrafficData();
      const closures=await filterClosuresByScope(getActiveClosures(data),decodeScope(scopeKey));
      const incident=closures.find(item=>item.id===id);
      if(!incident) {
        await ctx.reply("Questa segnalazione non risulta più attiva nell'area selezionata. Aggiorna l'elenco con /chiusure.");
        return;
      }
      await ctx.editMessageText(formatClosureDetails(incident),{reply_markup:new InlineKeyboard().text("← Torna all'elenco",`back:${page}:${scopeKey}`)});
    } catch(error) {
      console.error("Errore apertura dettaglio chiusura SESAW:",error);
      await ctx.reply("Non riesco a recuperare i dettagli della segnalazione. Riprova.");
    }
  });

  bot.callbackQuery(/^back:(\d+)(?::(.+))?$/,async(ctx)=>{
    await ctx.answerCallbackQuery();
    try {
      const data=await getPublicTrafficData();
      const result=await buildClosureList(data,Number.parseInt(ctx.match[1],10),ctx.match[2]??"a");
      await ctx.editMessageText(result.text,{reply_markup:result.keyboard});
    } catch(error) {
      console.error("Errore ritorno all'elenco chiusure SESAW:",error);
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
