-- ════════════════════════════════════════════════════════════════════
-- APPLICATA al progetto FITFLOW il 2026-12-06, dall'SQL Editor di Supabase, con
-- l'ok del coach (nome migrazione: client_portal_links_retire). Controllo dopo
-- (supabase/checks/portal_links_check.sql): tutto come atteso.
--
-- A COSA SERVE
-- Oggi, quando un codice del portale esce dai dati di un trainer («Nuovo link»,
-- cliente eliminato, account eliminato, oppure un salvataggio a cui per errore
-- manca un cliente), la sua riga in client_portal_links viene CANCELLATA. Il
-- codice torna libero e il primo account che lo scrive nei propri dati ne
-- diventa il proprietario: chi conosceva il vecchio link può così mostrare a
-- quella persona un portale finto a nome del trainer.
--
-- Con questa migrazione un codice usato una volta non passa mai a un altro
-- account:
--   - un codice che esce dai dati del trainer resta nella tabella, «ritirato»
--     (colonna retired_at): il vecchio link non apre più nulla, perché il codice
--     non è più nei dati del trainer, ma nessun altro può prenderlo;
--   - se lo stesso trainer lo rimette nei suoi dati (per esempio ripristinando
--     un backup) il codice torna attivo, come prima;
--   - se spariscono solo i dati del trainer (per esempio un'eliminazione
--     dell'account che si ferma a metà) i codici restano suoi, ritirati, e
--     tornano attivi quando l'app ricrea i dati;
--   - quando una riga sparisce davvero (account eliminato, in qualunque ordine
--     avvenga) resta un'impronta del codice (non il codice: solo il suo
--     riassunto sha256, senza legame con l'account) nella tabella
--     client_portal_links_retired, e quel codice non si può più registrare;
--   - i codici già liberati prima di questa migrazione e rimasti nei messaggi
--     (client_messages) ricevono subito la loro impronta (sezione 1b).
--
-- COSA NON FA
--   - non modifica i dati dei trainer: user_app_state non viene toccata
--   - non cambia i codici: i link attivi continuano a funzionare
--   - non richiede modifiche ad app.html né alle funzioni del portale (un codice
--     ritirato non è più nei dati del trainer, quindi il portale risponde
--     «link non valido» come oggi)
--
-- DA SAPERE (da dire al coach)
-- Dopo l'eliminazione di un account, i suoi vecchi link non funzionano mai più,
-- nemmeno se un backup viene ripristinato in un account nuovo: in quel caso
-- serve un «Nuovo link» per ogni cliente.
-- Lo stesso vale per i codici liberati prima di questa migrazione (clienti
-- eliminati o «Nuovo link» premuto prima di oggi): non tornano attivi nemmeno se
-- il coach ripristina un vecchio backup con quel cliente, e serve un «Nuovo link».
--
-- ORDINE CONSIGLIATO
--   1. applicare questa migrazione, tutta insieme (Supabase → SQL Editor →
--      incolla TUTTO questo file → Run)
--   2. eseguire il controllo supabase/checks/portal_links_check.sql
-- Il vecchio file 20261113080000_client_portal_links.sql NON va più rieseguito:
-- rimetterebbe la funzione che cancella i codici. Se succedesse per errore, i
-- codici cancellati restano comunque bloccati (sezione 4) e basta rieseguire
-- questo file.
--
-- Si può eseguire più volte senza danni.
-- Per tornare indietro: sezione ROLLBACK in fondo.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Colonna «ritirato» e registro delle impronte ─────────────────
alter table public.client_portal_links add column if not exists retired_at timestamptz;

comment on column public.client_portal_links.retired_at is
  'Quando il codice è uscito dai dati del trainer. Un codice ritirato non apre il portale e non può passare a un altro account.';

create table if not exists public.client_portal_links_retired (
  token_hash text primary key,                 -- sha256 del codice, in esadecimale
  retired_at timestamptz not null default now()
);

comment on table public.client_portal_links_retired is
  'Impronte (sha256) dei codici del portale cancellati con un account o liberati prima di questa migrazione: non si possono più registrare. La compilano un trigger e questa migrazione: non modificare a mano.';

-- Nessuno dal browser può leggerla o scriverla: la scrivono solo i trigger qui sotto.
alter table public.client_portal_links_retired enable row level security;
revoke all on table public.client_portal_links_retired from public, anon, authenticated;

-- ── 1b. Codici già liberati prima di questa migrazione ──────────────
-- Quelli cancellati prima di oggi non sono più nella tabella dei link. Di quelli
-- che hanno scambiato messaggi resta il codice in client_messages: se non è nei
-- dati di nessun trainer e non è registrato, se ne blocca l'impronta.
insert into public.client_portal_links_retired (token_hash)
select distinct encode(sha256(convert_to(m.client_token, 'UTF8')), 'hex')
from public.client_messages m
where length(m.client_token) between 1 and 200
  and not exists (select 1 from public.client_portal_links l where l.token = m.client_token)
  and not exists (
    select 1
    from public.user_app_state s
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(s.app_data -> 'clients') = 'array'
           then s.app_data -> 'clients' else '[]'::jsonb end
    ) as c(value)
    where c.value ->> 'shareToken' = m.client_token)
on conflict (token_hash) do nothing;

-- ── 2. Allineamento: ritira invece di cancellare ────────────────────
-- Stessa funzione di 20261113080000_client_portal_links.sql, con tre differenze:
--   - i codici che non sono più nei dati vengono ritirati, non cancellati
--   - un codice ritirato che lo stesso trainer rimette nei dati torna attivo
--   - un codice di un account eliminato (impronta nel registro) non si registra
create or replace function public.sync_client_portal_links(p_user_id uuid, p_app_data jsonb)
returns void
language sql
set search_path = ''
as $$
  with wanted as materialized (
    -- una riga per codice; se due clienti avessero lo stesso codice vale il
    -- primo della lista, come fa la funzione client-portal
    select distinct on (c.value ->> 'shareToken')
           c.value ->> 'shareToken' as token,
           c.value ->> 'id'         as client_id
    from jsonb_array_elements(
           case when jsonb_typeof(p_app_data -> 'clients') = 'array'
                then p_app_data -> 'clients' else '[]'::jsonb end
         ) with ordinality as c(value, pos)
    where jsonb_typeof(c.value -> 'shareToken') = 'string'
      and length(c.value ->> 'shareToken') between 1 and 200
    order by c.value ->> 'shareToken', c.pos
  ),
  retired as (
    update public.client_portal_links l
    set retired_at = now(), updated_at = now()
    where l.user_id = p_user_id
      and l.retired_at is null
      and not exists (select 1 from wanted w where w.token = l.token)
  ),
  changed as (
    update public.client_portal_links l
    set client_id = w.client_id, retired_at = null, updated_at = now()
    from wanted w
    where l.token = w.token
      and l.user_id = p_user_id
      and (l.client_id is distinct from w.client_id or l.retired_at is not null)
  )
  insert into public.client_portal_links (token, user_id, client_id)
  select w.token, p_user_id, w.client_id
  from wanted w
  where not exists (select 1 from public.client_portal_links l where l.token = w.token)
    and not exists (select 1 from public.client_portal_links_retired r
                    where r.token_hash = encode(sha256(convert_to(w.token, 'UTF8')), 'hex'))
  order by w.token
  on conflict (token) do nothing;
$$;

revoke all on function public.sync_client_portal_links(uuid, jsonb) from public, anon, authenticated;

-- ── 3. Impronta di ogni riga cancellata davvero ─────────────────────
-- Una riga sparisce solo quando sparisce l'account (funzione delete-account,
-- cancellazione a cascata da auth.users; con la sezione 3b i dati del trainer
-- eliminati ritirano i codici invece di cancellarli): il trigger sta sulla
-- tabella dei link, quindi vale in qualunque ordine avvenga.
create or replace function public.client_portal_links_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.client_portal_links_retired (token_hash)
  values (encode(sha256(convert_to(old.token, 'UTF8')), 'hex'))
  on conflict (token_hash) do nothing;
  return null;
end;
$$;

revoke all on function public.client_portal_links_tombstone() from public, anon, authenticated;

drop trigger if exists trg_client_portal_links_tombstone on public.client_portal_links;
create trigger trg_client_portal_links_tombstone
  after delete on public.client_portal_links
  for each row execute function public.client_portal_links_tombstone();

-- ── 3b. Dati del trainer eliminati: i link si ritirano, non si cancellano ──
-- delete-account toglie prima i dati del trainer e per ultimo l'utente: se si ferma
-- in mezzo l'account resta, e l'app ricrea i dati dal dispositivo. I codici devono
-- allora tornare a funzionare: qui restano del trainer, ritirati, e spariscono
-- (lasciando l'impronta, sezione 3) solo con l'account, per la cancellazione a
-- cascata da auth.users.
create or replace function public.user_app_state_sync_portal_links()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
begin
  if tg_op = 'DELETE' then
    v_user_id := old.user_id;
    update public.client_portal_links
    set retired_at = now(), updated_at = now()
    where user_id = old.user_id and retired_at is null;
  else
    v_user_id := new.user_id;
    if tg_op = 'UPDATE' and old.user_id is distinct from new.user_id then
      delete from public.client_portal_links where user_id = old.user_id;
    end if;
    perform public.sync_client_portal_links(new.user_id, new.app_data);
  end if;
  return null;
exception when others then
  raise warning 'client_portal_links non allineata per il trainer %: % (%)', v_user_id, sqlerrm, sqlstate;
  return null;
end;
$$;

revoke all on function public.user_app_state_sync_portal_links() from public, anon, authenticated;

-- ── 4. Un codice con l'impronta non si registra più ─────────────────
-- Seconda serratura, indipendente dalla funzione della sezione 2: anche se
-- qualcuno rieseguisse per errore il vecchio file, che cancella i codici invece
-- di ritirarli, un codice cancellato non può passare a un altro account.
create or replace function public.client_portal_links_refuse_retired()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.client_portal_links_retired r
             where r.token_hash = encode(sha256(convert_to(new.token, 'UTF8')), 'hex')) then
    return null;  -- la riga non viene scritta, senza errore
  end if;
  return new;
end;
$$;

revoke all on function public.client_portal_links_refuse_retired() from public, anon, authenticated;

drop trigger if exists trg_client_portal_links_refuse_retired on public.client_portal_links;
create trigger trg_client_portal_links_refuse_retired
  before insert on public.client_portal_links
  for each row execute function public.client_portal_links_refuse_retired();

-- ── 5. Controllo ────────────────────────────────────────────────────
do $$
declare
  v_attivi integer;
  v_ritirati integer;
  v_impronte integer;
begin
  if not (select c.relrowsecurity from pg_class c where c.oid = 'public.client_portal_links_retired'::regclass)
     or has_table_privilege('anon', 'public.client_portal_links_retired', 'select')
     or has_table_privilege('authenticated', 'public.client_portal_links_retired', 'select')
     or has_table_privilege('authenticated', 'public.client_portal_links_retired', 'insert') then
    raise exception 'client_portal_links_retired non è protetta. Migrazione interrotta.';
  end if;
  if (select count(*) from pg_trigger t
      where t.tgrelid = 'public.client_portal_links'::regclass
        and t.tgname in ('trg_client_portal_links_tombstone', 'trg_client_portal_links_refuse_retired')
        and t.tgenabled = 'O') <> 2 then
    raise exception 'I trigger del ritiro dei codici non sono attivi. Migrazione interrotta.';
  end if;

  select count(*) filter (where retired_at is null), count(*) filter (where retired_at is not null)
    into v_attivi, v_ritirati
  from public.client_portal_links;
  select count(*) into v_impronte from public.client_portal_links_retired;
  raise notice 'client_portal_links: % link attivi, % ritirati, % impronte di codici cancellati.', v_attivi, v_ritirati, v_impronte;
end;
$$;

-- ════════════════════════════════════════════════════════════════════
-- ROLLBACK (non eseguire, solo per riferimento). Riporta la situazione di
-- prima: i codici tornano a essere cancellati e liberati, cioè si riapre il
-- problema descritto in alto. I link attivi continuano a funzionare.
--
--   drop trigger if exists trg_client_portal_links_refuse_retired on public.client_portal_links;
--   drop trigger if exists trg_client_portal_links_tombstone on public.client_portal_links;
--   drop function if exists public.client_portal_links_refuse_retired();
--   drop function if exists public.client_portal_links_tombstone();
--   delete from public.client_portal_links where retired_at is not null;
--   alter table public.client_portal_links drop column if exists retired_at;
--   drop table if exists public.client_portal_links_retired;
--   poi rieseguire SOLO la sezione 2 di 20261113080000_client_portal_links.sql
--   (le due funzioni di prima, sync_client_portal_links e user_app_state_sync_portal_links, con i revoke e il trigger).
-- ════════════════════════════════════════════════════════════════════
