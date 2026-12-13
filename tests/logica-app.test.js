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
vm.runInContext(`${extract('dati-completi')}\nthis.dati = { buildFullExport, emailMatchesAccount };`, sandbox);
const { buildFullExport, emailMatchesAccount } = sandbox.dati;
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

test("eliminazione account: la conferma vale solo con l'email dell'account", () => {
  assert.strictEqual(emailMatchesAccount('trainer@test', 'trainer@test'), true);
  assert.strictEqual(emailMatchesAccount('  Trainer@TEST ', 'trainer@test'), true, 'maiuscole e spazi attorno non contano');
  assert.strictEqual(emailMatchesAccount('trainer@test.it', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('trainer@tes', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('', 'trainer@test'), false);
  assert.strictEqual(emailMatchesAccount('', ''), false, "senza email dell'account non si conferma nulla");
  assert.strictEqual(emailMatchesAccount(undefined, undefined), false);
});

let failed = 0;
for (const [title, fn] of tests) {
  try { fn(); console.log('  ok   ' + title); }
  catch (error) { failed++; console.error('  NO   ' + title + '\n       ' + (error.message || error)); }
}
if (failed) { console.error(`\n${failed} prove fallite`); process.exit(1); }
console.log(`\nTutte le ${tests.length} prove superate`);
