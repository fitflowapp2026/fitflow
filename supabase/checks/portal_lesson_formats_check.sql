-- ════════════════════════════════════════════════════════════════════
-- CONTROLLO DEI DATI DELLE LEZIONI PER LA NUOVA FUNZIONE client-portal
-- Sola lettura: non modifica nulla. Da eseguire sul progetto vero PRIMA di
-- pubblicare la nuova funzione client-portal (passo 2b, punto 4, e
-- supabase/functions/client-portal/DA-PUBBLICARE.md); dopo, i numeri restano uguali.
--
-- Perché serve: la nuova funzione manda al portale data, orario, durata, stato,
-- tipo e codici di ogni lezione (e il codice del percorso) solo se hanno la forma
-- che l'app scrive («2026-12-01», «10:00», 60, un testo; il codice della lezione
-- solo se è fatto di lettere, cifre, «_» e «-», al massimo 60, come
-- «lesson_ab12cd34_lx9k2p»). Un valore di forma diversa (per esempio arrivato da un
-- backup importato o da una versione molto vecchia dell'app) dopo la pubblicazione
-- non arriva più al portale. Questo controllo conta, in tutti gli account insieme,
-- quanti valori sono in quella situazione. Un campo che manca del tutto non conta:
-- prima e dopo è uguale.
--
-- Come usarlo: Supabase → SQL Editor → incolla TUTTO questo file → Run.
-- Il risultato contiene solo numeri (nessun nome, testo o codice): si può condividere.
-- Colonne: "quanti" = valori che con la nuova funzione cambiano o spariscono;
--          "di_cui_spariscono" = quelli che non arrivano più al portale.
-- Si contano tutte le lezioni e tutti i percorsi, anche di persone che il portale
-- non lo aprono mai: i numeri sono quindi il massimo possibile.
--
-- Cosa guardare: righe 2, 4, 5 e 6, colonna "di_cui_spariscono": devono dire 0. Se
-- non è 0, fermarsi e farlo vedere a chi segue la parte tecnica prima di pubblicare:
--   riga 2 codice   → per quelle lezioni i pulsanti «Sposta» e «Disdici» del portale
--                     non funzionano più (la lezione si vede lo stesso);
--   riga 4 data     → quelle lezioni non compaiono più tra le sessioni del portale
--                     e i numeri «svolte / rimaste» possono cambiare;
--   riga 5 orario   → al posto dell'ora il portale di oggi scrive «undefined»;
--   riga 6 durata   → il portale scrive «55 min» invece della durata salvata.
-- Le altre righe di solito dicono 0; se no, non cambia nulla di visibile:
--   righe 1 e 9     → quante lezioni e quanti percorsi ci sono in tutto;
--   righe 2, 3, 10, "quanti" oltre "di_cui_spariscono" → codici scritti come numero,
--                     che diventano testo (cambierebbe qualcosa solo se un percorso
--                     e le sue lezioni avessero il codice scritto in modo diverso;
--                     con un codice di lezione numerico «Sposta» e «Disdici» non
--                     funzionano già oggi);
--   righe 3 e 10, "di_cui_spariscono" → codici che già oggi non servivano al portale;
--   riga 6, "quanti" oltre "di_cui_spariscono" → durate scritte come testo («60») o
--                     vuote: il portale mostra lo stesso di prima;
--   righe 7 e 8     → stato e tipo che non sono testo: il portale li trattava già
--                     come assenti.
-- ════════════════════════════════════════════════════════════════════
with
regole as (
  select
    -- i caratteri che JavaScript toglie con trim() prima di leggere una durata scritta
    -- come testo (tab, a capo, spazio e gli altri spazi), scritti con il loro numero
    (select string_agg(chr(c), '')
       from unnest(array[9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
                         8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279]) as u(c)) as spazi,
    -- da questo valore in su un numero, letto da JavaScript, diventa infinito (e sparisce)
    power(2::numeric, 1024) - power(2::numeric, 970) as infinito
),
-- le lezioni e i percorsi di tutti gli account; un elenco mancante o di forma
-- sbagliata vale come vuoto, una voce che non è un oggetto non viene contata
lezioni as (
  select e.value as v
  from public.user_app_state s
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(s.app_data -> 'lessons') = 'array'
         then s.app_data -> 'lessons' else '[]'::jsonb end
  ) as e(value)
  where jsonb_typeof(e.value) = 'object'
),
percorsi as (
  select e.value as v
  from public.user_app_state s
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(s.app_data -> 'plans') = 'array'
         then s.app_data -> 'plans' else '[]'::jsonb end
  ) as e(value)
  where jsonb_typeof(e.value) = 'object'
),
campi (riga, elenco, campo, regola, controllo) as (
  values
    (2,  'lezioni',  'id',         'codice_lezione', 'Lezioni: codice (id)'),
    (3,  'lezioni',  'planId',     'codice', 'Lezioni: percorso (planId)'),
    (4,  'lezioni',  'date',       'data',   'Lezioni: data (date)'),
    (5,  'lezioni',  'time',       'orario', 'Lezioni: orario (time)'),
    (6,  'lezioni',  'duration',   'durata', 'Lezioni: durata (duration)'),
    (7,  'lezioni',  'status',     'testo',  'Lezioni: stato (status)'),
    (8,  'lezioni',  'lessonType', 'testo',  'Lezioni: tipo (lessonType)'),
    (10, 'percorsi', 'id',         'codice', 'Percorsi: codice (id)')
),
valori as (
  select c.riga, c.regola, x.v -> c.campo as valore,
         -- il valore come numero, quando è un numero
         case when jsonb_typeof(x.v -> c.campo) = 'number'
              then ((x.v -> c.campo) #>> '{}')::numeric end as numero
  from campi c
  join (select 'lezioni'::text as elenco, v from lezioni
        union all
        select 'percorsi'::text, v from percorsi) x on x.elenco = c.elenco
),
-- le stesse regole della funzione (idText, lessonIdText, dateText, timeText,
-- durationNumber, wordText)
esiti as (
  select v.riga,
         case
           when v.valore is null then null   -- campo assente: nulla cambia
           when v.regola = 'codice' then
             case jsonb_typeof(v.valore)
               when 'string' then null
               when 'number' then case when abs(v.numero) >= r.infinito
                                       then 'sparisce' else 'cambia' end
               else 'sparisce'
             end
           -- il codice della lezione arriva solo se, scritto come lo scrive JavaScript,
           -- è fatto di lettere, cifre, «_» e «-», al massimo 60
           when v.regola = 'codice_lezione' then
             case jsonb_typeof(v.valore)
               when 'string' then case when (v.valore #>> '{}') ~ '^[A-Za-z0-9_-]{1,60}$'
                                       then null else 'sparisce' end
               when 'number' then
                 case
                   -- un numero intero: sole cifre (e il «-»), arriva come testo. Da
                   -- 999999999999999934464 in su JavaScript lo legge come 1e21 e lo
                   -- scrive «1e+21»: sparisce (solo un testo scritto a mano lo contiene)
                   when v.numero = trunc(v.numero) and abs(v.numero) < 999999999999999934464
                     then 'cambia'
                   -- sotto 0,000001 JavaScript lo scrive come «1e-7»: arriva se ha una
                   -- sola cifra
                   when v.numero <> 0 and abs(v.numero) < 0.000001
                        and length(ltrim(replace(trim_scale(abs(v.numero))::text, '.', ''), '0')) = 1
                     then 'cambia'
                   -- tutti gli altri contengono un punto («1.5») o un «+» («1e+21»)
                   else 'sparisce'
                 end
               else 'sparisce'
             end
           when v.regola = 'data' then
             case when jsonb_typeof(v.valore) = 'string'
                   and (v.valore #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                  then null else 'sparisce' end
           when v.regola = 'orario' then
             case when jsonb_typeof(v.valore) = 'string'
                   and (v.valore #>> '{}') ~ '^[0-9]{1,2}:[0-9]{2}$'
                  then null else 'sparisce' end
           when v.regola = 'durata' then
             case jsonb_typeof(v.valore)
               when 'number' then case when abs(v.numero) >= r.infinito
                                       then 'sparisce' end
               when 'string' then case when btrim(v.valore #>> '{}', r.spazi) ~ '^[0-9]{1,4}$'
                                       then 'cambia' else 'sparisce' end
               -- durata vuota (null): il portale mostrava già «55 min», e così resta
               when 'null' then 'cambia'
               else 'sparisce'
             end
           when v.regola = 'testo' then
             case when jsonb_typeof(v.valore) = 'string' then null else 'sparisce' end
         end as esito
  from valori v
  cross join regole r
)
select c.riga, c.controllo,
       count(e.esito) as quanti,
       count(e.esito) filter (where e.esito = 'sparisce') as di_cui_spariscono,
       '0'::text as atteso
from campi c
left join esiti e on e.riga = c.riga
group by c.riga, c.controllo
union all
select 1, 'Lezioni in tutto (tutti gli account)', (select count(*) from lezioni), null, 'un numero qualsiasi'
union all
select 9, 'Percorsi in tutto (tutti gli account)', (select count(*) from percorsi), null, 'un numero qualsiasi'
order by 1;
