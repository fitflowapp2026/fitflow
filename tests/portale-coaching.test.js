// Prova le funzioni Netlify della sezione alimentazione e allenamento con un archivio
// finto (nessuna chiamata reale):
//   coaching-portal  → portale del cliente (link + password)
//   coaching-access  → il trainer crea, rinnova e toglie l'accesso dei clienti
// uso: node tests/portale-coaching.test.js
'use strict';
const path = require('path');
const assert = require('assert');
const root = process.argv[2] || path.join(__dirname, '..');

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';

const { handler, _internal } = require(path.join(root, 'netlify/functions/coaching-portal.js'));
const accessModule = require(path.join(root, 'netlify/functions/coaching-access.js'));
const accessHandler = accessModule.handler;
const auth = require(path.join(root, 'netlify/functions/_lib/coaching-auth.js'));
const consentLib = require(path.join(root, 'netlify/functions/_lib/coaching-consent.js'));
const storageLib = require(path.join(root, 'netlify/functions/_lib/coaching-storage.js'));
// Quando Storage non risponde bene le funzioni riprovano dopo una breve attesa: nelle prove dura un attimo
if (storageLib._internal) storageLib._internal.timing.waits = [1, 1];
// Lo stesso per l'elenco della sezione riletto durante un'eliminazione (le attese vere si controllano in una prova)
const FORGET_WAITS = accessModule._internal?.timing ? [...accessModule._internal.timing.waits] : null;
if (accessModule._internal?.timing) accessModule._internal.timing.waits = [1, 1];

// Password dei clienti di prova: l'impronta si calcola una volta sola (è lenta apposta)
const PASSWORD = 'la-password-di-prova';
const SALT = auth.newSalt();
const HASH = auth.hashPassword(PASSWORD, SALT);

// ── Archivio finto ───────────────────────────────────────────────────
const TRAINER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TOKEN_ANNA = 'tokenanna0000000001';
const TOKEN_BRUNO = 'tokenbruno000000002';
const TOKEN_CARLA = 'tokencarla000000003';   // cliente di un trainer senza la sezione
const TOKEN_DARIO = 'tokendario000000004';   // cliente senza scheda impostata
const TOKEN_OLD = 'tokenvecchio0000005';     // link rigenerato: nella tabella c'è ancora, nei dati no

let db;
let tick = 0;
let calls = [];
let sessions = {};        // codice del link → sessione già aperta in questa prova
let beforeWrite = null;   // per simulare una modifica arrivata tra la lettura e la scrittura
let maxRows = 1000;       // quante righe restituisce l'archivio finto per richiesta
// Per simulare guasti e richieste che si accavallano: riceve ogni richiesta ({ url, parsed, method, opts })
// prima dell'archivio finto. Se restituisce una risposta vale quella; se non restituisce nulla
// risponde l'archivio finto (dopo, quindi può anche solo far aspettare la richiesta).
let intercept = null;
let blindWrites = [];     // modifiche partite senza dire quale versione della riga era stata letta (non devono esistercene)
let blindDeletes = [];    // documenti eliminati senza dire quale versione era stata letta (non devono esistercene)
let selfStamping = true;  // l'archivio cambia da sé updated_at a ogni modifica, come fa quello vero (false: per provare senza)
let storageDelay = false; // true = l'archivio delle foto risponde dopo un attimo, così le richieste insieme si vedono
let flying = 0;           // richieste all'archivio delle foto in corso in questo momento…
let flyingMax = 0;        // …e il massimo raggiunto
const stampNow = () => `2026-11-30T10:00:00.${String(++tick).padStart(6, '0')}+00:00`;

// created_at è «adesso»: una password temporanea senza usage.tempSetAt vale 7 giorni da lì,
// e le prove che rendono temporanea la password di prova devono passare in qualunque giorno
const accessRow = (userId, clientId, extra = {}) => ({
  user_id: userId, client_id: clientId, salt: SALT, hash: HASH, must_change: false, sessions: [],
  failed_count: 0, locked_until: null, last_login_at: null, created_at: new Date().toISOString(), updated_at: stampNow(), ...extra
});

// consenso al trattamento dei dati già dato (alla versione attuale del testo)
const consentRow = (userId, clientId, extra = {}) => ({
  user_id: userId, client_id: clientId, version: consentLib.CONSENT_VERSION, given_at: '2026-11-20T09:00:00+00:00', withdrawn_at: null,
  history: [{ event: 'dato', version: consentLib.CONSENT_VERSION, at: '2026-11-20T09:00:00+00:00' }], created_at: stampNow(), updated_at: stampNow(), ...extra
});

// immagini finte ma riconoscibili dai primi byte, come quelle vere
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([40, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(40, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 9)]);
const b64 = bytes => bytes.toString('base64');
let files;                // archivio foto finto: percorso → { type, bytes }

function reset() {
  tick = 0;
  calls = [];
  sessions = {};
  files = {};
  beforeWrite = null;
  maxRows = 1000;
  intercept = null;
  blindWrites = [];
  blindDeletes = [];
  selfStamping = true;
  storageDelay = false;
  flying = 0;
  flyingMax = 0;
  db = {
    client_portal_links: [
      { token: TOKEN_ANNA, user_id: TRAINER }, { token: TOKEN_BRUNO, user_id: TRAINER },
      { token: TOKEN_DARIO, user_id: TRAINER }, { token: TOKEN_OLD, user_id: TRAINER },
      { token: TOKEN_CARLA, user_id: OTHER }
    ],
    user_app_state: [
      { user_id: TRAINER, app_data: { clients: [
        { id: 'anna', shareToken: TOKEN_ANNA, firstName: 'Anna' },
        { id: 'bruno', shareToken: TOKEN_BRUNO, firstName: 'Bruno' },
        { id: 'dario', shareToken: TOKEN_DARIO, firstName: 'Dario' },
        { id: 'vecchio', shareToken: 'un-codice-nuovo-000' }
      ], lessons: [{ id: 'l1', clientId: 'anna' }] } },
      { user_id: OTHER, app_data: { clients: [{ id: 'carla', shareToken: TOKEN_CARLA }] } }
    ],
    coaching_access: [{ user_id: TRAINER }],
    // accesso con password già scelta per i clienti di prova (Dario ha l'accesso ma non la scheda)
    coaching_client_access: [accessRow(TRAINER, 'anna'), accessRow(TRAINER, 'bruno'), accessRow(TRAINER, 'dario')],
    // …e che hanno già dato il consenso: le prove del consenso lo tolgono o lo cambiano
    coaching_client_consent: [consentRow(TRAINER, 'anna'), consentRow(TRAINER, 'bruno'), consentRow(TRAINER, 'dario')],
    coaching_docs: [
      { user_id: TRAINER, doc: 'base', updated_at: stampNow(), data: {
        version: 6, order: ['anna', 'bruno'], orphans: {},
        state: {
          coach: { name: 'Coach Prova', brand: 'FitFlow', email: 'coach@esempio.test', phone: '' },
          tracking: { checkinEveryDays: 14, photos: 'obbligatorie', scores: ['energia'], swaps: 'gruppo' },
          foods: [{ id: 'riso', name: 'Riso SEGRETO-LIBRERIA' }], recipes: [], exercises: []
        }
      } },
      { user_id: TRAINER, doc: 'client:anna', updated_at: stampNow(), data: {
        client: { id: 'anna', firstName: 'Anna', lastName: 'Rossi', startDate: '2026-11-01', notes: 'NOTA PRIVATA DEL COACH', email: 'anna@esempio.test' },
        nutritionPlans: [{ id: 'bozza', clientId: 'anna', name: 'BOZZA NON PUBBLICATA' }],
        trainingPlans: [],
        published: [{ id: 'nutrition:anna', clientId: 'anna', kind: 'nutrition', planName: 'Piano di Anna' }],
        reviews: [{ id: 'c-coach', clientId: 'anna', feedback: 'Bene così' }],
        checkins: [
          { id: 'c-coach', clientId: 'anna', date: '2026-11-10', weight: 61 },
          { id: 'c-doppio', clientId: 'anna', date: '2026-11-12', weight: 60, byClient: true }
        ],
        dailyLogs: [], workoutLogs: []
      } },
      { user_id: TRAINER, doc: 'client:bruno', updated_at: stampNow(), data: {
        client: { id: 'bruno', firstName: 'Bruno', lastName: 'Verdi', startDate: '2026-10-01' },
        published: [{ id: 'training:bruno', clientId: 'bruno', kind: 'training', planName: 'SCHEDA DI BRUNO' }],
        reviews: [], checkins: []
      } },
      { user_id: TRAINER, doc: 'log:bruno', updated_at: stampNow(), data: {
        dailyLogs: [{ id: 'bruno:2026-11-29', clientId: 'bruno', date: '2026-11-29', weight: 80, meals: [true] }],
        workoutLogs: [], checkins: []
      } }
    ]
  };
}

const res = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  text: async () => (body === null || body === undefined ? '' : JSON.stringify(body)),
  json: async () => body
});

function pickColumns(row, select) {
  if (!select || select === '*') return row;
  const out = {};
  for (const col of select.split(',')) {
    const colon = col.indexOf(':');
    const alias = colon > 0 ? col.slice(0, colon) : '';
    const [name, ...keys] = (colon > 0 ? col.slice(colon + 1) : col).split('->');
    let value = row[name];
    for (const key of keys) value = value == null ? null : value[key];
    out[alias || (keys.length ? keys[keys.length - 1] : name)] = value === undefined ? null : value;
  }
  return out;
}

// login dei trainer: codice → utente
const TRAINERS = { 'login-trainer': { id: TRAINER, email: 'trainer@esempio.test' }, 'login-altro': { id: OTHER, email: 'altro@esempio.test' } };
const WRITABLE = ['coaching_docs', 'coaching_client_access', 'coaching_client_consent'];
const samePk = (table, a, b) => (table === 'coaching_docs' ? a.user_id === b.user_id && a.doc === b.doc : a.user_id === b.user_id && a.client_id === b.client_id);

global.fetch = async (url, opts = {}) => {
  const parsed = new URL(String(url));
  const method = opts.method || 'GET';
  assert.strictEqual(parsed.origin, 'https://db.test', 'le richieste vanno solo all\'archivio');
  if (intercept) {
    const forced = await intercept({ url: String(url), parsed, method, opts });
    if (forced) return forced;
  }
  if (!parsed.pathname.startsWith('/storage/')) return fakeArchive(parsed, method, opts);
  flyingMax = Math.max(flyingMax, ++flying);
  try {
    if (storageDelay) await new Promise(resolve => setImmediate(resolve));
    return fakeArchive(parsed, method, opts);
  } finally {
    flying--;
  }
};

function fakeArchive(parsed, method, opts) {
  if (parsed.pathname === '/auth/v1/user') {
    const who = TRAINERS[String(opts.headers.Authorization).replace('Bearer ', '')];
    return who ? res(200, who) : res(401, { msg: 'invalid JWT' });
  }
  assert.strictEqual(opts.headers.Authorization, 'Bearer service-key');
  // elenco di una cartella delle foto: i file hanno un id, le sottocartelle no
  if (parsed.pathname === '/storage/v1/object/list/coaching-photos' && method === 'POST') {
    const { prefix, limit, offset } = JSON.parse(opts.body);
    calls.push(`elenco foto ${prefix}`);
    const dir = `${prefix}/`;
    const names = new Map();
    for (const file of Object.keys(files)) {
      if (!file.startsWith(dir)) continue;
      const rest = file.slice(dir.length);
      const cut = rest.indexOf('/');
      if (cut < 0) names.set(rest, files[file]);
      else if (!names.has(rest.slice(0, cut))) names.set(rest.slice(0, cut), null);
    }
    return res(200, [...names].sort(([a], [b]) => (a < b ? -1 : 1)).slice(offset || 0, (offset || 0) + limit)
      .map(([name, file]) => (file ? { name, id: `id-${name}`, metadata: { size: file.bytes.length, mimetype: file.type } } : { name, id: null, metadata: null })));
  }
  // eliminazione di più file in una richiesta: risponde con quelli tolti davvero
  if (parsed.pathname === '/storage/v1/object/coaching-photos' && method === 'DELETE') {
    const { prefixes } = JSON.parse(opts.body);
    calls.push(`elimina foto ${prefixes.length}`);
    const removed = [];
    for (const name of prefixes) if (files[name]) { delete files[name]; removed.push({ name }); }
    return res(200, removed);
  }
  if (parsed.pathname.startsWith('/storage/v1/object/')) {
    const [bucket, ...rest] = parsed.pathname.replace('/storage/v1/object/', '').split('/');
    assert.strictEqual(bucket, 'coaching-photos', 'le foto vanno solo nella cartella della sezione');
    const file = rest.join('/');
    calls.push(`${method} foto ${file}`);
    if (method === 'POST') {
      files[file] = { type: opts.headers['Content-Type'], bytes: Buffer.from(opts.body) };
      return res(200, { Key: file });
    }
    const found = files[file];
    // come Storage: per un file che non c'è la risposta è 400 con un corpo che lo dice
    return found
      ? { ok: true, status: 200, headers: { get: () => found.type }, arrayBuffer: async () => found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.length) }
      : res(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
  }
  const table = parsed.pathname.replace('/rest/v1/', '');
  calls.push(`${method} ${table}`);
  const rows = db[table];
  if (!rows) return res(404, { code: 'PGRST205', message: 'tabella inesistente' });
  const select = parsed.searchParams.get('select');
  const PAGING = ['select', 'order', 'limit', 'offset'];
  const match = row => [...parsed.searchParams].every(([key, raw]) => {
    if (PAGING.includes(key)) return true;
    assert.ok(raw.startsWith('eq.'), 'filtro non previsto: ' + raw);
    return String(row[key]) === raw.slice(3);
  });
  if (method === 'GET') {
    let found = rows.filter(match);
    const order = parsed.searchParams.get('order');
    if (order) {
      const [column, direction] = order.split('.');
      assert.strictEqual(direction, 'asc', 'ordinamento non previsto: ' + order);
      found = [...found].sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : 1));
    }
    const offset = Number(parsed.searchParams.get('offset') || 0);
    // come l'archivio vero: mai più di 1000 righe (qui meno, per provare le pagine) per richiesta
    const limit = Math.min(Number(parsed.searchParams.get('limit') || maxRows), maxRows);
    return res(200, found.slice(offset, offset + limit).map(row => pickColumns(row, select)));
  }
  assert.ok(WRITABLE.includes(table), 'si scrive solo nelle tabelle della sezione, non in ' + table);
  if (method === 'DELETE') {
    if (table === 'coaching_docs' && !parsed.searchParams.get('updated_at')) blindDeletes.push(parsed.searchParams.get('doc'));
    const gone = rows.filter(match);
    db[table] = rows.filter(row => !match(row));
    // come l'archivio vero: le righe tolte tornano indietro solo a chi le chiede
    return String(opts.headers.Prefer || '').includes('return=representation') ? res(200, gone.map(row => pickColumns(row, select))) : res(204, null);
  }
  const body = JSON.parse(opts.body);
  if (table === 'coaching_docs' && beforeWrite) { const hook = beforeWrite; beforeWrite = null; hook(); }
  if (method === 'POST') {
    if (rows.some(row => samePk(table, row, body))) return res(409, { code: '23505' });
    // come nell'archivio vero: alla creazione updated_at è «adesso», a meno che la richiesta ne indichi una
    // (l'archivio la riscrive da sé solo a ogni modifica)
    const row = { ...(table === 'coaching_client_access' ? accessRow(body.user_id, body.client_id) : {}), ...body, updated_at: body.updated_at || stampNow() };
    rows.push(row);
    return res(201, [pickColumns(row, select)]);
  }
  if (method === 'PATCH') {
    if (table !== 'coaching_client_consent' && !parsed.searchParams.get('updated_at')) blindWrites.push(`${table}: ${Object.keys(body).join(', ')}`);
    const hit = rows.filter(match);
    // come nell'archivio vero: updated_at lo imposta l'archivio a ogni modifica, qualunque cosa dica la richiesta
    hit.forEach(row => { Object.assign(row, body); if (selfStamping) row.updated_at = stampNow(); });
    return res(200, hit.map(row => pickColumns(row, select)));
  }
  throw new Error('metodo non previsto: ' + method);
}

const raw = async (token, action, payload, session, method = 'POST') => {
  const r = await handler({ httpMethod: method, headers: {}, body: JSON.stringify({ token, action, payload, session }) });
  return { status: r.statusCode, body: JSON.parse(r.body), raw: r.body };
};
/** entra con la password di prova e restituisce la sessione (senza lasciare traccia nel conto delle chiamate) */
const enter = async (token, password = PASSWORD) => {
  const mark = calls.length;
  const r = await raw(token, 'login', { password });
  calls.length = mark;
  return r.body.session;
};
/** come farebbe il portale: per leggere e registrare usa la sessione, aprendola se serve */
const call = async (token, action, payload, method = 'POST') => {
  let session;
  if (['get', 'save', 'photo_put', 'photo_get'].includes(action) && typeof token === 'string' && /^token/.test(token) && token !== TOKEN_OLD && token !== TOKEN_CARLA) {
    session = sessions[token] || (sessions[token] = await enter(token));
  }
  return raw(token, action, payload, session, method);
};
const coach = async (login, action, clientId, method = 'POST') => {
  const r = await accessHandler({ httpMethod: method, headers: login ? { authorization: `Bearer ${login}` } : {}, body: JSON.stringify({ action, clientId }) });
  return { status: r.statusCode, body: JSON.parse(r.body), raw: r.body };
};
/** la copia dei dati del trainer: stesse richieste che fa FitFlow da «Scarica tutti i miei dati» */
const exportCall = async (login, body) => {
  const r = await accessHandler({ httpMethod: 'POST', headers: login ? { authorization: `Bearer ${login}` } : {}, body: JSON.stringify(body) });
  return { status: r.statusCode, body: JSON.parse(r.body), raw: r.body };
};
/** una richiesta del trainer con altri campi oltre al cliente (per esempio il check-in da eliminare) */
const trainerCall = exportCall;
/**
 * Ferma la prima richiesta che corrisponde finché non si chiama release(): serve a provare cosa
 * succede quando un'altra richiesta arriva nel mezzo. `arrived` si compie quando la richiesta è ferma lì.
 */
function hold(matches) {
  let release;
  let reached;
  const waiting = new Promise(resolve => { release = resolve; });
  const arrived = new Promise(resolve => { reached = resolve; });
  let used = false;
  intercept = async request => {
    if (used || !matches(request)) return null;
    used = true;
    reached();
    await waiting;
    return null;
  };
  return { release, arrived };
}
/**
 * Come fa l'app del trainer quando elimina un cliente: lo toglie dall'elenco della sezione e lo
 * mette tra quelli da finire di eliminare (state.pendingForget), nello stesso salvataggio.
 */
const unlist = clientId => {
  const base = doc('base');
  const pending = Array.isArray(base.data.state?.pendingForget) ? base.data.state.pendingForget : [];
  base.data = {
    ...base.data,
    order: base.data.order.filter(id => id !== clientId),
    state: { ...base.data.state, pendingForget: pending.includes(clientId) ? pending : [...pending, clientId] }
  };
  base.updated_at = stampNow();
};
/** come fa l'app del trainer quando l'eliminazione è confermata: il cliente non è più «da eliminare» */
const settle = clientId => {
  const base = doc('base');
  base.data = { ...base.data, state: { ...base.data.state, pendingForget: (base.data.state?.pendingForget || []).filter(id => id !== clientId) } };
  base.updated_at = stampNow();
};
const todayUtc = () => new Date().toISOString().slice(0, 10);
const accessOf = clientId => db.coaching_client_access.find(row => row.user_id === TRAINER && row.client_id === clientId);
const doc = name => db.coaching_docs.find(row => row.user_id === TRAINER && row.doc === name);
const quiet = console.error;
let passed = 0;
// Di norma ci si ferma alla prima prova che non riesce. Con PROVE_TUTTE=1 si va avanti fino in
// fondo e alla fine si elencano quelle non riuscite (serve a vedere quali prove non passano su
// una versione precedente delle funzioni: node tests/portale-coaching.test.js <cartella>).
const KEEP_GOING = process.env.PROVE_TUTTE === '1';
const failed = [];
// Una prova rimasta ad aspettare qualcosa che non arriva farebbe finire il programma in
// silenzio, come se fosse andato tutto bene: se si esce prima della riga finale è un errore.
let finished = false;
process.on('exit', code => {
  if (finished || code !== 0) return;
  console.log('FALLITO: le prove si sono interrotte prima della fine (una richiesta è rimasta in attesa)');
  process.exitCode = 1;
});
const test = async (name, run) => {
  reset();
  console.error = () => {};
  try {
    await run();
  } catch (error) {
    if (!KEEP_GOING) throw error;
    failed.push(name);
    console.log('  NO   ' + name + '\n         ' + String(error?.message || error).split('\n')[0]);
    return;
  } finally {
    console.error = quiet;
    intercept = null;
  }
  passed++;
  console.log('  ok   ' + name);
};

(async () => {
  await test('un codice malformato o sconosciuto non apre nulla e non tocca i dati dei trainer', async () => {
    for (const bad of ['', 'corto', 'con spazi dentro 123456', '../../etc/passwd000', 12345]) {
      const r = await call(bad, 'get');
      assert.strictEqual(r.status, 404);
      assert.deepStrictEqual(r.body, { error: 'Link non valido o scaduto' });
    }
    assert.deepStrictEqual(calls, [], 'un codice malformato non arriva nemmeno all\'archivio');
    const r = await call('codicemaivisto000000', 'get');
    assert.strictEqual(r.status, 404);
    assert.deepStrictEqual(calls, ['GET client_portal_links'], 'codice sconosciuto: nessuna lettura dei dati');
  });

  await test('un link rigenerato (ancora nella tabella, non più nei dati del trainer) non vale', async () => {
    const r = await call(TOKEN_OLD, 'get');
    assert.strictEqual(r.status, 404);
  });

  await test('solo POST e solo le azioni previste', async () => {
    assert.strictEqual((await call(TOKEN_ANNA, 'get', null, 'GET')).status, 405);
    assert.strictEqual((await call(TOKEN_ANNA, 'delete_everything')).status, 400);
    const big = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ token: TOKEN_ANNA, action: 'save', payload: { x: 'a'.repeat(310 * 1024) } }) });
    assert.strictEqual(big.statusCode, 413);
  });

  await test('status: attivo solo se la sezione è attiva, la scheda è impostata e c\'è un piano pubblicato', async () => {
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: true });
    assert.deepStrictEqual((await call(TOKEN_DARIO, 'status')).body, { active: false }, 'scheda non impostata');
    assert.deepStrictEqual((await call(TOKEN_CARLA, 'status')).body, { active: false }, 'trainer senza la sezione');
    doc('client:anna').data.published = [];
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: false }, 'niente di pubblicato');
    reset();
    db.coaching_client_access = [];
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: false }, 'senza accesso creato dal trainer il riquadro non compare');
    reset();
    db.coaching_access = undefined;   // tabella non ancora creata
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: false }, 'senza la tabella la sezione è spenta');
  });

  await test('get: il cliente vede solo i suoi piani pubblicati, mai bozze, altri clienti, note o libreria', async () => {
    const r = await call(TOKEN_ANNA, 'get');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.client, { id: 'anna', firstName: 'Anna', lastName: 'Rossi', startDate: '2026-11-01' });
    assert.deepStrictEqual(r.body.published.map(d => d.id), ['nutrition:anna']);
    assert.deepStrictEqual(r.body.coach, { name: 'Coach Prova', brand: 'FitFlow', email: 'coach@esempio.test', phone: '' });
    assert.deepStrictEqual(r.body.reviews.map(x => x.id), ['c-coach']);
    for (const secret of ['BOZZA NON PUBBLICATA', 'NOTA PRIVATA', 'SEGRETO-LIBRERIA', 'SCHEDA DI BRUNO', 'bruno', 'anna@esempio.test']) {
      assert.ok(!r.raw.includes(secret), 'non deve uscire: ' + secret);
    }
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['checkins', 'client', 'coach', 'consent', 'dailyLogs', 'published', 'reviews', 'tracking', 'workoutLogs']);
    // del consenso arrivano solo la data, la versione e il testo da rileggere
    assert.deepStrictEqual(Object.keys(r.body.consent).sort(), ['givenAt', 'terms', 'version']);
    assert.deepStrictEqual([r.body.consent.version, r.body.consent.givenAt], [consentLib.CONSENT_VERSION, '2026-11-20T09:00:00+00:00']);
  });

  await test('get: le regole del check-in sono quelle scelte dal coach (foto obbligatorie comprese)', async () => {
    const r = await call(TOKEN_ANNA, 'get');
    assert.strictEqual(r.body.tracking.photos, 'obbligatorie');
    assert.strictEqual(r.body.tracking.checkinEveryDays, 14);
  });

  await test('get: check-in del coach dalla scheda, quelli del cliente solo dal suo diario', async () => {
    await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'c-cliente-1', date: '2026-11-20', weight: 59.5, notes: 'ok' }] });
    const r = await call(TOKEN_ANNA, 'get');
    assert.deepStrictEqual(r.body.checkins.map(c => c.id), ['c-coach', 'c-cliente-1'], 'la copia «byClient» rimasta nella scheda non raddoppia');
  });

  await test('get: sezione non attiva o scheda non impostata → nessun dato', async () => {
    for (const token of [TOKEN_CARLA, TOKEN_DARIO]) {
      const r = await call(token, 'get');
      assert.strictEqual(r.status, 403);
      assert.deepStrictEqual(r.body, { error: 'Sezione non attiva', inactive: true });
    }
    assert.strictEqual((await call(TOKEN_DARIO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 70, meals: [] }] })).status, 403);
    assert.strictEqual((await raw(TOKEN_CARLA, 'login', { password: PASSWORD })).status, 403, 'trainer senza la sezione: nemmeno l\'ingresso');
    assert.ok(!doc('log:dario'), 'nessun diario creato per chi non ha la scheda');
  });

  await test('save: il diario del giorno finisce nel documento del cliente, con il suo identificativo', async () => {
    const r = await call(TOKEN_ANNA, 'save', { dailyLogs: [{ id: 'bruno:2026-11-30', clientId: 'bruno', date: '2026-11-30', weight: 60.2, meals: [true, false, 'sì'] }] });
    assert.deepStrictEqual(r.body, { ok: true });
    const saved = doc('log:anna').data;
    assert.strictEqual(saved.dailyLogs.length, 1);
    assert.deepStrictEqual({ ...saved.dailyLogs[0], updatedAt: '' }, { id: 'anna:2026-11-30', clientId: 'anna', date: '2026-11-30', weight: 60.2, meals: [true, false, false], updatedAt: '' });
    assert.strictEqual(doc('log:bruno').data.dailyLogs.length, 1, 'il diario di Bruno non è stato toccato');
    assert.strictEqual(doc('log:bruno').data.dailyLogs[0].weight, 80);
  });

  await test('save: registrare di nuovo lo stesso giorno aggiorna la riga, non la raddoppia', async () => {
    await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60.2, meals: [true] }] });
    await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60.0, meals: [true, true] }] });
    const rows = doc('log:anna').data.dailyLogs;
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].weight, 60.0);
    assert.deepStrictEqual(rows[0].meals, [true, true]);
  });

  await test('save: allenamento e check-in ripuliti campo per campo', async () => {
    const r = await call(TOKEN_ANNA, 'save', {
      workoutLogs: [{ date: '2026-11-30', dayIndex: 1, week: 2, planId: 'p1', dayName: 'Upper A', completed: 'forse', extra: 'via',
        exercises: [{ name: 'Panca', note: 'x'.repeat(900), sets: [{ kg: 60, reps: 8 }, { kg: -5, reps: 'otto' }, 'rotto'] }, 'rotto'] }],
      checkins: [{ id: 'chk-000001', date: '2026-11-30', weight: 59.8, waist: 70, hips: 5000, adherence: 120, notes: 'n'.repeat(5000),
        byClient: false, scores: { energia: 4, fame: 9, altro: 3 }, photos: { fronte: 'foto-1' } }]
    });
    assert.deepStrictEqual(r.body, { ok: true });
    const saved = doc('log:anna').data;
    const w = saved.workoutLogs[0];
    assert.strictEqual(w.id, 'anna:2026-11-30:1');
    assert.strictEqual(w.completed, false);
    assert.strictEqual(w.extra, undefined);
    assert.strictEqual(w.exercises.length, 1);
    assert.strictEqual(w.exercises[0].note.length, 500);
    assert.deepStrictEqual(w.exercises[0].sets, [{ kg: 60, reps: 8 }, { kg: null, reps: null }]);
    const c = saved.checkins[0];
    assert.strictEqual(c.byClient, true, 'un check-in arrivato dal portale è sempre «del cliente»');
    assert.strictEqual(c.hips, null);
    assert.strictEqual(c.adherence, null);
    assert.strictEqual(c.notes.length, 2000);
    assert.deepStrictEqual(c.scores, { energia: 4 });
    assert.strictEqual(c.photos, undefined, 'un nome di foto non valido viene scartato');
  });

  await test('save: il check-in conserva i nomi delle sue foto (i file passano a parte)', async () => {
    const r = await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'chk-000002', date: '2026-11-30', weight: 60,
      photos: { fronte: '11111111-aaaa-4bbb-8ccc-000000000001', lato: '11111111-aaaa-4bbb-8ccc-000000000002', retro: '../../altro/cliente', sopra: '11111111-aaaa-4bbb-8ccc-000000000004' } }] });
    assert.deepStrictEqual(r.body, { ok: true });
    assert.deepStrictEqual(doc('log:anna').data.checkins[0].photos, { fronte: '11111111-aaaa-4bbb-8ccc-000000000001', lato: '11111111-aaaa-4bbb-8ccc-000000000002' });
  });

  await test('save: dati sbagliati vengono rifiutati per intero, senza salvare nulla', async () => {
    const bad = [
      undefined, {}, { dailyLogs: [] }, { dailyLogs: 'tutto' },
      { dailyLogs: [{ date: '30/11/2026', weight: 60 }] },
      { dailyLogs: [{ date: '2026-11-30', weight: 60 }, { senza: 'data' }] },
      { workoutLogs: [{ date: '2026-11-30', dayIndex: 99 }] },
      { checkins: [{ date: '2026-11-30', weight: 60 }] },
      { checkins: [{ id: 'x', date: '2026-11-30' }] },
      { dailyLogs: Array.from({ length: 41 }, (_, i) => ({ date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, weight: 60 })) },
      { published: [{ id: 'nutrition:anna', planName: 'MANOMESSO' }], client: { firstName: 'Hacker' } }
    ];
    for (const payload of bad) assert.strictEqual((await call(TOKEN_ANNA, 'save', payload)).status, 400, JSON.stringify(payload ?? null).slice(0, 60));
    assert.ok(!doc('log:anna'));
    assert.strictEqual(doc('client:anna').data.published[0].planName, 'Piano di Anna', 'piani e scheda non si toccano da qui');
    assert.strictEqual(doc('client:anna').data.client.firstName, 'Anna');
  });

  await test('save: scrive solo nel diario del cliente, mai nella scheda, nei dati comuni o in FitFlow', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    const before = JSON.stringify([doc('base'), doc('client:anna'), doc('client:bruno'), doc('log:bruno'), db.user_app_state, db.coaching_access, db.client_portal_links]);
    await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] });
    assert.strictEqual(JSON.stringify([doc('base'), doc('client:anna'), doc('client:bruno'), doc('log:bruno'), db.user_app_state, db.coaching_access, db.client_portal_links]), before);
    assert.deepStrictEqual(calls.filter(c => !c.startsWith('GET')), ['POST coaching_docs']);
  });

  await test('save: se il diario cambia tra lettura e scrittura si rilegge e non si perde nulla', async () => {
    await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-28', weight: 80.5, meals: [true] }] });
    // mentre parte il salvataggio successivo, un altro dispositivo aggiunge un allenamento
    beforeWrite = () => {
      const row = doc('log:bruno');
      row.data = { ...row.data, workoutLogs: [{ id: 'bruno:2026-11-27:0', clientId: 'bruno', date: '2026-11-27' }] };
      row.updated_at = stampNow();
    };
    const r = await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 80.1, meals: [] }] });
    assert.deepStrictEqual(r.body, { ok: true });
    const saved = doc('log:bruno').data;
    assert.deepStrictEqual(saved.dailyLogs.map(d => d.date).sort(), ['2026-11-28', '2026-11-29', '2026-11-30']);
    assert.strictEqual(saved.workoutLogs.length, 1, 'l\'allenamento arrivato nel frattempo è rimasto');
  });

  await test('save: due primi salvataggi insieme non creano due diari', async () => {
    beforeWrite = () => db.coaching_docs.push({ user_id: TRAINER, doc: 'log:anna', updated_at: stampNow(), data: { dailyLogs: [{ id: 'anna:2026-11-29', clientId: 'anna', date: '2026-11-29', weight: 61, meals: [] }], workoutLogs: [], checkins: [] } });
    const r = await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] });
    assert.deepStrictEqual(r.body, { ok: true });
    assert.strictEqual(db.coaching_docs.filter(row => row.doc === 'log:anna').length, 1);
    assert.deepStrictEqual(doc('log:anna').data.dailyLogs.map(d => d.date), ['2026-11-29', '2026-11-30']);
  });

  await test('save: c\'è un tetto ai salvataggi al giorno e alle righe', async () => {
    const full = _internal.applyChanges({ meta: { day: new Date().toISOString().slice(0, 10), count: 1500 } }, { dailyLogs: [], workoutLogs: [], checkins: [] }, 'anna');
    assert.strictEqual(full.status, 429);
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `chk-${String(i).padStart(6, '0')}`, clientId: 'anna' }));
    const over = _internal.applyChanges({ checkins: many }, { dailyLogs: [], workoutLogs: [], checkins: [{ id: 'chk-nuovo-01', clientId: 'anna' }] }, 'anna');
    assert.strictEqual(over.status, 413);
    const mixed = _internal.applyChanges({ dailyLogs: [{ id: 'bruno:2026-11-29', clientId: 'bruno' }] }, { dailyLogs: [], workoutLogs: [], checkins: [] }, 'anna');
    assert.deepStrictEqual(mixed.next.dailyLogs, [], 'righe di un altro cliente finite per errore nel documento non restano');
  });

  await test('se l\'archivio non risponde: errore generico, nessun dettaglio interno', async () => {
    const real = global.fetch;
    global.fetch = async () => res(500, { message: 'dettaglio interno SEGRETO' });
    const r = await call(TOKEN_ANNA, 'get');
    global.fetch = real;
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(r.body, { error: 'Errore del server' });
  });

  // ── Link + password ──────────────────────────────────────────────
  await test('il link da solo non basta: senza sessione non si legge e non si registra', async () => {
    for (const session of [undefined, '', 'corta', 'x'.repeat(43), 12345]) {
      const r = await raw(TOKEN_ANNA, 'get', undefined, session);
      assert.strictEqual(r.status, 401);
      assert.deepStrictEqual(r.body, { error: 'Accesso richiesto', auth: 'login' });
      assert.strictEqual((await raw(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }, session)).status, 401);
    }
    assert.ok(!doc('log:anna'));
  });

  await test('senza accesso creato dal trainer il cliente non entra, nemmeno con una password', async () => {
    db.coaching_client_access = [];
    const r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.auth, 'none');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get')).body.auth, 'none');
    // un testo vero sia per un accesso mai creato sia per uno tolto dal trainer
    const none = { error: 'Non hai un accesso attivo: chiedi al tuo coach una password.', auth: 'none' };
    assert.deepStrictEqual(r.body, none);
    db.coaching_client_access = [accessRow(TRAINER, 'anna')];
    const session = await enter(TOKEN_ANNA);
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'anna')).body, { ok: true });
    for (const [action, payload] of [['login', { password: PASSWORD }], ['get'], ['save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }]]) {
      const after = await raw(TOKEN_ANNA, action, payload, session);
      assert.deepStrictEqual([after.status, after.body], [403, none], `accesso tolto, ${action}`);
    }
  });

  await test('con la password giusta si entra; sul server restano solo impronte, mai password o codici', async () => {
    const r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.mustChange, false);
    assert.ok(r.body.session.length >= 40);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, r.body.session)).status, 200);
    const stored = JSON.stringify(db.coaching_client_access);
    assert.ok(!stored.includes(PASSWORD), 'la password non è conservata');
    assert.ok(!stored.includes(r.body.session), 'il codice di sessione non è conservato');
    assert.ok(accessOf('anna').last_login_at);
    // la sessione di Anna non apre i dati di Bruno
    assert.strictEqual((await raw(TOKEN_BRUNO, 'get', undefined, r.body.session)).status, 401);
  });

  await test('password sbagliata: conto alla rovescia, poi blocco anche per quella giusta', async () => {
    for (let n = 1; n <= 4; n++) {
      const r = await raw(TOKEN_ANNA, 'login', { password: 'sbagliata-' + n });
      assert.strictEqual(r.status, 401);
      assert.deepStrictEqual(r.body, { error: 'Password non corretta.', auth: 'wrong', left: 5 - n });
    }
    for (const bad of [undefined, '', 42, 'x'.repeat(500)]) {
      // anche le richieste malformate contano come tentativi
      if (accessOf('anna').failed_count >= 5) break;
      assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: bad })).status, 401);
    }
    assert.ok(accessOf('anna').failed_count >= 5);
    const locked = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(locked.status, 429);
    assert.strictEqual(locked.body.auth, 'locked');
    assert.ok(locked.body.retryAfter > 0 && locked.body.retryAfter <= 300);
    // passato il blocco, la password giusta funziona e il conto si azzera
    accessOf('anna').locked_until = new Date(Date.now() - 1000).toISOString();
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 200);
    assert.strictEqual(accessOf('anna').failed_count, 0);
    assert.strictEqual(accessOf('bruno').failed_count, 0, 'gli errori di un cliente non bloccano gli altri');
  });

  await test('ogni errore dopo il quinto allunga il blocco, fino a un\'ora', async () => {
    assert.deepStrictEqual([1, 4, 5, 6, 7, 8, 9, 20].map(auth.lockMinutes), [0, 0, 5, 10, 20, 40, 60, 60]);
  });

  await test('password temporanea: si entra solo per sceglierne una propria', async () => {
    Object.assign(accessOf('anna'), { must_change: true });
    const first = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(first.body.mustChange, true);
    const limited = first.body.session;
    const blocked = await raw(TOKEN_ANNA, 'get', undefined, limited);
    assert.strictEqual(blocked.status, 401);
    assert.strictEqual(blocked.body.auth, 'change');
    assert.strictEqual((await raw(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }, limited)).status, 401);
    // regole per la password nuova
    assert.strictEqual((await raw(TOKEN_ANNA, 'set_password', { password: 'corta' }, limited)).status, 400);
    assert.strictEqual((await raw(TOKEN_ANNA, 'set_password', { password: PASSWORD }, limited)).status, 400, 'non può tenere quella temporanea');
    assert.strictEqual((await raw(TOKEN_ANNA, 'set_password', { password: 'la-mia-password-nuova' })).status, 401, 'senza sessione non si cambia nulla');
    const done = await raw(TOKEN_ANNA, 'set_password', { password: 'la-mia-password-nuova' }, limited);
    assert.strictEqual(done.status, 200);
    assert.strictEqual(accessOf('anna').must_change, false);
    assert.notStrictEqual(accessOf('anna').hash, HASH);
    assert.ok(!JSON.stringify(db.coaching_client_access).includes('la-mia-password-nuova'));
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, done.body.session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, limited)).status, 401, 'la sessione provvisoria non vale più');
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 401, 'la temporanea non vale più');
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: 'la-mia-password-nuova' })).body.mustChange, false);
  });

  // ── Decisioni del coach del 2 dicembre: password più robuste, stop a 20 errori, scadenza a 7 giorni ──
  const SHORT = 'La password deve avere almeno 10 caratteri.';
  const COMMON = 'Questa password è troppo comune: scegline una meno facile da indovinare.';
  const NAME = 'La password non deve contenere il tuo nome o cognome.';
  const SIMPLE = 'Evita sequenze o ripetizioni come «12345» o «aaaa».';
  const STOPPED = { error: 'L\'accesso è fermo dopo troppi tentativi sbagliati: chiedi al tuo coach una nuova password temporanea.', stopped: true };
  const EXPIRED = { error: 'La password temporanea è scaduta: chiedi al tuo coach di crearne una nuova.', expired: true };
  const DAY = 86400000;

  await test('password scelta: almeno 10 caratteri, non tra le più comuni, senza nome o cognome, senza sequenze', async () => {
    assert.ok(auth.COMMON_PASSWORDS.size >= 300, 'un elenco di almeno 300 password comuni');
    for (const word of ['password', 'qwerty', 'juventus', 'tiamo', 'amoremio', 'forzanapoli', 'principessa']) assert.ok(auth.COMMON_PASSWORDS.has(word), word);
    // il cognome con l'accento, come può essere scritto in FitFlow
    db.user_app_state[0].app_data.clients[0].lastName = 'Pelè';
    Object.assign(accessOf('anna'), { must_change: true });
    const limited = (await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.session;
    const cases = [
      ['Ab3-xY9-q', SHORT], ['123456789', SHORT],
      ['Password123!', COMMON], ['juventus1897', COMMON], ['Tiamo-Tanto', COMMON], ['FORZANAPOLI2024', COMMON], ['principessa!!', COMMON],
      ['ANNA-mare-blu-7', NAME], ['pele-mare-blu-7', NAME], ['blu-Pelè-mare-7', NAME],
      ['mare-12345-blu', SIMPLE], ['abcde-mare-blu', SIMPLE], ['blu-98765-mare', SIMPLE], ['Qwerty-mare-7', SIMPLE],
      ['blu-aaaa-mare', SIMPLE], ['xxxxxxxblu1', SIMPLE], ['ababababab', SIMPLE], ['ciaobluciaoblu', SIMPLE]
    ];
    for (const [password, error] of cases) {
      const r = await raw(TOKEN_ANNA, 'set_password', { password }, limited);
      assert.deepStrictEqual([r.status, r.body], [400, { error, auth: 'weak', weak: true }], password);
    }
    assert.deepStrictEqual([accessOf('anna').must_change, accessOf('anna').hash], [true, HASH], 'nessuna password cambiata');
    // una password lunga e non banale va bene (anche se contiene parole comuni)
    const done = await raw(TOKEN_ANNA, 'set_password', { password: 'Ciao.Mondo.Verde.88' }, limited);
    assert.strictEqual(done.status, 200);
    // le stesse regole valgono per il cambio volontario
    const changed = await raw(TOKEN_ANNA, 'set_password', { password: 'Anna-1234-mare', current: 'Ciao.Mondo.Verde.88' }, done.body.session);
    assert.deepStrictEqual([changed.status, changed.body.weak], [400, true]);
    assert.strictEqual(accessOf('anna').failed_count, 0, 'una password nuova rifiutata non è un tentativo sbagliato');
  });

  await test('dopo 20 errori di fila l\'accesso è fermo anche con la password giusta, finché il coach non crea una nuova password temporanea', async () => {
    const phone = await enter(TOKEN_ANNA);
    accessOf('anna').failed_count = 19;
    const twentieth = await raw(TOKEN_ANNA, 'login', { password: 'sbagliata-20' });
    assert.deepStrictEqual([twentieth.status, twentieth.body.auth], [401, 'wrong']);
    assert.strictEqual(accessOf('anna').failed_count, 20);
    // subito dopo il ventesimo errore, con il rallentamento ancora in corso: è già «fermo», non «riprova più tardi»
    assert.ok(Date.parse(accessOf('anna').locked_until) > Date.now());
    const during = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.deepStrictEqual([during.status, during.body], [423, STOPPED]);
    // anche passata l'attesa del rallentamento: fermo, con la password giusta o sbagliata
    accessOf('anna').locked_until = new Date(Date.now() - 1000).toISOString();
    for (const password of [PASSWORD, 'sbagliata-21']) {
      const r = await raw(TOKEN_ANNA, 'login', { password });
      assert.deepStrictEqual([r.status, r.body], [423, STOPPED], password);
    }
    assert.strictEqual(accessOf('anna').failed_count, 20, 'da fermo non si conta altro');
    assert.strictEqual(accessOf('anna').sessions.length, 1, 'nessuna sessione nuova');
    // anche il cambio di password con quella attuale (da un dispositivo già collegato)
    const change = await raw(TOKEN_ANNA, 'set_password', { password: 'Ciao.Mondo.Verde.88', current: PASSWORD }, phone);
    assert.deepStrictEqual([change.status, change.body], [423, STOPPED]);
    assert.strictEqual(accessOf('anna').hash, HASH);
    // un conto ancora più alto (scritto da una versione precedente) vale lo stesso
    accessOf('bruno').failed_count = 57;
    assert.strictEqual((await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).status, 423);
    // il coach lo vede…
    const listed = (await coach('login-trainer', 'list')).body.access;
    assert.deepStrictEqual(['anna', 'bruno', 'dario'].map(id => listed.find(a => a.clientId === id).stopped), [true, true, false]);
    // …e con una nuova password temporanea il conto si azzera e si rientra
    const renewed = await coach('login-trainer', 'reset', 'anna');
    assert.strictEqual(renewed.status, 200);
    assert.deepStrictEqual([renewed.body.access.stopped, renewed.body.access.locked], [false, false]);
    assert.deepStrictEqual([accessOf('anna').failed_count, accessOf('anna').locked_until], [0, null]);
    const back = await raw(TOKEN_ANNA, 'login', { password: renewed.body.password });
    assert.deepStrictEqual([back.status, back.body.mustChange], [200, true]);
  });

  await test('password temporanea: vale 7 giorni da quando il coach la crea, poi non fa più entrare (e non conta come errore)', async () => {
    const renewed = await coach('login-trainer', 'reset', 'anna');
    const setAt = Date.parse(accessOf('anna').usage.tempSetAt);
    assert.ok(Math.abs(setAt - Date.now()) < 60000, 'il rinnovo scrive quando è stata creata');
    assert.deepStrictEqual([renewed.body.access.tempExpiresAt, renewed.body.access.tempExpired], [new Date(setAt + 7 * DAY).toISOString(), false]);
    // sei giorni e 23 ore dopo vale ancora
    accessOf('anna').usage.tempSetAt = new Date(Date.now() - 7 * DAY + 3600000).toISOString();
    const inTime = await raw(TOKEN_ANNA, 'login', { password: renewed.body.password });
    assert.deepStrictEqual([inTime.status, inTime.body.mustChange], [200, true]);
    // sette giorni dopo no: nemmeno con la password giusta, e non è un errore contato
    accessOf('anna').usage.tempSetAt = new Date(Date.now() - 7 * DAY - 60000).toISOString();
    const sessionsBefore = accessOf('anna').sessions.length;
    const HASH_BEFORE_LATE = accessOf('anna').hash;
    const late = await raw(TOKEN_ANNA, 'login', { password: renewed.body.password });
    assert.deepStrictEqual([late.status, late.body], [401, EXPIRED]);
    assert.deepStrictEqual([accessOf('anna').failed_count, accessOf('anna').sessions.length], [0, sessionsBefore]);
    // la sessione aperta prima della scadenza non serve più a scegliere la propria password
    const chosenLate = await raw(TOKEN_ANNA, 'set_password', { password: 'Ciao.Mondo.Verde.88' }, inTime.body.session);
    assert.deepStrictEqual([chosenLate.status, chosenLate.body, accessOf('anna').must_change], [401, EXPIRED, true]);
    assert.deepStrictEqual([accessOf('anna').hash, accessOf('anna').failed_count], [HASH_BEFORE_LATE, 0]);
    const shown = (await coach('login-trainer', 'list')).body.access.find(a => a.clientId === 'anna');
    assert.deepStrictEqual([shown.tempExpired, Date.parse(shown.tempExpiresAt) < Date.now()], [true, true]);
    // una nuova password temporanea riparte da zero
    const again = await coach('login-trainer', 'reset', 'anna');
    assert.strictEqual(again.body.access.tempExpired, false);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: again.body.password })).status, 200);
    // senza il momento scritto (accesso creato prima di questa regola) conta la creazione della riga
    Object.assign(accessOf('bruno'), { must_change: true, created_at: new Date(Date.now() - 8 * DAY).toISOString() });
    assert.deepStrictEqual((await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).body, EXPIRED);
    // scelta la propria password la scadenza non conta più
    Object.assign(accessOf('bruno'), { must_change: false });
    assert.strictEqual((await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).status, 200);
    const bruno = (await coach('login-trainer', 'list')).body.access.find(a => a.clientId === 'bruno');
    assert.deepStrictEqual([bruno.tempExpiresAt, bruno.tempExpired], [null, false]);
  });

  await test('il conto delle foto non cancella il momento della password temporanea, e il rinnovo non azzera il conto delle foto', async () => {
    const setAt = new Date(Date.now() - DAY).toISOString();
    accessOf('anna').usage = { tempSetAt: setAt, day: todayUtc(), photos: 2 };
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', { id: '33333333-aaaa-4bbb-8ccc-00000000000b', size: 'full', data: b64(WEBP) })).body, { ok: true });
    assert.deepStrictEqual(accessOf('anna').usage, { tempSetAt: setAt, day: todayUtc(), photos: 3 });
    // un caricamento non riuscito libera il turno e lascia il resto com'è
    intercept = async request => (request.parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && request.method === 'POST' ? res(500, {}) : null);
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: '33333333-aaaa-4bbb-8ccc-00000000000c', size: 'full', data: b64(WEBP) })).status, 500);
    intercept = null;
    assert.deepStrictEqual(accessOf('anna').usage, { tempSetAt: setAt, day: todayUtc(), photos: 3 });
    const renewed = await coach('login-trainer', 'reset', 'anna');
    assert.strictEqual(renewed.status, 200);
    const { tempSetAt, ...photosCount } = accessOf('anna').usage;
    assert.deepStrictEqual(photosCount, { day: todayUtc(), photos: 3 });
    assert.ok(Date.parse(tempSetAt) > Date.parse(setAt), 'il rinnovo scrive il momento nuovo');
  });

  await test('cambio password volontario: serve quella attuale, e gli altri dispositivi devono rientrare', async () => {
    const phone = await enter(TOKEN_ANNA);
    const tablet = await enter(TOKEN_ANNA);
    assert.strictEqual((await raw(TOKEN_ANNA, 'set_password', { password: 'un-altra-password-9', current: 'non-la-so' }, phone)).status, 401);
    assert.strictEqual((await raw(TOKEN_ANNA, 'set_password', { password: 'un-altra-password-9' }, phone)).status, 401);
    const done = await raw(TOKEN_ANNA, 'set_password', { password: 'un-altra-password-9', current: PASSWORD }, phone);
    assert.strictEqual(done.status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, done.body.session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, tablet)).status, 401);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, phone)).status, 401);
  });

  await test('uscita, scadenza e numero massimo di dispositivi', async () => {
    const one = await enter(TOKEN_ANNA);
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'logout', undefined, one)).body, { ok: true });
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, one)).status, 401, 'dopo l\'uscita la sessione non vale più');

    const two = await enter(TOKEN_ANNA);
    accessOf('anna').sessions.forEach(s => { s.exp = Date.now() - 1000; });
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, two)).status, 401, 'una sessione scaduta non vale');

    const opened = [];
    for (let i = 0; i < 6; i++) opened.push(await enter(TOKEN_ANNA));
    assert.strictEqual(accessOf('anna').sessions.length, 5);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, opened[0])).status, 401, 'il sesto dispositivo fa uscire il più vecchio');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, opened[5])).status, 200);
  });

  // ── Foto dei check-in ────────────────────────────────────────────
  const FOTO = '22222222-aaaa-4bbb-8ccc-00000000000a';

  await test('foto: si carica solo da collegati, e finisce nella cartella di quel cliente', async () => {
    assert.strictEqual((await raw(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 401, 'senza sessione no');
    Object.assign(accessOf('bruno'), { must_change: true });
    const limited = (await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).body.session;
    assert.strictEqual((await raw(TOKEN_BRUNO, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) }, limited)).body.auth, 'change');
    assert.deepStrictEqual(files, {});

    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).body, { ok: true });
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(JPEG) })).body, { ok: true });
    assert.deepStrictEqual(Object.keys(files).sort(), [`${TRAINER}/anna/${FOTO}-full`, `${TRAINER}/anna/${FOTO}-thumb`]);
    assert.strictEqual(files[`${TRAINER}/anna/${FOTO}-full`].type, 'image/webp');
    assert.strictEqual(files[`${TRAINER}/anna/${FOTO}-thumb`].type, 'image/jpeg');
    assert.ok(files[`${TRAINER}/anna/${FOTO}-full`].bytes.equals(WEBP));
  });

  await test('foto: si accettano solo immagini vere, con un nome valido e un peso ragionevole', async () => {
    const bad = [
      undefined, {}, { id: FOTO, size: 'full' }, { id: FOTO, size: 'enorme', data: b64(WEBP) },
      { id: '../../' + FOTO, size: 'full', data: b64(WEBP) }, { id: 'corto', size: 'full', data: b64(WEBP) },
      { id: FOTO, size: 'full', data: b64(Buffer.from('<script>alert(1)</script> non è una foto')) },
      { id: FOTO, size: 'full', data: b64(Buffer.from('%PDF-1.7 un documento')) },
      { id: FOTO, size: 'full', data: '' }
    ];
    for (const payload of bad) assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', payload)).status, 400, JSON.stringify(payload ?? null).slice(0, 70));
    const heavyThumb = Buffer.concat([JPEG, Buffer.alloc(210 * 1024)]);
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(heavyThumb) })).status, 413);
    const heavyFull = Buffer.concat([WEBP, Buffer.alloc(1.6 * 1024 * 1024)]);
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(heavyFull) })).status, 413);
    assert.deepStrictEqual(files, {});
  });

  await test('foto: ognuno rilegge solo le proprie', async () => {
    await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) });
    const mine = await call(TOKEN_ANNA, 'photo_get', { id: FOTO, size: 'full' });
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual(mine.body, { type: 'image/webp', data: b64(WEBP) });
    assert.strictEqual((await call(TOKEN_BRUNO, 'photo_get', { id: FOTO, size: 'full' })).status, 404, 'Bruno non arriva alle foto di Anna');
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_get', { id: FOTO, size: 'thumb' })).status, 404);
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_get', { id: `../bruno/${FOTO}`, size: 'full' })).status, 400);
    assert.strictEqual((await raw(TOKEN_ANNA, 'photo_get', { id: FOTO, size: 'full' })).status, 401, 'senza sessione no');
    assert.strictEqual((await call(TOKEN_DARIO, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 403, 'senza scheda niente foto');
  });

  await test('foto: c\'è un tetto ai caricamenti al giorno, e raggiunto il tetto il portale deve riprovare domani', async () => {
    accessOf('anna').usage = { day: todayUtc(), photos: 47 };
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 200);
    const over = await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(WEBP) });
    assert.deepStrictEqual([over.status, over.body.error, over.body.retry], [429, 'Troppe foto caricate oggi. Riprova domani.', true], 'non è un rifiuto: la foto va rimandata');
    assert.ok(Number.isInteger(over.body.retryAfter) && over.body.retryAfter > 0 && over.body.retryAfter <= 86400, 'con i secondi che mancano alla mezzanotte');
    assert.deepStrictEqual(Object.keys(files), [`${TRAINER}/anna/${FOTO}-full`], 'la foto oltre il tetto non è stata caricata');
    accessOf('anna').usage = { day: '2026-01-01', photos: 48 };
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(WEBP) })).status, 200, 'il giorno dopo si riparte');
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 1 });
  });

  // ── Il trainer gestisce gli accessi ──────────────────────────────
  await test('trainer: senza login valido o senza la sezione non si fa nulla', async () => {
    assert.strictEqual((await coach('', 'list')).status, 401);
    assert.strictEqual((await coach('login-inventato', 'create', 'anna')).status, 401);
    assert.strictEqual((await coach('login-altro', 'list')).status, 403, 'trainer senza la sezione');
    assert.strictEqual((await coach('login-trainer', 'list', undefined, 'GET')).status, 405);
    assert.strictEqual((await coach('login-trainer', 'distruggi', 'anna')).status, 400);
    assert.strictEqual((await coach('login-trainer', 'create', '')).status, 400);
  });

  await test('trainer: crea l\'accesso e riceve una password temporanea che si vede una volta sola', async () => {
    db.coaching_client_access = [];
    const made = await coach('login-trainer', 'create', 'anna');
    assert.strictEqual(made.status, 200);
    assert.match(made.body.password, /^[a-zA-Z2-9]{4}-[a-zA-Z2-9]{4}-[a-zA-Z2-9]{4}$/);
    const { consent: agreed, ...access } = made.body.access;
    // la password temporanea vale 7 giorni da adesso: il momento resta in usage.tempSetAt
    const setAt = Date.parse(accessOf('anna').usage?.tempSetAt);
    assert.ok(Math.abs(setAt - Date.now()) < 60000, 'il momento della creazione è scritto');
    assert.deepStrictEqual({ ...access, createdAt: '' }, {
      clientId: 'anna', mustChange: true, createdAt: '', lastLoginAt: null, locked: false,
      stopped: false, tempExpiresAt: new Date(setAt + 7 * 86400000).toISOString(), tempExpired: false
    });
    assert.strictEqual(agreed.current, true, 'il consenso dato in passato resta anche se l\'accesso viene ricreato');
    assert.ok(!JSON.stringify(db.coaching_client_access).includes(made.body.password), 'nell\'archivio c\'è solo l\'impronta');
    assert.strictEqual((await coach('login-trainer', 'create', 'anna')).status, 409, 'due volte no: per una nuova password c\'è «reset»');
    // con quella password il cliente entra e deve sceglierne una sua
    const entered = await raw(TOKEN_ANNA, 'login', { password: made.body.password });
    assert.strictEqual(entered.body.mustChange, true);
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: true });
  });

  await test('trainer: solo per i propri clienti', async () => {
    db.coaching_client_access = [];
    assert.strictEqual((await coach('login-trainer', 'create', 'carla')).status, 404, 'cliente di un altro trainer');
    assert.strictEqual((await coach('login-trainer', 'create', 'inventato')).status, 404);
    assert.strictEqual((await coach('login-trainer', 'reset', 'anna')).status, 404, 'non si rinnova un accesso che non c\'è');
    assert.deepStrictEqual(db.coaching_client_access, []);
  });

  await test('trainer: l\'elenco non contiene mai impronte, sale o sessioni', async () => {
    await enter(TOKEN_ANNA);
    accessOf('bruno').locked_until = new Date(Date.now() + 60000).toISOString();
    db.coaching_client_access.push(accessRow(OTHER, 'carla'));
    const r = await coach('login-trainer', 'list');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.access.map(a => a.clientId).sort(), ['anna', 'bruno', 'dario'], 'solo i propri clienti');
    assert.deepStrictEqual(Object.keys(r.body.access[0]).sort(), ['clientId', 'consent', 'createdAt', 'lastLoginAt', 'locked', 'mustChange', 'stopped', 'tempExpired', 'tempExpiresAt']);
    assert.deepStrictEqual(['stopped', 'tempExpiresAt', 'tempExpired'].map(key => r.body.access.find(a => a.clientId === 'anna')[key]), [false, null, false],
      'password già scelta: nessuna scadenza');
    assert.strictEqual(r.body.access.find(a => a.clientId === 'bruno').locked, true);
    assert.ok(r.body.access.find(a => a.clientId === 'anna').lastLoginAt);
    for (const secret of [HASH, SALT, 'sessions', 'hash', 'salt']) assert.ok(!r.raw.includes(secret), 'non deve uscire: ' + secret);
  });

  await test('trainer: nuova password temporanea → la vecchia e i dispositivi collegati non valgono più', async () => {
    const before = await enter(TOKEN_ANNA);
    Object.assign(accessOf('anna'), { failed_count: 7, locked_until: new Date(Date.now() + 600000).toISOString() });
    const renewed = await coach('login-trainer', 'reset', 'anna');
    assert.strictEqual(renewed.status, 200);
    assert.strictEqual(renewed.body.access.mustChange, true);
    assert.strictEqual(renewed.body.access.locked, false, 'il rinnovo sblocca anche chi era bloccato');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, before)).status, 401);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 401);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: renewed.body.password })).body.mustChange, true);
    assert.strictEqual(accessOf('bruno').hash, HASH, 'gli altri clienti non sono toccati');
  });

  await test('trainer: togliendo l\'accesso il cliente non entra più e il riquadro sparisce', async () => {
    const before = await enter(TOKEN_ANNA);
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'anna')).body, { ok: true });
    assert.ok(!accessOf('anna'));
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, before)).body.auth, 'none');
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: false });
    assert.ok(accessOf('bruno'), 'gli altri accessi restano');
    assert.ok(doc('client:anna'), 'piani e scheda del cliente restano');
  });

  // ── Consenso del cliente al trattamento dei dati ──
  const consentOf = clientId => db.coaching_client_consent.find(row => row.user_id === TRAINER && row.client_id === clientId);
  const agree = { version: consentLib.CONSENT_VERSION, accept: true };

  await test('consenso: senza, il cliente non legge e non registra nulla, e riceve il testo da leggere', async () => {
    db.coaching_client_consent = [];
    let r = await call(TOKEN_ANNA, 'get');
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.auth, 'consent');
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['auth', 'consent', 'error'], 'nessun dato insieme al testo');
    const terms = r.body.consent;
    assert.strictEqual(terms.version, consentLib.CONSENT_VERSION);
    assert.ok(terms.title && terms.intro && terms.accept && terms.points.length >= 5);
    assert.ok(terms.points.every(point => point.title && point.text.length > 40));
    assert.ok(terms.points[0].text.includes('Coach Prova (FitFlow), il tuo coach') && terms.points[0].text.includes('coach@esempio.test'), 'il testo dice chi è il titolare e come contattarlo');
    assert.ok(/salute/.test(JSON.stringify(terms)) && /ritirare/.test(JSON.stringify(terms)), 'dati sulla salute e ritiro del consenso sono nominati');
    for (const secret of ['Piano di Anna', 'published', 'dailyLogs', 'Bene così']) assert.ok(!r.raw.includes(secret), 'non deve uscire: ' + secret);

    r = await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [true] }] });
    assert.deepStrictEqual([r.status, r.body.auth], [403, 'consent']);
    assert.ok(!doc('log:anna'), 'nulla viene registrato');
    r = await call(TOKEN_ANNA, 'photo_put', { id: 'fotoaaaa1', size: 'full', data: b64(WEBP) });
    assert.deepStrictEqual([r.status, r.body.auth], [403, 'consent']);
    assert.deepStrictEqual(files, {}, 'nessuna foto caricata');
    files[`${TRAINER}/anna/fotoaaaa1-full`] = { type: 'image/webp', bytes: WEBP };
    r = await call(TOKEN_ANNA, 'photo_get', { id: 'fotoaaaa1', size: 'full' });
    assert.deepStrictEqual([r.status, r.body.auth, r.body.data], [403, 'consent', undefined]);
    assert.deepStrictEqual(db.coaching_client_consent, [], 'leggere il testo non vale come consenso');
    // gli altri clienti non c'entrano
    db.coaching_client_consent = [consentRow(TRAINER, 'bruno')];
    assert.strictEqual((await call(TOKEN_ANNA, 'get')).status, 403);
    assert.strictEqual((await call(TOKEN_BRUNO, 'get')).status, 200);
  });

  await test('consenso: dato dal cliente, registrato con data e versione; da lì tutto funziona', async () => {
    db.coaching_client_consent = [];
    const session = await enter(TOKEN_ANNA);
    // serve un sì esplicito, alla versione che ha davvero letto
    for (const bad of [undefined, {}, { version: consentLib.CONSENT_VERSION }, { version: consentLib.CONSENT_VERSION, accept: 'sì' }, { accept: false, version: consentLib.CONSENT_VERSION }]) {
      assert.strictEqual((await raw(TOKEN_ANNA, 'consent', bad, session)).status, 400, 'consenso non valido: ' + JSON.stringify(bad));
    }
    let r = await raw(TOKEN_ANNA, 'consent', { version: '2020-01-01', accept: true }, session);
    assert.deepStrictEqual([r.status, r.body.auth, r.body.consent.version], [409, 'consent', consentLib.CONSENT_VERSION], 'testo cambiato: arriva quello nuovo da rileggere');
    assert.deepStrictEqual(db.coaching_client_consent, []);
    // senza essere entrato (o con la password temporanea) non si può acconsentire al posto del cliente
    assert.strictEqual((await raw(TOKEN_ANNA, 'consent', agree)).status, 401);
    accessOf('bruno').must_change = true;
    const limited = (await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).body.session;
    r = await raw(TOKEN_BRUNO, 'consent', agree, limited);
    assert.deepStrictEqual([r.status, r.body.auth], [401, 'change']);

    const before = Date.now();
    r = await raw(TOKEN_ANNA, 'consent', agree, session);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.body.ok, r.body.consent.version], [true, consentLib.CONSENT_VERSION]);
    const row = consentOf('anna');
    assert.ok(Date.parse(row.given_at) >= before - 1000 && Date.parse(row.given_at) <= Date.now() + 1000, 'con la data di adesso');
    assert.deepStrictEqual([row.version, row.withdrawn_at, row.history.length, row.history[0].event, row.history[0].at], [consentLib.CONSENT_VERSION, null, 1, 'dato', row.given_at]);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [true] }] }, session)).status, 200);
    // ripetere il sì non crea doppioni né cambia la data
    await raw(TOKEN_ANNA, 'consent', agree, session);
    assert.deepStrictEqual([consentOf('anna').given_at, consentOf('anna').history.length, db.coaching_client_consent.length], [row.given_at, 1, 1]);
  });

  await test('consenso: ritirato → tutto si richiude; ridato → si riapre, e la storia resta', async () => {
    const session = await enter(TOKEN_ANNA);
    await raw(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [true] }] }, session);
    let r = await raw(TOKEN_ANNA, 'withdraw', undefined, session);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(consentOf('anna').withdrawn_at, 'il ritiro è registrato con la data');
    assert.deepStrictEqual(consentOf('anna').history.map(e => e.event), ['dato', 'ritirato']);
    for (const [action, payload] of [['get'], ['save', { dailyLogs: [{ date: '2026-12-01', weight: 61, meals: [] }] }], ['photo_get', { id: 'fotoaaaa1', size: 'full' }]]) {
      r = await raw(TOKEN_ANNA, action, payload, session);
      assert.deepStrictEqual([r.status, r.body.auth], [403, 'consent'], action + ' dopo il ritiro');
    }
    assert.strictEqual(doc('log:anna').data.dailyLogs.length, 1, 'quello che era già stato registrato resta al coach, nulla di nuovo entra');
    await raw(TOKEN_ANNA, 'withdraw', undefined, session);
    assert.strictEqual(consentOf('anna').history.length, 2, 'ritirare due volte non aggiunge nulla');
    assert.strictEqual((await raw(TOKEN_BRUNO, 'get', undefined, await enter(TOKEN_BRUNO))).status, 200, 'gli altri clienti non sono toccati');

    r = await raw(TOKEN_ANNA, 'consent', agree, session);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([consentOf('anna').withdrawn_at, consentOf('anna').history.map(e => e.event)], [null, ['dato', 'ritirato', 'dato']]);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
    // senza una riga non c'è nulla da ritirare (e non se ne crea una)
    db.coaching_client_consent = db.coaching_client_consent.filter(row => row.client_id !== 'bruno');
    assert.strictEqual((await raw(TOKEN_BRUNO, 'withdraw', undefined, await enter(TOKEN_BRUNO))).status, 200);
    assert.ok(!consentOf('bruno'));
    // la storia non cresce all'infinito
    for (let i = 0; i < 25; i++) { await raw(TOKEN_ANNA, 'withdraw', undefined, session); await raw(TOKEN_ANNA, 'consent', agree, session); }
    assert.ok(consentOf('anna').history.length <= consentLib.MAX_HISTORY, 'al massimo ' + consentLib.MAX_HISTORY + ' passaggi');
    assert.strictEqual(consentOf('anna').history.at(-1).event, 'dato');
  });

  await test('consenso: chi aveva accettato un testo vecchio deve rileggere quello nuovo', async () => {
    db.coaching_client_consent = [consentRow(TRAINER, 'anna', { version: '2025-01-01', history: [{ event: 'dato', version: '2025-01-01', at: '2025-01-02T10:00:00+00:00' }] })];
    const session = await enter(TOKEN_ANNA);
    let r = await raw(TOKEN_ANNA, 'get', undefined, session);
    assert.deepStrictEqual([r.status, r.body.auth, r.body.consent.version], [403, 'consent', consentLib.CONSENT_VERSION]);
    r = await raw(TOKEN_ANNA, 'consent', agree, session);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(consentOf('anna').history.map(e => [e.event, e.version]), [['dato', '2025-01-01'], ['dato', consentLib.CONSENT_VERSION]], 'resta scritto anche il consenso alla versione di prima');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
  });

  await test('consenso: password nuova o accesso tolto non lo cancellano; eliminando il cliente sparisce', async () => {
    db.coaching_client_consent.push(consentRow(OTHER, 'anna'), consentRow(OTHER, 'carla'));
    await coach('login-trainer', 'reset', 'anna');
    assert.ok(consentOf('anna'), 'una nuova password non tocca il consenso');
    await coach('login-trainer', 'revoke', 'anna');
    assert.ok(!accessOf('anna') && consentOf('anna'), 'tolto l\'accesso, la prova del consenso resta finché restano i dati');
    // il trainer elimina il cliente dalla sezione: via accesso e consenso, solo i suoi
    for (const login of ['', 'login-falso']) assert.strictEqual((await coach(login, 'forget', 'bruno')).status, 401);
    assert.strictEqual((await coach('login-altro', 'forget', 'bruno')).status, 403, 'chi non ha la sezione non elimina nulla');
    assert.ok(accessOf('bruno') && consentOf('bruno'));
    // con le sue foto dei check-in, comprese quelle rimaste senza check-in
    files[`${TRAINER}/bruno/fotobbbb1-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/bruno/fotobbbb1-thumb`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/bruno/orfana0001-full`] = { type: 'image/jpeg', bytes: JPEG };
    files[`${TRAINER}/brunone/fotocccc1-full`] = { type: 'image/webp', bytes: WEBP };   // un altro cliente con il nome simile
    files[`${TRAINER}/anna/fotoaaaa1-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${OTHER}/bruno/fotodddd1-full`] = { type: 'image/webp', bytes: WEBP };       // stesso id, altro trainer
    // nell'app del trainer il cliente è già stato tolto dall'elenco della sezione
    unlist('bruno');
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'bruno')).body, { ok: true });
    assert.ok(!accessOf('bruno') && !consentOf('bruno'));
    assert.deepStrictEqual(Object.keys(files).sort(), [`${OTHER}/bruno/fotodddd1-full`, `${TRAINER}/anna/fotoaaaa1-full`, `${TRAINER}/brunone/fotocccc1-full`].sort(), 'spariscono solo le foto di quel cliente di quel trainer');
    // un id che non può essere una cartella non fa cercare né togliere nulla: né se non è tra
    // quelli da eliminare (non si tocca proprio nulla)…
    calls = [];
    const odd = ['..', '.', 'a/b', '../' + OTHER, 'x\\y'];
    for (const strano of odd) {
      const r = await coach('login-trainer', 'forget', strano);
      assert.deepStrictEqual([r.status, r.body.pending], [409, false], strano);
    }
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
    // …né se l'elenco lo indica come da eliminare
    odd.forEach(unlist);
    for (const strano of odd) assert.strictEqual((await coach('login-trainer', 'forget', strano)).status, 200, strano);
    assert.ok(!calls.some(c => c.includes('foto')), 'nessuna richiesta all\'archivio delle foto per un id strano');
    assert.strictEqual(Object.keys(files).length, 3);
    unlist('anna');
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'anna')).body, { ok: true });
    assert.ok(!consentOf('anna'));
    assert.ok(accessOf('dario') && consentOf('dario'), 'gli altri clienti restano');
    assert.strictEqual(db.coaching_client_consent.filter(row => row.user_id === OTHER).length, 2, 'i consensi raccolti da un altro trainer non si toccano, nemmeno con lo stesso id cliente');
    assert.strictEqual((await coach('login-trainer', 'forget', '')).status, 400);
  });

  await test('trainer: vede per ogni cliente se il consenso c\'è, manca o è stato ritirato', async () => {
    consentOf('bruno').withdrawn_at = '2026-11-28T08:00:00+00:00';
    consentOf('bruno').history.push({ event: 'ritirato', version: consentLib.CONSENT_VERSION, at: '2026-11-28T08:00:00+00:00' });
    db.coaching_client_consent = db.coaching_client_consent.filter(row => row.client_id !== 'dario');
    db.coaching_client_consent.push(consentRow(OTHER, 'dario'));
    const r = await coach('login-trainer', 'list');
    const of = id => r.body.access.find(a => a.clientId === id).consent;
    assert.deepStrictEqual([of('anna').current, of('anna').givenAt, of('anna').withdrawnAt], [true, '2026-11-20T09:00:00+00:00', null]);
    assert.deepStrictEqual([of('bruno').current, of('bruno').withdrawnAt, of('bruno').history.map(e => e.event)], [false, '2026-11-28T08:00:00+00:00', ['dato', 'ritirato']]);
    assert.strictEqual(of('dario'), null, 'non ancora dato (quello raccolto da un altro trainer non conta)');
    // un consenso a una versione vecchia non risulta valido
    consentOf('anna').version = '2025-01-01';
    assert.strictEqual((await coach('login-trainer', 'list')).body.access.find(a => a.clientId === 'anna').consent.current, false);
  });

  await test('consenso: il testo si adatta al coach e non lascia vuoti', async () => {
    const text = terms => JSON.stringify(terms);
    for (const coachInfo of [undefined, null, {}, { name: 42, brand: null }, { name: '', brand: '', email: '' }]) {
      const terms = consentLib.consentTerms(coachInfo);
      assert.ok(terms.points[0].text.startsWith('Il tuo coach ti segue'), 'senza nome: ' + terms.points[0].text);
      assert.ok(!/\bundefined\b|\bnull\b|\(\)|  /.test(text(terms)), 'nessun vuoto nel testo');
      assert.ok(terms.points[0].text.includes('rivolgerti direttamente al tuo coach'));
    }
    assert.ok(consentLib.consentTerms({ brand: 'FitFlow' }).points[0].text.startsWith('Il tuo coach ti segue'), 'il solo nome dello studio (di partenza quello della piattaforma) non firma il testo');
    assert.ok(consentLib.consentTerms({ name: 'Coach Prova', brand: 'Studio X' }).points[0].text.startsWith('Coach Prova (Studio X), il tuo coach, ti segue'));
    assert.ok(consentLib.consentTerms({ name: 'Coach Prova', brand: 'Coach Prova' }).points[0].text.startsWith('Coach Prova, il tuo coach, ti segue'), 'nome e marchio uguali non si ripetono');
    const long = consentLib.consentTerms({ name: 'Nome\n\ncon   a capo ' + 'x'.repeat(500), email: 'a@esempio.test' });
    assert.ok(!long.points[0].text.includes('\n') && long.points[0].text.length < 500, 'nomi strani non rompono il testo');
    assert.ok(long.points[0].text.includes('scrivere a a@esempio.test'));
    assert.match(consentLib.CONSENT_VERSION, /^\d{4}-\d{2}-\d{2}/);
  });

  // ── Copia dei dati del trainer ──
  const withPhotos = () => {
    files[`${TRAINER}/anna/fotoaaaa1-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/anna/fotoaaaa1-thumb`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/bruno/fotobbbb2-full`] = { type: 'image/jpeg', bytes: JPEG };
    files[`${OTHER}/carla/fotocccc3-full`] = { type: 'image/webp', bytes: WEBP };
    db.coaching_docs.push({ user_id: OTHER, doc: 'base', updated_at: stampNow(), data: { state: { coach: { name: 'ALTRO TRAINER' } } } });
    db.coaching_client_access.push(accessRow(OTHER, 'carla'));
  };

  await test('copia dei dati: elenco di documenti, accessi e foto del trainer che chiama', async () => {
    withPhotos();
    const r = await exportCall('login-trainer', { action: 'export' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.used, true);
    assert.deepStrictEqual(r.body.docs, ['base', 'client:anna', 'client:bruno', 'log:bruno']);
    assert.deepStrictEqual(r.body.access.map(a => a.clientId), ['anna', 'bruno', 'dario']);
    assert.deepStrictEqual(r.body.consents.map(c => [c.clientId, c.current, c.givenAt]), ['anna', 'bruno', 'dario'].map(id => [id, true, '2026-11-20T09:00:00+00:00']), 'la prova del consenso fa parte dei dati');
    assert.deepStrictEqual(r.body.photos, [
      { path: 'anna/fotoaaaa1-full', size: WEBP.length, type: 'image/webp' },
      { path: 'anna/fotoaaaa1-thumb', size: WEBP.length, type: 'image/webp' },
      { path: 'bruno/fotobbbb2-full', size: JPEG.length, type: 'image/jpeg' }
    ]);
    assert.ok(!r.raw.includes(HASH) && !r.raw.includes(SALT) && !r.raw.includes('sessions'), 'mai impronte né sessioni');
    assert.ok(!r.raw.includes('carla') && !r.raw.includes(OTHER), 'nulla di un altro trainer');
    assert.ok(calls.filter(c => c.startsWith('elenco foto')).every(c => c.startsWith(`elenco foto ${TRAINER}`)), 'si elenca solo la propria cartella');
  });

  await test('copia dei dati: ogni documento per intero, solo se è suo', async () => {
    withPhotos();
    let r = await exportCall('login-trainer', { action: 'export_doc', doc: 'client:anna' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.doc, 'client:anna');
    assert.deepStrictEqual(r.body.data, doc('client:anna').data, 'tutto il documento: sono i suoi dati, comprese note e bozze');
    assert.ok(r.body.updatedAt);
    r = await exportCall('login-trainer', { action: 'export_doc', doc: 'log:bruno' });
    assert.strictEqual(r.body.data.dailyLogs[0].weight, 80);
    assert.strictEqual((await exportCall('login-trainer', { action: 'export_doc', doc: 'client:inesistente' })).status, 404);
    for (const bad of [undefined, '', 42, 'x'.repeat(201)]) {
      assert.strictEqual((await exportCall('login-trainer', { action: 'export_doc', doc: bad })).status, 400, 'documento non valido: ' + bad);
    }
    // l'altro trainer ha un documento con lo stesso nome: ognuno legge il proprio
    r = await exportCall('login-altro', { action: 'export_doc', doc: 'base' });
    assert.strictEqual(r.body.data.state.coach.name, 'ALTRO TRAINER');
    assert.strictEqual((await exportCall('login-altro', { action: 'export_doc', doc: 'client:anna' })).status, 404, 'i documenti di un altro trainer non esistono');
  });

  await test('copia dei dati: le foto si leggono solo dalla propria cartella', async () => {
    withPhotos();
    let r = await exportCall('login-trainer', { action: 'export_photo', path: 'anna/fotoaaaa1-full' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.body.type, r.body.data], ['image/webp', b64(WEBP)]);
    r = await exportCall('login-trainer', { action: 'export_photo', path: 'bruno/fotobbbb2-full' });
    assert.deepStrictEqual([r.body.type, r.body.data], ['image/jpeg', b64(JPEG)]);
    calls = [];
    for (const bad of [undefined, '', 7, `../${OTHER}/carla/fotocccc3-full`, 'anna/../../x', '/anna/fotoaaaa1-full', 'anna//fotoaaaa1-full', 'anna\\fotoaaaa1-full', './anna/fotoaaaa1-full', 'a/b/c/d/e/f']) {
      assert.strictEqual((await exportCall('login-trainer', { action: 'export_photo', path: bad })).status, 404, 'percorso rifiutato: ' + bad);
    }
    assert.ok(!calls.some(c => c.includes('foto')), 'un percorso non valido non arriva nemmeno all\'archivio');
    // il percorso di un altro trainer viene cercato dentro la PROPRIA cartella: non c'è
    r = await exportCall('login-trainer', { action: 'export_photo', path: `${OTHER}/carla/fotocccc3-full` });
    assert.strictEqual(r.status, 404);
    assert.deepStrictEqual(calls.filter(c => c.includes('foto')), [`GET foto ${TRAINER}/${OTHER}/carla/fotocccc3-full`]);
    assert.strictEqual((await exportCall('login-trainer', { action: 'export_photo', path: 'anna/mai-esistita-full' })).status, 404);
  });

  await test('copia dei dati: vale anche con la sezione disattivata, mai senza login', async () => {
    withPhotos();
    // l'altro trainer non ha la sezione attiva, ma i dati che ha lì restano suoi
    let r = await exportCall('login-altro', { action: 'export' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.body.used, r.body.docs, r.body.access.map(a => a.clientId), r.body.photos.map(f => f.path)], [true, ['base'], ['carla'], ['carla/fotocccc3-full']]);
    assert.ok(!r.raw.includes('anna') && !r.raw.includes('bruno'));
    assert.strictEqual((await exportCall('login-altro', { action: 'export_photo', path: 'carla/fotocccc3-full' })).status, 200);
    assert.strictEqual((await exportCall('login-altro', { action: 'list' })).status, 403, 'il resto resta chiuso a chi non ha la sezione');
    for (const action of ['export', 'export_doc', 'export_photo']) {
      assert.strictEqual((await exportCall('', { action, doc: 'base', path: 'anna/fotoaaaa1-full' })).status, 401, action + ' senza login');
      assert.strictEqual((await exportCall('login-falso', { action, doc: 'base', path: 'anna/fotoaaaa1-full' })).status, 401);
    }
  });

  await test('copia dei dati: chi non ha nulla nella sezione, e sezione non installata', async () => {
    db.coaching_docs = db.coaching_docs.filter(row => row.user_id !== TRAINER);
    db.coaching_client_access = [];
    db.coaching_client_consent = [];
    let r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual(r.body, { used: false, docs: [], access: [], consents: [], photos: [] });
    delete db.coaching_docs;
    r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual([r.status, r.body], [200, { used: false }], 'tabelle assenti: nessun errore, nulla da copiare');
    assert.strictEqual((await exportCall('login-trainer', { action: 'export_doc', doc: 'base' })).status, 404);
  });

  await test('copia dei dati: oltre il tetto di righe per richiesta arrivano tutte lo stesso', async () => {
    maxRows = 2;
    const r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual(r.body.docs, ['base', 'client:anna', 'client:bruno', 'log:bruno']);
    assert.deepStrictEqual(r.body.access.map(a => a.clientId), ['anna', 'bruno', 'dario']);
    assert.deepStrictEqual((await coach('login-trainer', 'list')).body.access.map(a => a.clientId), ['anna', 'bruno', 'dario'], 'anche l\'elenco degli accessi nella scheda dei clienti');
  });

  // ══ Richieste arrivate insieme, guasti dell'archivio, eliminazioni ══════════════

  // ── Password: il blocco regge anche se i tentativi arrivano insieme ──
  const loginWrite = ({ parsed, method, opts }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'PATCH' && String(opts.body).includes('last_login_at');
  const AGAIN = { error: 'Riprova tra un momento.', retry: true };

  await test('ingresso: tante password provate insieme contano una per una, e dopo cinque scatta il blocco', async () => {
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => raw(TOKEN_ANNA, 'login', { password: 'sbagliata-' + i })));
    assert.strictEqual(burst.filter(r => r.status === 401).length, 1, 'di trenta arrivate insieme, una sola password è stata guardata');
    const sentBack = burst.filter(r => r.status !== 401);
    assert.strictEqual(sentBack.length, 29);
    for (const r of sentBack) assert.deepStrictEqual([r.status, r.body], [409, AGAIN], 'alle altre si dice «riprova», non «bloccato»: non è stato fatto nulla');
    assert.strictEqual(accessOf('anna').failed_count, 1, 'ogni password guardata è stata contata');

    let looked = 1;
    for (let round = 0; round < 8; round++) {
      const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => raw(TOKEN_ANNA, 'login', { password: `no-${round}-${i}` })));
      looked += rs.filter(r => r.status === 401).length;
      assert.ok(rs.every(r => [401, 409, 429].includes(r.status)));
    }
    assert.strictEqual(looked, 5, 'in tutto cinque password guardate, come prevede il blocco');
    assert.strictEqual(accessOf('anna').failed_count, 5);
    const locked = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.deepStrictEqual([locked.status, locked.body.auth], [429, 'locked']);

    // scaduto il blocco, un'altra raffica vale un tentativo solo (e l'attesa si allunga)
    accessOf('anna').locked_until = new Date(Date.now() - 1000).toISOString();
    const after = await Promise.all(Array.from({ length: 20 }, (_, i) => raw(TOKEN_ANNA, 'login', { password: 'poi-' + i })));
    assert.strictEqual(after.filter(r => r.status === 401).length, 1);
    assert.strictEqual(accessOf('anna').failed_count, 6);
    assert.ok(Date.parse(accessOf('anna').locked_until) > Date.now() + 9 * 60000, 'sesto errore: dieci minuti');
    assert.strictEqual(accessOf('bruno').failed_count, 0);
  });

  await test('ingresso: la password giusta in mezzo a una raffica non entra di straforo', async () => {
    accessOf('anna').failed_count = 4;
    const mix = await Promise.all(Array.from({ length: 20 }, (_, i) => raw(TOKEN_ANNA, 'login', { password: i === 12 ? PASSWORD : 'no-' + i })));
    assert.strictEqual(mix.filter(r => r.status === 200).length, 0, 'è arrivata dopo un\'altra: non è stata nemmeno guardata');
    assert.strictEqual(mix.filter(r => r.status === 401).length, 1);
    assert.deepStrictEqual([mix[12].status, mix[12].body], [409, AGAIN]);
    assert.ok(Date.parse(accessOf('anna').locked_until) > Date.now(), 'il quinto errore ha fatto scattare il blocco');
    assert.deepStrictEqual(accessOf('anna').sessions, []);
  });

  await test('ingresso: due dispositivi dello stesso cliente che entrano insieme non si perdono', async () => {
    const [first, second] = await Promise.all([raw(TOKEN_ANNA, 'login', { password: PASSWORD }), raw(TOKEN_ANNA, 'login', { password: PASSWORD })]);
    assert.strictEqual(first.status, 200);
    assert.deepStrictEqual([second.status, second.body], [409, AGAIN], 'il secondo riprova: non gli si dice «password sbagliata» né «bloccato»');
    const retried = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(retried.status, 200);
    assert.strictEqual(accessOf('anna').sessions.length, 2, 'tutte e due le sessioni sono rimaste');
    for (const session of [first.body.session, retried.body.session]) assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
    assert.strictEqual(accessOf('anna').failed_count, 0);
  });

  await test('una scrittura in ritardo non rimette al loro posto le sessioni tolte da un rinnovo o da un cambio di password', async () => {
    // un ingresso ha già verificato la password e sta per aprire la sessione…
    let held = hold(loginWrite);
    let inFlight = raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    await held.arrived;
    // …e in quel momento il trainer rinnova la password del cliente
    assert.strictEqual((await coach('login-trainer', 'reset', 'anna')).status, 200);
    held.release();
    let late = await inFlight;
    intercept = null;
    assert.deepStrictEqual([late.status, late.body], [409, AGAIN], 'l\'ingresso con la password di prima non apre nessuna sessione');
    assert.deepStrictEqual([accessOf('anna').sessions, accessOf('anna').must_change], [[], true], 'dopo il rinnovo non è collegato nessuno');
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 401, 'e la password di prima non vale più');

    // lo stesso quando è il cliente a cambiare password da un altro dispositivo
    reset();
    const mine = await enter(TOKEN_ANNA);
    held = hold(loginWrite);
    inFlight = raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    await held.arrived;
    const changed = await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: PASSWORD }, mine);
    assert.strictEqual(changed.status, 200);
    held.release();
    late = await inFlight;
    intercept = null;
    assert.strictEqual(late.status, 409);
    assert.strictEqual(accessOf('anna').sessions.length, 1, 'resta solo la sessione di chi ha cambiato la password');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, changed.body.session)).status, 200);

    // un cambio di password arrivato dopo un rinnovo del trainer non lo annulla
    reset();
    const before = await enter(TOKEN_ANNA);
    held = hold(({ parsed, method, opts }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'PATCH' && String(opts.body).includes('"salt"'));
    inFlight = raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: PASSWORD }, before);
    await held.arrived;
    intercept = null;
    const renewed = await coach('login-trainer', 'reset', 'anna');
    assert.strictEqual(renewed.status, 200);
    held.release();
    late = await inFlight;
    assert.deepStrictEqual([late.status, late.body], [409, AGAIN]);
    assert.deepStrictEqual([accessOf('anna').sessions, accessOf('anna').must_change], [[], true], 'vale il rinnovo del trainer');
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: 'una-password-nuova-1' })).status, 401);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: renewed.body.password })).body.mustChange, true);
  });

  await test('ingresso: se intanto la riga cambia per altro (un\'uscita), si riparte da com\'è adesso', async () => {
    const phone = await enter(TOKEN_ANNA);
    const held = hold(loginWrite);
    const inFlight = raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    await held.arrived;
    intercept = null;
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'logout', undefined, phone)).body, { ok: true });
    held.release();
    const done = await inFlight;
    assert.strictEqual(done.status, 200, 'la password è la stessa: l\'ingresso riesce');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, done.body.session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, phone)).status, 401, 'la sessione chiusa nel frattempo non è tornata');
    assert.strictEqual(accessOf('anna').sessions.length, 1);
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'logout', undefined, done.body.session)).body, { ok: true });
    assert.strictEqual((await raw(TOKEN_ANNA, 'logout', undefined, done.body.session)).status, 401, 'una sessione chiusa non serve più nemmeno per uscire');

    // al contrario: un'uscita ferma a metà non butta fuori chi entra nel frattempo da un altro dispositivo
    reset();
    const tablet = await enter(TOKEN_ANNA);
    const leaving = hold(({ parsed, method, opts }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'PATCH' && String(opts.body).startsWith('{"sessions"'));
    const out = raw(TOKEN_ANNA, 'logout', undefined, tablet);
    await leaving.arrived;
    intercept = null;
    const other = await enter(TOKEN_ANNA);
    leaving.release();
    assert.deepStrictEqual((await out).body, { ok: true });
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, tablet)).status, 401, 'chi è uscito è fuori');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, other)).status, 200, 'chi è entrato nel frattempo resta dentro');
  });

  await test('nessuna modifica «alla cieca»: accessi e diari si riscrivono solo se sono ancora quelli letti', async () => {
    // un giro completo: ingresso sbagliato e giusto, foto, salvataggio, cambio password, uscita, rinnovo del trainer, check-in eliminato
    await raw(TOKEN_ANNA, 'login', { password: 'sbagliata' });
    const session = (await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.session;
    assert.strictEqual((await raw(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) }, session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'save', { checkins: [{ id: 'chk-giro-01', date: '2026-11-30', weight: 60, photos: { fronte: FOTO } }] }, session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }, session)).status, 200);
    await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: 'non-la-so' }, session);
    const changed = await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: PASSWORD }, session);
    assert.strictEqual(changed.status, 200);
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'logout', undefined, changed.body.session)).body, { ok: true });
    assert.strictEqual((await coach('login-trainer', 'reset', 'anna')).status, 200);
    assert.deepStrictEqual((await trainerCall('login-trainer', { action: 'delete_checkin', clientId: 'anna', checkinId: 'chk-giro-01' })).body, { ok: true });
    assert.ok(calls.filter(c => c === 'PATCH coaching_client_access').length >= 8 && calls.includes('PATCH coaching_docs'), 'le modifiche ci sono state');
    assert.deepStrictEqual(blindWrites, [], 'ogni modifica diceva quale versione della riga aveva letto');
  });

  await test('il blocco regge anche se l\'archivio non cambiasse da sé la versione della riga a ogni modifica', async () => {
    // Il controllo «solo se la riga è ancora quella letta» guarda updated_at, che l'archivio riscrive
    // a ogni modifica. Se quell'automatismo mancasse, il controllo sarebbe sempre vero senza che
    // nessuno se ne accorga: per questo le funzioni mandano loro stesse una versione nuova.
    selfStamping = false;
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => raw(TOKEN_ANNA, 'login', { password: 'sbagliata-' + i })));
    assert.deepStrictEqual([burst.filter(r => r.status === 401).length, burst.filter(r => r.status === 409).length], [1, 29]);
    assert.strictEqual(accessOf('anna').failed_count, 1);
    const [first, second] = await Promise.all([raw(TOKEN_ANNA, 'login', { password: PASSWORD }), raw(TOKEN_ANNA, 'login', { password: PASSWORD })]);
    assert.deepStrictEqual([first.status, second.status], [200, 409]);
    // lo stesso per il diario: due salvataggi insieme non si cancellano a vicenda
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const saves = await Promise.all(['2026-11-25', '2026-11-26', '2026-11-27'].map(date => call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date, weight: 80, meals: [] }] })));
    assert.ok(saves.every(r => r.status === 200));
    assert.deepStrictEqual(doc('log:bruno').data.dailyLogs.map(d => d.date).sort(), ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-29']);
  });

  await test('cambio password: la password attuale non si può provare all\'infinito', async () => {
    let session = await enter(TOKEN_ANNA);
    for (let n = 1; n <= 5; n++) {
      const r = await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: 'tentativo-' + n }, session);
      assert.deepStrictEqual([r.status, r.body], [401, { error: 'La password attuale non è corretta.', auth: 'wrong', left: 5 - n }]);
    }
    assert.strictEqual(accessOf('anna').failed_count, 5, 'gli errori contano come quelli dell\'ingresso');
    // bloccato: nemmeno quella giusta passa, né qui né all'ingresso
    let r = await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: PASSWORD }, session);
    assert.deepStrictEqual([r.status, r.body.auth], [429, 'locked']);
    assert.ok(r.body.retryAfter > 0 && r.body.retryAfter <= 300);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.auth, 'locked');
    assert.strictEqual(accessOf('anna').hash, HASH, 'la password non è cambiata');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200, 'chi è già dentro continua a usare il portale');
    // passato il blocco, quella giusta funziona e il conto si azzera
    accessOf('anna').locked_until = new Date(Date.now() - 1000).toISOString();
    r = await raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: PASSWORD }, session);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([accessOf('anna').failed_count, accessOf('anna').locked_until], [0, null]);

    // tentativi arrivati insieme: ne passa uno
    reset();
    session = await enter(TOKEN_ANNA);
    const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => raw(TOKEN_ANNA, 'set_password', { password: 'una-password-nuova-1', current: 'prova-' + i }, session)));
    assert.deepStrictEqual([burst.filter(x => x.status === 401).length, burst.filter(x => x.status === 409).length], [1, 11]);
    assert.strictEqual(accessOf('anna').failed_count, 1);
    // password nuova uguale a quella attuale: rifiutata, ma quella attuale era giusta e non resta contata come errore
    r = await raw(TOKEN_ANNA, 'set_password', { password: PASSWORD, current: PASSWORD }, session);
    assert.deepStrictEqual([r.status, r.body.auth], [400, 'weak']);
    assert.strictEqual(accessOf('anna').failed_count, 0);
    assert.strictEqual(accessOf('anna').hash, HASH);
    // con la password temporanea non c'è nessuna «attuale» da indovinare: il blocco non riguarda quel passaggio
    Object.assign(accessOf('bruno'), { must_change: true });
    const limited = (await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).body.session;
    Object.assign(accessOf('bruno'), { failed_count: 7, locked_until: new Date(Date.now() + 600000).toISOString() });
    assert.strictEqual((await raw(TOKEN_BRUNO, 'set_password', { password: 'la-mia-password-nuova' }, limited)).status, 200);
  });

  // ── Foto: tetto del giorno, caricamenti insieme, guasti ──
  await test('foto: un caricamento non riuscito non consuma il tetto del giorno', async () => {
    const photo = { id: FOTO, size: 'full', data: b64(WEBP) };
    const upload = ({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'POST';
    intercept = request => (upload(request) ? res(500, { message: 'guasto simulato' }) : null);
    for (let i = 1; i <= 55; i++) assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', photo)).status, 500, 'tentativo ' + i);
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 0 }, 'nessuna foto contata, e nessun turno rimasto appeso');
    assert.deepStrictEqual(files, {});
    intercept = null;
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', photo)).body, { ok: true }, 'tornato l\'archivio, la foto si carica');
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 1 }, 'si conta solo la foto che Storage ha accettato');
    // lo stesso se la rete cade a metà, o se Storage rifiuta il file o chiede di rallentare. La
    // risposta è sempre «errore del server», mai «foto non valida» o «troppo grande»: per il
    // portale quelle due vogliono dire che il file non verrà mai accettato
    for (const broken of [
      () => { throw new TypeError('fetch failed'); }, () => res(400, { statusCode: '415', error: 'invalid_mime_type' }),
      () => res(413, { statusCode: '413', error: 'Payload too large' }), () => res(429, { statusCode: '429', error: 'Too many requests' }),
      () => res(503, { code: 'SlowDown' }), () => res(404, { statusCode: '404', error: 'Bucket not found' })
    ]) {
      intercept = request => (upload(request) ? broken() : null);
      const r = await call(TOKEN_ANNA, 'photo_put', { ...photo, size: 'thumb' });
      assert.deepStrictEqual([r.status, r.body], [500, { error: 'Errore del server' }]);
    }
    intercept = null;
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 1 });
  });

  await test('foto: tanti caricamenti insieme non superano il tetto', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `33333333-aaaa-4bbb-8ccc-0000000000${String(i).padStart(2, '0')}`);
    const send = id => call(TOKEN_ANNA, 'photo_put', { id, size: 'full', data: b64(WEBP) });
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    accessOf('anna').usage = { day: todayUtc(), photos: 47 };
    const burst = await Promise.all(ids.map(send));
    assert.strictEqual(burst.filter(r => r.status === 200).length, 1, 'restava posto per una foto: ne passa una');
    for (const r of burst.filter(x => x.status !== 200)) assert.deepStrictEqual([r.status, r.body], [409, AGAIN], 'le altre vanno rimandate: non è stato caricato nulla');
    assert.strictEqual(Object.keys(files).length, 1, 'in archivio è arrivata una foto sola');
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 48 });
    assert.strictEqual((await send(ids[5])).status, 429);
    assert.strictEqual(Object.keys(files).length, 1);

    // partendo da zero: ogni foto arrivata in archivio è stata contata
    reset();
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    for (let round = 0; round < 3; round++) await Promise.all(ids.slice(round).map(send));   // ogni volta passa la prima della raffica
    assert.strictEqual(Object.keys(files).length, 3);
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 3 });
    // una dopo l'altra, come fa il portale, passano tutte
    for (const id of ids) assert.strictEqual((await send(id)).status, 200);
    assert.strictEqual(Object.keys(files).length, 20);
    assert.strictEqual(accessOf('anna').usage.photos, 23);
  });

  await test('foto: una alla volta per cliente, e un turno rimasto appeso scade da solo', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'POST');
    const first = call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) });
    await held.arrived;
    intercept = null;
    const second = await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(JPEG) });
    assert.deepStrictEqual([second.status, second.body], [409, { ...AGAIN, retryAfter: 2 }], 'mentre una foto è in viaggio, l\'altra aspetta');
    assert.deepStrictEqual(files, {});
    assert.strictEqual((await call(TOKEN_BRUNO, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 200, 'gli altri clienti non aspettano');
    held.release();
    assert.strictEqual((await first).status, 200);
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(JPEG) })).status, 200, 'finita la prima, la seconda passa');
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 2 });
    // la funzione si è interrotta a metà di un caricamento: il turno vale al massimo mezzo minuto
    accessOf('anna').usage = { day: todayUtc(), photos: 2, busy: Date.now() + 20000 };
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 409);
    accessOf('anna').usage = { day: todayUtc(), photos: 2, busy: Date.now() - 1000 };
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 200);
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 3 });
    // mentre la foto è in viaggio il cliente entra da un altro dispositivo: la foto si conta lo stesso
    // e il nuovo ingresso resta valido (il conto riparte dalla riga com'è adesso)
    const slow = hold(({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'POST');
    const sending = call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(JPEG) });
    await slow.arrived;
    intercept = null;
    const tablet = await enter(TOKEN_ANNA);
    slow.release();
    assert.strictEqual((await sending).status, 200);
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 4 });
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, tablet)).status, 200);
  });

  await test('foto: valgono solo le due misure previste, non i nomi che ogni oggetto ha già di suo', async () => {
    const heavy = Buffer.concat([WEBP, Buffer.alloc(300 * 1024)]);   // troppo per una miniatura
    for (const size of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', ['full'], { thumb: 1 }, 0, null]) {
      assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size, data: b64(heavy) })).status, 400, 'misura rifiutata: ' + JSON.stringify(size));
      assert.strictEqual((await call(TOKEN_ANNA, 'photo_get', { id: FOTO, size })).status, 400, 'anche in lettura: ' + JSON.stringify(size));
    }
    assert.deepStrictEqual(files, {});
    assert.ok(!calls.some(c => c.includes(' foto ')), 'nessuna richiesta all\'archivio delle foto');
  });

  // ── Richieste scritte male ──
  await test('una richiesta che non è un oggetto viene rifiutata, senza errori del server', async () => {
    for (const body of ['null', '[]', '42', '"testo"', 'true', '{non è json', '']) {
      const r = await handler({ httpMethod: 'POST', headers: {}, body });
      assert.deepStrictEqual([r.statusCode, JSON.parse(r.body)], [404, { error: 'Link non valido o scaduto' }], 'portale: ' + body);
      const a = await accessHandler({ httpMethod: 'POST', headers: { authorization: 'Bearer login-trainer' }, body });
      assert.deepStrictEqual([a.statusCode, JSON.parse(a.body)], [400, { error: 'Azione non riconosciuta' }], 'trainer: ' + body);
    }
  });

  await test('un id cliente che non può essere il nome di una cartella non apre nulla', async () => {
    const odd = ['..', '.', 'a/b', 'a\\b'];
    const tokenOf = at => `tokenstrano00000000${at}`;
    odd.forEach((id, at) => {
      db.client_portal_links.push({ token: tokenOf(at), user_id: TRAINER });
      db.user_app_state[0].app_data.clients.push({ id, shareToken: tokenOf(at) });
      db.coaching_client_access.push(accessRow(TRAINER, id));
      db.coaching_client_consent.push(consentRow(TRAINER, id));
      db.coaching_docs.push({ user_id: TRAINER, doc: `client:${id}`, updated_at: stampNow(), data: { client: { id, firstName: 'Strano' }, published: [{ id: 'p-' + at, clientId: id }], reviews: [], checkins: [] } });
    });
    for (let at = 0; at < odd.length; at++) {
      for (const [action, payload] of [['login', { password: PASSWORD }], ['status'], ['get'], ['photo_put', { id: FOTO, size: 'full', data: b64(WEBP) }]]) {
        const r = await raw(tokenOf(at), action, payload);
        assert.deepStrictEqual([r.status, r.body], [404, { error: 'Link non valido o scaduto' }], `${action} con id ${odd[at]}`);
      }
    }
    assert.deepStrictEqual(files, {}, 'nessuna foto fuori dalla cartella del cliente');
    assert.ok(odd.every(id => accessOf(id).sessions.length === 0));
    // e il trainer non può creare né rinnovare un accesso per un id così
    for (const id of odd) {
      assert.strictEqual((await coach('login-trainer', 'reset', id)).status, 404, 'reset: ' + id);
      db.coaching_client_access = db.coaching_client_access.filter(row => row.client_id !== id);
      assert.strictEqual((await coach('login-trainer', 'create', id)).status, 404, 'create: ' + id);
      assert.ok(!accessOf(id));
    }
  });

  // ── Quello che registra il cliente ──
  await test('save: un testo tagliato a metà di un\'emoji o con caratteri non ammessi non blocca il salvataggio', async () => {
    const notes = 'a'.repeat(1999) + '😀' + 'b'.repeat(20);   // l'emoji cade proprio sul taglio dei 2000 caratteri
    const note = 'c'.repeat(499) + '💪 fine';                  // …e qui su quello dei 500
    const r = await call(TOKEN_ANNA, 'save', {
      checkins: [{ id: 'chk-emoji-1', date: '2026-11-30', weight: 60, notes }],
      workoutLogs: [{ date: '2026-11-30', dayIndex: 0, dayName: 'Gambe\u0000 A', planId: 'p\u00001', updatedAt: '2026-11-30T10:00:00Z\u0000',
        exercises: [{ name: 'Squat \ud83d', note, sets: [] }] }]
    });
    assert.deepStrictEqual(r.body, { ok: true });
    const saved = doc('log:anna').data;
    const workout = saved.workoutLogs[0];
    for (const value of [saved.checkins[0].notes, workout.exercises[0].note, workout.exercises[0].name, workout.dayName, workout.planId, workout.updatedAt]) {
      assert.ok(value.isWellFormed() && !value.includes('\u0000'), 'testo che l\'archivio accetta: ' + JSON.stringify(value).slice(-24));
    }
    assert.strictEqual(saved.checkins[0].notes, 'a'.repeat(1999), 'la mezza emoji è stata tolta, il resto è rimasto');
    assert.strictEqual(workout.exercises[0].note, 'c'.repeat(499));
    assert.deepStrictEqual([workout.dayName, workout.planId], ['Gambe A', 'p1']);
    assert.ok(!Number.isNaN(Date.parse(workout.updatedAt)));
    // un'emoji intera, prima del taglio, resta com'è
    await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'chk-emoji-2', date: '2026-11-30', weight: 60, notes: 'tutto bene 😀' }] });
    assert.strictEqual(doc('log:anna').data.checkins[1].notes, 'tutto bene 😀');
    assert.strictEqual(_internal.cleanCheckin({ id: 'chk-emoji-3', date: '2026-11-30', notes: 'x'.repeat(1998) + '😀' }, 'anna').notes.length, 2000);
  });

  await test('save: un check-in del cliente non può prendere l\'identificativo di uno inserito dal coach', async () => {
    let r = await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'c-coach', date: '2026-11-30', weight: 59 }] });
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'Dati non validi' }]);
    r = await call(TOKEN_ANNA, 'save', {
      dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }],
      checkins: [{ id: 'chk-buono-01', date: '2026-11-30', weight: 59 }, { id: 'c-coach', date: '2026-11-30', weight: 59 }]
    });
    assert.strictEqual(r.status, 400);
    assert.ok(!doc('log:anna'), 'la richiesta è rifiutata per intero');
    // la copia «byClient» rimasta nella scheda è un check-in del cliente: quell'identificativo resta suo
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'c-doppio', date: '2026-11-12', weight: 60 }] })).body, { ok: true });
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'get')).body.checkins.map(c => c.id), ['c-coach', 'c-doppio'], 'nessun identificativo doppio');
  });

  await test('save: «archivio pieno» si misura in byte, e lo è anche quando lo dice l\'archivio', async () => {
    const none = { dailyLogs: [], workoutLogs: [], checkins: [] };
    const FULL = { error: 'Archivio del cliente pieno.', full: true };
    // lettere accentate: meno caratteri del tetto di prima (2,6 milioni), ma più byte di quanti ne accetta l'archivio
    const heavy = { checkins: [{ id: 'chk-pesante-1', clientId: 'anna', notes: 'é'.repeat(1_200_000) }] };
    assert.ok(JSON.stringify(heavy).length < 2.5 * 1024 * 1024 && Buffer.byteLength(JSON.stringify(heavy)) > 2_300_000);
    const out = _internal.applyChanges(heavy, none, 'anna');
    assert.deepStrictEqual([out.status, out.error, out.full, out.next], [413, FULL.error, true, undefined]);
    assert.ok(_internal.applyChanges({ checkins: [{ id: 'chk-leggero-1', clientId: 'anna', notes: 'é'.repeat(1_100_000) }] }, none, 'anna').next, 'sotto il tetto passa');
    assert.strictEqual(_internal.MAX_DOC_BYTES, 2_300_000);

    // troppe righe: stessa risposta, che il portale riconosce da «full»
    db.coaching_docs.push({ user_id: TRAINER, doc: 'log:anna', updated_at: stampNow(), data: {
      checkins: Array.from({ length: 300 }, (_, i) => ({ id: `chk-${String(i).padStart(6, '0')}`, clientId: 'anna', date: '2026-01-01' })), dailyLogs: [], workoutLogs: []
    } });
    let r = await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'chk-nuovo-01', date: '2026-11-30', weight: 60 }] });
    assert.deepStrictEqual([r.status, r.body], [413, FULL]);
    assert.strictEqual(doc('log:anna').data.checkins.length, 300);

    // l'archivio rifiuta il documento per il suo limite di peso: è «pieno», non un errore del server
    intercept = ({ parsed, method }) => (parsed.pathname.endsWith('/coaching_docs') && method !== 'GET'
      ? res(400, { code: '23514', details: null, hint: null, message: 'new row for relation "coaching_docs" violates check constraint "coaching_docs_size"' })
      : null);
    r = await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 80, meals: [] }] });
    assert.deepStrictEqual([r.status, r.body], [413, FULL], 'diario esistente');
    db.coaching_docs = db.coaching_docs.filter(row => row.doc !== 'log:bruno');
    r = await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 80, meals: [] }] });
    assert.deepStrictEqual([r.status, r.body], [413, FULL], 'primo salvataggio');
    // un altro rifiuto dell'archivio resta un errore
    intercept = ({ parsed, method }) => (parsed.pathname.endsWith('/coaching_docs') && method !== 'GET' ? res(400, { code: '22P02', message: 'altro' }) : null);
    assert.strictEqual((await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 80, meals: [] }] })).status, 500);
  });

  await test('save: tetto del giorno e scritture che si accavallano chiedono di riprovare, senza buttare nulla', async () => {
    db.coaching_docs.push({ user_id: TRAINER, doc: 'log:anna', updated_at: stampNow(), data: { meta: { day: todayUtc(), count: 1500 }, dailyLogs: [], workoutLogs: [], checkins: [] } });
    let r = await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] });
    assert.deepStrictEqual([r.status, r.body.error, r.body.retry], [429, 'Troppi salvataggi oggi. Riprova domani.', true]);
    assert.ok(Number.isInteger(r.body.retryAfter) && r.body.retryAfter > 0 && r.body.retryAfter <= 86400);
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['error', 'retry', 'retryAfter']);
    // il diario di Bruno cambia a ogni tentativo di scrittura: dopo qualche giro si chiede di riprovare
    intercept = ({ parsed, method }) => {
      if (parsed.pathname.endsWith('/coaching_docs') && method === 'PATCH') doc('log:bruno').updated_at = stampNow();
      return null;
    };
    r = await call(TOKEN_BRUNO, 'save', { dailyLogs: [{ date: '2026-11-30', weight: 80, meals: [] }] });
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [409, { error: 'Salvataggio non riuscito, riprova.', retry: true }]);
    assert.deepStrictEqual(doc('log:bruno').data.dailyLogs.map(d => d.date), ['2026-11-29'], 'non è stato scritto nulla');
  });

  // ── Guasti dell'archivio ──
  await test('un guasto momentaneo dell\'archivio non passa per «sezione spenta» o «accesso mai creato»', async () => {
    const session = await enter(TOKEN_ANNA);
    const down = table => ({ parsed, method }) => (parsed.pathname.endsWith('/' + table) && method === 'GET' ? res(503, { message: 'guasto simulato' }) : null);
    const ERROR = { error: 'Errore del server' };
    for (const table of ['coaching_access', 'coaching_client_access']) {
      intercept = down(table);
      for (const [action, payload] of [['get'], ['save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }], ['status'], ['login', { password: PASSWORD }]]) {
        const r = await raw(TOKEN_ANNA, action, payload, session);
        assert.deepStrictEqual([r.status, r.body], [500, ERROR], `${table} non risponde, ${action}: si riprova, non si dice «spenta» né «nessun accesso»`);
      }
      const listed = await coach('login-trainer', 'list');
      assert.deepStrictEqual([listed.status, listed.body], [500, ERROR], `${table} non risponde, elenco del trainer`);
    }
    intercept = down('coaching_client_access');
    assert.strictEqual((await coach('login-trainer', 'reset', 'anna')).status, 500, 'non «questo cliente non ha un accesso»');
    assert.strictEqual((await coach('login-trainer', 'create', 'anna')).status, 500);
    intercept = null;
    assert.strictEqual(accessOf('anna').hash, HASH);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200, 'passato il guasto, la sessione vale ancora');
    assert.ok(!doc('log:anna'));
    // una tabella che non esiste, invece, vuol dire davvero «non c'è»: lo dice l'archivio
    delete db.coaching_client_access;
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).body, { error: 'Non hai un accesso attivo: chiedi al tuo coach una password.', auth: 'none' });
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'status')).body, { active: false });
    delete db.coaching_access;
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).body, { error: 'Sezione non attiva', inactive: true });
  });

  await test('elenchi a pagine: una riga nata tra una pagina e l\'altra non fa comparire le altre due volte', async () => {
    maxRows = 2;
    let pages = 0;
    // dopo la prima pagina dei documenti ne nasce uno che in ordine viene prima degli altri
    intercept = ({ parsed, method }) => {
      if (parsed.pathname.endsWith('/coaching_docs') && method === 'GET' && parsed.searchParams.get('order') && ++pages === 2) {
        db.coaching_docs.push({ user_id: TRAINER, doc: 'aaa-nuovo', updated_at: stampNow(), data: {} });
      }
      return null;
    };
    let r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual(r.body.docs, ['base', 'client:anna', 'client:bruno', 'log:bruno'], 'ogni documento una volta sola');
    // lo stesso per accessi e consensi nell'elenco del trainer
    pages = 0;
    intercept = ({ parsed, method }) => {
      if (/coaching_client_(access|consent)$/.test(parsed.pathname) && method === 'GET' && parsed.searchParams.get('order') && ++pages === 3) {
        db.coaching_client_access.push(accessRow(TRAINER, 'aaa'));
        db.coaching_client_consent.push(consentRow(TRAINER, 'aaa'));
      }
      return null;
    };
    r = await coach('login-trainer', 'list');
    for (const rows of [r.body.access, r.body.consents]) {
      const ids = rows.map(row => row.clientId);
      assert.deepStrictEqual(ids.filter(id => id !== 'aaa'), ['anna', 'bruno', 'dario'], 'ogni cliente una volta sola');
    }
  });

  await test('foto di tanti clienti: le cartelle si lavorano a gruppi, non una per volta né tutte insieme', async () => {
    const many = 40;
    for (let i = 0; i < many; i++) {
      const folder = `${TRAINER}/cliente-${String(i).padStart(2, '0')}`;
      files[`${folder}/foto-${i}-full`] = { type: 'image/webp', bytes: WEBP };
      files[`${folder}/foto-${i}-thumb`] = { type: 'image/webp', bytes: WEBP };
    }
    files[`${OTHER}/carla/fotocccc3-full`] = { type: 'image/webp', bytes: WEBP };
    storageDelay = true;
    const listed = (await exportCall('login-trainer', { action: 'export' })).body.photos;
    assert.strictEqual(listed.length, many * 2);
    assert.deepStrictEqual(listed.map(f => f.path), listed.map(f => f.path).sort(), 'elenco sempre nello stesso ordine');
    assert.ok(flyingMax > 1 && flyingMax <= 6, `elenco: fino a ${flyingMax} richieste insieme`);
    flyingMax = 0;
    assert.strictEqual(await storageLib.deleteTrainerPhotos(TRAINER), many * 2);
    assert.ok(flyingMax > 1 && flyingMax <= 6, `svuotamento: fino a ${flyingMax} richieste insieme`);
    assert.deepStrictEqual(Object.keys(files), [`${OTHER}/carla/fotocccc3-full`], 'solo la cartella di quel trainer');
    // un errore in una cartella ferma tutto, senza lasciare richieste in giro
    for (let i = 0; i < many; i++) files[`${TRAINER}/cliente-${String(i).padStart(2, '0')}/foto-${i}-full`] = { type: 'image/webp', bytes: WEBP };
    intercept = ({ parsed, opts }) => (parsed.pathname === '/storage/v1/object/list/coaching-photos' && String(opts.body).includes('cliente-03') ? res(403, { message: 'guasto simulato' }) : null);
    await assert.rejects(storageLib.deleteTrainerPhotos(TRAINER), /Errore archivio foto/);
    assert.strictEqual(flying, 0, 'quando arriva l\'errore non c\'è più nessuna richiesta in corso');
    assert.ok(Object.keys(files).some(name => name.includes('cliente-03')));
  });

  await test('archivio delle foto: un guasto di un momento si riprova da solo; se continua è un errore, mai un elenco monco', async () => {
    withPhotos();
    const answers = [['503', () => res(503, { message: 'SlowDown' })], ['429', () => res(429, { message: 'too many requests' })], ['rete caduta', () => { throw new TypeError('fetch failed'); }]];
    for (const [what, broken] of answers) {
      let failures = 2;   // le prime due richieste vanno male, la terza va
      intercept = ({ parsed }) => (parsed.pathname.startsWith('/storage/') && failures-- > 0 ? broken() : null);
      const r = await exportCall('login-trainer', { action: 'export' });
      assert.deepStrictEqual([r.status, r.body.photos && r.body.photos.length], [200, 3], what);
    }
    for (const [what, broken] of answers) {
      let asked = 0;
      intercept = ({ parsed }) => (parsed.pathname === '/storage/v1/object/list/coaching-photos' ? (asked++, broken()) : null);
      assert.strictEqual((await exportCall('login-trainer', { action: 'export' })).status, 500, what);
      assert.strictEqual(asked, 3, 'tre tentativi, poi basta');
    }
    // una risposta che non è un guasto di un momento non si ripete
    let asked = 0;
    intercept = ({ parsed }) => (parsed.pathname === '/storage/v1/object/list/coaching-photos' ? (asked++, res(403, { message: 'no' })) : null);
    assert.strictEqual((await exportCall('login-trainer', { action: 'export' })).status, 500);
    assert.strictEqual(asked, 1);

    // eliminazione: la richiesta arriva, la risposta si perde. Al secondo tentativo i file non ci
    // sono più: non è un errore, la cartella viene riletta e risulta vuota
    files[`${TRAINER}/dario/fotodddd1-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/dario/fotodddd1-thumb`] = { type: 'image/webp', bytes: WEBP };
    unlist('dario');   // il trainer lo ha eliminato
    let lost = true;
    intercept = ({ parsed, method, opts }) => {
      if (parsed.pathname === '/storage/v1/object/coaching-photos' && method === 'DELETE' && lost) {
        lost = false;
        for (const name of JSON.parse(opts.body).prefixes) delete files[name];
        throw new TypeError('fetch failed');
      }
      return null;
    };
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'dario')).body, { ok: true });
    assert.ok(!Object.keys(files).some(name => name.startsWith(`${TRAINER}/dario/`)) && !accessOf('dario'));
  });

  await test('copia dei dati: una foto che non si riesce a leggere non passa per una foto che non c\'è più', async () => {
    withPhotos();
    const path = 'anna/fotoaaaa1-full';
    const read = () => exportCall('login-trainer', { action: 'export_photo', path });
    const photoGet = ({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'GET';
    const broken = [
      [500, { statusCode: '500', error: 'Internal', message: 'Internal Server Error' }], [503, { code: 'SlowDown', message: 'x' }],
      [429, { statusCode: '429', error: 'Too many requests' }], [504, '<html>gateway timeout</html>'], [544, { statusCode: '544', error: 'database_timeout' }],
      [401, { statusCode: '401', error: 'Unauthorized' }], [403, { statusCode: '403', error: 'Unauthorized' }], [423, { code: 'ResourceLocked' }],
      [400, { statusCode: '400', error: 'InvalidRequest', message: 'x' }],
      // un 404 che non arriva da Storage (indirizzo sbagliato, servizio non raggiungibile) non dice nulla sulla foto
      [404, '<html>Not Found</html>'], [404, { message: 'no Route matched with those values' }], [404, null]
    ];
    for (const [status, body] of broken) {
      let asked = 0;
      intercept = request => (photoGet(request) ? (asked++, res(status, body)) : null);
      const r = await read();
      assert.deepStrictEqual([r.status, r.body], [500, { error: 'Errore del server' }], `Storage risponde ${status} ${JSON.stringify(body)}`);
      assert.strictEqual(asked, 3, 'due nuovi tentativi prima di arrendersi');
    }
    // risposta positiva ma vuota, o più grande di qualunque foto; rete caduta
    const odd = bytes => ({ ok: true, status: 200, headers: { get: () => 'image/webp' }, arrayBuffer: async () => bytes });
    for (const answer of [() => odd(new ArrayBuffer(0)), () => odd(new ArrayBuffer(2 * 1024 * 1024 + 1)), () => { throw new TypeError('fetch failed'); }]) {
      intercept = request => (photoGet(request) ? answer() : null);
      assert.strictEqual((await read()).status, 500);
    }
    assert.ok(files[`${TRAINER}/${path}`], 'la foto è sempre stata al suo posto');
    // un guasto di un momento: si riprova e la foto arriva
    let failures = 2;
    intercept = request => (photoGet(request) && failures-- > 0 ? res(503, {}) : null);
    let r = await read();
    assert.deepStrictEqual([r.status, r.body.data], [200, b64(WEBP)]);

    // la foto «non c'è» SOLO quando lo dice Storage
    for (const [status, body] of [
      [400, { statusCode: '404', error: 'not_found', message: 'Object not found' }], [404, { statusCode: '404', error: 'not_found', message: 'Object not found' }],
      [404, { code: 'NoSuchKey', message: 'The specified key does not exist.' }], [400, { statusCode: 404, error: 'Not found' }],
      [400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' }]
    ]) {
      let asked = 0;
      intercept = request => (photoGet(request) ? (asked++, res(status, body)) : null);
      r = await read();
      assert.deepStrictEqual([r.status, r.body, asked], [404, { error: 'Foto non trovata' }, 1], `Storage dice che manca: ${status} ${JSON.stringify(body)}`);
    }
    intercept = null;
    delete files[`${TRAINER}/${path}`];
    assert.strictEqual((await read()).status, 404);
  });

  await test('copia dei dati: riesce anche se la sezione è installata solo in parte', async () => {
    withPhotos();
    delete db.coaching_client_consent;
    let r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual([r.status, r.body.used, r.body.consents, r.body.docs.length, r.body.access.length, r.body.photos.length], [200, true, [], 4, 3, 3]);
    delete db.coaching_client_access;
    r = await exportCall('login-trainer', { action: 'export' });
    assert.deepStrictEqual([r.status, r.body.access, r.body.consents, r.body.docs.length, r.body.photos.length], [200, [], [], 4, 3]);
    // nella scheda dei clienti invece una tabella che manca resta un errore
    assert.strictEqual((await coach('login-trainer', 'list')).status, 500);
    // e un guasto non passa per «tabella che non c'è»
    reset();
    for (const table of ['coaching_client_access', 'coaching_client_consent']) {
      intercept = ({ parsed }) => (parsed.pathname.endsWith('/' + table) ? res(503, { message: 'guasto simulato' }) : null);
      assert.strictEqual((await exportCall('login-trainer', { action: 'export' })).status, 500, table);
    }
  });

  // ── Il trainer elimina un cliente dalla sezione ──
  const brunoPhotos = () => {
    files[`${TRAINER}/bruno/fotobbbb1-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${TRAINER}/bruno/fotobbbb1-thumb`] = { type: 'image/webp', bytes: WEBP };
  };

  await test('trainer: un cliente ancora nell\'elenco della sezione non si elimina', async () => {
    brunoPhotos();
    const before = JSON.stringify([db.coaching_docs, db.coaching_client_access, db.coaching_client_consent]);
    calls = [];
    const r = await coach('login-trainer', 'forget', 'bruno');
    assert.deepStrictEqual([r.status, r.body], [409, { error: 'Il cliente è ancora nella sezione.', listed: true }]);
    assert.strictEqual(JSON.stringify([db.coaching_docs, db.coaching_client_access, db.coaching_client_consent]), before, 'nessuna riga toccata');
    assert.strictEqual(Object.keys(files).length, 2, 'nessuna foto toccata');
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
    // se l'elenco non si riesce a leggere non si elimina nulla lo stesso: «non lo so» non vuol dire «non c'è»
    unlist('bruno');
    intercept = ({ parsed, method }) => (parsed.pathname.endsWith('/coaching_docs') && method === 'GET' ? res(503, { message: 'guasto simulato' }) : null);
    assert.strictEqual((await coach('login-trainer', 'forget', 'bruno')).status, 500);
    intercept = null;
    assert.ok(accessOf('bruno') && consentOf('bruno') && doc('log:bruno') && doc('client:bruno') && Object.keys(files).length === 2);
    // …e nemmeno se l'elenco c'è ma non è scritto come ci si aspetta (un archivio rovinato, o di una versione diversa)
    for (const order of [undefined, null, 'anna,bruno', { bruno: true }]) {
      doc('base').data = { ...doc('base').data, order };
      assert.strictEqual((await coach('login-trainer', 'forget', 'bruno')).status, 500, 'elenco: ' + JSON.stringify(order));
    }
    assert.ok(accessOf('bruno') && consentOf('bruno') && doc('log:bruno') && doc('client:bruno') && Object.keys(files).length === 2);
  });

  await test('trainer: eliminando un cliente spariscono accesso, foto, diario e scheda, e per ultimo il consenso', async () => {
    brunoPhotos();
    db.coaching_docs.push(
      { user_id: TRAINER, doc: 'log:brunone', updated_at: stampNow(), data: { dailyLogs: [] } },      // un altro cliente dal nome simile
      { user_id: OTHER, doc: 'log:bruno', updated_at: stampNow(), data: { dailyLogs: [] } },          // stesso nome, altro trainer
      { user_id: OTHER, doc: 'client:bruno', updated_at: stampNow(), data: { client: { id: 'bruno' } } }
    );
    unlist('bruno');
    calls = [];
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'bruno')).body, { ok: true });
    assert.deepStrictEqual(
      calls.filter(c => c.startsWith('DELETE') || c.startsWith('elimina foto')),
      ['DELETE coaching_client_access', 'elimina foto 2', 'DELETE coaching_docs', 'DELETE coaching_docs', 'DELETE coaching_client_consent'],
      'in quest\'ordine: il consenso resta finché resta anche un solo dato'
    );
    assert.ok(!accessOf('bruno') && !consentOf('bruno') && !doc('log:bruno') && !doc('client:bruno'));
    assert.deepStrictEqual(files, {});
    assert.ok(doc('base') && doc('client:anna') && doc('log:brunone'), 'gli altri documenti del trainer restano');
    assert.deepStrictEqual(db.coaching_docs.filter(row => row.user_id === OTHER).map(row => row.doc), ['log:bruno', 'client:bruno'], 'e quelli di un altro trainer, anche con lo stesso nome');
    assert.ok(accessOf('anna') && consentOf('anna'));
    // il cliente non entra più
    assert.strictEqual((await raw(TOKEN_BRUNO, 'login', { password: PASSWORD })).body.auth, 'none');
    // ripetere la richiesta non è un errore
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'bruno')).body, { ok: true });
    assert.deepStrictEqual(blindDeletes, [], 'ogni documento è stato eliminato dicendo quale versione era stata letta');
    // un cliente senza scheda né diario (Dario): via accesso e consenso, nessun documento da togliere
    unlist('dario');
    calls = [];
    assert.deepStrictEqual((await coach('login-trainer', 'forget', 'dario')).body, { ok: true });
    assert.ok(!accessOf('dario') && !consentOf('dario') && accessOf('anna'));
    assert.ok(!calls.includes('DELETE coaching_docs'));
  });

  await test('trainer: se le foto non si riescono a eliminare restano diario e prova del consenso, e la richiesta si può ripetere', async () => {
    brunoPhotos();
    unlist('bruno');
    intercept = ({ parsed }) => (parsed.pathname.startsWith('/storage/') ? res(503, { message: 'guasto simulato' }) : null);
    let r = await coach('login-trainer', 'forget', 'bruno');
    assert.deepStrictEqual([r.status, r.body], [500, { error: 'Errore del server' }]);
    assert.ok(!accessOf('bruno'), 'intanto il cliente non entra più');
    assert.ok(consentOf('bruno') && doc('log:bruno') && doc('client:bruno') && Object.keys(files).length === 2, 'consenso, diario, scheda e foto ci sono ancora');
    // guasto dopo le foto: il consenso resta comunque per ultimo
    intercept = ({ parsed, method }) => (parsed.pathname.endsWith('/coaching_docs') && method === 'DELETE' ? res(500, { message: 'guasto simulato' }) : null);
    assert.strictEqual((await coach('login-trainer', 'forget', 'bruno')).status, 500);
    assert.ok(consentOf('bruno') && doc('log:bruno'));
    assert.deepStrictEqual(files, {});
    intercept = null;
    r = await coach('login-trainer', 'forget', 'bruno');
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(!consentOf('bruno') && !doc('log:bruno') && !doc('client:bruno'));
  });

  // ── Il trainer elimina un check-in registrato dal cliente ──
  const P1 = '44444444-aaaa-4bbb-8ccc-000000000001';
  const P2 = '44444444-aaaa-4bbb-8ccc-000000000002';
  const P3 = '44444444-aaaa-4bbb-8ccc-000000000003';
  const photo = (owner, client, id, size) => { files[`${owner}/${client}/${id}-${size}`] = { type: 'image/webp', bytes: WEBP }; };
  const removeCheckin = (clientId, checkinId, login = 'login-trainer') => trainerCall(login, { action: 'delete_checkin', clientId, checkinId });
  const withCheckins = () => {
    for (const [id, sizes] of [[P1, ['full', 'thumb']], [P2, ['full']], [P3, ['full', 'thumb']]]) for (const size of sizes) photo(TRAINER, 'bruno', id, size);
    photo(TRAINER, 'anna', P1, 'full');   // stesso nome, altro cliente
    photo(OTHER, 'bruno', P1, 'full');    // stesso nome e stesso id cliente, altro trainer
    const log = doc('log:bruno');
    log.data = { ...log.data, meta: { day: '2026-11-29', count: 3 }, altro: { resta: true }, checkins: [
      { id: 'chk-da-togliere', clientId: 'bruno', date: '2026-11-20', byClient: true, photos: { fronte: P1, lato: P2, retro: '../../anna/x' } },
      { id: 'chk-che-resta', clientId: 'bruno', date: '2026-11-27', byClient: true, photos: { fronte: P3 } }
    ] };
    log.updated_at = stampNow();
  };

  await test('trainer: elimina un check-in del cliente, prima le sue foto e poi la riga', async () => {
    withCheckins();
    calls = [];
    const r = await removeCheckin('bruno', 'chk-da-togliere');
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    const left = doc('log:bruno').data;
    assert.deepStrictEqual(left.checkins.map(c => c.id), ['chk-che-resta']);
    assert.deepStrictEqual([left.meta, left.altro, left.dailyLogs.map(d => d.date), left.workoutLogs], [{ day: '2026-11-29', count: 3 }, { resta: true }, ['2026-11-29'], []], 'del diario si tocca solo quella riga');
    assert.deepStrictEqual(Object.keys(files).sort(), [`${OTHER}/bruno/${P1}-full`, `${TRAINER}/anna/${P1}-full`, `${TRAINER}/bruno/${P3}-full`, `${TRAINER}/bruno/${P3}-thumb`].sort(), 'via solo le foto di quel check-in di quel cliente');
    assert.deepStrictEqual(calls.filter(c => !c.startsWith('GET')), ['elimina foto 4', 'PATCH coaching_docs'], 'prima le foto (intera e miniatura di ognuna), poi la riga');
    assert.ok(!calls.some(c => c.includes('anna/x')), 'un nome che non è quello di una foto non arriva all\'archivio');
    assert.strictEqual(JSON.stringify(doc('client:bruno')).includes('chk-'), false, 'la scheda del coach non si tocca');
    // ripetuta, o per un check-in o un diario che non c'è: nessun errore e nessuna scrittura
    calls = [];
    for (const [clientId, checkinId] of [['bruno', 'chk-da-togliere'], ['bruno', 'mai-esistito'], ['dario', 'chk-da-togliere'], ['inventato', 'chk-x']]) {
      assert.deepStrictEqual((await removeCheckin(clientId, checkinId)).body, { ok: true }, `${clientId} ${checkinId}`);
    }
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture');
  });

  await test('trainer: eliminare un check-in con l\'archivio guasto, con il diario che cambia, con richieste sbagliate', async () => {
    withCheckins();
    // le foto non si riescono a togliere: la riga resta, e si può ripetere
    intercept = ({ parsed }) => (parsed.pathname.startsWith('/storage/') ? res(503, { message: 'guasto simulato' }) : null);
    let r = await removeCheckin('bruno', 'chk-da-togliere');
    assert.deepStrictEqual([r.status, r.body], [500, { error: 'Errore del server' }]);
    assert.strictEqual(doc('log:bruno').data.checkins.length, 2, 'senza aver tolto le foto la riga non si elimina');
    assert.ok(files[`${TRAINER}/bruno/${P1}-full`]);
    intercept = null;

    // il cliente registra qualcosa tra la lettura e la scrittura: si rilegge, e non si perde nulla
    beforeWrite = () => {
      const row = doc('log:bruno');
      row.data = { ...row.data, dailyLogs: [...row.data.dailyLogs, { id: 'bruno:2026-11-30', clientId: 'bruno', date: '2026-11-30', weight: 79 }] };
      row.updated_at = stampNow();
    };
    r = await removeCheckin('bruno', 'chk-da-togliere');
    assert.deepStrictEqual(r.body, { ok: true });
    assert.deepStrictEqual(doc('log:bruno').data.dailyLogs.map(d => d.date), ['2026-11-29', '2026-11-30'], 'quello che il cliente ha registrato nel frattempo è rimasto');
    assert.deepStrictEqual(doc('log:bruno').data.checkins.map(c => c.id), ['chk-che-resta']);

    // una foto nominata anche da un altro check-in non si elimina
    doc('log:bruno').data.checkins.push({ id: 'chk-stessa-foto', clientId: 'bruno', date: '2026-11-28', byClient: true, photos: { fronte: P3, lato: P2 } });
    photo(TRAINER, 'bruno', P2, 'full');
    assert.deepStrictEqual((await removeCheckin('bruno', 'chk-stessa-foto')).body, { ok: true });
    assert.ok(files[`${TRAINER}/bruno/${P3}-full`] && files[`${TRAINER}/bruno/${P3}-thumb`], 'serve ancora all\'altro check-in');
    assert.ok(!files[`${TRAINER}/bruno/${P2}-full`]);

    // il diario cambia a ogni tentativo: dopo qualche giro si chiede di riprovare, senza aver tolto la riga
    intercept = ({ parsed, method }) => {
      if (parsed.pathname.endsWith('/coaching_docs') && method === 'PATCH') doc('log:bruno').updated_at = stampNow();
      return null;
    };
    r = await removeCheckin('bruno', 'chk-che-resta');
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [409, { error: 'Riprova tra un momento.', retry: true }]);
    assert.deepStrictEqual(doc('log:bruno').data.checkins.map(c => c.id), ['chk-che-resta']);

    // richieste sbagliate, senza login o senza la sezione
    for (const [clientId, checkinId] of [['..', 'chk-che-resta'], ['.', 'chk-che-resta'], ['a/b', 'chk-che-resta'], ['a\\b', 'chk-che-resta'], ['', 'chk-che-resta'], ['bruno', ''], ['bruno', undefined], ['bruno', 42], ['bruno', 'x'.repeat(201)]]) {
      assert.strictEqual((await removeCheckin(clientId, checkinId)).status, 400, JSON.stringify([clientId, checkinId]));
    }
    for (const login of ['', 'login-falso']) assert.strictEqual((await removeCheckin('bruno', 'chk-che-resta', login)).status, 401);
    assert.strictEqual((await removeCheckin('bruno', 'chk-che-resta', 'login-altro')).status, 403, 'chi non ha la sezione non elimina nulla');
    // ognuno solo nei propri dati: l'altro trainer ha un diario con lo stesso nome
    db.coaching_access.push({ user_id: OTHER });
    db.coaching_docs.push({ user_id: OTHER, doc: 'log:bruno', updated_at: stampNow(), data: { checkins: [{ id: 'chk-che-resta', clientId: 'bruno', photos: { fronte: P1 } }] } });
    assert.deepStrictEqual((await removeCheckin('bruno', 'chk-che-resta')).body, { ok: true });
    assert.deepStrictEqual(doc('log:bruno').data.checkins, []);
    assert.strictEqual(db.coaching_docs.find(row => row.user_id === OTHER && row.doc === 'log:bruno').data.checkins.length, 1, 'il diario dell\'altro trainer è intatto');
    assert.ok(files[`${OTHER}/bruno/${P1}-full`] && files[`${TRAINER}/anna/${P1}-full`]);
  });

  // ── Consenso: a chi viene dato ──
  await test('consenso: finché il coach non ha scritto il suo nome non si mostra e non si raccoglie', async () => {
    db.coaching_client_consent = [];
    const session = await enter(TOKEN_ANNA);
    const PENDING = { error: 'Il tuo coach deve ancora completare i suoi dati. Riprova più tardi.', auth: 'consent', pending: 'coach' };
    for (const name of ['', '   ', undefined, 42]) {
      doc('base').data.state.coach = { name, brand: 'FitFlow', email: 'coach@esempio.test' };
      const tries = [['get'], ['save', { dailyLogs: [{ date: '2026-11-30', weight: 60, meals: [] }] }], ['photo_get', { id: FOTO, size: 'full' }], ['consent', agree], ['consent', { version: '2020-01-01', accept: true }]];
      for (const [action, payload] of tries) {
        const r = await raw(TOKEN_ANNA, action, payload, session);
        assert.deepStrictEqual([r.status, r.body], [403, PENDING], `${action} senza nome del coach (${JSON.stringify(name)}): nessun testo, nessun consenso`);
      }
    }
    assert.deepStrictEqual(db.coaching_client_consent, [], 'nessun consenso registrato senza sapere a chi viene dato');
    assert.ok(!doc('log:anna'));
    // il trainer non può creare un accesso finché manca il suo nome… (il testo vale anche per chi
    // l'ha appena scritto, e il salvataggio online non è ancora arrivato)
    db.coaching_client_access = db.coaching_client_access.filter(row => row.client_id !== 'dario');
    let r = await coach('login-trainer', 'create', 'dario');
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'Il tuo nome non risulta ancora salvato nelle Impostazioni: scrivilo lì (se l’hai appena scritto, riprova tra qualche secondo). I clienti lo leggono nel testo sul trattamento dei dati.', need: 'coach-name' }]);
    assert.ok(!accessOf('dario'));
    // …ma chi ha già un accesso può avere una nuova password
    assert.strictEqual((await coach('login-trainer', 'reset', 'bruno')).status, 200);
    // senza impostazioni salvate (nessun documento «base») il nome manca lo stesso
    const base = doc('base');
    db.coaching_docs = db.coaching_docs.filter(row => row !== base);
    assert.strictEqual((await coach('login-trainer', 'create', 'dario')).body.need, 'coach-name');
    db.coaching_docs.push(base);

    // scritto il nome, tutto riparte
    base.data.state.coach = { name: 'Coach Prova', brand: 'Studio X', email: 'd@esempio.test' };
    assert.strictEqual((await coach('login-trainer', 'create', 'dario')).status, 200);
    r = await raw(TOKEN_ANNA, 'get', undefined, session);
    assert.deepStrictEqual([r.status, r.body.auth, r.body.pending, r.body.consent.points[0].text.startsWith('Coach Prova (Studio X), il tuo coach')], [403, 'consent', undefined, true]);
    assert.strictEqual((await raw(TOKEN_ANNA, 'consent', agree, session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
    // chi ha già dato il consenso continua, anche se poi il nome viene tolto; e può sempre ritirarlo
    base.data.state.coach.name = '';
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).status, 200);
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'withdraw', undefined, session)).body, { ok: true });
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'get', undefined, session)).body, PENDING);
  });

  await test('consenso: nella storia resta scritto chi era indicato come titolare, e il testo dice quali dati', async () => {
    db.coaching_client_consent = db.coaching_client_consent.filter(row => row.client_id !== 'anna');
    doc('base').data.state.coach = { name: '  Nome\n Cognome ', brand: 'Studio X', email: 'coach2@esempio.test', phone: '333 1234567' };
    const session = await enter(TOKEN_ANNA);
    assert.strictEqual((await raw(TOKEN_ANNA, 'consent', agree, session)).status, 200);
    const shown = { name: 'Nome Cognome', brand: 'Studio X', email: 'coach2@esempio.test' };
    assert.deepStrictEqual(consentOf('anna').history.map(e => [e.event, e.controller]), [['dato', shown]], 'il titolare come il cliente l\'ha letto nel testo');
    // il coach cambia nome: il ritiro riguarda il consenso dato a quello di prima, il nuovo sì nomina quello nuovo
    const renamed = { name: 'Studio Nuovo', brand: '', email: '' };
    doc('base').data.state.coach = { ...renamed };
    await raw(TOKEN_ANNA, 'withdraw', undefined, session);
    await raw(TOKEN_ANNA, 'consent', agree, session);
    assert.deepStrictEqual(consentOf('anna').history.map(e => [e.event, e.controller]), [['dato', shown], ['ritirato', shown], ['dato', renamed]]);
    // lo vedono il trainer e la copia dei dati; le righe di prima, senza titolare annotato, restano leggibili
    const listed = (await coach('login-trainer', 'list')).body;
    assert.deepStrictEqual(listed.consents.find(c => c.clientId === 'anna').history.map(e => e.controller), [shown, shown, renamed]);
    assert.deepStrictEqual(listed.access.find(a => a.clientId === 'anna').consent.history[0].controller, shown);
    assert.strictEqual(listed.consents.find(c => c.clientId === 'bruno').history[0].controller, null);
    const exported = (await exportCall('login-trainer', { action: 'export' })).body.consents.find(c => c.clientId === 'anna');
    assert.deepStrictEqual(exported.history[0], { event: 'dato', version: consentLib.CONSENT_VERSION, at: consentOf('anna').history[0].at, controller: shown });
    // un dato in più scritto a mano nella riga non esce
    consentOf('bruno').history[0].controller = { name: 'X', brand: 7, email: 'x@esempio.test', altro: 'SEGRETO' };
    assert.deepStrictEqual((await coach('login-trainer', 'list')).body.consents.find(c => c.clientId === 'bruno').history[0].controller, { name: 'X', brand: '', email: 'x@esempio.test' });

    const terms = consentLib.consentTerms({ name: 'Coach Prova' });
    assert.strictEqual(
      terms.points.find(point => point.title === 'Quali dati').text,
      'Quelli che registri tu: i pasti che segni come fatti, il peso, le misure del corpo, le risposte ai check-in (per esempio energia, fame e sonno), le note, i carichi degli allenamenti e le foto dei check-in. E quelli che il tuo coach annota per seguirti: per esempio età, altezza, obiettivo, eventuali allergie, intolleranze o infortuni. Peso, misure, foto, allergie e infortuni sono dati che riguardano la salute.'
    );
    assert.strictEqual(consentLib.CONSENT_VERSION, '2026-12-01');
  });

  await test('trainer: lo stato del consenso resta visibile anche dopo aver tolto l\'accesso', async () => {
    consentOf('bruno').withdrawn_at = '2026-11-28T08:00:00+00:00';
    consentOf('bruno').history.push({ event: 'ritirato', version: consentLib.CONSENT_VERSION, at: '2026-11-28T08:00:00+00:00' });
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'bruno')).body, { ok: true });
    db.coaching_client_consent.push(consentRow(OTHER, 'carla'));
    const r = await coach('login-trainer', 'list');
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['access', 'consents']);
    assert.deepStrictEqual(r.body.access.map(a => a.clientId), ['anna', 'dario']);
    assert.deepStrictEqual(r.body.consents.map(c => c.clientId), ['anna', 'bruno', 'dario'], 'tutti i clienti con un consenso registrato, anche senza accesso; solo i propri');
    const bruno = r.body.consents.find(c => c.clientId === 'bruno');
    assert.deepStrictEqual([bruno.current, bruno.withdrawnAt, bruno.history.map(e => e.event)], [false, '2026-11-28T08:00:00+00:00', ['dato', 'ritirato']]);
    assert.deepStrictEqual(Object.keys(bruno).sort(), ['clientId', 'current', 'givenAt', 'history', 'version', 'withdrawnAt']);
    assert.ok(!r.raw.includes('carla'));
  });

  // ══ Richieste del cliente e del trainer che si incrociano ═══════════════════════

  // L'archivio del trainer si apre? Stessa regola dell'app del trainer quando rimette insieme
  // l'archivio: ogni cliente nominato dall'elenco deve avere la sua scheda.
  const archiveOpens = () => {
    const base = doc('base');
    return Boolean(base) && Array.isArray(base.data.order) && base.data.order.every(id => Boolean(doc(`client:${id}`)?.data?.client));
  };
  // Quello che fa l'app del trainer quando un cliente viene impostato di nuovo: prima scrive la
  // sua scheda (nuova, o al posto di quella di prima), poi lo rimette nell'elenco.
  const writeSheet = (clientId, mark) => {
    const data = { client: { id: clientId, firstName: 'Nuovo' }, published: [], reviews: [], checkins: [], nutritionPlans: [{ id: mark, clientId }] };
    const row = doc(`client:${clientId}`);
    if (row) Object.assign(row, { data, updated_at: stampNow() });
    else db.coaching_docs.push({ user_id: TRAINER, doc: `client:${clientId}`, updated_at: stampNow(), data });
  };
  // …e nello stesso salvataggio lo toglie da quelli da finire di eliminare
  const relist = clientId => {
    const base = doc('base');
    const pending = Array.isArray(base.data.state?.pendingForget) ? base.data.state.pendingForget : [];
    base.data = { ...base.data, order: [...base.data.order, clientId], state: { ...base.data.state, pendingForget: pending.filter(id => id !== clientId) } };
    base.updated_at = stampNow();
  };
  /** l'app del trainer ha già tolto la scheda del cliente eliminato */
  const removeSheet = clientId => { db.coaching_docs = db.coaching_docs.filter(row => !(row.user_id === TRAINER && row.doc === `client:${clientId}`)); };
  const planOf = clientId => doc(`client:${clientId}`)?.data?.nutritionPlans?.[0]?.id;
  // Aspetta che la richiesta `running` sia ferma nel punto scelto con hold(). Se invece finisce
  // senza passarci, la prova non resta appesa: fallisce dicendo perché.
  const reached = async (held, running) => {
    let waiting = true;
    const early = running.then(() => { if (waiting) throw new Error('la richiesta è finita senza passare dal punto atteso'); });
    early.catch(() => {});
    await Promise.race([held.arrived, early]);
    waiting = false;
    intercept = null;
  };
  const docRequest = (name, wanted) => ({ parsed, method }) => parsed.pathname.endsWith('/coaching_docs') && method === wanted && parsed.searchParams.get('doc') === `eq.${name}`;
  const photoListing = ({ parsed }) => parsed.pathname === '/storage/v1/object/list/coaching-photos';
  const photoUpload = ({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'POST';
  const photoRead = ({ parsed, method }) => parsed.pathname.startsWith('/storage/v1/object/coaching-photos/') && method === 'GET';
  const accessWrite = ({ parsed, method }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'PATCH';
  const forget = clientId => coach('login-trainer', 'forget', clientId);
  const LISTED = { error: 'Il cliente è ancora nella sezione.', listed: true };
  // lo stesso testo per un accesso mai creato e per uno tolto dal trainer: vale in tutti e due i casi
  const NO_ACCESS = { error: 'Non hai un accesso attivo: chiedi al tuo coach una password.', auth: 'none' };
  const SERVER_ERROR = { error: 'Errore del server' };

  // ── Il trainer elimina un cliente e intanto lo imposta di nuovo ──
  await test('trainer: un cliente impostato di nuovo mentre la sua eliminazione è in corso tiene la scheda, e l\'archivio si apre', async () => {
    brunoPhotos();
    // il coach elimina Bruno: l'app salva l'elenco senza di lui e toglie la sua scheda
    unlist('bruno');
    removeSheet('bruno');
    // parte l'eliminazione online, e resta ferma mentre svuota la cartella delle foto
    const held = hold(photoListing);
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    // intanto il coach imposta di nuovo Bruno: scheda nuova, poi di nuovo nell'elenco
    writeSheet('bruno', 'piano-nuovo');
    relist('bruno');
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, LISTED], 'il cliente è tornato nell\'elenco: ci si ferma');
    assert.strictEqual(planOf('bruno'), 'piano-nuovo', 'la scheda appena scritta è al suo posto');
    assert.ok(archiveOpens(), 'l\'elenco non nomina nessun cliente senza scheda');
    assert.ok(doc('log:bruno') && consentOf('bruno'), 'diario e consenso non si toccano');
    assert.ok(!accessOf('bruno') && Object.keys(files).length === 0, 'accesso e foto erano già stati tolti, quando il cliente non era nell\'elenco');
    assert.deepStrictEqual(blindDeletes, []);
    // ripetuta: il cliente è nell'elenco, non si tocca nulla
    calls = [];
    assert.deepStrictEqual((await forget('bruno')).body, LISTED);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
  });

  await test('trainer: una scheda comparsa mentre l\'eliminazione è in corso non viene eliminata, anche se l\'elenco non la nomina ancora', async () => {
    brunoPhotos();
    unlist('bruno');
    removeSheet('bruno');   // l'aveva già tolta l'app
    const held = hold(photoListing);
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    writeSheet('bruno', 'piano-nuovo');   // la scheda nuova è arrivata, l'elenco arriverà un attimo dopo
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN], 'non «fatto»: l\'app del trainer riprova');
    assert.strictEqual(planOf('bruno'), 'piano-nuovo');
    assert.ok(doc('log:bruno') && consentOf('bruno'), 'il cliente sta tornando: diario e consenso restano');
    assert.deepStrictEqual(blindDeletes, []);
    relist('bruno');
    assert.ok(archiveOpens());
    assert.deepStrictEqual((await forget('bruno')).body, LISTED);
    assert.strictEqual(planOf('bruno'), 'piano-nuovo');
  });

  // ── Si elimina solo partendo dal segnale esplicito dell'app del trainer ──
  // Quando il trainer elimina un cliente, l'app lo toglie dall'elenco E lo mette tra quelli da
  // finire di eliminare (state.pendingForget), nello stesso salvataggio. Il servizio elimina
  // solo così: che il cliente «non ci sia» non basta, da un'assenza non si deduce nulla. E non
  // si confrontano date: una scheda più recente dell'elenco non ferma un'eliminazione chiesta.
  const NOT_PENDING = { error: 'Questo cliente non risulta da eliminare.', pending: false };
  const everything = () => JSON.stringify([db.coaching_docs, db.coaching_client_access, db.coaching_client_consent, Object.keys(files).sort()]);
  const allButBase = () => JSON.stringify([db.coaching_docs.filter(row => row.doc !== 'base'), db.coaching_client_access, db.coaching_client_consent, Object.keys(files).sort()]);
  /** l'elenco viene salvato senza il cliente, ma senza dire che è da eliminare */
  const dropFromOrder = clientId => {
    const base = doc('base');
    base.data = { ...base.data, order: base.data.order.filter(id => id !== clientId) };
    base.updated_at = stampNow();
  };

  await test('trainer: un cliente che non è nell\'elenco ma nemmeno tra quelli da eliminare non si tocca', async () => {
    brunoPhotos();
    dropFromOrder('bruno');
    const before = allButBase();
    calls = [];
    let r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
    // lo stesso se l'elenco di quelli da eliminare manca, non è un elenco, o nomina altri
    for (const state of [undefined, null, 'testo', {}, { pendingForget: null }, { pendingForget: 'bruno' }, { pendingForget: { bruno: true } }, { pendingForget: ['anna', 'brunone', 'BRUNO', ''] }]) {
      doc('base').data = { ...doc('base').data, state };
      r = await forget('bruno');
      assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING], JSON.stringify(state));
    }
    // un cliente mai visto: stessa risposta
    assert.deepStrictEqual((await forget('mai-visto')).body, NOT_PENDING);
    assert.strictEqual(allButBase(), before, 'nessuna riga e nessuna foto toccata: nemmeno l\'accesso');
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));

    // nell'elenco E tra quelli da eliminare (non dovrebbe succedere): vale l'elenco, non si tocca nulla
    reset();
    brunoPhotos();
    doc('base').data.state.pendingForget = ['bruno'];
    const listedBefore = everything();
    calls = [];
    r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, LISTED]);
    assert.strictEqual(everything(), listedBefore);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
  });

  await test('trainer: una scheda più recente dell\'elenco si elimina se il cliente è da eliminare, e resta se non lo è', async () => {
    // Il caso delle due schede dell'app aperte insieme: una elimina Bruno (elenco salvato, scheda
    // non tolta perché l'altra l'aveva appena cambiata), l'altra salva ancora la scheda di Bruno.
    // La scheda è più recente dell'elenco, ma il trainer ha eliminato Bruno: si elimina subito,
    // senza aspettare che l'elenco venga salvato di nuovo.
    brunoPhotos();
    unlist('bruno');
    writeSheet('bruno', 'piano-scheda-rimasta');
    assert.ok(doc('client:bruno').updated_at > doc('base').updated_at, 'la scheda è più recente dell\'elenco');
    let r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(!doc('client:bruno') && !doc('log:bruno') && !consentOf('bruno') && !accessOf('bruno'));
    assert.deepStrictEqual(files, {});
    assert.deepStrictEqual(blindDeletes, []);
    assert.ok(archiveOpens());

    // la stessa situazione, ma senza Bruno tra quelli da eliminare: non si tocca nulla
    reset();
    brunoPhotos();
    dropFromOrder('bruno');
    writeSheet('bruno', 'piano-scheda-rimasta');
    const before = everything();
    calls = [];
    r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.strictEqual(everything(), before);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
  });

  await test('trainer: ripetuta dopo che l\'eliminazione è stata confermata e chiusa, non tocca nulla', async () => {
    brunoPhotos();
    unlist('bruno');
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    settle('bruno');   // l'app del trainer ha avuto la conferma e ha chiuso la richiesta
    // la stessa richiesta, partita da un'altra scheda o da un altro dispositivo, arriva dopo
    calls = [];
    let r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
    // nel frattempo il trainer ha impostato di nuovo Bruno da capo: la scheda nuova è arrivata,
    // l'elenco non ancora. Bruno non è più tra quelli da eliminare, quindi non si tocca nulla
    writeSheet('bruno', 'piano-nuovo');
    db.coaching_client_access.push(accessRow(TRAINER, 'bruno'));
    const before = everything();
    calls = [];
    r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.strictEqual(everything(), before);
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
    relist('bruno');
    assert.ok(archiveOpens() && planOf('bruno') === 'piano-nuovo' && accessOf('bruno'));

    // Una richiesta partita quando Bruno era da eliminare va fino in fondo anche se nel frattempo
    // un'altra scheda ha finito e chiuso l'eliminazione: a metà strada ci si ferma solo se Bruno è
    // di nuovo nell'elenco (così non restano pezzi a metà, e nessuno richiederebbe di toglierli)
    reset();
    brunoPhotos();
    unlist('bruno');
    const held = hold(photoListing);
    const erasing = forget('bruno');
    await reached(held, erasing);
    settle('bruno');
    held.release();
    r = await erasing;
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(!doc('client:bruno') && !doc('log:bruno') && !consentOf('bruno') && !accessOf('bruno'));
    assert.deepStrictEqual(files, {});
  });

  await test('trainer: una scheda comparsa dopo che l\'elenco è già stato riletto non viene eliminata', async () => {
    unlist('bruno');
    removeSheet('bruno');
    let seen = 0;   // la scheda si legge due volte: all'inizio, e subito prima di decidere che cosa farne
    const held = hold(request => docRequest('client:bruno', 'GET')(request) && ++seen === 2);
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    writeSheet('bruno', 'piano-nuovo');
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.strictEqual(planOf('bruno'), 'piano-nuovo');
    assert.ok(doc('log:bruno') && consentOf('bruno'));
  });

  await test('trainer: una scheda riscritta mentre l\'eliminazione è in corso resta dov\'è', async () => {
    // la scheda c'era ancora (l'app non l'aveva tolta) e viene riscritta mentre si svuotano le foto
    brunoPhotos();
    unlist('bruno');
    const held = hold(photoListing);
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    writeSheet('bruno', 'piano-riscritto');
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.strictEqual(planOf('bruno'), 'piano-riscritto', 'non è più quella letta all\'inizio: resta');
    assert.ok(doc('log:bruno') && consentOf('bruno'));
    assert.deepStrictEqual(blindDeletes, []);
  });

  await test('trainer: scheda riscritta e cliente di nuovo nell\'elenco proprio mentre la scheda sta per essere tolta', async () => {
    unlist('bruno');
    const held = hold(docRequest('client:bruno', 'DELETE'));
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    writeSheet('bruno', 'piano-riscritto');
    relist('bruno');
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, LISTED]);
    assert.strictEqual(planOf('bruno'), 'piano-riscritto');
    assert.ok(archiveOpens() && doc('log:bruno') && consentOf('bruno'));
  });

  await test('trainer: cliente rimesso nell\'elenco, con la scheda di prima, nell\'istante in cui la scheda viene tolta: torna al suo posto', async () => {
    // la scheda è quella di prima, mai riscritta; l'elenco cambia tra la sua rilettura e l'eliminazione
    unlist('bruno');
    const before = JSON.stringify(doc('client:bruno').data);
    const version = doc('client:bruno').updated_at;
    const held = hold(docRequest('client:bruno', 'DELETE'));
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    relist('bruno');
    held.release();
    const r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, LISTED]);
    assert.strictEqual(JSON.stringify(doc('client:bruno')?.data), before, 'la scheda è di nuovo al suo posto, identica');
    assert.strictEqual(doc('client:bruno').updated_at, version, 'anche nella versione: chi la conosceva la ritrova com\'era');
    assert.ok(archiveOpens() && doc('log:bruno') && consentOf('bruno'));
    // lo stesso se in quell'istante l'elenco non si riesce a rileggere nemmeno riprovando: nel dubbio
    // la scheda torna dov'era. Si legge all'inizio, prima dei documenti e subito dopo aver tolto la
    // scheda: da lì in poi ogni lettura non riesce, e i tentativi sono tre, con una breve attesa
    reset();
    unlist('bruno');
    let reads = 0;
    intercept = request => (docRequest('base', 'GET')(request) && ++reads >= 3 ? res(503, { message: 'guasto simulato' }) : null);
    const failedRead = await forget('bruno');
    intercept = null;
    assert.deepStrictEqual([failedRead.status, failedRead.body], [500, SERVER_ERROR]);
    assert.strictEqual(reads, 5, 'dopo aver tolto la scheda l\'elenco si è provato a rileggere tre volte');
    assert.deepStrictEqual(FORGET_WAITS, [150, 400], 'tra un tentativo e l\'altro si aspetta un attimo');
    assert.strictEqual(JSON.stringify(doc('client:bruno')?.data), before);
    assert.strictEqual(doc('client:bruno').updated_at, version);
    assert.ok(doc('log:bruno') && consentOf('bruno'));
    // una scheda rimasta com'era, di un cliente che non torna, si elimina: è il caso normale
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    assert.ok(!doc('client:bruno') && !doc('log:bruno') && !consentOf('bruno'));
    assert.deepStrictEqual(blindDeletes, []);

    // se l'archivio non accetta subito la scheda rimessa al suo posto si riprova qualche volta
    const putBack = ({ parsed, method }) => parsed.pathname.endsWith('/coaching_docs') && method === 'POST';
    for (const [refusals, status] of [[2, 409], [3, 500]]) {
      reset();
      unlist('bruno');
      const sheetHeld = hold(docRequest('client:bruno', 'DELETE'));
      const erasing = forget('bruno');
      await reached(sheetHeld, erasing);
      relist('bruno');
      let tries = 0;
      intercept = request => (putBack(request) && ++tries <= refusals ? res(503, { message: 'guasto simulato' }) : null);
      sheetHeld.release();
      const answer = await erasing;
      intercept = null;
      assert.strictEqual(answer.status, status, `${refusals} rifiuti`);
      if (status === 409) {
        assert.deepStrictEqual([answer.body, tries], [LISTED, 3], 'al terzo tentativo la scheda è di nuovo al suo posto');
        assert.strictEqual(JSON.stringify(doc('client:bruno')?.data), before);
        assert.strictEqual(doc('client:bruno').updated_at, version);
      } else {
        // tre rifiuti di fila: è un errore (resta scritto nei log del server), e non si va oltre
        assert.strictEqual(tries, 3);
        assert.ok(doc('log:bruno') && consentOf('bruno'), 'diario e consenso restano');
      }
    }
  });

  await test('trainer: tra un tentativo e l\'altro di rileggere l\'elenco si aspetta davvero', async () => {
    unlist('bruno');
    const timing = accessModule._internal.timing;
    timing.waits = [40, 80];
    const at = [];
    let sheetGone = false;
    intercept = request => {
      if (docRequest('client:bruno', 'DELETE')(request)) { sheetGone = true; return null; }
      if (sheetGone && docRequest('base', 'GET')(request)) { at.push(Date.now()); return res(503, { message: 'guasto simulato' }); }
      return null;
    };
    try {
      const r = await forget('bruno');
      assert.deepStrictEqual([r.status, at.length], [500, 3]);
      assert.ok(at[1] - at[0] >= 35 && at[2] - at[1] >= 75, 'pause: ' + JSON.stringify([at[1] - at[0], at[2] - at[1]]));
    } finally {
      timing.waits = [1, 1];
    }
  });

  await test('trainer: due eliminazioni insieme e un guasto di un momento subito dopo aver tolto la scheda: la scheda non torna', async () => {
    // Due schede dell'app (o due dispositivi) chiedono insieme di eliminare Bruno. La prima toglie la
    // scheda; la sua rilettura dell'elenco resta ferma finché la seconda non ha finito tutto e l'app
    // non ha chiuso la richiesta, poi non riesce (una volta sola). Da lì nessuna eliminazione riparte:
    // una scheda rimessa al suo posto resterebbe online per sempre.
    brunoPhotos();
    unlist('bruno');
    let sheetGone = false;
    let failures = 0;
    let atReread;
    let releaseReread;
    const reread = { arrived: new Promise(resolve => { atReread = resolve; }) };
    const rereadWaits = new Promise(resolve => { releaseReread = resolve; });
    intercept = async request => {
      if (docRequest('client:bruno', 'DELETE')(request)) { sheetGone = true; return null; }
      if (sheetGone && failures === 0 && docRequest('base', 'GET')(request)) {
        failures++;
        atReread();
        await rereadWaits;
        return res(503, { message: 'guasto simulato' });
      }
      return null;
    };
    const first = forget('bruno');
    await reached(reread, first);
    const second = await forget('bruno');
    assert.deepStrictEqual([second.status, second.body], [200, { ok: true }]);
    settle('bruno');   // l'app del trainer ha avuto «fatto» e chiude la richiesta
    releaseReread();
    const r = await first;
    assert.strictEqual(failures, 1);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }], 'al secondo tentativo l\'elenco si legge: il cliente non c\'è, e si va avanti');
    assert.ok(!doc('client:bruno'), 'la scheda del cliente eliminato non è stata rimessa');
    assert.ok(!doc('log:bruno') && !consentOf('bruno') && !accessOf('bruno'));
    assert.deepStrictEqual(files, {});
    assert.deepStrictEqual(blindDeletes, []);
    // richiesta chiusa: un'altra eliminazione non tocca nulla, e infatti non resta nulla da togliere
    const later = await forget('bruno');
    assert.deepStrictEqual([later.status, later.body], [409, NOT_PENDING]);
    assert.ok(!doc('client:bruno') && archiveOpens());
  });

  await test('trainer: senza l\'elenco della sezione non si elimina nulla', async () => {
    brunoPhotos();
    const everything = () => JSON.stringify([db.coaching_docs, db.coaching_client_access, db.coaching_client_consent, Object.keys(files)]);
    // Il documento con l'elenco non c'è. L'app chiede un'eliminazione solo partendo da un elenco
    // salvato lì dentro: senza, non si può sapere che cosa andasse eliminato.
    db.coaching_docs = db.coaching_docs.filter(row => row !== doc('base'));
    const before = everything();
    calls = [];
    for (const id of ['bruno', 'dario', 'mai-visto']) {
      const r = await forget(id);
      assert.deepStrictEqual([r.status, r.body], [500, SERVER_ERROR], id);
    }
    assert.strictEqual(everything(), before, 'nessuna riga e nessuna foto toccata');
    assert.ok(calls.every(c => c.startsWith('GET')), 'solo letture: ' + calls.join(', '));
  });

  await test('trainer: se l\'elenco non si riesce a rileggere a metà strada ci si ferma prima dei documenti', async () => {
    brunoPhotos();
    unlist('bruno');
    // l'elenco c'è all'inizio ma la rilettura, prima di toccare i documenti, non riesce…
    let reads = 0;
    intercept = request => (docRequest('base', 'GET')(request) && ++reads === 2 ? res(503, { message: 'guasto simulato' }) : null);
    let r = await forget('bruno');
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [500, SERVER_ERROR]);
    assert.ok(doc('client:bruno') && doc('log:bruno') && consentOf('bruno'), 'scheda, diario e consenso restano');
    // …o il documento risulta sparito: stesso esito
    reads = 0;
    intercept = request => (docRequest('base', 'GET')(request) && ++reads === 2 ? res(200, []) : null);
    r = await forget('bruno');
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [500, SERVER_ERROR]);
    assert.ok(doc('client:bruno') && doc('log:bruno') && consentOf('bruno'));
    // tornato l'elenco, la richiesta ripetuta finisce il lavoro
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    assert.ok(!doc('client:bruno') && !doc('log:bruno') && !consentOf('bruno') && !accessOf('bruno'));
    assert.deepStrictEqual(files, {});
  });

  await test('un documento non si può eliminare senza dire quale versione era stata letta', async () => {
    assert.strictEqual(auth.deleteDoc, undefined, 'l\'eliminazione «alla cieca» non esiste più nemmeno come funzione');
    await assert.rejects(auth.deleteDocIf(TRAINER, 'log:bruno', ''), /Versione del documento mancante/);
    await assert.rejects(auth.deleteDocIf(TRAINER, 'log:bruno', undefined), /Versione del documento mancante/);
    await assert.rejects(auth.deleteDocIf('non-un-id', 'log:bruno', 'x'), /Id utente non valido/);
    await assert.rejects(auth.deleteDocIf(TRAINER, '', 'x'), /Documento non valido/);
    assert.deepStrictEqual(calls, [], 'nessuna richiesta è partita');
    // una versione che non è quella di adesso non elimina nulla
    assert.strictEqual(await auth.deleteDocIf(TRAINER, 'log:bruno', 'una-versione-di-prima'), false);
    assert.ok(doc('log:bruno'));
    // vale solo se è l'archivio a dire che cosa ha tolto: una risposta che non lo dice è un errore
    intercept = request => (docRequest('log:bruno', 'DELETE')(request) ? res(204, null) : null);
    await assert.rejects(auth.deleteDocIf(TRAINER, 'log:bruno', doc('log:bruno').updated_at), /Errore database/);
    intercept = null;
    // con la versione giusta si elimina quel documento, di quel trainer, e nessun altro
    db.coaching_docs.push({ user_id: OTHER, doc: 'log:bruno', updated_at: doc('log:bruno').updated_at, data: {} });
    assert.strictEqual(await auth.deleteDocIf(TRAINER, 'log:bruno', doc('log:bruno').updated_at), true);
    assert.ok(!doc('log:bruno') && doc('client:bruno') && doc('base'));
    assert.strictEqual(db.coaching_docs.filter(row => row.user_id === OTHER).length, 1);
    assert.deepStrictEqual(blindDeletes, []);
  });

  await test('trainer: un diario scritto mentre l\'eliminazione è in corso non si elimina alla cieca', async () => {
    unlist('bruno');
    removeSheet('bruno');
    // l'eliminazione ha letto il diario e sta per toglierlo; proprio lì arriva un salvataggio del cliente partito prima
    const held = hold(docRequest('log:bruno', 'DELETE'));
    const forgetting = forget('bruno');
    await reached(held, forgetting);
    const row = doc('log:bruno');
    row.data = { ...row.data, dailyLogs: [...row.data.dailyLogs, { id: 'bruno:2026-12-01', clientId: 'bruno', date: '2026-12-01', weight: 79.5, meals: [] }] };
    row.updated_at = stampNow();
    held.release();
    let r = await forgetting;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN], 'non «fatto»: l\'app del trainer riprova');
    assert.deepStrictEqual(doc('log:bruno').data.dailyLogs.map(d => d.date), ['2026-11-29', '2026-12-01'], 'non è più il diario letto: resta');
    assert.ok(consentOf('bruno'), 'e finché resta un dato resta la prova del consenso');
    assert.ok(!accessOf('bruno'), 'intanto il cliente non entra più');
    // alla richiesta successiva si elimina quello aggiornato
    r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(!doc('log:bruno') && !consentOf('bruno'));
    assert.deepStrictEqual(blindDeletes, []);

    // due richieste uguali insieme: quella che arriva seconda trova il diario già tolto, e va bene
    reset();
    unlist('bruno');
    const slow = hold(docRequest('log:bruno', 'DELETE'));
    const first = forget('bruno');
    await reached(slow, first);
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    slow.release();
    assert.deepStrictEqual((await first).body, { ok: true });
    assert.ok(!doc('log:bruno') && !doc('client:bruno') && !consentOf('bruno'));
  });

  // ── Il trainer elimina un cliente mentre una richiesta di quel cliente è in viaggio ──
  const entry = { dailyLogs: [{ date: '2026-12-01', weight: 81.5, meals: [true] }] };

  await test('cliente eliminato: un suo salvataggio fermo sulla riscrittura del diario non lo ricrea', async () => {
    // il salvataggio ha letto il diario e sta per riscriverlo; intanto il trainer elimina il cliente
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(docRequest('log:bruno', 'PATCH'));
    const saving = call(TOKEN_BRUNO, 'save', entry);
    await reached(held, saving);
    unlist('bruno');
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    held.release();
    const r = await saving;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS], 'non è stato registrato nulla, e il portale lo sa');
    assert.ok(!doc('log:bruno') && !consentOf('bruno') && !accessOf('bruno'), 'del cliente eliminato non resta nulla');
    assert.deepStrictEqual(blindDeletes, []);
  });

  await test('cliente eliminato: un suo salvataggio fermo prima di leggere il diario non lo ricrea', async () => {
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(docRequest('log:bruno', 'GET'));
    const saving = call(TOKEN_BRUNO, 'save', entry);
    await reached(held, saving);
    unlist('bruno');
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    held.release();
    const r = await saving;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    assert.ok(!doc('log:bruno') && !consentOf('bruno'));
    assert.ok(!calls.includes('POST coaching_docs'), 'nessun diario creato');
  });

  await test('cliente eliminato: il suo primo salvataggio, fermo proprio sulla creazione del diario, non lascia nulla', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    const held = hold(({ parsed, method }) => parsed.pathname.endsWith('/coaching_docs') && method === 'POST');
    const saving = call(TOKEN_ANNA, 'save', entry);
    await reached(held, saving);
    unlist('anna');
    assert.deepStrictEqual((await forget('anna')).body, { ok: true });
    held.release();
    const r = await saving;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    assert.ok(!doc('log:anna') && !consentOf('anna'), 'il diario nato un attimo dopo l\'eliminazione è stato tolto');
    assert.deepStrictEqual(blindDeletes, []);
  });

  await test('accesso tolto dal trainer: un salvataggio già in viaggio non fa nascere un diario', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    const held = hold(docRequest('log:anna', 'GET'));
    const saving = call(TOKEN_ANNA, 'save', entry);
    await reached(held, saving);
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'anna')).body, { ok: true });
    held.release();
    const r = await saving;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    assert.ok(!doc('log:anna') && !calls.includes('POST coaching_docs'), 'nessun diario creato');
    assert.ok(consentOf('anna') && doc('client:anna'), 'togliere l\'accesso non elimina altro');
    // con l'accesso al suo posto il primo salvataggio crea il diario, come sempre
    reset();
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'save', entry)).body, { ok: true });
    assert.strictEqual(doc('log:anna').data.dailyLogs[0].weight, 81.5);
  });

  const fullPhoto = { id: FOTO, size: 'full', data: b64(WEBP) };

  await test('cliente eliminato: una sua foto già in viaggio non resta nell\'archivio', async () => {
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(photoUpload);
    const sending = call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    await reached(held, sending);
    unlist('bruno');
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    held.release();
    const r = await sending;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS], 'la foto non è stata tenuta, e il portale lo sa');
    assert.deepStrictEqual(files, {}, 'arrivata dopo lo svuotamento della cartella, è stata tolta');
    assert.ok(!accessOf('bruno') && !consentOf('bruno'));
  });

  await test('accesso tolto dal trainer: una foto già in viaggio viene tolta, e solo quella', async () => {
    // i dati del cliente restano (è stato tolto solo l'accesso), quello che arriva dopo no
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    files[`${TRAINER}/anna/${FOTO}-thumb`] = { type: 'image/jpeg', bytes: JPEG };
    files[`${TRAINER}/bruno/${FOTO}-full`] = { type: 'image/webp', bytes: WEBP };
    files[`${OTHER}/anna/${FOTO}-full`] = { type: 'image/webp', bytes: WEBP };
    let held = hold(photoUpload);
    let sending = call(TOKEN_ANNA, 'photo_put', fullPhoto);
    await reached(held, sending);
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'anna')).body, { ok: true });
    held.release();
    let r = await sending;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    assert.deepStrictEqual(Object.keys(files).sort(), [`${TRAINER}/anna/${FOTO}-thumb`, `${TRAINER}/bruno/${FOTO}-full`, `${OTHER}/anna/${FOTO}-full`].sort());

    // se nemmeno quella pulizia riesce la risposta è la stessa (il fatto resta scritto nei log del server)
    reset();
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    held = hold(photoUpload);
    sending = call(TOKEN_ANNA, 'photo_put', fullPhoto);
    await reached(held, sending);
    await coach('login-trainer', 'revoke', 'anna');
    intercept = ({ parsed, method }) => (parsed.pathname === '/storage/v1/object/coaching-photos' && method === 'DELETE' ? res(503, { message: 'guasto simulato' }) : null);
    held.release();
    r = await sending;
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
  });

  // ── …e proprio in quel momento un guasto di un momento dell'archivio ──
  // L'eliminazione ha già risposto «fatto» e l'app ha chiuso la richiesta: da lì nessuna
  // eliminazione riparte, quindi quello che la richiesta del cliente lascia online ci resterebbe.
  const accessRead = ({ parsed, method }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'GET';

  await test('cliente eliminato: se subito dopo la creazione del diario l\'accesso non si riesce a rileggere, il diario appena creato non resta', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    const held = hold(({ parsed, method }) => parsed.pathname.endsWith('/coaching_docs') && method === 'POST');
    const saving = call(TOKEN_ANNA, 'save', entry);
    await reached(held, saving);
    unlist('anna');
    assert.deepStrictEqual((await forget('anna')).body, { ok: true });
    settle('anna');   // l'app del trainer ha avuto «fatto» e chiude la richiesta
    let broken = 0;
    intercept = request => (accessRead(request) && broken++ === 0 ? res(503, { message: 'guasto simulato' }) : null);
    held.release();
    let r = await saving;
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1], 'un errore: il portale tiene le righe e le rimanda');
    assert.ok(!doc('log:anna'), 'il diario appena creato è stato tolto');
    assert.deepStrictEqual(blindDeletes, []);
    // il portale rimanda le stesse righe: l'accesso non c'è più e non nasce nulla
    r = await call(TOKEN_ANNA, 'save', entry);
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    r = await forget('anna');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.ok(!doc('log:anna') && !doc('client:anna') && !accessOf('anna') && !consentOf('anna'), 'di Anna non resta nulla');

    // lo stesso guasto senza nessuna eliminazione di mezzo: il diario si toglie lo stesso, e le
    // righe rimandate dal portale arrivano
    reset();
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    let created = false;
    broken = 0;
    intercept = request => {
      if (request.parsed.pathname.endsWith('/coaching_docs') && request.method === 'POST') created = true;
      return created && accessRead(request) && broken++ === 0 ? res(503, { message: 'guasto simulato' }) : null;
    };
    r = await call(TOKEN_ANNA, 'save', entry);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1]);
    assert.ok(!doc('log:anna'));
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'save', entry)).body, { ok: true });
    assert.strictEqual(doc('log:anna').data.dailyLogs[0].weight, 81.5);
  });

  await test('cliente eliminato: se dopo il caricamento la foto non si riesce a contare, il file appena caricato non resta', async () => {
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(photoUpload);
    const sending = call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    await reached(held, sending);
    unlist('bruno');
    assert.deepStrictEqual((await forget('bruno')).body, { ok: true });
    settle('bruno');   // l'app del trainer ha avuto «fatto» e chiude la richiesta
    // la scrittura che chiude il turno del caricamento e conta la foto non riesce
    let broken = 0;
    intercept = request => (accessWrite(request) && broken++ === 0 ? res(503, { message: 'guasto simulato' }) : null);
    held.release();
    let r = await sending;
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1], 'un errore: il portale tiene la foto e la rimanda');
    assert.deepStrictEqual(files, {}, 'il file appena caricato è stato tolto');
    r = await call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    assert.deepStrictEqual([r.status, r.body], [403, NO_ACCESS]);
    r = await forget('bruno');
    assert.deepStrictEqual([r.status, r.body], [409, NOT_PENDING]);
    assert.deepStrictEqual(files, {});
    assert.ok(!doc('log:bruno') && !doc('client:bruno') && !accessOf('bruno') && !consentOf('bruno'), 'di Bruno non resta nulla');
  });

  await test('una foto già consegnata (anche da un\'altra pagina) non si toglie se la chiusura del turno di una copia mandata di nuovo non riesce', async () => {
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    let r = await call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    const names = Object.keys(files);
    assert.strictEqual(names.length, 1);
    // la stessa foto rimandata (stesso nome: Storage la sovrascrive); la scrittura che chiude il turno non riesce
    let uploaded = false;
    let broken = 0;
    intercept = request => {
      if (photoUpload(request)) { uploaded = true; return null; }
      return uploaded && accessWrite(request) && broken++ === 0 ? res(503, { message: 'guasto simulato' }) : null;
    };
    r = await call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken, uploaded], [500, SERVER_ERROR, 1, true]);
    assert.ok(files[names[0]], 'la foto già consegnata resta online: l\'accesso c\'è, nulla dice che vada tolta');
  });

  await test('…e resta anche se subito dopo l\'accesso non si riesce a rileggere: nel dubbio non si toglie nulla', async () => {
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    let r = await call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    const names = Object.keys(files);
    assert.strictEqual(names.length, 1);
    let uploaded = false;
    let broken = 0;
    let unread = 0;
    intercept = request => {
      if (photoUpload(request)) { uploaded = true; return null; }
      if (uploaded && accessWrite(request) && broken++ === 0) return res(503, { message: 'guasto simulato' });
      if (uploaded && accessRead(request)) { unread++; return res(503, { message: 'guasto simulato' }); }
      return null;
    };
    r = await call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1]);
    assert.ok(unread > 0, 'l\'accesso si è provato a rileggere');
    assert.ok(files[names[0]], 'non si sa se l\'accesso c\'è ancora: la foto resta online');
  });

  await test('se dopo un guasto nemmeno la pulizia riesce resta scritto nei log del server, senza dati del cliente, e la risposta è l\'errore di prima', async () => {
    const logged = [];
    console.error = (...parts) => { logged.push(parts.map(String).join(' ')); };
    const linesOf = start => logged.filter(line => line.startsWith(start));
    const refuse = () => res(503, { message: 'guasto simulato' });
    // il diario appena creato: l'accesso non si riesce a rileggere, e nemmeno il diario si riesce a togliere
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    let created = false;
    let broken = 0;
    let refused = 0;
    intercept = request => {
      if (request.parsed.pathname.endsWith('/coaching_docs') && request.method === 'POST') created = true;
      if (created && accessRead(request) && broken++ === 0) return refuse();
      if (docRequest('log:anna', 'DELETE')(request)) { refused++; return refuse(); }
      return null;
    };
    let r = await call(TOKEN_ANNA, 'save', entry);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1], 'la risposta è l\'errore di prima');
    assert.ok(refused > 0 && doc('log:anna'), 'il diario si è provato a togliere, senza riuscirci');
    const diaryLines = linesOf('[coaching-portal] diario appena creato non tolto');
    assert.strictEqual(diaryLines.length, 1, 'il diario rimasto è scritto nei log del server');

    // la foto: l'accesso è stato tolto mentre era in viaggio, la chiusura del turno non riesce
    // e nemmeno il file appena caricato si riesce a togliere
    reset();
    sessions[TOKEN_BRUNO] = await enter(TOKEN_BRUNO);
    const held = hold(photoUpload);
    const sending = call(TOKEN_BRUNO, 'photo_put', fullPhoto);
    await reached(held, sending);
    assert.deepStrictEqual((await coach('login-trainer', 'revoke', 'bruno')).body, { ok: true });
    const mark = logged.length;
    broken = 0;
    refused = 0;
    intercept = request => {
      if (accessWrite(request) && broken++ === 0) return refuse();
      if (request.parsed.pathname === '/storage/v1/object/coaching-photos' && request.method === 'DELETE') { refused++; return refuse(); }
      return null;
    };
    held.release();
    r = await sending;
    intercept = null;
    assert.deepStrictEqual([r.status, r.body, broken], [500, SERVER_ERROR, 1], 'la risposta è l\'errore di prima');
    // (l'archivio delle foto riprova da sé qualche volta prima di arrendersi)
    assert.ok(refused > 0 && files[`${TRAINER}/bruno/${FOTO}-full`], 'il file si è provato a togliere, senza riuscirci');
    const photoLines = linesOf('[coaching-portal] foto appena caricata non tolta');
    assert.strictEqual(photoLines.length, 1, 'il file rimasto è scritto nei log del server');
    // l'errore che arriva fino in fondo è quello della chiusura del turno, non quello della pulizia
    const answered = logged.slice(mark).filter(line => line.startsWith('[coaching-portal] Errore'));
    assert.deepStrictEqual(answered, ['[coaching-portal] Errore database']);
    // nei log non c'è nulla del cliente: né chi è, né di quale trainer, né quale foto
    for (const line of [...diaryLines, ...photoLines]) {
      for (const secret of ['anna', 'bruno', TRAINER, FOTO, 'log:']) assert.ok(!line.includes(secret), `«${line}» contiene ${secret}`);
    }
  });

  // ── Password giusta e scritture che si accavallano ──
  const annaRow = () => accessOf('anna');
  /** un'altra richiesta cambia la riga dell'accesso di Anna (per esempio conta una foto) */
  const touchAnna = () => {
    annaRow().usage = { day: todayUtc(), photos: (annaRow().usage?.photos || 0) + 1 };
    annaRow().updated_at = stampNow();
  };
  const withFails = count => { annaRow().failed_count = count; annaRow().updated_at = stampNow(); };
  const counted = () => [annaRow().failed_count, annaRow().locked_until];

  await test('ingresso: password giusta alla quinta prova, ma la sessione non si riesce ad aprire: il tentativo non resta contato', async () => {
    withFails(4);
    // la riga cambia prima di ogni tentativo di aprire la sessione
    intercept = request => { if (loginWrite(request)) touchAnna(); return null; };
    let r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.deepStrictEqual([...counted(), annaRow().sessions], [4, null, []], 'il conto è quello di prima e non c\'è nessun blocco');
    r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    assert.strictEqual(r.status, 200, 'riprovando si entra');
    assert.deepStrictEqual(counted(), [0, null]);
    assert.deepStrictEqual(blindWrites, []);
    // una password sbagliata resta contata, e alla quinta scatta il blocco: come sempre
    reset();
    withFails(4);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: 'sbagliata' })).status, 401);
    assert.strictEqual(annaRow().failed_count, 5);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.auth, 'locked');
  });

  await test('ingresso: un guasto dell\'archivio proprio mentre si apre la sessione non lascia il blocco', async () => {
    withFails(4);
    let broken = 1;
    intercept = request => (loginWrite(request) && broken-- > 0 ? res(503, { message: 'guasto simulato' }) : null);
    const r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [500, SERVER_ERROR]);
    assert.deepStrictEqual(counted(), [4, null]);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 200);
  });

  await test('ingresso: dal conto si toglie solo il proprio tentativo, mai quelli degli altri, e non lo si fa mai risalire', async () => {
    // un errore contato nel frattempo da un'altra richiesta resta
    withFails(1);
    let first = true;
    intercept = request => {
      if (loginWrite(request)) {
        if (first) annaRow().failed_count = 3;   // 1 di prima + il tentativo prenotato + una password sbagliata arrivata da un altro dispositivo
        first = false;
        touchAnna();
      }
      return null;
    };
    let r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    intercept = null;
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual(counted(), [2, null]);
    // un conto già azzerato da un ingresso riuscito nel frattempo non risale
    reset();
    withFails(4);
    intercept = request => {
      if (loginWrite(request)) { annaRow().failed_count = 0; annaRow().locked_until = null; touchAnna(); }
      return null;
    };
    r = await raw(TOKEN_ANNA, 'login', { password: PASSWORD });
    intercept = null;
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual(counted(), [0, null]);
  });

  const passwordWrite = request => accessWrite(request) && String(request.opts.body).includes('"salt"');
  const clearing = request => accessWrite(request) && String(request.opts.body).startsWith('{"failed_count":0,"locked_until":null,"updated_at"');
  const changePassword = (session, password = 'una-password-nuova-1') => raw(TOKEN_ANNA, 'set_password', { password, current: PASSWORD }, session);

  await test('cambio password: se la riga cambia per altro prima della scrittura finale si riparte da com\'è adesso', async () => {
    // quinta prova, password attuale giusta; un'altra richiesta scrive sulla riga un attimo prima
    const session = await enter(TOKEN_ANNA);
    withFails(4);
    let once = true;
    intercept = request => { if (once && passwordWrite(request)) { once = false; touchAnna(); } return null; };
    const r = await changePassword(session);
    intercept = null;
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([...counted(), annaRow().sessions.length], [0, null, 1]);
    assert.deepStrictEqual(annaRow().usage, { day: todayUtc(), photos: 1 }, 'quello che l\'altra richiesta aveva scritto è rimasto');
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, r.body.session)).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: 'una-password-nuova-1' })).status, 200);
    assert.strictEqual((await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).status, 401, 'la password di prima non vale più');
    assert.deepStrictEqual(blindWrites, []);
  });

  await test('cambio password: se la riga continua a cambiare si chiede di riprovare, senza lasciare il cliente bloccato', async () => {
    const session = await enter(TOKEN_ANNA);
    withFails(4);
    intercept = request => { if (passwordWrite(request)) touchAnna(); return null; };
    const r = await changePassword(session);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.deepStrictEqual([...counted(), annaRow().hash], [4, null, HASH], 'conto com\'era, nessun blocco, password non cambiata');
    assert.strictEqual((await changePassword(session)).status, 200, 'riprovando riesce');
  });

  await test('cambio password: password nuova uguale a quella attuale, e l\'azzeramento del conto non si perde', async () => {
    // rifiutata, ma quella attuale era giusta: una scrittura accavallata non deve lasciare l'errore contato
    let session = await enter(TOKEN_ANNA);
    withFails(4);
    let once = true;
    intercept = request => { if (once && clearing(request)) { once = false; touchAnna(); } return null; };
    let r = await changePassword(session, PASSWORD);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body.auth], [400, 'weak']);
    assert.deepStrictEqual(counted(), [0, null]);
    // se nemmeno riprovando si riesce a scriverlo, si chiede di riprovare e l'errore prenotato si toglie comunque
    reset();
    session = await enter(TOKEN_ANNA);
    withFails(4);
    intercept = request => { if (clearing(request)) touchAnna(); return null; };
    r = await changePassword(session, PASSWORD);
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.deepStrictEqual(counted(), [4, null]);
  });

  await test('cambio password: se la sessione di chi chiede viene chiusa nel frattempo la password non cambia', async () => {
    const session = await enter(TOKEN_ANNA);
    withFails(2);
    const held = hold(passwordWrite);
    const changing = changePassword(session);
    await reached(held, changing);
    assert.deepStrictEqual((await raw(TOKEN_ANNA, 'logout', undefined, session)).body, { ok: true });
    held.release();
    const r = await changing;
    assert.deepStrictEqual([r.status, r.body], [409, AGAIN]);
    assert.deepStrictEqual([annaRow().hash, annaRow().sessions, ...counted()], [HASH, [], 2, null], 'e la password attuale, che era giusta, non resta contata come errore');
  });

  await test('prima password scelta dal cliente: una scrittura accavallata non fa perdere la scelta', async () => {
    Object.assign(annaRow(), { must_change: true, updated_at: stampNow() });
    const limited = (await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.session;
    let once = true;
    intercept = request => { if (once && passwordWrite(request)) { once = false; touchAnna(); } return null; };
    const r = await raw(TOKEN_ANNA, 'set_password', { password: 'la-mia-password-nuova' }, limited);
    intercept = null;
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([annaRow().must_change, annaRow().sessions.length], [false, 1]);
    assert.strictEqual((await raw(TOKEN_ANNA, 'get', undefined, r.body.session)).status, 200);
    assert.deepStrictEqual(blindWrites, []);
  });

  // ── Consenso: la frase che si accetta ──
  await test('consenso: la frase che il cliente accetta nomina gli stessi dati sulla salute del testo', async () => {
    const terms = consentLib.consentTerms({ name: 'Coach Prova' });
    assert.strictEqual(
      terms.accept,
      'Ho letto e do il mio consenso al trattamento dei miei dati, compresi quelli sulla salute (peso, misure, foto, allergie e infortuni), per le finalità descritte qui sopra.'
    );
    assert.ok(terms.points.find(point => point.title === 'Quali dati').text.endsWith('Peso, misure, foto, allergie e infortuni sono dati che riguardano la salute.'));
    assert.strictEqual(consentLib.CONSENT_VERSION, '2026-12-01', 'la versione resta quella con cui la sezione esce la prima volta');
    // ed è la frase che arriva al portale
    db.coaching_client_consent = [];
    assert.strictEqual((await call(TOKEN_ANNA, 'get')).body.consent.accept, terms.accept);
  });

  // ── Check-in mandati di nuovo ──
  const [F1, F2, F3, F4] = [1, 2, 3, 4].map(n => `55555555-aaaa-4bbb-8ccc-00000000000${n}`);
  const checkin = extra => ({ id: 'chk-foto-0001', date: '2026-11-30', weight: 60, notes: 'prima', scores: { energia: 4 }, ...extra });
  const storedCheckin = (id, clientId = 'anna') => doc(`log:${clientId}`).data.checkins.find(c => c.id === id);
  const sendCheckins = (rows, token = TOKEN_ANNA) => call(token, 'save', { checkins: rows });

  await test('save: un check-in mandato di nuovo senza foto tiene quelle già registrate', async () => {
    assert.deepStrictEqual((await sendCheckins([checkin({ photos: { fronte: F1, lato: F2, retro: F3 } })])).body, { ok: true });
    // la stessa copia rimandata senza foto (da una pagina che non le ha più sul telefono)
    assert.deepStrictEqual((await sendCheckins([checkin({ weight: 60.4, notes: 'dopo', scores: { fame: 2 } })])).body, { ok: true });
    assert.deepStrictEqual(storedCheckin('chk-foto-0001').photos, { fronte: F1, lato: F2, retro: F3 });
    assert.deepStrictEqual(
      [storedCheckin('chk-foto-0001').weight, storedCheckin('chk-foto-0001').notes, storedCheckin('chk-foto-0001').scores],
      [60.4, 'dopo', { fame: 2 }],
      'tutto il resto è quello della copia nuova'
    );
    // …anche con un elenco di foto vuoto, o con nomi che non sono quelli di una foto
    for (const photos of [{}, null, 'nessuna', { fronte: '../../x', lato: 42, sopra: F4 }]) {
      assert.deepStrictEqual((await sendCheckins([checkin({ photos })])).body, { ok: true });
      assert.deepStrictEqual(storedCheckin('chk-foto-0001').photos, { fronte: F1, lato: F2, retro: F3 }, JSON.stringify(photos));
    }
    assert.strictEqual(doc('log:anna').data.checkins.length, 1, 'è sempre lo stesso check-in');
    // un identificativo nuovo viene registrato così com'è stato mandato, con o senza foto
    await sendCheckins([{ id: 'chk-foto-0003', date: '2026-12-01', weight: 61 }, { id: 'chk-foto-0004', date: '2026-12-01', weight: 61, photos: { lato: F2 } }]);
    assert.strictEqual(storedCheckin('chk-foto-0003').photos, undefined);
    assert.deepStrictEqual(storedCheckin('chk-foto-0004').photos, { lato: F2 });
    assert.deepStrictEqual(doc('log:anna').data.checkins.map(c => c.id), ['chk-foto-0001', 'chk-foto-0003', 'chk-foto-0004']);
    // le foto non passano da un cliente all'altro, nemmeno con lo stesso identificativo
    await sendCheckins([checkin({})], TOKEN_BRUNO);
    assert.strictEqual(storedCheckin('chk-foto-0001', 'bruno').photos, undefined);
    // pesi e pasti del giorno, invece, sono sempre quelli dell'ultima copia
    await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-12-01', weight: 60, meals: [true, true] }] });
    await call(TOKEN_ANNA, 'save', { dailyLogs: [{ date: '2026-12-01', weight: null, meals: [] }] });
    assert.deepStrictEqual([doc('log:anna').data.dailyLogs[0].weight, doc('log:anna').data.dailyLogs[0].meals], [null, []]);
  });

  await test('save: un check-in mandato di nuovo con una foto diversa cambia solo quella posizione', async () => {
    await sendCheckins([checkin({ photos: { fronte: F1, lato: F2, retro: F3 } })]);
    await sendCheckins([checkin({ photos: { lato: F4 } })]);
    assert.deepStrictEqual(storedCheckin('chk-foto-0001').photos, { fronte: F1, lato: F4, retro: F3 });
    // un check-in con una foto sola che ne riceve un'altra: restano tutte e due
    await sendCheckins([{ id: 'chk-foto-0002', date: '2026-12-01', weight: 61, photos: { retro: F3 } }]);
    await sendCheckins([{ id: 'chk-foto-0002', date: '2026-12-01', weight: 61, photos: { fronte: F1 } }]);
    assert.deepStrictEqual(storedCheckin('chk-foto-0002').photos, { fronte: F1, retro: F3 });
    // due copie dello stesso check-in nella stessa richiesta: vale l'ultima, con le foto di tutte e due
    await sendCheckins([
      { id: 'chk-foto-0005', date: '2026-12-01', weight: 61, photos: { fronte: F1 } },
      { id: 'chk-foto-0005', date: '2026-12-01', weight: 62, photos: { lato: F2 } }
    ]);
    assert.deepStrictEqual([storedCheckin('chk-foto-0005').weight, storedCheckin('chk-foto-0005').photos], [62, { fronte: F1, lato: F2 }]);
    assert.strictEqual(doc('log:anna').data.checkins.length, 3);
  });

  // ── Rileggere una foto ──
  const MISSING = { error: 'Foto non trovata', missing: true };
  const LATER = { error: 'Foto non disponibile in questo momento. Riprova tra poco.', retry: true };
  const readBack = (size = 'full') => call(TOKEN_ANNA, 'photo_get', { id: FOTO, size });

  await test('foto: rileggendo una foto, «non c\'è» si risponde solo quando lo dice l\'archivio, e in modo riconoscibile', async () => {
    files[`${TRAINER}/anna/${FOTO}-full`] = { type: 'image/webp', bytes: WEBP };
    // una foto che non esiste: 404 con «missing», che il portale distingue da «link non valido»
    let r = await readBack('thumb');
    assert.deepStrictEqual([r.status, r.body], [404, MISSING]);
    assert.deepStrictEqual((await raw('codicemaivisto000000', 'photo_get', { id: FOTO, size: 'full' })).body, { error: 'Link non valido o scaduto' }, 'un link che non vale non dice «missing»');
    for (const [status, body] of [
      [400, { statusCode: '404', error: 'not_found', message: 'Object not found' }], [404, { statusCode: '404', error: 'not_found', message: 'Object not found' }],
      [404, { code: 'NoSuchKey', message: 'The specified key does not exist.' }], [400, { statusCode: 404, error: 'Not found' }]
    ]) {
      let asked = 0;
      intercept = request => (photoRead(request) ? (asked++, res(status, body)) : null);
      r = await readBack();
      assert.deepStrictEqual([r.status, r.body, asked], [404, MISSING, 1], `l'archivio dice che manca: ${status} ${JSON.stringify(body)}`);
    }
    intercept = null;
    // quando c'è si legge sempre e solo dalla cartella di quel cliente
    calls = [];
    r = await readBack();
    assert.deepStrictEqual([r.status, r.body], [200, { type: 'image/webp', data: b64(WEBP) }]);
    assert.deepStrictEqual(calls.filter(c => c.includes(' foto ')), [`GET foto ${TRAINER}/anna/${FOTO}-full`]);
  });

  await test('foto: se l\'archivio delle foto non risponde bene la lettura chiede di riprovare, mai «non c\'è»', async () => {
    sessions[TOKEN_ANNA] = await enter(TOKEN_ANNA);
    files[`${TRAINER}/anna/${FOTO}-full`] = { type: 'image/webp', bytes: WEBP };
    // ogni risposta che non sia «questa foto non esiste» è un guasto: due nuovi tentativi, poi «riprova più tardi»
    for (const [status, body] of [
      [500, { statusCode: '500', error: 'Internal', message: 'Internal Server Error' }], [503, { code: 'SlowDown', message: 'x' }],
      [429, { statusCode: '429', error: 'Too many requests' }], [504, '<html>gateway timeout</html>'],
      [401, { statusCode: '401', error: 'Unauthorized' }], [403, { statusCode: '403', error: 'Unauthorized' }],
      [400, { statusCode: '400', error: 'InvalidRequest', message: 'x' }],
      // un 404 che non arriva dall'archivio delle foto (indirizzo sbagliato, servizio non raggiungibile) non dice nulla sulla foto
      [404, '<html>Not Found</html>'], [404, { message: 'no Route matched with those values' }], [404, null]
    ]) {
      let asked = 0;
      intercept = request => (photoRead(request) ? (asked++, res(status, body)) : null);
      const r = await readBack();
      assert.deepStrictEqual([r.status, r.body, asked], [502, LATER, 3], `l'archivio risponde ${status} ${JSON.stringify(body)}`);
    }
    // rete caduta, risposta vuota, qualcosa che non è una foto, un peso che nessuna foto ha
    const odd = bytes => ({ ok: true, status: 200, headers: { get: () => 'image/webp' }, arrayBuffer: async () => bytes });
    const page = Buffer.from('<html>pagina di errore</html>');
    for (const answer of [
      () => { throw new TypeError('fetch failed'); }, () => odd(new ArrayBuffer(0)),
      () => odd(page.buffer.slice(page.byteOffset, page.byteOffset + page.length)), () => odd(new ArrayBuffer(2 * 1024 * 1024 + 1))
    ]) {
      let asked = 0;
      intercept = request => (photoRead(request) ? (asked++, answer()) : null);
      const r = await readBack();
      assert.deepStrictEqual([r.status, r.body, asked], [502, LATER, 3]);
    }
    assert.ok(files[`${TRAINER}/anna/${FOTO}-full`], 'la foto è sempre stata al suo posto');
    // un guasto di un momento: si riprova da soli e la foto arriva
    let failures = 2;
    intercept = request => (photoRead(request) && failures-- > 0 ? res(503, {}) : null);
    const r = await readBack();
    intercept = null;
    assert.deepStrictEqual([r.status, r.body], [200, { type: 'image/webp', data: b64(WEBP) }]);
  });

  // ── Sessione con la password temporanea: dura pochi minuti ──
  await test('password temporanea: la sessione per sceglierne una propria dura al massimo 30 minuti, quella normale 90 giorni', async () => {
    const now = Date.now();
    const limitedRecord = auth.newSession(true, now).record;
    const fullRecord = auth.newSession(false, now).record;
    assert.strictEqual(limitedRecord.limited, true);
    assert.ok(limitedRecord.exp > now && limitedRecord.exp <= now + 30 * 60_000, 'provvisoria: al massimo 30 minuti');
    assert.strictEqual(fullRecord.exp, now + auth.SESSION_DAYS * 86400000, 'normale: 90 giorni come prima');
    assert.ok(!('limited' in fullRecord));

    // dal portale: ingresso con la temporanea → sessione che scade entro 30 minuti
    Object.assign(accessOf('anna'), { must_change: true });
    const before = Date.now();
    const limited = (await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.session;
    const stored = accessOf('anna').sessions.find(s => s.h === auth.sha256(limited));
    assert.ok(stored.limited && stored.exp <= Date.now() + 30 * 60_000 && stored.exp >= before + 30 * 60_000 - 1000);
    // passati i 30 minuti (qui: la scadenza portata indietro) la sessione non vale più, nemmeno
    // per scegliere la password: si deve rimettere quella temporanea
    stored.exp = Date.now() - 1000;
    const late = await raw(TOKEN_ANNA, 'set_password', { password: 'la-mia-password-nuova' }, limited);
    assert.deepStrictEqual([late.status, late.body.auth], [401, 'login']);
    assert.strictEqual(accessOf('anna').must_change, true, 'nessuna password cambiata');
    assert.strictEqual(accessOf('anna').hash, HASH);
    // con la temporanea rimessa si sceglie la propria, e la sessione che ne esce dura 90 giorni
    const again = (await raw(TOKEN_ANNA, 'login', { password: PASSWORD })).body.session;
    const done = await raw(TOKEN_ANNA, 'set_password', { password: 'la-mia-password-nuova' }, again);
    assert.strictEqual(done.status, 200);
    const full = accessOf('anna').sessions.find(s => s.h === auth.sha256(done.body.session));
    assert.ok(!full.limited && full.exp > Date.now() + 89 * 86400000);
  });

  // ── Foto: tetto totale della cartella del cliente ──
  await test('foto: la cartella di un cliente ha un tetto totale; oltre, «archivio pieno» e nulla di caricato', async () => {
    const folder = `${TRAINER}/anna`;
    const fill = (count, size = 10) => {
      for (let i = 0; i < count; i++) files[`${folder}/riempi${String(i).padStart(6, '0')}-full`] = { type: 'image/webp', bytes: { length: size } };
    };
    // 1499 file: c'è ancora posto per uno
    fill(1499);
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).body, { ok: true });
    assert.ok(files[`${folder}/${FOTO}-full`]);
    // 1500 file: un file NUOVO non entra
    const usageBefore = { ...accessOf('anna').usage };
    const mark = calls.length;
    const full = await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'thumb', data: b64(JPEG) });
    assert.deepStrictEqual([full.status, full.body], [413, { error: 'Archivio del cliente pieno.', full: true }], 'il portale lo legge come «pieno» e tiene il check-in');
    assert.ok(!files[`${folder}/${FOTO}-thumb`], 'nulla di caricato');
    assert.ok(!calls.slice(mark).some(c => c.startsWith('POST foto')), 'nessun caricamento partito');
    assert.ok(!calls.slice(mark).some(c => c.startsWith('elimina foto')), 'nessuna foto tolta per fare spazio');
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: usageBefore.photos }, 'nessuna foto contata e il turno liberato subito');
    // rimandare un file che c'è già non aggiunge nulla: passa
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).body, { ok: true }, 'stesso nome: passa anche con la cartella piena');
    // gli altri clienti non ne risentono
    assert.deepStrictEqual((await call(TOKEN_BRUNO, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).body, { ok: true });

    // lo stesso per il peso: oltre 800 MB un file nuovo non entra
    reset();
    files[`${folder}/grande0001-full`] = { type: 'image/webp', bytes: { length: 800 * 1024 * 1024 - 10 } };
    const heavy = await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) });
    assert.deepStrictEqual([heavy.status, heavy.body.full], [413, true]);
    files[`${folder}/grande0001-full`] = { type: 'image/webp', bytes: { length: 800 * 1024 * 1024 - 1000 } };
    assert.strictEqual((await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) })).status, 200, 'sotto il tetto entra');

    // l'elenco della cartella non si legge: errore (il portale riprova), turno liberato, nulla di caricato
    reset();
    intercept = request => (photoListing(request) ? res(503, { message: 'guasto simulato' }) : null);
    const broken = await call(TOKEN_ANNA, 'photo_put', { id: FOTO, size: 'full', data: b64(WEBP) });
    intercept = null;
    assert.deepStrictEqual([broken.status, broken.body], [500, { error: 'Errore del server' }]);
    assert.deepStrictEqual(files, {});
    assert.deepStrictEqual(accessOf('anna').usage, { day: todayUtc(), photos: 0 });
  });

  // ── Check-in del coach: al portale solo giorno e peso ──
  await test('get: dei check-in inseriti dal coach arrivano solo giorno e peso, mai note, aderenza o misure', async () => {
    doc('client:anna').data.checkins = [
      { id: 'c-coach', clientId: 'anna', date: '2026-11-10', weight: 61, notes: 'NOTA DEL COACH: sospetto abbuffate', adherence: 40,
        waist: 80, hips: 95, chest: 90, thigh: 55, arm: 30, scores: { energia: 2 }, photos: { fronte: 'fotoaaaa1' }, byClient: false },
      { id: 'c-coach-2', clientId: 'anna', date: '2026-11-17', notes: 'senza peso' }
    ];
    await call(TOKEN_ANNA, 'save', { checkins: [{ id: 'c-cliente-1', date: '2026-11-20', weight: 59.5, notes: 'scritto da me', waist: 79, scores: { energia: 4 } }] });
    const r = await call(TOKEN_ANNA, 'get');
    assert.strictEqual(r.status, 200);
    const [coachRow, coachRow2, clientRow] = r.body.checkins;
    assert.deepStrictEqual(coachRow, { id: 'c-coach', clientId: 'anna', date: '2026-11-10', weight: 61 });
    assert.deepStrictEqual(coachRow2, { id: 'c-coach-2', clientId: 'anna', date: '2026-11-17', weight: null });
    for (const secret of ['NOTA DEL COACH', 'senza peso', '"adherence":40', '"hips":95', 'fotoaaaa1']) assert.ok(!r.raw.includes(secret), 'non deve uscire: ' + secret);
    // i check-in del cliente arrivano come li ha scritti lui
    assert.strictEqual(clientRow.id, 'c-cliente-1');
    assert.deepStrictEqual([clientRow.notes, clientRow.waist, clientRow.scores], ['scritto da me', 79, { energia: 4 }]);
    // la scheda del coach non cambia
    assert.strictEqual(doc('client:anna').data.checkins[0].notes, 'NOTA DEL COACH: sospetto abbuffate');
  });

  // ── kcal e macro nascosti: non arrivano al telefono ──
  await test('get: con «mostra kcal e macro» spento il piano arriva senza kcal e macro; acceso, come prima', async () => {
    const week = () => ({
      week: 1, variant: 'A', kcal: 2827, c: 349.8, p: 200.4, f: 69.6,
      meals: [{ type: 'colazione', title: '', kcal: 475, c: 60.1, p: 30.2, f: 12.3, items: [{ name: 'Riso', grams: 80, note: '' }] }],
      shopping: [{ name: 'Riso', grams: 560 }]
    });
    const nutrition = showMacros => ({ id: 'nutrition:anna', clientId: 'anna', kind: 'nutrition', planName: 'Piano di Anna', showMacros, menus: [week(), week()] });
    const training = { id: 'training:anna', clientId: 'anna', kind: 'training', planName: 'Scheda', showMacros: false, kcal: 5 };
    doc('client:anna').data.published = [nutrition(false), training];
    let r = await call(TOKEN_ANNA, 'get');
    const hidden = r.body.published.find(d => d.kind === 'nutrition');
    for (const w of hidden.menus) {
      assert.deepStrictEqual([w.kcal, w.c, w.p, w.f], [0, 0, 0, 0]);
      for (const m of w.meals) assert.deepStrictEqual([m.kcal, m.c, m.p, m.f], [0, 0, 0, 0]);
      assert.deepStrictEqual(w.meals[0].items, [{ name: 'Riso', grams: 80, note: '' }], 'gli alimenti e i grammi restano');
      assert.deepStrictEqual(w.shopping, [{ name: 'Riso', grams: 560 }]);
    }
    for (const n of ['2827', '349.8', '475', '60.1']) assert.ok(!r.raw.includes(n), 'non deve uscire: ' + n);
    assert.deepStrictEqual(r.body.published.find(d => d.kind === 'training'), training, 'la scheda di allenamento non si tocca');
    assert.strictEqual(doc('client:anna').data.published[0].menus[0].kcal, 2827, 'il piano salvato (che serve al coach) non cambia');

    doc('client:anna').data.published = [nutrition(true)];
    r = await call(TOKEN_ANNA, 'get');
    assert.deepStrictEqual(r.body.published, [nutrition(true)], 'con kcal e macro visibili il piano arriva identico');
    // un piano pubblicato prima che esistesse la scelta (senza showMacros) arriva identico
    const legacy = { ...nutrition(true) };
    delete legacy.showMacros;
    doc('client:anna').data.published = [legacy];
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'get')).body.published, [legacy]);
  });

  // ── Sezione e accesso letti insieme ──
  await test('sezione e accesso si leggono insieme; un errore sull\'accesso conta solo se la sezione è attiva', async () => {
    const accessRead = ({ parsed, method }) => parsed.pathname.endsWith('/coaching_client_access') && method === 'GET';
    // sezione spenta: l'accesso non conta, anche se la sua lettura non riesce
    intercept = request => (accessRead(request) ? res(500, { message: 'guasto simulato' }) : null);
    assert.deepStrictEqual((await call(TOKEN_CARLA, 'status')).body, { active: false });
    assert.deepStrictEqual((await call(TOKEN_CARLA, 'get')).body, { error: 'Sezione non attiva', inactive: true });
    // sezione attiva: un errore sull'accesso è un errore, mai «nessun accesso»
    const r = await call(TOKEN_ANNA, 'status');
    assert.deepStrictEqual([r.status, r.body], [500, { error: 'Errore del server' }]);
    intercept = null;
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: true });
    // le due letture partono insieme: nessuna aspetta l'altra
    let inFlight = 0;
    let both = false;
    intercept = async ({ parsed, method }) => {
      if (method !== 'GET' || !/\/(coaching_access|coaching_client_access)$/.test(parsed.pathname)) return null;
      inFlight++;
      await new Promise(resolve => setImmediate(resolve));
      if (inFlight === 2) both = true;
      await new Promise(resolve => setImmediate(resolve));
      inFlight--;
      return null;
    };
    assert.deepStrictEqual((await call(TOKEN_ANNA, 'status')).body, { active: true });
    intercept = null;
    assert.ok(both, 'le due letture erano in corso nello stesso momento');
  });

  finished = true;
  if (failed.length) {
    console.log(`Portale della sezione alimentazione e allenamento: ${failed.length} prove NON superate su ${passed + failed.length}`);
    for (const name of failed) console.log('  - ' + name);
    process.exit(1);
  }
  console.log(`Portale della sezione alimentazione e allenamento: tutte le ${passed} prove superate`);
})().catch(error => { console.error = quiet; console.error('FALLITO:', error); process.exit(1); });
