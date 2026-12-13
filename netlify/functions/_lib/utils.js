const crypto = require('crypto');

function json(statusCode, data) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(data)
  };
}

function redirect(location) {
  return {
    statusCode: 302,
    headers: {
      Location: location,
      'Cache-Control': 'no-store'
    },
    body: ''
  };
}

function getEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env ${name}`);
  return value;
}

// L'indirizzo del sito si prende dalla configurazione (lo stesso di GOOGLE_REDIRECT_URI,
// dove Google rimanda dopo il consenso), mai dalle intestazioni della richiesta: quelle
// le può scrivere chi chiama, e servirebbero a far tornare il browser su un altro sito.
// Senza la variabile configurata si va in errore (chi chiama risponde con un errore).
function getSiteOrigin() {
  return new URL(getEnv('GOOGLE_REDIRECT_URI')).origin;
}

function getBearerToken(event) {
  const header = event.headers.authorization || event.headers.Authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  return header.slice('Bearer '.length).trim();
}

// Il corpo della richiesta, sempre come oggetto: un testo che non è JSON, oppure
// un JSON che non è un oggetto (`null`, un numero, un testo, un elenco), vale come
// una richiesta vuota. Così chi legge `body.qualcosa` non può mai andare in errore.
function parseJsonBody(event) {
  if (!event.body) return {};
  try {
    const parsed = JSON.parse(event.body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    return {};
  }
}

function encodeBase64Url(input) {
  return Buffer.from(input).toString('base64url');
}

function decodeBase64Url(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

function signState(payload) {
  const secret = getEnv('GOOGLE_OAUTH_STATE_SECRET');
  const encoded = encodeBase64Url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyState(token) {
  const secret = getEnv('GOOGLE_OAUTH_STATE_SECRET');
  const [encoded, sig] = String(token || '').split('.');
  if (!encoded || !sig) throw new Error('Invalid OAuth state');
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new Error('OAuth state mismatch');
  const payload = JSON.parse(decodeBase64Url(encoded));
  if (!payload?.uid || !payload?.ts) throw new Error('OAuth state payload missing');
  if (Date.now() - Number(payload.ts) > 15 * 60 * 1000) throw new Error('OAuth state expired');
  return payload;
}

function normalizeReturnTo(returnTo) {
  const origin = getSiteOrigin();
  try {
    const parsed = new URL(returnTo || origin);
    if (parsed.origin !== origin) return origin;
    return `${parsed.origin}${parsed.pathname}`;
  } catch (error) {
    return origin;
  }
}

// ── Collegamento a Google: il browser che lo ha cominciato ──────────────
// Il «state» firmato dice a quale account collegare Google, ma da solo non basta: chi ha
// un account potrebbe preparare il proprio link di consenso e farlo completare a un
// altro, che collegherebbe così il SUO Google all'account di chi ha preparato il link.
// Per questo google-auth-start lascia nel browser che chiede il collegamento un biscotto
// (cookie) con un codice casuale, e nello state firmato mette solo l'impronta di quel
// codice. google-auth-callback accetta il ritorno da Google solo dallo stesso browser,
// e ogni sua risposta toglie il biscotto: ogni link di consenso vale una volta sola.
// Il biscotto vale solo per questo sito (__Host-), non è leggibile dalle pagine
// (HttpOnly) e dura quanto lo state (15 minuti).
const GOOGLE_STATE_COOKIE = '__Host-ff_gstate';
const GOOGLE_STATE_MAX_AGE = 15 * 60;

const sha256Url = value => crypto.createHash('sha256').update(String(value)).digest('base64url');

function googleStateCookie(value, maxAge = GOOGLE_STATE_MAX_AGE) {
  return `${GOOGLE_STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}
const clearGoogleStateCookie = () => googleStateCookie('', 0);

/** un biscotto mandato dal browser, oppure '' */
function readCookie(event, name) {
  const headers = event?.headers || {};
  const raw = [headers.cookie, headers.Cookie, ...(event?.multiValueHeaders?.cookie || [])]
    .filter(value => typeof value === 'string')
    .join(';');
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** il biscotto del browser corrisponde all'impronta firmata nello state? */
function sameBrowser(event, state) {
  const cookie = readCookie(event, GOOGLE_STATE_COOKIE);
  if (!cookie || typeof state?.nh !== 'string' || !state.nh) return false;
  const given = Buffer.from(sha256Url(cookie));
  const expected = Buffer.from(state.nh);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** aggiunge un'intestazione Set-Cookie a una risposta */
function withCookie(response, cookie) {
  return { ...response, headers: { ...(response.headers || {}), 'Set-Cookie': cookie } };
}

module.exports = {
  GOOGLE_STATE_COOKIE,
  sha256Url,
  googleStateCookie,
  clearGoogleStateCookie,
  readCookie,
  sameBrowser,
  withCookie,
  json,
  redirect,
  getEnv,
  getSiteOrigin,
  getBearerToken,
  parseJsonBody,
  signState,
  verifyState,
  normalizeReturnTo
};
