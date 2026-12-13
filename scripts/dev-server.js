#!/usr/bin/env node
/**
 * FitFlow — server di sviluppo locale (NON viene pubblicato: netlify pubblica solo dist/).
 *
 * Serve la cartella dist/ e finge il minimo indispensabile di Supabase e delle
 * funzioni Netlify, così l'app si può provare sul proprio computer con login,
 * salvataggio cloud e portale cliente, senza toccare i dati veri.
 *
 * USO:   npm run dev          → http://127.0.0.1:8770/app.html
 *        (le credenziali di prova sono in scripts/dev-seed.json)
 *
 * Tutto resta in memoria: riavviando il server si riparte dai dati di prova.
 *
 * Serve anche la sezione «Alimentazione e allenamento» (dist/coaching/, preparata
 * da scripts/build-coaching.js) e ne finge le tabelle: coaching_access (chi può
 * usarla: qui l'account di prova), coaching_docs (i suoi dati),
 * coaching_client_access (le password dei clienti, solo impronte) e
 * coaching_client_consent (il consenso dei clienti al trattamento dei dati). Le due
 * funzioni Netlify della sezione (coaching-portal e coaching-access) qui girano per davvero.
 *
 * DOVE CONTA, RISPONDE COME IL PROGETTO VERO (non più largo: quello che passa qui deve
 * passare anche online). Per le tabelle della sezione:
 *   • con il login di un trainer i diari dei clienti («log:ID») si leggono soltanto:
 *     crearne uno è rifiutato (403, codice 42501), modificarlo o eliminarlo non tocca
 *     nessuna riga (risposta 200 con un elenco vuoto, senza errore). Lo stesso vale per
 *     chi non ha la sezione attiva. Li scrivono e li eliminano solo le funzioni;
 *   • con il login di un trainer le foto si leggono soltanto: eliminarle non toglie nulla
 *     (200 con un elenco vuoto). Le eliminano solo le funzioni;
 *   • una colonna che non esiste è un errore (400, PGRST204), non viene ignorata;
 *   • un documento oltre i 3 MB è rifiutato (400, codice 23514);
 *   • al massimo 1000 righe per richiesta; modifiche ed eliminazioni senza filtro rifiutate;
 *   • un filtro con un operatore che questo server non conosce è un errore, non «tutte le righe».
 *
 * DAL TELEFONO: avviato con FITFLOW_LAN=1 il server risponde anche agli altri
 * dispositivi della stessa rete Wi-Fi e offre la pagina /prova, con i link ai portali
 * dei clienti finti (così sul telefono basta digitare un indirizzo corto). Serve a
 * provare la fotocamera nel check-in. Senza quella variabile resta chiuso al computer.
 */
'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
// (FITFLOW_DIST serve alle prove, che usano una cartella provvisoria al posto di dist/)
const DIST = process.env.FITFLOW_DIST ? path.resolve(process.env.FITFLOW_DIST) : path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 8770);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SEED = JSON.parse(fs.readFileSync(path.join(__dirname, 'dev-seed.json'), 'utf8'));
// Chiave di servizio finta: la usa la funzione coaching-portal (quella vera) per parlare con
// questo archivio finto. Fuori da questo server non vale nulla.
const SERVICE_KEY = 'chiave-di-servizio-di-prova';

// ── Prova dal telefono ───────────────────────────────────────────────
const LAN = process.env.FITFLOW_LAN === '1';
/** l'indirizzo di questo computer nella rete di casa (prima la Wi-Fi del Mac) */
function lanAddress() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const net of list || []) if (net.family === 'IPv4' && !net.internal) found.push({ name, address: net.address });
  }
  found.sort((a, b) => Number(b.name === 'en0') - Number(a.name === 'en0'));
  return found[0] ? found[0].address : '';
}
const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const { buildDemoState } = require('./demo-data');

// ── Dati in memoria ──────────────────────────────────────────────────
const db = {
  users: new Map(),        // email → { id, email, password }
  sessions: new Map(),     // access_token → userId
  refresh: new Map(),      // refresh_token → userId
  states: new Map(),       // userId → { app_data, updated_at, created_at }
  messages: [],            // client_messages
  coachingAccess: new Set(), // coaching_access: id degli account con la sezione attiva
  coachingDocs: [],        // coaching_docs: { user_id, doc, data, created_at, updated_at }
  coachingClientAccess: [], // coaching_client_access: accesso dei clienti (leggibile solo con la chiave di servizio)
  coachingClientConsent: [], // coaching_client_consent: consenso dei clienti al trattamento dei dati (solo chiave di servizio)
  photos: new Map(),       // archivio foto finto: «trainer/cliente/foto-full» → { type, bytes }
  gone: new Set(),         // access_token di account eliminati (il login non vale più)
  deleteAccountMode: '',   // prova dell'eliminazione account: vedi handleDeleteAccount
  apiDown: false,          // true = le API non rispondono (simula assenza di rete)
  siteDown: false,         // true = non risponde nemmeno il sito (prova dell'app senza rete)
  log: []                  // ultime chiamate API, per i test
};

// Un istante in milionesimi di secondo scritto come lo restituisce l'archivio vero («…123456+00:00»)
function stampOf(micros) {
  return new Date(Math.floor(micros / 1000)).toISOString().replace('Z', `${String(micros % 1000).padStart(3, '0')}+00:00`);
}

function microNow() {
  // Come Postgres: precisione al microsecondo, e ogni scrittura ha un momento successivo a
  // quello della scrittura prima. Le funzioni della sezione confrontano le versioni dei
  // documenti per sapere quale è stato scritto prima (per esempio la scheda di un cliente e
  // l'elenco): due scritture nello stesso millesimo non devono mai risultare in ordine inverso.
  // (Prima i milionesimi erano un contatore che ogni mille scritture ripartiva da zero.)
  microNow.last = Math.max(Date.now() * 1000, (microNow.last || 0) + 1);
  return stampOf(microNow.last);
}

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function makeSession(user) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const access = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated', exp })}.${crypto.randomBytes(16).toString('base64url')}`;
  const refresh = crypto.randomBytes(12).toString('base64url');
  db.sessions.set(access, user.id);
  db.refresh.set(refresh, user.id);
  return {
    access_token: access,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: exp,
    refresh_token: refresh,
    user: publicUser(user)
  };
}

function publicUser(user) {
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: '2026-01-01T00:00:00Z',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    created_at: '2026-01-01T00:00:00Z'
  };
}

function createUser(email, password) {
  const user = { id: crypto.randomUUID(), email: String(email).toLowerCase(), password };
  db.users.set(user.email, user);
  return user;
}

function userFromRequest(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const id = db.sessions.get(token);
  if (!id) return null;
  return [...db.users.values()].find(u => u.id === id) || null;
}

function seed() {
  const user = createUser(SEED.email, SEED.password);
  db.states.set(user.id, { app_data: buildDemoState(Number(SEED.demoClients || 40)), updated_at: microNow(), created_at: microNow() });
  // L'account di prova ha la sezione alimentazione e allenamento attiva; un account
  // creato dalla pagina di registrazione no (così si prova anche quel caso).
  db.coachingAccess.add(user.id);
}
seed();

// ── Utilità HTTP ─────────────────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
  'Access-Control-Expose-Headers': 'content-range'
};

function send(res, status, body, headers = {}) {
  const payload = body === null || body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...headers });
  res.end(payload);
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); } catch (_) { resolve({}); }
    });
  });
}

// Le intestazioni di sicurezza scritte in netlify.toml valgono anche qui: così un
// blocco del browser (CSP) si scopre in locale e non dopo la pubblicazione.
function readNetlifyHeaders() {
  const rules = [];
  let current = null;
  try {
    for (const line of fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8').split('\n')) {
      const text = line.trim();
      if (text === '[[headers]]') { current = { path: '', values: {} }; rules.push(current); continue; }
      if (text.startsWith('[') && text !== '[headers.values]') { current = null; continue; }
      if (!current || !text || text.startsWith('#')) continue;
      const match = text.match(/^([A-Za-z-]+|for)\s*=\s*"(.*)"$/);
      if (!match) continue;
      if (match[1] === 'for') current.path = match[2];
      else current.values[match[1]] = match[2];
    }
  } catch (_) {}
  return rules;
}
const NETLIFY_HEADERS = readNetlifyHeaders();
function securityHeadersFor(pathname) {
  const out = {};
  // Come su Netlify: «/x/*» vale per tutto ciò che inizia con «/x/», le altre regole solo
  // per quell'indirizzo. Le regole più in basso in netlify.toml prevalgono.
  NETLIFY_HEADERS.forEach(rule => {
    const prefix = rule.path.endsWith('/*') ? rule.path.slice(0, -1) : null;
    if (rule.path === pathname || (prefix !== null && pathname.startsWith(prefix))) Object.assign(out, rule.values);
  });
  delete out['Strict-Transport-Security']; // in locale non c'è https
  delete out['Cache-Control'];
  return out;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff' };

const isFile = file => fs.existsSync(file) && fs.statSync(file).isFile();

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  // Come su Netlify, le intestazioni si scelgono dall'indirizzo richiesto, non dal file servito
  const requested = rel;
  // Sezione alimentazione e allenamento: come le regole [[redirects]] di netlify.toml,
  // gli indirizzi interni che non sono file rispondono con la pagina della sezione.
  // Tranne sotto /coaching/assets/: lì ci sono solo file compilati, con un nome che cambia
  // a ogni pubblicazione. Se un file non c'è (una scheda rimasta aperta da prima ne chiede
  // uno vecchio) la risposta è «non trovato», non la pagina al posto del codice.
  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Non trovato');
  };
  if ((rel === '/coaching' || rel.startsWith('/coaching/')) && !isFile(path.join(DIST, rel))) {
    if (rel.startsWith('/coaching/assets/')) return notFound();
    rel = '/coaching/index.html';
  }
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return notFound();
  const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...securityHeadersFor(requested) };
  if (rel === '/client.html') {
    // Il portale cliente ha l'indirizzo del cloud vero scritto dentro: in locale
    // deve parlare con questo server finto, mai con i dati reali.
    const page = fs.readFileSync(file, 'utf8').replace(/https:\/\/[a-z0-9]+\.supabase\.co/g, `http://${req.headers.host || `127.0.0.1:${PORT}`}`);
    res.writeHead(200, headers);
    res.end(page);
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

// ── Come risponde PostgREST ──────────────────────────────────────────
const MAX_ROWS = 1000;                  // righe per richiesta, come sul progetto vero
const MAX_DOC_BYTES = 3000000;          // limite di coaching_docs (constraint coaching_docs_size)
const QUERY_WORDS = ['select', 'order', 'on_conflict', 'limit', 'offset', 'columns'];

// Le colonne delle tabelle della sezione, come le crea
// supabase/migrations/20261130190000_coaching_section.sql
// (tests/sezione-coaching.test.js controlla che i due elenchi restino uguali).
const COACHING_COLUMNS = {
  coaching_access: ['user_id', 'created_at'],
  coaching_docs: ['user_id', 'doc', 'data', 'created_at', 'updated_at'],
  coaching_client_access: ['user_id', 'client_id', 'salt', 'hash', 'must_change', 'sessions', 'failed_count', 'locked_until', 'last_login_at', 'usage', 'created_at', 'updated_at'],
  coaching_client_consent: ['user_id', 'client_id', 'version', 'given_at', 'withdrawn_at', 'history', 'created_at', 'updated_at']
};

// Un istante scritto come lo scrive Postgres («…123456+00:00») o JavaScript («…123Z»),
// in milionesimi di secondo: così due date scritte in modo diverso si confrontano bene.
function instant(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::\d{2})?)$/.exec(String(value));
  if (!match) return null;
  const zone = match[4] === 'Z' || match[4].length === 6 ? match[4] : `${match[4]}:00`;
  const ms = Date.parse(`${match[1]}T${match[2]}${zone}`);
  return Number.isNaN(ms) ? null : ms * 1000 + Number((match[3] || '').padEnd(6, '0'));
}

// < 0, 0, > 0 come un confronto di Postgres; null se i due valori non si possono confrontare
function compare(actual, value) {
  if (typeof actual === 'number') {
    const number = Number(value);
    return value === '' || Number.isNaN(number) ? null : actual - number;
  }
  const left = instant(actual);
  const right = instant(value);
  if (left !== null && right !== null) return left - right;
  const text = String(actual);
  return text < value ? -1 : text > value ? 1 : 0;
}

// «like» di Postgres: % qualunque testo, _ un carattere. Negli indirizzi PostgREST accetta * al posto di %.
function likePattern(pattern, flags) {
  const source = String(pattern).replace(/\*/g, '%').split('').map(char => (
    char === '%' ? '[\\s\\S]*' : char === '_' ? '[\\s\\S]' : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  )).join('');
  return new RegExp(`^${source}$`, flags);
}

// I valori di «in.(a,b,c)». Come PostgREST: un valore tra virgolette può contenere virgole e
// parentesi (supabase-js mette tra virgolette proprio i valori che ne hanno), e dentro le
// virgolette «\» protegge il carattere che segue. null se la lista non è scritta bene.
function inOptions(value) {
  if (!/^\(.*\)$/.test(value)) return null;
  const text = value.slice(1, -1);
  if (!text) return [];
  const options = [];
  let at = 0;
  for (;;) {
    let option = '';
    if (text[at] === '"') {
      at += 1;
      while (at < text.length && text[at] !== '"') {
        if (text[at] === '\\' && at + 1 < text.length) at += 1;
        option += text[at];
        at += 1;
      }
      if (at >= text.length) return null;   // virgolette non chiuse
      at += 1;
      if (at < text.length && text[at] !== ',') return null;
    } else {
      const comma = text.indexOf(',', at);
      const end = comma < 0 ? text.length : comma;
      option = text.slice(at, end);
      at = end;
    }
    options.push(option);
    if (at >= text.length) return options;
    at += 1;   // la virgola
  }
}

// Un filtro «operatore.valore» → funzione che dice se il valore di una riga passa.
// Risponde null se l'operatore non è tra quelli simulati.
function filterTest(raw) {
  let text = String(raw);
  const negate = text.startsWith('not.');
  if (negate) text = text.slice(4);
  const dot = text.indexOf('.');
  const op = dot < 0 ? text : text.slice(0, dot);
  const value = dot < 0 ? '' : text.slice(dot + 1);
  const missing = actual => actual === null || actual === undefined;
  if (op === 'is') {
    if (!['null', 'true', 'false'].includes(value)) return null;
    const test = actual => (value === 'null' ? missing(actual) : actual === (value === 'true'));
    return negate ? actual => !test(actual) : test;
  }
  let test = null;
  const ordered = pick => actual => { const order = compare(actual, value); return order !== null && pick(order); };
  if (op === 'eq') test = ordered(order => order === 0);
  if (op === 'neq') test = ordered(order => order !== 0);
  if (op === 'gt') test = ordered(order => order > 0);
  if (op === 'gte') test = ordered(order => order >= 0);
  if (op === 'lt') test = ordered(order => order < 0);
  if (op === 'lte') test = ordered(order => order <= 0);
  if (op === 'like' || op === 'ilike') {
    const pattern = likePattern(value, op === 'ilike' ? 'i' : '');
    test = actual => pattern.test(String(actual));
  }
  if (op === 'in') {
    const options = inOptions(value);
    if (!options) return null;
    test = actual => options.some(option => compare(actual, option) === 0);
  }
  if (!test) return null;
  // come in SQL: un confronto con un valore mancante non è mai vero, nemmeno negato
  return actual => !missing(actual) && (negate ? !test(actual) : test(actual));
}

// Filtri in stile PostgREST: colonna=eq.valore / neq / gt / gte / lt / lte / like / ilike / in / is / not.…
// Un operatore sconosciuto non lascia passare nessuna riga (le richieste vengono comunque
// rifiutate prima: vedi queryProblem).
function matchFilters(row, params, ignore = []) {
  for (const [key, raw] of params) {
    if (QUERY_WORDS.includes(key) || ignore.includes(key)) continue;
    const test = filterTest(raw);
    if (!test || !test(row[key])) return false;
  }
  return true;
}

const filterKeys = params => [...params.keys()].filter(key => !QUERY_WORDS.includes(key));

// La colonna nominata in un pezzo di «select» o di «order»: «alias:colonna->chiave», «colonna.desc»…
const selectedColumn = item => (/^(?:[A-Za-z_]\w*:)?([A-Za-z_]\w*)(?:->>?[^,]+)?(?:::\w+)?$/.exec(item.trim()) || [])[1] || '';

// Che cosa non va in una richiesta, come lo direbbe PostgREST: null = tutto a posto.
// `columns` c'è solo per le tabelle della sezione: lì una colonna che non esiste è un errore.
function queryProblem(table, params, columns) {
  for (const [key, raw] of params) {
    if (QUERY_WORDS.includes(key)) continue;
    if (!filterTest(raw)) return { status: 400, code: 'PGRST100', message: `questo server di prova non conosce il filtro ${key}=${raw}` };
    if (columns && !columns.includes(key)) return { status: 400, code: '42703', message: `column ${table}.${key} does not exist` };
  }
  if (!columns) return null;
  const named = [
    ...String(params.get('select') || '').split(',').filter(item => item.trim() && item.trim() !== '*').map(selectedColumn),
    ...String(params.get('order') || '').split(',').filter(item => item.trim()).map(item => item.trim().split('.')[0])
  ];
  const unknown = named.find(name => !columns.includes(name));
  if (unknown !== undefined) return { status: 400, code: '42703', message: `column ${table}.${unknown || '?'} does not exist` };
  return null;
}

// Le colonne scritte in una riga da inserire o modificare devono esistere
function bodyProblem(table, body, columns) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, code: 'PGRST102', message: 'questo server di prova accetta una riga per volta, scritta come oggetto' };
  const unknown = Object.keys(body).find(key => !columns.includes(key));
  if (unknown !== undefined) return { status: 400, code: 'PGRST204', message: `Could not find the '${unknown}' column of '${table}' in the schema cache` };
  return null;
}

// Quanto pesa un valore JSON come lo scrive Postgres (jsonb → testo): uno spazio dopo ogni
// «:» e ogni «,». Il progetto vero misura il limite dei 3 MB su questo testo, che è più
// lungo di quello di JSON.stringify.
function jsonbTextBytes(value) {
  let bytes = 0;
  const walk = item => {
    if (Array.isArray(item)) {
      bytes += 2 + Math.max(0, item.length - 1) * 2;
      item.forEach(walk);
    } else if (item && typeof item === 'object') {
      const keys = Object.keys(item).filter(key => item[key] !== undefined);
      bytes += 2 + Math.max(0, keys.length - 1) * 2;
      for (const key of keys) { bytes += Buffer.byteLength(JSON.stringify(key)) + 2; walk(item[key]); }
    } else {
      bytes += Buffer.byteLength(JSON.stringify(item === undefined ? null : item));
    }
  };
  walk(value);
  return bytes;
}

// Le colonne che una riga nuova deve avere per forza (le altre hanno un valore di partenza)
const REQUIRED_COLUMNS = {
  coaching_docs: ['user_id', 'doc', 'data'],
  coaching_client_access: ['user_id', 'client_id', 'salt', 'hash'],
  coaching_client_consent: ['user_id', 'client_id', 'version', 'given_at']
};
function missingColumn(table, row) {
  const empty = REQUIRED_COLUMNS[table].find(column => row[column] === null || row[column] === undefined);
  return empty ? { status: 400, code: '23502', message: `null value in column "${empty}" of relation "${table}" violates not-null constraint` } : null;
}

// I limiti scritti nella tabella coaching_docs: colonne obbligatorie, nome del documento e peso
function docProblem(row) {
  const empty = missingColumn('coaching_docs', row);
  if (empty) return empty;
  const name = String(row.doc);
  if (name.length < 1 || name.length > 200) return { status: 400, code: '23514', message: 'new row for relation "coaching_docs" violates check constraint "coaching_docs_doc_name"' };
  if (jsonbTextBytes(row.data) > MAX_DOC_BYTES) return { status: 400, code: '23514', message: 'new row for relation "coaching_docs" violates check constraint "coaching_docs_size"' };
  return null;
}

// I due momenti di una riga appena creata. Come nell'archivio vero: se chi scrive indica
// created_at o updated_at, alla CREAZIONE restano quelli (l'archivio riscrive updated_at da sé
// solo a ogni modifica: il suo automatismo è «before update»); altrimenti valgono il momento
// della scrittura. Le funzioni della sezione lo usano per rimettere al suo posto un documento
// appena tolto, identico a com'era, versione compresa. Una data che non si legge, o un valore
// vuoto scritto apposta, sono errori come in Postgres.
function insertStamps(table, body) {
  const now = microNow();
  const stamps = { created_at: now, updated_at: now };
  for (const column of ['created_at', 'updated_at']) {
    if (!(column in body)) continue;
    if (body[column] === null) return { problem: { status: 400, code: '23502', message: `null value in column "${column}" of relation "${table}" violates not-null constraint` } };
    const micros = instant(body[column]);
    if (micros === null) return { problem: { status: 400, code: '22007', message: `invalid input syntax for type timestamp with time zone: "${body[column]}"` } };
    stamps[column] = stampOf(micros);
  }
  return { stamps };
}

const sendProblem = (res, problem) => send(res, problem.status, { code: problem.code, details: null, hint: null, message: problem.message });
// Il progetto vero rifiuta modifiche ed eliminazioni senza nemmeno un filtro
const NO_FILTER = verb => ({ status: 400, code: '21000', message: `${verb} requires a WHERE clause` });

function pickColumns(row, select) {
  if (!select || select === '*') return row;
  const out = {};
  select.split(',').map(s => s.trim()).filter(Boolean).forEach(col => {
    // Come PostgREST: «nome:colonna->chiave» restituisce, con quel nome, un pezzo di una colonna JSON
    const colon = col.indexOf(':');
    const alias = colon > 0 ? col.slice(0, colon) : '';
    const [name, ...keys] = (colon > 0 ? col.slice(colon + 1) : col).split('->');
    let value = row[name];
    for (const key of keys) value = value === null || value === undefined ? null : value[key];
    out[alias || (keys.length ? keys[keys.length - 1] : name)] = value === undefined ? null : value;
  });
  return out;
}

// ── Finto Supabase: autenticazione ───────────────────────────────────
async function handleAuth(req, res, url) {
  const route = url.pathname.replace('/auth/v1', '');
  const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};
  if (route === '/signup' && req.method === 'POST') {
    const email = String(body.email || '').toLowerCase();
    if (!email || String(body.password || '').length < 6) return send(res, 422, { code: 422, error_code: 'weak_password', msg: 'Password should be at least 6 characters' });
    if (db.users.has(email)) return send(res, 422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' });
    return send(res, 200, makeSession(createUser(email, body.password)));
  }
  if (route === '/token' && req.method === 'POST') {
    const grant = url.searchParams.get('grant_type');
    if (grant === 'password') {
      const user = db.users.get(String(body.email || '').toLowerCase());
      if (!user || user.password !== body.password) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      return send(res, 200, makeSession(user));
    }
    if (grant === 'refresh_token') {
      const id = db.refresh.get(body.refresh_token);
      const user = [...db.users.values()].find(u => u.id === id);
      if (!user) return send(res, 400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' });
      return send(res, 200, makeSession(user));
    }
    return send(res, 400, { code: 400, msg: 'unsupported grant' });
  }
  if (route === '/user') {
    const user = userFromRequest(req);
    // Account eliminato: Supabase riconosce ancora il login ma non trova più l'utente
    const bearer = String(req.headers.authorization || '').replace('Bearer ', '');
    if (!user && db.gone.has(bearer)) return send(res, 403, { code: 403, error_code: 'user_not_found', msg: 'User from sub claim in JWT does not exist' });
    if (!user) return send(res, 401, { code: 401, msg: 'invalid JWT' });
    if (req.method === 'PUT' && body.password) user.password = body.password;
    return send(res, 200, publicUser(user));
  }
  if (route === '/logout') return send(res, 204, null);
  if (route === '/recover') return send(res, 200, {});
  return send(res, 404, { msg: 'auth route non simulata: ' + route });
}

// ── Finto Supabase: richieste con la chiave di servizio ──────────────
// Come sul progetto vero, la chiave di servizio scavalca le regole per utente: vede le
// righe di tutti. La usa solo la funzione coaching-portal.
async function handleServiceRest(req, res, url, table) {
  const prefer = String(req.headers.prefer || '');
  const wantsRows = prefer.includes('return=representation');
  const select = url.searchParams.get('select');
  const columns = COACHING_COLUMNS[table];
  const problem = queryProblem(table, url.searchParams, columns);
  if (problem) return sendProblem(res, problem);
  const filtered = filterKeys(url.searchParams).length > 0;
  // Come PostgREST: ordinamento e pagine (limit/offset), al massimo 1000 righe per richiesta.
  // Chi legge «tutte le righe» chiede una pagina dopo l'altra finché ne arriva una vuota.
  const pickAll = rows => pageOf(rows.filter(r => matchFilters(r, url.searchParams)), url.searchParams).map(r => pickColumns(r, select));
  // Le due tabelle «una riga per cliente», leggibili solo con la chiave di servizio
  const PER_CLIENT = {
    coaching_client_access: { key: 'coachingClientAccess', fresh: { must_change: true, sessions: [], failed_count: 0, locked_until: null, last_login_at: null, usage: {} } },
    coaching_client_consent: { key: 'coachingClientConsent', fresh: { withdrawn_at: null, history: [] } }
  };

  if (req.method === 'GET') {
    if (table === 'client_portal_links') {
      // Nel progetto vero la compila un trigger a ogni salvataggio dei dati del trainer
      const links = [];
      for (const [userId, saved] of db.states) {
        for (const c of (saved.app_data?.clients || [])) if (c?.shareToken) links.push({ token: c.shareToken, user_id: userId, client_id: c.id });
      }
      return send(res, 200, pickAll(links));
    }
    if (table === 'user_app_state') return send(res, 200, pickAll([...db.states].map(([userId, saved]) => ({ user_id: userId, ...saved }))));
    if (table === 'coaching_access') return send(res, 200, pickAll([...db.coachingAccess].map(userId => ({ user_id: userId }))));
    if (table === 'coaching_docs') return send(res, 200, pickAll(db.coachingDocs));
    if (PER_CLIENT[table]) return send(res, 200, pickAll(db[PER_CLIENT[table].key]));
  }
  if (PER_CLIENT[table]) {
    const { key, fresh } = PER_CLIENT[table];
    if (req.method === 'DELETE') {
      if (!filtered) return sendProblem(res, NO_FILTER('DELETE'));
      const gone = db[key].filter(r => matchFilters(r, url.searchParams));
      db[key] = db[key].filter(r => !gone.includes(r));
      return wantsRows ? send(res, 200, gone.map(r => pickColumns(r, select))) : send(res, 204, null);
    }
    const body = await readBody(req);
    const wrong = bodyProblem(table, body, columns);
    if (wrong) return sendProblem(res, wrong);
    if (req.method === 'POST') {
      const empty = missingColumn(table, body);
      if (empty) return sendProblem(res, empty);
      if (db[key].some(r => r.user_id === body.user_id && r.client_id === body.client_id)) return send(res, 409, { code: '23505', message: `duplicate key value violates unique constraint "${table}_pkey"` });
      const made = insertStamps(table, body);
      if (made.problem) return sendProblem(res, made.problem);
      const row = { ...fresh, ...body, ...made.stamps };
      db[key].push(row);
      return send(res, 201, wantsRows ? [pickColumns(row, select)] : null);
    }
    if (req.method === 'PATCH') {
      if (!filtered) return sendProblem(res, NO_FILTER('UPDATE'));
      const hit = db[key].filter(r => matchFilters(r, url.searchParams));
      // come in Postgres: il trigger imposta updated_at a ogni modifica, qualunque cosa dica la richiesta
      hit.forEach(r => { Object.assign(r, body); r.updated_at = microNow(); });
      return wantsRows ? send(res, 200, hit.map(r => pickColumns(r, select))) : send(res, 204, null);
    }
  }
  if (table === 'coaching_docs' && req.method === 'DELETE') {
    // Lo usa la funzione coaching-access quando il trainer toglie un cliente dalla sezione
    if (!filtered) return sendProblem(res, NO_FILTER('DELETE'));
    const gone = db.coachingDocs.filter(r => matchFilters(r, url.searchParams));
    db.coachingDocs = db.coachingDocs.filter(r => !gone.includes(r));
    return wantsRows ? send(res, 200, gone.map(r => pickColumns(r, select))) : send(res, 204, null);
  }
  if (table === 'coaching_docs' && (req.method === 'POST' || req.method === 'PATCH')) {
    const body = await readBody(req);
    const wrong = bodyProblem(table, body, columns);
    if (wrong) return sendProblem(res, wrong);
    if (req.method === 'POST') {
      const made = insertStamps(table, body);
      if (made.problem) return sendProblem(res, made.problem);
      const row = { ...body, ...made.stamps };
      const invalid = docProblem(row);
      if (invalid) return sendProblem(res, invalid);
      row.doc = String(row.doc);
      if (db.coachingDocs.some(r => r.user_id === row.user_id && r.doc === row.doc)) return send(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint "coaching_docs_pkey"' });
      db.coachingDocs.push(row);
      return send(res, 201, wantsRows ? [pickColumns(row, select)] : null);
    }
    if (!filtered) return sendProblem(res, NO_FILTER('UPDATE'));
    return patchDocs(res, db.coachingDocs.filter(r => matchFilters(r, url.searchParams)), body, { wantsRows, select });
  }
  return send(res, 404, { message: 'richiesta di servizio non simulata: ' + req.method + ' ' + table });
}

// Ordinamento («order=colonna.asc,altra.desc») e pagina («limit», «offset») di una lettura
function pageOf(rows, params) {
  let found = rows;
  const order = String(params.get('order') || '').split(',').map(item => item.trim()).filter(Boolean);
  if (order.length) {
    found = [...found].sort((a, b) => {
      for (const item of order) {
        const [column, direction] = item.split('.');
        const left = String(a[column]);
        const right = String(b[column]);
        if (left !== right) return (left < right ? -1 : 1) * (direction === 'desc' ? -1 : 1);
      }
      return 0;
    });
  }
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const asked = params.has('limit') ? Math.max(0, Number(params.get('limit')) || 0) : MAX_ROWS;
  return found.slice(offset, offset + Math.min(MAX_ROWS, asked));
}

// Modifica i documenti indicati (già scelti da chi chiama, secondo quello che può toccare).
// `check` dice se una riga, com'è DOPO la modifica, è ancora ammessa (le regole per riga).
// Come in Postgres è tutto o niente: se una riga non va bene non cambia nulla.
function patchDocs(res, hit, body, { wantsRows, select, check = () => true }) {
  const changed = hit.map(r => ({ ...r, ...body }));
  // prima le regole per riga, poi i limiti della tabella: lo stesso ordine di Postgres
  if (!changed.every(check)) return send(res, 403, { code: '42501', details: null, hint: null, message: 'new row violates row-level security policy for table "coaching_docs"' });
  const invalid = changed.map(docProblem).find(Boolean);
  if (invalid) return sendProblem(res, invalid);
  changed.forEach(row => { row.doc = String(row.doc); });
  const taken = (row, index) => db.coachingDocs.some(other => other !== hit[index] && other.user_id === row.user_id && other.doc === row.doc)
    || changed.some((other, at) => at !== index && other.user_id === row.user_id && other.doc === row.doc);
  if (changed.some(taken)) return send(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint "coaching_docs_pkey"' });
  // come in Postgres: il trigger imposta updated_at a ogni modifica, qualunque cosa dica la richiesta
  hit.forEach((r, index) => { Object.assign(r, changed[index]); r.updated_at = microNow(); });
  return wantsRows ? send(res, 200, hit.map(r => pickColumns(r, select))) : send(res, 204, null);
}

// ── Finto archivio delle foto (Supabase Storage) ─────────────────────
// Cartella privata «coaching-photos», percorsi <trainer>/<cliente>/<foto>-full|thumb.
// Con la chiave di servizio si legge, si scrive e si elimina tutto (lo fanno le funzioni:
// coaching-portal per conto del cliente, coaching-access quando il trainer elimina un
// check-in o un cliente). Con il login di un trainer si LEGGONO soltanto i file della sua
// cartella, come dicono le regole del progetto vero: non si carica e non si elimina nulla.
function readRaw(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

// Elenco di una cartella: le voci direttamente lì dentro. I file hanno un id, le
// sottocartelle no (esistono solo finché contengono file), come in Storage.
async function handleStorageList(req, res) {
  const service = String(req.headers.authorization || '') === `Bearer ${SERVICE_KEY}`;
  const user = service ? null : userFromRequest(req);
  if (!service && !user) return send(res, 401, { error: 'Unauthorized' });
  const body = JSON.parse((await readRaw(req)).toString('utf8') || '{}');
  const prefix = String(body.prefix || '');
  const dir = !prefix || prefix.endsWith('/') ? prefix : `${prefix}/`;
  const mine = name => service || (db.coachingAccess.has(user.id) && name.startsWith(`${user.id}/`));
  const names = new Map();
  for (const [name, file] of db.photos) {
    if (!name.startsWith(dir) || !mine(name)) continue;
    const rest = name.slice(dir.length);
    const cut = rest.indexOf('/');
    if (cut < 0) names.set(rest, file);
    else if (!names.has(rest.slice(0, cut))) names.set(rest.slice(0, cut), null);
  }
  const offset = Number(body.offset) || 0;
  const limit = Math.max(1, Number(body.limit) || 100);
  const entries = [...names].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(offset, offset + limit)
    .map(([name, file]) => (file
      ? { name, id: `finto-${name}`, updated_at: null, created_at: null, last_accessed_at: null, metadata: { size: file.bytes.length, mimetype: file.type } }
      : { name, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }));
  return send(res, 200, entries);
}

async function handleStorage(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/coaching-photos') return handleStorageList(req, res);
  const rest = decodeURIComponent(url.pathname.replace('/storage/v1/object/', ''));
  const [bucket, ...parts] = rest.split('/');
  const file = parts.join('/');
  if (bucket !== 'coaching-photos') return send(res, 404, { error: 'Bucket not found' });
  const service = String(req.headers.authorization || '') === `Bearer ${SERVICE_KEY}`;
  const user = service ? null : userFromRequest(req);
  if (!service && !user) return send(res, 401, { error: 'Unauthorized' });
  const mine = name => service || (db.coachingAccess.has(user.id) && name.startsWith(`${user.id}/`));

  if (req.method === 'DELETE' && !file) {
    const body = JSON.parse((await readRaw(req)).toString('utf8') || '{}');
    // Con il login di un trainer non esiste una regola che lasci eliminare: come sul
    // progetto vero non è un errore, semplicemente non viene tolto nulla.
    if (!service) return send(res, 200, []);
    const removed = [];
    for (const name of (Array.isArray(body.prefixes) ? body.prefixes : [])) {
      if (db.photos.delete(String(name))) removed.push({ name });
    }
    return send(res, 200, removed);
  }
  if (!file || file.includes('..')) return send(res, 400, { error: 'Invalid path' });
  if (req.method === 'POST' || req.method === 'PUT') {
    // dal browser un trainer non carica nulla: le foto arrivano dal cliente tramite la funzione
    if (!service) return send(res, 403, { error: 'new row violates row-level security policy' });
    db.photos.set(file, { type: String(req.headers['content-type'] || 'application/octet-stream'), bytes: await readRaw(req) });
    return send(res, 200, { Key: `${bucket}/${file}` });
  }
  if (req.method === 'GET') {
    const found = mine(file) ? db.photos.get(file) : null;
    // Un file che non c'è (o che le regole non lasciano vedere) si risponde come Storage: 400
    // con «statusCode» 404 nel corpo (il codice nuovo NoSuchKey e quello di prima not_found).
    // È la forma che le funzioni riconoscono come «non trovato» (objectMissing in
    // netlify/functions/_lib/coaching-storage.js): qualunque altra risposta per loro è un guasto.
    if (!found) return send(res, 400, { statusCode: '404', code: 'NoSuchKey', error: 'not_found', message: 'Object not found' });
    res.writeHead(200, { 'Content-Type': found.type, 'Cache-Control': 'no-store', ...CORS });
    return res.end(found.bytes);
  }
  return send(res, 405, { error: 'Method not allowed' });
}

// ── Pagina d'ingresso per la prova dal telefono (solo qui, mai pubblicata) ──
// Elenca i clienti finti a cui il trainer ha creato l'accesso, con il link al loro
// portale: sul telefono si digita solo /prova e si tocca il nome.
function sendProva(req, res) {
  const rows = db.coachingClientAccess.map(access => {
    const client = (db.states.get(access.user_id)?.app_data?.clients || []).find(c => c && c.id === access.client_id);
    return client && client.shareToken ? { name: client.name || `${client.firstName || ''} ${client.lastName || ''}`.trim() || 'Cliente', token: client.shareToken } : null;
  }).filter(Boolean);
  const list = rows.length
    ? rows.map(r => `<a class="row" href="/client.html?t=${encodeURIComponent(r.token)}"><b>${escapeHtml(r.name)}</b><span>Apri il suo portale ›</span></a>`).join('')
    : '<p class="empty">Nessun cliente ha ancora un accesso. Sul computer: scegli un cliente, premi «Alimentazione», pubblica un piano e poi «Crea accesso». Poi torna qui e tocca «Aggiorna».</p>';
  const page = `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Prova FitFlow dal telefono</title>
<style>
body{margin:0;padding:24px 18px;background:#141414;color:#f2f0ea;font-family:system-ui,-apple-system,sans-serif;line-height:1.45}
h1{font-size:1.35rem;margin:0 0 6px}p{color:#c8c5be;margin:8px 0}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:16px;margin:10px 0;border-radius:14px;background:#1f1f1f;border:1px solid #2e2e2e;color:#f2f0ea;text-decoration:none}
.row span{color:#e50914;font-weight:600;white-space:nowrap}.empty{padding:14px;border-radius:14px;background:#1f1f1f}
.note{font-size:.9rem;margin-top:18px}a.again{display:inline-block;margin-top:14px;color:#f2f0ea}
</style></head><body>
<h1>Prova FitFlow dal telefono</h1>
<p>È la versione di prova con clienti finti: nulla di quello che fai qui arriva a FitFlow vera.</p>
${list}
<p class="note">La password è quella temporanea che compare sul computer, nella scheda del cliente (riquadro «Accesso»): al primo ingresso ne scegli una tua.</p>
<a class="again" href="/prova">Aggiorna</a>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeadersFor('/prova') });
  res.end(page);
}

// ── Funzioni della sezione alimentazione e allenamento ───────────────
// Qui girano le funzioni VERE (netlify/functions/coaching-portal.js per il cliente,
// coaching-access.js per il trainer): gli si dà soltanto questo archivio finto al
// posto di quello del progetto.
async function runCoachingFunction(name, req, res) {
  process.env.SUPABASE_URL = `http://127.0.0.1:${PORT}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  const { handler } = require(path.join(ROOT, 'netlify', 'functions', `${name}.js`));
  const body = req.method === 'POST' ? JSON.stringify(await readBody(req)) : null;
  const out = await handler({ httpMethod: req.method, headers: req.headers, body });
  res.writeHead(out.statusCode, { ...out.headers, ...CORS });
  res.end(out.body);
}

// ── Finto Supabase: tabelle ──────────────────────────────────────────
async function handleRest(req, res, url) {
  const table = url.pathname.replace('/rest/v1/', '');
  if (String(req.headers.authorization || '') === `Bearer ${SERVICE_KEY}`) return handleServiceRest(req, res, url, table);
  const user = userFromRequest(req);
  if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
  const prefer = String(req.headers.prefer || '');
  const wantsRows = prefer.includes('return=representation');
  const select = url.searchParams.get('select');
  const wantsObject = String(req.headers.accept || '').includes('vnd.pgrst.object+json');

  if (table === 'user_app_state') {
    const mine = db.states.get(user.id);
    const row = mine ? { user_id: user.id, ...mine } : null;
    if (req.method === 'GET') {
      const rows = row && matchFilters(row, url.searchParams) ? [pickColumns(row, select)] : [];
      if (wantsObject) return rows.length ? send(res, 200, rows[0]) : send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
      return send(res, 200, rows);
    }
    const body = await readBody(req);
    if (req.method === 'POST') {
      // Come PostgREST: senza «resolution=merge-duplicates» è una creazione e basta. Se la riga
      // c'è già la risposta è 409 (chiave duplicata) e non cambia nulla: l'app crea l'archivio
      // così, e se nel frattempo è nato altrove passa all'unione invece di sostituirlo.
      // Con quella preferenza (l'«upsert» delle versioni di prima dell'app) la riga si sostituisce.
      if (mine && !prefer.includes('resolution=merge-duplicates')) {
        return send(res, 409, { code: '23505', details: `Key (user_id)=(${user.id}) already exists.`, hint: null, message: 'duplicate key value violates unique constraint "user_app_state_pkey"' });
      }
      // come in Postgres il trigger imposta updated_at solo sugli UPDATE
      const now = microNow();
      const next = mine
        ? { ...mine, app_data: body.app_data, updated_at: now }
        : { app_data: body.app_data, created_at: now, updated_at: now };
      db.states.set(user.id, next);
      return send(res, 201, wantsRows ? [pickColumns({ user_id: user.id, ...next }, select)] : null);
    }
    if (req.method === 'PATCH') {
      if (!row || !matchFilters(row, url.searchParams)) return send(res, 200, wantsRows ? [] : null);
      const next = { ...mine, ...('app_data' in body ? { app_data: body.app_data } : {}), updated_at: microNow() };
      db.states.set(user.id, next);
      return send(res, 200, wantsRows ? [pickColumns({ user_id: user.id, ...next }, select)] : null);
    }
  }

  // ── Sezione alimentazione e allenamento ──
  const coachingColumns = COACHING_COLUMNS[table];
  const problem = queryProblem(table, url.searchParams, coachingColumns);
  if (problem) return sendProblem(res, problem);

  if (table === 'coaching_client_access' || table === 'coaching_client_consent') {
    // Accessi e consensi dei clienti: con il login di un trainer non si leggono e non si
    // scrivono, ci passano solo le funzioni con la chiave di servizio
    return send(res, 403, { code: '42501', details: null, hint: null, message: `permission denied for table ${table}` });
  }

  if (table === 'coaching_access') {
    // L'app può solo leggere la propria riga: chi ha la sezione attiva lo decide il progetto
    if (req.method !== 'GET') return send(res, 403, { code: '42501', message: 'permission denied for table coaching_access' });
    const rows = (db.coachingAccess.has(user.id) ? [{ user_id: user.id }] : [])
      .filter(r => matchFilters(r, url.searchParams)).map(r => pickColumns(r, select));
    if (wantsObject) return rows.length ? send(res, 200, rows[0]) : send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
    return send(res, 200, rows);
  }

  if (table === 'coaching_docs') {
    // Le regole per riga del progetto vero. Si leggono i propri documenti, solo con la
    // sezione attiva. Si scrivono solo «base» e «client:ID»: i diari dei clienti («log:ID»)
    // dal browser si leggono soltanto. Una modifica o un'eliminazione che le regole non
    // lasciano passare NON è un errore: non tocca nessuna riga e risponde con un elenco
    // vuoto. Solo creare una riga non ammessa è un errore (403, codice 42501).
    const active = db.coachingAccess.has(user.id);
    const own = active ? db.coachingDocs.filter(r => r.user_id === user.id) : [];
    const isDiary = name => String(name).slice(0, 4) === 'log:';
    const writable = own.filter(r => !isDiary(r.doc));
    const filtered = filterKeys(url.searchParams).length > 0;
    const denied = () => send(res, 403, { code: '42501', details: null, hint: null, message: 'new row violates row-level security policy for table "coaching_docs"' });
    if (req.method === 'GET') return send(res, 200, pageOf(own.filter(r => matchFilters(r, url.searchParams)), url.searchParams).map(r => pickColumns(r, select)));
    if (req.method === 'DELETE') {
      if (!filtered) return sendProblem(res, NO_FILTER('DELETE'));
      const gone = writable.filter(r => matchFilters(r, url.searchParams));
      db.coachingDocs = db.coachingDocs.filter(r => !gone.includes(r));
      return wantsRows ? send(res, 200, gone.map(r => pickColumns(r, select))) : send(res, 204, null);
    }
    const body = await readBody(req);
    const wrong = bodyProblem(table, body, coachingColumns);
    if (wrong) return sendProblem(res, wrong);
    if (req.method === 'POST') {
      if (!active || body.user_id !== user.id || isDiary(body.doc)) return denied();
      const made = insertStamps(table, body);
      if (made.problem) return sendProblem(res, made.problem);
      const row = { ...body, ...made.stamps };
      const invalid = docProblem(row);
      if (invalid) return sendProblem(res, invalid);
      row.doc = String(row.doc);
      if (db.coachingDocs.some(r => r.user_id === user.id && r.doc === row.doc)) return send(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint "coaching_docs_pkey"' });
      db.coachingDocs.push(row);
      return send(res, 201, wantsRows ? [pickColumns(row, select)] : null);
    }
    if (req.method === 'PATCH') {
      if (!filtered) return sendProblem(res, NO_FILTER('UPDATE'));
      // dopo la modifica la riga deve restare del trainer e non diventare un diario
      return patchDocs(res, writable.filter(r => matchFilters(r, url.searchParams)), body, {
        wantsRows, select, check: row => row.user_id === user.id && !isDiary(row.doc)
      });
    }
  }

  if (table === 'client_messages') {
    const own = db.messages.filter(m => m.user_id === user.id);
    if (req.method === 'GET') {
      // Come Supabase: al massimo 1000 righe per richiesta, il resto si chiede a pagine (limit/offset)
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(1000, Math.max(0, Number(url.searchParams.get('limit') ?? 1000) || 0));
      const rows = own.filter(m => matchFilters(m, url.searchParams)).slice(offset, offset + limit).map(m => pickColumns(m, select));
      return send(res, 200, rows);
    }
    const body = await readBody(req);
    if (req.method === 'POST') {
      if (body.user_id !== user.id) return send(res, 403, { code: '42501', message: 'new row violates row-level security policy' });
      const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), delivered_at: null, read: false, type: 'message', lesson_id: null, ...body };
      db.messages.push(row);
      return send(res, 201, wantsRows ? [row] : null);
    }
    if (req.method === 'PATCH') {
      own.filter(m => matchFilters(m, url.searchParams)).forEach(m => Object.assign(m, body));
      return send(res, 204, null);
    }
  }
  return send(res, 404, { message: 'tabella non simulata: ' + table });
}

// ── Finta funzione del portale cliente (solo lettura dati + messaggi) ──
async function handlePortal(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  let owner = null, client = null, data = null;
  for (const [userId, state] of db.states) {
    const match = (state.app_data.clients || []).find(c => c.shareToken === token);
    if (match) { owner = userId; client = match; data = state.app_data; break; }
  }
  if (!client) return send(res, 404, { error: 'Link non valido o scaduto' });
  const mine = () => db.messages.filter(m => m.client_token === token);
  if (body.action === 'get_data') {
    const plan = (data.plans || []).find(p => p.id === client.activePlanId) || null;
    const pkg = plan ? (data.packages || []).find(p => p.id === plan.packageId) : null;
    // Stessa risposta della funzione vera (supabase/functions/client-portal):
    // piano con il suo id, lezioni con il piano di appartenenza, totale con bonus e riporti
    const totalSessions = Number(pkg?.lessonsTotal || 0) + Number(plan?.bonusLessons || 0) + Number(plan?.carryOverLessons || 0);
    return send(res, 200, {
      client: { name: client.name, firstName: client.firstName, lastName: client.lastName, email: client.email },
      lessons: (data.lessons || []).filter(l => l.clientId === client.id).map(l => ({ id: l.id, planId: l.planId, date: l.date, time: l.time, duration: l.duration, status: l.status, lessonType: l.lessonType })),
      plan: plan ? { id: plan.id, startDate: plan.startDate, totalPrice: plan.totalPrice } : null,
      package: pkg ? { name: pkg.name, sessions: totalSessions > 0 ? totalSessions : null, duration: pkg.duration, perWeek: pkg.perWeek } : null,
      messages: mine().map(({ id, sender, text, type, lesson_id, created_at, read, delivered_at }) => ({ id, sender, text, type, lesson_id, created_at, read, delivered_at }))
    });
  }
  if (['send_message', 'cancel_request', 'reschedule_request'].includes(body.action)) {
    const text = body.action === 'send_message' ? String(body.payload?.text || '').trim() : `Richiesta ${body.action === 'cancel_request' ? 'disdetta' : 'spostamento'} lezione del ${body.payload?.lessonDate || ''}`;
    if (!text) return send(res, 400, { error: 'Messaggio vuoto' });
    db.messages.push({ id: crypto.randomUUID(), client_token: token, user_id: owner, client_id: client.id, sender: 'client', text, type: body.action === 'send_message' ? 'message' : body.action, lesson_id: body.payload?.lessonId || null, read: false, delivered_at: null, created_at: new Date().toISOString() });
    return send(res, 200, { ok: true });
  }
  if (body.action === 'mark_read' || body.action === 'mark_delivered') {
    mine().filter(m => m.sender === 'trainer').forEach(m => { m.delivered_at = m.delivered_at || new Date().toISOString(); if (body.action === 'mark_read') m.read = true; });
    return send(res, 200, { ok: true });
  }
  return send(res, 400, { error: 'Azione non riconosciuta' });
}

// ── Finta funzione "delete-account" ──────────────────────────────────
// Stesse risposte di netlify/functions/delete-account.js, sui dati in memoria.
// Con /__test/delete-account-mode si prova (una volta sola) anche quando va male:
//   'errore-a-meta'       → elimina solo una parte e risponde con un errore
//   'risposta-persa'      → elimina tutto ma la risposta non arriva (rete caduta)
//   'google-non-revocato' → elimina tutto, ma l'accesso a Google non è stato tolto
async function handleDeleteAccount(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  const user = userFromRequest(req);
  if (!user) return send(res, 401, { error: 'Unauthorized' });
  const body = await readBody(req);
  if (String(body.confirmEmail || '').trim().toLowerCase() !== user.email) return send(res, 400, { error: 'Conferma non valida' });
  const mode = db.deleteAccountMode;
  db.deleteAccountMode = '';
  // Come la funzione vera: dati dell'app, poi messaggi, per ultimo l'utente di accesso
  db.states.delete(user.id);
  if (mode === 'errore-a-meta') return send(res, 500, { error: 'Eliminazione account non completata' });
  db.messages = db.messages.filter(m => m.user_id !== user.id);
  for (const [token, id] of db.sessions) if (id === user.id) { db.sessions.delete(token); db.gone.add(token); }
  for (const [token, id] of db.refresh) if (id === user.id) db.refresh.delete(token);
  db.users.delete(user.email);
  // Come nel progetto vero (on delete cascade): con l'account spariscono anche i dati della sezione
  db.coachingDocs = db.coachingDocs.filter(r => r.user_id !== user.id);
  db.coachingClientAccess = db.coachingClientAccess.filter(r => r.user_id !== user.id);
  db.coachingClientConsent = db.coachingClientConsent.filter(r => r.user_id !== user.id);
  for (const name of [...db.photos.keys()]) if (name.startsWith(`${user.id}/`)) db.photos.delete(name);
  db.coachingAccess.delete(user.id);
  if (mode === 'risposta-persa') { req.socket.destroy(); return; }
  return send(res, 200, { ok: true, googleRevoked: mode === 'google-non-revocato' ? false : null });
}

// ── Comandi per i test (solo su questo server locale) ────────────────
async function handleTest(req, res, url) {
  const route = url.pathname.replace('/__test', '');
  const body = req.method === 'POST' ? await readBody(req) : {};
  const seedUser = db.users.get(String(SEED.email).toLowerCase());
  const email = body.email || url.searchParams.get('email');
  const target = email ? db.users.get(String(email).toLowerCase()) : seedUser;
  if (route === '/delete-account-mode') { db.deleteAccountMode = String(body.mode || ''); return send(res, 200, { mode: db.deleteAccountMode }); }
  // Cosa resta di un account nel finto cloud (per controllare l'eliminazione)
  if (route === '/account') {
    return send(res, 200, {
      exists: Boolean(target),
      hasState: Boolean(target && db.states.has(target.id)),
      messages: target ? db.messages.filter(m => m.user_id === target.id).length : 0,
      sessions: target ? [...db.sessions.values()].filter(id => id === target.id).length : 0,
      totalUsers: db.users.size,
      totalMessages: db.messages.length
    });
  }
  // Per l'avvio con doppio clic: a quale indirizzo si arriva dal telefono (vuoto se la prova è chiusa al computer)
  if (route === '/lan') return send(res, 200, { lan: LAN, address: LAN ? lanAddress() : '' });
  if (route === '/api-down') { db.apiDown = Boolean(body.down); return send(res, 200, { apiDown: db.apiDown }); }
  if (route === '/site-down') { db.siteDown = Boolean(body.down); db.apiDown = db.siteDown; return send(res, 200, { siteDown: db.siteDown }); }
  // Simula una sessione revocata dal server (il prossimo accesso ai dati risponde 401)
  if (route === '/expire-sessions') { db.sessions.clear(); db.refresh.clear(); return send(res, 200, { ok: true }); }
  // Per i test automatici nel browser: compila il login senza copiare la password a mano
  if (route === '/seed-credentials') return send(res, 200, { email: SEED.email, password: SEED.password });
  if (route === '/state') {
    const state = target ? db.states.get(target.id) : null;
    return send(res, 200, state ? { updated_at: state.updated_at, counts: { clients: state.app_data.clients?.length || 0, plans: state.app_data.plans?.length || 0, lessons: state.app_data.lessons?.length || 0, packages: state.app_data.packages?.length || 0 }, app_data: url.searchParams.get('full') ? state.app_data : undefined } : { updated_at: null });
  }
  if (route === '/remote-edit') {
    // Simula una modifica fatta da un altro dispositivo dello stesso trainer
    const state = target && db.states.get(target.id);
    if (!state) return send(res, 404, { error: 'nessuno stato' });
    const data = state.app_data;
    if (body.addClient) data.clients.unshift({ id: body.addClient.id, firstName: body.addClient.firstName, lastName: body.addClient.lastName, name: `${body.addClient.firstName} ${body.addClient.lastName}`, shareToken: `remote${Date.now()}aaaaaaaaaa`, serviceType: 'personal', paymentStatus: 'paid', createdAt: new Date().toISOString() });
    if (body.removeClientId) data.clients = data.clients.filter(c => c.id !== body.removeClientId);
    if (body.renameClient) { const c = data.clients.find(x => x.id === body.renameClient.id); if (c) { c.firstName = body.renameClient.firstName; c.name = `${c.firstName} ${c.lastName}`; } }
    if (body.setLessonStatus) { const l = data.lessons.find(x => x.id === body.setLessonStatus.id); if (l) l.status = body.setLessonStatus.status; }
    state.updated_at = microNow();
    return send(res, 200, { updated_at: state.updated_at });
  }
  if (route === '/log') {
    const copy = db.log.slice();
    if (url.searchParams.get('clear')) db.log.length = 0;
    return send(res, 200, copy);
  }
  if (route === '/reset') {
    db.users.clear(); db.sessions.clear(); db.refresh.clear(); db.states.clear(); db.messages.length = 0; db.log.length = 0; db.apiDown = false; db.siteDown = false;
    db.gone.clear(); db.deleteAccountMode = '';
    db.coachingAccess.clear(); db.coachingDocs = []; db.coachingClientAccess = []; db.coachingClientConsent = []; db.photos.clear();
    seed();
    return send(res, 200, { ok: true });
  }
  if (route === '/client-message') {
    // Simula un messaggio scritto dal cliente nel portale
    const state = target && db.states.get(target.id);
    const client = state?.app_data.clients.find(c => c.id === body.clientId) || state?.app_data.clients[0];
    if (!client) return send(res, 404, { error: 'cliente non trovato' });
    // count: quanti messaggi creare (per provare l'esportazione con più di 1000 messaggi)
    const count = Math.min(5000, Math.max(1, Number(body.count) || 1));
    for (let i = 0; i < count; i++) {
      db.messages.push({ id: crypto.randomUUID(), client_token: client.shareToken, user_id: target.id, client_id: client.id, sender: body.sender === 'trainer' ? 'trainer' : 'client', text: count > 1 ? `${body.text || 'Messaggio di prova'} ${i + 1}` : (body.text || 'Messaggio di prova'), type: 'message', lesson_id: null, read: false, delivered_at: null, created_at: new Date(Date.now() + i).toISOString() });
    }
    return send(res, 200, { ok: true, clientId: client.id, count });
  }
  return send(res, 404, { error: 'comando di test sconosciuto' });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, ORIGIN);
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    if (p.startsWith('/__test/')) return await handleTest(req, res, url);
    const isApi = p.startsWith('/auth/v1') || p.startsWith('/rest/v1') || p.startsWith('/functions/v1') || p.startsWith('/.netlify/functions/') || p.startsWith('/realtime/v1') || p.startsWith('/storage/v1');
    if (isApi) {
      db.log.push(`${req.method} ${p}${p.startsWith('/rest/v1') && url.searchParams.get('select') ? '?select=' + url.searchParams.get('select') : ''}`);
      if (db.log.length > 400) db.log.shift();
      // "rete assente": chiude la connessione senza rispondere
      if (db.apiDown) { req.socket.destroy(); return; }
    }
    // Stesso indirizzo con cui è stata aperta la pagina (localhost o 127.0.0.1)
    if (db.siteDown) { req.socket.destroy(); return; }
    if (p === '/.netlify/functions/config') return send(res, 200, { supabaseUrl: `http://${req.headers.host || `127.0.0.1:${PORT}`}`, supabaseAnonKey: 'chiave-pubblica-di-prova' });
    if (p === '/.netlify/functions/google-status') return userFromRequest(req) ? send(res, 200, { connected: false, calendarId: '', calendarName: '', googleEmail: '' }) : send(res, 401, { error: 'Unauthorized' });
    if (p === '/.netlify/functions/delete-account') return await handleDeleteAccount(req, res);
    if (p === '/.netlify/functions/coaching-portal' || p === '/.netlify/functions/coaching-access') {
      return await runCoachingFunction(p.split('/').pop(), req, res);
    }
    if (p.startsWith('/.netlify/functions/')) return send(res, 200, { skipped: true, reason: 'google_not_connected', busy: [], mappings: [], synced: 0 });
    if (p.startsWith('/auth/v1')) return await handleAuth(req, res, url);
    if (p.startsWith('/rest/v1/')) return await handleRest(req, res, url);
    if (p.startsWith('/storage/v1/object/')) return await handleStorage(req, res, url);
    if (p === '/functions/v1/client-portal') return await handlePortal(req, res);
    if (p.startsWith('/realtime/v1')) { res.writeHead(404); res.end(); return; }
    if (p === '/prova' || p === '/prova/') return sendProva(req, res);
    return serveStatic(req, res, p);
  } catch (error) {
    console.error(error);
    send(res, 500, { error: String(error.message || error) });
  }
}

// Solo sul proprio computer: in ascolto sia su 127.0.0.1 sia su ::1,
// perché "localhost" può indicare l'uno o l'altro a seconda del sistema.
function listen(host, required, ready) {
  const server = http.createServer(handleRequest);
  // Il canale in tempo reale non è simulato: le richieste WebSocket vengono chiuse subito
  server.on('upgrade', (req, socket) => socket.destroy());
  server.on('error', error => {
    if (required) { console.error(`✕  Porta ${PORT} non disponibile: ${error.message}`); process.exit(1); }
  });
  server.listen(PORT, host, () => {
    if (ready) return ready();
    if (!required) return;
    console.log(`✓  FitFlow in locale: http://localhost:${PORT}/app.html`);
    console.log('   Backend finto in memoria — credenziali di prova in scripts/dev-seed.json');
  });
}
function start() {
  if (!fs.existsSync(DIST)) {
    console.error('✕  Cartella dist/ mancante: esegui prima "npm run build".');
    process.exit(1);
  }
  listen('127.0.0.1', true);
  listen('::1', false);
  if (LAN) {
    const address = lanAddress();
    if (address) {
      listen(address, false, () => console.log(`✓  Dal telefono, sulla stessa Wi-Fi: http://${address}:${PORT}/prova`));
    } else {
      console.log('·  Nessuna rete trovata: la prova resta raggiungibile solo da questo computer.');
    }
  }
}

// Il server parte solo quando questo file viene eseguito («node scripts/dev-server.js»).
// tests/sezione-coaching.test.js lo carica senza avviarlo e gli passa le richieste a mano,
// per controllare che risponda come il progetto vero.
if (require.main === module) start();

module.exports = { handleRequest, db, SEED, SERVICE_KEY, PORT, COACHING_COLUMNS, MAX_ROWS, MAX_DOC_BYTES, matchFilters, jsonbTextBytes };
