// Prova le funzioni Netlify con Supabase e Google finti (nessuna chiamata reale).
// uso: node tests/funzioni-netlify.test.js
const path = require('path');
const assert = require('assert');
const root = process.argv[2] || path.join(__dirname, '..');
const fn = name => require(path.join(root, 'netlify/functions', name));

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
process.env.GOOGLE_CLIENT_ID = 'cid';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';
process.env.GOOGLE_REDIRECT_URI = 'https://site.test/cb';
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'enc-key';
process.env.GOOGLE_OAUTH_STATE_SECRET = 'state-secret';

const { encryptRefreshToken } = fn('_lib/google-calendar.js');
// Quando Storage non risponde bene le funzioni riprovano dopo una breve attesa: nelle prove dura un attimo
const storageLib = fn('_lib/coaching-storage.js');
if (storageLib._internal) storageLib._internal.timing.waits = [1, 1];
const connection = {
  user_id: 'u1', is_connected: true, calendar_id: 'cal1', calendar_name: 'FitFlow Clienti',
  google_email: 'x@test', ...encryptRefreshToken('refresh-1')
};

const calls = [];
let connected = true;
const res = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  text: async () => (body === null ? '' : JSON.stringify(body)),
  json: async () => body
});
global.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  calls.push(`${method} ${String(url).split('?')[0]}`);
  url = String(url);
  if (url.startsWith('https://db.test/auth/v1/user')) {
    return opts.headers.Authorization === 'Bearer good' ? res(200, { id: 'u1', email: 'x@test' }) : res(401, { msg: 'bad jwt SEGRETO' });
  }
  if (url.startsWith('https://db.test/rest/v1/google_calendar_connections')) {
    if (method === 'GET') return res(200, connected ? [connection] : []);
    return res(200, [connection]);
  }
  if (url.startsWith('https://oauth2.googleapis.com/token')) return res(200, { access_token: 'at' });
  if (url.endsWith('/calendars/cal1')) return res(200, { id: 'cal1', summary: 'FitFlow Clienti' });
  if (url.includes('/events?') && method === 'GET') return res(200, { items: [] });
  if (url.includes('/events/gone') && method === 'PUT') return res(404, { error: { message: 'not found' } });
  if (url.includes('/events/') && method === 'PUT') return res(200, { id: 'ev1' });
  if (url.includes('/events/') && method === 'DELETE') return res(204, null);
  if (url.includes('/events') && method === 'POST') return res(200, { id: 'evNew' });
  if (url.includes('/users/me/calendarList')) return res(200, { items: [{ id: 'cal1' }, { id: 'work', summary: 'Lavoro' }, { id: 'h', hidden: true }] });
  if (url.endsWith('/freeBusy')) return res(200, { calendars: { work: { busy: [{ start: 'a', end: 'b' }] } } });
  throw new Error('fetch non previsto: ' + method + ' ' + url);
};

const ev = (method, body, token = 'good') => ({
  httpMethod: method, headers: { authorization: `Bearer ${token}`, host: 'site.test' },
  body: body ? JSON.stringify(body) : null, queryStringParameters: {}
});
const lesson = { id: 'l1', date: '2026-05-01', time: '10:00', duration: 60, clientName: 'Mario' };
const quiet = console.error; console.error = () => {};

(async () => {
  const sync = fn('google-sync.js').handler;
  let r = await sync(ev('POST', { lesson }));
  assert.deepStrictEqual(JSON.parse(r.body), { id: 'l1', googleEventId: 'evNew', calendarName: 'FitFlow Clienti' });
  r = await sync(ev('POST', { lesson: { ...lesson, googleEventId: 'ev1' } }));
  assert.strictEqual(JSON.parse(r.body).googleEventId, 'ev1');
  r = await sync(ev('POST', { lesson: { ...lesson, googleEventId: 'gone' } }));
  assert.strictEqual(JSON.parse(r.body).googleEventId, 'evNew', 'evento sparito → ricreato');
  r = await sync(ev('POST', { action: 'delete', lesson: { ...lesson, googleEventId: 'ev1' } }));
  assert.deepStrictEqual(JSON.parse(r.body), { id: 'l1', deleted: true, calendarName: 'FitFlow Clienti' });
  r = await sync(ev('POST', {}));
  assert.strictEqual(r.statusCode, 400);
  r = await sync(ev('GET'));
  assert.strictEqual(r.statusCode, 405);
  r = await sync(ev('POST', { lesson }, 'bad'));
  assert.strictEqual(r.statusCode, 401, 'senza login: non autorizzato, non errore del server');
  for (const name of ['google-sync.js', 'google-replay-sync.js', 'google-availability.js', 'google-disconnect.js', 'google-auth-start.js', 'delete-account.js']) {
    const res = await fn(name).handler(ev('POST', {}, 'bad'));
    assert.strictEqual(res.statusCode, 401, name + ' senza login');
    assert.deepStrictEqual(JSON.parse(res.body), { error: 'Unauthorized' }, name + ': nessun dettaglio interno');
  }
  assert.ok(!r.body.includes('SEGRETO'), 'nessun dettaglio interno nella risposta');

  // Una richiesta il cui corpo non è un oggetto (null, un numero, un testo, un elenco) vale
  // come una richiesta vuota: nessuna funzione va in errore leggendo i suoi campi
  const { parseJsonBody } = fn('_lib/utils.js');
  for (const raw of ['null', '42', '"testo"', '[1,2]', 'true', '{rotto', '']) {
    assert.deepStrictEqual(parseJsonBody({ body: raw }), {}, 'corpo: ' + raw);
  }
  assert.deepStrictEqual(parseJsonBody({ body: '{"a":{"b":1}}' }), { a: { b: 1 } });
  r = await sync({ ...ev('POST'), body: 'null' });
  assert.deepStrictEqual([r.statusCode, JSON.parse(r.body)], [400, { error: 'Lesson mancante' }], 'corpo «null»: richiesta rifiutata, non errore del server');

  const replay = fn('google-replay-sync.js').handler;
  r = await replay(ev('POST', { lessons: [lesson, { ...lesson, id: 'l2', googleEventId: 'ev1' }] }));
  let b = JSON.parse(r.body);
  assert.strictEqual(b.synced, 2);
  assert.deepStrictEqual(b.mappings.map(m => m.googleEventId), ['evNew', 'ev1']);
  r = await replay(ev('POST', { lessons: [lesson, { id: 'rotta' }, { ...lesson, id: 'l3' }] }));
  b = JSON.parse(r.body);
  assert.strictEqual(r.statusCode, 200, 'una lezione incompleta non fa fallire tutto il blocco');
  assert.strictEqual(b.synced, 2);
  assert.strictEqual(b.failed, 1);
  assert.deepStrictEqual(b.mappings.map(m => m.id), ['l1', 'rotta', 'l3'], 'risposte nello stesso ordine delle lezioni inviate');

  const avail = fn('google-availability.js').handler;
  r = await avail(ev('POST', { start: 's', end: 'e' }));
  b = JSON.parse(r.body);
  assert.deepStrictEqual(b.busy, [{ calendarId: 'work', summary: 'Lavoro', start: 'a', end: 'b' }]);
  assert.deepStrictEqual(b.blockers.map(x => x.id), ['work', 'h'].filter(x => x !== 'h'));
  r = await avail(ev('POST', {}));
  assert.strictEqual(r.statusCode, 400);

  const status = fn('google-status.js').handler;
  r = await status(ev('GET'));
  assert.deepStrictEqual(JSON.parse(r.body), { connected: true, calendarId: 'cal1', calendarName: 'FitFlow Clienti', googleEmail: 'x@test' });
  r = await status(ev('GET', null, 'bad'));
  assert.strictEqual(r.statusCode, 401);
  assert.ok(!r.body.includes('SEGRETO'));

  connected = false;
  r = await sync(ev('POST', { lesson }));
  assert.deepStrictEqual(JSON.parse(r.body), { skipped: true, reason: 'google_not_connected' });
  r = await replay(ev('POST', { lessons: [lesson] }));
  assert.strictEqual(JSON.parse(r.body).skipped, true);
  r = await avail(ev('POST', { start: 's', end: 'e' }));
  assert.deepStrictEqual(JSON.parse(r.body), { busy: [] });
  r = await status(ev('GET'));
  assert.strictEqual(JSON.parse(r.body).connected, false);

  const start = fn('google-auth-start.js').handler;
  r = await start(ev('POST', { returnTo: 'https://evil.test/x' }));
  assert.strictEqual(r.statusCode, 200);
  const state = new URL(JSON.parse(r.body).url).searchParams.get('state');
  const payload = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());
  assert.strictEqual(payload.returnTo, 'https://site.test', 'returnTo esterno rifiutato');

  // ── Collegamento a Google: vale solo nel browser che lo ha chiesto ──
  {
    const callback = fn('google-auth-callback.js').handler;
    const { GOOGLE_STATE_COOKIE } = fn('_lib/utils.js');
    // l'indirizzo del sito viene dalla configurazione, mai dalle intestazioni della richiesta
    r = await start({ ...ev('POST', { returnTo: 'https://evil.test/app.html' }), headers: { authorization: 'Bearer good', host: 'evil.test', 'x-forwarded-host': 'evil.test' } });
    const forged = JSON.parse(Buffer.from(new URL(JSON.parse(r.body).url).searchParams.get('state').split('.')[0], 'base64url').toString());
    assert.strictEqual(forged.returnTo, 'https://site.test', 'un host scritto da chi chiama non cambia l\'indirizzo di ritorno');

    r = await start(ev('POST', { returnTo: 'https://site.test/app.html?x=1' }));
    const cookie = r.headers['Set-Cookie'];
    assert.ok(cookie, 'google-auth-start lascia un biscotto nel browser');
    assert.match(cookie, new RegExp(`^${GOOGLE_STATE_COOKIE}=[A-Za-z0-9_-]{40,}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=900$`));
    const nonce = cookie.split(';')[0].split('=')[1];
    const goodState = new URL(JSON.parse(r.body).url).searchParams.get('state');
    const signed = JSON.parse(Buffer.from(goodState.split('.')[0], 'base64url').toString());
    assert.strictEqual(signed.uid, 'u1');
    assert.strictEqual(signed.returnTo, 'https://site.test/app.html');
    assert.ok(!JSON.stringify(signed).includes(nonce), 'nello state c\'è solo l\'impronta del codice, non il codice');
    assert.ok(!('nonce' in signed), 'il vecchio codice mai controllato non c\'è più');

    const upserts = () => calls.filter(c => c === 'POST https://db.test/rest/v1/google_calendar_connections').length;
    const back = (stateValue, cookieHeader, extra = {}) => callback({
      httpMethod: 'GET',
      headers: { host: 'site.test', ...(cookieHeader === undefined ? {} : { cookie: cookieHeader }) },
      queryStringParameters: { state: stateValue, code: 'codice-google', ...extra }
    });
    const flag = res => { const u = new URL(res.headers.Location); return [u.origin + u.pathname, u.searchParams.get('google'), u.searchParams.get('reason')]; };
    const cleared = res => assert.strictEqual(res.headers['Set-Cookie'], `${GOOGLE_STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`, 'ogni risposta toglie il biscotto');
    connected = true;   // il collegamento esistente ha già un token: lo scambio del codice basta

    // Link di consenso dell'account u1 completato in un ALTRO browser (senza biscotto, o con
    // un biscotto diverso): non si collega nulla e non si parla nemmeno con Google
    for (const other of [undefined, '', `${GOOGLE_STATE_COOKIE}=altro-codice-qualsiasi`, `x=1; ${GOOGLE_STATE_COOKIE}=${nonce}x`]) {
      const before = upserts();
      const googleBefore = calls.filter(c => c.startsWith('POST https://oauth2.googleapis.com')).length;
      const res = await back(goodState, other);
      assert.strictEqual(res.statusCode, 302);
      assert.deepStrictEqual(flag(res), ['https://site.test/app.html', 'error', 'state_mismatch'], 'browser diverso: ' + other);
      assert.strictEqual(upserts(), before, 'nessun collegamento salvato: ' + other);
      assert.strictEqual(calls.filter(c => c.startsWith('POST https://oauth2.googleapis.com')).length, googleBefore, 'il codice di Google non viene nemmeno scambiato');
      cleared(res);
    }
    // uno state firmato prima di questa correzione (senza impronta) non vale più
    const { signState } = fn('_lib/utils.js');
    const oldState = signState({ uid: 'u1', returnTo: 'https://site.test/app.html', ts: Date.now(), nonce: 'abc' });
    assert.deepStrictEqual(flag(await back(oldState, `${GOOGLE_STATE_COOKIE}=${nonce}`)), ['https://site.test/app.html', 'error', 'state_mismatch']);

    // Lo stesso browser (biscotto giusto, anche insieme ad altri): collegato
    const before = upserts();
    const ok = await back(goodState, `altro=1; ${GOOGLE_STATE_COOKIE}=${nonce}; ancora=2`);
    assert.deepStrictEqual(flag(ok), ['https://site.test/app.html', 'connected', null]);
    assert.strictEqual(upserts(), before + 1, 'collegamento salvato una volta');
    cleared(ok);

    // Google risponde con un errore, o lo state non è valido: si torna all'app del sito
    // configurato (mai a un indirizzo preso dalle intestazioni), e il biscotto si toglie
    const denied = await callback({ httpMethod: 'GET', headers: { host: 'evil.test', 'x-forwarded-host': 'evil.test' }, queryStringParameters: { error: 'access_denied' } });
    assert.deepStrictEqual(flag(denied), ['https://site.test/app.html', 'error', 'access_denied']);
    cleared(denied);
    const broken = await callback({ httpMethod: 'GET', headers: { host: 'evil.test', 'x-forwarded-host': 'evil.test', cookie: `${GOOGLE_STATE_COOKIE}=${nonce}` }, queryStringParameters: { state: 'rotto.rotto', code: 'c' } });
    assert.deepStrictEqual(flag(broken), ['https://site.test/app.html', 'error', 'callback_failed']);
    cleared(broken);
    connected = false;
  }

  // ── Eliminazione dell'account ──────────────────────────────────────
  // Database finto con due trainer (Anna e Bruno): chi chiama elimina solo se stesso.
  {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const tokens = { 'token-anna': A, 'token-bruno': B, 'token-strano': 'u1' };
    let db, revoked, log, storage;
    let failOn = '';          // nome del passaggio che deve rispondere con un errore
    let googleAnswer = 'ok';  // 'ok' | 'gia-revocato' | 'errore'
    let onRequest = null;     // riceve ogni richiesta («METODO /percorso?filtri») prima che venga servita
    let slowStorage = false;  // true = Storage risponde dopo un attimo, così le richieste insieme si vedono
    let flying = 0;           // richieste a Storage in corso in questo momento…
    let flyingMax = 0;        // …e il massimo raggiunto
    const reset = () => {
      db = {
        users: new Map([[A, 'anna@test'], [B, 'bruno@test'], ['u1', 'x@test']]),
        user_app_state: [{ user_id: A, app_data: { clients: [1, 2] } }, { user_id: B, app_data: { clients: [3] } }],
        client_messages: [{ id: 'm1', user_id: A }, { id: 'm2', user_id: A }, { id: 'm3', user_id: B }],
        google_calendar_connections: [
          { user_id: A, is_connected: true, calendar_id: 'calA', ...encryptRefreshToken('refresh-anna') },
          { user_id: B, is_connected: true, calendar_id: 'calB', ...encryptRefreshToken('refresh-bruno') }
        ]
      };
      revoked = [];
      log = [];
      failOn = '';
      googleAnswer = 'ok';
      onRequest = null;
      slowStorage = false;
      flying = 0;
      flyingMax = 0;
      // Sezione alimentazione e allenamento: di partenza NON è installata (niente tabelle, niente cartella foto)
      storage = { bucket: false, keep: '', files: new Set() };
    };
    // La sezione installata e usata da tutti e due i trainer: schede, accessi dei clienti e foto dei check-in
    const COACHING = ['coaching_client_consent', 'coaching_client_access', 'coaching_docs', 'coaching_access'];
    const installCoaching = () => {
      db.coaching_access = [{ user_id: A }, { user_id: B }];
      db.coaching_docs = [{ user_id: A, doc: 'base' }, { user_id: A, doc: 'client:c1' }, { user_id: A, doc: 'log:c1' }, { user_id: B, doc: 'base' }];
      db.coaching_client_access = [{ user_id: A, client_id: 'c1' }, { user_id: A, client_id: 'c2' }, { user_id: B, client_id: 'c9' }];
      db.coaching_client_consent = [{ user_id: A, client_id: 'c1' }, { user_id: B, client_id: 'c9' }];
      storage = { bucket: true, keep: '', files: new Set([`${A}/c1/p1-full`, `${A}/c1/p1-thumb`, `${A}/c1/p2-full`, `${A}/c2/p3-full`, `${B}/c9/p4-full`, `${B}/c9/p4-thumb`]) };
    };
    const coachingOf = id => COACHING.map(t => db[t].filter(r => r.user_id === id).length);
    const photosOf = id => [...storage.files].filter(file => file.startsWith(`${id}/`)).length;
    const rowsOf = id => ['user_app_state', 'client_messages', 'google_calendar_connections'].map(t => db[t].filter(r => r.user_id === id).length);
    const brunoIntatto = () => {
      assert.deepStrictEqual(rowsOf(B), [1, 1, 1], 'i dati di un altro trainer non si toccano');
      assert.ok(db.users.has(B), "l'account di un altro trainer non si tocca");
    };
    const nessunaEliminazione = () => {
      assert.deepStrictEqual(rowsOf(A), [1, 2, 1]);
      assert.ok(db.users.has(A));
      assert.ok(!log.some(line => line.startsWith('DELETE')), 'nessuna richiesta di eliminazione partita');
      assert.deepStrictEqual(revoked, [], 'nessuna revoca Google partita');
      brunoIntatto();
    };

    const previousFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      const u = new URL(String(url));
      calls.push(`${method} ${u.origin}${u.pathname}`);
      log.push(`${method} ${u.pathname}${u.search}`);
      if (onRequest) onRequest(`${method} ${u.pathname}${u.search}`);
      if (slowStorage && u.pathname.startsWith('/storage/')) {
        flyingMax = Math.max(flyingMax, ++flying);
        await new Promise(resolve => setImmediate(resolve));
        flying--;
      }
      const headers = opts.headers || {};
      if (u.pathname === '/auth/v1/user') {
        const id = tokens[String(headers.Authorization || '').replace('Bearer ', '')];
        return id && db.users.has(id) ? res(200, { id, email: db.users.get(id) }) : res(401, { msg: 'bad jwt SEGRETO' });
      }
      if (u.origin === 'https://oauth2.googleapis.com' && u.pathname === '/revoke') {
        assert.strictEqual(method, 'POST');
        if (googleAnswer === 'errore') return res(503, { error: 'backend_error SEGRETO' });
        if (googleAnswer === 'gia-revocato') return res(400, { error: 'invalid_token' });
        revoked.push(new URLSearchParams(String(opts.body)).get('token'));
        return res(200, {});
      }
      // Da qui in poi tutto deve arrivare con la chiave di servizio
      assert.strictEqual(headers.apikey, 'service-key', 'chiave di servizio mancante: ' + method + ' ' + u.pathname);
      assert.strictEqual(headers.Authorization, 'Bearer service-key');
      // Finto archivio delle foto (Storage): elenco di una cartella ed eliminazione di più file
      if (u.pathname === '/storage/v1/object/list/coaching-photos' && method === 'POST') {
        if (failOn === 'elenco-foto') return res(500, { message: 'SEGRETO' });
        if (!storage.bucket) return res(400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        const { prefix, limit, offset } = JSON.parse(opts.body);
        assert.ok(typeof prefix === 'string' && prefix !== '' && limit >= 1 && limit <= 1000, 'elenco chiesto per una cartella precisa');
        const dir = prefix.endsWith('/') ? prefix : `${prefix}/`;
        const names = new Map();   // nome → è un file? (le cartelle esistono solo finché contengono file)
        for (const file of storage.files) {
          if (!file.startsWith(dir)) continue;
          const rest = file.slice(dir.length);
          const cut = rest.indexOf('/');
          if (cut < 0) names.set(rest, true);
          else if (!names.has(rest.slice(0, cut))) names.set(rest.slice(0, cut), false);
        }
        const entries = [...names].sort(([a], [b]) => (a < b ? -1 : 1)).slice(offset || 0, (offset || 0) + limit)
          .map(([name, file]) => (file ? { name, id: `id-${name}`, metadata: { size: 10, mimetype: 'image/webp' } } : { name, id: null, metadata: null }));
        return res(200, entries);
      }
      if (u.pathname === '/storage/v1/object/coaching-photos' && method === 'DELETE') {
        if (failOn === 'foto') return res(500, { message: 'SEGRETO' });
        const { prefixes } = JSON.parse(opts.body);
        assert.ok(Array.isArray(prefixes) && prefixes.length >= 1 && prefixes.length <= 1000, 'da 1 a 1000 file per richiesta');
        const removed = [];
        for (const name of prefixes) if (name !== storage.keep && storage.files.delete(name)) removed.push({ name });
        return res(200, removed);
      }
      if (u.pathname.startsWith('/rest/v1/')) {
        const table = u.pathname.slice('/rest/v1/'.length);
        // Sezione non installata: l'archivio vero risponde così per una tabella che non esiste
        if (table.startsWith('coaching_') && !Array.isArray(db[table])) {
          return res(404, { code: 'PGRST205', details: null, hint: null, message: `Could not find the table 'public.${table}' in the schema cache` });
        }
        assert.ok(Array.isArray(db[table]), 'tabella non prevista: ' + table);
        // Come nel database vero: una richiesta senza filtro riguarda TUTTE le righe
        const filter = u.searchParams.get('user_id');
        const match = row => filter === null || filter === `eq.${row.user_id}`;
        if (method === 'GET') {
          if (failOn === 'lettura' || (failOn === 'lettura-coaching' && table.startsWith('coaching_'))) return res(500, { message: 'SEGRETO' });
          return res(200, db[table].filter(match));
        }
        if (method === 'DELETE') {
          if (failOn === table) return res(500, { message: 'permission denied SEGRETO' });
          db[table] = db[table].filter(row => !match(row));
          return res(204, null);
        }
      }
      const admin = u.pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/);
      if (admin && method === 'DELETE') {
        if (failOn === 'auth') return res(500, { msg: 'SEGRETO' });
        return db.users.delete(admin[1]) ? res(200, {}) : res(404, { msg: 'User not found' });
      }
      throw new Error('fetch non previsto: ' + method + ' ' + url);
    };

    const del = fn('delete-account.js').handler;
    const conferma = { confirmEmail: 'anna@test' };

    // Senza login (token sbagliato o assente): 401 e nulla viene toccato
    reset();
    r = await del(ev('POST', conferma, 'bad'));
    assert.strictEqual(r.statusCode, 401);
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Unauthorized' });
    r = await del({ httpMethod: 'POST', headers: { host: 'site.test' }, body: JSON.stringify(conferma) });
    assert.strictEqual(r.statusCode, 401, 'senza intestazione di login');
    nessunaEliminazione();

    // Solo POST
    for (const method of ['GET', 'DELETE', 'PUT']) {
      r = await del(ev(method, conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 405, method + ' non ammesso');
    }
    nessunaEliminazione();

    // Senza la conferma (email riscritta) non si elimina nulla
    for (const body of [null, {}, { confirmEmail: '' }, { confirmEmail: 'bruno@test' }, { confirmEmail: 'anna@test.it' }, { userId: B }]) {
      r = await del(ev('POST', body, 'token-anna'));
      assert.strictEqual(r.statusCode, 400, 'conferma non valida: ' + JSON.stringify(body));
    }
    // Anche una richiesta scritta male (non un oggetto, email non testuale) viene solo rifiutata
    for (const raw of ['null', '[]', '"anna@test"', '42', '{"confirmEmail":["anna@test"]}', '{"confirmEmail":{"a":1}}', 'non è json']) {
      r = await del({ ...ev('POST', null, 'token-anna'), body: raw });
      assert.strictEqual(r.statusCode, 400, 'richiesta scritta male: ' + raw);
      assert.deepStrictEqual(JSON.parse(r.body), { error: 'Conferma non valida' });
    }
    nessunaEliminazione();

    // Un id utente che non è un UUID non fa partire nessuna eliminazione
    r = await del(ev('POST', { confirmEmail: 'x@test' }, 'token-strano'));
    assert.strictEqual(r.statusCode, 500);
    nessunaEliminazione();

    // Il database non risponde già alla prima lettura: ci si ferma prima di toccare qualcosa
    failOn = 'lettura';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500);
    assert.ok(!r.body.includes('SEGRETO'));
    nessunaEliminazione();

    // Eliminazione riuscita: spariscono solo i dati e l'account di chi chiama
    reset();
    r = await del(ev('POST', { confirmEmail: '  Anna@Test ' }, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true });
    assert.deepStrictEqual(rowsOf(A), [0, 0, 0], 'dati, messaggi e collegamento Google eliminati');
    assert.ok(!db.users.has(A), 'utente di accesso eliminato');
    brunoIntatto();
    assert.deepStrictEqual(revoked, ['refresh-anna'], 'revocato il token Google di chi chiama, non quello di un altro');
    const deletes = log.filter(line => line.startsWith('DELETE'));
    assert.deepStrictEqual(deletes, [
      `DELETE /rest/v1/google_calendar_connections?user_id=eq.${A}`,
      `DELETE /rest/v1/user_app_state?user_id=eq.${A}`,
      `DELETE /rest/v1/client_messages?user_id=eq.${A}`,
      `DELETE /auth/v1/admin/users/${A}`
    ], "ogni eliminazione è filtrata sull'utente; l'account di accesso per ultimo");
    assert.ok(log.indexOf('POST /revoke') < log.indexOf(deletes[0]), 'la revoca Google avviene prima di eliminare il token salvato');
    // A eliminazione avvenuta il vecchio login non vale più
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 401);

    // Un id scritto nella richiesta viene ignorato: vale solo chi ha fatto login
    reset();
    r = await del(ev('POST', { confirmEmail: 'bruno@test', userId: A, user_id: A, id: A }, 'token-bruno'));
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(rowsOf(B), [0, 0, 0]);
    assert.ok(!db.users.has(B));
    assert.deepStrictEqual(rowsOf(A), [1, 2, 1], "i dati dell'utente indicato nella richiesta restano intatti");
    assert.ok(db.users.has(A), "l'account indicato nella richiesta resta intatto");
    assert.deepStrictEqual(revoked, ['refresh-bruno']);

    // Google non collegato: nessuna revoca, eliminazione normale
    reset();
    db.google_calendar_connections = db.google_calendar_connections.filter(row => row.user_id !== A);
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: null });
    assert.deepStrictEqual(revoked, []);
    assert.ok(!db.users.has(A));
    brunoIntatto();

    // Google non risponde: l'account viene eliminato lo stesso e l'app può avvisare
    reset();
    googleAnswer = 'errore';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: false });
    assert.deepStrictEqual(rowsOf(A), [0, 0, 0]);
    assert.ok(!db.users.has(A));
    // Accesso già revocato dal lato di Google: va bene così
    reset();
    googleAnswer = 'gia-revocato';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true });

    // Un errore a metà viene segnalato, senza dettagli interni, e l'account resta
    // (così la richiesta si può ripetere)
    reset();
    failOn = 'client_messages';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500, 'errore a metà: segnalato');
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Eliminazione account non completata' });
    assert.ok(!r.body.includes('SEGRETO') && !r.body.includes('client_messages'), 'nessun dettaglio interno nella risposta');
    assert.ok(db.users.has(A), "dopo un errore a metà l'utente di accesso esiste ancora");
    assert.ok(!log.some(line => line.startsWith('DELETE /auth/')), "l'utente di accesso non viene toccato se un passaggio prima è fallito");
    assert.deepStrictEqual(rowsOf(A), [0, 2, 0], 'i messaggi non eliminati sono ancora lì');
    brunoIntatto();
    failOn = '';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200, 'ripetendo la richiesta si completa');
    assert.deepStrictEqual(rowsOf(A), [0, 0, 0]);
    assert.ok(!db.users.has(A));
    brunoIntatto();

    // Errore proprio all'ultimo passaggio (utente di accesso): segnalato anche questo
    reset();
    failOn = 'auth';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500);
    assert.ok(!r.body.includes('SEGRETO'));
    assert.ok(db.users.has(A));
    failOn = '';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.ok(!db.users.has(A));
    brunoIntatto();

    // ── Sezione alimentazione e allenamento ──
    // Negli esempi qui sopra la sezione non è installata: l'eliminazione è quella di sempre
    // e Storage non viene nemmeno interpellato.
    assert.ok(!calls.some(line => line.includes('/storage/')), 'senza la sezione non si tocca Storage');

    // Sezione installata, ma questo trainer non l'ha mai usata: come sopra
    reset();
    installCoaching();
    for (const table of COACHING) db[table] = db[table].filter(row => row.user_id !== A);
    for (const file of [...storage.files]) if (file.startsWith(`${A}/`)) storage.files.delete(file);
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.ok(!db.users.has(A));
    assert.ok(!log.some(line => line.includes('/storage/')), 'chi non usa la sezione non passa da Storage');
    assert.strictEqual(log.filter(line => line.startsWith('DELETE')).length, 4, 'le stesse quattro eliminazioni di sempre');
    assert.deepStrictEqual([coachingOf(B), photosOf(B)], [[1, 1, 1, 1], 2]);

    // Trainer che usa la sezione: spariscono le foto dei check-in dei suoi clienti e le sue righe
    reset();
    installCoaching();
    {
      let photosAtFirstRow = null;   // quante foto restavano quando è partita la prima eliminazione di righe della sezione
      onRequest = line => { if (photosAtFirstRow === null && line.startsWith('DELETE /rest/v1/coaching_')) photosAtFirstRow = photosOf(A); };
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 200);
      assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true });
      assert.strictEqual(photosOf(A), 0, 'nessuna foto dei suoi clienti resta in archivio');
      assert.deepStrictEqual(coachingOf(A), [0, 0, 0, 0], 'consensi e accessi dei clienti, schede e attivazione eliminati');
      assert.ok(!db.users.has(A));
      assert.deepStrictEqual([coachingOf(B), photosOf(B)], [[1, 1, 1, 1], 2], 'foto e dati di un altro trainer non si toccano');
      brunoIntatto();
      const at = text => log.findIndex(line => line.startsWith(text));
      const storageAt = log.map((line, index) => (line.includes('/storage/') ? index : -1)).filter(index => index >= 0);
      assert.ok(storageAt.length >= 2, 'le foto passano da Storage');
      assert.ok(at('DELETE /rest/v1/user_app_state') < storageAt[0], 'prima smettono di valere i link dei clienti, poi si svuotano le foto');
      assert.ok(log.findIndex(line => line.startsWith('GET /rest/v1/coaching_')) < at('DELETE'), 'se il trainer usa la sezione lo si guarda prima di eliminare qualsiasi cosa');
      assert.strictEqual(photosAtFirstRow, 0, 'le righe della sezione si tolgono solo a foto eliminate');
      assert.deepStrictEqual(
        log.filter(line => line.startsWith('DELETE /rest/v1/coaching_')),
        ['coaching_client_access', 'coaching_docs', 'coaching_access', 'coaching_client_consent'].map(table => `DELETE /rest/v1/${table}?user_id=eq.${A}`),
        "anche queste eliminazioni sono filtrate sull'utente; le registrazioni dei consensi per ultime"
      );
      const lastStorage = storageAt[storageAt.length - 1];
      assert.ok(
        lastStorage > at('DELETE /rest/v1/coaching_access') && lastStorage < at('DELETE /rest/v1/coaching_client_consent'),
        'la cartella delle foto viene riletta alla fine, prima di togliere i consensi e l\'account'
      );
      assert.strictEqual(at('DELETE /auth/'), log.length - 1, "l'account di accesso per ultimo");
    }

    // Basta l'accesso di un cliente (senza schede) perché le foto vengano cercate
    reset();
    installCoaching();
    db.coaching_docs = db.coaching_docs.filter(row => row.user_id !== A);
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(photosOf(A), 0);

    // Tante foto: tutte eliminate, al massimo 1000 per richiesta (lo controlla l'archivio finto)
    reset();
    installCoaching();
    for (let i = 0; i < 2300; i++) storage.files.add(`${A}/c1/foto${String(i).padStart(5, '0')}-full`);
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(photosOf(A), 0, 'anche oltre le 1000 foto');
    assert.strictEqual(photosOf(B), 2);

    // Storage non risponde mentre si eliminano le foto: l'account resta e si può riprovare
    for (const guasto of ['foto', 'elenco-foto']) {
      reset();
      installCoaching();
      failOn = guasto;
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 500, guasto);
      assert.deepStrictEqual(JSON.parse(r.body), { error: 'Eliminazione account non completata' });
      assert.ok(!r.body.includes('SEGRETO') && !r.body.includes('coaching'), 'nessun dettaglio interno nella risposta');
      assert.ok(db.users.has(A), "l'account esiste ancora");
      assert.ok(!log.some(line => line.startsWith('DELETE /auth/') || line.startsWith('DELETE /rest/v1/coaching_')));
      assert.deepStrictEqual(coachingOf(A), [1, 2, 3, 1], 'le righe della sezione restano: sono loro a far ricercare le foto al prossimo tentativo');
      assert.strictEqual(photosOf(A), 4);
      failOn = '';
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 200, 'ripetendo la richiesta si completa');
      assert.deepStrictEqual([photosOf(A), coachingOf(A), db.users.has(A)], [0, [0, 0, 0, 0], false]);
      assert.strictEqual(photosOf(B), 2);
    }

    // Una foto che Storage non elimina: non si fa finta di nulla
    reset();
    installCoaching();
    storage.keep = `${A}/c2/p3-full`;
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500, 'una foto rimasta ferma tutto');
    assert.ok(db.users.has(A));
    assert.deepStrictEqual([photosOf(A), coachingOf(A)], [1, [1, 2, 3, 1]]);
    storage.keep = '';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(photosOf(A), 0);

    // L'archivio non risponde quando si chiede se il trainer usa la sezione: ci si ferma
    // PRIMA di aver tolto qualsiasi cosa («non lo so» non vuol dire «non la usa»)
    reset();
    installCoaching();
    failOn = 'lettura-coaching';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500);
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Eliminazione account non completata' });
    assert.ok(!r.body.includes('SEGRETO'));
    assert.ok(db.users.has(A));
    assert.strictEqual(photosOf(A), 4);
    assert.deepStrictEqual(coachingOf(A), [1, 2, 3, 1]);
    nessunaEliminazione();
    failOn = '';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200, 'ripetendo la richiesta si completa');
    assert.deepStrictEqual([photosOf(A), db.users.has(A)], [0, false]);

    // Tabelle presenti ma cartella delle foto mai creata: non c'è nulla da svuotare
    reset();
    installCoaching();
    storage = { bucket: false, keep: '', files: new Set() };
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual([coachingOf(A), db.users.has(A)], [[0, 0, 0, 0], false]);

    // Sezione installata solo in parte (qui manca la tabella dei consensi): chi l'ha usata
    // riesce comunque a eliminare l'account, e le sue foto spariscono
    for (const missing of COACHING) {
      reset();
      installCoaching();
      delete db[missing];
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 200, 'manca ' + missing);
      assert.ok(!db.users.has(A), 'manca ' + missing);
      assert.strictEqual(photosOf(A), 0, 'manca ' + missing + ': le foto vengono cercate lo stesso');
      for (const table of COACHING) if (table !== missing) assert.strictEqual(db[table].filter(row => row.user_id === A).length, 0, table);
      assert.strictEqual(photosOf(B), 2);
    }

    // Basta una riga in una qualsiasi delle tabelle della sezione perché le foto vengano cercate:
    // solo la registrazione di un consenso, o solo l'attivazione
    for (const only of ['coaching_client_consent', 'coaching_access']) {
      reset();
      installCoaching();
      for (const table of COACHING) if (table !== only) db[table] = db[table].filter(row => row.user_id !== A);
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 200);
      assert.deepStrictEqual([photosOf(A), coachingOf(A), db.users.has(A)], [0, [0, 0, 0, 0], false], 'resta solo ' + only);
      assert.strictEqual(photosOf(B), 2);
    }

    // Una foto consegnata da un cliente mentre l'eliminazione è in corso (il caricamento era
    // già partito): la cartella viene riletta alla fine, e la foto non resta in archivio
    reset();
    installCoaching();
    onRequest = line => { if (line.startsWith('DELETE /rest/v1/coaching_docs')) storage.files.add(`${A}/c1/arrivata-tardi-full`); };
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual([photosOf(A), db.users.has(A)], [0, false], 'nemmeno la foto arrivata dopo il primo svuotamento');

    // …e se proprio quella rilettura non riesce, l'account resta e ripetendo la richiesta le
    // foto vengono cercate di nuovo (le registrazioni dei consensi sono ancora lì a dirlo)
    reset();
    installCoaching();
    onRequest = line => {
      if (line.startsWith('DELETE /rest/v1/coaching_access')) { storage.files.add(`${A}/c1/arrivata-tardi-full`); failOn = 'elenco-foto'; }
    };
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 500);
    assert.ok(db.users.has(A), "l'account esiste ancora");
    assert.deepStrictEqual([coachingOf(A), photosOf(A)], [[1, 0, 0, 0], 1], 'restano i consensi e la foto arrivata tardi');
    onRequest = null;
    failOn = '';
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200, 'ripetendo la richiesta si completa');
    assert.deepStrictEqual([photosOf(A), coachingOf(A), db.users.has(A)], [0, [0, 0, 0, 0], false]);

    // Un guasto di un momento di Storage (errore, troppe richieste) non ferma l'eliminazione:
    // la stessa richiesta a Storage viene ripetuta
    for (const guasto of ['elenco-foto', 'foto']) {
      reset();
      installCoaching();
      let hiccups = 2;
      onRequest = line => { if (line.includes('/storage/')) failOn = hiccups-- > 0 ? guasto : ''; };
      r = await del(ev('POST', conferma, 'token-anna'));
      assert.strictEqual(r.statusCode, 200, guasto);
      assert.deepStrictEqual([photosOf(A), coachingOf(A), db.users.has(A), photosOf(B)], [0, [0, 0, 0, 0], false, 2], guasto);
    }

    // Tanti clienti con foto: le cartelle si svuotano a gruppi (non una per volta: con tanti
    // clienti non si finirebbe in tempo; non tutte insieme: sarebbero troppe richieste)
    reset();
    installCoaching();
    for (let i = 0; i < 60; i++) storage.files.add(`${A}/cliente-${i}/foto-full`);
    slowStorage = true;
    r = await del(ev('POST', conferma, 'token-anna'));
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual([photosOf(A), photosOf(B), db.users.has(A)], [0, 2, false]);
    assert.ok(flyingMax > 1 && flyingMax <= 6, `fino a ${flyingMax} richieste a Storage insieme`);

    global.fetch = previousFetch;
  }

  // ── "Scollega" Google Calendar ─────────────────────────────────────
  // Scollegare toglie a FitFlow l'accesso anche dal lato di Google (revoca) e solo
  // dopo svuota il token salvato. Database finto con due trainer collegati (Anna e
  // Bruno) e una che non ha mai collegato Google (Carla): chi chiama scollega solo se stesso.
  {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const C = '33333333-3333-4333-8333-333333333333';
    const tokens = { 'token-anna': A, 'token-bruno': B, 'token-carla': C };
    let rows, revoked, log, savedAtRevoke;
    let failOn = '';          // 'lettura' | 'scrittura': il database risponde con un errore
    let googleAnswer = 'ok';  // 'ok' | 'errore' | 'irraggiungibile'
    const reset = () => {
      rows = [
        { user_id: A, is_connected: true, calendar_id: 'calA', calendar_name: 'FitFlow Clienti', ...encryptRefreshToken('refresh-anna') },
        { user_id: B, is_connected: true, calendar_id: 'calB', calendar_name: 'FitFlow Clienti', ...encryptRefreshToken('refresh-bruno') }
      ];
      revoked = [];        // token che Google ha revocato
      log = [];
      savedAtRevoke = [];  // chi aveva ancora un token salvato nel momento di ogni revoca
      failOn = '';
      googleAnswer = 'ok';
    };
    const rowOf = id => rows.find(row => row.user_id === id);
    const googleCalls = () => log.filter(line => line === 'POST /revoke').length;
    const collegato = (id, why) => {
      const row = rowOf(id);
      assert.ok(row.is_connected && row.refresh_token_enc && row.refresh_token_iv && row.refresh_token_tag, why);
    };
    const scollegato = id => {
      const row = rowOf(id);
      assert.strictEqual(row.is_connected, false, 'il collegamento risulta spento');
      assert.deepStrictEqual([row.refresh_token_enc, row.refresh_token_iv, row.refresh_token_tag], [null, null, null], 'il token salvato è stato svuotato');
      assert.ok(row.calendar_id, 'il calendario resta annotato: ricollegando si ritrova lo stesso');
    };
    const brunoIntatto = () => collegato(B, 'il collegamento di un altro trainer non si tocca');
    const nullaToccato = () => {
      assert.strictEqual(googleCalls(), 0, 'nessuna revoca Google partita');
      assert.ok(!log.some(line => line.startsWith('PATCH')), 'nessuna modifica al database partita');
      collegato(A, "il collegamento di chi chiama è rimasto com'era");
      brunoIntatto();
    };

    const previousFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      const u = new URL(String(url));
      calls.push(`${method} ${u.origin}${u.pathname}`);
      log.push(`${method} ${u.pathname}${u.search}`);
      const headers = opts.headers || {};
      if (u.pathname === '/auth/v1/user') {
        const id = tokens[String(headers.Authorization || '').replace('Bearer ', '')];
        return id ? res(200, { id, email: 'x@test' }) : res(401, { msg: 'bad jwt SEGRETO' });
      }
      if (u.origin === 'https://oauth2.googleapis.com' && u.pathname === '/revoke') {
        assert.strictEqual(method, 'POST');
        const token = new URLSearchParams(String(opts.body)).get('token');
        savedAtRevoke.push(rows.filter(row => row.refresh_token_enc).map(row => row.user_id));
        if (googleAnswer === 'irraggiungibile') throw new TypeError('fetch failed SEGRETO');
        if (googleAnswer === 'errore') return res(503, { error: 'backend_error SEGRETO' });
        // Come Google: un token già revocato non è più valido
        if (revoked.includes(token)) return res(400, { error: 'invalid_token' });
        revoked.push(token);
        return res(200, {});
      }
      // Da qui in poi tutto deve arrivare con la chiave di servizio
      assert.strictEqual(headers.apikey, 'service-key', 'chiave di servizio mancante: ' + method + ' ' + u.pathname);
      assert.strictEqual(u.pathname, '/rest/v1/google_calendar_connections', 'tabella non prevista: ' + u.pathname);
      // Come nel database vero: una richiesta senza filtro riguarda TUTTE le righe
      const filter = u.searchParams.get('user_id');
      const match = row => filter === null || filter === `eq.${row.user_id}`;
      if (method === 'GET') return failOn === 'lettura' ? res(500, { message: 'SEGRETO' }) : res(200, rows.filter(match));
      if (method === 'PATCH') {
        if (failOn === 'scrittura') return res(500, { message: 'permission denied SEGRETO' });
        rows.filter(match).forEach(row => Object.assign(row, JSON.parse(opts.body)));
        return res(200, rows.filter(match));
      }
      throw new Error('fetch non previsto: ' + method + ' ' + url);
    };

    const disconnect = fn('google-disconnect.js').handler;
    const scollega = (token, body = null) => disconnect(ev('POST', body, token));

    // Senza login (token sbagliato o assente): 401 e nulla viene toccato
    reset();
    r = await scollega('bad');
    assert.strictEqual(r.statusCode, 401);
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Unauthorized' });
    r = await disconnect({ httpMethod: 'POST', headers: { host: 'site.test' }, body: null });
    assert.strictEqual(r.statusCode, 401, 'senza intestazione di login');
    nullaToccato();

    // Solo POST
    for (const method of ['GET', 'DELETE', 'PUT']) {
      r = await disconnect(ev(method, null, 'token-anna'));
      assert.strictEqual(r.statusCode, 405, method + ' non ammesso');
    }
    nullaToccato();

    // Scollegamento riuscito: la revoca parte con il token di chi chiama e PRIMA che il
    // token salvato venga svuotato. Un id scritto nella richiesta viene ignorato.
    r = await scollega('token-anna', { userId: B, user_id: B });
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true });
    assert.deepStrictEqual(revoked, ['refresh-anna'], 'revocato il token Google di chi chiama, non quello di un altro');
    assert.deepStrictEqual(savedAtRevoke, [[A, B]], 'quando parte la revoca il token è ancora salvato');
    const patches = log.filter(line => line.startsWith('PATCH'));
    assert.strictEqual(patches.length, 1, 'una sola modifica al database');
    assert.ok(patches[0].includes(`user_id=eq.${A}`), 'la modifica è filtrata su chi chiama');
    assert.ok(log.indexOf('POST /revoke') < log.indexOf(patches[0]), 'la revoca Google avviene prima di svuotare il token salvato');
    scollegato(A);
    brunoIntatto();
    // Da qui in poi l'app vede Google come non collegato, ma solo per chi ha scollegato
    r = await status(ev('GET', null, 'token-anna'));
    assert.strictEqual(JSON.parse(r.body).connected, false);
    r = await status(ev('GET', null, 'token-bruno'));
    assert.strictEqual(JSON.parse(r.body).connected, true);

    // "Scollega" premuto di nuovo: non c'è più nessun token, quindi nessuna revoca
    r = await scollega('token-anna');
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: null });
    assert.strictEqual(googleCalls(), 1, 'nessuna nuova chiamata a Google');

    // Google mai collegato (nessuna riga nel database): nessuna revoca, nessun errore
    reset();
    r = await scollega('token-carla');
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: null });
    assert.strictEqual(googleCalls(), 0, 'Google non collegato: nessuna chiamata a Google');
    collegato(A, 'il collegamento di un altro trainer non si tocca');
    brunoIntatto();

    // Google risponde con un errore, oppure non risponde affatto: si scollega lo stesso
    // e la risposta lo dice (googleRevoked: false), così l'app può avvisare l'utente
    for (const answer of ['errore', 'irraggiungibile']) {
      reset();
      googleAnswer = answer;
      r = await scollega('token-anna');
      assert.strictEqual(r.statusCode, 200, 'Google ' + answer + ': lo scollegamento riesce comunque');
      assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: false });
      assert.strictEqual(googleCalls(), 1, 'la revoca è stata tentata');
      scollegato(A);
      brunoIntatto();
    }

    // Token salvato non più leggibile (chiave di cifratura cambiata, oppure dati
    // incompleti): a Google non si può chiedere nulla, ma si scollega lo stesso
    const rovina = [
      () => { process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'un-altra-chiave'; },
      () => { rowOf(A).refresh_token_iv = null; }
    ];
    for (const rovinaToken of rovina) {
      reset();
      rovinaToken();
      r = await scollega('token-anna');
      process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'enc-key';
      assert.strictEqual(r.statusCode, 200, 'token non leggibile: lo scollegamento riesce comunque');
      assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: false });
      assert.strictEqual(googleCalls(), 0, 'senza un token leggibile non parte nessuna chiamata a Google');
      scollegato(A);
      brunoIntatto();
    }

    // Accesso già tolto a mano dall'account Google: per Google quel token non vale più, va bene così
    reset();
    revoked.push('refresh-anna');
    r = await scollega('token-anna');
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true });
    scollegato(A);

    // Il database non risponde alla prima lettura: ci si ferma prima di toccare qualcosa
    reset();
    failOn = 'lettura';
    r = await scollega('token-anna');
    assert.strictEqual(r.statusCode, 500);
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Disconnessione Google non riuscita' }, 'nessun dettaglio interno nella risposta');
    nullaToccato();

    // Il database non risponde quando si svuota il token: errore segnalato, senza dettagli
    // interni. Il token è ancora salvato, quindi ripetendo la richiesta si completa
    reset();
    failOn = 'scrittura';
    r = await scollega('token-anna');
    assert.strictEqual(r.statusCode, 500);
    assert.deepStrictEqual(JSON.parse(r.body), { error: 'Disconnessione Google non riuscita' }, 'nessun dettaglio interno nella risposta');
    collegato(A, 'dopo un errore in scrittura il token salvato è ancora lì');
    failOn = '';
    r = await scollega('token-anna');
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, googleRevoked: true }, 'ripetendo la richiesta si completa');
    scollegato(A);
    brunoIntatto();

    global.fetch = previousFetch;
  }

  // ── Google Calendar: niente doppioni ───────────────────────────────
  // Un calendario Google finto che ricorda gli eventi, per provare i casi in cui
  // l'app non conosce l'evento di una lezione (risposta persa, app chiusa a metà).
  {
    const previousFetch = global.fetch;
    let events;      // id → evento
    let posts;       // quante volte un evento è stato creato
    let autoId;
    const reset = () => { events = new Map(); posts = 0; autoId = 0; };
    const live = () => [...events.values()].filter(e => e.status !== 'cancelled');
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push(`${method} ${String(url).split('?')[0]}`);
      const u = new URL(String(url));
      if (u.origin === 'https://db.test' && u.pathname === '/auth/v1/user') return res(200, { id: 'u1', email: 'x@test' });
      if (u.pathname === '/rest/v1/google_calendar_connections') return res(200, [connection]);
      if (u.origin === 'https://oauth2.googleapis.com') return res(200, { access_token: 'at' });
      if (u.pathname.endsWith('/calendars/cal1')) return res(200, { id: 'cal1', summary: 'FitFlow Clienti' });
      const m = u.pathname.match(/\/calendars\/cal1\/events(?:\/([^/]+))?$/);
      assert.ok(m, 'chiamata non prevista: ' + method + ' ' + url);
      const id = m[1] ? decodeURIComponent(m[1]) : '';
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (method === 'GET' && !id) {
        const [key, value] = (u.searchParams.get('privateExtendedProperty') || '').split('=');
        const showDeleted = u.searchParams.get('showDeleted') === 'true';
        return res(200, { items: [...events.values()].filter(e => (showDeleted || e.status !== 'cancelled') && e.extendedProperties?.private?.[key] === value) });
      }
      if (method === 'POST') {
        const newId = body.id || 'auto' + (++autoId);
        if (body.id && !/^[a-v0-9]{5,1024}$/.test(body.id)) return res(400, { error: { message: 'Invalid resource id value.' } });
        if (events.has(newId)) return res(409, { error: { message: 'The requested identifier already exists.' } });
        posts++;
        events.set(newId, { ...body, id: newId, status: 'confirmed' });
        return res(200, events.get(newId));
      }
      if (method === 'PUT') {
        if (!events.has(id)) return res(404, { error: { message: 'Not Found' } });
        const before = events.get(id);
        events.set(id, { ...body, id, status: body.status || before.status });
        return res(200, events.get(id));
      }
      if (method === 'DELETE') {
        if (!events.has(id) || events.get(id).status === 'cancelled') return res(410, { error: { message: 'Resource has been deleted' } });
        events.get(id).status = 'cancelled';
        return res(204, null);
      }
      throw new Error('fetch non previsto: ' + method + ' ' + url);
    };
    const sync = fn('google-sync.js').handler;
    const send = async body => JSON.parse((await sync(ev('POST', body))).body);
    const lezione = { id: 'lesson_abc_123', date: '2026-12-18', time: '19:00', duration: 60, clientName: 'Luca', status: 'scheduled' };

    // Prima creazione: un solo evento, con il codice fisso della lezione
    reset();
    let out = await send({ lesson: lezione });
    assert.strictEqual(posts, 1);
    assert.match(out.googleEventId, /^ff[0-9a-f]{40}$/, 'codice fisso accettato da Google (cifre e lettere a-v)');

    // La risposta si era persa: l'app rimanda la lezione senza codice evento → nessun doppione
    out = await send({ lesson: { ...lezione, time: '18:00' } });
    assert.strictEqual(posts, 1, 'nessun secondo evento');
    assert.strictEqual(live().length, 1);
    assert.strictEqual(live()[0].start.dateTime, '2026-12-18T18:00:00', "l'evento esistente viene aggiornato");

    // Evento creato prima di questa correzione (codice casuale) e risposta persa: lo si ritrova
    reset();
    events.set('vecchio1', { id: 'vecchio1', status: 'confirmed', extendedProperties: { private: { fitflowLessonId: lezione.id } } });
    out = await send({ lesson: lezione });
    assert.strictEqual(out.googleEventId, 'vecchio1');
    assert.strictEqual(posts, 0, 'nessun evento nuovo');

    // Due invii contemporanei della stessa lezione: un solo evento
    reset();
    const both = await Promise.all([send({ lesson: lezione }), send({ lesson: lezione })]);
    assert.strictEqual(live().length, 1, 'un solo evento anche con due invii insieme');
    assert.strictEqual(both[0].googleEventId, both[1].googleEventId);

    // Evento eliminato su Google e risposta persa (l'app non ne conosce il codice):
    // la lezione lo rimette, riusando lo stesso codice, senza doppioni
    reset();
    out = await send({ lesson: lezione });
    events.get(out.googleEventId).status = 'cancelled';
    const again = await send({ lesson: lezione });
    assert.strictEqual(again.googleEventId, out.googleEventId);
    assert.strictEqual(live().length, 1, "l'evento eliminato torna visibile");
    assert.strictEqual(events.size, 1, 'nessun evento in più');

    // Lezione eliminata in FitFlow prima che l'app conoscesse il codice evento: l'evento sparisce lo stesso
    reset();
    await send({ lesson: lezione });
    out = await send({ action: 'delete', lesson: { id: lezione.id, googleEventId: '' } });
    assert.strictEqual(out.deleted, true);
    assert.strictEqual(live().length, 0);
    // ...e se su Google non c'è niente, nessun errore
    out = await send({ action: 'delete', lesson: { id: 'mai-inviata', googleEventId: '' } });
    assert.deepStrictEqual(out, { id: 'mai-inviata', deleted: false, calendarName: 'FitFlow Clienti' });

    // Lezioni diverse: eventi diversi
    reset();
    await send({ lesson: lezione });
    await send({ lesson: { ...lezione, id: 'lesson_altra' } });
    assert.strictEqual(live().length, 2);

    // "Sync Google" rifatto due volte di fila: nessun doppione
    reset();
    const replay = fn('google-replay-sync.js').handler;
    const lotto = [lezione, { ...lezione, id: 'l-b' }, { ...lezione, id: 'l-c' }];
    await replay(ev('POST', { lessons: lotto }));
    await replay(ev('POST', { lessons: lotto }));
    assert.strictEqual(live().length, 3, 'tre lezioni, tre eventi');

    global.fetch = previousFetch;
  }

  console.error = quiet;
  console.log('OK — tutte le funzioni Netlify rispondono come previsto (' + calls.length + ' chiamate finte)');
})().catch(e => { console.error = quiet; console.error('FALLITO:', e); process.exit(1); });
