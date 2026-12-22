import { Bot, webhookCallback } from "grammy";

interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  WEBHOOK_SETUP_KEY: string;
}

function createBot(token: string) {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "Benvenuto nel bot Telegram SESAW!\n\n" +
      "Il collegamento è attivo. Stiamo preparando i servizi di consultazione.\n\n" +
      "Usa /help per vedere i comandi disponibili."
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      "Comandi disponibili:\n" +
      "/start – Avvia il bot\n" +
      "/help – Mostra i comandi disponibili\n" +
      "/stop – Gestione notifiche"
    );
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
            allowed_updates: ["message"]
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
