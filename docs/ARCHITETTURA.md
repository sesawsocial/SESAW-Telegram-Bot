# Architettura iniziale

## Obiettivo

Realizzare un bot Telegram separato dal sito SESAW, che consulti i dati pubblici pubblicati dal sito senza interrogare Supabase per ogni utente.

## Principi

- Il bot è un progetto autonomo, in questo repository.
- I dati di viabilità, meteo, eventi e interventi saranno letti dai JSON pubblici SESAW.
- Prima di implementare i lettori JSON, verificare manifest, URL e schemi realmente pubblicati.
- Le preferenze Telegram saranno indipendenti dalle preferenze del sito.
- Token e credenziali saranno conservati solo in variabili d'ambiente o segreti del servizio.
- Nessun polling o webhook verrà attivato finché non saranno scelti hosting e modalità di esecuzione.
- Le immagini delle mappe dovranno riutilizzare, quando disponibili, quelle prodotte dal progetto SESAW-Maps.

## Comandi previsti

- /start
- /comuni
- /meteo
- /viabilita
- /eventi
- /interventi
- /impostazioni
- /stop

## Decisioni ancora aperte

- Hosting e modalità polling/webhook.
- Persistenza delle preferenze (valutare SQLite o Cloudflare D1).
- Framework Telegram, se necessario, oppure uso diretto della Telegram Bot API.
- Frequenza di aggiornamento e strategia di cache.

## Regole di coerenza con il sito

- La logica di validità degli avvisi deve essere verificata sul codice e sui JSON effettivi del sito prima di essere replicata.
- Per la viabilità, il sito usa la data start_time per la regola di anzianità; non sostituirla con time_validity.
- Le categorie selezionate dall'utente costituiscono un filtro distinto dalle regole temporali.
- Per gli avvisi meteo, verificare la selezione del bollettino attivo secondo la logica del sito prima di implementarla.

## Fasi

1. Struttura minima e configurazione del progetto.
2. Verifica dei JSON pubblici SESAW e dei relativi schemi.
3. Lettura dati e cache condivisa.
4. Comandi di consultazione.
5. Preferenze e notifiche senza duplicati.
6. Generazione/riuso delle mappe e collegamenti al sito.
7. Scelta hosting e attivazione del bot.