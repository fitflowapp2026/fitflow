-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 2 DI 6 — CREA LA SEZIONE «ALIMENTAZIONE E ALLENAMENTO»
-- nel database di FitFlow (Supabase)
--
-- COSA FA
-- Crea le tabelle della sezione, le regole su chi vede che cosa e la cartella
-- privata delle foto dei check-in. Sotto questa spiegazione c'è, identico parola
-- per parola, il file supabase/migrations/20261130190000_coaching_section.sql,
-- con la sua spiegazione dettagliata: comincia dicendo quando è stato applicato
-- al progetto FITFLOW.
--
-- CAMBIA QUALCOSA? Sì: aggiunge al database cose nuove. Non tocca i dati di
-- FitFlow (anagrafiche, messaggi, link del portale) e non attiva la sezione per
-- nessun account: per quello c'è il file 4.
--
-- PRIMA: eseguire il file 1 e andare avanti solo se il «Riepilogo» dice OK
-- (oppure ATTENZIONE, ma con le righe segnate già lette e chiarite).
--
-- COME SI USA
-- Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
-- Prima di premere Run non lasciare selezionata una parte del testo.
-- Supabase può chiedere una conferma perché il file contiene la parola «drop»
-- (toglie e ricrea le proprie regole, se ci sono già): per questo file è normale.
--
-- RISULTATO ATTESO
-- «Success. No rows returned»: nessuna tabella di risultati, nessun errore.
-- Se compare un errore: fermarsi, non eseguire i file successivi, copiare il
-- messaggio e chiedere aiuto.
-- Si può rieseguire senza danni: non duplica e non cancella nulla.
--
-- DOPO: eseguire il file 3 (controllo dopo).
-- ════════════════════════════════════════════════════════════════════

-- ════════════════════════════════════════════════════════════════════
-- APPLICATA al progetto FITFLOW il 2026-12-04, dall'SQL Editor di Supabase (file 2
-- del blocco 3; il controllo dopo, file 3, ha dato 28 righe OK). Preparata il
-- 2026-11-30 per la sezione «Alimentazione e allenamento» (pagine in /coaching/).
-- Il 2026-12-01 sono stati aggiunti il consenso dei clienti e la regola per cui
-- diari e foto dei clienti si scrivono e si eliminano solo dalle funzioni Netlify.
-- La sezione compare solo agli account attivati con il file 4 del blocco 3; per
-- tutti gli altri FitFlow funziona come sempre.
--
-- A COSA SERVE
-- La sezione alimentazione e allenamento è un'app a parte, pubblicata nello
-- stesso sito: usa lo stesso accesso di FitFlow e legge i clienti da
-- user_app_state. I suoi dati (schede dei clienti, piani alimentari, schede di
-- allenamento, pubblicazioni, diario, check-in, libreria di alimenti ed esercizi)
-- vanno però in tabelle sue, così non appesantiscono né rischiano i dati di FitFlow.
--
-- COSA FA, IN ORDINE
--   1. crea coaching_access: l'elenco degli account per cui la sezione è attiva.
--      L'app può solo LEGGERE la propria riga; le righe si aggiungono a mano da
--      qui (SQL Editor), una per account.
--   2. crea coaching_docs: i dati della sezione, divisi in documenti:
--        «base»       libreria e impostazioni del trainer
--        «client:ID»  scheda, piani e pubblicazioni di un cliente (li scrive il trainer)
--        «log:ID»     quello che registra il cliente dal portale: pasti e peso del giorno,
--                     carichi, check-in. Lo scrive SOLO la funzione Netlify coaching-portal
--                     (con la chiave di servizio, dopo aver controllato link e password
--                     del cliente). Il trainer lo legge soltanto: dal browser non può
--                     crearlo, modificarlo né eliminarlo. Quando c'è da togliere qualcosa
--                     (un check-in, o tutto il diario di un cliente eliminato dalla
--                     sezione) lo fa la funzione Netlify coaching-access, e solo su
--                     richiesta esplicita del trainer.
--      Ogni account legge solo i propri documenti e scrive solo «base» e «client:ID»,
--      e solo se la sezione è attiva.
--   3. crea coaching_client_access: l'accesso dei clienti al portale (link + password).
--      Contiene solo impronte (mai password né codici di sessione) e NON è leggibile
--      dal browser, né dal trainer né dal cliente: ci passano solo le funzioni Netlify
--      coaching-access (trainer) e coaching-portal (cliente), con la chiave di servizio.
--   4. crea coaching_client_consent: il consenso dei clienti al trattamento dei dati
--      (peso, misure e foto sono dati sulla salute). Per ogni cliente: quale versione
--      del testo ha accettato e quando, se e quando l'ha ritirato, e la storia dei
--      passaggi. Come la tabella degli accessi NON è leggibile né scrivibile dal
--      browser: la scrive solo la funzione coaching-portal, quando il cliente dice sì
--      (o ritira il consenso) dal suo portale. Resta anche se il trainer toglie o
--      rinnova la password del cliente; sparisce quando il trainer elimina il cliente
--      dalla sezione o il proprio account.
--   5. crea il trigger che aggiorna updated_at a ogni modifica: l'app lo usa per
--      non sovrascrivere il lavoro fatto nel frattempo da un altro dispositivo.
--   6. crea la cartella privata delle foto dei check-in (Storage, «coaching-photos»),
--      una sottocartella per trainer e per cliente. Le foto le carica il cliente dal
--      portale (tramite la funzione coaching-portal, che controlla link e password); il
--      trainer può solo VEDERE quelle della propria cartella. Dal browser nessuno le
--      elimina: lo fanno soltanto le funzioni Netlify (coaching-access quando il trainer
--      elimina un check-in o un cliente, delete-account quando elimina il proprio account).
--      Se una cartella con questo nome esiste già, viene resa privata e riceve i limiti
--      scritti qui (peso massimo e tipi di file).
--
-- LA REGOLA DIETRO A QUESTE SCELTE
-- Quello che registrano i clienti (diari «log:ID» e foto) viene scritto ed eliminato
-- soltanto dalle funzioni Netlify, mai dal browser del trainer. Così un'app rimasta
-- aperta con dati vecchi, o un errore dell'app, non può sovrascrivere né cancellare i
-- dati di un cliente: per toglierli serve un'azione esplicita, che passa dal server.
--
-- PRIMA DI APPLICARLO
-- Eseguire supabase/checks/coaching_storage_check.sql (sola lettura) sul progetto vero:
-- dice se esiste già una cartella «coaching-photos» e se ci sono vecchie regole
-- sull'archivio dei file che aprirebbero le foto a tutti gli account. Le regole di
-- Postgres si sommano: una regola larga già presente vale anche per le foto nuove,
-- qualunque cosa dica questo file.
--
-- COSA SERVE OLTRE A QUESTO FILE
--   - le funzioni Netlify netlify/functions/coaching-portal.js (cliente) e
--     coaching-access.js (trainer), che si pubblicano con il sito e usano SUPABASE_URL e
--     SUPABASE_SERVICE_ROLE_KEY (le stesse variabili già usate dalle altre funzioni).
--     coaching-portal legge client_portal_links e user_app_state per riconoscere il link
--     del cliente; scrive SOLO in coaching_docs (documenti «log:ID»), nella riga
--     d'accesso e nella riga del consenso di quel cliente.
--     coaching-access è l'unica a eliminare ciò che ha registrato un cliente: un
--     check-in con le sue foto, oppure tutto ciò che resta di un cliente che il trainer
--     ha tolto dalla sezione (accesso, foto, diario, scheda e per ultimo il consenso).
--   - la funzione Netlify delete-account (eliminazione dell'account di un trainer), che
--     prima svuota la sua cartella delle foto e poi toglie le sue righe da queste
--     tabelle. Le righe sparirebbero anche da sole (on delete cascade); i file di
--     Storage no, e vanno tolti passando da Storage, mai con una query.
--   - nessuna modifica alla funzione Supabase client-portal
--
-- COSA NON FA
--   - non modifica user_app_state, client_messages né le altre tabelle esistenti
--   - non attiva la sezione per nessuno (vedi sotto)
--
-- ATTIVARE LA SEZIONE PER UN ACCOUNT (dopo aver applicato questo file)
--   insert into public.coaching_access (user_id)
--   select id from auth.users where email = 'INDIRIZZO@ESEMPIO.IT';
-- Per toglierla: delete from public.coaching_access where user_id = '...';
-- (i dati in coaching_docs restano, ma l'account non li vede più finché non
-- viene riattivato)
--
-- Si può eseguire più volte senza danni.
-- Per tornare indietro: sezione ROLLBACK in fondo.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Chi può usare la sezione ─────────────────────────────────────
create table if not exists public.coaching_access (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

comment on table public.coaching_access is
  'Account per cui è attiva la sezione alimentazione e allenamento. Una riga per account, aggiunta a mano: l''app può solo leggere la propria.';

alter table public.coaching_access enable row level security;

drop policy if exists coaching_access_select_own on public.coaching_access;
create policy coaching_access_select_own on public.coaching_access
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- Supabase assegna da solo tutti i permessi sulle tabelle nuove: qui si tolgono.
revoke all on table public.coaching_access from public, anon, authenticated;
grant select on table public.coaching_access to authenticated;
grant select, insert, update, delete on table public.coaching_access to service_role;

-- ── 2. I dati della sezione ─────────────────────────────────────────
create table if not exists public.coaching_docs (
  user_id    uuid not null references auth.users (id) on delete cascade,  -- il trainer
  doc        text not null,                    -- «base», «client:» + id del cliente, «log:» + id del cliente
  data       jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, doc),
  constraint coaching_docs_doc_name check (char_length(doc) between 1 and 200),
  -- un documento solo non deve poter crescere senza limite (circa 3 MB di testo)
  constraint coaching_docs_size check (octet_length(data::text) <= 3000000)
);

comment on table public.coaching_docs is
  'Dati della sezione alimentazione e allenamento, per ogni trainer: un documento «base», uno «client:ID» per cliente e uno «log:ID» con ciò che il cliente registra dal portale (scritto ed eliminato solo dalle funzioni Netlify: il trainer lo legge soltanto).';

alter table public.coaching_docs enable row level security;

-- Ogni account vede solo i propri documenti, e solo con la sezione attiva.
-- Può creare, modificare ed eliminare solo «base» e «client:ID»: i diari dei clienti
-- («log:ID») dal browser si leggono soltanto. Li scrive la funzione coaching-portal e
-- li elimina la funzione coaching-access, con la chiave di servizio (che non passa da
-- queste regole). left(doc, 4) <> 'log:' compare sia in USING sia in WITH CHECK: non
-- si può toccare un diario esistente e nemmeno rinominare un altro documento in «log:…».
drop policy if exists coaching_docs_select_own on public.coaching_docs;
drop policy if exists coaching_docs_insert_own on public.coaching_docs;
drop policy if exists coaching_docs_update_own on public.coaching_docs;
drop policy if exists coaching_docs_delete_own on public.coaching_docs;

create policy coaching_docs_select_own on public.coaching_docs
  for select to authenticated
  using (
    (select auth.uid()) = user_id
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  );

create policy coaching_docs_insert_own on public.coaching_docs
  for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and left(doc, 4) <> 'log:'
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  );

create policy coaching_docs_update_own on public.coaching_docs
  for update to authenticated
  using (
    (select auth.uid()) = user_id
    and left(doc, 4) <> 'log:'
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  )
  with check (
    (select auth.uid()) = user_id
    and left(doc, 4) <> 'log:'
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  );

create policy coaching_docs_delete_own on public.coaching_docs
  for delete to authenticated
  using (
    (select auth.uid()) = user_id
    and left(doc, 4) <> 'log:'
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  );

revoke all on table public.coaching_docs from public, anon, authenticated;
grant select, insert, update, delete on table public.coaching_docs to authenticated;
grant select, insert, update, delete on table public.coaching_docs to service_role;

-- ── 3. Accesso dei clienti al portale ───────────────────────────────
create table if not exists public.coaching_client_access (
  user_id       uuid not null references auth.users (id) on delete cascade,  -- il trainer
  client_id     text not null,                    -- l'id del cliente nei dati del trainer
  salt          text not null,
  hash          text not null,                    -- impronta scrypt della password: mai la password
  must_change   boolean not null default true,    -- vero finché il cliente usa la password temporanea
  sessions      jsonb not null default '[]'::jsonb, -- impronte delle sessioni aperte: [{ h, exp, limited }]
  failed_count  integer not null default 0,       -- tentativi sbagliati di fila
  locked_until  timestamptz,                      -- blocco dopo troppi tentativi
  last_login_at timestamptz,
  usage         jsonb not null default '{}'::jsonb, -- conteggi del giorno (foto caricate): { day, photos }
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  primary key (user_id, client_id),
  constraint coaching_client_access_client_id check (char_length(client_id) between 1 and 120)
);

comment on table public.coaching_client_access is
  'Accesso dei clienti al portale alimentazione e allenamento: solo impronte. Non leggibile dal browser: ci passano le funzioni Netlify con la chiave di servizio.';

-- RLS attiva e NESSUNA regola: con la chiave pubblica o con il login di un trainer
-- questa tabella non si legge e non si scrive.
alter table public.coaching_client_access enable row level security;
revoke all on table public.coaching_client_access from public, anon, authenticated;
grant select, insert, update, delete on table public.coaching_client_access to service_role;

-- ── 4. Consenso dei clienti al trattamento dei dati ─────────────────
create table if not exists public.coaching_client_consent (
  user_id      uuid not null references auth.users (id) on delete cascade,  -- il trainer
  client_id    text not null,                    -- l'id del cliente nei dati del trainer
  version      text not null,                    -- versione del testo accettato
  given_at     timestamptz not null,             -- quando ha detto sì (l'ultima volta)
  withdrawn_at timestamptz,                      -- quando l'ha ritirato; vuoto = vale
  history      jsonb not null default '[]'::jsonb, -- ogni passaggio: [{ event, version, at }]
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (user_id, client_id),
  constraint coaching_client_consent_client_id check (char_length(client_id) between 1 and 120),
  constraint coaching_client_consent_version check (char_length(version) between 1 and 40)
);

comment on table public.coaching_client_consent is
  'Consenso dei clienti al trattamento dei dati nella sezione alimentazione e allenamento. Non leggibile dal browser: lo registra la funzione Netlify coaching-portal quando il cliente acconsente dal suo portale.';

-- RLS attiva e NESSUNA regola, come per gli accessi: né il trainer né il cliente
-- possono scrivere o ritoccare un consenso dal browser.
alter table public.coaching_client_consent enable row level security;
revoke all on table public.coaching_client_consent from public, anon, authenticated;
grant select, insert, update, delete on table public.coaching_client_consent to service_role;

-- ── 5. updated_at a ogni modifica ───────────────────────────────────
-- clock_timestamp() e non now(): l'ora deve cambiare a ogni scrittura, anche se
-- due modifiche arrivano nella stessa transazione.
create or replace function public.set_coaching_docs_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = clock_timestamp();
  return new;
end;
$$;

revoke all on function public.set_coaching_docs_updated_at() from public, anon, authenticated;

drop trigger if exists trg_coaching_docs_updated_at on public.coaching_docs;
create trigger trg_coaching_docs_updated_at
  before update on public.coaching_docs
  for each row execute function public.set_coaching_docs_updated_at();

drop trigger if exists trg_coaching_client_access_updated_at on public.coaching_client_access;
create trigger trg_coaching_client_access_updated_at
  before update on public.coaching_client_access
  for each row execute function public.set_coaching_docs_updated_at();

drop trigger if exists trg_coaching_client_consent_updated_at on public.coaching_client_consent;
create trigger trg_coaching_client_consent_updated_at
  before update on public.coaching_client_consent
  for each row execute function public.set_coaching_docs_updated_at();

-- ── 6. Foto dei check-in ────────────────────────────────────────────
-- Cartella privata: nessun indirizzo pubblico. Percorso dei file:
--   <id del trainer>/<id del cliente>/<nome della foto>-full | -thumb
-- Se una cartella con questo nome esiste già (per esempio creata a mano dal pannello,
-- magari pubblica) non resta com'è: viene resa privata e riceve gli stessi limiti.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('coaching-photos', 'coaching-photos', false, 2097152, array['image/webp', 'image/jpeg'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Il trainer VEDE solo i file della propria cartella, e solo con la sezione attiva.
-- Non esistono regole di caricamento, modifica o eliminazione: dal browser nessuno
-- carica né toglie nulla. Le foto le carica la funzione coaching-portal e le eliminano
-- soltanto le funzioni coaching-access e delete-account, con la chiave di servizio.
-- La regola di eliminazione di una versione precedente di questo file
-- (coaching_photos_delete_own) qui viene solo tolta, non ricreata.
drop policy if exists coaching_photos_select_own on storage.objects;
drop policy if exists coaching_photos_delete_own on storage.objects;

create policy coaching_photos_select_own on storage.objects
  for select to authenticated
  using (
    bucket_id = 'coaching-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (select 1 from public.coaching_access a where a.user_id = (select auth.uid()))
  );

-- I file di Storage non spariscono da soli quando un account viene eliminato: li toglie
-- la funzione delete-account, che svuota la cartella <id del trainer>/ passando da
-- Storage prima di eliminare l'account.

-- ════════════════════════════════════════════════════════════════════
-- ROLLBACK (non eseguire, solo per riferimento). Cancella anche i dati della
-- sezione: prima scaricare un backup da Impostazioni → Dati e backup.
-- I diari dei clienti («log:ID») e le foto dei check-in sono scritti ed eliminati solo
-- dalle funzioni Netlify. Togliendo le tabelle spariscono anche i diari: per averne una
-- copia, prima scaricare da FitFlow «Scarica tutti i miei dati» (contiene diari e foto).
-- Le foto invece restano nell'archivio dei file finché non vengono eliminate da lì.
--   drop trigger if exists trg_coaching_docs_updated_at on public.coaching_docs;
--   drop trigger if exists trg_coaching_client_access_updated_at on public.coaching_client_access;
--   drop trigger if exists trg_coaching_client_consent_updated_at on public.coaching_client_consent;
--   drop function if exists public.set_coaching_docs_updated_at();
--   drop policy if exists coaching_photos_select_own on storage.objects;
--   (coaching_photos_delete_own non esiste più: le foto le eliminano solo le funzioni)
--   (le foto vanno eliminate dal pannello Storage prima di togliere la cartella)
--   drop table if exists public.coaching_client_consent;
--   drop table if exists public.coaching_client_access;
--   drop table if exists public.coaching_docs;
--   drop table if exists public.coaching_access;
-- ════════════════════════════════════════════════════════════════════
