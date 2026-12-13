// Funzione Netlify (runtime Node 22, vedi netlify.toml)
//
// Elimina DEFINITIVAMENTE l'account di chi chiama. Non si può annullare.
//
// Passaggi, in quest'ordine:
//   0. si guarda se il trainer ha usato la sezione «Alimentazione e allenamento»:
//      è una lettura, e viene PRIMA di tutto il resto, così se l'archivio non
//      risponde ci si ferma quando non è ancora stato tolto nulla
//   1. Google Calendar: revoca dell'accesso concesso a FitFlow (se collegato)
//   2. righe dell'utente nelle tabelle di USER_TABLES
//   3. sezione «Alimentazione e allenamento», se il trainer l'ha usata: prima le
//      foto dei check-in dei suoi clienti (file di Storage), poi le sue righe; la
//      cartella delle foto viene riletta un'altra volta alla fine, e solo dopo
//      spariscono le registrazioni dei consensi
//   4. utente di Supabase Auth (email, password, sessioni)
// L'utente di accesso viene tolto per ultimo: se un passaggio non riesce
// l'account esiste ancora e la stessa richiesta si può ripetere.
//
// Chi viene eliminato è SEMPRE l'utente del login verificato: dalla richiesta
// non si legge mai un id. L'email riscritta a mano serve solo da conferma.
const { json, getBearerToken, parseJsonBody } = require('./_lib/utils');
const { verifyUser, getGoogleConnection, isUserId, deleteUserRows, deleteAuthUser, serviceFetch, tableMissing } = require('./_lib/supabase');
const { decryptRefreshToken, revokeGoogleToken } = require('./_lib/google-calendar');
const { deleteTrainerPhotos } = require('./_lib/coaching-storage');

// Tabelle con una colonna user_id che contengono dati del trainer.
// Una tabella nuova con dati del trainer va aggiunta a questo elenco.
// Prima i dati dell'app (così i link del portale cliente smettono subito di
// funzionare e nessun cliente può più scrivere), poi i messaggi.
const USER_TABLES = ['google_calendar_connections', 'user_app_state', 'client_messages'];

// ── Sezione «Alimentazione e allenamento» ────────────────────────────
// Tabelle della sezione con una colonna user_id. Spariscono anche da sole con
// l'account (on delete cascade): qui si tolgono comunque, DOPO le foto. L'ordine
// conta: sono queste righe a dire che il trainer ha usato la sezione, quindi se lo
// svuotamento delle foto non riesce devono restare, così ripetendo la richiesta
// le foto vengono cercate di nuovo.
// Le registrazioni dei consensi dei clienti si tolgono per ultime, dopo aver
// riletto la cartella delle foto: una foto può esistere solo per un cliente che
// ha dato il consenso, quindi finché quella rilettura non è riuscita resta una
// riga che la fa ripetere al tentativo successivo.
const COACHING_TABLES = ['coaching_client_access', 'coaching_docs', 'coaching_access'];
const COACHING_CONSENT = 'coaching_client_consent';
const COACHING_USE = [
  ['coaching_docs', 'doc'], ['coaching_client_access', 'client_id'],
  [COACHING_CONSENT, 'client_id'], ['coaching_access', 'user_id']
];

// true = il trainer ha righe in almeno una tabella della sezione; false = non l'ha
// mai usata, oppure la sezione non è stata installata nell'archivio. Per chi non la
// usa l'eliminazione dell'account resta quella di sempre: non si tocca Storage.
// Una tabella che non esiste (sezione installata solo in parte) non ha righe, ma
// non dice nulla sulle altre: si guardano tutte. Una lettura non riuscita non
// vuol dire «non l'ha usata»: è un errore, e ferma tutto.
async function usesCoaching(userId) {
  for (const [table, column] of COACHING_USE) {
    const result = await serviceFetch(`/rest/v1/${table}?user_id=eq.${encodeURIComponent(userId)}&select=${column}&limit=1`);
    if (tableMissing(result)) continue;
    if (!result.ok || !Array.isArray(result.data)) {
      // Il dettaglio resta nei log del server
      console.error(`[delete-account] lettura di ${table} → ${result.status} ${String(result.text || '').slice(0, 300)}`);
      throw new Error('Errore database');
    }
    if (result.data.length) return true;
  }
  return false;
}

async function removeCoachingData(userId) {
  await deleteTrainerPhotos(userId);
  // una tabella che non esiste non ha righe da togliere
  for (const table of COACHING_TABLES) await deleteUserRows(table, userId, { missingOk: true });
  // Un cliente che stava caricando una foto proprio in quel momento può averla
  // consegnata dopo lo svuotamento: la cartella si rilegge un'ultima volta
  await deleteTrainerPhotos(userId);
  await deleteUserRows(COACHING_CONSENT, userId, { missingOk: true });
}

const normalizeEmail = value => String(value || '').trim().toLowerCase();

// true  = accesso revocato
// false = revoca non riuscita: l'eliminazione prosegue e l'app avvisa l'utente
// null  = Google non era collegato
async function revokeGoogleAccess(userId) {
  // Un errore del database qui ferma tutto: nulla è stato ancora eliminato
  const connection = await getGoogleConnection(userId);
  if (!connection?.refresh_token_enc) return null;
  try {
    const refreshToken = decryptRefreshToken(connection);
    if (!refreshToken) return false;
    await revokeGoogleToken(refreshToken);
    return true;
  } catch (error) {
    console.error('[delete-account] revoca Google non riuscita:', error.message);
    return false;
  }
}

exports.handler = async function handler(event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  let user;
  try {
    user = await verifyUser(getBearerToken(event));
  } catch (error) {
    return json(401, { error: 'Unauthorized' });
  }

  // Conferma: l'email riscritta a mano deve essere quella dell'account che ha fatto login
  const body = parseJsonBody(event);
  const typedEmail = body && typeof body === 'object' ? body.confirmEmail : '';
  const accountEmail = normalizeEmail(user?.email);
  if (!accountEmail || typeof typedEmail !== 'string' || normalizeEmail(typedEmail) !== accountEmail) {
    return json(400, { error: 'Conferma non valida' });
  }

  let step = 'controllo';
  try {
    if (!isUserId(user.id)) throw new Error('Id utente non valido');
    // Prima di togliere qualsiasi cosa: se questa lettura non riesce, nulla è stato toccato
    step = 'sezione';
    const coaching = await usesCoaching(user.id);
    step = 'google';
    const googleRevoked = await revokeGoogleAccess(user.id);
    for (const table of USER_TABLES) {
      step = table;
      await deleteUserRows(table, user.id);
    }
    // Dopo user_app_state: da quel momento i link dei clienti non valgono più e
    // nessuno può cominciare a caricare altre foto mentre la cartella viene svuotata
    if (coaching) {
      step = 'coaching';
      await removeCoachingData(user.id);
    }
    step = 'auth';
    await deleteAuthUser(user.id);
    return json(200, { ok: true, googleRevoked });
  } catch (error) {
    // Niente dati dell'utente nei log e niente dettagli nella risposta:
    // solo il passaggio in cui ci si è fermati
    console.error(`[delete-account] passaggio "${step}" non riuscito:`, error.message);
    return json(500, { error: 'Eliminazione account non completata' });
  }
};
