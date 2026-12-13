-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO DI CODICE NASCOSTO NEI DATI DEGLI ACCOUNT — sola lettura, non modifica nulla
-- Da eseguire sul progetto vero dopo aver pubblicato le correzioni del portale
-- cliente (client.html e funzione client-portal).
--
-- Perché serve: fino ad oggi il portale dei clienti (client.html) scriveva nella
-- pagina alcuni dati delle lezioni (orario, data, durata, identificativi) così come
-- erano salvati nell'account del trainer. Un account creato apposta poteva salvare al
-- loro posto un pezzo di pagina con dentro un programma, e mandare a qualcuno un
-- link del portale che lo faceva partire. Questo controllo cerca nei dati salvati i
-- segni tipici di un tentativo del genere.
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
--
-- Cosa guardare:
--   - Nessuna riga: va tutto bene.
--   - Una o più righe: per ogni account indicato ci sono nei dati testi che sembrano
--     pezzi di pagina o programmi («<…», «onerror», «onload», «javascript:»).
--     La colonna "quanti" dice quanti segni sono stati trovati. Non vuol dire per
--     forza un attacco (una nota scritta con il segno «<» basta a farla comparire):
--     farlo vedere a chi segue la parte tecnica, che guarderà quei dati da vicino.
--     Il risultato contiene solo l'identificativo dell'account, nessun dato dei clienti.
-- ════════════════════════════════════════════════════════════════════
select s.user_id,
       (select count(*)
          from regexp_matches(s.app_data::text, '<[a-z/!]|onerror|onload|javascript:', 'gi')) as quanti
from public.user_app_state s
where s.app_data::text ~* '<[a-z/!]|onerror|onload|javascript:'
order by quanti desc, s.user_id;
