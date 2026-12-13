-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO DEI LIMITI — sola lettura, non modifica nulla
-- (serve per supabase/migrations/20261202090100_limits_and_grants.sql)
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
-- Il risultato è una tabellina di soli numeri e SI/NO: non contiene testi dei
-- messaggi, nomi o codici dei clienti, quindi si può condividere.
--
-- PRIMA di applicare la migrazione guardare le righe da 1 a 9:
--   - righe 2 e 4 devono dire 0: se no, alzare il limite nel file della
--     migrazione (la migrazione stessa, in quel caso, si ferma senza cambiare
--     nulla);
--   - righe 1 e 3 dicono quanto si è lontani dai limiti: i limiti scelti
--     (4000 caratteri, 16000000 byte) vanno bene se sono molto più grandi;
--   - righe 7 e 8 devono dire 0 (tabelle che l'app non usa): se non è 0,
--     qualcuno ci ha scritto, da far controllare prima di applicare;
--   - riga 9 deve dire «tutte presenti»: se manca una colonna, la migrazione
--     si fermerebbe con un errore senza cambiare nulla.
-- DOPO averla applicata, le righe da 10 a 15 devono dire SI (prima di solito
-- dicono NO). Se la riga 10 dice «NO: c'è anche …», un'altra regola lascia
-- inserire messaggi con un mittente qualsiasi: va fatta controllare.
-- ════════════════════════════════════════════════════════════════════
select *
from (
  select 1 as riga, 'Messaggio più lungo (caratteri)'::text as controllo,
         (select coalesce(max(char_length(m.text)), 0) from public.client_messages m)::text as valore,
         'molto meno di 4000'::text as atteso
  union all
  select 2, 'Messaggi oltre 4000 caratteri',
         (select count(*) from public.client_messages m where char_length(m.text) > 4000)::text
           || (case when exists (select 1 from public.client_messages m where char_length(m.text) > 4000)
                    then '  <-- SUPERA IL LIMITE' else '' end),
         '0'
  union all
  select 3, 'Dati di un trainer, i più grandi (byte)',
         (select coalesce(max(octet_length(s.app_data::text)), 0) from public.user_app_state s)::text,
         'molto meno di 16000000'
  union all
  select 4, 'Dati di trainer oltre 16000000 byte',
         (select count(*) from public.user_app_state s where octet_length(s.app_data::text) > 16000000)::text
           || (case when exists (select 1 from public.user_app_state s where octet_length(s.app_data::text) > 16000000)
                    then '  <-- SUPERA IL LIMITE' else '' end),
         '0'
  union all
  select 5, 'Dati di un trainer, in media (byte)',
         (select coalesce(round(avg(octet_length(s.app_data::text))), 0) from public.user_app_state s)::text,
         ''
  union all
  select 6, 'Messaggi in tutto',
         (select count(*) from public.client_messages)::text,
         ''
  union all
  select 7, 'Righe in audit_log (l''app non la usa)',
         (select count(*) from public.audit_log)::text,
         '0'
  union all
  select 8, 'Righe in user_data (l''app non la usa)',
         (select count(*) from public.user_data)::text,
         '0'
  union all
  select 9, 'Colonne di client_messages usate dalla migrazione',
         coalesce(
           'mancano: ' || (
             select string_agg(w.col, ', ' order by w.col)
             from unnest(array['user_id', 'client_id', 'client_token', 'sender', 'text', 'type', 'read', 'delivered_at']) as w(col)
             where not exists (
               select 1 from information_schema.columns c
               where c.table_schema = 'public' and c.table_name = 'client_messages' and c.column_name = w.col)
           ) || '  <-- la migrazione si fermerebbe',
           'tutte presenti'),
         'tutte presenti'
  union all
  select 10, 'Dal browser si inseriscono solo messaggi «trainer»',
         (case
            when not exists (
              select 1 from pg_policies p
              where p.schemaname = 'public' and p.tablename = 'client_messages'
                and p.policyname = 'trainer_insert' and p.with_check like '%sender%trainer%')
              then 'NO'
            -- le regole permissive si sommano: un'altra regola di inserimento valida per
            -- chi usa l'app riaprirebbe la porta (quelle del solo servizio non contano)
            when exists (
              select 1 from pg_policies p
              where p.schemaname = 'public' and p.tablename = 'client_messages'
                and p.policyname <> 'trainer_insert' and p.permissive = 'PERMISSIVE'
                and p.cmd in ('INSERT', 'ALL')
                and p.roles && array['public', 'anon', 'authenticated']::name[])
              then 'NO: c''è anche ' || (
                select string_agg(p.policyname::text, ', ' order by p.policyname)
                from pg_policies p
                where p.schemaname = 'public' and p.tablename = 'client_messages'
                  and p.policyname <> 'trainer_insert' and p.permissive = 'PERMISSIVE'
                  and p.cmd in ('INSERT', 'ALL')
                  and p.roles && array['public', 'anon', 'authenticated']::name[])
                || ', che lascia inserire altro'
            else 'SI' end),
         'SI (dopo la migrazione)'
  union all
  select 11, 'Dal browser mittente, data e testo non si falsano',
         coalesce(
           'NO: ' || (
             select string_agg(c.column_name::text || ' (' || x.priv || ')', ', ' order by c.column_name::text, x.priv)
             from information_schema.columns c
             cross join (values ('INSERT'), ('UPDATE')) as x(priv)
             where c.table_schema = 'public' and c.table_name = 'client_messages'
               and has_column_privilege('authenticated', 'public.client_messages', c.column_name::text, x.priv)
               and not (x.priv = 'INSERT' and c.column_name::text in ('user_id', 'client_id', 'client_token', 'sender', 'text', 'type', 'read'))
               and not (x.priv = 'UPDATE' and c.column_name::text in ('client_token', 'read', 'delivered_at'))
           ),
           'SI'),
         'SI (dopo la migrazione)'
  union all
  select 12, 'Limite di lunghezza dei messaggi attivo',
         (case when exists (select 1 from pg_constraint k
                            where k.conrelid = 'public.client_messages'::regclass and k.conname = 'client_messages_text_len')
               then 'SI' else 'NO' end),
         'SI (dopo la migrazione)'
  union all
  select 13, 'Limite di dimensione dei dati del trainer attivo',
         (case when exists (select 1 from pg_constraint k
                            where k.conrelid = 'public.user_app_state'::regclass and k.conname = 'user_app_state_size')
               then 'SI' else 'NO' end),
         'SI (dopo la migrazione)'
  union all
  select 14, 'audit_log e user_data non si scrivono dal browser',
         -- has_any_column_privilege vede anche i permessi dati su singole colonne
         (case when not has_any_column_privilege('authenticated', 'public.audit_log', 'insert')
                and not has_any_column_privilege('authenticated', 'public.audit_log', 'update')
                and not has_table_privilege('authenticated', 'public.audit_log', 'delete')
                and not has_any_column_privilege('authenticated', 'public.user_data', 'insert')
                and not has_any_column_privilege('authenticated', 'public.user_data', 'update')
                and not has_table_privilege('authenticated', 'public.user_data', 'delete')
               then 'SI' else 'NO' end),
         'SI (dopo la migrazione)'
  union all
  select 15, 'Chi non ha fatto login non ha permessi su dati, user_data e calendario',
         (case when not exists (
            select 1
            from unnest(array['public.user_app_state', 'public.user_data', 'public.google_calendar_connections']) as t(nome)
            cross join unnest(array['select', 'insert', 'update', 'delete']) as p(priv)
            where case when p.priv = 'delete' then has_table_privilege('anon', t.nome, p.priv)
                       else has_any_column_privilege('anon', t.nome, p.priv) end
          ) then 'SI' else 'NO' end),
         'SI (dopo la migrazione)'
) as controllo_limiti
order by riga;
