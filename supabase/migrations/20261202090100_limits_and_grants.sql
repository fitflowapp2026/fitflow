-- ════════════════════════════════════════════════════════════════════
-- APPLICATA al progetto FITFLOW il 2026-12-06, dall'SQL Editor di Supabase, con
-- l'ok del coach (nome migrazione: limits_and_grants): «Success». Controllo dopo
-- (supabase/checks/limiti_check.sql): righe da 10 a 15 SI, le altre come prima;
-- supabase/checks/rls_audit.sql: regole e permessi di tutte le tabelle come previsti.
--
-- PRIMA DI APPLICARLA: eseguire supabase/checks/limiti_check.sql (sola
-- lettura) e confermare i limiti scritti qui sotto con i numeri veri. I valori
-- di questo file sono scelti larghi, senza aver visto i dati veri: vanno
-- confermati con quel controllo. Se il controllo dice che qualcosa supera un
-- limite, NON applicare: alzare prima il limite in questo file.
-- DOPO: rieseguire limiti_check.sql (righe da 10 a 15 SI) e
-- supabase/checks/rls_audit.sql.
--
-- A COSA SERVE
-- Oggi chiunque si registri può scrivere nell'archivio online più di quanto
-- serve all'app, fino a riempirlo e bloccarlo per tutti. Questa migrazione
-- mette dei limiti che nell'uso normale non si notano:
--   1. messaggi del portale (client_messages): dal browser un trainer può
--      scrivere solo messaggi «trainer», solo le colonne che l'app invia, e
--      dopo può cambiare solo «letto», «consegnato» e il codice del link (lo usa
--      «Nuovo link»). Non può più falsare il mittente o la data di un messaggio.
--      Un account può però ancora scrivere messaggi «trainer» con il codice di un
--      cliente non suo: il portale li mostra solo finché è online la vecchia
--      funzione client-portal. La nuova (passo 2b, punto 4) mostra e conta solo i
--      messaggi del trainer a cui appartiene il link: è lei a chiudere questo caso.
--   2. testo di un messaggio: al massimo 4000 caratteri (il portale ne accetta
--      già al massimo 1000 dal cliente)
--   3. audit_log e user_data (vuote, l'app non le usa): dal browser non si
--      scrivono più
--   4. dati di un trainer (user_app_state): al massimo 16 000 000 di byte.
--      L'app stessa rifiuta già di inviare più di 4 194 304 caratteri, che nel
--      caso peggiore sono circa 12 600 000 byte: un salvataggio dell'app non
--      viene mai rifiutato.
--   5. chi non ha fatto login (chiave pubblica) non ha più nessun permesso su
--      user_app_state, user_data e google_calendar_connections. Oggi lo ferma
--      già la protezione per riga (RLS): questa è una seconda serratura.
--      Sul progetto FITFLOW era già così il 2026-12-06 (limiti_check, riga 15 =
--      SI): qui si tolgono solo eventuali permessi rimasti.
--
-- LIMITI SCELTI (da confermare con supabase/checks/limiti_check.sql)
--   testo di un messaggio ........ 4000 caratteri
--   dati di un trainer ........... 16 000 000 byte
-- I limiti valgono per le righe nuove e per ogni riga che viene modificata
-- (anche solo segnata come letta): per questo, se una riga che c'è già li
-- supera, il controllo in testa a questo file si ferma con un errore e non
-- cambia nulla.
--
-- COSA NON FA
--   - non modifica né cancella dati
--   - non richiede modifiche ad app.html né alle funzioni (che usano la chiave
--     di servizio e non passano da questi permessi). Solo: con l'app.html di oggi
--     una risposta del trainer oltre 4000 caratteri viene rifiutata con il
--     generico «Risposta non inviata. Riprova.»; l'app nuova lo spiega
--   - non limita QUANTE righe scrive un account: contro chi volesse riempire
--     l'archivio servono le registrazioni chiuse (pannello di Supabase) oppure
--     un tetto giornaliero, da decidere a parte
--
-- Il vecchio file 20261113060000_rls_hardening.sql ricrea la regola di
-- inserimento dei messaggi senza il controllo sul mittente: se venisse
-- rieseguito, va rieseguito anche questo file.
--
-- Si può eseguire più volte senza danni.
-- Per tornare indietro: sezione ROLLBACK in fondo.
-- ════════════════════════════════════════════════════════════════════

-- ── 0. Controllo: nessuna riga già presente supera i limiti ─────────
do $$
declare
  v_testo integer;
  v_dati bigint;
begin
  select coalesce(max(char_length(m.text)), 0) into v_testo from public.client_messages m;
  select coalesce(max(octet_length(s.app_data::text)), 0) into v_dati from public.user_app_state s;
  if v_testo > 4000 then
    raise exception 'Un messaggio già presente è lungo % caratteri, oltre il limite di 4000: alzare il limite in questo file prima di applicarlo. Nessuna modifica fatta.', v_testo;
  end if;
  if v_dati > 16000000 then
    raise exception 'I dati di un trainer occupano già % byte, oltre il limite di 16000000: alzare il limite in questo file prima di applicarlo. Nessuna modifica fatta.', v_dati;
  end if;
  raise notice 'Messaggio più lungo: % caratteri (limite 4000). Dati di trainer più grandi: % byte (limite 16000000).', v_testo, v_dati;
end;
$$;

-- ── 1. Messaggi: solo «trainer» e solo le colonne che l'app usa ─────
-- L'app (app.html) invia: client_token, user_id, client_id, sender, text, type,
-- read; e modifica: delivered_at e read («segna letti»), client_token («Nuovo
-- link»). Le funzioni del portale scrivono i messaggi dei clienti con la
-- chiave di servizio, che non passa da qui.
drop policy if exists trainer_insert on public.client_messages;
create policy trainer_insert on public.client_messages for insert to authenticated
  with check ((select auth.uid()) = user_id and sender = 'trainer');

revoke insert, update on public.client_messages from authenticated;
grant insert (user_id, client_id, client_token, sender, text, type, read) on public.client_messages to authenticated;
grant update (client_token, read, delivered_at) on public.client_messages to authenticated;

-- ── 2. Lunghezza del testo di un messaggio ──────────────────────────
-- «not valid»: le righe già presenti non vengono rilette (le ha già guardate il
-- controllo della sezione 0); il limite vale da subito per ogni scrittura.
alter table public.client_messages drop constraint if exists client_messages_text_len;
alter table public.client_messages add constraint client_messages_text_len
  check (char_length(text) <= 4000) not valid;

-- ── 3. Tabelle non usate dall'app: dal browser non si scrivono ──────
revoke insert, update, delete on public.audit_log, public.user_data from authenticated;

-- ── 4. Dimensione dei dati di un trainer ────────────────────────────
alter table public.user_app_state drop constraint if exists user_app_state_size;
alter table public.user_app_state add constraint user_app_state_size
  check (octet_length(app_data::text) <= 16000000) not valid;

-- ── 5. Nessun permesso a chi non ha fatto login ─────────────────────
revoke all on public.user_app_state, public.user_data, public.google_calendar_connections from anon;

-- ════════════════════════════════════════════════════════════════════
-- ROLLBACK (non eseguire, solo per riferimento): stato precedente.
--
--   drop policy if exists trainer_insert on public.client_messages;
--   create policy trainer_insert on public.client_messages for insert to authenticated
--     with check ((select auth.uid()) = user_id);
--   revoke insert, update on public.client_messages from authenticated;
--   grant insert, update on public.client_messages to authenticated;
--   alter table public.client_messages drop constraint if exists client_messages_text_len;
--   alter table public.user_app_state drop constraint if exists user_app_state_size;
--   grant insert, update, delete on public.audit_log, public.user_data to authenticated;
-- Sul progetto FITFLOW a anon NON va ridato nulla: il 2026-12-06, prima di
-- questa migrazione, la riga 15 di limiti_check diceva già SI (anon senza
-- permessi su user_app_state, user_data e google_calendar_connections). Solo su
-- un progetto dove prima la riga 15 diceva NO, lo stato di prima era:
--   grant select, insert, update, delete on public.user_app_state, public.user_data,
--     public.google_calendar_connections to anon;
-- ════════════════════════════════════════════════════════════════════
