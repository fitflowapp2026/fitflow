// Funzione Netlify (runtime Node 22, vedi netlify.toml)
const { redirect, verifyState, getSiteOrigin, sameBrowser, clearGoogleStateCookie, withCookie } = require('./_lib/utils');
const { getGoogleConnection, upsertGoogleConnection } = require('./_lib/supabase');
const { exchangeCodeForTokens, encryptRefreshToken, decryptRefreshToken, refreshGoogleAccessToken, ensureCalendar } = require('./_lib/google-calendar');

function appendStatus(returnTo, flag, reason = '') {
  const url = new URL(returnTo);
  url.searchParams.set('google', flag);
  if (reason) url.searchParams.set('reason', reason);
  return url.toString();
}

// Ogni risposta toglie il biscotto lasciato da google-auth-start: un link di consenso
// vale una volta sola, comunque sia andata
const answer = location => withCookie(redirect(location), clearGoogleStateCookie());

exports.handler = async function handler(event) {
  const query = event.queryStringParameters || {};
  let fallback;
  try {
    fallback = `${getSiteOrigin()}/app.html`;
  } catch (error) {
    // senza l'indirizzo del sito configurato non si sa dove rimandare
    console.error(error);
    return withCookie({ statusCode: 500, headers: { 'Cache-Control': 'no-store' }, body: 'Collegamento Google non disponibile' }, clearGoogleStateCookie());
  }
  if (query.error) {
    return answer(appendStatus(fallback, 'error', query.error));
  }
  try {
    const state = verifyState(query.state || '');
    const returnTo = state.returnTo || fallback;
    // Il ritorno da Google vale solo nel browser che ha chiesto il collegamento: un link
    // di consenso preparato da un altro account e completato qui non collega nulla
    if (!sameBrowser(event, state)) return answer(appendStatus(returnTo, 'error', 'state_mismatch'));
    if (!query.code) return answer(appendStatus(returnTo, 'error', 'missing_code'));

    const existing = await getGoogleConnection(state.uid);
    const tokenData = await exchangeCodeForTokens(query.code);
    const refreshToken = tokenData.refresh_token || decryptRefreshToken(existing);
    if (!refreshToken) return answer(appendStatus(returnTo, 'error', 'missing_refresh_token'));

    const accessToken = tokenData.access_token || await refreshGoogleAccessToken(refreshToken);
    const calendar = await ensureCalendar(accessToken, existing, state.uid);
    const encrypted = encryptRefreshToken(refreshToken);

    await upsertGoogleConnection({
      user_id: state.uid,
      is_connected: true,
      calendar_id: calendar.id,
      calendar_name: calendar.summary || 'FitFlow Clienti',
      scope: tokenData.scope || existing?.scope || null,
      connected_at: new Date().toISOString(),
      ...encrypted
    });

    return answer(appendStatus(returnTo, 'connected'));
  } catch (error) {
    console.error(error);
    return answer(appendStatus(fallback, 'error', 'callback_failed'));
  }
};
