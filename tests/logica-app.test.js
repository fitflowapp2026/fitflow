// Prova la logica dell'app che non ha bisogno del browser, eseguendo le VERE
// funzioni di app.html (estratte tra i segnaposto "prova:...").
// uso: node tests/logica-app.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = process.argv[2] || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'app.html'), 'utf8');

function extract(name) {
  const start = html.indexOf(`/* prova:${name}:inizio */`);
  const end = html.indexOf(`/* prova:${name}:fine */`);
  assert.ok(start >= 0 && end > start, `segnaposto prova:${name} non trovati in app.html`);
  return html.slice(start, end);
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(`${extract('unione')}\n${extract('telefono')}\nthis.api = { mergeSnapshots, mergeCollection, mergeIdList, mergeSettings, stableStringify, normalizeItalianPhone };`, sandbox);
const { mergeSnapshots, stableStringify, normalizeItalianPhone } = sandbox.api;
vm.runInContext(`${extract('dati-completi')}\nthis.dati = { buildFullExport, emailMatchesAccount, coachingPhotoPlan };`, sandbox);
const { buildFullExport, emailMatchesAccount, coachingPhotoPlan } = sandbox.dati;
sandbox.TextEncoder = TextEncoder;
vm.runInContext(`${extract('archivio-zip')}\nthis.zip = { buildZip, zipCrc32 };`, sandbox);
const { buildZip, zipCrc32 } = sandbox.zip;
// La parte della copia che parla con il server (funzione coaching-access): qui il server è
// finto, ogni prova decide come risponde (vedi `server`).
let server = () => { throw new Error('server finto non impostato'); };
let serverToken = 'login-di-prova';
sandbox.atob = atob;
sandbox.fetch = (url, options) => server(String(url), options || {});
sandbox.__token = () => serverToken;
vm.runInContext(`var GOOGLE_FN_BASE = '/.netlify/functions'; async function getFreshAuthToken() { return __token(); }\n${extract('copia-coaching')}\nthis.copia = { coachingExportEach, fetchCoachingExport, fetchCoachingPhotos, parallel: COACHING_EXPORT_PARALLEL };`, sandbox);
const { coachingExportEach, fetchCoachingExport, fetchCoachingPhotos } = sandbox.copia;
vm.runInContext(`${extract('incasso')}\nthis.incasso = { lessonRevenueValue, planPriceForRevenue, isFreeSessionLesson };`, sandbox);
const { lessonRevenueValue } = sandbox.incasso;
vm.runInContext(`${extract('google-attesa')}\nthis.attesa = { createGooglePendingStore };`, sandbox);
const { createGooglePendingStore } = sandbox.attesa;

const tests = [];
const test = (title, fn) => tests.push([title, fn]);
// Array.from: gli elenchi creati dentro la sandbox vanno riportati in questo contesto per il confronto
const ids = list => Array.from(list, item => item.id).sort();
const plain = value => JSON.parse(JSON.stringify(value));

const base = () => ({
  clients: [{ id: 'c1', firstName: 'Anna', notes: '' }, { id: 'c2', firstName: 'Bruno', notes: '' }, { id: 'c3', firstName: 'Carla', notes: '' }],
  packages: [{ id: 'k1', name: 'Base 12', lessonsTotal: 12 }],
  plans: [{ id: 'p1', clientId: 'c1', packageId: 'k1' }, { id: 'p2', clientId: 'c2', packageId: 'k1' }, { id: 'p3', clientId: 'c3', packageId: 'k1' }],
  lessons: [
    { id: 'l1', clientId: 'c1', planId: 'p1', date: '2026-11-20', time: '10:00', status: 'scheduled' },
    { id: 'l2', clientId: 'c2', planId: 'p2', date: '2026-11-21', time: '11:00', status: 'scheduled' },
    { id: 'l3', clientId: 'c3', planId: 'p3', date: '2026-11-22', time: '12:00', status: 'scheduled' }
  ],
  selectedClientId: 'c1',
  viewDate: '2026-11-01',
  dismissedAlerts: ['payment_c1_unpaid', 'renewal_c2_3'],
  settings: { trainerName: 'Marco', studioName: 'Studio Uno' }
});

test('aggiunte fatte su due dispositivi restano entrambe', () => {
  const local = base(), remote = base();
  local.clients.push({ id: 'cL', firstName: 'Locale' });
  local.lessons.push({ id: 'lL', clientId: 'c1', planId: 'p1', date: '2026-11-25', time: '09:00', status: 'scheduled' });
  remote.clients.push({ id: 'cR', firstName: 'Remoto' });
  remote.lessons.push({ id: 'lR', clientId: 'c2', planId: 'p2', date: '2026-11-26', time: '09:00', status: 'scheduled' });
  const merged = mergeSnapshots(base(), local, remote);
  assert.deepStrictEqual(ids(merged.clients), ['c1', 'c2', 'c3', 'cL', 'cR']);
  assert.deepStrictEqual(ids(merged.lessons), ['l1', 'l2', 'l3', 'lL', 'lR']);
});

test('ciò che è stato eliminato da una parte non ricompare', () => {
  const local = base(), remote = base();
  local.lessons = local.lessons.filter(l => l.id !== 'l1');   // eliminata qui
  remote.lessons = remote.lessons.filter(l => l.id !== 'l2'); // eliminata sull'altro dispositivo
  const merged = mergeSnapshots(base(), local, remote);
  assert.deepStrictEqual(ids(merged.lessons), ['l3']);
});

test('modifiche diverse: vale chi ha modificato; se entrambi, vale questo dispositivo', () => {
  const local = base(), remote = base();
  local.clients[0].notes = 'nota locale';          // c1 cambiato solo qui
  remote.clients[1].notes = 'nota remota';         // c2 cambiato solo sull'altro
  local.lessons[2].time = '13:00';                 // l3 cambiata da entrambi
  remote.lessons[2].status = 'cancelled';
  const merged = mergeSnapshots(base(), local, remote);
  assert.strictEqual(merged.clients.find(c => c.id === 'c1').notes, 'nota locale');
  assert.strictEqual(merged.clients.find(c => c.id === 'c2').notes, 'nota remota');
  assert.strictEqual(merged.lessons.find(l => l.id === 'l3').time, '13:00');
  // (un "fatta" messo in automatico non è una modifica: vedi le prove più sotto)
});

test('un elemento eliminato altrove ma modificato qui viene tenuto', () => {
  const local = base(), remote = base();
  local.clients[2].notes = 'lavoro in corso';
  remote.clients = remote.clients.filter(c => c.id !== 'c3');
  const merged = mergeSnapshots(base(), local, remote);
  assert.ok(merged.clients.some(c => c.id === 'c3'), 'il lavoro fatto qui non si perde');
});

test('cliente eliminato altrove: spariscono anche piani e lezioni, comprese quelle nuove', () => {
  const local = base(), remote = base();
  local.lessons.push({ id: 'lNew', clientId: 'c2', planId: 'p2', date: '2026-11-28', time: '10:00', status: 'scheduled' });
  remote.clients = remote.clients.filter(c => c.id !== 'c2');
  remote.plans = remote.plans.filter(p => p.clientId !== 'c2');
  remote.lessons = remote.lessons.filter(l => l.clientId !== 'c2');
  const merged = mergeSnapshots(base(), local, remote);
  assert.ok(!merged.clients.some(c => c.id === 'c2'));
  assert.ok(!merged.plans.some(p => p.clientId === 'c2'));
  assert.ok(!merged.lessons.some(l => l.clientId === 'c2'), 'nessuna lezione senza cliente');
});

test("l'ordine dei campi non conta come modifica (il database li riordina)", () => {
  const local = base(), remote = base();
  remote.clients = remote.clients.map(c => ({ notes: c.notes, firstName: c.firstName, id: c.id }));
  remote.clients[0].firstName = 'Anna Maria';
  const merged = mergeSnapshots(base(), local, remote);
  assert.strictEqual(merged.clients.find(c => c.id === 'c1').firstName, 'Anna Maria', 'invariato qui → vale la versione del cloud');
  assert.strictEqual(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), stableStringify({ a: [2, { c: 4, d: 3 }], b: 1 }));
});

test('senza versione di partenza non si perde nulla (unione semplice)', () => {
  const local = base(), remote = base();
  local.clients = local.clients.filter(c => c.id !== 'c3');
  local.plans = local.plans.filter(p => p.clientId !== 'c3');
  local.lessons = local.lessons.filter(l => l.clientId !== 'c3');
  local.clients[0].notes = 'locale';
  remote.clients[0].notes = 'remoto';
  remote.clients.push({ id: 'cR', firstName: 'Remoto' });
  const merged = mergeSnapshots(null, local, remote);
  assert.deepStrictEqual(ids(merged.clients), ['c1', 'c2', 'c3', 'cR']);
  assert.strictEqual(merged.clients.find(c => c.id === 'c1').notes, 'locale');
});

test('avvisi chiusi e impostazioni si uniscono campo per campo', () => {
  const local = base(), remote = base();
  local.dismissedAlerts = ['payment_c1_unpaid', 'followup_c3_x'];   // tolto renewal_c2_3, aggiunto followup
  remote.dismissedAlerts = ['payment_c1_unpaid', 'renewal_c2_3', 'check_c1_12'];
  local.settings.studioName = 'Studio Due';
  remote.settings.trainerName = 'Marco R.';
  remote.settings.waTemplate = 'Ciao {nome}';
  const merged = mergeSnapshots(base(), local, remote);
  assert.deepStrictEqual(plain(merged.dismissedAlerts).sort(), ['check_c1_12', 'followup_c3_x', 'payment_c1_unpaid']);
  assert.deepStrictEqual(plain(merged.settings), { trainerName: 'Marco R.', studioName: 'Studio Due', waTemplate: 'Ciao {nome}' });
  assert.strictEqual(merged.selectedClientId, 'c1');
});

test('dati mancanti o vuoti non fanno cadere l\'unione', () => {
  const merged = mergeSnapshots(null, {}, {});
  assert.deepStrictEqual(plain(merged.clients), []);
  assert.deepStrictEqual(plain(merged.lessons), []);
  const onlyRemote = mergeSnapshots(null, { clients: [] }, base());
  assert.strictEqual(onlyRemote.clients.length, 3);
});

test('link del portale rigenerato altrove: resta quello nuovo anche se qui il cliente è stato modificato', () => {
  const withTokens = () => {
    const data = base();
    data.clients.forEach((client, index) => { client.shareToken = 'codice-vecchio-' + (index + 1); });
    return data;
  };
  const tokenOf = (merged, id) => merged.clients.find(client => client.id === id).shareToken;

  // c1: "Nuovo link" sull'altro dispositivo, nel frattempo qui è cambiata una nota.
  // Senza questa regola varrebbe tutta la versione di qui, con il link vecchio di nuovo attivo.
  let local = withTokens(), remote = withTokens();
  local.clients[0].notes = 'nota scritta qui';
  remote.clients[0].shareToken = 'codice-nuovo-altrove';
  let merged = mergeSnapshots(withTokens(), local, remote);
  assert.strictEqual(tokenOf(merged, 'c1'), 'codice-nuovo-altrove', 'il link disattivato altrove non torna a funzionare');
  assert.strictEqual(merged.clients.find(client => client.id === 'c1').notes, 'nota scritta qui', 'la modifica fatta qui resta');
  assert.strictEqual(local.clients[0].shareToken, 'codice-vecchio-1', "i dati di partenza non vengono toccati dall'unione");
  assert.strictEqual(tokenOf(merged, 'c2'), 'codice-vecchio-2', 'gli altri clienti restano come sono');

  // "Nuovo link" fatto qui, altrove è cambiata una nota: vale il link nuovo di qui
  local = withTokens(); remote = withTokens();
  local.clients[1].shareToken = 'codice-nuovo-qui';
  remote.clients[1].notes = 'nota scritta altrove';
  merged = mergeSnapshots(withTokens(), local, remote);
  assert.strictEqual(tokenOf(merged, 'c2'), 'codice-nuovo-qui');

  // "Nuovo link" su entrambi i dispositivi: vale questo dispositivo
  local = withTokens(); remote = withTokens();
  local.clients[2].shareToken = 'codice-nuovo-qui';
  remote.clients[2].shareToken = 'codice-nuovo-altrove';
  merged = mergeSnapshots(withTokens(), local, remote);
  assert.strictEqual(tokenOf(merged, 'c3'), 'codice-nuovo-qui');

  // Nessuno ha toccato il link: nulla cambia. Senza versione di partenza la regola non si applica.
  local = withTokens(); remote = withTokens();
  local.clients[0].notes = 'solo una nota';
  assert.strictEqual(tokenOf(mergeSnapshots(withTokens(), local, remote), 'c1'), 'codice-vecchio-1');
  remote.clients[0].shareToken = 'codice-nuovo-altrove';
  assert.strictEqual(tokenOf(mergeSnapshots(null, local, remote), 'c1'), 'codice-vecchio-1', 'senza versione di partenza vale questo dispositivo, come per ogni altro campo');
});

test('lezione eliminata altrove e segnata "fatta" in automatico qui: non ricompare', () => {
  // Il caso del 13/12/2026: un dispositivo rimasto indietro segna da solo "fatte"
  // le lezioni passate; nel frattempo sull'altro dispositivo erano state eliminate.
  const local = base(), remote = base();
  local.lessons[0].status = 'done';                          // l1: solo il "fatta" automatico
  local.lessons[1].status = 'done';                          // l2: idem
  remote.lessons = remote.lessons.filter(l => l.id !== 'l1' && l.id !== 'l2');
  const merged = mergeSnapshots(base(), local, remote);
  assert.deepStrictEqual(ids(merged.lessons), ['l3'], 'le lezioni eliminate restano eliminate');
});

test('lezione spostata o annullata altrove e segnata "fatta" in automatico qui: vale la modifica di altrove', () => {
  const local = base(), remote = base();
  local.lessons[0].status = 'done';                          // l1: "fatta" automatico qui
  remote.lessons[0].date = '2026-11-27';                     // l1: spostata sull'altro dispositivo
  local.lessons[1].status = 'done';                          // l2: "fatta" automatico qui
  remote.lessons[1].status = 'cancelled';                    // l2: annullata sull'altro dispositivo
  const merged = mergeSnapshots(base(), local, remote);
  assert.strictEqual(merged.lessons.find(l => l.id === 'l1').date, '2026-11-27', 'resta la data nuova');
  assert.strictEqual(merged.lessons.find(l => l.id === 'l2').status, 'cancelled', 'resta annullata');
});

test('"fatta" in automatico qui e nessuna modifica altrove: resta fatta', () => {
  const local = base(), remote = base();
  local.lessons[0].status = 'done';
  const merged = mergeSnapshots(base(), local, remote);
  assert.strictEqual(merged.lessons.find(l => l.id === 'l1').status, 'done');
});

test('lezione eliminata altrove ma modificata davvero qui (nota, orario): viene tenuta', () => {
  const local = base(), remote = base();
  local.lessons[0].status = 'done';
  local.lessons[0].note = 'scritta qui';                     // oltre al "fatta" c'è una modifica vera
  remote.lessons = remote.lessons.filter(l => l.id !== 'l1');
  const merged = mergeSnapshots(base(), local, remote);
  assert.ok(merged.lessons.some(l => l.id === 'l1'), 'il lavoro fatto qui non si perde');
});

// ── Incasso del mese ──
const pacchetto4 = { id: 'k4', name: 'MENSILE (1 x week)', lessonsTotal: 4, totalPrice: 420 };
const lezioniFatte = n => Array.from({ length: n }, (_, i) => ({ id: 'x' + i, planId: 'pX', clientId: 'cX', date: `2026-12-0${i + 1}`, time: '10:00', status: 'done' }));

test('incasso: ogni lezione vale prezzo ÷ lezioni del pacchetto', () => {
  const plan = { id: 'pX', clientId: 'cX', packageId: 'k4', totalPrice: 420, bonusLessons: 0 };
  const lessons = lezioniFatte(4);
  const total = lessons.reduce((sum, l) => sum + lessonRevenueValue(l, plan, pacchetto4, {}, lessons, true), 0);
  assert.strictEqual(total, 420);
  assert.strictEqual(lessonRevenueValue({ ...lessons[0], status: 'scheduled' }, plan, pacchetto4, {}, lessons, true), 0, 'una lezione non fatta non entra');
});

test('incasso: le lezioni bonus non fanno rendere il pacchetto più del suo prezzo', () => {
  // 4 lezioni a 420 € con 2 bonus: prima risultavano 630 €
  const plan = { id: 'pX', clientId: 'cX', packageId: 'k4', totalPrice: 420, bonusLessons: 2 };
  const lessons = lezioniFatte(6);
  const values = lessons.map(l => lessonRevenueValue(l, plan, pacchetto4, {}, lessons, true));
  assert.deepStrictEqual(values, [105, 105, 105, 105, 0, 0], 'contano le prime 4 in ordine di data');
  // l'ordine della lista non conta, conta la data
  const shuffled = [lessons[5], lessons[2], lessons[0], lessons[4], lessons[1], lessons[3]];
  assert.strictEqual(lessonRevenueValue(lessons[5], plan, pacchetto4, {}, shuffled, true), 0);
  assert.strictEqual(lessonRevenueValue(lessons[0], plan, pacchetto4, {}, shuffled, true), 105);
});

test('incasso: il prezzo del cliente vale solo per il suo pacchetto attivo', () => {
  const pack99 = { id: 'k99', name: 'PACK 99', lessonsTotal: 3, totalPrice: 0 };
  const oldPlan = { id: 'pOld', clientId: 'cX', packageId: 'k99', totalPrice: 0 };
  const client = { id: 'cX', packagePrice: 1200, activePlanId: 'pNew' };
  const lesson = { id: 'y1', planId: 'pOld', clientId: 'cX', date: '2026-10-01', time: '10:00', status: 'done' };
  assert.strictEqual(lessonRevenueValue(lesson, oldPlan, pack99, client, [lesson], false), 0, 'prima valeva 1200 ÷ 3 = 400 €');
  assert.strictEqual(lessonRevenueValue(lesson, oldPlan, pack99, client, [lesson], true), 400, 'pacchetto attivo senza prezzo proprio: vale il prezzo del cliente');
  assert.strictEqual(lessonRevenueValue(lesson, { ...oldPlan, totalPrice: 99 }, pack99, client, [lesson], false), 33, 'il prezzo salvato sul pacchetto vale sempre');
});

test('incasso: le free session valgono 0 anche se la lezione non è segnata come free session', () => {
  const freePkg = { id: 'kF', name: 'FREE SESSION', lessonsTotal: 1, totalPrice: 0 };
  const plan = { id: 'pF', clientId: 'cX', packageId: 'kF', totalPrice: 0 };
  const client = { id: 'cX', packagePrice: 70, activePlanId: 'pF' };
  const lesson = { id: 'z1', planId: 'pF', clientId: 'cX', date: '2026-04-01', time: '10:00', status: 'done', lessonType: 'personal' };
  assert.strictEqual(lessonRevenueValue(lesson, plan, freePkg, client, [lesson], true), 0);
  const personal = { id: 'pP', clientId: 'cX', packageId: 'k4', totalPrice: 420 };
  assert.strictEqual(lessonRevenueValue({ ...lesson, planId: 'pP', lessonType: 'free_session' }, personal, pacchetto4, client, [], true), 0);
});

test('unione: il collegamento a Google di una lezione non si perde', () => {
  // Telefono: la lezione è appena arrivata su Google (codice evento salvato).
  // Computer: nel frattempo ha cambiato l'orario della stessa lezione, senza codice evento.
  const local = base(), remote = base();
  local.lessons[0].time = '18:00';                       // modifica qui, senza codice evento
  remote.lessons[0].googleEventId = 'ev-l1';             // arrivata su Google dall'altro dispositivo
  const merged = mergeSnapshots(base(), local, remote);
  const l1 = merged.lessons.find(l => l.id === 'l1');
  assert.strictEqual(l1.time, '18:00', 'resta la modifica fatta qui');
  assert.strictEqual(l1.googleEventId, 'ev-l1', 'e resta il collegamento a Google');
  assert.ok(!('googleEventId' in local.lessons[0]), "i dati di partenza non vengono toccati dall'unione");
  // Al contrario: codice evento qui, modifica altrove
  const local2 = base(), remote2 = base();
  local2.lessons[1].googleEventId = 'ev-l2';
  remote2.lessons[1].time = '12:00';
  const merged2 = mergeSnapshots(base(), local2, remote2);
  assert.strictEqual(merged2.lessons.find(l => l.id === 'l2').googleEventId, 'ev-l2');
});

test('lezioni da inviare a Google: annotate prima, tolte solo a invio riuscito', () => {
  const memory = new Map();
  const storage = { getItem: k => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)), removeItem: k => memory.delete(k) };
  let user = 'u1';
  const store = createGooglePendingStore(storage, () => (user ? 'chiave:' + user : ''));

  const t1 = store.mark('l1', { create: true });
  assert.strictEqual(store.count(), 1);
  // L'app viene chiusa a metà invio: alla riapertura l'annotazione c'è ancora
  const reopened = createGooglePendingStore(storage, () => 'chiave:u1');
  assert.strictEqual(reopened.get('l1').create, true);

  // Nuova modifica della stessa lezione mentre il primo invio era in corso:
  // il primo invio riuscito non cancella l'annotazione più recente
  const t2 = store.mark('l1');
  store.clear('l1', t1);
  assert.strictEqual(store.count(), 1, 'resta da inviare la modifica più recente');
  assert.strictEqual(store.get('l1').create, true, '"può creare" resta finché non arriva a Google');
  store.clear('l1', t2);
  assert.strictEqual(store.count(), 0);
  assert.ok(!memory.has('chiave:u1'), 'lista vuota: niente lasciato nel dispositivo');

  // Eliminazione: si ricorda il codice evento
  store.mark('l2', { action: 'delete', eventId: 'ev2' });
  assert.deepStrictEqual(Array.from(store.list(), e => [e.id, e.action, e.eventId]), [['l2', 'delete', 'ev2']]);
  store.clearAll();
  assert.strictEqual(store.count(), 0);

  // Senza account non si annota niente; dati rovinati non fanno cadere l'app
  user = '';
  assert.strictEqual(store.mark('l3'), '');
  user = 'u1';
  memory.set('chiave:u1', 'non è json');
  assert.strictEqual(store.count(), 0);
  store.mark('l4');
  assert.strictEqual(store.count(), 1);
});

test('numeri di telefono: prefisso +39 sempre corretto', () => {
  assert.strictEqual(normalizeItalianPhone('333 1234567'), '393331234567');
  assert.strictEqual(normalizeItalianPhone('3921234567'), '393921234567', 'cellulare che inizia per 39x');
  assert.strictEqual(normalizeItalianPhone('+39 333 123 4567'), '393331234567');
  assert.strictEqual(normalizeItalianPhone('0039 333 1234567'), '393331234567');
  assert.strictEqual(normalizeItalianPhone('393331234567'), '393331234567', 'prefisso già presente, senza +');
  assert.strictEqual(normalizeItalianPhone('+44 7700 900123'), '447700900123', 'numero estero lasciato com\'è');
});

test('copia completa dei dati: clienti, piani, lezioni, pacchetti, impostazioni e tutti i messaggi', () => {
  const messages = [
    { id: 'm1', user_id: 'u1', client_id: 'c1', client_token: 'tok1', sender: 'client', text: 'Ciao', type: 'message', read: true, created_at: '2026-11-01T10:00:00Z' },
    { id: 'm2', user_id: 'u1', client_id: 'c1', client_token: 'tok1', sender: 'trainer', text: 'A domani', type: 'message', read: false, created_at: '2026-11-01T10:05:00Z' },
    { id: 'm3', user_id: 'u1', client_id: 'eliminato', client_token: 'tok9', sender: 'client', text: 'Vecchio messaggio', type: 'message', read: true, created_at: '2026-10-01T09:00:00Z' }
  ];
  const file = plain(buildFullExport({
    snapshot: base(),
    messages,
    account: { id: 'u1', email: 'trainer@test', created_at: '2026-01-01T00:00:00Z' },
    google: { connected: true, calendarName: 'FitFlow Clienti', googleEmail: 'trainer@gmail.test', lastError: 'x' },
    exportedAt: '2026-11-13T08:00:00.000Z'
  }));
  assert.deepStrictEqual(file.clients, base().clients);
  assert.deepStrictEqual(file.plans, base().plans);
  assert.deepStrictEqual(file.lessons, base().lessons);
  assert.deepStrictEqual(file.packages, base().packages);
  assert.deepStrictEqual(file.settings, base().settings);
  assert.deepStrictEqual(file.dismissedAlerts, base().dismissedAlerts);
  assert.strictEqual(file.messages.length, 3, 'tutti i messaggi, anche quelli di un cliente non più presente');
  assert.deepStrictEqual(file.messages.map(m => m.text), ['Ciao', 'A domani', 'Vecchio messaggio']);
  assert.deepStrictEqual(file.messages.map(m => m.clientName), ['Anna', 'Anna', ''], 'ogni messaggio riporta il nome del cliente');
  assert.strictEqual(file.messages[0].sender, 'client', 'i campi originali del messaggio restano');
  assert.deepStrictEqual(file.account, { email: 'trainer@test', userId: 'u1', createdAt: '2026-01-01T00:00:00Z' });
  assert.deepStrictEqual(file.googleCalendar, { connected: true, calendarName: 'FitFlow Clienti', googleEmail: 'trainer@gmail.test' });
  assert.strictEqual(file.exportedAt, '2026-11-13T08:00:00.000Z');
  // Stesse voci del backup: il file si può anche reimportare con "Importa"
  for (const key of ['clients', 'packages', 'plans', 'lessons']) assert.ok(Array.isArray(file[key]), key);
});

test('copia completa dei dati: dati mancanti non la fanno cadere', () => {
  const file = plain(buildFullExport({ snapshot: {}, messages: null, account: null, google: null, exportedAt: 'x' }));
  assert.deepStrictEqual([file.clients, file.plans, file.lessons, file.packages, file.messages, file.dismissedAlerts], [[], [], [], [], [], []]);
  assert.deepStrictEqual(file.settings, {});
  assert.deepStrictEqual(file.account, { email: '', userId: '', createdAt: '' });
  assert.strictEqual(file.googleCalendar.connected, false);
});

// ── Sezione Alimentazione e allenamento nella copia completa ─────────
const coachingData = () => ({
  docs: [
    { doc: 'base', data: { state: { foods: [{ id: 'riso' }] } }, updatedAt: '2026-11-30T10:00:00Z' },
    { doc: 'client:c1', data: { client: { id: 'c1' }, published: [{ id: 'nutrition:c1' }], checkins: [{ id: 'k0', clientId: 'c1', date: '2026-10-01', weight: 62 }] } },
    { doc: 'log:c1', data: { dailyLogs: [{ id: 'c1:2026-11-29', weight: 61 }], checkins: [
      { id: 'k1', clientId: 'c1', date: '2026-11-15', byClient: true, photos: { fronte: 'fotoaaaa1', lato: 'fotoaaaa2', retro: 'fotoaaaa3' } },
      { id: 'k2', clientId: 'c1', date: '2026-11-29', byClient: true, photos: { fronte: 'fotobbbb1' } },
      { id: 'k3', clientId: 'c1', date: '2026-11-29', byClient: true, photos: { fronte: 'fotobbbb9' } }
    ] } },
    { doc: 'log:eliminato', data: { checkins: [{ id: 'k9', clientId: 'eliminato', date: '2026-09-01', photos: { fronte: 'fotozzzz1' } }] } }
  ],
  access: [{ clientId: 'c1', mustChange: false, createdAt: '2026-11-01T09:00:00Z', lastLoginAt: null, locked: false }],
  consents: [{ clientId: 'c1', version: '2026-12-01', givenAt: '2026-11-02T08:00:00Z', withdrawnAt: null, current: true, history: [{ event: 'dato', version: '2026-12-01', at: '2026-11-02T08:00:00Z' }] }],
  photos: [
    { path: 'c1/fotoaaaa1-full', size: 45000, type: 'image/webp' },
    { path: 'c1/fotoaaaa1-thumb', size: 5000, type: 'image/webp' },
    { path: 'c1/fotoaaaa2-full', size: 45000, type: 'image/jpeg' },
    { path: 'c1/fotobbbb1-full', size: 45000, type: 'image/webp' },
    { path: 'c1/fotobbbb9-full', size: 45000, type: 'image/webp' },
    { path: 'c1/orfana000-full', size: 45000, type: 'image/webp' },
    { path: 'eliminato/fotozzzz1-full', size: 45000, type: 'image/webp' },
    { path: 'senza-cartella-full', size: 1, type: 'image/webp' },
    null
  ]
});

test('copia completa dei dati: le foto dei check-in hanno un nome leggibile, cliente / data e posa', () => {
  const plan = plain(coachingPhotoPlan(coachingData(), base().clients));
  assert.deepStrictEqual(plan.map(photo => [photo.path, photo.file]), [
    ['c1/fotoaaaa1-full', 'foto-check-in/Anna (c1)/2026-11-15 fronte.webp'],
    ['c1/fotoaaaa2-full', 'foto-check-in/Anna (c1)/2026-11-15 lato.jpg'],
    ['c1/fotobbbb1-full', 'foto-check-in/Anna (c1)/2026-11-29 fronte.webp'],
    ['c1/fotobbbb9-full', 'foto-check-in/Anna (c1)/2026-11-29 fronte (2).webp'],
    ['c1/orfana000-full', 'foto-check-in/Anna (c1)/senza-check-in/orfana000.webp'],
    ['eliminato/fotozzzz1-full', 'foto-check-in/(eliminato)/2026-09-01 fronte.webp']
  ], 'niente miniature; stesso giorno e stessa posa non si sovrascrivono; una foto senza check-in non va persa');
  assert.deepStrictEqual(plan[0], { path: 'c1/fotoaaaa1-full', file: 'foto-check-in/Anna (c1)/2026-11-15 fronte.webp', clientId: 'c1', clientName: 'Anna', date: '2026-11-15', slot: 'fronte' });
  assert.strictEqual(new Set(plan.map(photo => photo.file)).size, plan.length, 'nessun nome doppio');
});

test('copia completa dei dati: nomi di clienti e pose non possono uscire dalla cartella delle foto', () => {
  const data = {
    docs: [{ doc: 'log:c1', data: { checkins: [{ clientId: 'c1', date: '2026-11-15', photos: { '../../fuori': 'fotoaaaa1' } }, { clientId: 'c1', date: '../../../etc', photos: { lato: 'fotoaaaa2' } }] } }],
    photos: [{ path: 'c1/fotoaaaa1-full', type: 'image/webp' }, { path: 'c1/fotoaaaa2-full', type: 'image/webp' }]
  };
  const plan = plain(coachingPhotoPlan(data, [{ id: 'c1', name: '..\\..//Mario: <Rossi>?' }]));
  for (const photo of plan) {
    assert.ok(photo.file.startsWith('foto-check-in/'), photo.file);
    assert.ok(!photo.file.split('/').includes('..') && !/[\\:*?"<>|]/.test(photo.file), 'nome non sicuro: ' + photo.file);
    assert.strictEqual(photo.file.split('/').length, photo.file.includes('senza-check-in') ? 4 : 3, 'profondità prevista: ' + photo.file);
  }
  assert.strictEqual(plan[1].file, 'foto-check-in/.. .. Mario Rossi (c1)/senza-check-in/fotoaaaa2.webp', 'una data non valida non diventa un nome di file');
  assert.deepStrictEqual(plain(coachingPhotoPlan(null, null)), []);
  assert.deepStrictEqual(plain(coachingPhotoPlan({ docs: 'x', photos: [{ path: 42 }, { path: '/x-full' }] }, [])), []);
});

test('copia completa dei dati: chi usa la sezione Alimentazione e allenamento trova anche quei dati', () => {
  const coaching = coachingData();
  coaching.photos = plain(coachingPhotoPlan(coaching, base().clients)).map(({ path, ...photo }) => photo);
  const file = plain(buildFullExport({ snapshot: base(), messages: [], account: { id: 'u1', email: 'trainer@test' }, google: null, exportedAt: 'x', coaching }));
  assert.deepStrictEqual(file.coaching.docs.map(doc => doc.doc), ['base', 'client:c1', 'log:c1', 'log:eliminato']);
  assert.strictEqual(file.coaching.docs[2].data.dailyLogs[0].weight, 61, 'i documenti per intero');
  assert.deepStrictEqual(file.coaching.clientAccess, [{ clientId: 'c1', mustChange: false, createdAt: '2026-11-01T09:00:00Z', lastLoginAt: null, locked: false, clientName: 'Anna' }]);
  assert.deepStrictEqual(file.coaching.clientConsents.map(c => [c.clientName, c.givenAt, c.current, c.history.length]), [['Anna', '2026-11-02T08:00:00Z', true, 1]], 'la prova del consenso di ogni cliente');
  assert.strictEqual(file.coaching.photos.length, 6);
  assert.ok(file.coaching.photos.every(photo => photo.file.startsWith('foto-check-in/') && !('path' in photo)));
  assert.ok(file.coaching.description.includes('foto-check-in'));
  assert.deepStrictEqual(file.clients, base().clients, 'il resto della copia non cambia');
  // chi non usa la sezione riceve lo stesso file di sempre
  for (const none of [undefined, null]) {
    const plainFile = plain(buildFullExport({ snapshot: base(), messages: [], account: null, google: null, exportedAt: 'x', coaching: none }));
    assert.ok(!('coaching' in plainFile), 'nessuna voce in più senza la sezione');
  }
});

test('copia completa dei dati: una foto di cui c\'è solo la miniatura entra nella copia, con «(miniatura)» nel nome', () => {
  const data = coachingData();
  // il «retro» del check-in del 15/11: la versione grande non è mai arrivata, la miniatura sì
  data.photos.push({ path: 'c1/fotoaaaa3-thumb', size: 5000, type: 'image/webp' });
  // una miniatura rimasta senza check-in, e una che nell'elenco viene PRIMA della sua versione grande
  data.photos.push({ path: 'c1/orfana111-thumb', size: 4000, type: 'image/jpeg' });
  data.photos.unshift({ path: 'c1/fotobbbb1-thumb', size: 5000, type: 'image/webp' });
  const before = plain(coachingPhotoPlan(coachingData(), base().clients));
  const plan = plain(coachingPhotoPlan(data, base().clients));
  assert.deepStrictEqual(plan.filter(photo => photo.thumbnail), [
    { path: 'c1/fotoaaaa3-thumb', file: 'foto-check-in/Anna (c1)/2026-11-15 retro (miniatura).webp', clientId: 'c1', clientName: 'Anna', date: '2026-11-15', slot: 'retro', thumbnail: true },
    { path: 'c1/orfana111-thumb', file: 'foto-check-in/Anna (c1)/senza-check-in/orfana111 (miniatura).jpg', clientId: 'c1', clientName: 'Anna', date: '', slot: '', thumbnail: true }
  ], 'le due foto che esistono solo in piccolo non vengono saltate');
  assert.deepStrictEqual(plan.filter(photo => !photo.thumbnail), before, 'le foto a grandezza piena restano quelle di prima, senza segni in più');
  assert.strictEqual(plan.length, before.length + 2, 'e vengono contate');
  assert.ok(!plan.some(photo => photo.path === 'c1/fotoaaaa1-thumb' || photo.path === 'c1/fotobbbb1-thumb'), 'la miniatura di una foto che c\'è anche in grande non serve');
  assert.strictEqual(new Set(plan.map(photo => photo.file)).size, plan.length, 'nessun nome doppio');
  // due miniature con lo stesso giorno e la stessa posa non si sovrascrivono
  const twins = plain(coachingPhotoPlan({
    docs: [{ doc: 'log:c1', data: { checkins: [{ clientId: 'c1', date: '2026-11-15', photos: { lato: 'gemella01' } }, { clientId: 'c1', date: '2026-11-15', photos: { lato: 'gemella02' } }] } }],
    photos: [{ path: 'c1/gemella01-thumb', type: 'image/webp' }, { path: 'c1/gemella02-thumb', type: 'image/webp' }]
  }, base().clients));
  assert.deepStrictEqual(twins.map(photo => photo.file), ['foto-check-in/Anna (c1)/2026-11-15 lato (miniatura).webp', 'foto-check-in/Anna (c1)/2026-11-15 lato (miniatura) (2).webp']);
  // nel file dei dati la foto piccola è riconoscibile, e la descrizione dice che cosa vuol dire
  data.photos = plan.map(({ path, ...photo }) => photo);
  const file = plain(buildFullExport({ snapshot: base(), messages: [], account: null, google: null, exportedAt: 'x', coaching: data }));
  assert.deepStrictEqual(file.coaching.photos.filter(photo => photo.thumbnail).map(photo => photo.file), plan.filter(photo => photo.thumbnail).map(photo => photo.file));
  assert.ok(file.coaching.description.includes('(miniatura)'));
});

// ── La copia chiede documenti e foto al server ───────────────────────
const flush = () => new Promise(resolve => setImmediate(resolve));
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const photoBytes = text => ({ type: 'image/webp', data: Buffer.from(text).toString('base64') });

test('copia completa dei dati: al primo errore non parte nessun\'altra richiesta, e si aspettano quelle in corso', async () => {
  assert.strictEqual(sandbox.copia.parallel, 4);
  const started = [];
  const gates = new Map();
  const handle = item => new Promise((resolve, reject) => { started.push(item); gates.set(item, { resolve, reject }); });
  let settled = null;
  const run = coachingExportEach(Array.from({ length: 40 }, (_, i) => i), handle).then(() => { settled = 'finita'; }, error => { settled = error; });
  await flush();
  assert.deepStrictEqual(started, [0, 1, 2, 3], 'quattro richieste per volta');
  gates.get(0).resolve();
  await flush();
  assert.deepStrictEqual(started, [0, 1, 2, 3, 4], 'finita una, parte la successiva');
  gates.get(1).reject(new Error('HTTP 500'));
  await flush();
  assert.strictEqual(settled, null, 'l\'errore non viene segnalato finché altre richieste sono in corso');
  assert.deepStrictEqual(started, [0, 1, 2, 3, 4], 'dopo l\'errore non parte nessun\'altra richiesta');
  gates.get(2).resolve();
  gates.get(3).reject(new Error('un secondo errore'));
  await flush();
  assert.strictEqual(settled, null, 'ne resta ancora una in corso');
  gates.get(4).resolve();
  await run;
  assert.strictEqual(settled && settled.message, 'HTTP 500', 'vale il primo errore');
  await flush();
  assert.deepStrictEqual(started, [0, 1, 2, 3, 4], 'delle 40 richieste ne sono partite 5: le altre 35 mai');

  // senza errori si arriva in fondo, ogni elemento una volta sola e mai più di quattro insieme
  let running = 0, most = 0;
  const seen = [];
  await coachingExportEach(Array.from({ length: 23 }, (_, i) => i), async item => {
    running += 1; most = Math.max(most, running);
    await flush();
    seen.push(item); running -= 1;
  });
  assert.deepStrictEqual(seen.slice().sort((a, b) => a - b), Array.from({ length: 23 }, (_, i) => i));
  assert.strictEqual(most, 4);
  await coachingExportEach([], () => { throw new Error('non deve essere chiamata'); });
  // un errore che non è un oggetto (o è vuoto) ferma comunque tutto
  await assert.rejects(coachingExportEach([1, 2, 3], async () => { throw undefined; }), error => error === undefined);
});

test('copia completa dei dati: una foto si ritenta una volta se il server o la rete sbagliano; solo un vero 404 la dà per mancante', async () => {
  // per ogni foto, le risposte del server una dopo l'altra
  const script = {
    'c1/buona-full': [() => answer(200, photoBytes('foto buona'))],
    'c1/sparita-full': [() => answer(404, { error: 'Foto non trovata' })],
    'c1/server-full': [() => answer(500, { error: 'Errore del server' }), () => answer(200, photoBytes('al secondo colpo'))],
    'c1/rete-full': [() => { throw new TypeError('Failed to fetch'); }, () => answer(200, photoBytes('dopo la rete'))],
    'c1/lenta-full': [() => answer(504, null), () => answer(404, { error: 'Foto non trovata' })],
    'c1/vuota-full': [() => answer(200, { type: 'image/webp', data: '' })]
  };
  const requests = [];
  server = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, method: options.method, auth: options.headers.Authorization, action: body.action, path: body.path });
    const next = script[body.path].shift();
    assert.ok(next, 'richiesta in più per ' + body.path);
    return next();
  };
  const plan = Object.keys(script).map((path, i) => ({ path, file: `foto-${i}.webp` }));
  const progress = [];
  const files = Array.from(await fetchCoachingPhotos(plan, done => progress.push(done)));
  assert.deepStrictEqual(files.map(file => [file.name, Buffer.from(file.bytes).toString()]), [
    ['foto-0.webp', 'foto buona'], ['foto-2.webp', 'al secondo colpo'], ['foto-3.webp', 'dopo la rete'], ['foto-5.webp', '']
  ]);
  assert.deepStrictEqual(plan.map(item => item.missing === true), [false, true, false, false, true, false], 'mancanti solo quelle per cui il server ha risposto «non esiste»');
  assert.deepStrictEqual(progress, [1, 2, 3, 4, 5, 6], 'l\'avanzamento conta ogni foto una volta');
  const count = path => requests.filter(request => request.path === path).length;
  assert.deepStrictEqual(Object.keys({ ...script }).map(count), [1, 1, 2, 2, 2, 1], 'una seconda richiesta solo dopo un errore del server o della rete');
  assert.ok(requests.every(request => request.url === '/.netlify/functions/coaching-access' && request.method === 'POST' && request.auth === 'Bearer login-di-prova' && request.action === 'export_photo'));
});

test('copia completa dei dati: se una foto non si riesce a scaricare la copia si ferma, non la dà per mancante', async () => {
  const attempt = async responses => {
    const requests = [];
    server = async (url, options) => {
      const path = JSON.parse(options.body).path;
      requests.push(path);
      if (path !== 'c1/guasta-full') return answer(200, photoBytes('ok'));
      const next = responses.shift();
      assert.ok(next, 'richiesta in più per la foto guasta');
      return next();
    };
    const plan = [{ path: 'c1/guasta-full', file: 'guasta.webp' }, { path: 'c1/altra-full', file: 'altra.webp' }];
    const progress = [];
    let error = null;
    try { await fetchCoachingPhotos(plan, done => progress.push(done)); } catch (caught) { error = caught; }
    assert.ok(error, 'la copia deve fermarsi');
    assert.ok(!('missing' in plan[0]), 'la foto non scaricata non risulta «non più in archivio»');
    return { message: String(error.message), tries: requests.filter(path => path === 'c1/guasta-full').length };
  };
  // il server sbaglia due volte di fila, o la rete cade due volte: una sola seconda prova, poi basta
  assert.deepStrictEqual(await attempt([() => answer(500, null), () => answer(502, null)]), { message: 'HTTP 502', tries: 2 });
  assert.deepStrictEqual(await attempt([() => { throw new TypeError('Failed to fetch'); }, () => { throw new TypeError('Load failed'); }]), { message: 'Load failed', tries: 2 });
  assert.deepStrictEqual(await attempt([() => answer(503, null), () => { throw new TypeError('Failed to fetch'); }]), { message: 'Failed to fetch', tries: 2 });
  // una risposta precisa che non è «non esiste» (login scaduto, richiesta rifiutata): non si ritenta
  assert.deepStrictEqual(await attempt([() => answer(401, { error: 'Unauthorized' })]), { message: 'HTTP 401', tries: 1 });
  assert.deepStrictEqual(await attempt([() => answer(403, null)]), { message: 'HTTP 403', tries: 1 });
  assert.deepStrictEqual(await attempt([() => answer(429, null)]), { message: 'HTTP 429', tries: 1 });
  // una risposta «riuscita» ma senza la foto dentro non diventa un file vuoto nella copia
  assert.deepStrictEqual(await attempt([() => answer(200, { type: 'image/webp' }), () => answer(200, null)]), { message: 'Risposta non valida', tries: 2 });
  // senza login non parte nessuna richiesta
  serverToken = '';
  server = async () => { throw new Error('nessuna richiesta deve partire senza login'); };
  await assert.rejects(fetchCoachingPhotos([{ path: 'c1/x-full', file: 'x.webp' }], () => {}), /Login richiesto/);
  serverToken = 'login-di-prova';
});

test('copia completa dei dati: documenti letti uno per uno; un documento che non si legge ferma la copia', async () => {
  const docs = { base: { state: {} }, 'client:c1': { client: { id: 'c1' } }, 'log:c1': { dailyLogs: [] }, 'client:eliminato-adesso': null };
  let failing = '';
  server = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === 'export') return answer(200, { used: true, docs: Object.keys(docs), access: [{ clientId: 'c1' }], consents: [], photos: [{ path: 'c1/a-full' }] });
    assert.strictEqual(body.action, 'export_doc');
    if (body.doc === failing) return answer(500, { error: 'Errore del server' });
    return docs[body.doc] ? answer(200, { doc: body.doc, data: docs[body.doc] }) : answer(404, { error: 'Documento non trovato' });
  };
  const found = await fetchCoachingExport();
  assert.deepStrictEqual(Array.from(found.docs, doc => doc.doc), ['base', 'client:c1', 'log:c1'], 'nell\'ordine dell\'elenco; quello eliminato nel frattempo manca e basta');
  assert.deepStrictEqual(plain([found.access, found.consents, found.photos]), [[{ clientId: 'c1' }], [], [{ path: 'c1/a-full' }]]);
  failing = 'log:c1';
  await assert.rejects(fetchCoachingExport(), /HTTP 500/, 'il diario di un cliente che non si legge non viene saltato in silenzio');
  // account senza nulla nella sezione, o sito senza la funzione: nessun dato, nessun errore
  server = async () => answer(200, { used: false });
  assert.strictEqual(await fetchCoachingExport(), null);
  server = async () => answer(404, null);
  assert.strictEqual(await fetchCoachingExport(), null);
  server = async () => answer(500, null);
  await assert.rejects(fetchCoachingExport(), /HTTP 500/);
});

// Legge un archivio .zip come farebbe un programma qualsiasi: dall'indice in fondo
function readZip(buffer) {
  const end = buffer.length - 22;
  assert.strictEqual(buffer.readUInt32LE(end), 0x06054b50, 'chiusura dell\'archivio');
  const count = buffer.readUInt16LE(end + 10);
  assert.strictEqual(buffer.readUInt16LE(end + 8), count);
  let at = buffer.readUInt32LE(end + 16);
  assert.strictEqual(at + buffer.readUInt32LE(end + 12), end, 'l\'indice sta tra i file e la chiusura');
  const files = [];
  for (let i = 0; i < count; i++) {
    assert.strictEqual(buffer.readUInt32LE(at), 0x02014b50, 'voce dell\'indice');
    const entry = {
      madeBy: buffer.readUInt16LE(at + 4), needs: buffer.readUInt16LE(at + 6), attributes: buffer.readUInt32LE(at + 38),
      flags: buffer.readUInt16LE(at + 8), method: buffer.readUInt16LE(at + 10),
      time: buffer.readUInt16LE(at + 12), date: buffer.readUInt16LE(at + 14),
      crc: buffer.readUInt32LE(at + 16), packed: buffer.readUInt32LE(at + 20), size: buffer.readUInt32LE(at + 24)
    };
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    entry.name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    // l'intestazione davanti al file deve dire le stesse cose dell'indice
    assert.strictEqual(buffer.readUInt32LE(local), 0x04034b50, 'intestazione del file');
    assert.deepStrictEqual(
      [buffer.readUInt16LE(local + 6), buffer.readUInt16LE(local + 8), buffer.readUInt32LE(local + 14), buffer.readUInt32LE(local + 18), buffer.readUInt32LE(local + 22), buffer.readUInt16LE(local + 26)],
      [entry.flags, entry.method, entry.crc, entry.packed, entry.size, nameLength]
    );
    assert.strictEqual(buffer.toString('utf8', local + 30, local + 30 + nameLength), entry.name);
    const start = local + 30 + nameLength + buffer.readUInt16LE(local + 28);
    entry.data = buffer.subarray(start, start + entry.size);
    files.push(entry);
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  assert.strictEqual(at, end, 'l\'indice finisce dove comincia la chiusura');
  return files;
}

test('archivio .zip: si rilegge per intero, con nomi accentati e contenuti identici', () => {
  const zlib = require('zlib');
  const random = require('crypto').randomBytes(70000);
  const files = [
    { name: 'fitflow-dati-completi-2026-12-01.json', bytes: new TextEncoder().encode(JSON.stringify({ città: 'Cantù', ok: true })) },
    { name: 'foto-check-in/Niccolò Però (c1)/2026-11-15 fronte.webp', bytes: new Uint8Array(random) },
    { name: 'foto-check-in/Niccolò Però (c1)/vuota.webp', bytes: new Uint8Array(0) }
  ];
  const parts = Array.from(buildZip(files, new Date(2026, 11, 1, 8, 30, 42)));
  const archive = Buffer.concat(parts.map(part => Buffer.from(part.buffer, part.byteOffset, part.length)));
  const read = readZip(archive);
  assert.deepStrictEqual(read.map(entry => entry.name), files.map(file => file.name));
  read.forEach((entry, i) => {
    assert.ok(entry.data.equals(Buffer.from(files[i].bytes)), 'contenuto identico: ' + entry.name);
    assert.strictEqual(entry.crc, zlib.crc32(Buffer.from(files[i].bytes)), 'somma di controllo: ' + entry.name);
    assert.deepStrictEqual([entry.method, entry.packed, entry.flags & 0x0800], [0, files[i].bytes.length, 0x0800], 'non compresso, nomi in UTF-8');
    assert.deepStrictEqual([entry.time, entry.date], [(8 << 11) | (30 << 5) | 21, ((2026 - 1980) << 9) | (12 << 5) | 1]);
  });
  assert.strictEqual(zipCrc32(new TextEncoder().encode('123456789')), 0xCBF43926, 'somma di controllo standard');
  assert.strictEqual(readZip(Buffer.concat(Array.from(buildZip([])).map(part => Buffer.from(part)))).length, 0, 'anche vuoto è un archivio valido');
  assert.throws(() => buildZip(Array.from({ length: 65536 }, (_, i) => ({ name: String(i), bytes: new Uint8Array(0) }))), /Troppi file/);
});

test('archivio .zip: risulta creato su UNIX, così il comando unzip di macOS e Linux estrae anche i nomi accentati', () => {
  const os = require('os');
  const { spawnSync } = require('child_process');
  const files = [
    { name: 'fitflow-dati-completi-2026-12-01.json', bytes: new TextEncoder().encode('{"città":"Cantù"}') },
    { name: 'foto-check-in/Niccolò Però (c1)/2026-11-15 fronte.webp', bytes: new Uint8Array(require('crypto').randomBytes(3000)) },
    { name: 'foto-check-in/Niccolò Però (c1)/2026-11-15 lato (miniatura).webp', bytes: new Uint8Array([1, 2, 3]) }
  ];
  const archive = Buffer.concat(Array.from(buildZip(files, new Date(2026, 11, 1, 8, 30, 42))).map(part => Buffer.from(part.buffer, part.byteOffset, part.length)));
  for (const entry of readZip(archive)) {
    // «creato su» = 3 (UNIX) nella metà alta, versione 2.0 in quella bassa. Con 0 (MS-DOS) unzip
    // legge i nomi come scritti in un vecchio alfabeto DOS, anche se sono segnati come UTF-8.
    assert.strictEqual(entry.madeBy, (3 << 8) | 20, entry.name);
    assert.strictEqual(entry.needs, 20, entry.name);
    // insieme servono i permessi: file normale, 644. Senza, unzip estrarrebbe file che non si aprono.
    assert.strictEqual(entry.attributes, (0o100644 << 16) >>> 0, entry.name);
  }
  // …e la controprova con il programma vero, dove c'è
  const probe = spawnSync('unzip', ['-v'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    console.log('       (su questo computer il comando unzip non c\'è: controprova saltata)');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archivio-zip-'));
  try {
    const file = path.join(tmp, 'copia.zip');
    fs.writeFileSync(file, archive);
    const out = path.join(tmp, 'estratto');
    const run = spawnSync('unzip', ['-q', '-o', file, '-d', out], { encoding: 'utf8' });
    assert.strictEqual(run.status, 0, 'unzip non è riuscito a estrarre l\'archivio: ' + (run.stderr || run.stdout));
    for (const item of files) {
      const extracted = path.join(out, ...item.name.split('/'));
      assert.ok(fs.existsSync(extracted), 'file non estratto: ' + item.name);
      assert.ok(fs.readFileSync(extracted).equals(Buffer.from(item.bytes)), 'contenuto diverso: ' + item.name);
      assert.ok(fs.statSync(extracted).mode & 0o400, 'il file estratto si deve poter leggere: ' + item.name);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("eliminazione account: la conferma vale solo con l'email dell'account", () => {
  assert.strictEqual(emailMatchesAccount('trainer@test', 'trainer@test'), true);
  assert.strictEqual(emailMatchesAccount('  Trainer@TEST ', 'trainer@test'), true, 'maiuscole e spazi attorno non contano');
  assert.strictEqual(emailMatchesAccount('trainer@test.it', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('trainer@tes', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('', ''), false, "senza email dell'account non si conferma nulla");
  assert.strictEqual(emailMatchesAccount(undefined, undefined), false);
});

// Finestra a scorrimento sul telefono (attachSwipeClose): il trascinamento in giù la chiude solo se
// è in cima; se è già scorsa verso il basso, trascinare la riporta su e non la chiude.
test('finestra sul telefono: trascinare in giù la chiude solo se è già in cima', async () => {
  const swipe = {};
  vm.createContext(swipe);
  swipe.setTimeout = setTimeout;
  vm.runInContext(`class HTMLElement {}\nvar window = { innerWidth: 390, getComputedStyle: () => ({ overflowY: 'visible' }) };\n${extract('swipe')}\nthis.attachSwipeClose = attachSwipeClose; this.HTMLElement = HTMLElement;`, swipe);
  for (const scrollTop of [500, 0]) {
    const handlers = {};
    const el = {
      scrollTop,
      style: {},
      getBoundingClientRect: () => ({ top: 0 }),
      addEventListener(type, handler) { (handlers[type] ||= []).push(handler); }
    };
    const target = Object.assign(new swipe.HTMLElement(), { closest: () => null, parentElement: el });
    let closed = 0;
    swipe.attachSwipeClose(el, () => { closed += 1; });
    const fire = (type, clientY) => (handlers[type] || []).forEach(handler => handler({ target, touches: [{ clientY }], preventDefault() {} }));
    fire('touchstart', 40);
    fire('touchmove', 200);
    fire('touchend', 200);
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.strictEqual(closed, scrollTop > 0 ? 0 : 1, `scrollTop ${scrollTop}: chiusure ${closed}`);
  }
});

// Agenda del giorno: gli orari liberi hanno un solo ascoltatore (quello di renderDayAgenda);
// gestirli anche nell'ascoltatore generale fissava la lezione due volte.
test('agenda del giorno: un orario libero ha un solo ascoltatore del clic', () => {
  const start = html.indexOf('function initInteractionDelegation');
  const wrap = html.indexOf("el.agendaWrap.addEventListener('click'", start);
  assert.ok(start >= 0 && wrap > start, 'ascoltatore generale dell\'agenda non trovato');
  const handler = html.slice(wrap, html.indexOf('});', wrap));
  assert.ok(!handler.includes("closest('[data-slot-time]')"), 'l\'ascoltatore generale gestisce di nuovo gli orari liberi');
  const day = html.indexOf('function renderDayAgenda');
  const dayBody = html.slice(day, html.indexOf('\n    function ', day + 10));
  assert.ok(/el\.agendaWrap\.querySelectorAll\('\[data-slot-time\]'\)[\s\S]{0,200}addLessonFromDaySlot/.test(dayBody), 'renderDayAgenda non lega più gli orari liberi');
});

(async () => {
  let failed = 0;
  for (const [title, fn] of tests) {
    try { await fn(); console.log('  ok   ' + title); }
    catch (error) { failed++; console.error('  NO   ' + title + '\n       ' + ((error && error.message) || error)); }
  }
  if (failed) { console.error(`\n${failed} prove fallite`); process.exit(1); }
  console.log(`\nTutte le ${tests.length} prove superate`);
})();
