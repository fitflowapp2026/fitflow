// Sezione «Alimentazione e allenamento»: il trainer gestisce l'accesso dei suoi clienti
// (runtime Node 22, vedi netlify.toml).
//
//   POST { action, clientId }   con   Authorization: Bearer <login del trainer>
//     list   → access: per ogni cliente con un accesso, se deve ancora scegliere la
//              password, quando è stato creato, ultimo ingresso, se è bloccato, se è fermo
//              dopo 20 errori (stopped), quando scade la password temporanea (tempExpiresAt,
//              tempExpired: solo finché il cliente non ne ha scelta una propria)
//              consents: lo stato del consenso di OGNI cliente che ne ha dato uno, anche
//              di chi non ha (più) un accesso
//     create → crea l'accesso e restituisce la password temporanea (si vede solo qui).
//              Finché il trainer non ha scritto il proprio nome nelle Impostazioni la
//              risposta è 400 con need «coach-name»: il cliente lo legge nel testo sul
//              trattamento dei dati.
//     reset  → nuova password temporanea: la vecchia e tutti i dispositivi collegati
//              smettono di valere, il conto degli errori si azzera (anche un accesso fermo
//              riparte) e la nuova vale 7 giorni
//     revoke → toglie l'accesso (la registrazione del consenso del cliente resta)
//     forget → il trainer ha eliminato il cliente dalla sezione: è QUI che spariscono i
//              dati che quel cliente ha registrato. Si elimina SOLO se nel documento
//              «base» il cliente non è nell'elenco (order) ED è tra quelli che il trainer
//              ha eliminato e che restano da finire di eliminare (state.pendingForget, lo
//              scrive l'app del trainer quando elimina un cliente). Se quel documento manca
//              o non si legge la risposta è 500 e non si tocca nulla. Altrimenti, in
//              quest'ordine: accesso, foto dei check-in, scheda («client:ID») e diario
//              («log:ID»), e per ultimo la registrazione del consenso. Si può ripetere: se
//              un passaggio non riesce, la richiesta successiva riprende da dove serve.
//              Le risposte che NON sono «fatto»:
//                409 listed: true   → il cliente è nell'elenco: non va eliminato. Se ci è
//                    TORNATO mentre la richiesta era in corso, accesso e foto possono
//                    essere già stati tolti; scheda, diario e consenso sono rimasti.
//                409 pending: false → il cliente non è nell'elenco, ma nemmeno tra quelli
//                    da finire di eliminare: di solito l'eliminazione l'ha già finita
//                    un'altra scheda o un altro dispositivo. Non è stato toccato nulla e
//                    non c'è nulla da riprovare.
//                409 retry: true    → la scheda o il diario sono stati scritti mentre la
//                    richiesta era in corso: non sono stati eliminati. Si riprova.
//     delete_checkin → { clientId, checkinId } → elimina UN check-in registrato dal
//              cliente: prima i file delle sue foto, poi la riga nel diario.
//   Insieme a ogni accesso arriva lo stato del consenso del cliente al trattamento dei
//   dati (vedi _lib/coaching-consent.js): dato, non ancora dato, ritirato.
//
//   I dati registrati dai clienti (diario e foto) si eliminano SOLO da qui, con queste
//   due azioni esplicite del trainer: l'app del trainer nel browser non scrive mai i
//   documenti «log:ID» e non elimina mai foto per conto suo.
//
//   Copia dei dati del trainer (per «Scarica tutti i miei dati» di FitFlow):
//     export       → cosa c'è: nomi dei documenti, accessi dei clienti (senza impronte),
//                    elenco delle foto dei check-in
//     export_doc   → { doc } → un documento per intero
//     export_photo → { path } → una foto (percorso preso dall'elenco). 404 solo se la
//                    foto non esiste davvero; se Storage non risponde bene la risposta
//                    è 500 e la copia va ripetuta, non completata senza quella foto.
//   Valgono anche se la sezione è stata disattivata per l'account: i dati restano suoi
//   e deve poterne avere una copia.
//
// Chi chiama è SEMPRE l'utente del login verificato: dalla richiesta si legge solo
// l'id del cliente, e deve essere uno dei SUOI clienti. Password e codici di sessione
// non vengono mai restituiti né conservati in chiaro (vedi _lib/coaching-auth.js).
'use strict';

const { json, getBearerToken, parseJsonBody } = require('./_lib/utils');
const { verifyUser, isUserId, tableMissing } = require('./_lib/supabase');
const auth = require('./_lib/coaching-auth');
const consent = require('./_lib/coaching-consent');
const photos = require('./_lib/coaching-storage');

const EXPORT_ACTIONS = new Set(['export', 'export_doc', 'export_photo']);
const ACTIONS = new Set(['list', 'create', 'reset', 'revoke', 'forget', 'delete_checkin', ...EXPORT_ACTIONS]);
const RETRIES = 4;   // quante volte si riprova a riscrivere un diario che nel frattempo è cambiato

const logDoc = clientId => `log:${clientId}`;
const clientDoc = clientId => `client:${clientId}`;

/** il cliente deve esistere tra quelli del trainer in FitFlow */
async function isTrainerClient(userId, clientId) {
  // un id che non può essere il nome di una cartella («.», «..», con una barra) non è di nessun cliente
  if (!photos.validClientFolder(clientId)) return false;
  const state = await auth.rest(`user_app_state?user_id=eq.${auth.enc(userId)}&select=clients:app_data->clients`);
  if (!state.ok) throw new Error('Errore database');
  return auth.list(auth.list(state.data)[0]?.clients).some(c => auth.isObject(c) && c.id === clientId);
}

// ── Copia dei dati ────────────────────────────────────────────────────
// Tutto filtrato sull'utente del login: né l'elenco né le letture escono dai suoi dati.
async function exportData(userId, body) {
  const mine = `coaching_docs?user_id=eq.${auth.enc(userId)}`;

  if (body.action === 'export_doc') {
    if (typeof body.doc !== 'string' || !body.doc || body.doc.length > 200) return json(400, { error: 'Documento non valido' });
    const found = await auth.rest(`${mine}&doc=eq.${auth.enc(body.doc)}&select=doc,data,created_at,updated_at`);
    if (tableMissing(found)) return json(404, { error: 'Documento non trovato' });
    if (!found.ok) throw new Error('Errore database');
    const row = auth.list(found.data)[0];
    if (!row) return json(404, { error: 'Documento non trovato' });
    return json(200, { doc: row.doc, data: row.data, createdAt: row.created_at || '', updatedAt: row.updated_at || '' });
  }

  if (body.action === 'export_photo') {
    // null = la foto non esiste davvero; un guasto di Storage è un errore (risposta 500)
    const photo = await photos.readTrainerPhoto(userId, body.path);
    if (!photo) return json(404, { error: 'Foto non trovata' });
    return json(200, { type: photo.type, data: photo.bytes.toString('base64') });
  }

  const docs = await auth.restAll(`${mine}&select=doc&order=doc.asc`, 'doc');
  // tabelle assenti: la sezione non è stata installata, non c'è nulla da copiare
  if (tableMissing(docs)) return json(200, { used: false });
  if (!docs.ok) throw new Error('Errore database');
  const names = auth.list(docs.data).map(row => row.doc).filter(name => typeof name === 'string');
  // sezione installata solo in parte: una tabella che manca non ha righe da copiare
  const access = (await auth.listAccess(userId, { missingOk: true })).map(auth.publicAccess);
  const consents = (await consent.listConsent(userId, { missingOk: true })).map(consent.publicConsent);
  const files = await photos.listTrainerPhotos(userId);
  return json(200, {
    used: names.length > 0 || access.length > 0 || consents.length > 0 || files.length > 0,
    docs: names, access, consents, photos: files
  });
}

// ── Il trainer ha eliminato un cliente dalla sezione ──────────────────
// È qui che sparisce tutto quello che quel cliente ha registrato. Si parte SOLO da un segnale
// esplicito: nel documento «base» il cliente è tra quelli che il trainer ha eliminato e che
// restano da finire di eliminare (state.pendingForget), e non è nell'elenco della sezione
// (order). Non basta che il cliente «non ci sia»: da un'assenza non si deduce mai che
// qualcosa vada eliminato.
//   - nell'elenco                       → 409 listed: true, non si tocca nulla
//   - né nell'elenco né da eliminare    → 409 pending: false, non si tocca nulla (di solito
//     un'altra scheda o un altro dispositivo ha già finito, e l'app ha chiuso la richiesta)
//   - «base» mancante, illeggibile, o con un elenco che non è un elenco → 500, non si tocca
//     nulla: l'app chiede questa eliminazione partendo proprio da quel documento, quindi
//     senza non si può sapere che cosa andasse eliminato
// La registrazione del consenso va via per ultima: finché esiste anche un solo dato del
// cliente, resta la prova che aveva acconsentito.
//
// IL CLIENTE PUÒ TORNARE: il trainer lo imposta di nuovo (da un'altra scheda, o subito dopo
// averlo eliminato) e l'app scrive prima la sua scheda nuova, poi lo rimette nell'elenco.
// Un'eliminazione arrivata in quel momento non deve portarsi via quella scheda: l'elenco
// nominerebbe un cliente senza dati e l'archivio del trainer non si aprirebbe più. Per
// questo nessun documento si elimina «alla cieca»:
//   - la scheda si legge all'inizio, PRIMA dell'elenco: si può eliminare solo una versione
//     che c'era già quando l'elenco diceva «da eliminare»;
//   - l'elenco si rilegge subito prima di toccare i documenti, e se il cliente c'è di nuovo
//     ci si ferma lì (409 con listed: true);
//   - la scheda si toglie solo se è ancora quella letta all'inizio; se è comparsa o è
//     cambiata dopo, resta dov'è e ci si ferma (409: listed se l'elenco lo nomina di nuovo,
//     altrimenti retry). Se l'elenco lo nomina di nuovo proprio nell'istante in cui è stata
//     tolta, la scheda torna al suo posto identica;
//   - il diario si toglie solo se è ancora quello letto un attimo prima: se il cliente ha
//     fatto in tempo a scriverci, resta e ci si ferma (409 con retry: true).
// La richiesta si può ripetere: riparte da com'è l'archivio in quel momento.
//
// RESTA UN CASO che da qui non si può vedere: la scheda nuova scritta PRIMA che questa
// richiesta la legga, e l'elenco che la nomina salvato solo DOPO che la richiesta ha finito.
// Per questo l'app del trainer non deve impostare di nuovo un cliente finché è tra quelli da
// finire di eliminare.
const stillListed = () => json(409, { error: 'Il cliente è ancora nella sezione.', listed: true });
const tryLater = () => json(409, { error: 'Riprova tra un momento.', retry: true });
const notPending = () => json(409, { error: 'Questo cliente non risulta da eliminare.', pending: false });
const PUT_BACK_TRIES = 3;
// Le attese (in millesimi di secondo) prima del secondo e del terzo tentativo di rileggere
// l'elenco subito dopo aver tolto la scheda (vedi forgetClient)
const timing = { waits: [150, 400] };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Rimette al suo posto una scheda appena tolta: stessi dati e stessa versione (updated_at),
// così l'app del trainer, che conosceva quella versione, la ritrova com'era. Se nel frattempo
// l'app l'ha già scritta di nuovo (409: c'è già) resta la sua. Qualche tentativo se
// l'archivio non risponde bene, poi è un errore (e resta scritto nei log del server).
async function putBack(userId, doc, row) {
  let problem = null;
  for (let attempt = 0; attempt < PUT_BACK_TRIES; attempt++) {
    try {
      const restored = await auth.insertDoc(userId, doc, row.data, row.updated_at);
      if (restored.ok || restored.status === 409) return;
      problem = new Error('Errore database');
    } catch (error) {
      problem = error;
    }
  }
  console.error(`[coaching-access] ${doc} tolta e non rimessa al suo posto: ${problem?.message || problem}`);
  throw problem;
}

async function forgetClient(userId, clientId) {
  const sheetDoc = clientDoc(clientId);
  const diaryDoc = logDoc(clientId);
  // Il documento «base» com'è adesso: se il cliente è nell'elenco, e se è tra quelli da finire
  // di eliminare. Se manca o l'elenco non è scritto come ci si aspetta non si può sapere né
  // l'una né l'altra cosa, ed è un errore (risposta 500).
  const readBase = async () => {
    const base = await auth.readDoc(userId, 'base');
    if (!base) throw new Error('Elenco dei clienti della sezione mancante');
    const order = base.data?.order;
    if (!Array.isArray(order)) throw new Error('Elenco dei clienti della sezione non leggibile');
    const pending = base.data?.state?.pendingForget;
    return { listed: order.includes(clientId), pending: Array.isArray(pending) && pending.includes(clientId) };
  };
  const listed = async () => (await readBase()).listed;
  // Come listed(), ma se l'elenco non si riesce a leggere si riprova dopo un attimo, fino a tre
  // tentativi; solo dopo il terzo non riuscito la risposta è «non si sa» (null)
  const listedOrUnknown = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await listed();
      } catch (_) {
        if (attempt >= timing.waits.length) return null;
      }
      await sleep(timing.waits[attempt]);
    }
  };

  // la scheda com'è adesso, con la sua versione (di solito non c'è più: l'ha già tolta l'app)
  const sheet = await auth.readDoc(userId, sheetDoc);
  const start = await readBase();
  if (start.listed) return stillListed();
  if (!start.pending) return notPending();

  // prima l'accesso: da qui il cliente non entra più e non può caricare altro
  await auth.deleteAccess(userId, clientId);
  // poi le foto dei suoi check-in, comprese quelle rimaste senza check-in
  await photos.deleteClientPhotos(userId, clientId);

  // Svuotare la cartella delle foto può durare: prima dei documenti si riguarda l'elenco.
  // Se il cliente c'è di nuovo ci si ferma qui, e restano scheda, diario e consenso. A questo
  // punto l'accesso e le foto sono già stati tolti, e va bene così: quando sono stati tolti
  // il cliente non era nell'elenco, cioè il trainer lo aveva eliminato e quella era la sua
  // richiesta; l'accesso si ricrea con un tocco (una nuova password temporanea) e nulla del
  // lavoro del trainer va perso. Quello che conta è non andare oltre: i documenti di un
  // cliente che è di nuovo nella sezione non si toccano.
  if (await listed()) return stillListed();

  // La scheda: solo se c'era già all'inizio, e solo se è ancora quella letta allora.
  if (sheet && await auth.deleteDocIf(userId, sheetDoc, sheet.updated_at)) {
    // Tra la rilettura dell'elenco e questa eliminazione passa un istante: se proprio lì il
    // cliente è tornato nell'elenco (con la scheda letta all'inizio), la scheda torna al suo
    // posto identica a com'era, versione compresa: chi la conosceva la ritrova com'era. Lo
    // stesso se l'elenco non si riesce a rileggere nemmeno riprovando: nel dubbio si rimette, e
    // la richiesta si ripete. Prima di arrendersi si riprova perché un guasto di un momento non
    // deve bastare a rimettere la scheda: se intanto un'altra richiesta ha finito l'eliminazione
    // e l'app l'ha chiusa, nessuna richiesta successiva la toglierebbe più.
    const back = await listedOrUnknown();
    if (back !== false) {
      await putBack(userId, sheetDoc, sheet);
      if (back === null) throw new Error('Elenco dei clienti della sezione non leggibile');
      return stillListed();
    }
  } else if (await auth.readDoc(userId, sheetDoc)) {
    // C'è una scheda che all'inizio non c'era, oppure non è più quella letta: è stata scritta
    // mentre questa richiesta era in corso (il cliente può star tornando nella sezione). Resta
    // dov'è, e con lei diario e consenso: la richiesta si ripete.
    return (await listed()) ? stillListed() : tryLater();
  }

  // Il diario (quello che ha registrato il cliente): solo se è ancora quello letto adesso.
  // Tolto l'accesso non può cominciare nessun salvataggio nuovo, ma uno già partito può
  // arrivare proprio qui: in quel caso il diario resta, e alla richiesta successiva si
  // elimina quello aggiornato.
  const diary = await auth.readDoc(userId, diaryDoc);
  if (diary && !(await auth.deleteDocIf(userId, diaryDoc, diary.updated_at)) && await auth.readDoc(userId, diaryDoc)) {
    return tryLater();
  }

  await consent.deleteConsent(userId, clientId);
  return json(200, { ok: true });
}

// ── Il trainer elimina un check-in registrato dal cliente ─────────────
// Prima i file delle foto, poi la riga: se le foto non si riescono a togliere la riga
// resta, e la richiesta si può ripetere. Il diario si riscrive solo se è ancora quello
// letto (nel frattempo il cliente può aver registrato altro): se è cambiato si rilegge.
// Del documento si tocca soltanto quella riga.
async function deleteCheckin(userId, clientId, checkinId) {
  if (!photos.validClientFolder(clientId)) return json(400, { error: 'Cliente non valido' });
  if (typeof checkinId !== 'string' || !checkinId || checkinId.length > 200) return json(400, { error: 'Check-in non valido' });
  const doc = logDoc(clientId);
  const isIt = row => auth.isObject(row) && row.id === checkinId;
  const photoIds = row => (auth.isObject(row?.photos) ? Object.values(row.photos) : []).filter(id => typeof id === 'string' && photos.PHOTO_ID_RE.test(id));

  for (let attempt = 0; attempt < RETRIES; attempt++) {
    const row = await auth.readDoc(userId, doc);
    const data = auth.isObject(row?.data) ? row.data : null;
    const checkins = auth.list(data?.checkins);
    // diario o check-in già assenti: non c'è nulla da eliminare
    if (!checkins.some(isIt)) return json(200, { ok: true });

    // le foto di questo check-in, tranne quelle che un altro check-in nomina ancora
    const kept = new Set(checkins.filter(other => !isIt(other)).flatMap(photoIds));
    const gone = checkins.filter(isIt).flatMap(photoIds).filter(id => !kept.has(id));
    await photos.deleteCheckinPhotos(userId, clientId, gone);

    const result = await auth.patchDocIf(userId, doc, { ...data, checkins: checkins.filter(other => !isIt(other)) }, row.updated_at);
    if (!result.ok) throw new Error('Errore database');
    if (auth.list(result.data).length) return json(200, { ok: true });
    // elenco vuoto: il diario è cambiato tra la lettura e la scrittura, si riparte da quello nuovo
  }
  return json(409, { error: 'Riprova tra un momento.', retry: true });
}

exports.handler = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  let user;
  try {
    user = await verifyUser(getBearerToken(event));
  } catch (error) {
    return json(401, { error: 'Unauthorized' });
  }
  if (!isUserId(user?.id)) return json(401, { error: 'Unauthorized' });

  const body = parseJsonBody(event);
  if (typeof body.action !== 'string' || !ACTIONS.has(body.action)) return json(400, { error: 'Azione non riconosciuta' });

  try {
    if (EXPORT_ACTIONS.has(body.action)) return await exportData(user.id, body);

    if (!(await auth.hasSection(user.id))) return json(403, { error: 'Sezione non attiva' });

    if (body.action === 'list') {
      const [rows, consents] = await Promise.all([auth.listAccess(user.id), consent.listConsent(user.id)]);
      const shown = consents.map(consent.publicConsent);
      const agreed = new Map(shown.map(item => [item.clientId, item]));
      return json(200, {
        access: rows.map(row => ({ ...auth.publicAccess(row), consent: agreed.get(row.client_id) || null })),
        // anche di chi non ha (più) un accesso: un consenso ritirato deve restare visibile al trainer
        consents: shown
      });
    }

    const clientId = typeof body.clientId === 'string' ? body.clientId : '';
    if (!clientId || clientId.length > 120) return json(400, { error: 'Cliente non valido' });

    if (body.action === 'revoke') {
      await auth.deleteAccess(user.id, clientId);
      return json(200, { ok: true });
    }
    if (body.action === 'forget') return await forgetClient(user.id, clientId);
    if (body.action === 'delete_checkin') return await deleteCheckin(user.id, clientId, body.checkinId);

    if (!(await isTrainerClient(user.id, clientId))) return json(404, { error: 'Cliente non trovato' });
    const existing = await auth.readAccess(user.id, clientId);
    if (body.action === 'create' && existing) return json(409, { error: 'Questo cliente ha già un accesso.' });
    if (body.action === 'reset' && !existing) return json(404, { error: 'Questo cliente non ha un accesso.' });
    if (body.action === 'create') {
      // con l'accesso il cliente arriva al testo sul trattamento dei dati, che deve dire chi è il titolare
      const base = await auth.readDoc(user.id, 'base');
      if (!consent.controllerOf(base?.data?.state?.coach).name) {
        // il nome si legge dalle Impostazioni già salvate online: se il trainer l'ha appena
        // scritto può non essere ancora arrivato, e il testo vale in tutti e due i casi
        return json(400, {
          error: 'Il tuo nome non risulta ancora salvato nelle Impostazioni: scrivilo lì (se l’hai appena scritto, riprova tra qualche secondo). I clienti lo leggono nel testo sul trattamento dei dati.',
          need: 'coach-name'
        });
      }
    }

    const password = auth.generatePassword();
    const salt = auth.newSalt();
    // da adesso la password temporanea vale 7 giorni (il momento resta in usage.tempSetAt)
    const tempSetAt = new Date().toISOString();
    const fresh = {
      salt,
      hash: auth.hashPassword(password, salt),
      must_change: true,
      sessions: [],          // chi era collegato con la password di prima deve rientrare
      failed_count: 0,       // azzera anche il conto degli errori: un accesso fermo riparte da qui
      locked_until: null
    };
    let saved;
    if (existing) {
      // il rinnovo vale qualunque cosa ci sia sulla riga: se nel frattempo è cambiata (un
      // ingresso, una foto contata) si rilegge e si riscrive, così nessuna scrittura in
      // ritardo può rimettere al loro posto le sessioni appena tolte. Il conto delle foto
      // del giorno resta com'è.
      const renewed = await auth.updateAccess(user.id, clientId, existing, row => ({
        ...fresh,
        usage: { ...(auth.isObject(row.usage) ? row.usage : {}), tempSetAt }
      }));
      if (renewed.lost) return json(409, { error: 'Riprova tra un momento.', retry: true });
      // accesso tolto nel frattempo da un'altra scheda
      if (!renewed.written) return json(404, { error: 'Questo cliente non ha un accesso.' });
      saved = renewed.row;
    } else {
      saved = await auth.insertAccess({ user_id: user.id, client_id: clientId, ...fresh, usage: { tempSetAt } });
      // creato nello stesso istante da un'altra scheda
      if (!saved) return json(409, { error: 'Questo cliente ha già un accesso.' });
    }
    const agreed = await consent.readConsent(user.id, clientId);
    return json(200, { password, access: { ...auth.publicAccess(saved), consent: agreed ? consent.publicConsent(agreed) : null } });
  } catch (error) {
    console.error('[coaching-access]', error?.message || error);
    return json(500, { error: 'Errore del server' });
  }
};

// per le prove
exports._internal = { timing };
