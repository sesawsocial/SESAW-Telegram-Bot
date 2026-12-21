import "dotenv/config";
import { Bot } from "grammy";

const token = process.env.TELEGRAM_BOT_TOKEN;

if (!token) {
  console.error("TELEGRAM_BOT_TOKEN non impostato. Configura il file .env.");
  process.exit(1);
}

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
    "/help – Mostra questo messaggio\n" +
    "/stop – Informazioni sulla gestione delle notifiche"
  );
});

bot.command("stop", async (ctx) => {
  await ctx.reply(
    "Non hai ancora attivato notifiche automatiche. " +
    "Quando saranno disponibili potrai gestirle da qui."
  );
});

bot.catch((error) => {
  console.error("Errore durante la gestione di un aggiornamento Telegram:", error);
});

async function main() {
  const me = await bot.api.getMe();
  console.log(`Bot collegato: @${me.username}`);

  await bot.api.setMyCommands([
    { command: "start", description: "Avvia il bot SESAW" },
    { command: "help", description: "Mostra i comandi disponibili" },
    { command: "stop", description: "Gestione notifiche" }
  ]);

  await bot.start({
    onStart: () => console.log("Polling Telegram avviato.")
  });
}

main().catch((error) => {
  console.error("Impossibile avviare il bot Telegram:", error);
  process.exit(1);
});
