# Funzione client-portal: correzione da pubblicare

Questa cartella contiene la funzione che fa funzionare il portale delle persone che
segui (la pagina `client.html`, quella che si apre con il link personale). Gira su
Supabase, non su Netlify: **pubblicare il sito su Netlify non la aggiorna**. Va
pubblicata a parte, con il comando qui sotto, e **solo con l'ok del coach**.

## Che cosa cambia

- **Messaggi**: il portale mostra, conta e segna come letti solo i messaggi del
  trainer a cui appartiene il link. Prima bastava il codice del link: un altro
  account FitFlow che conosceva quel codice poteva far comparire messaggi «del
  Trainer» o bloccare l'invio dei messaggi della persona seguita.
- **Dati mandati al portale**: non arrivano più cognome, email e prezzo del percorso
  (il portale non li mostrava). Orari, date, durate e codici delle lezioni arrivano
  solo se hanno la forma giusta (per esempio «10:00», «2026-12-01», «60»,
  «lesson_ab12cd34_lx9k2p»): così un valore costruito apposta da un altro account
  non può far eseguire codice nella pagina del portale, nemmeno nella `client.html`
  pubblicata oggi.
- **Guasto della tabella dei link**: se la tabella dei link non risponde, il portale
  dice «errore» invece di cercare il codice nei dati di tutti gli account.
- **Libreria a versione fissa** (2.119.0, la stessa di app.html e client.html).

Per il coach e per le persone seguite non cambia nulla di visibile.

## 1. Prima di pubblicare: controllo (sola lettura)

Supabase → SQL Editor → incolla tutto il file
`supabase/checks/portal_messages_check.sql` → Run. Esce una tabellina di quattro
righe, solo numeri:

- riga 2, «Messaggi di un account diverso da chi ha il link», deve essere **0**, e
  così le righe 3 e 4 (sono una parte della riga 2). Se non è 0, qualcuno ha già
  scritto nel portale di una persona non sua: fermarsi e farlo vedere a chi segue la
  parte tecnica.
- riga 1, «Messaggi senza account», di solito è 0. Se non lo è, quei messaggi dopo la
  pubblicazione non compaiono più nel portale (il coach già oggi non li vede).

Poi, sempre in sola lettura, `supabase/checks/portal_lesson_formats_check.sql`: conta
le lezioni salvate con codice, data, orario o durata in una forma che la nuova
funzione non manda più al portale (per esempio arrivate da un backup importato).
Righe 2, 4, 5 e 6, colonna «di_cui_spariscono»: devono dire **0**. Se non è 0,
fermarsi: dopo la pubblicazione quelle lezioni si vedrebbero senza «Sposta» e
«Disdici» funzionanti, senza ora, con «55 min» o non si vedrebbero più.

## 2. Pubblicare

**Dal pannello di Supabase, senza installare nulla.** Edge Functions → client-portal:

1. In alto a destra **Download**: si salva una copia della versione online adesso,
   che serve per tornare indietro.
2. Nella scheda **Settings** della funzione (in versioni più vecchie del pannello
   **Details**) annotare se la verifica del JWT («Enforce JWT Verification», o
   «Verify JWT») è accesa o spenta, senza cambiarla.
3. Nella scheda **Code** sostituire tutto il testo di `index.ts` con quello del file
   `index.ts` di questa cartella, poi **Deploy updates**.
4. Controllare che la verifica del JWT sia rimasta com'era.

Il pannello non tiene le versioni precedenti: per tornare indietro si rimette il testo
della copia scaricata al punto 1 (in mancanza, quello del commit 3147940) e si preme di
nuovo **Deploy updates**.

**In alternativa, dal Terminale**, dentro la cartella `DSWORLD APP github test new`, con
la Supabase CLI già collegata al progetto (`supabase link`):

```bash
supabase functions deploy client-portal --project-ref gnyakpvhbhzadqaggjba
```

Netlify non pubblica questa funzione: serve il pannello o questo comando.

Se la funzione era stata pubblicata in passato con l'opzione `--no-verify-jwt`
(si vede in Supabase → Edge Functions → client-portal → Settings: «Enforce JWT
Verification», o «Verify JWT», spento),
aggiungere la stessa opzione al comando, così il comportamento resta quello di prima.

## 3. Subito dopo

- Aprire il link del portale di una persona seguita (anche una di prova): devono
  comparire lezioni, pacchetto e messaggi come prima, e un messaggio di prova deve
  arrivare al coach. Su una lezione futura «Sposta» deve aprire la sua finestra (si
  può chiudere senza inviare).
- Dopo aver pubblicato anche le correzioni di `client.html`, si può eseguire
  `supabase/checks/portal_payload_check.sql` (sola lettura): nessuna riga vuol dire
  che nei dati non c'è codice nascosto.

## Nota per chi segue la parte tecnica

Il commento «ROLLBACK» in fondo a
`supabase/migrations/20261113080000_client_portal_links.sql` è stato aggiornato:
dopo questa pubblicazione la funzione non torna più alla ricerca di prima, e senza
la tabella dei link il vecchio portale risponde «Errore database». Quindi la
tabella dei link non va mai tolta finché questa versione è online.
