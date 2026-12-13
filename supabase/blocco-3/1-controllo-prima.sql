-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 1 DI 6 — CONTROLLO PRIMA DI CREARE LA SEZIONE
-- «Alimentazione e allenamento» nel database di FitFlow (Supabase)
--
-- COSA FA
-- Guarda se il database è pronto per il file 2: se c'è tutto quello che serve
-- alla sezione e se esiste già qualcosa con gli stessi nomi.
--
-- CAMBIA QUALCOSA? No, nulla. Legge solo la descrizione del database (nomi di
-- tabelle, colonne, chiavi, regole e permessi) e, se esiste, l'impostazione della
-- cartella delle foto «coaching-photos». Non legge nessun dato: né account,
-- né clienti, né foto. Comprende anche i controlli di
-- supabase/checks/coaching_storage_check.sql.
--
-- COME SI USA
-- Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
-- Prima di premere Run non lasciare selezionata una parte del testo: verrebbe
-- eseguita solo quella.
--
-- RISULTATO ATTESO
-- Una tabella con tre colonne:
--   controllo   cosa è stato guardato
--   esito       OK = a posto · ATTENZIONE = leggere il dettaglio · NO = da sistemare
--   dettaglio   la spiegazione
-- La prima riga, «Riepilogo», dice se si può andare avanti:
--   OK          → si può eseguire il file 2
--   ATTENZIONE  → prima leggere le righe segnate (e farle controllare se non sono chiare)
--   NO          → NON eseguire il file 2: prima vanno sistemate le righe con NO
-- Se il database è com'è previsto, tutte le righe dicono OK. Una riga ATTENZIONE
-- su «legame con gli account» non blocca il file 2, ma va sistemata a parte.
-- Un NO su «un solo archivio per account» vuol dire anche: la nuova versione di
-- FitFlow non va pubblicata finché non è sistemato.
-- Il risultato non contiene dati personali: si può condividere per chiedere aiuto.
-- ════════════════════════════════════════════════════════════════════
with
-- Le quattro tabelle che crea il file 2, con le colonne previste (nome e tipo, in ordine alfabetico)
previste (n, tabella, colonne) as (
  values
    (60, 'coaching_access',
         'created_at timestamp with time zone, user_id uuid'),
    (61, 'coaching_docs',
         'created_at timestamp with time zone, data jsonb, doc text, updated_at timestamp with time zone, user_id uuid'),
    (62, 'coaching_client_access',
         'client_id text, created_at timestamp with time zone, failed_count integer, hash text, last_login_at timestamp with time zone, locked_until timestamp with time zone, must_change boolean, salt text, sessions jsonb, updated_at timestamp with time zone, usage jsonb, user_id uuid'),
    (63, 'coaching_client_consent',
         'client_id text, created_at timestamp with time zone, given_at timestamp with time zone, history jsonb, updated_at timestamp with time zone, user_id uuid, version text, withdrawn_at timestamp with time zone')
),
-- Quello che in «public» ha già un nome che comincia per coaching_ (tabelle, viste…)
presenti as (
  select c.relname::text as nome,
         c.relkind::text as tipo,
         coalesce((select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attname)
                     from pg_attribute a
                    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '') as colonne,
         coalesce((select string_agg(a.attname::text, ', ' order by a.attnum)
                     from pg_attribute a
                    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '') as nomi
  from pg_class c
  join pg_namespace s on s.oid = c.relnamespace
  where s.nspname = 'public'
    and c.relname like 'coaching\_%'
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
),
-- Le colonne che la sezione usa nelle tabelle che esistono già
usate (oggetto, colonna) as (
  values
    ('auth.users', 'id'), ('auth.users', 'email'),
    ('public.user_app_state', 'user_id'), ('public.user_app_state', 'app_data'),
    ('public.client_portal_links', 'token'), ('public.client_portal_links', 'user_id'),
    ('storage.buckets', 'id'), ('storage.buckets', 'name'), ('storage.buckets', 'public'),
    ('storage.buckets', 'file_size_limit'), ('storage.buckets', 'allowed_mime_types'),
    ('storage.objects', 'bucket_id'), ('storage.objects', 'name')
),
oggetti as (
  select u.oggetto,
         to_regclass(u.oggetto) is not null as esiste,
         string_agg(u.colonna, ', ' order by u.colonna) filter (where a.attname is null) as mancano
  from usate u
  left join pg_attribute a
    on a.attrelid = to_regclass(u.oggetto) and a.attname = u.colonna and a.attnum > 0 and not a.attisdropped
  group by u.oggetto
),
-- Si può leggere l'elenco delle cartelle? (se manca, il controllo non si ferma con un errore)
archivio as (
  select to_regclass('storage.buckets') is not null
         and coalesce(has_table_privilege(to_regclass('storage.buckets'), 'SELECT'), false) as leggibile
),
-- La cartella delle foto, se esiste: solo la sua riga di impostazioni (pubblica? limiti?)
cartella as (
  select a.leggibile,
         (select replace(replace(replace(m[1], '&lt;', '<'), '&gt;', '>'), '&amp;', '&')::jsonb
            from regexp_match(
                   query_to_xml(
                     case when a.leggibile
                          then 'select to_jsonb(b) as r from storage.buckets b where b.id = ''coaching-photos'''
                          else 'select null::jsonb as r where false' end,
                     true, false, '')::text,
                   '<r>(.*)</r>') as m) as riga
  from archivio a
),
-- Le regole sull'archivio dei file (storage.objects) che non vengono dal file 2. Oggi FitFlow non
-- ne ha: ognuna potrebbe valere anche per le foto dei check-in, quindi sono elencate tutte,
-- qualunque cosa dica il loro testo. Il testo serve solo a scegliere la spiegazione (se non nomina
-- una cartella, se ha un OR, se nomina la cartella delle foto). Quelle con nome coaching_… sono
-- elencate più sotto, con le regole della sezione. Quelle che restringono (RESTRICTIVE) non aprono
-- nulla e non sono elencate.
regole_file as (
  select p.policyname::text as nome, p.cmd::text as comando, array_to_string(p.roles, ', ') as ruoli,
         coalesce(p.qual, p.with_check, '') !~ 'bucket_id = ''[^'']+''' as per_tutte,
         coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') ~* '\mor\M' as con_or,
         coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') like '%coaching-photos%' as foto
  from pg_policies p
  where p.schemaname = 'storage' and p.tablename = 'objects' and p.permissive = 'PERMISSIVE'
    and p.policyname not like 'coaching\_%'
),
-- Le regole già presenti con un nome coaching_… o sulle tabelle della sezione
regole_sezione as (
  select p.schemaname::text as schema, p.tablename::text as tabella, p.policyname::text as nome, p.cmd::text as comando
  from pg_policies p
  where p.policyname like 'coaching\_%'
     or (p.schemaname = 'public'
         and p.tablename in ('coaching_access', 'coaching_docs', 'coaching_client_access', 'coaching_client_consent'))
),
-- Il legame tra i dati di FitFlow e gli account (che cosa succede ai dati quando un account viene eliminato)
legame as (
  select string_agg(k.confdeltype::text, '') as azioni
  from pg_constraint k
  where k.contype = 'f'
    and k.conrelid = to_regclass('public.user_app_state')
    and k.confrelid = to_regclass('auth.users')
    and k.conkey = (select array_agg(a.attnum)
                      from pg_attribute a
                     where a.attrelid = k.conrelid and a.attname = 'user_id')
),
-- La chiave che impedisce un secondo archivio per lo stesso account: chiave primaria, vincolo
-- di unicità o indice unico esattamente su user_id (una colonna sola, valido per tutte le righe)
chiave as (
  select exists (select 1
                   from pg_attribute a
                  where a.attrelid = to_regclass('public.user_app_state') and a.attname = 'user_id'
                    and a.attnum > 0 and not a.attisdropped) as colonna,
         exists (select 1
                   from pg_index i
                   join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
                  where i.indrelid = to_regclass('public.user_app_state')
                    and a.attname = 'user_id'
                    and i.indisunique and i.indisvalid and i.indisready and i.indislive
                    and i.indnkeyatts = 1
                    and i.indpred is null
                    and i.indexprs is null) as presente
),
protezione as (
  select (select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.user_app_state')) as dati,
         (select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.client_portal_links')) as link,
         (select c.relrowsecurity from pg_class c where c.oid = to_regclass('storage.objects')) as file
),
righe (n, controllo, esito, dettaglio) as (
  -- ── Postgres e Supabase ──
  select 10, 'Versione di Postgres',
         case when current_setting('server_version_num')::int >= 170000 then 'OK' else 'ATTENZIONE' end,
         'Postgres ' || current_setting('server_version')
           || case when current_setting('server_version_num')::int >= 170000 then '.'
                   else ': più vecchia di quelle su cui il file 2 è stato provato (17 e 19). Chiedere prima di andare avanti.' end

  union all
  select 11, 'Chi esegue il controllo',
         case when current_user = 'postgres' then 'OK' else 'ATTENZIONE' end,
         case when current_user = 'postgres' then 'Il ruolo postgres, quello giusto per questi file.'
              else 'Il ruolo «' || current_user || '»: nel SQL Editor va scelto il ruolo postgres, altrimenti i risultati possono sbagliare.' end

  union all
  select 20, 'Account (auth.users)',
         case when o.esiste and o.mancano is null then 'OK' else 'NO' end,
         case when not o.esiste then 'Manca l''elenco degli account: non sembra un progetto Supabase.'
              when o.mancano is not null then 'Mancano le colonne: ' || o.mancano || '.'
              else 'C''è.' end
  from oggetti o where o.oggetto = 'auth.users'

  union all
  select 21, 'Funzione auth.uid()',
         case when to_regprocedure('auth.uid()') is not null then 'OK' else 'NO' end,
         case when to_regprocedure('auth.uid()') is not null then 'C''è: serve alle regole che dicono chi vede che cosa.'
              else 'Manca: le regole della sezione non si possono creare.' end

  union all
  select 22, 'Ruoli anon, authenticated, service_role',
         case when m.mancano is null then 'OK' else 'NO' end,
         case when m.mancano is null then 'Ci sono tutti e tre.' else 'Mancano: ' || m.mancano || '.' end
  from (select string_agg(r.nome, ', ' order by r.nome) as mancano
          from unnest(array['anon', 'authenticated', 'service_role']) as r(nome)
         where not exists (select 1 from pg_roles x where x.rolname = r.nome)) m

  -- ── Le tabelle di FitFlow che la sezione legge ──
  union all
  select 30, 'Dati di FitFlow (user_app_state)',
         case when o.esiste and o.mancano is null then 'OK' else 'NO' end,
         case when not o.esiste then 'Manca la tabella dei dati di FitFlow: la sezione legge da qui la clientela di ogni account.'
              when o.mancano is not null then 'Mancano le colonne che la sezione legge: ' || o.mancano || '.'
              else 'C''è, con le colonne che la sezione legge (user_id, app_data).' end
  from oggetti o where o.oggetto = 'public.user_app_state'

  union all
  select 31, 'Dati di FitFlow: legame con gli account',
         case when to_regclass('public.user_app_state') is null then 'NO'
              when l.azioni like '%c%' then 'OK'
              else 'ATTENZIONE' end,
         case when to_regclass('public.user_app_state') is null then 'Non si può controllare: manca la tabella.'
              when l.azioni like '%c%' then 'Legati agli account con eliminazione automatica: quando un account viene eliminato i suoi dati spariscono con lui, e nessun dispositivo può ricrearli.'
              when l.azioni is null then 'Non legati agli account: dopo l''eliminazione di un account, un altro dispositivo rimasto collegato potrebbe ricreare il suo archivio. Non blocca la sezione, ma va sistemato.'
              else 'Legati agli account, ma senza eliminazione automatica: se un altro dispositivo salva proprio mentre l''account viene eliminato, l''eliminazione si ferma e va ripetuta. Non blocca la sezione.' end
  from legame l

  union all
  select 32, 'Dati di FitFlow: protezione per riga',
         case when p.dati then 'OK' else 'NO' end,
         case when p.dati is null then 'Non si può controllare: manca la tabella.'
              when p.dati then 'Attiva.'
              else 'SPENTA: con la chiave pubblica dell''app si leggerebbero i dati di tutti. Va accesa prima di ogni altra cosa.' end
  from protezione p

  union all
  select 33, 'Dati di FitFlow: un solo archivio per account',
         case when k.presente then 'OK' else 'NO' end,
         case when to_regclass('public.user_app_state') is null then 'Non si può controllare: manca la tabella.'
              when not k.colonna then 'Non si può controllare: manca la colonna user_id.'
              when k.presente then 'C''è la chiave su user_id: ogni account può avere un solo archivio dei dati di FitFlow.'
              else 'Manca una chiave su user_id (chiave primaria o vincolo di unicità). La nuova versione di FitFlow, quando crea l''archivio di un account, conta su questa chiave per non crearne mai un secondo. Senza, la nuova versione NON va pubblicata: da far sistemare prima.' end
  from chiave k

  union all
  select 40, 'Link del portale (client_portal_links)',
         case when o.esiste and o.mancano is null then 'OK' else 'NO' end,
         case when not o.esiste then 'Manca l''elenco dei link del portale: va prima applicata la migrazione 20261113080000_client_portal_links.sql. Senza, dal portale non si entra nella sezione.'
              when o.mancano is not null then 'Mancano le colonne che la sezione legge: ' || o.mancano || '.'
              else 'C''è, con le colonne che la sezione legge (token, user_id).' end
  from oggetti o where o.oggetto = 'public.client_portal_links'

  union all
  select 41, 'Link del portale: protezione per riga',
         case when p.link then 'OK' else 'NO' end,
         case when p.link is null then 'Non si può controllare: manca la tabella.'
              when p.link then 'Attiva.'
              else 'SPENTA: con la chiave pubblica dell''app si leggerebbero tutti i link del portale.' end
  from protezione p

  -- ── L'archivio dei file (foto dei check-in) ──
  union all
  select 50, 'Archivio dei file: schema storage',
         case when to_regnamespace('storage') is not null then 'OK' else 'NO' end,
         case when to_regnamespace('storage') is not null then 'C''è.' else 'Manca: la cartella delle foto non si può creare.' end

  union all
  select 51, 'Archivio dei file: storage.buckets',
         case when o.esiste and o.mancano is null then 'OK' else 'NO' end,
         case when not o.esiste then 'Manca l''elenco delle cartelle: la cartella delle foto non si può creare.'
              when o.mancano is not null then 'Mancano le colonne: ' || o.mancano || '.'
              else 'C''è.' end
  from oggetti o where o.oggetto = 'storage.buckets'

  union all
  select 52, 'Archivio dei file: storage.objects',
         case when o.esiste and o.mancano is null then 'OK' else 'NO' end,
         case when not o.esiste then 'Manca l''elenco dei file: la regola sulle foto non si può creare.'
              when o.mancano is not null then 'Mancano le colonne: ' || o.mancano || '.'
              else 'C''è.' end
  from oggetti o where o.oggetto = 'storage.objects'

  union all
  select 53, 'Archivio dei file: storage.foldername',
         case when to_regprocedure('storage.foldername(text)') is not null then 'OK' else 'NO' end,
         case when to_regprocedure('storage.foldername(text)') is not null then 'C''è.'
              else 'Manca: la regola sulle foto non si può creare.' end

  union all
  select 54, 'Permesso di creare la cartella delle foto',
         case when to_regclass('storage.buckets') is not null
               and has_table_privilege(to_regclass('storage.buckets'), 'SELECT')
               and has_table_privilege(to_regclass('storage.buckets'), 'INSERT')
               and has_table_privilege(to_regclass('storage.buckets'), 'UPDATE') then 'OK' else 'NO' end,
         case when to_regclass('storage.buckets') is not null
               and has_table_privilege(to_regclass('storage.buckets'), 'SELECT')
               and has_table_privilege(to_regclass('storage.buckets'), 'INSERT')
               and has_table_privilege(to_regclass('storage.buckets'), 'UPDATE')
              then 'Sì (ruolo ' || current_user || '): il file 2 può creare la cartella, o renderla privata se c''è già.'
              else 'No (ruolo ' || current_user || '): il file 2 non potrebbe creare la cartella né renderla privata.' end

  union all
  select 55, 'Archivio dei file: protezione per riga',
         case when p.file then 'OK' else 'NO' end,
         case when p.file is null then 'Non si può controllare: manca l''elenco dei file.'
              when p.file then 'Attiva.'
              else 'SPENTA: i file sarebbero aperti a chiunque abbia la chiave pubblica dell''app.' end
  from protezione p

  union all
  select 56, 'Regola sui file: ' || r.nome, 'ATTENZIONE',
         case when r.per_tutte
              then 'Vale per tutte le cartelle, quindi anche per le foto dei check-in [' || r.comando || ', per ' || r.ruoli || ']. Le regole si sommano: da far controllare prima di andare avanti.'
              when r.con_or
              then 'Nel suo testo c''è un OR: oltre alla sua cartella potrebbe valere anche per le altre, quindi anche per le foto dei check-in [' || r.comando || ', per ' || r.ruoli || ']. Le regole si sommano: da far controllare prima di andare avanti.'
              when r.foto
              then 'Riguarda la cartella delle foto ma non viene dal file 2 [' || r.comando || ', per ' || r.ruoli || ']: da far controllare prima di andare avanti.'
              else 'Non viene dal file 2: va letta per avere la certezza che valga solo per la sua cartella e non per le foto dei check-in [' || r.comando || ', per ' || r.ruoli || ']. Le regole si sommano: da far controllare prima di andare avanti.' end
  from regole_file r

  union all
  select 56, 'Altre regole sui file', 'OK',
         'Nessuna regola sull''archivio dei file oltre a quelle della sezione.'
  where not exists (select 1 from regole_file)

  -- ── Cose che esistono già con gli stessi nomi della sezione ──
  union all
  select v.n, 'Tabella ' || v.tabella,
         case when p.nome is null then 'OK'
              when p.tipo not in ('r', 'p') then 'NO'
              when p.colonne = v.colonne then 'ATTENZIONE'
              else 'NO' end,
         case when p.nome is null then 'Non c''è ancora: la crea il file 2.'
              when p.tipo not in ('r', 'p') then 'C''è già qualcosa con questo nome che non è una tabella: il file 2 si fermerebbe. Da far controllare.'
              when p.colonne = v.colonne then 'C''è già, con le colonne previste (forse il file 2 è già stato eseguito): il file 2 la lascia com''è, con quello che contiene. Per verificare, eseguire il file 3.'
              else 'C''è già, con colonne diverse da quelle previste: il file 2 non la sostituirebbe e la sezione non funzionerebbe. Colonne trovate: ' || p.nomi || '.' end
  from previste v
  left join presenti p on p.nome = v.tabella

  union all
  select 64, 'Altro con nome coaching_…: ' || p.nome, 'ATTENZIONE',
         'C''è già (' || case when p.tipo in ('r', 'p') then 'tabella' when p.tipo in ('v', 'm') then 'vista' else 'tabella esterna' end
           || ', colonne: ' || p.nomi || '). Non fa parte della sezione: il file 2 non la tocca, e nemmeno il file 6.'
  from presenti p
  where p.nome not in (select v.tabella from previste v)

  union all
  select 70, 'Cartella delle foto coaching-photos',
         case when not c.leggibile then 'NO'
              when c.riga is null then 'OK'
              else 'ATTENZIONE' end,
         case when not c.leggibile then 'Non si può controllare: manca l''elenco delle cartelle, o il permesso di leggerlo.'
              when c.riga is null then 'Non c''è ancora: la crea il file 2, privata.'
              when coalesce((c.riga ->> 'public')::boolean, false)
                then 'C''è già ed è PUBBLICA: chi conosce l''indirizzo di un file può vederlo. Il file 2 la rende privata, ma quello che contiene potrebbe essere già stato visto. Da far controllare prima di andare avanti.'
              else 'C''è già ed è privata: il file 2 le dà i suoi limiti (2 MB per file, solo foto webp e jpeg). I file che contiene restano.' end
  from cartella c

  union all
  select 80, 'Regola già presente: ' || r.tabella || ' · ' || r.nome, 'ATTENZIONE',
         case when (r.schema, r.tabella, r.nome) in (
                     ('public', 'coaching_access', 'coaching_access_select_own'),
                     ('public', 'coaching_docs', 'coaching_docs_select_own'),
                     ('public', 'coaching_docs', 'coaching_docs_insert_own'),
                     ('public', 'coaching_docs', 'coaching_docs_update_own'),
                     ('public', 'coaching_docs', 'coaching_docs_delete_own'),
                     ('storage', 'objects', 'coaching_photos_select_own'))
                then 'C''è già (forse il file 2 è già stato eseguito): il file 2 la toglie e la ricrea com''è previsto.'
              when (r.schema, r.tabella, r.nome) = ('storage', 'objects', 'coaching_photos_delete_own')
                then 'Versione vecchia, che lasciava eliminare le foto dal browser: il file 2 la toglie.'
              else 'Il file 2 non la tocca [' || r.comando || ']: resterebbe valida anche dopo. Da far controllare prima di andare avanti.' end
  from regole_sezione r

  union all
  select 80, 'Regole con nome coaching_…', 'OK', 'Nessuna: il file 2 le crea da zero.'
  where not exists (select 1 from regole_sezione)

  union all
  select 90, 'Funzione set_coaching_docs_updated_at',
         case when f.quante = 0 then 'OK' else 'ATTENZIONE' end,
         case when f.quante = 0 then 'Non c''è ancora: la crea il file 2.'
              else 'C''è già (forse il file 2 è già stato eseguito): il file 2 la sostituisce con la sua.' end
  from (select count(*) as quante
          from pg_proc p
          join pg_namespace s on s.oid = p.pronamespace
         where s.nspname = 'public' and p.proname = 'set_coaching_docs_updated_at') f
)
select controllo, esito, dettaglio
from (
  select 0 as n, 'Riepilogo' as controllo,
         case when bool_or(r.esito = 'NO') then 'NO'
              when bool_or(r.esito = 'ATTENZIONE') then 'ATTENZIONE'
              else 'OK' end as esito,
         case when bool_or(r.esito = 'NO')
                then 'NON eseguire il file 2: prima vanno sistemate le righe con NO.'
                     || case when bool_or(r.n = 33 and r.esito = 'NO')
                             then ' Finché la riga «un solo archivio per account» dice NO, la nuova versione di FitFlow NON va pubblicata.'
                             else '' end
              when bool_or(r.esito = 'ATTENZIONE') then 'Prima di eseguire il file 2 leggere le righe con ATTENZIONE (e farle controllare se non sono chiare).'
              else 'Tutto a posto: si può eseguire il file 2.' end as dettaglio
  from righe r
  union all
  select r.n, r.controllo, r.esito, r.dettaglio
  from righe r
) as controllo_prima
order by n, controllo;
