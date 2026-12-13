const crypto = require('crypto');
const { json, getBearerToken, normalizeReturnTo, sha256Url, googleStateCookie, withCookie } = require('./_lib/utils');
const { verifyUser } = require('./_lib/supabase');
const { buildAuthUrl } = require('./_lib/google-calendar');

exports.handler = async function handler(event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  let user;
  try {
    user = await verifyUser(getBearerToken(event));
  } catch (error) {
    return json(401, { error: 'Unauthorized' });
  }
  try {
    const body = event.body ? JSON.parse(event.body) : {};
    const returnTo = normalizeReturnTo(body.returnTo);
    // Codice casuale che resta in QUESTO browser (biscotto) e la cui impronta va nello
    // state firmato: Google rimanda al callback, che accetta solo lo stesso browser
    // (vedi _lib/utils.js, «Collegamento a Google»)
    const nonce = crypto.randomBytes(32).toString('base64url');
    const url = buildAuthUrl({ uid: user.id, returnTo, nh: sha256Url(nonce) });
    return withCookie(json(200, { url }), googleStateCookie(nonce));
  } catch (error) {
    console.error(error);
    return json(500, { error: 'Collegamento Google non disponibile' });
  }
};
