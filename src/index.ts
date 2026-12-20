import "dotenv/config";

const token = process.env.TELEGRAM_BOT_TOKEN;

if (!token) {
  console.log("SESAW Telegram Bot: configurazione iniziale.");
  console.log("TELEGRAM_BOT_TOKEN non impostato. Nessun bot avviato.");
  process.exit(0);
}

console.log("SESAW Telegram Bot: token presente.");
console.log("Il collegamento a Telegram verrà configurato in un passaggio successivo.");