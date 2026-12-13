// Logica condivisa da google-sync, google-replay-sync e google-availability:
// prima era copiata identica in tutte e tre le funzioni.
const { getGoogleConnection, upsertGoogleConnection } = require('./supabase');
const {
  decryptRefreshToken,
  refreshGoogleAccessToken,
  ensureCalendar,
  fitflowEventId,
  findLessonEvent,
  insertEvent,
  updateEvent,
  deleteEvent
} = require('./google-calendar');

// Restituisce token di accesso e calendario pronti all'uso,
// oppure null se l'utente non ha collegato Google.
async function getReadyConnection(userId) {
  const connection = await getGoogleConnection(userId);
  if (!connection?.is_connected || !connection?.refresh_token_enc) return null;
  const refreshToken = decryptRefreshToken(connection);
  if (!refreshToken) return null;
  const accessToken = await refreshGoogleAccessToken(refreshToken);
  const calendar = await ensureCalendar(accessToken, connection, userId);
  if (calendar.id !== connection.calendar_id || calendar.summary !== connection.calendar_name) {
    await upsertGoogleConnection({
      user_id: userId,
      calendar_id: calendar.id,
      calendar_name: calendar.summary || 'FitFlow Clienti',
      is_connected: true,
      connected_at: connection.connected_at || new Date().toISOString()
    });
  }
  return { accessToken, calendarId: calendar.id, calendarName: calendar.summary || 'FitFlow Clienti' };
}

// Aggiorna l'evento se esiste ancora su Google, altrimenti lo crea.
// Niente doppioni: se l'app non conosce ancora l'evento (per esempio perché la
// risposta di un invio precedente si è persa) lo si cerca su Google prima di
// crearne uno; e l'evento nuovo ha un codice fisso ricavato dalla lezione, così
// anche due invii contemporanei della stessa lezione non creano due eventi.
async function upsertOneLesson(ready, lesson) {
  if (!lesson?.id || !lesson?.date || !lesson?.time) throw new Error('Lesson payload incompleto');
  const done = event => ({ id: lesson.id, googleEventId: event.id, calendarName: ready.calendarName });
  if (lesson.googleEventId) {
    try {
      return done(await updateEvent(ready.accessToken, ready.calendarId, lesson.googleEventId, lesson));
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
    }
  }
  const existing = await findLessonEvent(ready.accessToken, ready.calendarId, lesson.id);
  if (existing) return done(await updateEvent(ready.accessToken, ready.calendarId, existing.id, lesson));
  const fixedId = fitflowEventId(lesson.id);
  try {
    return done(await insertEvent(ready.accessToken, ready.calendarId, lesson, fixedId));
  } catch (error) {
    // 409: un evento con quel codice c'è già (creato da un invio contemporaneo,
    // oppure eliminato da Google): si aggiorna quello, rimettendolo se serve
    if (error.status !== 409) throw error;
    return done(await updateEvent(ready.accessToken, ready.calendarId, fixedId, lesson, { restore: true }));
  }
}

// Se l'app non conosce l'evento (l'invio della lezione si era perso) lo si
// cerca su Google con il codice della lezione, per non lasciarlo lì.
async function deleteOneLesson(ready, lesson) {
  if (!lesson?.id) return { id: '', deleted: false, calendarName: ready.calendarName };
  let eventId = lesson.googleEventId || '';
  if (!eventId) eventId = (await findLessonEvent(ready.accessToken, ready.calendarId, lesson.id))?.id || '';
  if (!eventId) return { id: lesson.id, deleted: false, calendarName: ready.calendarName };
  await deleteEvent(ready.accessToken, ready.calendarId, eventId);
  return { id: lesson.id, deleted: true, calendarName: ready.calendarName };
}

module.exports = {
  getReadyConnection,
  upsertOneLesson,
  deleteOneLesson
};
