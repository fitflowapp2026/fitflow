-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO DELL'ARCHIVIO DEI FILE (Storage) — sola lettura, non modifica nulla
-- Da eseguire sul progetto vero PRIMA di applicare
-- supabase/migrations/20261130190000_coaching_section.sql (e di nuovo dopo, per
-- conferma: più sotto c'è scritto cosa aspettarsi nei due casi).
--
-- Perché serve: le foto dei check-in dei clienti sono dati sulla salute. Il file
-- della sezione crea per loro una cartella privata («coaching-photos») con una sola
-- regola: ogni trainer VEDE i file della propria sottocartella, e nient'altro.
-- Ma le regole di Postgres si SOMMANO: se nel progetto esiste già una regola larga
-- sull'archivio dei file (per esempio «chi ha fatto login può leggere tutto»),
-- quella vale anche per le foto nuove, qualunque cosa dica il file della sezione.
-- E se esiste già una cartella con lo stesso nome conviene saperlo prima: il file la
-- rende privata e le dà i suoi limiti, ma i file che ci sono dentro restano.
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
-- Il risultato è un'unica tabella. Non contiene dati dei clienti (solo nomi di
-- cartelle e di regole), quindi si può condividere.
--
-- Cosa guardare:
--   1. "Cartella"     PRIMA: non deve esserci nessuna riga «coaching-photos».
--                     DOPO:  deve esserci, e deve dire «privata».
--                     Le altre righe dicono solo quali cartelle esistono già.
--   2. "Regola"       nessuna riga deve dire «<-- CONTROLLARE». Una regola è a posto
--                     quando vale per UNA cartella sola (nel suo testo, colonna
--                     "dettaglio", compare bucket_id = 'nome della cartella').
--                     PRIMA: nessuna regola deve nominare coaching-photos.
--                     DOPO:  una sola, coaching_photos_select_own [SELECT].
--                     Il segnale è un aiuto, non una garanzia: il testo di ogni
--                     regola va comunque letto.
--   3. "RLS attiva?"  deve dire SI per objects: con NO le regole non contano e i
--                     file sono aperti a chiunque abbia la chiave pubblica.
--   4. "Permesso"     deve dire SI: serve al file della sezione per creare la
--                     cartella, o per renderla privata se esistesse già.
-- Se qualcosa non torna: NON applicare il file della sezione finché la regola o la
-- cartella in questione non è stata sistemata.
-- ════════════════════════════════════════════════════════════════════
select *
from (
  select
    1 as ordine,
    'Cartella'::text as controllo,
    b.id::text as oggetto,
    (case when b.public then 'PUBBLICA' else 'privata' end
      || case when b.id = 'coaching-photos' and b.public
              then '  <-- PERICOLO: le foto dei check-in avrebbero un indirizzo pubblico'
              else '' end)::text as valore,
    ('peso massimo per file: ' || coalesce(b.file_size_limit::text, 'nessuno')
      || '   |   tipi ammessi: ' || coalesce(array_to_string(b.allowed_mime_types, ', '), 'tutti'))::text as dettaglio
  from storage.buckets b

  union all

  select
    2,
    'Regola'::text,
    (p.tablename || ' · ' || p.policyname)::text,
    ('[' || p.cmd || ']  per: ' || array_to_string(p.roles, ', ')
      || case
           -- le regole che restringono (RESTRICTIVE) e quelle sull'elenco delle cartelle non aprono i file
           when p.tablename <> 'objects' or p.permissive <> 'PERMISSIVE' then ''
           when coalesce(p.qual, p.with_check, '') !~ 'bucket_id = ''[^'']+'''
             then '  <-- CONTROLLARE: non è limitata a una cartella, vale anche per le foto dei check-in'
           when coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') like '%coaching-photos%'
                and not (p.policyname = 'coaching_photos_select_own' and p.cmd = 'SELECT')
             then '  <-- CONTROLLARE: riguarda le foto dei check-in ma non è la regola prevista'
           else ''
         end)::text,
    ('USING: ' || coalesce(p.qual, '-') || '   |   CHECK: ' || coalesce(p.with_check, '-'))::text
  from pg_policies p
  where p.schemaname = 'storage'

  union all

  select
    3,
    'RLS attiva?'::text,
    c.relname::text,
    (case when c.relrowsecurity then 'SI' else 'NO  <-- PERICOLO' end)::text,
    ''::text
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'storage' and c.relname = 'objects' and c.relkind in ('r', 'p')

  union all

  select
    4,
    'Permesso'::text,
    'storage.buckets'::text,
    (case when has_table_privilege(current_user, 'storage.buckets', 'insert')
           and has_table_privilege(current_user, 'storage.buckets', 'update')
          then 'SI'
          else 'NO  <-- il file della sezione non potrebbe creare la cartella o renderla privata' end)::text,
    ('chi esegue il controllo: ' || current_user)::text
) as controllo_archivio
order by ordine, oggetto, valore;
