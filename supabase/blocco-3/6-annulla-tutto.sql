-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 6 DI 6 — ANNULLA TUTTO (solo se la sezione è ancora vuota)
-- «Alimentazione e allenamento» (database di FitFlow, Supabase)
--
-- QUANDO SERVE
-- Solo per tornare indietro, per esempio se l'installazione va rifatta da capo.
-- Nell'uso normale non serve.
--
-- COSA FA
-- Toglie dal database tutto quello che ha creato il file 2: le quattro tabelle
-- della sezione con le loro regole e i loro trigger, la funzione, la regola
-- sulle foto e la cartella delle foto «coaching-photos».
-- Lo fa SOLO se la sezione è ancora vuota. Se contiene anche un solo dato (un
-- account per cui è attiva, un documento, un accesso al portale, un consenso,
-- una foto) si ferma con un messaggio «Annullamento NON eseguito…» e non cambia
-- nulla. Se l'unico dato è un account attivato, il messaggio dice di
-- disattivarlo prima con il file 5.
-- Si ferma allo stesso modo, senza cambiare nulla, se in quel momento la sezione
-- è in uso (per esempio FitFlow è aperto e sta salvando) e dopo 10 secondi di
-- attesa lo è ancora. Basta riprovare tra qualche minuto.
-- Si ferma anche, senza cambiare nulla, se il ruolo che lo esegue non vede tutto
-- il contenuto della sezione: va eseguito con il ruolo postgres.
--
-- CAMBIA QUALCOSA? Sì: toglie la sezione, vuota. Non tocca mai le tabelle e i
-- dati di FitFlow (dati degli account, clienti, messaggi, link del portale).
--
-- COME SI USA
-- Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
-- Prima di premere Run non lasciare selezionata una parte del testo.
-- Supabase può chiedere una conferma perché il file contiene le parole «drop» e
-- «delete»: per questo file è normale.
--
-- RISULTATO ATTESO
-- Una tabella «che cosa resta» (controllo, esito, dettaglio): con tutte le righe
-- OK la sezione è stata tolta. Se la riga della cartella delle foto dice
-- ATTENZIONE, la cartella (vuota) va tolta a mano dal pannello Storage.
-- Dopo, il file 1 torna a dire OK e il file 2 si può eseguire di nuovo.
-- ════════════════════════════════════════════════════════════════════
do $$
declare
  v_tabelle constant text[] := array['coaching_client_consent', 'coaching_client_access', 'coaching_docs', 'coaching_access'];
  v_tabella text;
  v_ci_sono boolean;
  v_piene   text[] := '{}';
  -- Il messaggio quando qualcuno sta usando la sezione proprio ora: l'attesa finisce, oppure
  -- le due operazioni si bloccano a vicenda (stallo)
  c_in_uso  constant text := 'Annullamento NON eseguito: la sezione è in uso in questo momento (per esempio FitFlow è aperto). Riprova tra qualche minuto. Non è stato cambiato nulla.';
begin
  -- Se in questo momento qualcuno sta usando le tabelle, non restare ad aspettare all'infinito
  perform set_config('lock_timeout', '10s', true);
  -- La protezione per riga non deve nascondere nulla al controllo qui sotto: se il ruolo che
  -- esegue il file non può vedere tutte le righe, Postgres dà un errore invece di mostrarne meno
  perform set_config('row_security', 'off', true);

  -- 1. La sezione è vuota? Le tabelle vengono prima bloccate: così nessuno può scriverci
  --    tra questo controllo e la rimozione. Se dopo 10 secondi sono ancora in uso, ci si
  --    ferma qui senza cambiare nulla.
  begin
    foreach v_tabella in array v_tabelle loop
      if to_regclass('public.' || v_tabella) is not null then
        execute format('lock table public.%I in access exclusive mode', v_tabella);
        execute format('select exists (select 1 from public.%I)', v_tabella) into v_ci_sono;
        if v_ci_sono then
          v_piene := v_piene || v_tabella;
        end if;
      end if;
    end loop;

    if to_regclass('storage.objects') is not null then
      if exists (select 1 from storage.objects o where o.bucket_id = 'coaching-photos') then
        v_piene := v_piene || 'foto nella cartella coaching-photos'::text;
      end if;
    end if;
  exception
    when lock_not_available or deadlock_detected then
      raise exception '%', c_in_uso;
    when insufficient_privilege then
      raise exception 'Annullamento NON eseguito: il ruolo che esegue il file non vede tutto il contenuto della sezione. Va eseguito con il ruolo postgres. Non è stato cambiato nulla.';
  end;

  if cardinality(v_piene) > 0 then
    if v_piene = array['coaching_access'] then
      raise exception 'Annullamento NON eseguito: la sezione è ancora attiva per almeno un account (coaching_access). Prima disattivala con il file 5, poi esegui di nuovo questo file. Non è stato cambiato nulla.';
    end if;
    raise exception 'Annullamento NON eseguito: la sezione contiene già dei dati (%). Questo file la toglie solo quando è vuota, per non perdere nulla. Non è stato cambiato nulla.',
      array_to_string(v_piene, ', ');
  end if;

  -- 2. Si toglie quello che ha creato il file 2, dalla regola sulle foto (che legge
  --    coaching_access) fino alle tabelle e alla funzione. Senza «cascade»: se qualcos'altro
  --    nel database usasse ancora una di queste cose, ci si ferma senza cambiare nulla.
  --    Anche qui c'è un'attesa (per un attimo vanno bloccati l'archivio dei file e l'elenco
  --    degli account): se finisce, ci si ferma senza cambiare nulla.
  begin
    if to_regclass('storage.objects') is not null then
      drop policy if exists coaching_photos_select_own on storage.objects;
      drop policy if exists coaching_photos_delete_own on storage.objects;
    end if;
    if to_regclass('public.coaching_docs') is not null then
      drop policy if exists coaching_docs_select_own on public.coaching_docs;
      drop policy if exists coaching_docs_insert_own on public.coaching_docs;
      drop policy if exists coaching_docs_update_own on public.coaching_docs;
      drop policy if exists coaching_docs_delete_own on public.coaching_docs;
      drop trigger if exists trg_coaching_docs_updated_at on public.coaching_docs;
    end if;
    if to_regclass('public.coaching_client_access') is not null then
      drop trigger if exists trg_coaching_client_access_updated_at on public.coaching_client_access;
    end if;
    if to_regclass('public.coaching_client_consent') is not null then
      drop trigger if exists trg_coaching_client_consent_updated_at on public.coaching_client_consent;
    end if;
    if to_regclass('public.coaching_access') is not null then
      drop policy if exists coaching_access_select_own on public.coaching_access;
    end if;
    drop table if exists public.coaching_client_consent;
    drop table if exists public.coaching_client_access;
    drop table if exists public.coaching_docs;
    drop table if exists public.coaching_access;
    drop function if exists public.set_coaching_docs_updated_at();
  exception
    when lock_not_available or deadlock_detected then
      raise exception '%', c_in_uso;
    when dependent_objects_still_exist then
      raise exception 'Annullamento NON eseguito: qualcos''altro nel database usa ancora una parte della sezione (%). Non è stato cambiato nulla: da far controllare.', sqlerrm;
    when others then
      raise exception 'Annullamento NON eseguito: una parte della sezione non si è potuta togliere (%). Non è stato cambiato nulla: da far controllare.', sqlerrm;
  end;

  -- 3. La cartella delle foto, vuota. Se Supabase non lascia toglierla da qui, resta (vuota e
  --    senza regole) e il risultato qui sotto lo dice.
  if to_regclass('storage.buckets') is not null then
    begin
      delete from storage.buckets where id = 'coaching-photos';
    exception when others then
      null;
    end;
  end if;
end
$$;

-- Il risultato: che cosa resta della sezione
select controllo, esito, dettaglio
from (
  select 1 as n, 'Tabelle della sezione' as controllo,
         case when r.restano is null then 'OK' else 'NO' end as esito,
         case when r.restano is null then 'Tolte: coaching_access, coaching_docs, coaching_client_access, coaching_client_consent (con le loro regole e i loro trigger).'
              else 'Ancora presenti: ' || r.restano || '.' end as dettaglio
  from (select string_agg(t.nome, ', ' order by t.nome) as restano
          from unnest(array['coaching_access', 'coaching_docs', 'coaching_client_access', 'coaching_client_consent']) as t(nome)
         where to_regclass('public.' || t.nome) is not null) r

  union all
  select 2, 'Regola sulle foto',
         case when x.restano is null then 'OK' else 'NO' end,
         case when x.restano is null then 'Tolta.' else 'Ancora presente: ' || x.restano || '.' end
  from (select string_agg(p.policyname::text, ', ' order by p.policyname) as restano
          from pg_policies p
         where p.schemaname = 'storage' and p.tablename = 'objects'
           and p.policyname in ('coaching_photos_select_own', 'coaching_photos_delete_own')) x

  union all
  select 3, 'Funzione set_coaching_docs_updated_at',
         case when to_regprocedure('public.set_coaching_docs_updated_at()') is null then 'OK' else 'NO' end,
         case when to_regprocedure('public.set_coaching_docs_updated_at()') is null then 'Tolta.' else 'Ancora presente.' end

  union all
  select 4, 'Cartella delle foto coaching-photos',
         case when c.rimasta then 'ATTENZIONE' else 'OK' end,
         case when c.rimasta
              then 'È rimasta, vuota e senza regole: Supabase non ha lasciato toglierla da qui. Va tolta dal pannello Storage (cartella coaching-photos → elimina la cartella).'
              else 'Tolta.' end
  from (select query_to_xml(
                 case when to_regclass('storage.buckets') is not null
                           and coalesce(has_table_privilege(to_regclass('storage.buckets'), 'SELECT'), false)
                      then 'select 1 as x from storage.buckets b where b.id = ''coaching-photos'''
                      else 'select 1 as x where false' end,
                 true, false, '')::text like '%<x>1</x>%' as rimasta) c

  union all
  select 5, 'Tabelle di FitFlow',
         case when to_regclass('public.user_app_state') is not null and to_regclass('public.client_portal_links') is not null
              then 'OK' else 'ATTENZIONE' end,
         case when to_regclass('public.user_app_state') is not null and to_regclass('public.client_portal_links') is not null
              then 'Ci sono ancora, non toccate da questo file.'
              else 'Manca user_app_state o client_portal_links: questo file non le tocca, mancavano già prima. Da far controllare.' end
) as annullamento
order by n;
