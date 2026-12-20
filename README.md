# SESAW Telegram Bot

Telegram ufficiale SESAW - servizi e informazioni per l'Emilia-Romagna.

Questo repository contiene il progetto autonomo del bot Telegram SESAW.

## Stato del progetto

Fase iniziale: struttura tecnica creata. Il bot non è ancora collegato a Telegram e non invia notifiche.

## Obiettivi

- Consultare viabilità, meteo, eventi e interventi SESAW.
- Leggere i dati dai JSON pubblici del sito, evitando richieste Supabase per ogni utente.
- Gestire preferenze Telegram indipendenti da quelle del sito.
- Riutilizzare, quando disponibili, le mappe generate dal progetto SESAW-Maps.
- Mantenere token e credenziali fuori dal repository.

## Requisiti

- Node.js 22 o superiore
- npm

## Avvio in sviluppo

1. Copiare `.env.example` in `.env`.
2. Inserire in `.env` il token ottenuto da BotFather.
3. Installare le dipendenze con `npm install`.
4. Avviare il controllo TypeScript con `npm run typecheck`.

In questa fase non è ancora configurato l'avvio del bot Telegram: non viene aperta alcuna connessione e non parte alcun polling o webhook.

## Comandi previsti

- `/start`
- `/comuni`
- `/meteo`
- `/viabilita`
- `/eventi`
- `/interventi`
- `/impostazioni`
- `/stop`

## Documentazione

Vedi [docs/ARCHITETTURA.md](docs/ARCHITETTURA.md) per i principi, le decisioni aperte e le fasi di sviluppo.

## Sicurezza

Non inserire mai il token Telegram o altre credenziali nei file versionati. Il file `.env` è escluso da Git.