# SESAW Telegram Bot

Bot Telegram SESAW, ospitato su Cloudflare Workers.

## Stato del progetto

Struttura iniziale pronta per Cloudflare Workers. Il bot risponde ai comandi di avvio e aiuto; le funzioni di consultazione e le notifiche non sono ancora state implementate.

## Architettura

- Cloudflare Workers esegue il bot online.
- Telegram invia gli aggiornamenti al Worker tramite webhook.
- grammY gestisce i comandi Telegram.
- I dati SESAW saranno letti dai JSON pubblici già esistenti, senza interrogazioni Supabase per ogni utente.
- Le preferenze Telegram saranno indipendenti da quelle del sito.
- Il progetto potrà esporre in futuro servizi riutilizzabili dalla pagina web SESAW dedicata a notizie e immagini; quella parte sarà progettata separatamente.

## Distribuzione

Il progetto usa Wrangler e il file `wrangler.jsonc`. Può essere distribuito da Cloudflare Workers Builds collegando questo repository GitHub, oppure con Wrangler da un ambiente di sviluppo.

### Segreti richiesti sul Worker

Configurare in Cloudflare, come **Secret** e non come variabili in chiaro:

- `TELEGRAM_BOT_TOKEN`: token ricevuto da BotFather.
- `TELEGRAM_WEBHOOK_SECRET`: stringa casuale composta da caratteri alfanumerici, trattini o underscore.
- `WEBHOOK_SETUP_KEY`: chiave amministrativa casuale, diversa dal token Telegram.

Non inserire mai i valori reali in GitHub.

### Endpoint

- `GET /health`: controllo di disponibilità.
- `POST /telegram/webhook`: riceve gli aggiornamenti Telegram e verifica il secret token.
- `POST /admin/register-webhook`: registra il webhook su Telegram; richiede l'header `Authorization: Bearer <WEBHOOK_SETUP_KEY>`.

## Comandi iniziali

- `/start`
- `/help`
- `/stop`

## Dati SESAW

Il bot dovrà leggere il manifest e i JSON già pubblicati da SESAW. Prima di implementare i lettori verranno verificati gli URL e gli schemi reali dei file pubblicati.

## Sicurezza

I segreti sono conservati nelle impostazioni Cloudflare del Worker. Non pubblicare token, chiavi o file locali con credenziali.
