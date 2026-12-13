const { getEnv } = require('./utils');

function getSupabaseUrl() {
  return getEnv('SUPABASE_URL').replace(/\/$/, '');
}

function getServiceRoleKey() {
  return getEnv('SUPABASE_SERVICE_ROLE_KEY');
}

async function serviceRequest(path, { method = 'GET', body = null, headers = {} } = {}) {
  const response = await fetch(`${getSupabaseUrl()}${path}`, {
    method,
    headers: {
      apikey: getServiceRoleKey(),
      Authorization: `Bearer ${getServiceRoleKey()}`,
      'Content-Type': 'application/json',
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) {
    // Il dettaglio resta nei log del server: al browser arriva solo un errore generico
    const text = await response.text();
    console.error(`[supabase] request failed: ${method} ${path.split('?')[0]} → ${response.status} ${text.slice(0, 300)}`);
    throw new Error('Errore database');
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// Come serviceRequest, ma senza errore quando la risposta non è positiva: serve a chi
// deve distinguere i casi (per esempio una tabella che non esiste ancora).
async function serviceFetch(path, { method = 'GET', body = null, headers = {} } = {}) {
  const response = await fetch(`${getSupabaseUrl()}${path}`, {
    method,
    headers: {
      apikey: getServiceRoleKey(),
      Authorization: `Bearer ${getServiceRoleKey()}`,
      'Content-Type': 'application/json',
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  return { status: response.status, ok: response.ok, data, text };
}

// La risposta dell'archivio quando una tabella non esiste (per esempio: la sezione
// alimentazione e allenamento non è stata installata). Vale per serviceFetch e per
// le risposte di coaching-auth.rest, che hanno la stessa forma.
const tableMissing = result => Boolean(result) && result.status === 404
  && ['PGRST205', '42P01'].includes(String(result.data?.code || ''));

async function verifyUser(accessToken) {
  if (!accessToken) throw new Error('Missing access token');
  const response = await fetch(`${getSupabaseUrl()}/auth/v1/user`, {
    method: 'GET',
    headers: {
      apikey: getServiceRoleKey(),
      Authorization: `Bearer ${accessToken}`
    }
  });
  if (!response.ok) {
    console.error(`[supabase] auth failed: ${response.status}`);
    throw new Error('Unauthorized');
  }
  return response.json();
}

async function getGoogleConnection(userId) {
  const rows = await serviceRequest(`/rest/v1/google_calendar_connections?user_id=eq.${encodeURIComponent(userId)}&select=*`);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function upsertGoogleConnection(record) {
  const rows = await serviceRequest('/rest/v1/google_calendar_connections?on_conflict=user_id&select=*', {
    method: 'POST',
    headers: {
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: record
  });
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function patchGoogleConnection(userId, patch) {
  const rows = await serviceRequest(`/rest/v1/google_calendar_connections?user_id=eq.${encodeURIComponent(userId)}&select=*`, {
    method: 'PATCH',
    headers: {
      Prefer: 'return=representation'
    },
    body: patch
  });
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

// ── Eliminazione dell'account ────────────────────────────────────────
// L'id di un utente Supabase è sempre un UUID. Senza un id valido non parte
// nessuna richiesta: un'eliminazione senza il filtro sull'utente non deve
// poter esistere.
const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUserId(value) {
  return typeof value === 'string' && USER_ID_RE.test(value);
}

// Elimina da una tabella SOLO le righe di quell'utente (colonna user_id).
// Con `missingOk` una tabella che non esiste (sezione installata solo in parte) vale
// come «nessuna riga da togliere»; ogni altra risposta negativa resta un errore.
async function deleteUserRows(table, userId, { missingOk = false } = {}) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!/^[a-z_]+$/.test(String(table))) throw new Error('Nome tabella non valido');
  const path = `/rest/v1/${table}?user_id=eq.${encodeURIComponent(userId)}`;
  const options = { method: 'DELETE', headers: { Prefer: 'return=minimal' } };
  if (!missingOk) {
    await serviceRequest(path, options);
    return;
  }
  const result = await serviceFetch(path, options);
  if (tableMissing(result)) return;
  if (!result.ok) {
    // Il dettaglio resta nei log del server: al browser arriva solo un errore generico
    console.error(`[supabase] request failed: DELETE ${path.split('?')[0]} → ${result.status} ${String(result.text || '').slice(0, 300)}`);
    throw new Error('Errore database');
  }
}

// Elimina l'utente di Supabase Auth: email, password e sessioni aperte.
async function deleteAuthUser(userId) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  await serviceRequest(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    body: { should_soft_delete: false }
  });
}

module.exports = {
  serviceFetch,
  tableMissing,
  verifyUser,
  getGoogleConnection,
  upsertGoogleConnection,
  patchGoogleConnection,
  isUserId,
  deleteUserRows,
  deleteAuthUser
};
