-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 3 DI 6 — CONTROLLO DOPO AVER CREATO LA SEZIONE
-- «Alimentazione e allenamento» nel database di FitFlow (Supabase)
--
-- COSA FA
-- Controlla che il file 2 abbia creato tutto com'è previsto: le quattro tabelle
-- della sezione con la protezione per riga accesa, le regole su chi vede che cosa
-- (né una in più né una in meno), i permessi (chi non ha fatto l'accesso non può
-- nulla; dal browser i diari compilati nel portale si leggono soltanto), i
-- trigger, la funzione e la cartella privata delle foto con i suoi limiti.
--
-- CAMBIA QUALCOSA? No, nulla. Legge solo la descrizione del database e
-- l'impostazione della cartella delle foto. Non legge nessun dato.
--
-- COME SI USA
-- Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
-- Prima di premere Run non lasciare selezionata una parte del testo.
--
-- RISULTATO ATTESO
-- Una tabella con tre colonne (controllo, esito, dettaglio), come il file 1.
-- La prima riga, «Riepilogo»:
--   OK          → la sezione è installata come previsto: si può passare al file 4
--   ATTENZIONE  → leggere le righe segnate (e farle controllare se non sono chiare)
--   NO          → NON attivare la sezione: copiare questa tabella e chiedere aiuto
-- Eseguito prima del file 2, o dopo il file 6, dice NO quasi ovunque: è normale,
-- vuol dire che la sezione non c'è.
-- Il risultato non contiene dati personali: si può condividere per chiedere aiuto.
-- ════════════════════════════════════════════════════════════════════
with
-- Le quattro tabelle della sezione come le crea il file 2
tabelle (n, tabella, descrizione, colonne, chiave, limiti, login, login_parole) as (
  values
    (10, 'coaching_access', 'chi può usare la sezione',
         array['created_at timestamp with time zone not null default now()',
               'user_id uuid not null'],
         'PRIMARY KEY (user_id)',
         array[]::text[],
         'SELECT', 'lettura'),
    (11, 'coaching_docs', 'dati della sezione',
         array['created_at timestamp with time zone not null default now()',
               'data jsonb not null',
               'doc text not null',
               'updated_at timestamp with time zone not null default now()',
               'user_id uuid not null'],
         'PRIMARY KEY (user_id, doc)',
         array['coaching_docs_doc_name', 'coaching_docs_size'],
         'SELECT, INSERT, UPDATE, DELETE', 'lettura, aggiunta, modifica, eliminazione'),
    (12, 'coaching_client_access', 'accesso al portale di ogni cliente',
         array['client_id text not null',
               'created_at timestamp with time zone not null default now()',
               'failed_count integer not null default 0',
               'hash text not null',
               'last_login_at timestamp with time zone',
               'locked_until timestamp with time zone',
               'must_change boolean not null default true',
               'salt text not null',
               'sessions jsonb not null default ''[]''::jsonb',
               'updated_at timestamp with time zone not null default now()',
               'usage jsonb not null default ''{}''::jsonb',
               'user_id uuid not null'],
         'PRIMARY KEY (user_id, client_id)',
         array['coaching_client_access_client_id'],
         '', ''),
    (13, 'coaching_client_consent', 'consenso di ogni cliente',
         array['client_id text not null',
               'created_at timestamp with time zone not null default now()',
               'given_at timestamp with time zone not null',
               'history jsonb not null default ''[]''::jsonb',
               'updated_at timestamp with time zone not null default now()',
               'user_id uuid not null',
               'version text not null',
               'withdrawn_at timestamp with time zone'],
         'PRIMARY KEY (user_id, client_id)',
         array['coaching_client_consent_client_id', 'coaching_client_consent_version'],
         '', '')
),
-- Come sono davvero, se ci sono
trovate as (
  select t.tabella, c.oid, c.relkind::text as tipo, c.relrowsecurity as protetta,
         array(select a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                      || case when a.attnotnull then ' not null' else '' end
                      || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
                 from pg_attribute a
                 left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                order by a.attname) as colonne
  from tabelle t
  left join pg_class c on c.oid = to_regclass('public.' || t.tabella)
),
vincoli as (
  select t.tabella,
         (select pg_get_constraintdef(k.oid)
            from pg_constraint k where k.conrelid = f.oid and k.contype = 'p') as chiave,
         exists (select 1
                   from pg_constraint k
                  where k.conrelid = f.oid and k.contype = 'f'
                    and k.confrelid = to_regclass('auth.users') and k.confdeltype = 'c'
                    and k.conkey = (select array_agg(a.attnum) from pg_attribute a
                                     where a.attrelid = f.oid and a.attname = 'user_id')) as legata,
         array(select x from unnest(t.limiti) as x
                where not exists (select 1 from pg_constraint k
                                   where k.conrelid = f.oid and k.contype = 'c' and k.conname = x)) as limiti_mancanti
  from tabelle t
  join trovate f on f.tabella = t.tabella
  where f.oid is not null
),
-- I permessi di chi non ha fatto l'accesso (anon), di chi l'ha fatto (authenticated)
-- e delle funzioni Netlify (service_role)
permessi as (
  select f.tabella, r.rolname::text as ruolo,
         coalesce(string_agg(p.nome, ', ' order by p.ordine) filter (where p.concesso), '') as ha,
         coalesce(string_agg(p.parola, ', ' order by p.ordine) filter (where p.concesso), '') as parole
  from trovate f
  cross join pg_roles r
  cross join lateral (
    select v.ordine, v.nome, v.parola,
           case when v.nome in ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                then has_any_column_privilege(r.oid, f.oid, v.nome)
                else has_table_privilege(r.oid, f.oid, v.nome) end as concesso
    from (values (1, 'SELECT', 'lettura'), (2, 'INSERT', 'aggiunta'), (3, 'UPDATE', 'modifica'),
                 (4, 'DELETE', 'eliminazione'), (5, 'TRUNCATE', 'svuotamento'),
                 (6, 'REFERENCES', 'collegamento'), (7, 'TRIGGER', 'trigger')) as v(ordine, nome, parola)
  ) as p
  where f.oid is not null and r.rolname in ('anon', 'authenticated', 'service_role')
  group by f.tabella, r.rolname
),
-- Le sei regole del file 2, con il testo atteso (scritto senza spazi, parentesi, virgolette e «::text»)
regole_previste (n, schema, tabella, nome, comando, usando, verifica, spiegazione) as (
  values
    (40, 'public', 'coaching_access', 'coaching_access_select_own', 'SELECT',
         'SELECTauth.uidASuid=user_id', '',
         'ogni account vede solo la propria attivazione'),
    (41, 'public', 'coaching_docs', 'coaching_docs_select_own', 'SELECT',
         'SELECTauth.uidASuid=user_idANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid', '',
         'ogni account legge solo i propri documenti, e solo con la sezione attiva'),
    (42, 'public', 'coaching_docs', 'coaching_docs_insert_own', 'INSERT',
         '', 'SELECTauth.uidASuid=user_idANDleftdoc,4<>''log:''ANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid',
         'ogni account crea solo i propri documenti, mai un diario del portale'),
    (43, 'public', 'coaching_docs', 'coaching_docs_update_own', 'UPDATE',
         'SELECTauth.uidASuid=user_idANDleftdoc,4<>''log:''ANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid',
         'SELECTauth.uidASuid=user_idANDleftdoc,4<>''log:''ANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid',
         'ogni account modifica solo i propri documenti, mai un diario del portale'),
    (44, 'public', 'coaching_docs', 'coaching_docs_delete_own', 'DELETE',
         'SELECTauth.uidASuid=user_idANDleftdoc,4<>''log:''ANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid', '',
         'ogni account elimina solo i propri documenti, mai un diario del portale'),
    (45, 'storage', 'objects', 'coaching_photos_select_own', 'SELECT',
         'bucket_id=''coaching-photos''ANDfoldernamename[1]=SELECTauth.uidASuidANDEXISTSSELECT1FROMcoaching_accessaWHEREa.user_id=SELECTauth.uidASuid', '',
         'ogni account vede solo le foto della propria cartella, e solo con la sezione attiva')
),
regole_trovate as (
  select p.schemaname::text as schema, p.tablename::text as tabella, p.policyname::text as nome,
         p.cmd::text as comando, p.permissive::text as tipo, p.roles::text[] as ruoli,
         coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') as testo,
         coalesce(p.qual, p.with_check, '') as condizione,
         replace(replace(replace(regexp_replace(coalesce(p.qual, ''), '[[:space:]()"]', '', 'g'),
                 '::text', ''), 'public.', ''), 'storage.', '') as usando,
         replace(replace(replace(regexp_replace(coalesce(p.with_check, ''), '[[:space:]()"]', '', 'g'),
                 '::text', ''), 'public.', ''), 'storage.', '') as verifica
  from pg_policies p
),
-- Regole che riguardano la sezione ma non sono fra le sei previste
regole_in_piu as (
  select r.*
  from regole_trovate r
  where ((r.schema = 'public'
          and r.tabella in ('coaching_access', 'coaching_docs', 'coaching_client_access', 'coaching_client_consent'))
         or r.nome like 'coaching\_%'
         or (r.schema = 'storage' and r.tabella = 'objects' and r.testo like '%coaching-photos%'))
    and not exists (select 1 from regole_previste x
                     where x.schema = r.schema and x.tabella = r.tabella and x.nome = r.nome)
),
-- Le regole sull'archivio dei file oltre a quella della sezione. Oggi FitFlow non ne ha: ognuna
-- potrebbe valere anche per le foto dei check-in, quindi sono elencate tutte, qualunque cosa dica
-- il loro testo. Il testo serve solo a scegliere la spiegazione (se non nomina una cartella, se ha
-- un OR). Quelle che restringono (RESTRICTIVE) non aprono nulla e non sono elencate.
regole_file as (
  select r.*, r.condizione !~ 'bucket_id = ''[^'']+''' as per_tutte, r.testo ~* '\mor\M' as con_or
  from regole_trovate r
  where r.schema = 'storage' and r.tabella = 'objects' and r.tipo = 'PERMISSIVE'
    and r.nome <> 'coaching_photos_select_own'
),
-- Le regole che permettono di scrivere in coaching_docs dal browser
scritture_docs as (
  select r.*,
         (r.comando in ('UPDATE', 'DELETE', 'ALL') and r.usando not like '%leftdoc,4<>''log:''%')
         or (r.comando in ('INSERT', 'UPDATE', 'ALL')
             and coalesce(nullif(r.verifica, ''), r.usando) not like '%leftdoc,4<>''log:''%') as apre_i_diari
  from regole_trovate r
  where r.schema = 'public' and r.tabella = 'coaching_docs' and r.tipo = 'PERMISSIVE'
    and r.comando in ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    and (r.ruoli && array['authenticated', 'public'])
),
trigger_previsti (n, nome, tabella) as (
  values
    (50, 'trg_coaching_docs_updated_at', 'coaching_docs'),
    (51, 'trg_coaching_client_access_updated_at', 'coaching_client_access'),
    (52, 'trg_coaching_client_consent_updated_at', 'coaching_client_consent')
),
funzione as (
  select p.oid, l.lanname::text as linguaggio, p.prosecdef as privilegiata, p.proconfig as impostazioni,
         coalesce(has_function_privilege((select r.oid from pg_roles r where r.rolname = 'anon'), p.oid, 'EXECUTE'), false)
           or coalesce(has_function_privilege((select r.oid from pg_roles r where r.rolname = 'authenticated'), p.oid, 'EXECUTE'), false) as dal_browser
  from pg_proc p
  join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.set_coaching_docs_updated_at()')
),
-- La cartella delle foto (letta con query_to_xml: se l'elenco delle cartelle mancasse, il
-- controllo non si ferma con un errore)
archivio as (
  select to_regclass('storage.buckets') is not null
         and coalesce(has_table_privilege(to_regclass('storage.buckets'), 'SELECT'), false) as leggibile
),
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
foto as (
  select c.leggibile,
         c.riga is not null as esiste,
         coalesce((c.riga ->> 'public')::boolean, true) as pubblica,
         coalesce((c.riga ->> 'file_size_limit') = '2097152', false)
           and coalesce((select array_agg(t.tipo order by t.tipo)
                           from jsonb_array_elements_text(
                                  case when jsonb_typeof(c.riga -> 'allowed_mime_types') = 'array'
                                       then c.riga -> 'allowed_mime_types' else '[]'::jsonb end) as t(tipo))
                        = array['image/jpeg', 'image/webp'], false) as limiti_previsti
  from cartella c
),
righe (n, controllo, esito, dettaglio) as (
  -- ── Le quattro tabelle ──
  select t.n, 'Tabella ' || t.tabella || ' (' || t.descrizione || ')',
         case when f.oid is null then 'NO'
              when f.tipo not in ('r', 'p') then 'NO'
              when not f.protetta then 'NO'
              when not (f.colonne @> t.colonne and t.colonne @> f.colonne) then 'NO'
              else 'OK' end,
         case when f.oid is null then 'Manca.'
              when f.tipo not in ('r', 'p') then 'C''è qualcosa con questo nome, ma non è una tabella.'
              when not f.protetta then 'La protezione per riga è SPENTA: con la chiave pubblica dell''app si leggerebbe tutto.'
              when not (f.colonne @> t.colonne and t.colonne @> f.colonne)
                then 'Colonne diverse da quelle previste. Mancano: '
                     || coalesce(nullif(array_to_string(array(select unnest(t.colonne) except select unnest(f.colonne) order by 1), '; '), ''), 'nessuna')
                     || '. In più o diverse: '
                     || coalesce(nullif(array_to_string(array(select unnest(f.colonne) except select unnest(t.colonne) order by 1), '; '), ''), 'nessuna') || '.'
              else 'C''è, con le colonne previste e la protezione per riga accesa.' end
  from tabelle t
  join trovate f on f.tabella = t.tabella

  union all
  select t.n + 10, 'Tabella ' || t.tabella || ': chiave, legame con gli account, limiti',
         case when v.tabella is null then 'NO'
              when v.chiave is distinct from t.chiave or not v.legata or cardinality(v.limiti_mancanti) > 0 then 'NO'
              else 'OK' end,
         case when v.tabella is null then 'Non si può controllare: manca la tabella.'
              when v.chiave is distinct from t.chiave or not v.legata or cardinality(v.limiti_mancanti) > 0
                then concat_ws(' ',
                       case when v.chiave is distinct from t.chiave
                            then 'Chiave diversa (prevista ' || t.chiave || ', trovata ' || coalesce(v.chiave, 'nessuna') || ').' end,
                       case when not v.legata
                            then 'Non sparisce da sola quando l''account viene eliminato (manca il legame con eliminazione automatica).' end,
                       case when cardinality(v.limiti_mancanti) > 0
                            then 'Mancano i limiti: ' || array_to_string(v.limiti_mancanti, ', ') || '.' end)
              else 'Come previsto: le righe spariscono da sole quando l''account viene eliminato'
                   || case when cardinality(t.limiti) > 0 then ', e i limiti di lunghezza e di peso sono attivi.' else '.' end end
  from tabelle t
  left join vincoli v on v.tabella = t.tabella

  union all
  select t.n + 20, 'Tabella ' || t.tabella || ': permessi',
         case when f.oid is null then 'NO'
              when a.ha is null or l.ha is null or s.ha is null then 'NO'
              when a.ha = '' and l.ha = t.login
                   and string_to_array(s.ha, ', ') @> array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] then 'OK'
              else 'NO' end,
         case when f.oid is null then 'Non si può controllare: manca la tabella.'
              when a.ha is null or l.ha is null or s.ha is null then 'Non si può controllare: manca uno dei ruoli anon, authenticated, service_role.'
              else case when a.ha = '' and l.ha = t.login
                             and string_to_array(s.ha, ', ') @> array['SELECT', 'INSERT', 'UPDATE', 'DELETE']
                        then 'Come previsto. '
                        else 'NON come previsto (previsto: senza accesso nulla; con l''accesso, dal browser: '
                             || coalesce(nullif(t.login_parole, ''), 'nulla')
                             || '; funzioni Netlify almeno lettura, aggiunta, modifica, eliminazione). ' end
                   || 'Senza accesso: ' || coalesce(nullif(a.parole, ''), 'nulla')
                   || '. Con l''accesso, dal browser: ' || coalesce(nullif(l.parole, ''), 'nulla')
                   || '. Funzioni Netlify: ' || coalesce(nullif(s.parole, ''), 'nulla') || '.' end
  from tabelle t
  join trovate f on f.tabella = t.tabella
  left join permessi a on a.tabella = t.tabella and a.ruolo = 'anon'
  left join permessi l on l.tabella = t.tabella and l.ruolo = 'authenticated'
  left join permessi s on s.tabella = t.tabella and s.ruolo = 'service_role'

  -- ── Le regole su chi vede che cosa ──
  union all
  select p.n, 'Regola ' || p.nome,
         case when r.nome is null then 'NO'
              when r.comando = p.comando and r.tipo = 'PERMISSIVE' and r.ruoli = array['authenticated']
                   and r.usando = p.usando and r.verifica = p.verifica then 'OK'
              else 'NO' end,
         case when r.nome is null then 'Manca: ' || p.spiegazione || '.'
              when r.comando = p.comando and r.tipo = 'PERMISSIVE' and r.ruoli = array['authenticated']
                   and r.usando = p.usando and r.verifica = p.verifica
                then 'Come prevista: ' || p.spiegazione || '.'
              else 'Diversa da quella prevista [' || r.comando || ', ' || r.tipo || ', per ' || array_to_string(r.ruoli, ', ')
                   || ']: ' || r.testo end
  from regole_previste p
  left join regole_trovate r on r.schema = p.schema and r.tabella = p.tabella and r.nome = p.nome

  union all
  select 46, 'Regola in più: ' || r.tabella || ' · ' || r.nome, 'NO',
         'Non viene dal file 2 [' || r.comando || ', per ' || array_to_string(r.ruoli, ', ') || ']: da togliere o da far controllare.'
  from regole_in_piu r

  union all
  select 46, 'Regole in più', 'OK', 'Nessuna: ci sono solo le regole del file 2.'
  where not exists (select 1 from regole_in_piu)

  union all
  select 47, 'Diari del portale (documenti log:) dal browser',
         case when f.protetta and not exists (select 1 from scritture_docs w where w.apre_i_diari) then 'OK' else 'NO' end,
         case when f.oid is null then 'Non si può controllare: manca la tabella coaching_docs.'
              when not f.protetta then 'La protezione per riga è spenta: dal browser si potrebbero modificare anche i diari.'
              when exists (select 1 from scritture_docs w where w.apre_i_diari)
                then 'Una regola lascia modificare i diari dal browser: '
                     || (select string_agg(w.nome, ', ' order by w.nome) from scritture_docs w where w.apre_i_diari) || '.'
              else 'Solo lettura: li scrivono e li eliminano soltanto le funzioni Netlify.' end
  from trovate f
  where f.tabella = 'coaching_docs'

  -- ── Trigger e funzione ──
  union all
  select t.n, 'Trigger ' || t.nome,
         case when g.oid is null then 'NO'
              when g.tgfoid = to_regprocedure('public.set_coaching_docs_updated_at()')
                   and g.tgenabled in ('O', 'A') and g.tgtype = 19 then 'OK'
              else 'NO' end,
         case when g.oid is null then 'Manca: la data di aggiornamento non cambierebbe a ogni modifica.'
              when g.tgfoid = to_regprocedure('public.set_coaching_docs_updated_at()')
                   and g.tgenabled in ('O', 'A') and g.tgtype = 19
                then 'Come previsto: a ogni modifica aggiorna la data (serve a non sovrascrivere il lavoro fatto da un altro dispositivo).'
              else 'C''è ma è diverso da quello previsto (spento, o con un''altra funzione).' end
  from trigger_previsti t
  left join pg_trigger g
    on g.tgname = t.nome and g.tgrelid = to_regclass('public.' || t.tabella) and not g.tgisinternal

  union all
  select 55, 'Funzione set_coaching_docs_updated_at',
         case when f.oid is null then 'NO'
              when f.linguaggio = 'plpgsql' and not f.privilegiata
                   and coalesce(f.impostazioni @> array['search_path=""'], false) and not f.dal_browser then 'OK'
              else 'NO' end,
         case when f.oid is null then 'Manca: i trigger non possono funzionare.'
              when f.linguaggio = 'plpgsql' and not f.privilegiata
                   and coalesce(f.impostazioni @> array['search_path=""'], false) and not f.dal_browser
                then 'Come prevista, e non si può richiamare dal browser.'
              when f.dal_browser then 'Si può richiamare dal browser: non è come previsto.'
              else 'Diversa da quella prevista.' end
  from (select 1) as uno
  left join funzione f on true

  -- ── L'archivio dei file ──
  union all
  select 60, 'Cartella delle foto coaching-photos',
         case when not c.leggibile or not c.esiste then 'NO'
              when not c.pubblica and c.limiti_previsti then 'OK'
              else 'NO' end,
         case when not c.leggibile then 'Non si può controllare: manca l''elenco delle cartelle, o il permesso di leggerlo.'
              when not c.esiste then 'Manca: le foto dei check-in non si potrebbero caricare.'
              when c.pubblica then 'È PUBBLICA: chi conosce l''indirizzo di una foto può vederla. Va resa privata (eseguire di nuovo il file 2).'
              when not c.limiti_previsti
                then 'Privata, ma con limiti diversi da quelli previsti (2 MB per file, solo foto webp e jpeg): eseguire di nuovo il file 2.'
              else 'Privata, con i limiti previsti: 2 MB per file, solo foto webp e jpeg.' end
  from foto c

  union all
  select 61, 'Archivio dei file: protezione per riga',
         case when x.protetta then 'OK' else 'NO' end,
         case when x.protetta is null then 'Non si può controllare: manca l''elenco dei file.'
              when x.protetta then 'Accesa.'
              else 'SPENTA: i file sarebbero aperti a chiunque abbia la chiave pubblica dell''app.' end
  from (select (select c.relrowsecurity from pg_class c where c.oid = to_regclass('storage.objects')) as protetta) x

  union all
  select 62, 'Regola sui file: ' || r.nome, 'ATTENZIONE',
         case when r.per_tutte
                then 'Vale per tutte le cartelle, quindi anche per le foto dei check-in ['
                     || r.comando || ', per ' || array_to_string(r.ruoli, ', ') || ']. Le regole si sommano: da far controllare.'
              when r.con_or
                then 'Nel suo testo c''è un OR: oltre alla sua cartella potrebbe valere anche per le altre, quindi anche per le foto dei check-in ['
                     || r.comando || ', per ' || array_to_string(r.ruoli, ', ') || ']. Le regole si sommano: da far controllare.'
              else 'Non viene dal file 2: va letta per avere la certezza che valga solo per la sua cartella e non per le foto dei check-in ['
                   || r.comando || ', per ' || array_to_string(r.ruoli, ', ') || ']. Le regole si sommano: da far controllare prima di andare avanti.' end
  from regole_file r

  union all
  select 62, 'Altre regole sui file', 'OK',
         'Nessuna regola sull''archivio dei file oltre a quelle della sezione.'
  where not exists (select 1 from regole_file)
)
select controllo, esito, dettaglio
from (
  select 0 as n, 'Riepilogo' as controllo,
         case when bool_or(r.esito = 'NO') then 'NO'
              when bool_or(r.esito = 'ATTENZIONE') then 'ATTENZIONE'
              else 'OK' end as esito,
         case when bool_or(r.esito = 'NO') then 'NON attivare la sezione: qualcosa non è come previsto (righe con NO). Copiare questa tabella e chiedere aiuto.'
              when bool_or(r.esito = 'ATTENZIONE') then 'La sezione è installata, ma ci sono righe con ATTENZIONE da leggere (e far controllare se non sono chiare) prima del file 4.'
              else 'Tutto come previsto: la sezione è installata. Si può passare al file 4.' end as dettaglio
  from righe r
  union all
  select r.n, r.controllo, r.esito, r.dettaglio
  from righe r
) as controllo_dopo
order by n, controllo;
