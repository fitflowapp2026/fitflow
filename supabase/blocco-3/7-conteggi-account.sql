-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 7 (A PARTE) — CONTEGGI DI UN ACCOUNT DI PROVA
-- «Alimentazione e allenamento» (database di FitFlow, Supabase)
--
-- QUANDO SERVE
-- Solo per la serata di prova, e solo con l'account DI PROVA: per vedere quanti
-- dati ha, per esempio prima e dopo un passaggio della prova, e per controllare
-- che dopo la sua eliminazione non resti nulla. Non usarlo con gli account veri.
--
-- COSA FA
-- Per l'account scritto nella riga segnata con ▶▶▶ conta: se l'account esiste,
-- se la sezione è attiva, i documenti della sezione (base, schede dei clienti,
-- diari), gli accessi al portale, i consensi, le foto nella sua cartella, i suoi
-- dati di FitFlow e i link del portale dei suoi clienti.
-- Se nessun account ha quell'email (per esempio perché è appena stato
-- eliminato), conta invece i dati rimasti senza account: le foto fuori dalle
-- cartelle degli account esistenti, e le righe di FitFlow e della sezione di
-- account che non esistono più. Queste righe guardano TUTTI gli account, non
-- solo quello di prova, ma mostrano solo numeri.
--
-- CAMBIA QUALCOSA? No, nulla. Legge solo dei conteggi: numeri, mai il contenuto
-- dei dati, né email, né codici degli account.
--
-- COME SI USA
-- 1. Più sotto, nella riga segnata con ▶▶▶, scrivere l'email dell'account di
--    prova al posto di SCRIVI-QUI-LA-EMAIL, lasciando i due apici intorno.
--    L'email va scritta solo nell'editor di Supabase, dopo aver incollato: il
--    file del progetto resta con SCRIVI-QUI-LA-EMAIL (il progetto è pubblico).
--    Maiuscole, spazi e a capo prima o dopo l'email non contano.
-- 2. Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
--    Prima di premere Run non lasciare selezionata una parte del testo.
--
-- PER CONTROLLARE UN'ELIMINAZIONE
-- 1. Prima di eliminare l'account di prova, eseguire il file con la sua email:
--    la prima riga deve dire «Account con questa email», con 1.
-- 2. Eliminare l'account.
-- 3. Nella stessa query, senza riscrivere l'email, premere di nuovo Run. La
--    prima riga ora dice «Nessun account con questa email» e sotto ci sono i
--    dati rimasti senza account: devono essere tutti 0. Se non lo sono,
--    copiare la tabella e chiedere aiuto.
-- Se al punto 1 la prima riga non diceva 1, il controllo non vale: l'email era
-- scritta male, oppure l'account non c'era.
--
-- RISULTATO ATTESO
-- Una tabella con due colonne: cosa (che cosa è stato contato) e quanti.
-- Se l'email non è stata scritta: una riga sola che chiede di scriverla, e non
-- viene letto nulla. Se più account hanno quell'email: una riga sola che lo
-- dice, e nessun altro conteggio. Se nessun account ha quell'email: una riga
-- che lo dice e, sotto, i dati rimasti senza account (di tutti gli account).
-- Se una riga dice «non si può contare», il numero manca apposta (una tabella
-- assente, o una che il file non vede per intero): copiare la tabella e chiedere.
-- Il risultato contiene solo numeri: si può condividere per chiedere aiuto.
-- ════════════════════════════════════════════════════════════════════
with
scritta (testo) as (
  select 'SCRIVI-QUI-LA-EMAIL'::text   -- ▶▶▶ l'email dell'account di prova, tra i due apici
),
-- gli spazi e i segni invisibili che un copia e incolla può lasciare: spazi, tab, a capo, spazi «invisibili»,
-- segni di direzione del testo, segni che uniscono o separano le lettere, trattino morbido
spazi (classe) as (
  select '[:space:]\u00a0\u00ad\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2064\u2066-\u2069\u3000\ufeff'::text
),
-- L'email senza spazi prima e dopo, in minuscolo; è valida se ha una @ e niente spazi in mezzo
email as (
  select x.email,
         x.email ~ ('^[^@' || s.classe || ']+@[^@' || s.classe || ']+$') as valida
  from spazi s
  cross join lateral (
    select lower(regexp_replace(w.testo, '^[' || s.classe || ']+|[' || s.classe || ']+$', '', 'g')) as email
    from scritta w
  ) as x
),
-- Quanti account hanno questa email. Si guarda solo se l'email è valida: query_to_xml esegue
-- la domanda soltanto in quel caso (e accetta solo domande di lettura).
account as (
  select e.valida, l.leggibile,
         case when e.valida and l.leggibile
              then query_to_xml(
                     format('select count(*) as quanti, case when count(*) = 1 then min(u.id::text) end as id'
                            || ' from auth.users u where lower(u.email) = %L', e.email),
                     true, false, '')::text
         end as risposta
  from email e
  cross join (select to_regclass('auth.users') is not null
                     and coalesce(has_table_privilege(to_regclass('auth.users'), 'SELECT'), false)
                     -- e solo se chi esegue il file vede tutte le righe (nessuna protezione per riga gliene nasconde)
                     and not coalesce(row_security_active(to_regclass('auth.users')), false) as leggibile) as l
),
trovato as (
  select a.valida, a.leggibile,
         (regexp_match(a.risposta, '<quanti>([0-9]+)</quanti>'))[1]::bigint as quanti,
         (regexp_match(a.risposta, '<id>([0-9a-f-]+)</id>'))[1] as id
  from account a
),
-- Che cosa si conta (solo il numero delle righe, mai il contenuto):
--  - con esattamente un account con questa email (trovati = 1): i dati di quell'account;
--  - con nessun account con questa email (trovati = 0): i dati rimasti senza account, guardando
--    tutti gli account (dopo un'eliminazione devono essere tutti 0). Il confronto con gli account
--    è fatto come testo, così funziona anche se una colonna user_id non fosse di tipo uuid.
voci (n, trovati, cosa, tabella, conta) as (
  values
    (2, 1, 'Sezione attiva per l''account (coaching_access)', 'public.coaching_access',
        'select count(*) as quanti from public.coaching_access t where t.user_id = %L::uuid'),
    (3, 1, 'Documento «base» della sezione (coaching_docs)', 'public.coaching_docs',
        'select count(*) as quanti from public.coaching_docs t where t.user_id = %L::uuid and t.doc = ''base'''),
    (4, 1, 'Schede dei clienti, documenti «client:» (coaching_docs)', 'public.coaching_docs',
        'select count(*) as quanti from public.coaching_docs t where t.user_id = %L::uuid and left(t.doc, 7) = ''client:'''),
    (5, 1, 'Diari dei clienti, documenti «log:» (coaching_docs)', 'public.coaching_docs',
        'select count(*) as quanti from public.coaching_docs t where t.user_id = %L::uuid and left(t.doc, 4) = ''log:'''),
    (6, 1, 'Accessi al portale dei clienti (coaching_client_access)', 'public.coaching_client_access',
        'select count(*) as quanti from public.coaching_client_access t where t.user_id = %L::uuid'),
    (7, 1, 'Consensi dei clienti (coaching_client_consent)', 'public.coaching_client_consent',
        'select count(*) as quanti from public.coaching_client_consent t where t.user_id = %L::uuid'),
    (8, 1, 'Foto nella cartella dell''account (coaching-photos)', 'storage.objects',
        'select count(*) as quanti from storage.objects t where t.bucket_id = ''coaching-photos'' and split_part(t.name, ''/'', 1) = %L'),
    (9, 1, 'Dati di FitFlow dell''account (user_app_state)', 'public.user_app_state',
        'select count(*) as quanti from public.user_app_state t where t.user_id = %L::uuid'),
    (10, 1, 'Link del portale dei clienti (client_portal_links)', 'public.client_portal_links',
        'select count(*) as quanti from public.client_portal_links t where t.user_id = %L::uuid'),
    (11, 0, 'Tutti gli account: attivazioni della sezione senza account (coaching_access)', 'public.coaching_access',
        'select count(*) as quanti from public.coaching_access t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (12, 0, 'Tutti gli account: documenti della sezione senza account (coaching_docs)', 'public.coaching_docs',
        'select count(*) as quanti from public.coaching_docs t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (13, 0, 'Tutti gli account: accessi al portale senza account (coaching_client_access)', 'public.coaching_client_access',
        'select count(*) as quanti from public.coaching_client_access t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (14, 0, 'Tutti gli account: consensi senza account (coaching_client_consent)', 'public.coaching_client_consent',
        'select count(*) as quanti from public.coaching_client_consent t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (15, 0, 'Tutti gli account: foto in coaching-photos fuori dalle cartelle degli account esistenti', 'storage.objects',
        'select count(*) as quanti from storage.objects t where t.bucket_id = ''coaching-photos'' and not exists (select 1 from auth.users u where u.id::text = split_part(t.name, ''/'', 1))'),
    (16, 0, 'Tutti gli account: dati di FitFlow senza account (user_app_state)', 'public.user_app_state',
        'select count(*) as quanti from public.user_app_state t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (17, 0, 'Tutti gli account: link del portale senza account (client_portal_links)', 'public.client_portal_links',
        'select count(*) as quanti from public.client_portal_links t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (18, 0, 'Tutti gli account: messaggi senza account (client_messages)', 'public.client_messages',
        'select count(*) as quanti from public.client_messages t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)'),
    (19, 0, 'Tutti gli account: collegamenti a Google Calendar senza account (google_calendar_connections)', 'public.google_calendar_connections',
        'select count(*) as quanti from public.google_calendar_connections t where not exists (select 1 from auth.users u where u.id::text = t.user_id::text)')
),
-- Si conta solo se c'è esattamente un account con questa email, o nessuno. Con il segnaposto, con
-- un'email non valida (senza @ o con spazi in mezzo) o con più account non si conta nulla.
-- Una tabella si conta solo se chi esegue il file ne vede tutte le righe: se una protezione per riga
-- gliene nasconde qualcuna (protetta), la riga lo dice invece di mostrare un numero che sarebbe troppo basso.
conteggi as (
  select v.n, v.cosa, v.conta, t.id,
         to_regclass(v.tabella) is not null
           and coalesce(has_table_privilege(to_regclass(v.tabella), 'SELECT'), false) as leggibile,
         coalesce(row_security_active(to_regclass(v.tabella)), false) as protetta
  from voci v
  cross join trovato t
  where t.quanti = v.trovati
)
select cosa, quanti
from (
  select 1 as n,
         case when not t.valida
                then 'Manca l''email dell''account di prova, oppure contiene spazi o un a capo: scrivila tra i due apici nella riga segnata con ▶▶▶ e premi di nuovo Run. Non è stato letto nulla.'
              when not t.leggibile or t.quanti is null
                then 'Non si può contare: manca l''elenco degli account (auth.users), oppure chi esegue il file non può leggerlo tutto. Va eseguito con il ruolo postgres. Non è stato contato nient''altro.'
              when t.quanti = 1
                then 'Account con questa email'
              when t.quanti = 0
                then 'Nessun account con questa email: non esiste, è già stato eliminato o l''email è scritta male. Le righe qui sotto contano i dati rimasti senza account, guardando tutti gli account, e mostrano solo numeri. Dopo un''eliminazione devono essere tutte 0. Il controllo vale solo se prima dell''eliminazione, con lo stesso testo, questa riga diceva 1.'
              else 'Più account con questa email: non è stato contato nient''altro. Da far controllare.' end as cosa,
         t.quanti
  from trovato t

  union all
  select c.n,
         c.cosa || case when c.leggibile and not c.protetta then ''
                        when c.leggibile then ': non si può contare, chi esegue il file non vede tutte le righe (va eseguito con il ruolo postgres)'
                        else ': tabella assente, non si può contare' end,
         case when c.leggibile and not c.protetta
              then (regexp_match(query_to_xml(format(c.conta, c.id), true, false, '')::text,
                                 '<quanti>([0-9]+)</quanti>'))[1]::bigint end
  from conteggi c
) as conteggi_account
order by n;
