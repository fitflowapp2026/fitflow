// Prova di avvio: esegue il VERO codice di app.html dentro una pagina finta
// (senza browser) con dati di prova realistici, e controlla che
//   1. lo script arrivi in fondo senza errori (un errore qui lascerebbe l'app
//      bloccata sulla schermata di accesso per tutti);
//   2. ogni sezione dello schermo si disegni senza errori, nelle tre viste;
//   3. prima del caricamento dei dati non venga salvato nulla.
// uso: node tests/avvio-app.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = process.argv[2] || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'app.html'), 'utf8');
const { buildDemoState } = require(path.join(root, 'scripts', 'demo-data.js'));

const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
assert.ok(scripts.length >= 3, 'script di app.html non trovati');

// ── Pagina finta ────────────────────────────────────────────────────
function makeElement(tag = 'div') {
  const store = { value: '', textContent: '', innerHTML: '', className: '', hidden: false, disabled: false, checked: false, scrollTop: 0, scrollHeight: 0, style: {}, dataset: {}, attributes: {} };
  const classes = new Set();
  // chi ascolta gli eventi di questo elemento: così una prova può «premere» un pulsante vero dell'app (vedi press)
  const listeners = new Map();
  const api = {
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, on) => { const want = on === undefined ? !classes.has(name) : Boolean(on); if (want) classes.add(name); else classes.delete(name); return want; },
      contains: name => classes.has(name)
    },
    addEventListener(type, handler) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(handler); },
    removeEventListener() {}, dispatchEvent() {},
    // fa arrivare l'evento a chi lo ascolta, come nel browser; risponde quando tutti hanno finito
    __fire: type => Promise.all((listeners.get(type) || []).map(handler => handler({ type, preventDefault() {}, stopPropagation() {} }))),
    querySelectorAll: () => [], querySelector: () => null, closest: () => null, contains: () => false,
    appendChild: child => child, append() {}, remove() {}, replaceWith() {}, replaceChild() {}, removeChild() {},
    cloneNode: () => makeElement(tag),
    setAttribute(key, value) { store.attributes[key] = String(value); },
    getAttribute: key => (key in store.attributes ? store.attributes[key] : null),
    hasAttribute: key => key in store.attributes,
    removeAttribute(key) { delete store.attributes[key]; },
    focus() {}, blur() {}, click() {}, select() {}, scrollIntoView() {}, requestSubmit() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    tagName: tag.toUpperCase(), parentElement: null, offsetParent: {},
    parentNode: { replaceChild() {}, removeChild() {} }
  };
  return new Proxy(api, {
    get(target, prop) {
      if (prop === 'firstChild') return store.innerHTML ? {} : null;
      if (prop in target) return target[prop];
      return store[prop];
    },
    set(target, prop, value) {
      store[prop] = ['innerHTML', 'textContent', 'value', 'className'].includes(prop) ? String(value ?? '') : value;
      return true;
    }
  });
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    key: index => [...map.keys()][index] ?? null,
    get length() { return map.size; },
    _map: map
  };
}

// Una pagina finta. La prima (qui sotto) serve alle prove di avvio e di schermo; le prove sulla
// sincronizzazione (dalla 8 in poi) ne aprono ognuna una nuova con makePage({ clock }), così
// partono da un dispositivo pulito e con il tempo finto fin dal primo istante.
// `fire` fa arrivare alla pagina un evento del browser (rete tornata, app di nuovo in primo piano).
function makePage({ clock = null } = {}) {
  const elements = new Map();
  const errors = [];
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const body = makeElement('body');
  body.classList.add('signed-out');
  const handlers = { window: new Map(), document: new Map() };
  const listen = where => (type, handler) => {
    if (!handlers[where].has(type)) handlers[where].set(type, []);
    handlers[where].get(type).push(handler);
  };
  const fire = (where, type) => { for (const handler of handlers[where].get(type) || []) handler({ type }); };
  const timers = clock ? { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout } : { setTimeout, clearTimeout };

  const sandbox = {
    console: {
      log() {}, info() {}, warn() {},
      error: (...args) => errors.push(args.map(a => (a && a.stack) || String(a)).join(' '))
    },
    document: {
      getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement('div')); return elements.get(id); },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => makeElement(tag),
      addEventListener: listen('document'), removeEventListener() {},
      body, head: makeElement('head'), documentElement: makeElement('html'),
      hidden: false, visibilityState: 'visible', activeElement: null, title: 'FitFlow',
      execCommand: () => true
    },
    navigator: { onLine: true, vibrate() {}, userAgent: 'prova' },
    localStorage, sessionStorage,
    location: { href: 'http://localhost/app.html', origin: 'http://localhost', pathname: '/app.html', search: '', hash: '', reload() {}, replace() {} },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: listen('window'), removeEventListener() {}, scrollTo() {}, open: () => null,
    innerWidth: 1280, innerHeight: 800, scrollY: 0,
    fetch: () => Promise.reject(new TypeError('Failed to fetch')),
    requestAnimationFrame: fn => timers.setTimeout(fn, 0),
    MutationObserver: class { observe() {} disconnect() {} },
    HTMLElement: class {},
    Event: class { constructor(type) { this.type = type; } },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval, clearInterval,
    crypto: globalThis.crypto, structuredClone, URL, URLSearchParams, AbortController, Blob, performance, atob, btoa, Intl, TextEncoder
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const run = code => vm.runInContext(code, sandbox);
  return { elements, errors, localStorage, sessionStorage, body, sandbox, run, fire };
}

const { elements, errors, localStorage, sessionStorage, body, sandbox, run } = makePage();

// Lascia concludere tutto ciò che è già pronto a proseguire (risposte arrivate, promesse risolte)
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };

// Un orologio finto per le prove che parlano di attese lunghe (decine di secondi): il tempo
// passa solo quando la prova lo fa passare, così non si aspetta davvero e l'ordine è sempre lo stesso.
function makeClock() {
  const realClear = clearTimeout;
  const timers = new Map();
  let now = 0;
  let seq = 0;
  return {
    get now() { return now; },
    setTimeout(fn, ms = 0, ...args) {
      const id = ++seq;
      timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn, args });
      return id;
    },
    // un timer creato prima dell'orologio finto (un oggetto di Node) si ferma nel modo solito
    clearTimeout(id) { if (typeof id === 'number') timers.delete(id); else realClear(id); },
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        await settle();
        const next = [...timers.values()].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn(...next.args);
      }
      now = until;
      await settle();
    }
  };
}

// ── Per le prove sulla sincronizzazione (dalla 8 in poi) ─────────────────────────────
const httpAnswer = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

// Un IndexedDB finto, quanto basta alle copie di sicurezza dell'app (un archivio con chiave
// «key»): come nel browser, ogni risposta arriva in un secondo momento.
function makeIndexedDb() {
  const stores = new Map();
  const copy = value => JSON.parse(JSON.stringify(value));
  const newRequest = () => ({ result: undefined, error: null, onsuccess: null, onerror: null });
  const transaction = () => {
    const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
    let busy = 0;
    let closed = false;
    const finish = () => {
      if (closed || busy) return;
      closed = true;
      setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); });
    };
    const later = work => {
      busy += 1;
      setImmediate(() => { work(); busy -= 1; finish(); });
    };
    const answerTo = (request, result) => { request.result = result; if (request.onsuccess) request.onsuccess({ target: request }); };
    tx.objectStore = name => {
      const rows = stores.get(name);
      return {
        put(value) { const request = newRequest(); later(() => { rows.set(value.key, copy(value)); answerTo(request, value.key); }); return request; },
        get(key) { const request = newRequest(); later(() => answerTo(request, rows.has(key) ? copy(rows.get(key)) : undefined)); return request; },
        getAll() { const request = newRequest(); later(() => answerTo(request, [...rows.values()].map(copy))); return request; },
        openCursor() {
          const request = newRequest();
          const keys = [...rows.keys()].sort();
          const step = from => later(() => {
            let index = from;
            while (index < keys.length && !rows.has(keys[index])) index += 1;
            if (index >= keys.length) { answerTo(request, null); return; }
            const key = keys[index];
            answerTo(request, { value: copy(rows.get(key)), delete() { rows.delete(key); }, continue() { step(index + 1); } });
          });
          step(0);
          return request;
        }
      };
    };
    setImmediate(finish);
    return tx;
  };
  return {
    stores,
    open() {
      const request = newRequest();
      setImmediate(() => {
        request.result = { createObjectStore(name) { stores.set(name, new Map()); }, transaction };
        if (!stores.size && request.onupgradeneeded) request.onupgradeneeded({ target: request });
        if (request.onsuccess) request.onsuccess({ target: request });
      });
      return request;
    }
  };
}

// Dati di prova «fermi»: nessuna lezione ancora da svolgere, così l'app non ne segna nessuna come
// svolta per conto suo (lo farebbe o no secondo l'ora in cui gira la prova, e sarebbe una modifica).
const quietState = total => {
  const data = buildDemoState(total);
  data.lessons.forEach(lesson => { if (lesson.status === 'scheduled') lesson.status = 'done'; });
  return data;
};
const sessionOf = (id, email = `${id}@fitflow.test`) => ({ access_token: 'token-' + id, user: { id, email, created_at: '2026-01-01T00:00:00Z' } });

// Apre l'app in una pagina nuova e la lascia avviare DAVVERO (initApp, con l'accesso gestito da
// applySession): tempo finto, una libreria Supabase finta con dietro un cloud finto, le copie di
// sicurezza in un IndexedDB finto.
//   rows         che cosa c'è nel cloud: id dell'account → dati
//   session      chi risulta collegato all'avvio (null = nessuno: schermata di accesso)
//   device       quello che c'è già sul dispositivo: { data, meta } (meta.syncedAt: true = la versione che sta nel cloud)
//   failure      come risponde il cloud all'avvio: null = bene, 'network' = rete caduta, 'server' = errore 500,
//                'expired' = il cloud non riconosce più il login (401)
//   account      che cosa risponde il cloud a «l'account esiste ancora?» (vedi sotto)
//   sessionDown  all'avvio manca la rete: il login salvato non si riesce a confermare
async function openApp({ rows = {}, session = null, device = null, failure = null, account = 'exists', sessionDown = false, search = '', googleConnected = false } = {}) {
  const clock = makeClock();
  const page = makePage({ clock });
  const { sandbox, run, localStorage: stored } = page;
  // l'indirizzo con cui si apre l'app (per esempio il ritorno da Google: ?google=connected)
  if (search) Object.assign(sandbox.location, { search, href: 'http://localhost/app.html' + search });
  const idb = makeIndexedDb();
  sandbox.indexedDB = idb;
  const plain = value => JSON.parse(JSON.stringify(value));
  let version = 0;
  const stamp = () => { version += 1; return `2026-12-01T10:${String(Math.floor(version / 60)).padStart(2, '0')}:${String(version % 60).padStart(2, '0')}.000000+00:00`; };
  const cloud = {
    rows: new Map(Object.entries(rows).map(([id, data]) => [id, { app_data: plain(data), updated_at: stamp() }])),
    ops: [],               // le richieste sui dati arrivate (o tentate) verso il cloud, in ordine
    failure,               // null = risponde; 'network' = rete caduta; 'server' = errore 500; 'expired' = login non più valido
    account,               // la risposta a «l'account esiste ancora?»: 'exists' | 'gone' | 'unknown' (nessuna risposta)
    asks: 0,               // quante volte è stato chiesto
    session,
    sessionDown,           // true = senza rete il login salvato non si riesce a confermare
    listeners: [],
    deleteRequests: 0,     // richieste arrivate alla funzione che elimina l'account
    deleteAnswer: () => { throw new TypeError('Failed to fetch'); }
  };
  cloud.emit = (event, next) => { for (const listener of cloud.listeners) listener(event, next); };
  // la tabella user_app_state: una riga per account, visibile e scrivibile solo da chi è collegato
  sandbox.__cloudOp = (table, op, body, filters, single) => {
    if (table !== 'user_app_state') return { data: single ? null : [], error: null, status: 200 };
    const sentBody = body ? plain(body) : null;
    cloud.ops.push(op === 'select' ? 'select' : `${op} clients=${sentBody.app_data.clients.length}`);
    if (cloud.failure === 'network') return { data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 };
    if (cloud.failure === 'server') return { data: null, error: { message: 'Internal Server Error' }, status: 500 };
    if (cloud.failure === 'expired') return { data: null, error: { message: 'JWT expired' }, status: 401 };
    const userId = filters.user_id || sentBody.user_id;
    const allowed = Boolean(cloud.session) && cloud.session.user.id === userId;
    const row = allowed ? cloud.rows.get(userId) || null : null;
    if (op === 'select') {
      const found = row ? plain(row) : null;
      return { data: single ? found : (found ? [found] : []), error: null, status: 200 };
    }
    if (!allowed) return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' }, status: 403 };
    if (op === 'update' && (!row || filters.updated_at !== row.updated_at)) return { data: [], error: null, status: 200 };
    // creare una riga che c'è già: come PostgREST, 409 con il codice della chiave duplicata
    if (op === 'insert' && row) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "user_app_state_pkey"' }, status: 409 };
    const next = { app_data: sentBody.app_data, updated_at: stamp() };
    cloud.rows.set(userId, next);
    return { data: [{ updated_at: next.updated_at }], error: null, status: op === 'update' ? 200 : 201 };
  };
  sandbox.__auth = (what, arg) => {
    if (what === 'listen') { cloud.listeners.push(arg); return null; }
    if (what === 'getSession') {
      if (cloud.sessionDown) return { data: { session: null }, error: { name: 'AuthRetryableFetchError', message: 'Failed to fetch' } };
      return { data: { session: cloud.session }, error: null };
    }
    if (what === 'getUser') {
      cloud.asks += 1;
      if (cloud.account === 'gone') return { data: { user: null }, error: { code: 'user_not_found', status: 403, message: 'User from sub claim in JWT does not exist' } };
      if (cloud.account === 'unknown' || !cloud.session) return { data: { user: null }, error: { name: 'AuthRetryableFetchError', message: 'Failed to fetch' } };
      return { data: { user: { id: cloud.session.user.id } }, error: null };
    }
    if (what === 'signOut') {
      const wasIn = Boolean(cloud.session);
      cloud.session = null;
      if (wasIn) cloud.emit('SIGNED_OUT', null);
      return { error: null };
    }
    return null;
  };
  sandbox.fetch = async (url, options = {}) => {
    const address = String(url);
    if (address.includes('/delete-account')) { cloud.deleteRequests += 1; return cloud.deleteAnswer(options); }
    if (address.includes('/google-status')) return httpAnswer(200, { connected: googleConnected });
    if (address.includes('/rest/v1/client_messages')) return httpAnswer(200, []);
    throw new TypeError('Failed to fetch');
  };
  sandbox.FileReader = class { readAsText(file) { this.result = file.text; setImmediate(() => { if (this.onload) this.onload(); }); } };
  run(`
    window.supabase = { createClient: () => ({
      removeChannel() {},
      channel() { const channel = { on: () => channel, subscribe: () => channel, send: async () => {} }; return channel; },
      auth: {
        getSession: async () => __auth('getSession'),
        getUser: async () => __auth('getUser'),
        signOut: async options => __auth('signOut', options),
        onAuthStateChange: callback => { __auth('listen', callback); return { data: { subscription: { unsubscribe() {} } } }; }
      },
      from: table => {
        let op = 'select', body = null;
        const filters = {};
        const chain = {
          select() { return chain; },
          update(sent) { op = 'update'; body = sent; return chain; },
          insert(sent) { op = 'insert'; body = sent; return chain; },
          upsert(sent) { op = 'upsert'; body = sent; return chain; },
          eq(column, value) { filters[column] = value; return chain; },
          maybeSingle() { return Promise.resolve(__cloudOp(table, op, body, filters, true)); },
          then(resolve, reject) { return Promise.resolve(__cloudOp(table, op, body, filters, false)).then(resolve, reject); }
        };
        return chain;
      }
    }) };
  `);
  stored.setItem('dsworld_supabase_config_v1', JSON.stringify({ supabaseUrl: 'https://db.test', supabaseAnonKey: 'chiave-pubblica' }));
  if (device) {
    stored.setItem('dsworld_clienti_v2', JSON.stringify(device.data));
    if (device.meta) {
      const meta = { ...device.meta };
      if (meta.syncedAt === true) meta.syncedAt = cloud.rows.get(meta.owner).updated_at;
      stored.setItem('dsworld_sync_meta_v1', JSON.stringify(meta));
    }
  }
  scripts.forEach((code, index) => vm.runInContext(code, sandbox, { filename: `app.html (script ${index + 1})` }));
  const toasts = [];
  const questions = [];   // le finestre «sei sicuro?» aperte dall'app: la prova risponde chiamando confirm()
  sandbox.__toast = (message, type) => { toasts.push(`${type}: ${message}`); };
  sandbox.__question = (title, message, confirm, cancel) => { questions.push({ title: String(title), message: String(message), confirm, cancel }); };
  // (la finestra di conferma vera resta in __showConfirm, per le prove che la guardano)
  run(`
    var __showToast = showToast;
    showToast = (message, type = 'info') => { __toast(message, type); __showToast(message, type); };
    var __showConfirm = showConfirm;
    showConfirm = (title, message, onConfirm, confirmLabel, onCancel) => { __question(title, message, onConfirm, onCancel); };
  `);
  for (let turn = 0; turn < 60 && !run('Boolean(cloud.startupDone)'); turn++) await clock.advance(0);
  assert.ok(run('Boolean(cloud.startupDone)'), "l'app non ha finito di avviarsi");
  await clock.advance(0);
  const text = id => String(sandbox.document.getElementById(id).textContent || '');
  return {
    page, clock, run, cloud, toasts, questions, text,
    seconds: () => Math.round(clock.now / 1000),
    clients: () => run('state.clients.length'),
    meta: () => plain(run('getSyncMeta()')),
    rowOf: id => (cloud.rows.has(id) ? cloud.rows.get(id) : null),
    cloudClients: id => (cloud.rows.has(id) ? cloud.rows.get(id).app_data.clients.length : null),
    backups: () => [...(idb.stores.get('daily') || new Map()).values()],
    leftovers: () => [...stored._map.keys()].filter(key => key !== 'dsworld_supabase_config_v1'),
    signedOut: () => page.body.classList.contains('signed-out'),
    // entra un account, come quando la libreria Supabase conferma l'accesso
    async signIn(next) { cloud.session = next; cloud.emit('SIGNED_IN', next); await run('_sessionChain'); await clock.advance(0); },
    // esce dall'account dall'app (è quello che fa «Esci», dopo l'eventuale domanda sulle modifiche non inviate)
    async signOut() { await run('finishLogout()'); await run('_sessionChain'); await clock.advance(0); },
    // una modifica fatta da chi usa l'app: un cliente in più
    addClient(id = 'cliente-nuovo') {
      run(`state.clients.push({ id: ${JSON.stringify(id)}, firstName: 'Nuovo', lastName: 'Cliente', name: 'Nuovo Cliente', shareToken: ${JSON.stringify('codice' + id.replace(/[^a-z0-9]/gi, '').padEnd(14, '0'))} }); saveState(true);`);
    },
    // fa passare il tempo (finto), dopo aver lasciato finire quello che è già in corso (copie di sicurezza comprese)
    async advance(ms) { await clock.advance(0); await clock.advance(0); await clock.advance(ms); },
    // eventi del browser: torna la rete; l'app torna in primo piano
    online() { sandbox.navigator.onLine = true; page.fire('window', 'online'); },
    foreground() { sandbox.document.hidden = false; run('cloud.lastRefreshCheck = 0;'); page.fire('document', 'visibilitychange'); },
    // preme un pulsante dell'app (quello che fa davvero il suo gestore), e aspetta che abbia finito
    async press(id) { await sandbox.document.getElementById(id).__fire('click'); await clock.advance(0); },
    // la sessione finisce SENZA «Esci» (i dati restano sul dispositivo, apposta):
    //   'revocata'  il rinnovo del login non riesce più (sessione revocata da un altro dispositivo): Supabase esce da sé
    //   'scaduta'   il cloud non riconosce più il login (401) quando l'app prova a caricare: l'app chiude la sessione solo qui
    async endSession(how) {
      if (how === 'revocata') {
        cloud.session = null;
        cloud.emit('SIGNED_OUT', null);
      } else {
        const before = cloud.failure;
        cloud.failure = 'expired';
        this.online();
        await clock.advance(3000);
        cloud.failure = before;
      }
      await run('_sessionChain');
      await clock.advance(0);
    }
  };
}

// ── 8. Mai un invio «alla cieca» ─────────────────────────────────────
// I dati del dispositivo vanno nel cloud solo se il dispositivo sa che cosa c'è nel cloud per
// l'account collegato. Ogni prova apre l'app in una pagina nuova e la fa avviare per davvero.
const A = 'utente-a';
const B = 'utente-b';
// tutto ciò che è partito verso il cloud per scrivere (le letture non contano)
const sends = app => app.cloud.ops.filter(op => op !== 'select');
// le modifiche messe da parte tra i backup automatici: [account, clienti]
const setAside = app => app.backups().filter(row => row.tag === 'prima-caricamento').map(row => [row.owner, row.data.clients.map(client => client.id)]);
const cleanDevice = (app, message) => {
  assert.deepStrictEqual([app.clients(), app.leftovers(), app.run('cloud.user'), app.signedOut(), app.run('cloud.deletingAccount')], [0, [], null, true, false], message);
  assert.ok(app.text('authMessage').startsWith('Account eliminato'), app.text('authMessage'));
};

// 8a. Un'eliminazione non riuscita è ancora «in verifica» (la richiesta è caduta, al cloud l'account
//     risulta esistere) e intanto si esce dall'account e si rientra. Prima il blocco dei salvataggi
//     restava acceso fino a 75 secondi anche dopo l'uscita: chi rientrava trovava l'app VUOTA (il
//     caricamento veniva saltato) e la prima modifica sostituiva tutto l'archivio nel cloud.
async function signOutAndBackIn(other) {
  const who = other ? B : A;
  const count = other ? 25 : 40;
  const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A) });
  assert.deepStrictEqual([app.clients(), app.cloud.ops], [40, ['select']], "all'avvio i dati dell'account vengono caricati");
  let done = false;
  app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
  await app.advance(20000);
  assert.deepStrictEqual([app.cloud.deleteRequests, app.run('cloud.deletingAccount'), done], [1, true, false]);
  assert.ok(app.text('deleteAccountError').includes('sto ricontrollando'), app.text('deleteAccountError'));
  await app.signOut();
  assert.deepStrictEqual([app.clients(), app.signedOut()], [0, true], "all'uscita il dispositivo viene pulito");
  const asked = app.cloud.asks;
  // cinque secondi dopo si rientra: l'eliminazione di prima non si è ancora accorta dell'uscita
  await app.advance(5000);
  assert.strictEqual(done, false);
  app.cloud.ops.length = 0;
  await app.signIn(sessionOf(who));
  assert.deepStrictEqual([app.clients(), app.cloud.ops, app.meta().owner], [count, ['select'], who], 'chi rientra trova i suoi dati (prima: app vuota e nessuna richiesta al cloud)');
  assert.strictEqual(app.run('cloud.deletingAccount'), false, 'il blocco non vale per chi rientra');
  // la vecchia attesa passa senza toccare nulla, e senza altre domande per conto di chi era uscito
  await app.advance(90000);
  assert.deepStrictEqual([done, app.run('cloud.deletingAccount'), app.run('_deletingAccount'), app.text('deleteAccountError'), app.clients(), app.cloud.asks], [true, false, false, '', count, asked]);
  // una modifica: parte un aggiornamento («solo se nel cloud c'è ancora la versione che conosco»), mai una sostituzione
  app.addClient();
  await app.advance(5000);
  assert.deepStrictEqual(app.cloud.ops, ['select', `update clients=${count + 1}`]);
  assert.deepStrictEqual([app.cloudClients(A), app.cloudClients(B), app.meta().dirty], other ? [40, 26, false] : [41, 25, false], 'nel cloud nessun archivio è stato sostituito');
}

// 8b. Dispositivo senza dati; il primo caricamento dopo l'accesso non riesce e l'app si apre vuota.
//     Chi la usa aggiunge un cliente. Prima quell'invio creava o SOSTITUIVA l'archivio nel cloud con
//     quel solo cliente. Adesso non parte nulla finché i dati dell'account non sono stati letti;
//     quello che era stato scritto prima finisce tra i backup automatici.
async function firstLoadFails(failure) {
  const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure });
  const version = app.rowOf(A).updated_at;
  assert.deepStrictEqual([app.clients(), app.signedOut(), app.meta().owner], [0, false, undefined], "l'app si apre lo stesso, vuota: i dati dell'account non sono stati letti");
  assert.ok(app.toasts.some(toast => toast.includes(failure === 'network' ? 'Nessuna connessione' : 'Impossibile caricare')), JSON.stringify(app.toasts));
  app.addClient('scritto-prima');
  await app.advance(4000);
  assert.deepStrictEqual(sends(app), [], "finché il cloud non è stato letto non parte nessun invio (prima: la sostituzione dell'intero archivio)");
  assert.deepStrictEqual([app.cloud.ops.length, app.clients(), app.meta().dirty], [2, 1, true], 'si è provato a caricare; la modifica resta sul dispositivo');
  // il cloud continua a non rispondere: altri tentativi di caricamento, sempre senza inviare nulla
  await app.advance(60000);
  assert.ok(app.cloud.ops.length > 2 && sends(app).length === 0, JSON.stringify(app.cloud.ops));
  // il cloud torna a rispondere: al tentativo successivo i dati vengono caricati
  app.cloud.failure = null;
  app.toasts.length = 0;
  await app.advance(61000);
  assert.deepStrictEqual([app.clients(), app.meta().owner, app.meta().dirty], [40, A, false], 'caricati i dati che stanno nel cloud');
  assert.deepStrictEqual([sends(app), app.rowOf(A).updated_at, app.cloudClients(A)], [[], version, 40], 'la riga nel cloud non è stata toccata');
  assert.deepStrictEqual(setAside(app), [[A, ['scritto-prima']]], 'quello che era stato scritto prima è tra i backup automatici');
  assert.deepStrictEqual(app.toasts, ['warn: Le modifiche fatte prima che arrivassero i dati dal cloud sono tra i backup automatici di oggi.']);
  // da qui in poi tutto normale: una modifica è un aggiornamento
  app.addClient('scritto-dopo');
  await app.advance(5000);
  assert.deepStrictEqual([sends(app), app.cloudClients(A)], [['update clients=41'], 41]);
}

// Il caricamento non riuscito viene ritentato anche quando torna la rete e quando si torna sull'app
async function loadRetriedOn(comeBack) {
  const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'network' });
  app.addClient('scritto-prima');
  await app.advance(1000);
  assert.deepStrictEqual([app.clients(), sends(app)], [1, []], 'nessun invio alla cieca');
  app.cloud.failure = null;
  app[comeBack]();
  await app.advance(500);
  assert.deepStrictEqual([app.clients(), app.meta().owner, sends(app), setAside(app)], [40, A, [], [[A, ['scritto-prima']]]], 'dati caricati, nessun invio, modifica di prima tra i backup');
}

// 8e. Esito dell'eliminazione sconosciuto (né la funzione né il cloud rispondono): i salvataggi restano
//     fermi, ma non per sempre. Quando torna la rete o si torna sull'app, l'app lo richiede al cloud.
//     Prima non lo chiedeva più nessuno: i salvataggi restavano fermi finché non si ricaricava l'app.
async function unknownOutcomeThen(answer) {
  const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
  app.cloud.account = 'unknown';
  let done = false;
  app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
  for (let second = 0; !done && second < 300; second++) await app.clock.advance(1000);
  assert.ok(done && app.text('deleteAccountError').includes('Non riesco a sapere'), app.text('deleteAccountError'));
  assert.deepStrictEqual([app.run('cloud.deletingAccount'), app.text('syncBadge')], [true, 'Sync in pausa — eliminazione da verificare']);
  // intanto si continua a lavorare: la modifica resta ferma sul dispositivo
  app.addClient();
  await app.advance(120000);
  const asked = app.cloud.asks;
  assert.deepStrictEqual([sends(app), app.meta().dirty], [[], true], 'finché non si sa, non parte nulla');
  app.cloud.account = answer;
  app.toasts.length = 0;
  if (answer === 'gone') app.foreground(); else app.online();
  await app.advance(5000);
  assert.ok(app.cloud.asks > asked, "l'app richiede al cloud se l'account esiste ancora (prima: nessuna domanda, salvataggi fermi finché non si ricaricava l'app)");
  if (answer === 'exists') {
    assert.deepStrictEqual([app.run('cloud.deletingAccount'), app.run('cloud.deletionUnknown')], [false, false], 'il blocco si toglie');
    assert.deepStrictEqual([sends(app), app.cloudClients(A), app.meta().dirty], [['update clients=41'], 41, false], 'e la modifica rimasta ferma parte, come aggiornamento');
    assert.ok(app.text('deleteAccountError').includes('esiste ancora') && app.toasts.some(toast => toast.includes('esiste ancora')), JSON.stringify(app.toasts));
    assert.strictEqual(app.text('syncBadge'), 'Cloud salvato');
  } else if (answer === 'gone') {
    assert.deepStrictEqual([sends(app), app.cloudClients(A)], [[], 40]);
    cleanDevice(app, "l'eliminazione era riuscita: dispositivo pulito, schermata di accesso");
  } else {
    assert.deepStrictEqual([app.run('cloud.deletingAccount'), app.run('cloud.deletionUnknown'), sends(app), app.clients()], [true, true, [], 41], "ancora nessuna risposta: resta tutto com'è");
    const again = app.cloud.asks;
    app.foreground();
    await app.advance(1000);
    assert.ok(app.cloud.asks > again, 'e alla prossima occasione lo si richiede');
  }
}

// Porta l'app all'esito sconosciuto di un'eliminazione (né la funzione né il cloud rispondono)
async function reachUnknownOutcome() {
  const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
  app.cloud.account = 'unknown';
  let done = false;
  app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
  for (let second = 0; !done && second < 300; second++) await app.clock.advance(1000);
  assert.ok(done && app.run('cloud.deletionUnknown'), app.text('deleteAccountError'));
  return app;
}
const RECHECK_PROMISE = "Ricontrollo in automatico ogni pochi minuti e quando torni sull'app; anche chiudere e riaprire l'app fa ripartire il controllo.";
const UNKNOWN_TOAST = "warn: Non so ancora se l'account è stato eliminato: i salvataggi nel cloud restano fermi. " + RECHECK_PROMISE;

// 8a. L'eliminazione è in corso (la funzione toglie prima l'archivio e per ultimo l'account) e intanto si
//     esce e si rientra con lo stesso account, poi si fa una modifica. Prima l'archivio veniva ricreato nel
//     cloud mentre la funzione lo stava cancellando (e restava online anche dopo l'eliminazione).
//     answer: 'eliminato' (la funzione risponde dopo 45 secondi: fatto), 'errore' (risponde con un errore:
//     l'account esiste ancora), 'risposta persa' (la funzione lavora e elimina, ma la sua risposta si perde
//     dopo 5 secondi: la richiesta si chiude subito, la funzione no)
async function deletionInFlightThenBackIn(answer) {
  const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
  app.cloud.deleteAnswer = options => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
    app.clock.setTimeout(() => { app.cloud.rows.delete(A); }, 12000);
    if (answer !== 'errore') app.clock.setTimeout(() => { app.cloud.account = 'gone'; }, 44000);
    if (answer === 'risposta persa') app.clock.setTimeout(() => reject(new TypeError('Failed to fetch')), 5000);
    else app.clock.setTimeout(() => resolve(answer === 'eliminato' ? httpAnswer(200, { ok: true, googleRevoked: null }) : httpAnswer(500, { error: 'Eliminazione account non completata' })), 45000);
  });
  let done = false;
  app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
  await app.advance(3000);
  await app.signOut();
  await app.advance(1000);
  await app.signIn(sessionOf(A));
  assert.deepStrictEqual([app.clients(), app.run('cloud.deletingAccount'), app.run('_deletingAccount')], [40, false, true], 'chi rientra trova i suoi dati; la richiesta di eliminazione è ancora aperta');
  await app.advance(10000);
  app.addClient('dopo-il-rientro');
  await app.advance(20000);
  assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "l'aggiornamento non trova più l'archivio e, finché la richiesta è aperta, l'archivio non si ricrea");
  assert.strictEqual(app.text('syncBadge'), 'In attesa del cloud');
  for (let second = 0; !done && second < 120; second++) await app.clock.advance(1000);
  await app.advance(1000);
  assert.strictEqual(done, true, 'la richiesta si è chiusa');
  if (answer === 'eliminato') {
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "a eliminazione finita nel cloud non è rimasto nulla dell'account");
    cleanDevice(app, 'account eliminato: dispositivo pulito');
  } else if (answer === 'risposta persa') {
    // finché la funzione può essere al lavoro (75 secondi dall'invio) non si crea nulla; poi, prima di
    // creare, si chiede al cloud se l'account esiste: non esiste più, e il dispositivo viene pulito
    await app.advance(61000);
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "nel cloud non è rimasto nulla dell'account");
    cleanDevice(app, 'account eliminato: dispositivo pulito');
  } else {
    // non eliminato (l'account esiste ancora): finita la richiesta, l'archivio si ricrea da qui
    await app.advance(61000);
    assert.deepStrictEqual([sends(app), app.cloudClients(A), app.meta().dirty], [['update clients=41', 'insert clients=41'], 41, false]);
  }
}

// 8f. Dispositivo condiviso. Il primo caricamento di A non riesce, A scrive un cliente, poi la sessione di A
//     finisce SENZA «Esci» (i dati restano sul dispositivo, apposta) ed entra B. Prima quel cliente finiva tra
//     i backup automatici di B, che poteva vederlo e ripristinarlo nel suo archivio.
async function otherAccountAfterSessionEnds(how) {
  const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A), failure: 'network' });
  app.addClient('di-A-scritto-prima-del-caricamento');
  await app.advance(1000);
  const typedBy = app.meta().typedBy;
  await app.endSession(how);
  assert.deepStrictEqual([app.run('cloud.user'), app.clients(), app.signedOut()], [null, 1, true], 'sessione finita senza «Esci»: i dati restano sul dispositivo');
  app.cloud.failure = null;
  app.toasts.length = 0;
  await app.signIn(sessionOf(B));
  await app.advance(2000);
  const ofA = rows => rows.filter(row => row.data.clients.some(client => String(client.id).startsWith('di-A')));
  assert.deepStrictEqual([app.clients(), app.meta().owner, app.meta().typedBy], [25, B, undefined], 'B trova i suoi dati');
  assert.deepStrictEqual(ofA(await app.run('listDailyBackups()')), [], 'tra i backup che B vede non c\'è nulla di A');
  assert.deepStrictEqual(ofA(app.backups()), [], 'e nemmeno tra le copie rimaste sul dispositivo');
  assert.ok(!app.toasts.some(toast => toast.includes('backup automatici') || toast.includes('perse')), JSON.stringify(app.toasts));
  // B lavora: nel suo archivio arriva solo quello che ha scritto B
  app.addClient('di-B');
  await app.advance(5000);
  assert.deepStrictEqual([sends(app), app.cloudClients(A), app.cloudClients(B)], [['update clients=26'], 40, 26]);
  assert.ok(!app.rowOf(B).app_data.clients.some(client => String(client.id).startsWith('di-A')), "nell'archivio di B non c'è nulla di A");
  assert.strictEqual(typedBy, A, 'quando A ha scritto, sul dispositivo è stato segnato di chi erano le modifiche non ancora confrontate con il cloud');
}

// 8g. Il controllo di sicurezza ha fermato gli invii di A (clienti più che dimezzati) e la sua finestra è
//     aperta; poi cambia chi è collegato. Prima il nuovo account si ritrovava la pausa di A: le sue modifiche
//     non partivano e la finestra mostrava i numeri di A.
async function pauseThenOtherAccount(how) {
  const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A) });
  app.run('showConfirm = __showConfirm;');   // la finestra vera
  const box = app.page.sandbox.document.getElementById('confirmModalBackdrop');
  app.run('state.clients.splice(0, 30); saveState(true);');
  await app.advance(5000);
  assert.deepStrictEqual([sends(app), app.run('cloud.syncPaused'), app.text('syncBadge'), box.classList.contains('open'), app.text('confirmModalTitle')], [[], true, 'Sync in pausa — controllo richiesto', true, 'Controllo di sicurezza']);
  if (how === 'esci') await app.signOut();
  else if (how !== 'diretto') await app.endSession(how);
  await app.signIn(sessionOf(B));
  await app.advance(1000);
  assert.deepStrictEqual([app.clients(), app.run('cloud.syncPaused'), app.run('cloud.pauseInfo'), box.classList.contains('open')], [25, false, null, false], 'B non eredita la pausa di A, e la finestra di A si chiude');
  app.addClient('di-B');
  await app.advance(5000);
  assert.deepStrictEqual([sends(app), app.cloudClients(A), app.cloudClients(B), app.run('cloud.syncPaused')], [['update clients=26'], 40, 26, false], 'la modifica di B parte; nel cloud A resta com\'era');
}

const syncTests = [
  ["8a · eliminazione in verifica, si esce e si rientra con lo stesso account: i dati si caricano, la modifica dopo è un aggiornamento", () => signOutAndBackIn(false)],
  ["8a · …oppure entra un altro account: trova i suoi dati, nessun archivio viene sostituito", () => signOutAndBackIn(true)],
  ["8a · la funzione risponde «eliminato» quando ormai è collegato un altro account: il suo dispositivo non si tocca", async () => {
    const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A) });
    app.cloud.deleteAnswer = options => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
      app.clock.setTimeout(() => resolve(httpAnswer(200, { ok: true, googleRevoked: null })), 45000);
    });
    let done = false;
    app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
    await app.advance(20000);
    await app.signOut();
    await app.signIn(sessionOf(B));
    // B lavora senza rete: ha una modifica non ancora inviata
    app.cloud.rows.delete(A);
    app.cloud.failure = 'network';
    app.addClient('di-b-non-ancora-inviato');
    await app.advance(30000);
    assert.strictEqual(done, true, 'la risposta della funzione è arrivata');
    assert.deepStrictEqual([app.clients(), app.run('cloud.user && cloud.user.id'), app.signedOut(), app.meta().dirty], [26, B, false, true], "i dati dell'altro account, modifiche non inviate comprese, restano dove sono");
    assert.ok(!app.text('authMessage').startsWith('Account eliminato'), app.text('authMessage'));
  }],
  ["8a · eliminazione in corso, si esce, si rientra con lo stesso account e si fa una modifica: finché la richiesta è aperta l'archivio non si ricrea, e a eliminazione finita nel cloud non resta nulla", () => deletionInFlightThenBackIn('eliminato')],
  ["8a · …lo stesso se la risposta della funzione si perde mentre la funzione sta ancora cancellando (la richiesta si chiude prima della funzione)", () => deletionInFlightThenBackIn('risposta persa')],
  ["8a · …se invece la funzione risponde con un errore (l'account esiste ancora), finita la richiesta l'archivio si ricrea da qui", () => deletionInFlightThenBackIn('errore')],
  // Due richieste di eliminazione dello stesso account, tutte e due interrotte da un'uscita e un rientro, con le
  // risposte perse. La funzione della seconda (partita 30 secondi dopo la prima) toglie l'archivio e per ultimo
  // l'account, entro il suo tempo. Prima la fine dell'attesa della PRIMA richiesta toglieva il segno mentre la
  // seconda funzione stava ancora cancellando: una modifica fatta in quel momento ricreava l'archivio, che restava
  // online anche dopo l'eliminazione (e il dispositivo teneva i dati, senza nessun messaggio).
  ["8a · …e con due richieste di fila, tutte e due con la risposta persa: finché una delle due funzioni può essere al lavoro l'archivio non si ricrea", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    let requests = 0;
    app.cloud.deleteAnswer = options => new Promise((resolve, reject) => {
      requests += 1;
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
      app.clock.setTimeout(() => reject(new TypeError('Failed to fetch')), 3000);
      if (requests === 2) {
        // la seconda funzione, entro i 60 secondi che ha: prima l'archivio, per ultimo l'account
        app.clock.setTimeout(() => { app.cloud.rows.delete(A); }, 50000);
        app.clock.setTimeout(() => { app.cloud.account = 'gone'; }, 58000);
      }
    });
    const askThenOutAndIn = async () => {
      app.run("deleteAccountNow('utente-a@fitflow.test')");
      await app.advance(2000);
      await app.signOut();
      await app.advance(1000);
      await app.signIn(sessionOf(A));
    };
    await askThenOutAndIn();
    await app.advance(27000);
    assert.deepStrictEqual([app.seconds(), app.run('_deletingAccount'), app.run('_deletingAccountFor')], [30, false, A], 'la prima richiesta si è chiusa, la sua funzione può essere ancora al lavoro');
    await askThenOutAndIn();
    await app.advance(5000);
    assert.deepStrictEqual([app.cloud.deleteRequests, app.run('_deletingAccount'), app.run('_deletingAccountFor')], [2, false, A], 'anche la seconda si è chiusa');
    // a 75 secondi finisce l'attesa della prima richiesta: la seconda funzione può essere ancora al lavoro
    while (app.seconds() < 77) await app.clock.advance(1000);
    assert.strictEqual(app.run('_deletingAccountFor'), A, 'il segno resta (prima: tolto qui)');
    while (app.seconds() < 81) await app.clock.advance(1000);
    app.addClient('modifica-dopo-81-secondi');
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "l'aggiornamento non trova più l'archivio, e l'archivio non si ricrea");
    await app.advance(60000);
    assert.deepStrictEqual([sends(app), app.rowOf(A), app.cloud.account], [['update clients=41'], null, 'gone'], "a eliminazione finita nel cloud non è rimasto nulla dell'account");
    cleanDevice(app, 'account eliminato: dispositivo pulito');
  }],
  // La stessa cosa quando la seconda richiesta riceve subito una risposta (un errore) mentre la funzione della
  // prima, la cui risposta si era persa, sta ancora cancellando. Prima la fine della seconda richiesta toglieva il segno.
  ["8a · …o se la seconda richiesta riceve subito un errore mentre la funzione della prima sta ancora cancellando: l'archivio non si ricrea", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    let requests = 0;
    app.cloud.deleteAnswer = options => new Promise((resolve, reject) => {
      requests += 1;
      if (requests === 2) { resolve(httpAnswer(500, { error: 'Eliminazione account non completata' })); return; }
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
      app.clock.setTimeout(() => reject(new TypeError('Failed to fetch')), 3000);
      // la prima funzione, entro i 60 secondi che ha: prima l'archivio, per ultimo l'account
      app.clock.setTimeout(() => { app.cloud.rows.delete(A); }, 40000);
      app.clock.setTimeout(() => { app.cloud.account = 'gone'; }, 55000);
    });
    app.run("deleteAccountNow('utente-a@fitflow.test')");
    await app.advance(2000);
    await app.signOut();
    await app.advance(1000);
    await app.signIn(sessionOf(A));
    await app.advance(7000);
    let done = false;
    app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
    for (let second = 0; !done && second < 60; second++) await app.clock.advance(1000);
    assert.ok(done && app.text('deleteAccountError').startsWith("L'eliminazione non è stata completata"), app.text('deleteAccountError'));
    assert.deepStrictEqual([app.cloud.deleteRequests, app.run('_deletingAccount'), app.run('_deletingAccountFor')], [2, false, A], 'la seconda richiesta si è chiusa; la funzione della prima può essere ancora al lavoro (prima: segno tolto qui)');
    while (app.seconds() < 41) await app.clock.advance(1000);
    app.addClient('modifica-dopo-41-secondi');
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "l'aggiornamento non trova più l'archivio, e l'archivio non si ricrea");
    await app.advance(60000);
    assert.deepStrictEqual([sends(app), app.rowOf(A), app.cloud.account], [['update clients=41'], null, 'gone'], "a eliminazione finita nel cloud non è rimasto nulla dell'account");
    cleanDevice(app, 'account eliminato: dispositivo pulito');
  }],
  ["8b · primo caricamento non riuscito (rete caduta): nessun invio finché il cloud non è stato letto, poi dati caricati e modifica di prima tra i backup", () => firstLoadFails('network')],
  ["8b · …lo stesso con un errore del server", () => firstLoadFails('server')],
  ["8b · il caricamento non riuscito si ritenta quando torna la rete", () => loadRetriedOn('online')],
  ["8b · …e quando si torna sull'app", () => loadRetriedOn('foreground')],
  // Prima, senza modifiche da inviare, il caricamento non riuscito non si ritentava finché si restava
  // sull'app: si vedeva un account VUOTO, che si può scambiare per dati persi.
  ["8b · primo caricamento non riuscito e nessuna modifica: l'app riprova da sé (dopo 5, 10, 20, 40 secondi, poi ogni minuto) finché i dati non arrivano", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    assert.deepStrictEqual([app.clients(), app.cloud.ops, app.text('syncBadge')], [0, ['select'], 'Errore caricamento']);
    const loads = [];
    for (const second of [4, 6, 14, 16, 34, 36, 74, 76, 134, 136, 194, 196]) {
      await app.clock.advance(second * 1000 - app.clock.now);
      loads.push(app.cloud.ops.length);
    }
    assert.deepStrictEqual(loads, [1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7], 'tentativi di caricamento a 5, 15, 35, 75, 135 e 195 secondi');
    assert.deepStrictEqual([sends(app), app.clients()], [[], 0], "senza i dati dell'account non parte nessun invio");
    app.cloud.failure = null;
    await app.advance(60000);
    assert.deepStrictEqual([app.clients(), app.meta().owner, app.meta().dirty, sends(app), app.text('syncBadge')], [40, A, false, [], 'Cloud caricato']);
    const ops = app.cloud.ops.length;
    await app.advance(10 * 60 * 1000);
    assert.strictEqual(app.cloud.ops.length, ops, 'arrivati i dati, i tentativi finiscono');
  }],
  ["8b · …e smette quando si esce dall'account; a un nuovo accesso i tentativi ripartono da 5 secondi", async () => {
    const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A), failure: 'network' });
    await app.advance(200000);
    assert.strictEqual(app.cloud.ops.length, 7, 'tentativi a 5, 15, 35, 75, 135, 195 secondi: ormai uno al minuto');
    await app.signOut();
    await app.advance(10 * 60 * 1000);
    assert.strictEqual(app.cloud.ops.length, 7, "fuori dall'account non si prova più a caricare");
    // entra B, e anche il suo primo caricamento non riesce
    await app.signIn(sessionOf(B));
    assert.deepStrictEqual([app.clients(), app.cloud.ops.length], [0, 8]);
    app.cloud.failure = null;
    await app.advance(6000);
    assert.deepStrictEqual([app.clients(), app.cloud.ops.length], [25, 9], 'il primo nuovo tentativo arriva dopo 5 secondi, non dopo un minuto');
    await app.advance(10 * 60 * 1000);
    assert.strictEqual(app.cloud.ops.length, 9, 'arrivati i dati, i tentativi finiscono');
  }],
  // La richiesta di eliminazione dell'account ferma i tentativi di caricamento. Se non riesce (la funzione risponde
  // con un errore: l'account esiste ancora) li deve far ripartire: altrimenti l'app resta vuota finché non si
  // preme un pulsante o si torna sull'app.
  ["8b · …e riparte dopo un'eliminazione dell'account non riuscita: tornato il cloud, i dati arrivano da sé entro un minuto e non si invia nulla", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    app.cloud.deleteAnswer = () => Promise.resolve(httpAnswer(500, { error: 'Eliminazione account non completata' }));
    let done = false;
    app.run("deleteAccountNow('utente-a@fitflow.test')").then(() => { done = true; });
    for (let second = 0; !done && second < 300; second++) await app.clock.advance(1000);
    assert.ok(done && app.text('deleteAccountError').startsWith("L'eliminazione non è stata completata"), app.text('deleteAccountError'));
    assert.deepStrictEqual([app.run('cloud.deletingAccount'), app.clients(), app.meta().owner, sends(app)], [false, 0, undefined, []], "l'account esiste ancora; i suoi dati non sono ancora arrivati");
    app.cloud.failure = null;
    const reads = app.cloud.ops.length;
    await app.advance(60000);
    assert.deepStrictEqual([app.clients(), app.meta().owner, app.meta().dirty, sends(app), app.text('syncBadge')], [40, A, false, [], 'Cloud caricato'], 'i dati arrivano senza premere nulla, e non parte nessun invio');
    assert.strictEqual(app.cloud.ops.length, reads + 1, 'un solo caricamento in più');
  }],
  // «Riprova» (banner) e «Sincronizza ora»: il loro messaggio. Prima «Riprova» diceva «Ancora offline»
  // anche quando il cloud aveva risposto e i dati erano sullo schermo, subito dopo l'avviso sui backup.
  ["8b · «Riprova» dopo un caricamento riuscito (con le modifiche di prima messe tra i backup): nessun messaggio di errore", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    assert.strictEqual(app.text('syncBadge'), 'Errore caricamento', 'il banner con «Riprova» si mostra');
    app.addClient('scritto-prima');
    await app.advance(500);
    app.cloud.failure = null;
    app.toasts.length = 0;
    await app.press('offlineRetryBtn');
    assert.deepStrictEqual([app.clients(), app.meta().owner, app.meta().dirty, sends(app)], [40, A, false, []]);
    assert.deepStrictEqual(app.toasts, ['warn: Le modifiche fatte prima che arrivassero i dati dal cloud sono tra i backup automatici di oggi.'], 'nessun «Ancora offline»');
    app.addClient('scritto-dopo');
    app.toasts.length = 0;
    await app.press('offlineRetryBtn');
    assert.deepStrictEqual([sends(app), app.cloudClients(A), app.toasts], [['update clients=41'], 41, ['ok: Sincronizzazione completata.']]);
  }],
  ["8b · «Ancora offline» solo se il cloud non ha risposto; se ha risposto con un errore il messaggio è un altro (per «Riprova» e per «Sincronizza ora»)", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    const tryNow = async (button, failure) => { app.cloud.failure = failure; app.toasts.length = 0; await app.press(button); return app.toasts.slice(); };
    const OFFLINE = 'error: Ancora offline. Riprova più tardi.';
    const FAILED = 'error: Sincronizzazione non riuscita. Riprova più tardi.';
    assert.deepStrictEqual(await tryNow('offlineRetryBtn', 'network'), [OFFLINE]);
    assert.deepStrictEqual(await tryNow('manualSyncBtn', 'network'), [OFFLINE], '«Sincronizza ora» lo dice anche lui (prima: nessun messaggio)');
    assert.deepStrictEqual(await tryNow('offlineRetryBtn', 'server'), [FAILED]);
    assert.deepStrictEqual(await tryNow('manualSyncBtn', 'server'), [FAILED]);
    assert.deepStrictEqual([app.clients(), sends(app)], [0, []]);
    assert.deepStrictEqual(await tryNow('manualSyncBtn', null), ['ok: Sincronizzazione completata.'], 'dati arrivati, nulla da inviare');
    assert.deepStrictEqual([app.clients(), app.meta().owner, sends(app)], [40, A, []]);
    // dati arrivati e nulla da inviare, ma adesso il cloud non risponde: lo si dice (non si tace)
    const later = await tryNow('offlineRetryBtn', 'network');
    assert.ok(later.includes(OFFLINE) && !later.includes(FAILED), JSON.stringify(later));
  }],
  // Dati veri: nel cloud c'è una lezione di ieri ancora «da svolgere» (l'app non era stata aperta da allora), oppure
  // clienti senza link del portale (dati vecchi). Appena arrivati i dati l'app li sistema da sé (lezione segnata
  // svolta, link creati): è una modifica, che parte poco dopo. Prima i pulsanti dicevano «Sincronizzazione non
  // riuscita» proprio mentre comparivano i clienti, e pochi secondi dopo l'indicatore diceva «Cloud salvato».
  ["8b · «Riprova» e «Sincronizza ora» con dati che l'app sistema da sé appena arrivati (lezione di ieri ancora da svolgere, clienti senza link del portale): nessun messaggio di errore, e la modifica parte da sé", async () => {
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const day = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    const withPastLesson = () => {
      const data = quietState(40);
      Object.assign(data.lessons.find(lesson => lesson.clientId), { status: 'scheduled', date: day, time: '10:00' });
      return data;
    };
    const withoutPortalLinks = () => {
      const data = quietState(40);
      data.clients.forEach(client => { delete client.shareToken; });
      return data;
    };
    for (const [what, makeData] of [['lezione di ieri', withPastLesson], ['clienti senza link', withoutPortalLinks]]) {
      for (const button of ['offlineRetryBtn', 'manualSyncBtn']) {
        const app = await openApp({ rows: { [A]: makeData() }, session: sessionOf(A), failure: 'server' });
        app.cloud.failure = null;
        app.toasts.length = 0;
        await app.press(button);
        assert.deepStrictEqual([app.clients(), app.meta().owner, app.toasts], [40, A, []], `${what}, ${button}: dati arrivati, nessun messaggio di errore`);
        await app.advance(5000);
        assert.deepStrictEqual([sends(app), app.meta().dirty, app.text('syncBadge')], [['update clients=40'], false, 'Cloud salvato'], `${what}, ${button}: la modifica fatta dall'app parte da sé`);
        const saved = app.rowOf(A).app_data;
        const fixed = what === 'lezione di ieri'
          ? !saved.lessons.some(lesson => lesson.status === 'scheduled')
          : saved.clients.every(client => client.shareToken);
        assert.ok(fixed, `${what}, ${button}: nel cloud c'è la versione sistemata`);
      }
    }
    // la stessa cosa dopo una modifica scritta prima che arrivassero i dati: si vede solo l'avviso sui backup
    const app = await openApp({ rows: { [A]: withPastLesson() }, session: sessionOf(A), failure: 'server' });
    app.addClient('scritto-prima');
    await app.advance(500);
    app.cloud.failure = null;
    app.toasts.length = 0;
    await app.press('offlineRetryBtn');
    assert.deepStrictEqual([app.clients(), app.meta().owner, setAside(app)], [40, A, [[A, ['scritto-prima']]]]);
    assert.deepStrictEqual(app.toasts, ['warn: Le modifiche fatte prima che arrivassero i dati dal cloud sono tra i backup automatici di oggi.'], 'nessun «Sincronizzazione non riuscita»');
  }],
  // Dati già caricati, una modifica, e l'invio del pulsante stesso riceve un errore del server: il pulsante lo
  // dice, anche quando proprio durante quell'invio l'app mette in coda un'altra modifica (in coda c'è un nuovo
  // invio, ma quello del tocco non è riuscito).
  ["8b · dati già caricati e invio del pulsante non riuscito: «Riprova» e «Sincronizza ora» lo dicono, anche se intanto un'altra modifica si è messa in coda", async () => {
    const FAILED = 'error: Sincronizzazione non riuscita. Riprova più tardi.';
    for (const button of ['offlineRetryBtn', 'manualSyncBtn']) {
      const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
      app.page.sandbox.__cloudOpReal = app.page.sandbox.__cloudOp;
      // le letture vanno, le scritture ricevono un errore del server
      app.run(`__cloudOp = (table, op, body, filters, single) => (table === 'user_app_state' && op !== 'select') ? { data: null, error: { message: 'Internal Server Error' }, status: 500 } : __cloudOpReal(table, op, body, filters, single);`);
      app.addClient('da-inviare');
      app.toasts.length = 0;
      await app.press(button);
      assert.ok(app.toasts.includes(FAILED), `${button}: ${JSON.stringify(app.toasts)}`);
      // una modifica arriva proprio durante l'invio del pulsante (che non riesce)
      app.run(`__cloudOp = (table, op, body, filters, single) => { if (table === 'user_app_state' && op !== 'select') { state.clients.push({ id: 'durante', firstName: 'D', lastName: 'X', name: 'D X', shareToken: 'codicedurante0000' }); saveState(); return { data: null, error: { message: 'Internal Server Error' }, status: 500 }; } return __cloudOpReal(table, op, body, filters, single); };`);
      app.toasts.length = 0;
      await app.press(button);
      assert.deepStrictEqual(app.toasts, [FAILED], `${button}: l'invio del tocco non è riuscito, anche con un nuovo invio in coda`);
      // tornato il cloud, tutto parte da sé
      app.run('__cloudOp = __cloudOpReal;');
      await app.advance(5000);
      assert.deepStrictEqual([app.meta().dirty, app.cloudClients(A)], [false, 42], `${button}: tornato il cloud, le modifiche arrivano`);
    }
  }],
  // A preme il pulsante; mentre il suo invio è in viaggio esce ed entra B (i cui dati l'app sistema da sé appena
  // arrivati, con un invio in coda). La risposta all'invio di A non riguarda B: sullo schermo di B il pulsante
  // premuto da A non dice nulla.
  ["8b · il pulsante premuto da un account non parla a quello entrato nel frattempo", async () => {
    const noLinks = () => { const data = quietState(25); data.clients.forEach(client => { delete client.shareToken; }); return data; };
    for (const outcome of ['200', '500']) {
      for (const button of ['manualSyncBtn', 'offlineRetryBtn']) {
        const app = await openApp({ rows: { [A]: quietState(40), [B]: noLinks() }, session: sessionOf(A) });
        const sb = app.page.sandbox;
        sb.__cloudOpReal = sb.__cloudOp;
        let release = null;
        sb.__hold = new Promise(resolve => { release = resolve; });
        sb.__outcome = outcome;
        app.run(`__cloudOp = (table, op, body, filters, single) => (table === 'user_app_state' && op !== 'select' && filters.user_id === 'utente-a') ? ((answer) => __hold.then(() => answer))(__outcome === '200' ? __cloudOpReal(table, op, body, filters, single) : ({ data: null, error: { message: 'Internal Server Error' }, status: 500 })) : __cloudOpReal(table, op, body, filters, single);`);
        app.toasts.length = 0;
        let finished = false;
        const pressing = sb.document.getElementById(button).__fire('click').then(() => { finished = true; });
        await app.advance(0);
        await app.signOut();
        await app.signIn(sessionOf(B));
        app.toasts.length = 0;
        release();
        for (let i = 0; i < 10 && !finished; i++) await app.clock.advance(0);
        await pressing;
        const fromButton = app.toasts.filter(toast => /Sincronizzazione|Ancora offline/.test(toast));
        assert.deepStrictEqual(fromButton, [], `${outcome} ${button}: nessun messaggio del tocco di A sullo schermo di B`);
        await app.advance(5000);
        assert.deepStrictEqual([app.meta().owner, app.meta().dirty, app.cloudClients(B)], [B, false, 25], `${outcome} ${button}: B carica e salva i suoi dati`);
      }
    }
  }],
  ["8b · «Sincronizza ora» sull'app non ancora caricata: carica i dati (una volta sola, anche se premuto più volte), non invia nulla", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    app.cloud.failure = null;
    const answers = await Promise.all([app.run('syncStateToCloud(true)'), app.run('syncStateToCloud(true)'), app.run('syncStateToCloud(true)')]);
    assert.deepStrictEqual(answers, [true, true, true]);
    assert.deepStrictEqual([app.clients(), app.cloud.ops, setAside(app), app.meta().owner], [40, ['select', 'select'], [], A], 'un solo caricamento in più oltre a quello dell\'avvio');
  }],
  ["8b · ultima difesa: l'invio che crea o sostituisce l'archivio non parte se il dispositivo non ha letto il cloud per questo account", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'server' });
    app.cloud.failure = null;
    app.run("state.clients.push({ id: 'scritto-prima', name: 'Nuovo Cliente', shareToken: 'codicescrittoprima000' }); setSyncMeta({ dirty: true });");
    assert.strictEqual(await app.run('pushSnapshotOnce()'), false);
    assert.deepStrictEqual([app.cloud.ops, app.cloudClients(A)], [['select'], 40], 'nessuna richiesta partita');
  }],
  ["8c · account nuovo: letto il cloud (vuoto) e chiesto se l'account esiste, l'archivio viene creato", async () => {
    const N = 'utente-nuovo';
    const app = await openApp({ rows: {}, session: sessionOf(N) });
    assert.deepStrictEqual([app.cloud.ops, app.cloud.asks], [['select', 'insert clients=0'], 1]);
    assert.deepStrictEqual([app.cloudClients(N), app.meta().owner, app.meta().dirty, typeof app.meta().syncedAt], [0, N, false, 'string']);
    assert.ok(app.rowOf(N).app_data.packages.length > 0, 'con i pacchetti di esempio');
    app.addClient();
    await app.advance(5000);
    assert.deepStrictEqual(sends(app), ['insert clients=0', 'update clients=1'], 'poi solo aggiornamenti');
  }],
  ["8c · account nuovo con il primo caricamento non riuscito: niente invio alla cieca, poi l'archivio nasce e le modifiche di prima vanno tra i backup", async () => {
    const N = 'utente-nuovo';
    const app = await openApp({ rows: {}, session: sessionOf(N), failure: 'server' });
    app.addClient('scritto-prima');
    await app.advance(1000);
    assert.deepStrictEqual(sends(app), []);
    app.cloud.failure = null;
    await app.advance(10000);
    assert.deepStrictEqual([sends(app), app.cloudClients(N), app.clients(), setAside(app)], [['insert clients=0'], 0, 0, [[N, ['scritto-prima']]]]);
    assert.ok(app.toasts.some(toast => toast.includes('backup automatici')), JSON.stringify(app.toasts));
  }],
  ["8c · archivio sparito dal cloud ma account esistente: alla prima modifica si ricrea da qui, dopo averlo chiesto al cloud", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.cloud.rows.delete(A);
    app.addClient();
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.cloud.asks, app.cloudClients(A), app.clients(), app.meta().dirty], [['update clients=41', 'insert clients=41'], 1, 41, 41, false]);
  }],
  // Quello che il dispositivo sa («nel cloud non c'è nulla») può essere vecchio: qui la creazione
  // non riesce subito, e intanto l'archivio nasce su un altro dispositivo. Prima la creazione era
  // un «crea o sostituisci»: al tentativo successivo l'archivio nato altrove veniva sostituito.
  ["8c · il dispositivo crede che nel cloud non ci sia nulla, ma intanto l'archivio è nato altrove: la creazione è rifiutata e i dati si uniscono, nulla viene sostituito", async () => {
    const N = 'utente-nuovo';
    const app = await openApp({ rows: {}, session: sessionOf(N), account: 'unknown' });
    assert.deepStrictEqual([sends(app), app.meta().owner, app.meta().syncedAt], [[], N, null], 'letto il cloud (vuoto); non si sa se l\'account esiste: per ora non si crea nulla');
    app.addClient('di-questo-dispositivo');
    await app.advance(1000);
    assert.deepStrictEqual(sends(app), []);
    // intanto, da un altro dispositivo, l'archivio nasce con i suoi clienti
    const elsewhere = quietState(3);
    app.cloud.rows.set(N, { app_data: elsewhere, updated_at: '2026-12-01T11:00:00.000000+00:00' });
    app.cloud.account = 'exists';
    await app.advance(61000);
    assert.deepStrictEqual(sends(app), ['insert clients=1', 'update clients=4'], 'la creazione è rifiutata (c\'è già), poi parte un aggiornamento con i dati uniti');
    assert.deepStrictEqual([app.cloudClients(N), app.clients(), app.meta().dirty], [4, 4, false]);
    const ids = app.rowOf(N).app_data.clients.map(client => client.id);
    assert.ok(ids.includes('di-questo-dispositivo') && elsewhere.clients.every(client => ids.includes(client.id)), 'nel cloud ci sono i clienti di tutti e due: ' + JSON.stringify(ids));
    assert.ok(app.toasts.some(toast => toast.includes('Dati uniti')), JSON.stringify(app.toasts));
  }],
  ["8c · importare un backup e ripristinare una copia automatica: i dati cambiano anche nel cloud, con un aggiornamento", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.run(`importBackup({ text: ${JSON.stringify(JSON.stringify(quietState(12)))} })`);
    await settle();
    assert.deepStrictEqual(app.questions.map(question => question.title), ['Importa backup']);
    app.questions.pop().confirm();
    await app.advance(5000);
    assert.deepStrictEqual([app.clients(), sends(app), app.cloudClients(A)], [12, ['update clients=12'], 12]);
    // l'elenco dei backup automatici: i pulsanti «Ripristina» come li disegna l'app
    const buttons = [];
    let drawn = '';
    app.page.elements.set('autoBackupList', {
      set innerHTML(value) { drawn = String(value); },
      get innerHTML() { return drawn; },
      querySelectorAll: () => [...drawn.matchAll(/data-restore-backup="([^"]+)"/g)].map(match => {
        const button = { key: match[1], getAttribute: () => match[1], addEventListener(type, handler) { button.click = handler; } };
        buttons.push(button);
        return button;
      })
    });
    await app.run('renderAutoBackups()');
    buttons.find(button => button.key.endsWith('|prima-import')).click();
    assert.deepStrictEqual(app.questions.map(question => question.title), ['Ripristina backup']);
    app.questions.pop().confirm();
    await app.advance(5000);
    assert.deepStrictEqual([app.clients(), sends(app), app.cloudClients(A)], [40, ['update clients=12', 'update clients=40'], 40]);
  }],
  ["8c-bis · un «backup» con date o orari delle lezioni fuori formato non si carica: niente domanda, nulla cambia", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    const crafted = (field, value) => {
      const data = quietState(12);
      data.lessons[0][field] = value;
      return JSON.stringify(JSON.stringify(data));
    };
    for (const [field, value] of [['time', '<img src=x onerror=alert(1)>'], ['time', '10:00" onclick="x'], ['date', "2026-12-01');alert('"]]) {
      app.toasts.length = 0;
      app.run(`importBackup({ text: ${crafted(field, value)} })`);
      await settle();
      assert.deepStrictEqual(app.questions.map(question => question.title), [], `${field}=${value}: nessuna domanda di importazione`);
      assert.ok(app.toasts.includes('error: Backup non valido.'), `${field}=${value}: ${JSON.stringify(app.toasts)}`);
    }
    await app.advance(5000);
    assert.deepStrictEqual([app.clients(), sends(app), app.cloudClients(A)], [40, [], 40], 'i dati restano quelli di prima');
  }],
  ["8c-quater · un «backup» con codice in durata, pacchetto o orario fisso: si carica ma il codice resta testo", async () => {
    for (const [label, mutate, draw] of [
      ['lesson.duration', data => { data.lessons[0].duration = '<img src=x onerror=alert(1)>'; },
        (app, data) => { app.run(`renderDayAgenda(${JSON.stringify(data.lessons[0].date)})`); return String(app.page.elements.get('agendaWrap').innerHTML || ''); }],
      ['package.weeks', data => { data.packages[0].weeks = '<img src=x onerror=alert(2)>'; },
        app => { app.run('renderPackages()'); return String(app.page.elements.get('packageList')?.innerHTML || ''); }],
      ['client.fixedTime', data => {
        const client = data.clients[0];
        client.fixedTime = '09:00" autofocus onfocus="alert(3)';
        const plan = data.plans.find(p => p.clientId === client.id && p.id === client.activePlanId) || data.plans.find(p => p.clientId === client.id);
        data.packages.find(p => p.id === plan.packageId).lessonsTotal = 99;
      }, (app, data) => {
        app.run(`state.selectedClientId = ${JSON.stringify(data.clients[0].id)}; openPianificaModal();`);
        return String(app.page.elements.get('pianificaContent').innerHTML || '');
      }]
    ]) {
      const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
      const data = quietState(12);
      mutate(data);
      app.run(`importBackup({ text: ${JSON.stringify(JSON.stringify(data))} })`);
      await settle();
      assert.deepStrictEqual(app.questions.map(question => question.title), ['Importa backup'], label);
      app.questions.pop().confirm();
      await app.advance(5000);
      const html = draw(app, data);
      assert.ok(html.length > 0, `${label}: la schermata è stata disegnata`);
      assert.ok(!html.includes('<img src=x'), `${label}: niente <img> vero nella pagina`);
      assert.ok(!html.includes('" autofocus onfocus'), `${label}: nessuna uscita dall'attributo`);
    }
  }],
  ["8c-ter · ritorno da Google: «collegato» solo se il controllo dello stato lo conferma", async () => {
    for (const googleConnected of [false, true]) {
      const app = await openApp({ rows: { [A]: quietState(3) }, session: sessionOf(A), search: '?google=connected', googleConnected });
      await settle();
      await app.advance(1000);
      const said = app.toasts.filter(toast => toast.includes('Google'));
      if (googleConnected) assert.ok(said.includes('ok: Google Calendar collegato.'), JSON.stringify(said));
      else assert.deepStrictEqual(said, ['error: Connessione Google non riuscita.'], 'stato «non collegato»: niente «collegato»');
    }
  }],
  ["8c · «solo cache locale» e poi un accesso: quei dati non vengono inviati (come prima) e adesso restano tra i backup", async () => {
    const local = await openApp({});
    local.run('cloud.allowLocalOnly = true; updateUserBadge();');
    local.addClient('locale-1');
    local.addClient('locale-2');
    await local.advance(5000);
    assert.deepStrictEqual([local.cloud.ops, local.signedOut()], [[], false], 'in «solo cache locale» non parte nulla');
    const device = { data: JSON.parse(local.page.localStorage.getItem('dsworld_clienti_v2')), meta: JSON.parse(local.page.localStorage.getItem('dsworld_sync_meta_v1')) };
    assert.deepStrictEqual([device.data.clients.length, device.meta.owner, device.meta.dirty, device.meta.typedBy], [2, undefined, true, undefined], 'in «solo cache locale» le modifiche non sono di nessun account');
    for (const existing of [false, true]) {
      const app = await openApp({ rows: existing ? { [A]: quietState(40) } : {}, device });
      assert.deepStrictEqual([app.signedOut(), app.cloud.ops], [true, []], 'senza accesso: schermata di login');
      await app.signIn(sessionOf(A));
      await app.advance(1000);
      assert.deepStrictEqual([app.clients(), sends(app), app.cloudClients(A), app.meta().owner], existing ? [40, [], 40, A] : [0, ['insert clients=0'], 0, A]);
      assert.deepStrictEqual(setAside(app), [[A, ['locale-1', 'locale-2']]]);
    }
  }],
  ["8c · avvio senza rete sui dati del dispositivo, una modifica, poi la sessione viene ritrovata: parte un aggiornamento", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), sessionDown: true, device: { data: quietState(40), meta: { owner: A, syncedAt: true, dirty: false } } });
    assert.deepStrictEqual([app.clients(), app.signedOut(), app.run('cloud.user'), app.run('cloud.offlineOwner'), app.cloud.ops], [40, false, null, A, []]);
    app.addClient();
    await app.advance(5000);
    assert.deepStrictEqual(app.cloud.ops, [], 'senza sessione non parte nulla');
    app.cloud.sessionDown = false;
    app.online();
    await app.advance(5000);
    assert.deepStrictEqual([app.run('cloud.user.id'), sends(app), app.cloudClients(A), app.clients(), app.meta().dirty], [A, ['update clients=41'], 41, 41, false]);
  }],
  // 8d. L'account è stato eliminato (da un altro dispositivo, o da un'eliminazione di cui non era
  //     arrivata la risposta) ma su questo dispositivo il login vale ancora. Prima, non trovando più
  //     nulla nel cloud, l'app ricreava l'archivio da qui: i dati cancellati tornavano online.
  ["8d · account eliminato altrove, login ancora valido, una modifica: nel cloud non si ricrea nulla e il dispositivo viene pulito", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.cloud.rows.delete(A);
    app.cloud.account = 'gone';
    app.addClient();
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [['update clients=41'], null], "l'aggiornamento non trova più nulla, e nel cloud non viene ricreato nulla");
    cleanDevice(app, 'il dispositivo viene pulito e si torna alla schermata di accesso');
  }],
  ["8d · …lo stesso riaprendo l'app", async () => {
    const app = await openApp({ rows: {}, session: sessionOf(A), account: 'gone', device: { data: quietState(40), meta: { owner: A, syncedAt: '2026-11-30T09:00:00.000000+00:00', dirty: false } } });
    await app.advance(1000);
    assert.deepStrictEqual([sends(app), app.rowOf(A)], [[], null]);
    cleanDevice(app, "all'avvio: dispositivo pulito, schermata di accesso");
  }],
  ["8d · il cloud non dice se l'account esiste: adesso non si crea nulla, si riprova; saputo che esiste, l'archivio si ricrea", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.cloud.rows.delete(A);
    app.cloud.account = 'unknown';
    app.addClient();
    await app.advance(30000);
    assert.deepStrictEqual([sends(app), app.rowOf(A), app.clients(), app.signedOut()], [['update clients=41'], null, 41, false], 'niente creato, niente cancellato');
    assert.ok(app.cloud.asks >= 2, 'la domanda viene ripetuta: ' + app.cloud.asks);
    app.cloud.account = 'exists';
    await app.advance(61000);
    assert.deepStrictEqual([sends(app), app.cloudClients(A), app.meta().dirty], [['update clients=41', 'insert clients=41'], 41, false]);
  }],
  ["8d · …e riaprendo l'app: senza risposta non si crea nulla (e non si cancella nulla), poi l'archivio si ricrea", async () => {
    const app = await openApp({ rows: {}, session: sessionOf(A), account: 'unknown', device: { data: quietState(40), meta: { owner: A, syncedAt: '2026-11-30T09:00:00.000000+00:00', dirty: false } } });
    await app.advance(1000);
    assert.deepStrictEqual([sends(app), app.rowOf(A), app.clients(), app.signedOut()], [[], null, 40, false]);
    app.cloud.account = 'exists';
    await app.advance(61000);
    assert.deepStrictEqual([sends(app), app.cloudClients(A), app.meta().dirty], [['insert clients=40'], 40, false]);
  }],
  ["8e · esito dell'eliminazione sconosciuto, poi torna la rete e l'account esiste: il blocco si toglie e i salvataggi ripartono", () => unknownOutcomeThen('exists')],
  ["8e · …si torna sull'app e l'account non esiste più: dispositivo pulito", () => unknownOutcomeThen('gone')],
  ["8e · …ancora nessuna risposta: resta tutto fermo, e alla prossima occasione si richiede", () => unknownOutcomeThen('unknown')],
  // Con il wifi collegato ma senza internet il browser non manda l'evento «rete tornata»: prima un'app
  // lasciata in primo piano restava con i salvataggi fermi per sempre.
  ["8e · esito sconosciuto, internet torna ma il browser non se ne accorge e l'app resta in primo piano: lo si richiede da sé ogni 3 minuti", async () => {
    const app = await reachUnknownOutcome();
    const said = { dialog: app.text('deleteAccountError'), toasts: app.toasts.slice() };
    app.addClient();
    const asked = app.cloud.asks;
    await app.advance(170000);
    assert.deepStrictEqual([app.cloud.asks, sends(app), app.run('cloud.deletingAccount')], [asked, [], true], 'nei primi minuti non si chiede nulla');
    await app.advance(15000);
    assert.deepStrictEqual([app.cloud.asks, sends(app), app.run('cloud.deletionUnknown')], [asked + 1, [], true], 'dopo 3 minuti lo si richiede da sé; ancora nessuna risposta: resta tutto fermo');
    app.cloud.account = 'exists';
    await app.advance(180000);
    assert.strictEqual(app.cloud.asks, asked + 2, '…e dopo altri 3 minuti di nuovo');
    assert.deepStrictEqual([app.run('cloud.deletingAccount'), sends(app), app.cloudClients(A), app.meta().dirty, app.text('syncBadge')], [false, ['update clients=41'], 41, false, 'Cloud salvato'], "l'account esiste: il blocco si toglie e la modifica rimasta ferma parte");
    const after = app.cloud.asks;
    await app.advance(10 * 60 * 1000);
    assert.strictEqual(app.cloud.asks, after, 'tolto il blocco, il ricontrollo automatico si ferma');
    // la finestra e l'avviso promettono solo quello che succede davvero (prima: «appena torna la connessione»)
    assert.ok(said.dialog.endsWith(RECHECK_PROMISE), said.dialog);
    assert.ok(said.toasts.includes(UNKNOWN_TOAST), JSON.stringify(said.toasts));
  }],
  ["8e · …e con «Sincronizza ora» o «Riprova» lo si richiede subito; finché non si sa, lo si dice", async () => {
    const app = await reachUnknownOutcome();
    app.addClient();
    const asked = app.cloud.asks;
    app.toasts.length = 0;
    await app.press('manualSyncBtn');
    assert.deepStrictEqual([app.cloud.asks, sends(app), app.toasts], [asked + 1, [], [UNKNOWN_TOAST]], 'ancora nessuna risposta');
    app.cloud.account = 'exists';
    app.toasts.length = 0;
    await app.press('offlineRetryBtn');
    await app.advance(1000);
    assert.deepStrictEqual([app.cloud.asks, app.run('cloud.deletingAccount'), sends(app), app.cloudClients(A)], [asked + 2, false, ['update clients=41'], 41]);
    assert.deepStrictEqual(app.toasts, ['ok: Il tuo account esiste ancora: i salvataggi nel cloud ripartono.', 'ok: Sincronizzazione completata.']);
  }],
  ["8e · …e uscendo dall'account il ricontrollo automatico si ferma", async () => {
    const app = await reachUnknownOutcome();
    await app.signOut();
    assert.deepStrictEqual([app.run('cloud.deletingAccount'), app.run('cloud.deletionRecheckTimer')], [false, null]);
  }],
  ["8f · il primo caricamento di A non riesce, A scrive un cliente, la sessione di A finisce senza «Esci» (revocata) ed entra B: nulla di A finisce a B", () => otherAccountAfterSessionEnds('revocata')],
  ["8f · …lo stesso se il cloud non riconosce più il login di A (sessione scaduta)", () => otherAccountAfterSessionEnds('scaduta')],
  ["8f · …e una modifica fatta sul dispositivo dopo la fine della sessione di A, senza nessuno collegato, resta di A: non finisce a B", async () => {
    const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A), failure: 'network' });
    await app.advance(1000);
    await app.endSession('revocata');
    // (per esempio una lezione passata che l'app segna come svolta mentre è aperta la schermata di accesso)
    app.addClient('di-A-dopo-la-fine-della-sessione');
    await app.advance(2000);
    const typedBy = app.meta().typedBy;
    app.cloud.failure = null;
    app.toasts.length = 0;
    await app.signIn(sessionOf(B));
    await app.advance(2000);
    const ofA = rows => rows.filter(row => row.data.clients.some(client => String(client.id).startsWith('di-A')));
    assert.deepStrictEqual([app.clients(), app.meta().owner], [25, B]);
    assert.deepStrictEqual([ofA(await app.run('listDailyBackups()')), ofA(app.backups())], [[], []], 'nulla di quella modifica tra i backup di B o sul dispositivo');
    assert.ok(!app.toasts.some(toast => toast.includes('backup automatici') || toast.includes('perse')), JSON.stringify(app.toasts));
    assert.strictEqual(typedBy, A, "la modifica fatta senza nessuno collegato è stata segnata come di chi era collegato prima");
  }],
  ["8f · dopo «Esci» (dispositivo pulito) una modifica fatta senza nessuno collegato non è segnata come di chi è uscito", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    await app.signOut();
    app.addClient('dopo-esci');
    await app.advance(1000);
    assert.deepStrictEqual([app.clients(), app.meta().typedBy], [1, undefined]);
  }],
  ["8f · ultima difesa: modifiche segnate come di un altro account non finiscono tra i backup di chi carica i suoi dati", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'network' });
    app.addClient('di-un-altro');
    // (per strada non succede: all'accesso applySession le avrebbe già tolte dal dispositivo)
    app.run(`setSyncMeta({ typedBy: ${JSON.stringify(B)} });`);
    app.cloud.failure = null;
    app.toasts.length = 0;
    assert.strictEqual(await app.run('hydrateStateFromCloud({ announce: false })'), true);
    assert.deepStrictEqual([app.clients(), app.meta().owner, setAside(app)], [40, A, []], 'caricati i dati di A; nulla messo da parte');
    assert.ok(!app.toasts.some(toast => toast.includes('backup automatici') || toast.includes('perse')), JSON.stringify(app.toasts));
    assert.strictEqual(app.meta().typedBy, undefined, "i dati sul dispositivo ora sono di A: il segno dell'altro account non resta");
    // A continua a lavorare senza rete, la sua sessione finisce senza «Esci» e A rientra. Prima, con quel segno
    // rimasto, al rientro il dispositivo veniva pulito: la modifica di A restava solo nel backup del giorno.
    app.cloud.failure = 'network';
    app.addClient('di-A-non-ancora-inviato');
    await app.advance(3000);
    await app.endSession('revocata');
    app.cloud.failure = null;
    await app.signIn(sessionOf(A));
    await app.advance(3000);
    const hasIt = clients => clients.some(client => client.id === 'di-A-non-ancora-inviato');
    assert.deepStrictEqual([app.clients(), hasIt(app.run('state.clients')), hasIt(app.rowOf(A).app_data.clients)], [41, true, true], 'la modifica di A è ancora sul dispositivo ed è arrivata al cloud');
  }],
  ["8f · …il segno dell'altro account non resta nemmeno sulle altre due strade del caricamento: archivio ancora da creare, unione con modifiche di A", async () => {
    // archivio ancora da creare (account nuovo), dispositivo senza dati
    const fresh = await openApp({ rows: {}, session: sessionOf(A), failure: 'network' });
    fresh.run(`setSyncMeta({ typedBy: ${JSON.stringify(B)} });`);
    fresh.cloud.failure = null;
    await fresh.run('hydrateStateFromCloud({ announce: false })');
    assert.deepStrictEqual([fresh.meta().owner, fresh.meta().typedBy, sends(fresh)], [A, undefined, ['insert clients=0']]);
    // unione: A ha una modifica non ancora inviata e intanto il cloud è cambiato da un altro dispositivo
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.cloud.failure = 'network';
    app.addClient('di-A');
    await app.advance(1000);
    app.cloud.rows.set(A, { app_data: quietState(40), updated_at: '2026-12-01T11:00:00.000000+00:00' });
    app.run(`setSyncMeta({ typedBy: ${JSON.stringify(B)} });`);
    app.cloud.failure = null;
    assert.strictEqual(await app.run('hydrateStateFromCloud({ announce: false })'), true);
    assert.deepStrictEqual([app.meta().owner, app.meta().typedBy, app.clients()], [A, undefined, 41]);
  }],
  ["8f · …se invece rientra lo stesso account: i suoi dati arrivano e quello che aveva scritto prima resta tra i suoi backup", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A), failure: 'network' });
    app.addClient('scritto-prima');
    await app.advance(1000);
    await app.endSession('revocata');
    app.cloud.failure = null;
    app.toasts.length = 0;
    await app.signIn(sessionOf(A));
    await app.advance(2000);
    assert.deepStrictEqual([app.clients(), app.meta().owner, sends(app), setAside(app)], [40, A, [], [[A, ['scritto-prima']]]]);
    assert.ok(app.toasts.includes('warn: Le modifiche fatte prima che arrivassero i dati dal cloud sono tra i backup automatici di oggi.'), JSON.stringify(app.toasts));
  }],
  ["8g · controllo di sicurezza aperto per A, A esce ed entra B: B non eredita la pausa, la finestra si chiude, la modifica di B parte", () => pauseThenOtherAccount('esci')],
  ["8g · …lo stesso se la sessione di A finisce senza «Esci»", () => pauseThenOtherAccount('revocata')],
  ["8g · …o se entra B senza che A sia uscito", () => pauseThenOtherAccount('diretto')],
  ["8g · …e B non eredita nemmeno una conferma data da A (backup importato, invio non ancora partito): se B toglie di colpo molti clienti, il controllo ferma l'invio", async () => {
    const app = await openApp({ rows: { [A]: quietState(40), [B]: quietState(25) }, session: sessionOf(A) });
    app.cloud.failure = 'network';
    app.run(`importBackup({ text: ${JSON.stringify(JSON.stringify(quietState(12)))} })`);
    await settle();
    app.questions.pop().confirm();
    await app.advance(3000);
    assert.deepStrictEqual([app.clients(), app.cloudClients(A), app.run('cloud.massChangeConfirmed')], [12, 40, true], 'importazione confermata da A, ma il cloud non risponde: la conferma aspetta l\'invio');
    await app.endSession('revocata');
    app.cloud.failure = null;
    await app.signIn(sessionOf(B));
    await app.advance(1000);
    app.questions.length = 0;
    app.run('state.clients.splice(0, 20); saveState(true);');
    await app.advance(5000);
    assert.deepStrictEqual([app.cloudClients(B), app.run('cloud.syncPaused'), app.questions.map(question => question.title)], [25, true, ['Controllo di sicurezza']], 'i 20 clienti tolti di colpo da B non arrivano al cloud senza una domanda');
  }],
  ["8g · …se invece rientra lo stesso account il controllo si rifà da capo: non parte nulla finché non si risponde", async () => {
    const app = await openApp({ rows: { [A]: quietState(40) }, session: sessionOf(A) });
    app.run('state.clients.splice(0, 30); saveState(true);');
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.run('cloud.syncPaused')], [[], true]);
    await app.endSession('revocata');
    app.questions.length = 0;
    await app.signIn(sessionOf(A));
    await app.advance(5000);
    assert.deepStrictEqual([sends(app), app.run('cloud.syncPaused'), app.questions.map(question => question.title), app.cloudClients(A)], [[], true, ['Controllo di sicurezza'], 40]);
  }]
];

(async () => {
  // ── 1. Prima di caricare i dati non si salva nulla ──────────────────
  // (Un'attesa che non si conclude mai, per esempio un passo che aspetta del tempo finto che nessuno
  //  fa passare, farebbe finire il programma in silenzio e con esito «tutto bene»: se non si è
  //  arrivati in fondo, è un errore.)
  let reachedEnd = false;
  process.on('exit', code => {
    if (reachedEnd || code !== 0) return;
    console.error("  NO   le prove si sono fermate prima della fine: un'attesa non si è mai conclusa");
    process.exitCode = 1;
  });
  // Sul dispositivo ci sono i dati di un account: se l'avvio si interrompesse,
  // nessun salvataggio "a vuoto" deve poterli sostituire.
  const demo = buildDemoState(40);
  localStorage.setItem('dsworld_clienti_v2', JSON.stringify(demo));
  localStorage.setItem('dsworld_sync_meta_v1', JSON.stringify({ owner: 'utente-di-prova', dirty: false, syncedAt: '2026-11-13T06:00:00.000000+00:00' }));
  const savedBefore = localStorage.getItem('dsworld_clienti_v2');

  // ── 2. Lo script arriva in fondo ────────────────────────────────────
  scripts.forEach((code, index) => {
    try {
      vm.runInContext(code, sandbox, { filename: `app.html (script ${index + 1})` });
    } catch (error) {
      console.error(`NO   avvio interrotto nello script ${index + 1}:\n     ${error.stack || error}`);
      process.exit(1);
    }
  });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.strictEqual(run('state.clients.length'), 40, 'i dati del dispositivo vengono caricati');
  assert.strictEqual(run('state.lessons.length'), demo.lessons.length);
  assert.strictEqual(body.classList.contains('signed-out'), false, 'con i dati di un account già presenti l\'app si apre subito, senza schermata di accesso');
  console.log('  ok   lo script di app.html arriva in fondo e carica i dati del dispositivo');

  // ── 3. Tutte le sezioni si disegnano ────────────────────────────────
  const steps = [
    ['schermata principale', 'renderAll()'],
    ['vista settimana', "state.calendarView = 'week'; renderCalendarOnly()"],
    ['vista giorno', "state.calendarView = 'day'; state.selectedDay = todayISO(); renderCalendarOnly()"],
    ['vista mese', "state.calendarView = 'month'; renderCalendarOnly()"],
    ['gestionale mensile', 'renderReport()'],
    ['avvisi operativi', 'renderOperazioniModal()'],
    ['clienti a rischio', 'renderAtRiskModal()'],
    ['completamento', 'renderCompletamentoModal()'],
    ['giornata', 'renderDayModal(todayISO())'],
    ['scheda lezione', 'openLessonModal(state.lessons[0].id)'],
    ['modulo cliente (modifica)', 'renderClientModal(state.clients[0])'],
    ['modulo cliente (nuovo)', 'renderClientModal(null)'],
    ['pacchetti', 'renderPackages()'],
    ['profilo trainer', 'renderTrainerProfile()'],
    ['ogni cliente selezionato', 'state.clients.forEach(client => { state.selectedClientId = client.id; renderSelectedClient(); })'],
    ['avvisi e statistiche di ogni piano', 'getAlerts(); state.plans.forEach(plan => planStats(plan))'],
    ['lezione senza orario e cliente con caratteri speciali', "state.lessons.push({ id: 'l_x', clientId: state.clients[0].id, planId: state.clients[0].activePlanId, date: todayISO(), status: 'scheduled' }); state.clients[0].firstName = '<b>Anna & \"Co\"'; invalidateDerivedData(); renderAll(); state.calendarView = 'week'; renderCalendarOnly(); state.calendarView = 'day'; renderCalendarOnly(); state.calendarView = 'month';"]
  ];
  for (const [title, code] of steps) {
    try {
      run(code);
    } catch (error) {
      console.error(`  NO   ${title}\n       ${error.stack || error}`);
      process.exit(1);
    }
    const renderErrors = errors.filter(text => text.includes('Errore di visualizzazione'));
    if (renderErrors.length) {
      console.error(`  NO   ${title}\n       ${renderErrors.join('\n       ')}`);
      process.exit(1);
    }
    console.log('  ok   ' + title);
  }

  // ── 4. Uno stato non ancora caricato non viene mai salvato ──────────
  // (stessa pagina, simulando il momento prima del caricamento)
  assert.ok(savedBefore.length > 1000);
  run("_stateLoaded = false; const __keep = [state.clients, state.lessons]; state.clients = []; state.lessons = []; saveState(true); saveLocalState(); saveUiState(); state.clients = __keep[0]; state.lessons = __keep[1]; _stateLoaded = true;");
  const savedAfter = JSON.parse(localStorage.getItem('dsworld_clienti_v2'));
  assert.strictEqual(savedAfter.clients.length, 40, 'uno stato vuoto non ancora caricato non sostituisce i dati salvati');
  console.log('  ok   prima del caricamento dei dati non viene salvato nulla');

  // ── 5. Controllo di sicurezza sugli invii ───────────────────────────
  run("setSyncMeta({ baseClients: 40, baseLessons: 200 }); cloud.massChangeConfirmed = false;");
  assert.strictEqual(run("detectMassDeletion({ clients: new Array(38), lessons: new Array(190) })"), null, 'piccole variazioni: invio normale');
  assert.ok(run("detectMassDeletion({ clients: new Array(3), lessons: new Array(190) })"), 'clienti più che dimezzati: invio fermato');
  assert.ok(run("detectMassDeletion({ clients: new Array(40), lessons: new Array(10) })"), 'lezioni più che dimezzate: invio fermato');
  assert.strictEqual(run("cloud.massChangeConfirmed = true; detectMassDeletion({ clients: [], lessons: [] })"), null, 'dopo la conferma (import/ripristino) l\'invio passa');
  console.log('  ok   un calo improvviso dei dati ferma l\'invio al cloud finché non viene confermato');

  // ── 6. Copia completa dei dati: tutti i messaggi, anche quando sono tanti ──
  const doc = sandbox.document;
  const text = id => String(doc.getElementById(id).textContent || '');
  const answer = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  const allMessages = Array.from({ length: 2300 }, (_, i) => ({ id: 'm' + i, user_id: 'utente-di-prova', client_id: demo.clients[0].id, sender: 'client', text: 'Messaggio ' + i }));
  let serverMaxRows = 1000;
  let requests = [];
  sandbox.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    requests.push(u);
    assert.strictEqual(u.pathname, '/rest/v1/client_messages');
    assert.strictEqual(u.searchParams.get('user_id'), 'eq.utente-di-prova', 'si chiedono solo i propri messaggi');
    assert.strictEqual(options.headers.Authorization, 'Bearer token-di-prova');
    const offset = Number(u.searchParams.get('offset'));
    const limit = Math.min(serverMaxRows, Number(u.searchParams.get('limit')));
    return answer(200, allMessages.slice(offset, offset + limit));
  };
  sandbox.__getUser = async () => ({ data: { user: { id: 'utente-di-prova' } }, error: null });
  sandbox.__signOut = async () => ({ error: null });
  const logIn = () => run(`
    DEFAULT_SUPABASE_URL = 'https://db.test'; DEFAULT_SUPABASE_ANON_KEY = 'chiave-pubblica';
    setSyncMeta({ owner: 'utente-di-prova', dirty: false });
    cloud.session = { access_token: 'token-di-prova' };
    cloud.user = { id: 'utente-di-prova', email: 'trainer@fitflow.test', created_at: '2026-01-01T00:00:00Z' };
    cloud.client = { removeChannel() {}, auth: {
      getSession: async () => ({ data: { session: cloud.session } }),
      getUser: () => __getUser(),
      signOut: () => __signOut()
    } };
    updateUserBadge();
  `);
  logIn();
  let fetched = await run('fetchAllTrainerMessages()');
  assert.strictEqual(fetched.length, 2300, 'più di 1000 messaggi: arrivano tutti');
  assert.deepStrictEqual(requests.map(u => u.searchParams.get('offset')), ['0', '1000', '2000', '2300']);
  serverMaxRows = 400; requests = [];
  fetched = await run('fetchAllTrainerMessages()');
  assert.strictEqual(fetched.length, 2300, 'anche se il cloud restituisce meno righe per volta');
  assert.strictEqual(new Set(Array.from(fetched, m => m.id)).size, 2300, 'nessun messaggio doppio');
  const fullFile = JSON.parse(JSON.stringify(run(`buildFullExport({ snapshot: getSnapshot(), messages: [{ id: 'm', client_id: state.clients[1].id }], account: cloud.user, google: cloud.google, exportedAt: 'adesso' })`)));
  assert.strictEqual(fullFile.clients.length, 40);
  assert.strictEqual(fullFile.account.email, 'trainer@fitflow.test');
  assert.strictEqual(fullFile.messages[0].clientName, demo.clients[1].name);
  console.log('  ok   copia completa dei dati: tutti i messaggi, a pagine, con il nome del cliente');

  // ── 6b. "Scollega" Google Calendar ──────────────────────────────────
  // Il server dice anche se è riuscito a togliere l'accesso dal lato di Google
  // (googleRevoked): quando non ci è riuscito l'app lo spiega, con l'indirizzo
  // da cui l'utente può toglierlo da sé.
  {
    const box = doc.getElementById('confirmModalBackdrop');
    const button = doc.getElementById('disconnectGoogleBtn');
    const toasts = [];
    sandbox.__toast = (message, type) => { toasts.push(`${type}: ${message}`); };
    run('var __showToast = showToast; showToast = (message, type) => { __toast(message, type); __showToast(message, type); };');
    let sent = [];
    let during = null;
    let serverAnswer = () => answer(200, { ok: true, googleRevoked: true });
    sandbox.fetch = async (url, options = {}) => {
      sent.push({ url: String(url), method: options.method, auth: options.headers?.Authorization });
      during = { label: text('googleStatusLabel'), buttonOff: button.disabled };
      // un secondo tocco mentre la richiesta è in corso non deve farne partire un'altra
      if (sent.length === 1) await run('disconnectGoogleCalendar()');
      return serverAnswer();
    };
    const scollega = async () => {
      sent = []; toasts.length = 0; during = null;
      run("cloud.google.connected = true; cloud.google.calendarName = 'FitFlow Clienti'; updateGoogleUi();");
      assert.strictEqual(button.disabled, false, 'con Google collegato il pulsante "Scollega" è acceso');
      await run('disconnectGoogleCalendar()');
    };

    // Accesso tolto anche dal lato di Google, oppure Google non era collegato, oppure
    // il server non lo dice (versione precedente): conferma normale, nessun avviso
    for (const body of [{ ok: true, googleRevoked: true }, { ok: true, googleRevoked: null }, { ok: true }]) {
      serverAnswer = () => answer(200, body);
      await scollega();
      assert.deepStrictEqual(sent, [{ url: '/.netlify/functions/google-disconnect', method: 'POST', auth: 'Bearer token-di-prova' }], 'una sola richiesta, con il login di chi usa l\'app');
      assert.deepStrictEqual(during, { label: 'Scollegamento in corso', buttonOff: true }, 'mentre la richiesta è in corso il pulsante è spento');
      assert.strictEqual(run('cloud.google.connected'), false, "l'app non considera più Google collegato");
      assert.strictEqual(text('googleStatusLabel'), 'Non collegato');
      assert.deepStrictEqual(toasts, ['ok: Google Calendar scollegato.']);
      assert.strictEqual(box.classList.contains('open'), false, 'nessun avviso: ' + JSON.stringify(body));
    }

    // Scollegato, ma l'accesso dal lato di Google non è stato tolto: lo si dice in una
    // finestra che resta aperta, con l'indirizzo da cui toglierlo a mano
    serverAnswer = () => answer(200, { ok: true, googleRevoked: false });
    await scollega();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(run('cloud.google.connected'), false, "l'app non considera più Google collegato");
    assert.strictEqual(box.classList.contains('open'), true, "l'avviso resta a schermo finché non viene chiuso");
    assert.strictEqual(text('confirmModalTitle'), 'Google Calendar scollegato');
    assert.ok(text('confirmModalMsg').includes('myaccount.google.com/connections'), "l'avviso dice dove togliere l'accesso a mano");
    assert.deepStrictEqual(toasts, [], "al posto della conferma normale c'è l'avviso");
    box.classList.remove('open');
    run('unlockBodyScroll()');

    // Il server risponde con un errore: Google resta collegato e si può riprovare
    serverAnswer = () => answer(500, { error: 'Disconnessione Google non riuscita' });
    await scollega();
    assert.deepStrictEqual(toasts, ['error: Scollegamento non riuscito.']);
    assert.strictEqual(run('cloud.google.connected'), true, 'dopo un errore Google risulta ancora collegato');
    assert.strictEqual(button.disabled, false, 'si può riprovare');
    assert.strictEqual(text('googleStatusLabel'), 'Connesso');
    assert.strictEqual(box.classList.contains('open'), false);

    // Google non collegato: il pulsante non fa partire nulla
    run('resetGoogleState()');
    sent = [];
    await run('disconnectGoogleCalendar()');
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(button.disabled, true, 'senza Google collegato il pulsante "Scollega" è spento');

    run('showToast = __showToast;');
    console.log('  ok   "Scollega" Google: conferma normale, avviso se Google non ha tolto l\'accesso, errore segnalato');
  }

  // ── 6c. "Nuovo link" del portale ────────────────────────────────────
  // Crea un link nuovo per un cliente e disattiva quello vecchio. I messaggi già
  // scambiati vengono portati sul codice nuovo PRIMA del cambio: se quel passo non
  // riesce non cambia nulla. Il link vecchio smette di funzionare quando il cambio
  // arriva nel cloud.
  {
    const TOKEN_RE = /^[A-Za-z0-9_-]{12,64}$/;   // lo stesso controllo della funzione client-portal
    const clientId = demo.clients[3].id;
    const idJson = JSON.stringify(clientId);
    const tokenNow = () => run(`getClient(${idJson}).shareToken`);
    const box = doc.getElementById('confirmModalBackdrop');
    const NOT_CREATED = 'error: Nuovo link non creato: serve la connessione. Quello attuale resta valido.';
    const toasts = [];
    sandbox.__toast = (message, type) => { toasts.push(`${type}: ${message}`); };
    run('var __showToast = showToast; showToast = (message, type) => { __toast(message, type); __showToast(message, type); };');
    run('var __selected = state.selectedClientId;');
    let requests = [];
    let moveAnswer = () => answer(204, null);
    let saves = [];           // il codice di quel cliente in ogni salvataggio arrivato al cloud
    let saveAnswer = () => ({ data: [{ updated_at: '2026-11-13T09:00:00.000000+00:00' }], error: null, status: 200 });
    let portalKnows = () => true;   // il portale riconosce il link che gli viene chiesto?
    sandbox.fetch = async (url, options = {}) => {
      const u = new URL(String(url));
      const method = options.method || 'GET';
      const body = options.body ? JSON.parse(options.body) : null;
      if (u.pathname === '/functions/v1/client-portal') {
        // il controllo finale dell'app: la stessa richiesta che fa la pagina del cliente
        requests.push({ path: u.pathname, method, body });
        return portalKnows(body.token) ? answer(200, { client: { name: 'Cliente' }, lessons: [], messages: [] }) : answer(404, { error: 'Link non valido o scaduto' });
      }
      assert.strictEqual(u.pathname, '/rest/v1/client_messages', 'richiesta non prevista: ' + u.pathname);
      assert.strictEqual(options.headers.Authorization, 'Bearer token-di-prova');
      requests.push({ path: u.pathname, method, client: u.searchParams.get('client_id'), user: u.searchParams.get('user_id'), token: u.searchParams.get('client_token'), body, tokenAtRequest: tokenNow() });
      if (method === 'PATCH' && body && 'client_token' in body) return moveAnswer();
      return answer(method === 'GET' ? 200 : 201, method === 'GET' ? [] : null);
    };
    const checks = () => requests.filter(r => r.path === '/functions/v1/client-portal').map(r => [r.body.token, r.body.action]);
    sandbox.__cloudSave = body => { saves.push(Array.from(body.app_data.clients).find(c => c.id === clientId).shareToken); };
    sandbox.__cloudAnswer = async () => saveAnswer();
    run('cloud.client.from = () => { const chain = { update: body => { __cloudSave(body); return chain; }, upsert: body => { __cloudSave(body); return chain; }, eq: () => chain, select: () => __cloudAnswer() }; return chain; };');
    const moves = () => requests.filter(r => r.method === 'PATCH' && r.body && 'client_token' in r.body);
    const reset = () => { requests = []; saves = []; toasts.length = 0; };
    const rigenera = () => run(`regenerateClientPortalLink(${idJson})`);
    const oldToken = tokenNow();
    assert.ok(oldToken, 'il cliente di prova ha già un link');

    // Il pulsante c'è nella scheda del cliente, sia nella versione grande sia in quella per telefono
    run(`state.selectedClientId = ${idJson}; renderSelectedClient();`);
    const drawn = [...elements.values()].map(element => String(element.innerHTML)).join('\n');
    assert.ok(drawn.includes('id="regenPortalLinkBtn"'), 'pulsante "Nuovo link" nella scheda cliente');
    assert.ok(drawn.includes('id="mobileRegenPortalLinkBtn"'), 'pulsante "Nuovo link" nella scheda per telefono');
    // (disegnare la scheda fa anche caricare i messaggi del cliente: si aspetta che finisca e si riparte da zero)
    await new Promise(resolve => setTimeout(resolve, 20));
    reset();

    // Prima si chiede conferma: finché non si conferma non parte nulla
    run(`confirmRegeneratePortalLink(getClient(${idJson}))`);
    assert.strictEqual(box.classList.contains('open'), true, 'prima di cambiare il link si chiede conferma');
    assert.ok(text('confirmModalTitle').startsWith('Nuovo link per '));
    assert.ok(text('confirmModalMsg').includes('smetterà di funzionare'));
    assert.strictEqual(requests.length, 0);
    assert.strictEqual(tokenNow(), oldToken);
    box.classList.remove('open');
    run('unlockBodyScroll()');

    // Senza connessione, o con l'app aperta sui soli dati del dispositivo: non cambia nulla
    sandbox.navigator.onLine = false;
    assert.strictEqual(await rigenera(), false);
    sandbox.navigator.onLine = true;
    run('var __user = cloud.user; cloud.user = null;');
    assert.strictEqual(await rigenera(), false);
    run('cloud.user = __user;');
    assert.strictEqual(tokenNow(), oldToken, 'il link attuale resta valido');
    assert.strictEqual(requests.length + saves.length, 0, 'nessuna richiesta partita');
    assert.deepStrictEqual(toasts, [NOT_CREATED, NOT_CREATED]);

    // I messaggi non si riescono a spostare (errore del server, rete caduta): non cambia nulla
    for (const failure of [() => answer(500, { message: 'errore' }), () => { throw new TypeError('Failed to fetch'); }]) {
      reset();
      moveAnswer = failure;
      assert.strictEqual(await rigenera(), false);
      assert.strictEqual(moves().length, 1, 'lo spostamento dei messaggi è stato tentato');
      assert.strictEqual(tokenNow(), oldToken, 'il link attuale resta valido');
      assert.strictEqual(saves.length, 0, 'nessun salvataggio partito');
      assert.strictEqual(run('getSyncMeta().dirty'), false);
      assert.deepStrictEqual(toasts, [NOT_CREATED]);
    }

    // Tutto riesce: prima i messaggi (con il link ancora vecchio), poi il cambio, poi il cloud
    reset();
    moveAnswer = () => answer(204, null);
    const first = rigenera();
    assert.strictEqual(await rigenera(), false, 'un secondo tocco mentre è in corso non fa partire nulla');
    assert.strictEqual(await first, true);
    const newToken = tokenNow();
    assert.notStrictEqual(newToken, oldToken, 'il cliente ha un codice nuovo');
    assert.match(newToken, TOKEN_RE, 'il codice nuovo è nel formato che il portale accetta');
    assert.deepStrictEqual(moves(), [{ path: '/rest/v1/client_messages', method: 'PATCH', client: 'eq.' + clientId, user: 'eq.utente-di-prova', token: 'neq.' + newToken, body: { client_token: newToken }, tokenAtRequest: oldToken }],
      'si spostano solo i messaggi di quel cliente e di quel trainer, quando il link è ancora quello vecchio');
    assert.deepStrictEqual(saves, [newToken], 'al cloud arriva il codice nuovo: da lì il link vecchio non funziona più');
    assert.deepStrictEqual(checks(), [[newToken, 'get_data']], 'alla fine si controlla che il portale apra il link nuovo');
    assert.strictEqual(run('getSyncMeta().dirty'), false);
    const DONE = 'ok: Nuovo link creato. Quello vecchio non funziona più: invia al cliente quello nuovo.';
    assert.deepStrictEqual(toasts, [DONE]);

    // Il portale non riconosce subito il link nuovo: si ripete UNA volta il salvataggio e poi si apre
    reset();
    portalKnows = () => saves.length >= 2;
    assert.strictEqual(await rigenera(), true);
    assert.deepStrictEqual(saves, [tokenNow(), tokenNow()], 'un salvataggio in più, con lo stesso codice');
    assert.deepStrictEqual(checks(), [[tokenNow(), 'get_data'], [tokenNow(), 'get_data']]);
    assert.deepStrictEqual(toasts, [DONE]);

    // Il portale non lo riconosce nemmeno dopo: l'app lo dice, invece di dare tutto per fatto
    reset();
    portalKnows = () => false;
    assert.strictEqual(await rigenera(), true);
    assert.strictEqual(saves.length, 2, 'un solo salvataggio in più, non di continuo');
    assert.strictEqual(checks().length, 2);
    assert.strictEqual(toasts.length, 1);
    assert.ok(toasts[0].startsWith('warn: Nuovo link creato e quello vecchio non funziona più, ma non sono riuscito ad aprire quello nuovo'), toasts[0]);
    assert.strictEqual(run('getSyncMeta().dirty'), false);
    portalKnows = () => true;

    // Il cloud non conferma il salvataggio: il link nuovo c'è, ma l'app avvisa che il vecchio vale ancora…
    reset();
    saveAnswer = () => ({ data: null, error: { message: 'Failed to fetch' }, status: 0 });
    assert.strictEqual(await rigenera(), true);
    const secondToken = tokenNow();
    assert.notStrictEqual(secondToken, newToken);
    assert.strictEqual(checks().length, 0, 'senza salvataggio confermato non ha senso controllare il portale');
    assert.strictEqual(run('getSyncMeta().dirty'), true, 'il cambio resta da inviare');
    assert.ok(toasts.includes('warn: Nuovo link creato, ma non ancora salvato nel cloud: il vecchio resta attivo finché non torna la connessione.'), 'avviso mostrato: ' + JSON.stringify(toasts));
    // …e il cambio arriva al cloud appena torna a rispondere
    saveAnswer = () => ({ data: [{ updated_at: '2026-11-13T09:05:00.000000+00:00' }], error: null, status: 200 });
    saves = [];
    assert.strictEqual(await run('syncStateToCloud(true)'), true);
    assert.deepStrictEqual(saves, [secondToken]);

    // I messaggi si cercano per cliente, non per codice del link: restano tutti visibili dopo il cambio
    reset();
    await run(`loadClientMessages(getClient(${idJson}), { force: true })`);
    const read = requests.find(r => r.method === 'GET');
    assert.ok(read, 'i messaggi del cliente vengono richiesti');
    assert.deepStrictEqual([read.client, read.token], ['eq.' + clientId, null], 'ricerca per cliente, senza il codice del link');

    // Una risposta scritta da un riquadro disegnato prima del cambio parte comunque con il codice attuale
    reset();
    doc.getElementById('trainerReplyInput').value = 'Ciao!';
    await run(`sendTrainerReply(${JSON.stringify(oldToken)})`);
    const reply = requests.find(r => r.method === 'POST' && r.path === '/rest/v1/client_messages');
    assert.ok(reply, 'la risposta viene inviata');
    assert.deepStrictEqual([reply.body.client_token, reply.body.client_id, reply.body.sender], [secondToken, clientId, 'trainer'], 'la risposta porta il codice attuale del cliente');

    // Una risposta oltre i 4000 caratteri (il limite del database) non parte: avviso chiaro, il testo resta nel campo
    reset();
    const tooLong = 'a'.repeat(4001);
    doc.getElementById('trainerReplyInput').value = tooLong;
    await run(`sendTrainerReply(${JSON.stringify(secondToken)})`);
    assert.strictEqual(requests.filter(r => r.method === 'POST').length, 0, 'nessun invio oltre i 4000 caratteri');
    assert.strictEqual(doc.getElementById('trainerReplyInput').value, tooLong, 'il testo resta nel campo');
    assert.ok(toasts.includes('error: Messaggio troppo lungo: al massimo 4000 caratteri.'), JSON.stringify(toasts));
    reset();
    doc.getElementById('trainerReplyInput').value = 'b'.repeat(4000);
    await run(`sendTrainerReply(${JSON.stringify(secondToken)})`);
    assert.ok(requests.some(r => r.method === 'POST' && r.path === '/rest/v1/client_messages'), '4000 caratteri partono');

    // Solo cache locale (senza cloud): non esistono portale né messaggi, si cambia e basta
    reset();
    run('cloud.allowLocalOnly = true;');
    assert.strictEqual(await rigenera(), true);
    run('cloud.allowLocalOnly = false;');
    assert.notStrictEqual(tokenNow(), secondToken);
    assert.strictEqual(requests.length + saves.length, 0, 'senza cloud non parte nessuna richiesta');
    assert.deepStrictEqual(toasts, ['ok: Nuovo link creato.']);

    run('clearTimeout(cloud.saveTimer); clearTimeout(cloud.retryTimer); cloud.saveTimer = null; delete cloud.client.from; setSyncMeta({ dirty: false }); state.selectedClientId = __selected; showToast = __showToast;');
    console.log('  ok   "Nuovo link" del portale: conferma, messaggi spostati prima del cambio, link vecchio disattivato, errori senza danni');
  }

  // ── 6d. «Scarica tutti i miei dati» con le foto dei check-in ─────────
  // Se una foto non si riesce a scaricare la copia si ferma, e deve fermarsi davvero: nessun'altra
  // richiesta parte, e i due pulsanti tornano accesi (prima le altre richieste continuavano fino
  // all'ultima foto e, arrivando in ritardo, lasciavano i pulsanti spenti fino a ricaricare l'app).
  {
    const buttons = [doc.getElementById('downloadAllDataBtn'), doc.getElementById('deleteAccountDownloadBtn')];
    const box = doc.getElementById('confirmModalBackdrop');
    const toasts = [];
    sandbox.__toast = (message, type) => { toasts.push(`${type}: ${message}`); };
    run('var __showToast = showToast; showToast = (message, type) => { __toast(message, type); __showToast(message, type); };');
    // l'avanzamento di ogni copia, per poterlo far arrivare «in ritardo»
    sandbox.__progress = [];
    run('var __fetchPhotos = fetchCoachingPhotos; fetchCoachingPhotos = (plan, onProgress) => { __progress.push(onProgress); return __fetchPhotos(plan, onProgress); };');
    const client = demo.clients[0];
    const photo = { type: 'image/webp', data: Buffer.from('foto di prova').toString('base64') };
    let listing = Array.from({ length: 40 }, (_, i) => ({ path: `${client.id}/foto${String(i).padStart(4, '0')}-full`, size: 13, type: 'image/webp' }));
    let asked = [];            // le foto chieste al server, nell'ordine
    let waiting = new Map();   // richieste in viaggio: percorso → come farle arrivare
    let hold = true;           // le risposte delle foto arrivano solo quando la prova lo decide
    let gone = new Set();      // foto per cui il server risponde «non esiste»
    sandbox.fetch = async (url, options = {}) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/rest/v1/client_messages') return answer(200, []);
      assert.strictEqual(u.pathname, '/.netlify/functions/coaching-access', 'richiesta non prevista: ' + u.pathname);
      assert.strictEqual(options.headers.Authorization, 'Bearer token-di-prova');
      const body = JSON.parse(options.body);
      if (body.action === 'export') return answer(200, { used: true, docs: ['base', `client:${client.id}`], access: [], consents: [], photos: listing });
      if (body.action === 'export_doc') return answer(200, { doc: body.doc, data: {} });
      assert.strictEqual(body.action, 'export_photo');
      asked.push(body.path);
      const normal = () => (gone.has(body.path) ? answer(404, { error: 'Foto non trovata' }) : answer(200, photo));
      if (!hold) return normal();
      return new Promise(resolve => waiting.set(body.path, { arrive: (response = normal()) => { waiting.delete(body.path); resolve(response); } }));
    };
    const label = () => buttons.map(button => String(button.textContent));
    const off = () => buttons.map(button => button.disabled);
    const READY = ['Scarica tutti i miei dati', 'Scarica tutti i miei dati'];
    const path = i => listing[i].path;

    const first = run('downloadAllData()');
    await settle();
    assert.deepStrictEqual(asked, [0, 1, 2, 3].map(path), 'quattro foto per volta');
    assert.deepStrictEqual([off(), label()], [[true, true], ['Scarico le foto… 0 di 40', 'Scarico le foto… 0 di 40']], 'i due pulsanti dicono a che punto è');
    await run('downloadAllData()');
    assert.strictEqual(asked.length, 4, 'un secondo tocco mentre la copia è in corso non fa partire nulla');
    waiting.get(path(0)).arrive();
    await settle();
    assert.deepStrictEqual(label(), ['Scarico le foto… 1 di 40', 'Scarico le foto… 1 di 40']);
    assert.deepStrictEqual(asked, [0, 1, 2, 3, 4].map(path));
    // la seconda foto dà errore: viene chiesta una seconda volta, e dà errore di nuovo
    waiting.get(path(1)).arrive(answer(500, { error: 'Errore del server' }));
    await settle();
    assert.deepStrictEqual(asked, [0, 1, 2, 3, 4, 1].map(path), 'un errore del server si ritenta una volta');
    waiting.get(path(1)).arrive(answer(502, null));
    await settle();
    assert.deepStrictEqual([toasts, off()], [[], [true, true]], 'finché altre foto sono in viaggio la copia non è ancora finita');
    assert.strictEqual(asked.length, 6, 'dopo l\'errore non parte più nessuna richiesta');
    // arrivano le tre che erano già in viaggio
    for (const i of [2, 3, 4]) waiting.get(path(i)).arrive();
    await first;
    assert.deepStrictEqual(toasts, ['error: Copia non riuscita: controlla la connessione e riprova.']);
    assert.deepStrictEqual([off(), label(), run('_fullExportBusy')], [[false, false], READY, false], 'i pulsanti tornano accesi');
    await settle();
    assert.strictEqual(asked.length, 6, 'delle 40 foto ne sono state chieste 5: le altre 35 mai');
    assert.deepStrictEqual([off(), label(), run('_fullExportBusy')], [[false, false], READY, false], 'e restano accesi anche dopo');
    // un avanzamento arrivato in ritardo da quella copia non spegne di nuovo i pulsanti
    sandbox.__progress[0](39);
    assert.deepStrictEqual([off(), label(), run('_fullExportBusy')], [[false, false], READY, false]);
    assert.strictEqual(box.classList.contains('open'), false, 'nessuna «copia pronta» dopo un errore');

    // Si riprova, e questa volta va: una foto esiste solo in miniatura, un'altra nel frattempo non c'è più
    toasts.length = 0; asked = []; waiting = new Map();
    listing = [
      ...Array.from({ length: 6 }, (_, i) => ({ path: `${client.id}/bella${i}000-full`, size: 13, type: 'image/webp' })),
      { path: `${client.id}/bella0000-thumb`, size: 5, type: 'image/webp' },
      { path: `${client.id}/piccola00-thumb`, size: 5, type: 'image/webp' }
    ];
    gone = new Set([`${client.id}/bella3000-full`]);
    const second = run('downloadAllData()');
    await settle();
    assert.deepStrictEqual(label(), ['Scarico le foto… 0 di 7', 'Scarico le foto… 0 di 7'], 'il pulsante funziona di nuovo: 6 foto più quella che c\'è solo in miniatura');
    // l'avanzamento della copia di prima, arrivato adesso, non tocca la copia nuova
    sandbox.__progress[0](39);
    assert.deepStrictEqual(label(), ['Scarico le foto… 0 di 7', 'Scarico le foto… 0 di 7']);
    hold = false;
    for (const request of [...waiting.values()]) request.arrive();
    await second;
    assert.deepStrictEqual(asked.slice().sort(), listing.map(item => item.path).filter(item => item !== `${client.id}/bella0000-thumb`).sort(), 'ogni foto una volta sola; la miniatura di una foto che c\'è anche in grande non serve');
    assert.deepStrictEqual([toasts, off(), label()], [[], [false, false], READY]);
    assert.strictEqual(box.classList.contains('open'), true, 'la copia è pronta: si chiede di salvarla');
    assert.strictEqual(text('confirmModalTitle'), 'La tua copia è pronta');
    assert.ok(text('confirmModalMsg').includes('e 6 foto dei check-in (1 è solo una miniatura; 1 foto non era più in archivio).'), text('confirmModalMsg'));
    box.classList.remove('open');
    run('unlockBodyScroll(); fetchCoachingPhotos = __fetchPhotos; showToast = __showToast;');
    console.log('  ok   copia completa con le foto: un errore la ferma davvero, i pulsanti tornano accesi, si può riprovare');
  }

  // ── 7. Eliminazione dell'account (per ultima: alla fine sul dispositivo non resta nulla) ──
  // L'app aspetta la funzione più a lungo di quanto la piattaforma la lasci lavorare (75 secondi
  // contro 60) e poi, se serve, richiede più volte se l'account esiste ancora. Qui il tempo è finto:
  // passa solo quando la prova lo fa passare.
  const clock = makeClock();
  sandbox.setTimeout = clock.setTimeout;
  sandbox.clearTimeout = clock.clearTimeout;
  const seconds = () => Math.round(clock.now / 1000);
  const toastsSeen = [];
  sandbox.__toast = (message, type) => { toastsSeen.push(`${type}: ${message}`); };
  run('var __showToast = showToast; showToast = (message, type) => { __toast(message, type); __showToast(message, type); };');
  let sent = [];
  let duringRequest = null;
  let serverAnswer = () => answer(200, { ok: true, googleRevoked: null });
  const input = doc.getElementById('deleteAccountEmailInput');
  const button = doc.getElementById('deleteAccountConfirmBtn');
  let lastSignal = null;
  sandbox.fetch = async (url, options = {}) => {
    sent.push({ url: String(url), method: options.method, auth: options.headers?.Authorization, body: JSON.parse(options.body || '{}') });
    duringRequest = { label: String(button.textContent), buttonOff: button.disabled, inputOff: input.disabled, syncOff: run('cloud.deletingAccount') };
    lastSignal = options.signal;
    return serverAnswer(options);
  };
  // Una funzione che risponde dopo `ms` (tempo finto) con `response`; se nel frattempo l'app
  // smette di aspettare, la richiesta cade come nel browser. Con ms = null non risponde mai.
  const slowAnswer = (ms, response) => options => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
    if (ms !== null) clock.setTimeout(() => resolve(response()), ms);
  });
  // quante volte l'app ha chiesto al cloud se l'account esiste ancora, e quando (secondi finti)
  let asks = [];
  const userAnswers = answerNow => { asks = []; sandbox.__getUser = async () => { asks.push(seconds()); return answerNow(); }; };
  const EXISTS = () => ({ data: { user: { id: 'utente-di-prova' } }, error: null });
  const NO_NETWORK = () => ({ data: { user: null }, error: { name: 'AuthRetryableFetchError', message: 'Failed to fetch' } });
  const NOT_FOUND = () => ({ data: { user: null }, error: { code: 'user_not_found', status: 403, message: 'User from sub claim in JWT does not exist' } });
  // Fa passare il tempo (un secondo finto per volta) finché l'eliminazione avviata non si conclude
  const untilDone = async (pending, limit = 600) => {
    let done = false;
    let failure = null;
    pending.then(() => { done = true; }, error => { done = true; failure = error; });
    await settle();
    for (let second = 0; !done && second < limit; second++) await clock.advance(1000);
    assert.ok(done, 'l\'eliminazione non si è conclusa nemmeno dopo ' + limit + ' secondi finti');
    if (failure) throw failure;
  };
  const inProgress = message => {
    assert.strictEqual(String(button.textContent), 'Eliminazione in corso…', message);
    assert.strictEqual(button.disabled, true, message);
    assert.strictEqual(run('cloud.deletingAccount'), true, message + ' (salvataggi fermi)');
  };
  const confirmBox = doc.getElementById('confirmModalBackdrop');
  const nothingWiped = () => {
    assert.strictEqual(run('state.clients.length'), 40, 'i dati in uso restano');
    assert.strictEqual(JSON.parse(localStorage.getItem('dsworld_clienti_v2')).clients.length, 40, 'i dati salvati sul dispositivo restano');
    assert.strictEqual(body.classList.contains('signed-out'), false, "si resta dentro l'app");
    assert.strictEqual(run('cloud.user.email'), 'trainer@fitflow.test');
  };

  // 7·0. Mentre un account viene eliminato non parte nessun invio e nessuno scaricamento:
  //      un salvataggio automatico partito in quel momento ricreerebbe i dati nel cloud
  //      o li riscriverebbe sul dispositivo dopo la pulizia.
  let cloudCalls = 0;
  sandbox.__cloudCall = () => { cloudCalls += 1; throw new Error('richiesta al cloud durante l\'eliminazione'); };
  run("cloud.client.from = () => __cloudCall(); cloud.hydrated = true; cloud.saveTimer = null; cloud.deletingAccount = true; setSyncMeta({ dirty: true });");
  assert.strictEqual(await run('syncStateToCloud(true)'), false, 'nessun invio');
  assert.strictEqual(await run('hydrateStateFromCloud({ announce: false })'), false, 'nessuno scaricamento');
  assert.strictEqual(await run('refreshFromCloudIfNewer({ force: true })'), false, 'nessun controllo di novità');
  assert.strictEqual(run('queueCloudSave(true); cloud.saveTimer'), null, 'nessun invio messo in coda');
  assert.strictEqual(cloudCalls, 0, "durante l'eliminazione il cloud non viene contattato");
  run("cloud.deletingAccount = false; cloud.hydrated = false; setSyncMeta({ dirty: false }); delete cloud.client.from;");

  // 7a. Doppia conferma: senza l'email giusta il pulsante resta spento e non parte nulla
  run('openDeleteAccountModal()');
  assert.strictEqual(text('deleteAccountEmailHint'), 'trainer@fitflow.test');
  assert.ok(text('deleteAccountCounts').includes('40'), 'la finestra dice quanti clienti verranno cancellati');
  assert.strictEqual(button.disabled, true, 'appena aperta la finestra il pulsante è spento');
  input.value = 'altro@fitflow.test';
  run('updateDeleteAccountButton(); requestAccountDeletion()');
  assert.strictEqual(button.disabled, true);
  assert.ok(text('deleteAccountError').includes('non corrisponde'));
  assert.strictEqual(confirmBox.classList.contains('open'), false, "con l'email sbagliata non si arriva all'ultima conferma");
  input.value = '  Trainer@FitFlow.test ';
  run('updateDeleteAccountButton()');
  assert.strictEqual(button.disabled, false, "con l'email dell'account il pulsante si accende");
  run('requestAccountDeletion()');
  assert.strictEqual(confirmBox.classList.contains('open'), true, 'prima di eliminare arriva una seconda conferma');
  assert.ok(text('confirmModalMsg').includes('Non hai scaricato una copia'), 'la conferma ricorda che la copia non è stata scaricata');
  assert.strictEqual(sent.length, 0, 'finché non si conferma non parte nessuna richiesta');
  nothingWiped();

  // 7b. Il server risponde con un errore e l'account esiste ancora: non si tocca nulla.
  //     La funzione ha risposto, quindi ha finito: non c'è nulla da aspettare.
  serverAnswer = () => answer(500, { error: 'Eliminazione account non completata' });
  userAnswers(EXISTS);
  await run("deleteAccountNow('trainer@fitflow.test')");
  assert.deepStrictEqual(sent, [{ url: '/.netlify/functions/delete-account', method: 'POST', auth: 'Bearer token-di-prova', body: { confirmEmail: 'trainer@fitflow.test' } }]);
  assert.ok(text('deleteAccountError').includes('non è stata completata'), "l'errore viene mostrato");
  assert.ok(text('deleteAccountError').includes('potrebbe essere già stata cancellata'), 'dopo un errore del server si avvisa che una parte dei dati nel cloud può mancare');
  assert.deepStrictEqual([asks, seconds()], [[0], 0], 'una sola domanda al cloud, subito');
  assert.deepStrictEqual(duringRequest, { label: 'Eliminazione in corso…', buttonOff: true, inputOff: true, syncOff: true }, 'mentre la richiesta è in corso non si può premere di nuovo e i salvataggi sono fermi');
  assert.strictEqual(run('cloud.deletingAccount'), false, "eliminazione non riuscita: i salvataggi ripartono");
  assert.strictEqual(button.disabled, false, 'si può riprovare');
  assert.strictEqual(String(button.textContent), 'Elimina definitivamente');
  nothingWiped();

  // 7c. Rete assente: non si sa com'è andata, quindi non si tocca nulla. E finché non si sa,
  //     i salvataggi verso il cloud NON ripartono: se l'account fosse stato eliminato, un invio
  //     partito adesso ricreerebbe i suoi dati nel cloud.
  const authListeners = [];
  run('cloud.client.auth.onAuthStateChange = callback => __listen(callback);');
  sandbox.__listen = callback => {
    const entry = { callback, on: true };
    authListeners.push(entry);
    return { data: { subscription: { unsubscribe() { entry.on = false; } } } };
  };
  serverAnswer = () => { throw new TypeError('Failed to fetch'); };
  userAnswers(NO_NETWORK);
  let start = seconds();
  run("setSyncMeta({ dirty: true }); cloud.saveTimer = null;");
  let pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(60000);
  inProgress('dopo un minuto senza risposte non si conclude ancora nulla');
  assert.ok(text('deleteAccountError').includes('sto ricontrollando'), 'intanto si dice che si sta ricontrollando: ' + text('deleteAccountError'));
  await untilDone(pending);
  assert.ok(text('deleteAccountError').includes('Non riesco a sapere'));
  assert.ok(text('deleteAccountError').includes('restano fermi'), 'il messaggio dice che i salvataggi nel cloud sono fermi');
  assert.strictEqual(text('syncBadge'), 'Sync in pausa — eliminazione da verificare', 'e lo si vede anche fuori dalla finestra, nello stato del cloud');
  assert.strictEqual(run('cloud.deletingAccount'), true, "esito sconosciuto: i salvataggi verso il cloud restano fermi");
  assert.strictEqual(run('queueCloudSave(true); cloud.saveTimer'), null, 'nessun invio messo in coda');
  assert.strictEqual(await run('syncStateToCloud(true)'), false, 'nessun invio');
  assert.deepStrictEqual([button.disabled, String(button.textContent)], [false, 'Elimina definitivamente'], 'si può riprovare');
  // finita l'attesa (75 secondi dall'invio) si richiede ancora 6 volte, una ogni 10 secondi, poi ci si ferma
  const afterWait = asks.filter(at => at - start >= 75);
  assert.strictEqual(afterWait.length, 7, 'una domanda a fine attesa più 6 ripetizioni: ' + JSON.stringify(asks));
  assert.deepStrictEqual(afterWait.slice(1).map((at, i) => at - afterWait[i]), [10, 10, 10, 10, 10, 10], 'una ogni 10 secondi');
  assert.ok(seconds() - start >= 135 && seconds() - start <= 150, 'conclusa dopo ' + (seconds() - start) + ' secondi');
  const asked = asks.length;
  await clock.advance(120000);
  assert.strictEqual(asks.length, asked, 'poi per qualche minuto non si chiede più nulla');
  // …ma non si resta fermi per sempre: ogni 3 minuti lo si richiede da sé (anche se l'evento «rete tornata» non arriva)
  await clock.advance(61000);
  assert.strictEqual(asks.length, asked + 1, 'dopo 3 minuti lo si richiede da sé: ' + JSON.stringify(asks));
  nothingWiped();
  // l'esito sconosciuto si dice anche fuori dalla finestra (che può essere stata chiusa), e si dice
  // come se ne esce: l'app ricontrolla da sé, e anche chiudere e riaprire l'app fa ripartire il controllo
  assert.ok(toastsSeen.some(toast => toast.startsWith('warn: Non so ancora se l\'account è stato eliminato')), 'avviso mostrato: ' + JSON.stringify(toastsSeen));
  assert.ok(text('deleteAccountError').includes('chiudere e riaprire l\'app'), text('deleteAccountError'));
  assert.ok(text('deleteAccountError').includes("Ricontrollo in automatico ogni pochi minuti e quando torni sull'app"), 'la finestra promette solo quello che succede davvero: ' + text('deleteAccountError'));
  // …finché non si esce dall'account: allora il blocco non serve più (e non deve valere per l'accesso
  // successivo). Lo toglie la gestione dell'accesso, nello stesso momento in cui cambia chi è collegato:
  // non serve più un ascolto a parte.
  assert.strictEqual(authListeners.length, 0, 'nessun ascolto a parte degli accessi');
  assert.deepStrictEqual([run('cloud.deletingFor'), run('cloud.deletionUnknown')], ['utente-di-prova', true], 'accanto al blocco c\'è chi l\'ha chiesto');
  run('cloud.hydrated = true;');
  await run("handleSession({ access_token: 'token-di-prova', user: cloud.user }, 'TOKEN_REFRESHED')");
  assert.strictEqual(run('cloud.deletingAccount'), true, 'finché resta lo stesso account il blocco resta');
  await run("handleSession(null, 'SIGNED_OUT')");
  assert.deepStrictEqual([run('cloud.deletingAccount'), run('cloud.deletingFor'), run('cloud.deletionUnknown'), run('cloud.deletionRecheckTimer')], [false, null, false, null], "uscendo dall'account il blocco viene tolto, e con lui il ricontrollo automatico");
  logIn();
  run("cloud.client.auth.onAuthStateChange = callback => __listen(callback); setSyncMeta({ dirty: true });");
  nothingWiped();

  // 7c·2. Di nuovo senza rete, poi si riprova: la rete c'è, la funzione risponde con un errore e
  //       l'account esiste ancora. Adesso l'esito si sa: i salvataggi ripartono.
  userAnswers(NO_NETWORK);
  await untilDone(run("deleteAccountNow('trainer@fitflow.test')"));
  assert.strictEqual(run('cloud.deletingAccount'), true);
  assert.strictEqual(text('syncBadge'), 'Sync in pausa — eliminazione da verificare');
  serverAnswer = () => answer(500, { error: 'Eliminazione account non completata' });
  userAnswers(EXISTS);
  await run("deleteAccountNow('trainer@fitflow.test')");
  assert.ok(text('deleteAccountError').includes('esiste ancora'));
  assert.deepStrictEqual([run('cloud.deletingAccount'), run('cloud.deletionUnknown')], [false, false], 'chiarito che l\'account esiste, i salvataggi ripartono');
  assert.notStrictEqual(run('cloud.saveTimer'), null, 'le modifiche rimaste in attesa vengono inviate');
  assert.notStrictEqual(text('syncBadge'), 'Sync in pausa — eliminazione da verificare', 'lo stato del cloud non dice più «in pausa»');
  assert.strictEqual(authListeners.length, 0);
  run("clearTimeout(cloud.saveTimer); cloud.saveTimer = null;");
  nothingWiped();

  // 7c·2b. Senza connessione, lo dice il dispositivo stesso: la richiesta non parte nemmeno. Nessuna
  //        attesa, nessun blocco dei salvataggi: si dice subito che serve la connessione.
  sent = [];
  userAnswers(EXISTS);
  sandbox.navigator.onLine = false;
  start = seconds();
  await run("deleteAccountNow('trainer@fitflow.test')");
  sandbox.navigator.onLine = true;
  assert.deepStrictEqual([sent.length, asks.length, seconds() - start], [0, 0, 0], 'nessuna richiesta, nessuna domanda, nessuna attesa');
  assert.ok(text('deleteAccountError').includes('serve la connessione'), text('deleteAccountError'));
  assert.deepStrictEqual([run('cloud.deletingAccount'), run('_deletingAccount'), button.disabled, String(button.textContent)], [false, false, false, 'Elimina definitivamente'], 'i salvataggi non si fermano e si può riprovare subito');
  nothingWiped();

  // 7c·3. La funzione non risponde (la piattaforma l'ha fermata dopo un minuto) e l'account esiste ancora.
  //       Prima l'app smetteva di aspettare dopo 30 secondi, chiedeva «l'account esiste?» mentre la
  //       funzione era ancora al lavoro, e concludeva che esisteva ancora.
  serverAnswer = slowAnswer(null);
  userAnswers(EXISTS);
  start = seconds();
  pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(74000);
  inProgress('a 74 secondi si sta ancora aspettando la funzione');
  assert.deepStrictEqual([asks, lastSignal.aborted, text('deleteAccountError')], [[], false, ''], 'finché si aspetta la risposta non si chiede e non si conclude nulla');
  await clock.advance(2000);
  await pending;
  assert.deepStrictEqual([asks.map(at => at - start), lastSignal.aborted], [[75], true], 'a 75 secondi si smette di aspettare e si chiede una volta sola: la funzione di sicuro non lavora più');
  assert.ok(text('deleteAccountError').includes('esiste ancora') && text('deleteAccountError').includes('potrebbe essere già stata cancellata'), text('deleteAccountError'));
  assert.strictEqual(run('cloud.deletingAccount'), false, 'i salvataggi ripartono');
  run("clearTimeout(cloud.saveTimer); cloud.saveTimer = null;");
  nothingWiped();

  // 7c·4. La connessione cade subito dopo l'invio, ma al cloud l'account risulta ancora esistere.
  //       La funzione potrebbe essere al lavoro: «esiste ancora» non basta finché l'attesa non è finita.
  serverAnswer = () => { throw new TypeError('Failed to fetch'); };
  userAnswers(EXISTS);
  start = seconds();
  pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(70000);
  inProgress('a 70 secondi dall\'invio la funzione potrebbe essere ancora al lavoro');
  assert.ok(asks.length >= 2 && text('deleteAccountError').includes('sto ricontrollando'), 'si è già chiesto più volte, ma «esiste ancora» non è una risposta definitiva');
  await untilDone(pending);
  assert.ok(seconds() - start >= 75 && seconds() - start <= 90, 'conclusa a ' + (seconds() - start) + ' secondi: appena finita l\'attesa');
  assert.ok(text('deleteAccountError').includes('esiste ancora'));
  assert.strictEqual(run('cloud.deletingAccount'), false, 'adesso si sa: i salvataggi ripartono');
  run("clearTimeout(cloud.saveTimer); cloud.saveTimer = null; setSyncMeta({ dirty: false });");
  nothingWiped();

  // 7c·4b. Come sopra, ma mentre l'app sta ancora ricontrollando si esce dall'account. Il blocco dei
  //        salvataggi vale solo per chi ha chiesto l'eliminazione: si toglie SUBITO, non a fine attesa.
  //        (Prima restava acceso fino a 75 secondi anche dopo l'uscita: chi rientrava in quel tempo
  //        trovava l'app vuota, e la prima modifica finiva al posto dell'archivio che sta nel cloud.
  //        Le prove 8 rifanno tutto il percorso, con il cloud.)
  serverAnswer = () => { throw new TypeError('Failed to fetch'); };
  userAnswers(EXISTS);
  start = seconds();
  pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(20000);
  inProgress('a 20 secondi si sta ancora ricontrollando');
  const askedBefore = asks.length;
  await run("handleSession(null, 'SIGNED_OUT')");
  assert.deepStrictEqual([run('cloud.deletingAccount'), run('cloud.deletingFor')], [false, null], 'appena si esce dall\'account il blocco non c\'è più');
  await untilDone(pending);
  assert.ok(seconds() - start <= 31, 'la richiesta si chiude al controllo successivo, senza aspettare la fine dell\'attesa: ' + (seconds() - start) + ' secondi');
  assert.deepStrictEqual([asks.length, text('deleteAccountError'), run('_deletingAccount')], [askedBefore, '', false], 'e non si chiede più nulla per conto di chi è uscito');
  logIn();
  run("cloud.client.auth.onAuthStateChange = callback => __listen(callback); updateDeleteAccountButton();");
  assert.deepStrictEqual([button.disabled, String(button.textContent), run('cloud.deletingAccount')], [false, 'Elimina definitivamente', false]);
  nothingWiped();

  const leftovers = () => [...localStorage._map.keys()].filter(key => key !== 'dsworld_supabase_config_v1');
  const deviceIsClean = () => {
    assert.deepStrictEqual(leftovers(), [], 'sul dispositivo non resta nessun dato');
    assert.strictEqual(run('state.clients.length + state.plans.length + state.lessons.length + state.packages.length'), 0, "nessun dato resta aperto nell'app");
    assert.strictEqual(run('cloud.user'), null, 'sessione chiusa');
    assert.strictEqual(body.classList.contains('signed-out'), true, 'si torna alla schermata di accesso');
    assert.ok(text('authMessage').startsWith('Account eliminato'), 'la schermata di accesso conferma l\'eliminazione');
  };
  // Rimette l'app com'era prima di un'eliminazione riuscita: dati sul dispositivo e accesso fatto
  const restore = () => {
    localStorage.setItem('dsworld_clienti_v2', JSON.stringify(demo));
    run("applySnapshot(JSON.parse(localStorage.getItem('dsworld_clienti_v2')));");
    logIn();
    run('cloud.client.auth.onAuthStateChange = callback => __listen(callback);');
    sandbox.__signOut = async () => ({ error: null });
    sent = [];
    assert.strictEqual(run('state.clients.length'), 40);
  };

  // 7c·5. La funzione ci mette 45 secondi (molte foto da eliminare) e poi risponde che è fatta.
  //       Con l'attesa di prima (30 secondi) l'app diceva «il tuo account esiste ancora» e faceva
  //       ripartire i salvataggi, mentre la funzione andava avanti e l'account spariva poco dopo.
  serverAnswer = slowAnswer(45000, () => answer(200, { ok: true, googleRevoked: null }));
  userAnswers(EXISTS);
  start = seconds();
  pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(44000);
  inProgress('a 44 secondi si sta ancora aspettando la funzione');
  assert.deepStrictEqual([asks, text('deleteAccountError'), lastSignal.aborted], [[], '', false], 'nessuna conclusione affrettata');
  nothingWiped();
  await clock.advance(2000);
  await pending;
  deviceIsClean();
  assert.deepStrictEqual([asks, run('cloud.deletingAccount')], [[], false], 'la risposta della funzione basta: non serve chiedere altro');

  // 7c·6. La connessione cade subito dopo l'invio; al cloud l'account risulta esistere, ma la funzione
  //       sta lavorando e dopo 40 secondi lo elimina. L'app non deve aver concluso «esiste ancora»:
  //       appena il cloud dice che l'account non c'è più, pulisce il dispositivo.
  restore();
  serverAnswer = () => { throw new TypeError('Failed to fetch'); };
  start = seconds();
  userAnswers(() => (seconds() - start >= 40 ? NOT_FOUND() : EXISTS()));
  pending = run("deleteAccountNow('trainer@fitflow.test')");
  await clock.advance(39000);
  inProgress('finché la funzione può essere al lavoro non si conclude che l\'account esiste');
  nothingWiped();
  await untilDone(pending);
  assert.ok(seconds() - start >= 40 && seconds() - start <= 55, 'accorti dell\'eliminazione a ' + (seconds() - start) + ' secondi, senza aspettare la fine dell\'attesa');
  deviceIsClean();

  // 7d. La risposta non arriva ma l'account è stato eliminato davvero: il dispositivo va pulito lo stesso,
  //     e subito («non esiste più» è una risposta definitiva anche se l'attesa non è finita).
  //     La chiusura della sessione non riesce (rete): il login salvato va tolto comunque.
  restore();
  localStorage.setItem('fitplanner_clienti_v1', '{"vecchi":"dati"}');
  localStorage.setItem('sb-prova-auth-token', '{"access_token":"token-di-prova"}');
  serverAnswer = () => { throw new TypeError('Failed to fetch'); };
  userAnswers(NOT_FOUND);
  sandbox.__signOut = async () => ({ error: { message: 'Failed to fetch' } });
  start = seconds();
  await run("deleteAccountNow('trainer@fitflow.test')");
  assert.strictEqual(seconds(), start, 'senza aspettare');
  deviceIsClean();
  assert.ok(!text('authMessage').includes('Google'));

  // 7e. Eliminazione riuscita al primo colpo; l'accesso a Google non è stato revocato: lo si dice
  restore();
  serverAnswer = () => answer(200, { ok: true, googleRevoked: false });
  await run("deleteAccountNow(' Trainer@FitFlow.test ')");
  assert.strictEqual(sent.length, 1);
  deviceIsClean();
  assert.ok(text('authMessage').includes('Google'), "avvisa che l'accesso a Google va tolto a mano");
  assert.strictEqual(button.disabled, true, 'a cose fatte il pulsante torna spento');
  assert.strictEqual(run('cloud.deletingAccount'), false);
  assert.strictEqual(String(input.value), '');
  console.log("  ok   eliminazione account: doppia conferma, attesa più lunga della funzione, esito incerto senza salvataggi, dispositivo pulito");

  // ── 8. Mai un invio «alla cieca» (le prove sono elencate sopra, in syncTests) ──
  for (const [title, test] of syncTests) {
    await test();
    console.log('  ok   ' + title);
  }

  console.log('\nAvvio e schermate: tutte le prove superate');
  reachedEnd = true;
  process.exit(0);
})().catch(error => {
  console.error('  NO   ' + (error.stack || error));
  process.exit(1);
});
