# SESAW Telegram Bot

Bot Telegram SESAW, ospitato su Cloudflare Workers.

## Funzioni disponibili

- Consultazione delle chiusure stradali attive in tutta l'Emilia-Romagna.
- Filtro delle chiusure per tutte le 9 province e i 330 comuni dell'Emilia-Romagna.\n- Filtro per Unione di Comuni, usando le denominazioni presenti nel territorio.json pubblico SESAW.
- Ricerca "vicino a me" tramite condivisione volontaria della posizione Telegram.
- Per la ricerca GPS, individuazione del comune tramite i confini GeoJSON già usati da SESAW e inclusione dei comuni confinanti.
- Elenco paginato e apertura del dettaglio delle singole segnalazioni.

## Comandi

- `/start` – Avvia il bot.
- `/help` – Mostra i comandi.
- `/chiusure` – Tutte le chiusure attive in Emilia-Romagna.
- `/chiusure Provincia Modena` – Chiusure della provincia indicata.
- `/chiusure Vignola` – Chiusure del comune indicato (il riconoscimento copre tutti i 330 comuni).\n- `/chiusure Unione Terre di Castelli` – Chiusure dei comuni appartenenti all'Unione indicata.
- `/chiusure vicino a me` – Richiede la posizione una tantum e mostra il comune individuato e i comuni confinanti.
- `/chiusure 2` – Pagina successiva dell'elenco generale.
- `/stop` – Gestione notifiche (funzione ancora da attivare).

## Architettura e dati

- Cloudflare Workers esegue il bot online.
- Telegram invia gli aggiornamenti al Worker tramite webhook.
- grammY gestisce i comandi Telegram.
- Le segnalazioni vengono lette dal manifest e dai JSON pubblici SESAW: `https://sesaw-dati-pubblici.pages.dev`.
- I filtri territoriali riutilizzano la logica geografica di SESAW: GeoJSON dei confini comunali, CSV delle adiacenze e `territorio.json` pubblico con comuni, province e Unioni.
- Il CSV `data/Confini comuni ER.csv` è una copia versionata del file sorgente `public/data/Confini comuni ER.csv` del repository privato SESAW. Se il file sorgente viene aggiornato, anche questa copia deve essere sincronizzata.
- Le coordinate GPS vengono elaborate per individuare il comune e non vengono salvate dal bot.
- Nessuna interrogazione Supabase viene effettuata dal bot per queste funzioni.

## Distribuzione

Il progetto usa Wrangler e `wrangler.jsonc`. Può essere distribuito da Cloudflare Workers Builds collegando questo repository GitHub, oppure con Wrangler da un ambiente di sviluppo.

### Segreti richiesti sul Worker

Configurare in Cloudflare, come **Secret** e non come variabili in chiaro:

- `TELEGRAM_BOT_TOKEN`: token ricevuto da BotFather.
- `TELEGRAM_WEBHOOK_SECRET`: secret token del webhook Telegram.
- `WEBHOOK_SETUP_KEY`: chiave amministrativa, diversa dal token Telegram.

Non inserire mai i valori reali in GitHub.

### Endpoint

- `GET /health`: controllo di disponibilità.
- `GET /health/config`: mostra solo la presenza dei segreti, mai i valori.
- `POST /telegram/webhook`: riceve gli aggiornamenti Telegram e verifica il secret token.
- `POST /admin/register-webhook`: registra il webhook su Telegram; richiede l'header `Authorization: Bearer <WEBHOOK_SETUP_KEY>`.

## Sicurezza e privacy

La posizione viene richiesta solo quando l'utente invia `/chiusure vicino a me`. La condivisione è volontaria e puntuale: non viene attivato alcun tracciamento continuo né viene memorizzata una preferenza GPS.
