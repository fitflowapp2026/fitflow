// Portale del cliente — sezione «Alimentazione e allenamento» (runtime Node 22, vedi netlify.toml)
//
// Il cliente entra con il suo link personale di FitFlow (lo stesso di client.html) PIÙ
// una password: il link dice chi è, la password dimostra che è lui. La password la crea
// il trainer (temporanea) e il cliente la cambia al primo ingresso.
//
//   POST { token, action, payload, session }
//     status       → c'è qualcosa da vedere? (serve a client.html per mostrare il riquadro;
//                    non richiede password e non restituisce nessun dato)
//     login        → payload { password } → codice di sessione
//     set_password → payload { password, current } → nuova password scelta dal cliente
//                    (una «current» sbagliata conta come un ingresso sbagliato: stesso blocco)
//     logout       → chiude la sessione di questo dispositivo
//     get          → piani pubblicati, regole del tracciamento, diario, allenamenti, check-in, risposte del coach
//     save         → quello che registra il cliente: pasti e peso del giorno, carichi, check-in.
//                    Un check-in mandato di nuovo (stesso identificativo) prende il posto di
//                    quello registrato, ma le foto già registrate che la copia nuova non
//                    nomina restano: da qui non si toglie mai una foto a un check-in
//     photo_put    → payload { id, size, data } → carica una foto del check-in (cartella del cliente).
//                    Una alla volta per cliente: se ne arriva un'altra mentre la prima è in
//                    viaggio la risposta è «riprova» (vedi sotto), e conta per il tetto del
//                    giorno solo la foto che l'archivio ha davvero accettato. Oltre il tetto
//                    totale della cartella del cliente la risposta è «pieno» (413 con full)
//     photo_get    → payload { id, size } → rilegge una sua foto. 404 con missing: true solo
//                    se la foto non esiste davvero; se l'archivio delle foto non risponde
//                    bene, 502 con retry: true
//     consent      → payload { version, accept: true } → il cliente dà il consenso al trattamento dei dati
//     withdraw     → il cliente ritira il consenso
//   get, save e le foto richiedono una sessione valida E il consenso alla versione attuale
//   del testo (vedi _lib/coaching-consent.js): senza, la risposta è 403 con auth «consent»
//   e il testo da far leggere. Finché il coach non ha scritto il proprio nome nelle
//   Impostazioni il testo non direbbe chi è il titolare: allora non si mostra e non si
//   raccoglie nessun consenso (403 con auth «consent» e pending «coach», senza testo).
//
// RISPOSTE CHE IL PORTALE DEVE SAPER LEGGERE
//   retry: true (stato 429, 409 o 502, a volte con retryAfter in secondi) → non è stato
//     fatto nulla: la stessa richiesta va rimandata più tardi, senza buttare via niente.
//     Succede per il tetto giornaliero di foto o di salvataggi, quando due richieste arrivate
//     insieme si sono pestate i piedi e quando una foto non si riesce a rileggere.
//   full: true (stato 413) → l'archivio del cliente è pieno: quello che voleva registrare
//     va tenuto sul telefono e il cliente va avvisato.
//   missing: true (stato 404, solo da photo_get) → quella foto non esiste. È l'unico 404
//     che NON vuol dire «link non valido»: il link vale, manca soltanto la foto.
//   expired: true (stato 401, da login e da set_password con la sessione aperta con la password temporanea) → la password temporanea è scaduta (vale 7
//     giorni): serve una nuova password temporanea del coach. Non conta come errore.
//   stopped: true (stato 423, da login e dal cambio password con quella attuale) → dopo 20
//     tentativi sbagliati di fila l'accesso è fermo, anche con la password giusta, finché il
//     coach non crea una nuova password temporanea.
//   weak: true (stato 400, da set_password) → la password scelta non va bene: meno di 10
//     caratteri, troppo comune, con il nome o il cognome, con sequenze o ripetizioni.
//   auth «none» (stato 403) → il cliente non ha un accesso: mai creato, oppure tolto dal
//     trainer. Può arrivare anche in risposta a un salvataggio o a una foto partiti un attimo
//     prima che l'accesso venisse tolto: in quel caso non è stato registrato nulla.
//   Un caricamento (photo_put) che non riesce per un guasto dell'archivio delle foto risponde
//   sempre 500: i rifiuti 400 e 413 riguardano solo il file mandato (non è un'immagine, pesa
//   troppo) e ripeterli non serve; il 413 con full: true è la cartella del cliente piena.
//
// LE FOTO stanno in un archivio a parte (Supabase Storage, cartella privata «coaching-photos»),
// in una sottocartella per trainer e per cliente: da qui un cliente arriva solo alla propria.
//
// COSA PUÒ FARE CHI HA IL LINK
//   - leggere: i piani che il coach ha PUBBLICATO per quel cliente (mai le bozze, mai gli
//     altri clienti, mai la libreria del coach) e ciò che il cliente stesso ha registrato
//   - scrivere: soltanto nel documento «log:ID» di quel cliente (coaching_docs). I piani e la
//     scheda stanno in un altro documento, che da qui non viene mai modificato.
// Ogni dato in arrivo viene ripulito campo per campo: tipi, lunghezze e quantità hanno un tetto.
//
// Usa la chiave di servizio (SUPABASE_SERVICE_ROLE_KEY), che non arriva mai al browser.
'use strict';

const { json, getEnv, parseJsonBody } = require('./_lib/utils');
const auth = require('./_lib/coaching-auth');
const consent = require('./_lib/coaching-consent');
const { PHOTO_ID_RE, validClientFolder, readPhoto, deleteClientPhotoFile, clientPhotoUsage } = require('./_lib/coaching-storage');

const getServiceKey = () => getEnv('SUPABASE_SERVICE_ROLE_KEY');
const getStorageUrl = () => `${getEnv('SUPABASE_URL').replace(/\/$/, '')}/storage/v1`;

const TOKEN_RE = /^[A-Za-z0-9_-]{12,64}$/;
const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_:-]{6,80}$/;
const ACTIONS = new Set(['status', 'login', 'set_password', 'logout', 'get', 'save', 'photo_put', 'photo_get', 'consent', 'withdraw']);
const PHOTO_SLOTS = ['fronte', 'lato', 'retro'];
const PHOTO_BUCKET = 'coaching-photos';
// l'app riduce le foto prima di mandarle (lato lungo 1280 px): questi tetti stanno larghi
const PHOTO_MAX = { full: 1.5 * 1024 * 1024, thumb: 200 * 1024 };
const MAX_PHOTO_BODY = 2.2 * 1024 * 1024;   // una foto in base64 pesa un terzo in più
const MAX_PHOTOS_PER_DAY = 48;              // un check-in ne carica 6 (3 foto, ognuna con la miniatura)
// Tetto TOTALE della cartella di un cliente: 1500 file (750 foto con la miniatura, circa
// 5 anni di check-in settimanali con 3 foto) oppure 800 MB. La cartella delle foto è una
// sola per tutti i trainer: nessun cliente deve poterla riempire per gli altri.
const PHOTO_ARCHIVE_MAX = { files: 1500, bytes: 800 * 1024 * 1024 };
const PHOTO_TURN_MS = 30 * 1000;            // quanto può durare al massimo il turno di un caricamento
const SCORE_KEYS = ['energia', 'fame', 'sonno', 'stress', 'digestione'];
const MEASURES = ['waist', 'hips', 'chest', 'thigh', 'arm'];

const MAX_BODY = 300 * 1024;          // una richiesta
// Tutto il diario di un cliente, in byte. L'archivio rifiuta un documento oltre i 3 milioni
// di byte, ma lo misura nella SUA scrittura, più larga di questa (uno spazio dopo ogni «:»
// e ogni «,»: circa un sesto in più): il tetto qui sta più basso, così «archivio pieno»
// lo dice la funzione con un messaggio chiaro prima che lo dica l'archivio con un errore.
const MAX_DOC_BYTES = 2_300_000;
const MAX_WRITES_PER_DAY = 1500;      // salvataggi al giorno per link
const MAX_ROWS = { dailyLogs: 1500, workoutLogs: 1500, checkins: 300 };
const MAX_BATCH = 40;                 // righe per tipo in una richiesta
const RETRIES = 4;

const NOT_FOUND = 'Link non valido o scaduto';

const { rest, enc, list, isObject, hasSection, readDoc } = auth;
const logDoc = clientId => `log:${clientId}`;
const clientDoc = clientId => `client:${clientId}`;

// ── A chi appartiene il link ──────────────────────────────────────────
// Come la funzione client-portal: la tabella dei link dice DOVE guardare, poi si
// controlla che nei dati di quel trainer ci sia davvero un cliente con questo codice
// (un link rigenerato o un cliente eliminato non devono più aprire nulla).
async function findClient(token) {
  const links = await rest(`client_portal_links?token=eq.${enc(token)}&select=user_id`);
  if (!links.ok) throw new Error('Errore database');
  const userId = list(links.data)[0]?.user_id;
  if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) return null;

  const state = await rest(`user_app_state?user_id=eq.${enc(userId)}&select=clients:app_data->clients`);
  if (!state.ok) throw new Error('Errore database');
  const client = list(list(state.data)[0]?.clients).find(c => isObject(c) && c.shareToken === token);
  // l'id del cliente finisce nel percorso delle sue foto: uno che non può essere il nome di
  // una cartella («.», «..», con una barra dentro) non apre nulla
  if (!client || !validClientFolder(client.id)) return null;
  // nome e cognome servono solo a rifiutare una password che li contiene (auth.passwordProblem)
  const names = [client.firstName, client.lastName, client.name].filter(name => typeof name === 'string');
  return { userId, clientId: client.id, names };
}

// ── Cosa vede il cliente ──────────────────────────────────────────────
function pick(source, keys) {
  const out = {};
  for (const key of keys) out[key] = typeof source?.[key] === 'string' ? source[key] : '';
  return out;
}

// Un check-in inserito dal coach arriva al portale solo con quello che il portale usa
// (giorno e peso, per la storia e il grafico): le note del coach, l'aderenza e le misure
// restano al coach. Non arrivano al telefono del cliente, nemmeno nascoste.
const coachCheckin = row => ({
  id: row.id,
  clientId: row.clientId,
  date: row.date,
  weight: typeof row.weight === 'number' ? row.weight : null
});

// «mostra kcal e macro al cliente» spento: il piano alimentare arriva al portale senza
// kcal e grammi di carboidrati, proteine e grassi (della settimana e di ogni pasto). Il
// piano salvato non cambia (al coach servono quei numeri), cambia solo la risposta al
// portale, quindi vale anche per i piani già pubblicati. Gli alimenti con i loro grammi
// restano: sono il piano.
const NO_MACROS = { kcal: 0, c: 0, p: 0, f: 0 };
function withoutHiddenMacros(doc) {
  if (!isObject(doc) || doc.kind !== 'nutrition' || doc.showMacros !== false) return doc;
  return {
    ...doc,
    menus: list(doc.menus).map(week => (isObject(week)
      ? { ...week, ...NO_MACROS, meals: list(week.meals).map(meal => (isObject(meal) ? { ...meal, ...NO_MACROS } : meal)) }
      : week))
  };
}

function buildView(found, base, mine, log) {
  const sheet = mine?.data;
  if (!isObject(base?.data) || !isObject(sheet) || !isObject(sheet.client)) return null;
  const common = isObject(base.data.state) ? base.data.state : {};
  const own = isObject(log?.data) ? log.data : {};
  const ofClient = row => isObject(row) && row.clientId === found.clientId;
  return {
    client: {
      id: found.clientId,
      ...pick(sheet.client, ['firstName', 'lastName', 'startDate'])
    },
    coach: pick(common.coach, ['name', 'brand', 'email', 'phone']),
    tracking: isObject(common.tracking) ? common.tracking : {},
    published: list(sheet.published).filter(ofClient).map(withoutHiddenMacros),
    reviews: list(sheet.reviews).filter(ofClient),
    // i check-in inseriti dal coach fanno parte della storia del cliente (solo giorno e peso);
    // i suoi stanno nel suo documento e arrivano come li ha scritti lui
    checkins: [
      ...list(sheet.checkins).filter(row => ofClient(row) && row.byClient !== true).map(coachCheckin),
      ...list(own.checkins).filter(ofClient)
    ],
    dailyLogs: list(own.dailyLogs).filter(ofClient),
    workoutLogs: list(own.workoutLogs).filter(ofClient)
  };
}

// ── Pulizia di quello che arriva dal cliente ──────────────────────────
const number = (value, min, max) => (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null);
const integer = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);
// L'archivio rifiuta un testo con dentro «mezza lettera» (un'emoji tagliata a metà) o il
// carattere zero, e con lui tutto il salvataggio: qui si tolgono.
function text(value, max) {
  if (typeof value !== 'string') return '';
  let cut = value.slice(0, max);
  // il taglio è caduto in mezzo a un'emoji: la metà rimasta si toglie
  if (cut.length < value.length && /[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.toWellFormed().replace(/\u0000/g, '');
}
const stamp = value => (
  typeof value === 'string' && value.length <= 40 && value.isWellFormed() && !value.includes('\u0000') && !Number.isNaN(Date.parse(value))
    ? value
    : new Date().toISOString()
);

function cleanDaily(raw, clientId) {
  if (!isObject(raw) || !DATE_RE.test(raw.date)) return null;
  return {
    id: `${clientId}:${raw.date}`,
    clientId,
    date: raw.date,
    weight: number(raw.weight, 20, 400),
    meals: list(raw.meals).slice(0, 12).map(done => done === true),
    updatedAt: stamp(raw.updatedAt)
  };
}

function cleanWorkout(raw, clientId) {
  if (!isObject(raw) || !DATE_RE.test(raw.date)) return null;
  const dayIndex = integer(raw.dayIndex, 0, 13);
  if (dayIndex === null) return null;
  return {
    id: `${clientId}:${raw.date}:${dayIndex}`,
    clientId,
    date: raw.date,
    planId: text(raw.planId, 80),
    week: integer(raw.week, 1, 104) ?? 1,
    dayIndex,
    dayName: text(raw.dayName, 80),
    exercises: list(raw.exercises).slice(0, 40).filter(isObject).map(exercise => ({
      name: text(exercise.name, 120),
      sets: list(exercise.sets).slice(0, 20).filter(isObject).map(set => ({
        kg: number(set.kg, 0, 1000),
        reps: number(set.reps, 0, 1000)
      })),
      note: text(exercise.note, 500)
    })),
    completed: raw.completed === true,
    updatedAt: stamp(raw.updatedAt)
  };
}

function cleanCheckin(raw, clientId) {
  if (!isObject(raw) || !DATE_RE.test(raw.date) || typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const scores = {};
  if (isObject(raw.scores)) {
    for (const key of SCORE_KEYS) {
      const value = integer(raw.scores[key], 1, 5);
      if (value !== null) scores[key] = value;
    }
  }
  const out = {
    id: raw.id,
    clientId,
    date: raw.date,
    weight: number(raw.weight, 20, 400),
    adherence: number(raw.adherence, 0, 100),
    notes: text(raw.notes, 2000),
    byClient: true,
    scores
  };
  for (const key of MEASURES) out[key] = number(raw[key], 10, 300);
  // delle foto qui arriva solo il nome: i file passano da photo_put e stanno nella cartella del cliente
  const photos = photoSlots(raw.photos);
  if (Object.keys(photos).length) out.photos = photos;
  return out;
}

/** le foto di un check-in: solo le tre posizioni previste, ognuna con un nome di foto valido */
function photoSlots(value) {
  const photos = {};
  if (isObject(value)) {
    for (const slot of PHOTO_SLOTS) {
      if (typeof value[slot] === 'string' && PHOTO_ID_RE.test(value[slot])) photos[slot] = value[slot];
    }
  }
  return photos;
}

// Un check-in che arriva con un identificativo già presente nel diario è lo stesso check-in
// mandato di nuovo (il portale ne dà uno nuovo a ogni check-in). Vale la copia nuova, tranne
// che per le foto: quelle già registrate che la copia nuova non nomina RESTANO, e una
// posizione cambia solo se la copia nuova ne indica un'altra. Così una copia rimandata da
// una pagina che non ha più le foto sul telefono non le toglie a un check-in già
// consegnato: una foto registrata non sparisce mai perché «manca» in quello che arriva.
function keepStoredPhotos(stored, incoming) {
  const before = photoSlots(stored?.photos);
  const now = photoSlots(incoming.photos);
  const photos = {};
  for (const slot of PHOTO_SLOTS) {
    const id = now[slot] || before[slot];
    if (id) photos[slot] = id;
  }
  return Object.keys(photos).length ? { ...incoming, photos } : incoming;
}

const CLEANERS = { dailyLogs: cleanDaily, workoutLogs: cleanWorkout, checkins: cleanCheckin };

function cleanPayload(payload, clientId) {
  const changes = {};
  let total = 0;
  for (const [key, clean] of Object.entries(CLEANERS)) {
    const rows = list(payload?.[key]);
    if (rows.length > MAX_BATCH) return null;
    changes[key] = rows.map(row => clean(row, clientId)).filter(Boolean);
    // una riga scartata dalla pulizia è una richiesta sbagliata, non una riga da ignorare in silenzio
    if (changes[key].length !== rows.length) return null;
    total += changes[key].length;
  }
  return total ? changes : null;
}

// ── Risposte «riprova» e «pieno» ──────────────────────────────────────
// retry = non è stato fatto nulla, la stessa richiesta va rimandata più tardi;
// full  = l'archivio del cliente è pieno (vedi in cima al file).
const dayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
/** secondi che mancano alla mezzanotte (ora di Greenwich), quando i tetti giornalieri ripartono */
const secondsToMidnight = (now = Date.now()) => 86400 - Math.floor((now % 86400000) / 1000);
const again = (extra = {}) => json(409, { error: 'Riprova tra un momento.', retry: true, ...extra });
const FULL = { error: 'Archivio del cliente pieno.', status: 413, full: true };
// L'accesso del cliente non c'è: mai creato, oppure tolto dal trainer (anche mentre una
// richiesta del cliente era già in viaggio). Il testo vale in tutti e due i casi.
const NO_ACCESS = { error: 'Non hai un accesso attivo: chiedi al tuo coach una password.', auth: 'none' };
const noAccess = () => json(403, { ...NO_ACCESS });

// ── Scrittura nel diario del cliente ──────────────────────────────────
function applyChanges(current, changes, clientId) {
  const now = Date.now();
  const today = dayOf(now);
  const meta = isObject(current.meta) && current.meta.day === today ? current.meta : { day: today, count: 0 };
  if (meta.count >= MAX_WRITES_PER_DAY) {
    return { error: 'Troppi salvataggi oggi. Riprova domani.', status: 429, retry: true, retryAfter: secondsToMidnight(now) };
  }
  const next = { meta: { day: today, count: meta.count + 1 } };
  for (const key of Object.keys(CLEANERS)) {
    const rows = list(current[key]).filter(row => isObject(row) && row.clientId === clientId);
    for (const row of changes[key]) {
      const at = rows.findIndex(existing => existing.id === row.id);
      if (at < 0) rows.push(row);
      // la riga nuova prende il posto di quella di prima; di un check-in restano le foto già registrate
      else rows[at] = key === 'checkins' ? keepStoredPhotos(rows[at], row) : row;
    }
    if (rows.length > MAX_ROWS[key]) return { ...FULL };
    next[key] = rows;
  }
  // in byte, come lo misura l'archivio: una lettera accentata o un'emoji pesano più di un carattere
  if (Buffer.byteLength(JSON.stringify(next)) > MAX_DOC_BYTES) return { ...FULL };
  return { next };
}

// Legge, modifica e riscrive il documento solo se nel frattempo non è cambiato;
// se è cambiato (il coach o un altro dispositivo del cliente) rilegge e riprova.
//
// Se il diario NON C'È va creato, e prima si riguarda l'accesso. Quando il trainer elimina
// un cliente toglie per primo il suo accesso e solo dopo il diario: una richiesta del
// cliente partita un attimo prima non deve ricreare il diario appena eliminato. Quindi
// senza accesso non si crea nulla (risposta 403 con auth «none»). L'accesso si riguarda
// anche subito DOPO la creazione: se è stato tolto proprio in quell'istante, il diario
// appena creato si toglie (solo quello: è ancora alla versione appena scritta). Lo stesso se
// in quell'istante l'accesso non si riesce a rileggere: allora la risposta è un errore.
async function saveChanges(found, changes) {
  const doc = logDoc(found.clientId);
  const hasAccess = async () => Boolean(await auth.readAccess(found.userId, found.clientId));
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    const row = await readDoc(found.userId, doc);
    const applied = applyChanges(isObject(row?.data) ? row.data : {}, changes, found.clientId);
    if (applied.error) return applied;
    let result;
    if (row) {
      result = await auth.patchDocIf(found.userId, doc, applied.next, row.updated_at);
    } else {
      if (!(await hasAccess())) return { ...NO_ACCESS, status: 403 };
      result = await auth.insertDoc(found.userId, doc, applied.next);
    }
    const written = result.ok ? list(result.data)[0] : null;
    if (written) {
      if (!row) {
        let still;
        try {
          still = await hasAccess();
        } catch (error) {
          // Non si sa se l'accesso c'è ancora: il diario appena creato si toglie lo stesso (solo
          // quello, alla versione appena scritta) e la risposta è un errore, così il portale
          // rimanda le stesse righe. Se nemmeno questo si riesce a togliere, resta l'errore di prima
          // (e il fatto resta scritto nei log del server).
          await auth.deleteDocIf(found.userId, doc, written.updated_at)
            .catch(problem => console.error(`[coaching-portal] diario appena creato non tolto: ${problem?.message || problem}`));
          throw error;
        }
        if (!still) {
          await auth.deleteDocIf(found.userId, doc, written.updated_at);
          return { ...NO_ACCESS, status: 403 };
        }
      }
      return { ok: true };
    }
    // l'archivio ha rifiutato il documento perché supera il suo limite di peso (23514 è il
    // codice di quel controllo): per il cliente è «archivio pieno», non un errore del server
    if (!result.ok && String(result.data?.code || '') === '23514') return { ...FULL };
    // 409 = creato nel frattempo da un'altra richiesta; elenco vuoto = versione cambiata: si riprova
    if (!result.ok && result.status !== 409) throw new Error('Errore database');
  }
  // il diario continuava a cambiare: non è stato scritto nulla, il portale rimanda le stesse righe
  return { error: 'Salvataggio non riuscito, riprova.', status: 409, retry: true };
}

// ── Foto dei check-in ─────────────────────────────────────────────────
const photoPath = (found, id, size) => `${found.userId}/${encodeURIComponent(found.clientId)}/${id}-${size}`;

/** si accettano solo immagini vere (WebP o JPEG), riconosciute dai primi byte e non dal nome */
function imageType(bytes) {
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return '';
}

/** carica un file nella cartella delle foto (se c'è già un file con quel nome lo sostituisce) */
async function upload(path, bytes, type) {
  const key = getServiceKey();
  return fetch(`${getStorageUrl()}/object/${PHOTO_BUCKET}/${path}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': type, 'x-upsert': 'true' },
    body: bytes
  });
}

/** solo le due misure previste: «full» e «thumb» (non i nomi che ogni oggetto ha già di suo, come «toString») */
const isPhotoSize = size => typeof size === 'string' && Object.hasOwn(PHOTO_MAX, size);

/** le foto già contate oggi per questo cliente (colonna «usage» della riga d'accesso) */
const photosToday = (row, day) => (
  isObject(row?.usage) && row.usage.day === day && Number.isInteger(row.usage.photos) && row.usage.photos > 0 ? row.usage.photos : 0
);

// Chiude il turno di un caricamento (vedi putPhoto) e aggiunge `add` foto al conto di oggi:
// 1 se Storage ha accettato la foto, 0 se il caricamento non è riuscito. Si riparte sempre
// dalla riga com'è adesso; il turno preso nel frattempo da un'altra richiesta non si tocca.
function endTurn(found, turn, mine, add) {
  return auth.updateAccess(found.userId, found.clientId, turn, row => {
    const now = Date.now();
    const day = dayOf(now);
    const busy = Number(row.usage?.busy);
    // il resto di «usage» (quando è stata creata la password temporanea) resta com'è
    return { usage: { ...auth.usageKept(row), day, photos: photosToday(row, day) + add, ...(busy > now && busy !== mine ? { busy } : {}) } };
  });
}

async function putPhoto(found, access, payload) {
  const size = payload?.size;
  if (!isObject(payload) || typeof payload.id !== 'string' || !PHOTO_ID_RE.test(payload.id) || !isPhotoSize(size)) {
    return json(400, { error: 'Foto non valida' });
  }
  if (typeof payload.data !== 'string' || !payload.data) return json(400, { error: 'Foto non valida' });
  if (payload.data.length > MAX_PHOTO_BODY) return json(413, { error: 'Foto troppo grande' });
  const bytes = Buffer.from(payload.data, 'base64');
  if (!bytes.length) return json(400, { error: 'Foto non valida' });
  if (bytes.length > PHOTO_MAX[size]) return json(413, { error: 'Foto troppo grande' });
  const type = imageType(bytes);
  if (!type) return json(400, { error: 'Foto non valida' });

  // Tetto giornaliero: limita quanto si può caricare in un giorno (il tetto TOTALE della
  // cartella del cliente si controlla più sotto, PHOTO_ARCHIVE_MAX). Raggiunto il tetto
  // del giorno non si è fatto nulla: il portale tiene la foto e la rimanda da domani.
  const now = Date.now();
  const day = dayOf(now);
  const used = photosToday(access, day);
  if (used >= MAX_PHOTOS_PER_DAY) {
    return json(429, { error: 'Troppe foto caricate oggi. Riprova domani.', retry: true, retryAfter: secondsToMidnight(now) });
  }

  // Una foto alla volta per cliente. Prima di caricare, la richiesta prende il «turno»
  // sulla riga dell'accesso, e ci riesce una sola richiesta per volta: senza, tante
  // richieste partite insieme passerebbero tutte il controllo qui sopra prima che una
  // sola venga contata. Il turno NON conta la foto e scade da solo, se qualcosa va storto.
  if (Number(access.usage?.busy) > now) return again({ retryAfter: 2 });
  const mine = now + PHOTO_TURN_MS;
  const turn = await auth.patchAccessIf(found.userId, found.clientId, { usage: { ...auth.usageKept(access), day, photos: used, busy: mine } }, access.updated_at);
  if (!turn) return again();

  let saved = null;
  try {
    // Tetto totale della cartella del cliente, misurato su Storage. Rimandare un file che
    // c'è già (stesso nome) non aggiunge nulla e passa sempre. Oltre il tetto non si carica
    // nulla: «archivio pieno» (413 con full), il portale tiene il check-in sul telefono.
    // Non si toglie mai nessuna foto per fare spazio.
    const usage = await clientPhotoUsage(found.userId, found.clientId);
    const fresh = usage && !usage.names.has(`${payload.id}-${size}`);
    if (fresh && (usage.files + 1 > PHOTO_ARCHIVE_MAX.files || usage.bytes + bytes.length > PHOTO_ARCHIVE_MAX.bytes)) {
      // il turno si libera qui sotto (finally): nessuna foto caricata, nessuna contata
      return json(413, { error: FULL.error, full: true });
    }
    saved = await upload(photoPath(found, payload.id, size), bytes, type);
  } finally {
    // Caricamento non riuscito: la foto NON si conta e il turno si libera subito (se non
    // ci si riesce, scade da solo)
    if (!saved?.ok) await endTurn(found, turn, mine, 0).catch(() => {});
  }
  if (!saved.ok) {
    console.error(`[coaching-portal] foto non salvata → ${saved.status}`);
    throw new Error('Errore archivio foto');
  }
  // La foto si conta solo adesso che Storage l'ha accettata
  let counted;
  try {
    counted = await endTurn(found, turn, mine, 1);
  } catch (error) {
    // La risposta è un errore, così il portale rimanda la foto. Il file appena caricato si toglie
    // SOLO se l'archivio dice che l'accesso non c'è più (tolto dal trainer, o cliente eliminato,
    // mentre la foto era in viaggio). Se l'accesso c'è, o non si riesce a rileggere, il file
    // resta: ha lo stesso nome di ogni copia della stessa foto, e può essere quella che un'altra
    // richiesta (anche da un'altra pagina del portale) ha già consegnato. Se il file non si
    // riesce a togliere resta l'errore di prima (e il fatto resta scritto nei log del server).
    const gone = await auth.readAccess(found.userId, found.clientId).then(row => !row, () => false);
    if (gone) {
      await deleteClientPhotoFile(found.userId, found.clientId, payload.id, size)
        .catch(problem => console.error(`[coaching-portal] foto appena caricata non tolta: ${problem?.message || problem}`));
    }
    throw error;
  }
  if (counted.lost) {
    console.error('[coaching-portal] foto salvata ma non contata: la riga continuava a cambiare');
  } else if (!counted.row) {
    // La riga dell'accesso non c'è più: il trainer ha tolto l'accesso (o eliminato il
    // cliente, svuotando la sua cartella) mentre la foto era in viaggio. Il file appena
    // caricato non deve restare: si toglie, e al cliente si dice che non ha più un accesso.
    // (Non è una corsa persa: lì la riga c'è ancora, e la foto resta.)
    try {
      await deleteClientPhotoFile(found.userId, found.clientId, payload.id, size);
    } catch (error) {
      console.error(`[coaching-portal] accesso tolto durante il caricamento e foto non eliminata: ${error?.message || error}`);
    }
    return noAccess();
  }
  return json(200, { ok: true });
}

// Rilegge una foto del cliente. Stessa regola della copia dei dati del trainer: «non c'è»
// (404 con missing: true) si risponde SOLO quando lo dice Storage. Per ogni altro esito
// (Storage che non risponde bene, rete caduta, un contenuto che non è una foto) si riprova
// due volte e poi si chiede di riprovare più tardi (502 con retry: true). Al portale serve
// per non scambiare un guasto di un momento per una foto che non esiste, e una foto che non
// esiste per un link che non vale più.
async function getPhoto(found, payload) {
  const size = payload?.size;
  if (!isObject(payload) || typeof payload.id !== 'string' || !PHOTO_ID_RE.test(payload.id) || !isPhotoSize(size)) {
    return json(400, { error: 'Foto non valida' });
  }
  const read = await readPhoto(
    found.userId,
    `${found.clientId}/${payload.id}-${size}`,
    bytes => (imageType(bytes) && bytes.length <= PHOTO_MAX.full ? '' : 'il contenuto non è una foto')
  );
  if (read.photo) return json(200, { type: imageType(read.photo.bytes), data: read.photo.bytes.toString('base64') });
  if (read.missing) return json(404, { error: 'Foto non trovata', missing: true });
  // Il dettaglio resta nei log del server
  console.error(`[coaching-portal] lettura foto → ${read.failed}`);
  return json(502, { error: 'Foto non disponibile in questo momento. Riprova tra poco.', retry: true });
}

// ── Password e sessioni ───────────────────────────────────────────────
// Una prova con la password: quella dell'ingresso, o la «password attuale» di chi vuole
// cambiarla. Stesso conto degli errori e stesso blocco per tutte e due.
//
// Il tentativo si PRENOTA prima di guardare la password: sulla riga si scrive subito un
// errore in più (e il blocco, se è il quinto), come se fosse sbagliata. La scrittura vale
// solo se la riga è ancora quella letta, quindi tra tante richieste arrivate insieme ne
// passa una: le altre non hanno scritto nulla e la loro password non viene nemmeno
// guardata («riprova», senza dire «bloccato»: possono essere due dispositivi dello stesso
// cliente). Così non si possono provare più password di quante il blocco ne concede.
//   { answer }      → la richiesta finisce qui con questa risposta
//   { row, before } → password giusta: la riga com'è dopo la prenotazione, e quanti errori
//                     erano contati prima
//
// UNA PASSWORD GIUSTA NON LASCIA MAI UN ERRORE CONTATO. Chi riceve { row } deve far seguire
// la scrittura che azzera il conto (aprire la sessione, cambiare la password); se quella
// scrittura non riesce, la prenotazione si disfa con releaseAttempt.
//
// Dopo 20 errori di fila l'accesso è FERMO (423 con stopped: true): la password non si guarda
// nemmeno, giusta o sbagliata, e non si conta altro. Lo sblocca solo una nuova password
// temporanea creata dal trainer, che azzera il conto.
const STOPPED = "L'accesso è fermo dopo troppi tentativi sbagliati: chiedi al tuo coach una nuova password temporanea.";
async function tryPassword(found, access, password, wrong, now = Date.now()) {
  if (auth.isStopped(access)) return { answer: json(423, { error: STOPPED, stopped: true }) };
  const lockedUntil = access.locked_until ? Date.parse(access.locked_until) : 0;
  if (lockedUntil > now) {
    return { answer: json(429, { error: 'Troppi tentativi sbagliati. Riprova più tardi.', auth: 'locked', retryAfter: Math.ceil((lockedUntil - now) / 1000) }) };
  }
  const before = Number(access.failed_count) || 0;
  const failed = before + 1;
  const minutes = auth.lockMinutes(failed);
  const reserved = await auth.patchAccessIf(found.userId, found.clientId, {
    failed_count: failed,
    locked_until: minutes ? new Date(now + minutes * 60000).toISOString() : null
  }, access.updated_at);
  if (!reserved) return { answer: again() };
  if (!auth.samePassword(password, reserved)) {
    return { answer: json(401, { error: wrong, auth: 'wrong', left: Math.max(0, auth.MAX_FAILS - failed) }) };
  }
  return { row: reserved, before };
}

/** la password è ancora quella verificata su `proven`? (un rinnovo o un cambio la sostituiscono) */
const samePasswordRow = (row, proven) => row.salt === proven.salt && row.hash === proven.hash;

// La password era giusta, ma la scrittura che doveva seguirla non è andata a buon fine: il
// tentativo prenotato si toglie dal conto, e con lui il blocco che può aver fatto scattare.
// Si parte dalla riga com'è adesso e si toglie SOLO quel tentativo:
//   - se la password non è più quella verificata non si tocca nulla (chi l'ha cambiata ha
//     già azzerato il conto);
//   - se il conto è già tornato a com'era, o più giù (un ingresso riuscito nel frattempo),
//     non si tocca nulla: non lo si fa mai risalire;
//   - gli errori contati da altre richieste restano: se ne toglie uno, il proprio.
// Con un blocco scattato per questo tentativo nessun altro ha potuto provare, quindi il
// conto torna quello di prima e il blocco si toglie. Si riprova qualche volta, non all'infinito.
function releaseAttempt(found, proven, before) {
  return auth.updateAccess(found.userId, found.clientId, undefined, row => {
    if (!samePasswordRow(row, proven)) return null;
    const failed = Number(row.failed_count) || 0;
    return failed > before ? { failed_count: failed - 1, locked_until: null } : null;
  });
}

// Fa seguire a una password giusta la sua scrittura (`write` risponde come updateAccess).
// Se la scrittura non c'è stata, per qualunque motivo, il tentativo prenotato non resta
// contato; un errore dell'archivio si segnala comunque, dopo aver provato a disfarlo.
async function afterRightPassword(found, proven, before, write) {
  let done;
  try {
    done = await write();
  } catch (error) {
    await releaseAttempt(found, proven, before).catch(() => {});
    throw error;
  }
  if (!done.written) await releaseAttempt(found, proven, before);
  return done;
}

// La password temporanea vale 7 giorni (vedi auth.tempExpired): dopo, l'ingresso con lei si
// rifiuta (401 con expired: true) prima di guardarla, e non conta come tentativo sbagliato.
const EXPIRED = 'La password temporanea è scaduta: chiedi al tuo coach di crearne una nuova.';

async function login(found, access, password) {
  const now = Date.now();
  if (auth.tempExpired(access, now)) return json(401, { error: EXPIRED, expired: true });
  const tried = await tryPassword(found, access, password, 'Password non corretta.', now);
  if (tried.answer) return tried.answer;
  // Password giusta: si azzera il conto e si apre la sessione. Se nel frattempo la riga è
  // cambiata si riparte da com'è adesso, ma SOLO finché la password è ancora quella appena
  // verificata: dopo un rinnovo del trainer o un cambio di password non si aggiunge nessuna
  // sessione (e quelle tolte non tornano).
  const proven = tried.row;
  const limited = proven.must_change === true;
  const fresh = auth.newSession(limited, now);
  const opened = await afterRightPassword(found, proven, tried.before, () => auth.updateAccess(found.userId, found.clientId, proven, row => (
    samePasswordRow(row, proven)
      ? {
          failed_count: 0,
          locked_until: null,
          last_login_at: new Date(now).toISOString(),
          sessions: [...auth.liveSessions(row, now), fresh.record].slice(-auth.MAX_SESSIONS)
        }
      : null
  )));
  // la sessione non è stata aperta (la riga continuava a cambiare, o la password non è più
  // quella): si riprova, e l'errore prenotato non è rimasto contato
  if (!opened.written) return again();
  return json(200, { session: fresh.value, mustChange: limited });
}

// Il cliente sceglie la sua password: obbligatorio al primo ingresso (con la password
// temporanea), facoltativo dopo (e allora serve anche quella attuale).
async function setPassword(found, access, session, payload) {
  const password = payload?.password;
  // la sessione aperta con la password temporanea non sceglie più nulla quando quella password
  // è scaduta: stessa risposta dell'ingresso, nulla scritto e nessun errore contato
  if (session.limited && auth.tempExpired(access)) return json(401, { error: EXPIRED, expired: true });
  // almeno 10 caratteri, non tra le più comuni, senza nome o cognome, senza sequenze (auth.passwordProblem)
  const problem = auth.passwordProblem(password, found.names);
  if (problem) return json(400, { error: problem, auth: 'weak', weak: true });
  let proven = access;   // la riga su cui si è controllata la sessione (e la password attuale)
  let before = null;     // gli errori contati prima della prova; null = nessun tentativo prenotato
  let same;
  if (session.limited) {
    same = auth.samePassword(password, access);
  } else {
    // la password attuale si prova come all'ingresso: un errore conta, e dopo troppi ci si blocca
    const tried = await tryPassword(found, access, payload?.current, 'La password attuale non è corretta.');
    if (tried.answer) return tried.answer;
    proven = tried.row;
    before = tried.before;
    same = password === payload.current;
  }
  // con un tentativo prenotato la password attuale era giusta: la scrittura che segue deve
  // togliere quell'errore dal conto, e se non riesce lo si toglie comunque (afterRightPassword)
  const settle = write => (before === null ? write() : afterRightPassword(found, proven, before, write));
  if (same) {
    // Non si cambia nulla, ma quella attuale era giusta: il conto si azzera, come dopo un
    // ingresso riuscito. Se nemmeno questo si riesce a scrivere si chiede di riprovare.
    if (before !== null) {
      const cleared = await settle(() => auth.updateAccess(found.userId, found.clientId, proven, row => (
        samePasswordRow(row, proven) ? { failed_count: 0, locked_until: null } : null
      )));
      if (cleared.lost) return again();
    }
    return json(400, { error: 'Scegli una password diversa da quella che stai usando.', auth: 'weak' });
  }
  const salt = auth.newSalt();
  const hash = auth.hashPassword(password, salt);   // una volta sola: è lenta apposta
  const fresh = auth.newSession(false);
  // Se nel frattempo la riga è cambiata per altro (una foto contata, un altro dispositivo
  // entrato) si riparte da com'è adesso, ma SOLO finché la password è ancora quella verificata
  // e la sessione di chi chiede è ancora aperta: un cambio arrivato dopo un rinnovo del
  // trainer, un altro cambio di password o un'uscita non deve rimettere in piedi nulla.
  const saved = await settle(() => auth.updateAccess(found.userId, found.clientId, proven, row => (
    samePasswordRow(row, proven) && auth.liveSessions(row).some(open => open.h === session.h)
      ? {
          salt,
          hash,
          must_change: false,
          failed_count: 0,
          locked_until: null,
          // cambiata la password, gli altri dispositivi devono rientrare
          sessions: [fresh.record]
        }
      : null
  )));
  if (!saved.written) return again();
  return json(200, { session: fresh.value });
}

// ── Consenso ──────────────────────────────────────────────────────────
/** i dati del coach scritti nelle Impostazioni del trainer (documento «base») */
const coachOf = base => pick(isObject(base?.data?.state) ? base.data.state.coach : null, ['name', 'brand', 'email', 'phone']);

// Il coach non ha ancora scritto il proprio nome: il testo non direbbe chi è il titolare
// del trattamento, quindi non si mostra e non si raccoglie nessun consenso.
const coachPending = () => json(403, { error: 'Il tuo coach deve ancora completare i suoi dati. Riprova più tardi.', auth: 'consent', pending: 'coach' });

// La risposta a chi non ha (ancora) dato il consenso alla versione attuale del testo:
// nessun dato, solo il testo da leggere, firmato con il nome del coach.
async function consentNeeded(found, base, status = 403, error = 'Serve il tuo consenso') {
  const coach = coachOf(base === undefined ? await readDoc(found.userId, 'base') : base);
  if (!consent.controllerOf(coach).name) return coachPending();
  return json(status, { error, auth: 'consent', consent: consent.consentTerms(coach) });
}

// ── Ingresso ──────────────────────────────────────────────────────────
exports.handler = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (typeof event.body === 'string' && event.body.length > MAX_PHOTO_BODY + 4096) return json(413, { error: 'Richiesta troppo grande' });

  const body = parseJsonBody(event);
  // solo il caricamento di una foto può superare il tetto normale
  if (body.action !== 'photo_put' && typeof event.body === 'string' && event.body.length > MAX_BODY) {
    return json(413, { error: 'Richiesta troppo grande' });
  }
  const token = typeof body.token === 'string' ? body.token : '';
  // I codici validi sono stringhe alfanumeriche lunghe: tutto il resto si scarta subito
  if (!TOKEN_RE.test(token)) return json(404, { error: NOT_FOUND });
  if (typeof body.action !== 'string' || !ACTIONS.has(body.action)) return json(400, { error: 'Azione non riconosciuta' });

  try {
    const found = await findClient(token);
    if (!found) return json(404, { error: NOT_FOUND });

    // Le due letture partono insieme (una attesa in meno a ogni richiesta del portale).
    // L'accesso letto vale solo se la sezione è attiva: altrimenti si ignora, insieme a un
    // eventuale errore di quella lettura.
    const [active, accessRead] = await Promise.all([
      hasSection(found.userId),
      auth.readAccess(found.userId, found.clientId).then(row => ({ row }), error => ({ error }))
    ]);
    if (active && accessRead.error) throw accessRead.error;
    const access = active ? accessRead.row : null;
    if (body.action === 'status') {
      if (!active || !access) return json(200, { active: false });
      const sheet = await readDoc(found.userId, clientDoc(found.clientId));
      const published = list(sheet?.data?.published).filter(row => isObject(row) && row.clientId === found.clientId);
      // il riquadro compare solo quando c'è davvero qualcosa da vedere e il cliente può entrare
      return json(200, { active: isObject(sheet?.data?.client) && published.length > 0 });
    }
    if (!active) return json(403, { error: 'Sezione non attiva', inactive: true });

    // ── Accesso: il link da solo non basta ──
    if (!access) return noAccess();
    if (body.action === 'login') return await login(found, access, body.payload?.password);
    const session = auth.findSession(access, body.session);
    if (!session) return json(401, { error: 'Accesso richiesto', auth: 'login' });
    if (body.action === 'logout') {
      const closed = await auth.updateAccess(found.userId, found.clientId, access, row => {
        const open = auth.liveSessions(row);
        // già chiusa nel frattempo (da un rinnovo o da un cambio di password): nulla da scrivere
        return open.some(s => s.h === session.h) ? { sessions: open.filter(s => s.h !== session.h) } : null;
      });
      if (closed.lost) return again();
      return json(200, { ok: true });
    }
    if (body.action === 'set_password') return await setPassword(found, access, session, body.payload);
    // con la password temporanea si può solo scegliere la propria
    if (session.limited) return json(401, { error: 'Scegli la tua password', auth: 'change' });

    // ── Consenso: darlo o ritirarlo ──
    if (body.action === 'consent') {
      if (!isObject(body.payload) || body.payload.accept !== true) return json(400, { error: 'Consenso non valido' });
      const base = await readDoc(found.userId, 'base');
      const coach = coachOf(base);
      if (!consent.controllerOf(coach).name) return coachPending();
      // ha letto una versione che nel frattempo è cambiata: deve rileggere quella nuova
      if (body.payload.version !== consent.CONSENT_VERSION) {
        return await consentNeeded(found, base, 409, 'Il testo è stato aggiornato: rileggilo e conferma di nuovo.');
      }
      // insieme al sì resta scritto chi era indicato come titolare nel testo appena letto
      const row = await consent.giveConsent(found.userId, found.clientId, coach);
      return json(200, { ok: true, consent: { version: row?.version || consent.CONSENT_VERSION, givenAt: row?.given_at || '' } });
    }
    if (body.action === 'withdraw') {
      await consent.withdrawConsent(found.userId, found.clientId);
      return json(200, { ok: true });
    }

    if (body.action === 'photo_put' || body.action === 'photo_get') {
      // le foto esistono solo per chi ha una scheda impostata dal coach
      const [sheet, agreed] = await Promise.all([
        readDoc(found.userId, clientDoc(found.clientId)),
        consent.readConsent(found.userId, found.clientId)
      ]);
      if (!isObject(sheet?.data?.client)) return json(403, { error: 'Sezione non attiva', inactive: true });
      if (!consent.isCurrent(agreed)) return await consentNeeded(found);
      return body.action === 'photo_put' ? await putPhoto(found, access, body.payload) : await getPhoto(found, body.payload);
    }

    if (body.action === 'get') {
      const [base, mine, log, agreed] = await Promise.all([
        readDoc(found.userId, 'base'),
        readDoc(found.userId, clientDoc(found.clientId)),
        readDoc(found.userId, logDoc(found.clientId)),
        consent.readConsent(found.userId, found.clientId)
      ]);
      const view = buildView(found, base, mine, log);
      if (!view) return json(403, { error: 'Sezione non attiva', inactive: true });
      if (!consent.isCurrent(agreed)) return await consentNeeded(found, base);
      // insieme ai dati: quando ha dato il consenso e il testo, per rileggerlo dal Profilo
      return json(200, { ...view, consent: { version: agreed.version, givenAt: agreed.given_at, terms: consent.consentTerms(view.coach) } });
    }

    // save: il cliente deve avere una scheda impostata dal coach, altrimenti non c'è nulla su cui registrare
    const [sheet, agreed] = await Promise.all([
      readDoc(found.userId, clientDoc(found.clientId)),
      consent.readConsent(found.userId, found.clientId)
    ]);
    if (!isObject(sheet?.data?.client)) return json(403, { error: 'Sezione non attiva', inactive: true });
    if (!consent.isCurrent(agreed)) return await consentNeeded(found);
    const changes = cleanPayload(body.payload, found.clientId);
    if (!changes) return json(400, { error: 'Dati non validi' });
    // un check-in del cliente non può prendere l'identificativo di uno inserito dal coach:
    // nell'app del coach diventerebbero la stessa riga (stessa risposta, stessa eliminazione)
    const byCoach = new Set(list(sheet.data.checkins).filter(row => isObject(row) && row.byClient !== true).map(row => row.id));
    if (changes.checkins.some(row => byCoach.has(row.id))) return json(400, { error: 'Dati non validi' });
    const saved = await saveChanges(found, changes);
    if (saved.error) {
      const { status, ...answer } = saved;
      return json(status, answer);
    }
    return json(200, { ok: true });
  } catch (error) {
    console.error('[coaching-portal]', error?.message || error);
    return json(500, { error: 'Errore del server' });
  }
};

// per le prove
exports._internal = { cleanDaily, cleanWorkout, cleanCheckin, cleanPayload, applyChanges, buildView, imageType, photoPath, MAX_DOC_BYTES };
