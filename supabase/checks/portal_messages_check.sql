-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO DEI MESSAGGI DEL PORTALE CLIENTE — sola lettura, non modifica nulla
-- Da eseguire sul progetto vero PRIMA di ripubblicare la funzione client-portal
-- (vedi supabase/functions/client-portal/DA-PUBBLICARE.md), e se si vuole di
-- nuovo dopo: i numeri non cambiano, la funzione nuova semplicemente non usa più
-- le righe contate qui.
--
-- Perché serve: fino ad oggi il portale dei clienti (client.html) mostrava, contava
-- e segnava come letti i messaggi guardando solo il codice del link. Un altro
-- account poteva quindi scrivere messaggi con il codice di un cliente non suo, e il
-- cliente li vedeva come scritti dal trainer. Questo controllo dice se è già successo.
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
-- Il risultato è una tabellina di soli numeri: non contiene nomi, testi né codici
-- dei clienti, quindi si può condividere.
--
-- Cosa guardare:
--   riga 1  "Messaggi senza account"           → di solito 0. Se non è 0, quei
--           messaggi dopo la ripubblicazione non compaiono più nel portale (il
--           trainer già oggi non li vede). Non è un attacco, solo righe vecchie.
--   riga 2  "Messaggi di un account diverso da chi ha il link" → DEVE essere 0.
--           Se non è 0, qualcuno ha già scritto nel portale di un cliente non suo:
--           fermarsi e farlo vedere a chi segue la parte tecnica prima di altro.
--   riga 3  "…di cui finti messaggi del trainer" → la parte della riga 2 che il
--           cliente vedeva come «Trainer».
--   riga 4  "…di cui con una data nel futuro"    → la parte della riga 2 che
--           bloccava l'invio dei messaggi del cliente.
-- ════════════════════════════════════════════════════════════════════
with righe as (
  select m.user_id as autore, l.user_id as proprietario, m.sender, m.created_at
  from public.client_messages m
  left join public.client_portal_links l on l.token = m.client_token
)
select *
from (
  select 1 as riga, 'Messaggi senza account'::text as controllo,
         (select count(*) from righe where autore is null)::text as valore,
         'di solito 0'::text as atteso
  union all
  select 2, 'Messaggi di un account diverso da chi ha il link',
         (select count(*) from righe where proprietario is not null and autore is not null and autore <> proprietario)::text,
         '0'
  union all
  select 3, '…di cui finti messaggi del trainer',
         (select count(*) from righe where proprietario is not null and autore is not null and autore <> proprietario and sender = 'trainer')::text,
         '0'
  union all
  select 4, '…di cui con una data nel futuro',
         (select count(*) from righe where proprietario is not null and autore is not null and autore <> proprietario and created_at > now())::text,
         '0'
) controlli
order by riga;
