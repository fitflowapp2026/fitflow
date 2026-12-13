-- ════════════════════════════════════════════════════════════════════
-- BLOCCO 3 · FILE 5 DI 6 — DISATTIVA LA SEZIONE PER UN ACCOUNT
-- «Alimentazione e allenamento» (database di FitFlow, Supabase)
--
-- COSA FA
-- Toglie la sezione a UN account di FitFlow, scelto con la sua email. Da quel
-- momento l'account non la vede più, e il portale di ogni suo cliente non la
-- mostra più, finché non viene riattivata con il file 4.
--
-- CAMBIA QUALCOSA? Sì, una cosa sola: toglie l'account dall'elenco di chi può
-- usare la sezione. NON CANCELLA NESSUN DATO: schede, piani, diari, foto,
-- password e consensi di ogni cliente restano dove sono, e tornano visibili
-- quando la sezione viene riattivata. Per cancellare davvero dei dati si usa
-- l'app (eliminando la scheda dalla sezione), non questo file.
-- Si può rieseguire senza danni.
--
-- COME SI USA
-- 1. Più sotto, nella riga segnata con ▶▶▶, scrivere l'email dell'account al
--    posto di SCRIVI-QUI-LA-EMAIL, lasciando i due apici intorno.
--    L'email va scritta solo nell'editor di Supabase, dopo aver incollato: il
--    file del progetto resta con SCRIVI-QUI-LA-EMAIL (il progetto è pubblico).
--    Maiuscole, spazi e a capo prima o dopo l'email non contano.
-- 2. Supabase → SQL Editor → nuova query → incolla TUTTO il file → Run.
--    Prima di premere Run non lasciare selezionata una parte del testo.
--    Supabase può chiedere una conferma perché il file contiene la parola
--    «delete»: per questo file è normale.
--
-- RISULTATO ATTESO: una riga, con l'esito e una spiegazione:
--   «disattivata»                      la sezione non è più attiva per quell'account
--   «non era attiva»                   non è cambiato nulla
--   «nessun account con questa email»  non è cambiato nulla: controllare l'email
-- Se l'email non è stata scritta (è rimasto SCRIVI-QUI-LA-EMAIL), o ha spazi o
-- un a capo in mezzo, il file si ferma con un errore e non cambia nulla.
-- ════════════════════════════════════════════════════════════════════
do $$
declare
  v_scritta   text := 'SCRIVI-QUI-LA-EMAIL';   -- ▶▶▶ l'email dell'account, tra i due apici
  -- gli spazi e i segni invisibili che un copia e incolla può lasciare: spazi, tab, a capo, spazi «invisibili»,
  -- segni di direzione del testo, segni che uniscono o separano le lettere, trattino morbido
  c_spazi     constant text := '[:space:]\u00a0\u00ad\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2064\u2066-\u2069\u3000\ufeff';
  v_email     text;
  v_quanti    integer;
  v_account   uuid;
  v_tolte     integer;
  v_esito     text;
  v_dettaglio text;
begin
  -- Spazi, tab e a capo prima e dopo l'email non contano, e nemmeno le maiuscole
  v_email := lower(regexp_replace(v_scritta, '^[' || c_spazi || ']+|[' || c_spazi || ']+$', '', 'g'));

  -- Senza un'email vera (una @, niente spazi in mezzo) non si fa nulla
  if v_email !~ ('^[^@' || c_spazi || ']+@[^@' || c_spazi || ']+$') then
    raise exception 'Disattivazione NON eseguita: manca l''email dell''account, oppure contiene spazi o un a capo. Scrivila tra i due apici nella riga segnata con ▶▶▶ e premi di nuovo Run. Non è stato cambiato nulla.';
  end if;

  -- Se la sezione non è nel database, non c'è nulla da disattivare
  if to_regclass('public.coaching_access') is null then
    raise exception 'Disattivazione NON eseguita: la sezione non è nel database (il file 2 non è stato eseguito, o è stato eseguito il file 6). Non è stato cambiato nulla.';
  end if;

  select count(*) into v_quanti from auth.users u where lower(u.email) = v_email;

  if v_quanti = 0 then
    v_esito := 'nessun account con questa email';
    v_dettaglio := 'Non è stato cambiato nulla. Controlla l''email: deve essere quella usata per entrare in FitFlow.';
  elsif v_quanti > 1 then
    v_esito := 'non disattivata: più account con questa email';
    v_dettaglio := 'Non è stato cambiato nulla: questo caso va fatto controllare.';
  else
    select u.id into v_account from auth.users u where lower(u.email) = v_email;
    delete from public.coaching_access a where a.user_id = v_account;
    get diagnostics v_tolte = row_count;
    if v_tolte = 1 then
      v_esito := 'disattivata';
      v_dettaglio := 'La sezione non è più attiva per questo account. I dati restano: tornano visibili riattivandola con il file 4.';
    else
      v_esito := 'non era attiva';
      v_dettaglio := 'Non è stato cambiato nulla: la sezione non era attiva per questo account.';
    end if;
  end if;

  -- L'esito, per la riga di risultato qui sotto
  perform set_config('blocco3.esito', v_esito, false);
  perform set_config('blocco3.dettaglio', v_dettaglio, false);
end
$$;

-- Il risultato: una riga con l'esito
select current_setting('blocco3.esito', true) as esito,
       current_setting('blocco3.dettaglio', true) as dettaglio;
