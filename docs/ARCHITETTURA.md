# Architettura del bot Telegram SESAW

## Obiettivo

Realizzare un bot Telegram online su Cloudflare Workers, autonomo dal sito ma capace di consultare i dati pubblici SESAW.

## Esecuzione

- Cloudflare Workers con webhook Telegram.
- grammY per la gestione degli aggiornamenti e dei comandi.
- Nessun computer personale deve restare acceso.
- Nessun polling continuo.
- Il webhook è protetto dal secret token verificato da grammY.

## Segreti Cloudflare

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `WEBHOOK_SETUP_KEY`

Tutti e tre devono essere configurati come Secret sul Worker, mai salvati nel repository.

## Endpoint

- `GET /health`: verifica disponibilità.
- `POST /telegram/webhook`: ingresso aggiornamenti Telegram.
- `POST /admin/register-webhook`: registrazione protetta del webhook tramite Telegram Bot API.

## Dati

- I dati di viabilità, meteo, eventi e interventi saranno letti dai JSON pubblici SESAW già esistenti.
- Prima di implementare i lettori, verificare manifest, URL e schemi realmente pubblicati.
- Le preferenze Telegram saranno indipendenti dalle preferenze del sito.
- Non interrogare Supabase per ogni utente/comando.
- Persistenza delle preferenze da valutare successivamente (Cloudflare D1 o KV, in base ai requisiti).

## Funzioni iniziali

- /start
- /help
- /stop

## Fasi successive

1. Pubblicazione del Worker da GitHub/Cloudflare.
2. Configurazione dei tre segreti.
3. Registrazione del webhook e prova diretta su Telegram.
4. Verifica dei JSON pubblici SESAW.
5. Comandi di consultazione.
6. Preferenze e notifiche senza duplicati.
7. Riutilizzo delle mappe e collegamenti SESAW.

## Integrazione web futura

Il progetto potrà fornire servizi riutilizzabili dalla pagina web SESAW dedicata a notizie e immagini. Il disegno di quella pagina e del relativo flusso editoriale resta separato da questo progetto Telegram.
