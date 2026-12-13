-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO SICUREZZA DEL DATABASE — sola lettura, non modifica nulla
-- (eseguito il 2026-11-13; correzioni in supabase/migrations/20261113060000_rls_hardening.sql)
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
-- Il risultato è un'unica tabella. Non contiene dati dei clienti (solo
-- nomi di tabelle, colonne e regole), quindi si può condividere.
--
-- Cosa guardare:
--   1. "RLS attiva?"  deve dire SI per user_app_state, client_messages e
--      google_calendar_connections. Se dice NO, chiunque abbia la chiave
--      pubblica dell'app può leggere quella tabella per intero.
--   2. "Regola"       ogni regola deve limitare alle proprie righe
--      (deve comparire auth.uid() = user_id). Una regola con USING: true
--      apre la tabella a tutti.
--   3. "Colonna"      user_app_state.app_data dovrebbe essere jsonb e
--      updated_at un timestamp.
--   4. "Vista o altro" viste e tabelle di altro tipo: di norma non ce ne sono.
--      Una vista leggibile senza login, o una vista che salta le regole per
--      riga (senza security_invoker), va fatta controllare. Lo stesso vale per
--      una vista materializzata, una tabella esterna o una tabella divisa senza
--      RLS che ogni account può leggere.
--   5. "Funzione"     funzioni richiamabili con le chiavi dell'app: ci devono
--      essere solo quelle note (per esempio sync_client_portal_links), e
--      nessuna deve essere richiamabile da chi non ha fatto login.
--   Nelle righe "Permessi" i permessi concessi solo su alcune colonne (dopo
--   20261202090100_limits_and_grants.sql: inserimento e modifica dei
--   messaggi) non compaiono: per quelli c'è supabase/checks/limiti_check.sql.
--
-- Dopo aver applicato la sezione «Alimentazione e allenamento»
-- (20261130190000_coaching_section.sql) "RLS attiva?" deve dire SI anche per le
-- quattro tabelle coaching_*, e tra le regole di coaching_docs quelle di INSERT,
-- UPDATE e DELETE devono contenere left(doc, 4) <> 'log:' (i diari dei clienti dal
-- browser si leggono soltanto).
-- Questo controllo guarda solo le tabelle: per l'archivio dei file (le foto dei
-- check-in) c'è supabase/checks/coaching_storage_check.sql.
-- ════════════════════════════════════════════════════════════════════
select *
from (
  select
    1 as ordine,
    'RLS attiva?'::text as controllo,
    c.relname::text as tabella,
    (case when c.relrowsecurity then 'SI' else 'NO  <-- PERICOLO' end)::text as valore,
    ''::text as dettaglio
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'

  union all

  select
    2,
    'Regola'::text,
    p.tablename::text,
    (p.policyname || '  [' || p.cmd || ']  per: ' || array_to_string(p.roles, ', '))::text,
    ('USING: ' || coalesce(p.qual, '-') || '   |   CHECK: ' || coalesce(p.with_check, '-'))::text
  from pg_policies p
  where p.schemaname = 'public'

  union all

  select
    3,
    'Colonna'::text,
    col.table_name::text,
    (col.column_name || ' : ' || col.data_type)::text,
    (case when col.is_nullable = 'YES' then 'può essere vuota' else 'obbligatoria' end)::text
  from information_schema.columns col
  where col.table_schema = 'public'
    and col.table_name in ('user_app_state', 'client_messages', 'google_calendar_connections')

  union all

  select
    4,
    'Permessi'::text,
    g.table_name::text,
    g.grantee::text,
    string_agg(g.privilege_type::text, ', ' order by g.privilege_type::text)
  from information_schema.role_table_grants g
  where g.table_schema = 'public'
    and g.grantee in ('anon', 'authenticated')
  group by g.table_name, g.grantee

  union all

  select
    5,
    'Realtime'::text,
    pt.tablename::text,
    'pubblicata in supabase_realtime'::text,
    ''::text
  from pg_publication_tables pt
  where pt.pubname = 'supabase_realtime' and pt.schemaname = 'public'

  union all

  select
    6,
    'Vista o altro'::text,
    c.relname::text,
    (case
       when has_table_privilege('anon', c.oid, 'select') then 'leggibile senza login  <-- PERICOLO'
       when c.relkind in ('m', 'f', 'p') and not c.relrowsecurity
            and has_table_privilege('authenticated', c.oid, 'select')
         then 'leggibile da ogni account, senza regole per riga  <-- CONTROLLARE'
       when c.relkind = 'v'
            and not coalesce(c.reloptions::text[] && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'], false)
            and has_table_privilege('authenticated', c.oid, 'select')
         then 'vista che salta le regole per riga  <-- CONTROLLARE'
       else 'OK' end)::text,
    ('tipo: ' || (case c.relkind when 'v' then 'vista' when 'm' then 'vista materializzata'
                                 when 'f' then 'tabella esterna' when 'p' then 'tabella divisa' else c.relkind::text end)
      || '   |   anon legge: ' || (case when has_table_privilege('anon', c.oid, 'select') then 'SI' else 'NO' end)
      || '   |   authenticated legge: ' || (case when has_table_privilege('authenticated', c.oid, 'select') then 'SI' else 'NO' end)
      || '   |   opzioni: ' || coalesce(array_to_string(c.reloptions, ', '), '-'))::text
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('v', 'm', 'f', 'p')

  union all

  select
    7,
    'Funzione'::text,
    p.oid::regprocedure::text,
    (case when has_function_privilege('anon', p.oid, 'execute')
          then 'richiamabile senza login  <-- CONTROLLARE'
          else 'non richiamabile senza login' end)::text,
    ('richiamabile da authenticated: ' || (case when has_function_privilege('authenticated', p.oid, 'execute') then 'SI' else 'NO' end)
      || '   |   security definer: ' || (case when p.prosecdef then 'SI' else 'NO' end)
      || '   |   impostazioni: ' || coalesce(array_to_string(p.proconfig, ', '), '-'))::text
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prorettype <> 'trigger'::regtype
    -- le funzioni delle estensioni (pg_trgm e simili) non sono dell'app
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
) as controllo_sicurezza
order by ordine, tabella, valore;
