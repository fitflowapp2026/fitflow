// Prova della pagina del portale del cliente (client.html): esegue il VERO codice della
// pagina dentro una pagina finta, con le risposte del server scelte qui.
// Controlla che lezioni e messaggi arrivati dal server si vedano solo come testo
// (mai come codice), che il testo delle lezioni resti quello di sempre e che
// «Sposta» e «Disdici» prendano data e ora dai dati del server, non dalla pagina.
// Uso: node tests/portale-html.test.js [cartella del sito]
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = process.argv[2] || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'client.html'), 'utf8');
const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
assert.ok(code.includes('function renderLessonItem'), 'script di client.html non trovato');

class Element {
  constructor(id) { this.id = id; this.innerHTML = ''; this.handlers = {}; this.classList = { add() {}, remove() {} }; this.style = {}; }
  addEventListener(type, handler) { (this.handlers[type] ||= []).push(handler); }
  getBoundingClientRect() { return { top: 0 }; }
}

const inTenDays = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);

/** apre la pagina con la risposta get_data indicata; restituisce gli elementi e i titoli delle finestre aperte */
async function openPortal(data) {
  const els = {};
  const titles = [];
  const sandbox = {
    console, URLSearchParams, Date, String, Number, Math, JSON, Promise, setTimeout, clearTimeout, Element,
    window: { location: { search: '?t=abcdefghijklmnop' }, innerHeight: 800 },
    navigator: {},
    requestAnimationFrame: f => f(),
    IntersectionObserver: class { observe() {} disconnect() {} },
    document: {
      title: '',
      getElementById: id => (els[id] ||= new Element(id)),
      createElement: () => new Element('x'),
      head: { appendChild() {} },
      body: { appendChild() {} }
    },
    fetch: async (url, options) => ({ ok: true, json: async () => (JSON.parse(options.body).action === 'get_data' ? data : { ok: true }) }),
    __titles: titles
  };
  vm.createContext(sandbox);
  vm.runInContext(code.replace('init();', '') + '\n;this.__init = init;', sandbox);
  await sandbox.__init();
  vm.runInContext('openModal = (title, sub) => { __titles.push(title + " | " + sub); };', sandbox);
  const click = (action, id) => {
    const button = new Element('pulsante');
    button.disabled = false;
    button.dataset = { lessonAction: action, lessonId: id };
    const target = new Element('dentro');
    target.closest = () => button;
    (els.app.handlers.click || []).forEach(handler => handler({ target }));
  };
  return { els, titles, click };
}

const payload = '<img src=x onerror=alert(1)>';

const tests = [
  ['dati del server con codice in orario, durata, codici della lezione e del messaggio: tutto resta testo', async () => {
    const { els } = await openPortal({
      client: { firstName: 'Anna' }, plan: null, package: null,
      lessons: [
        { id: "l1')\"<b>", date: inTenDays, time: payload, duration: '"><svg onload=1>', status: 'scheduled' },
        { id: 'ok1', date: inTenDays, time: '10:00', duration: 60, status: 'scheduled' }
      ],
      messages: [{ id: '"><img src=y onerror=2>', sender: 'trainer', text: 'ciao', created_at: new Date().toISOString() }]
    });
    const out = els.app.innerHTML;
    for (const bad of ['<img', '<svg', 'onclick="req', '<b>']) assert.ok(!out.includes(bad), 'trovato ' + bad);
    assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), 'l\'orario strano si vede come testo');
    assert.ok(out.includes('data-lesson-id="ok1"') && out.includes('data-lesson-action="cancel"'), 'i pulsanti portano solo il codice della lezione');
  }],
  ['una lezione normale si legge come sempre: «60 min · Sessione personale»', async () => {
    const { els } = await openPortal({
      client: { firstName: 'Anna' }, plan: null, package: null,
      lessons: [{ id: 'n1', date: inTenDays, time: '09:30', duration: 60, lessonType: 'personal', status: 'scheduled' }],
      messages: []
    });
    const out = els.app.innerHTML;
    assert.ok(out.includes('60 min · Sessione personale'), 'testo della lezione cambiato');
    assert.ok(out.includes('09:30'), 'orario della lezione assente');
  }],
  ['«Disdici» e «Sposta» aprono la finestra con data e ora della lezione presa dai dati; un codice sconosciuto non fa nulla', async () => {
    const { click, titles } = await openPortal({
      client: { firstName: 'Anna' }, plan: null, package: null,
      lessons: [
        { id: "l1')\"<b>", date: inTenDays, time: payload, duration: 60, status: 'scheduled' },
        { id: 'ok1', date: inTenDays, time: '10:00', duration: 60, status: 'scheduled' }
      ],
      messages: []
    });
    click('cancel', "l1')\"<b>");
    click('reschedule', 'ok1');
    click('cancel', 'inesistente');
    assert.strictEqual(titles.length, 2, JSON.stringify(titles));
    assert.ok(titles[0].startsWith('Disdici sessione') && titles[0].endsWith(payload), titles[0]);
    assert.ok(titles[1].startsWith('Sposta sessione') && titles[1].endsWith('10:00'), titles[1]);
  }],
  ['una lezione senza orario: la finestra mostra solo la data, mai «undefined»', async () => {
    const { click, titles } = await openPortal({
      client: { firstName: 'Anna' }, plan: null, package: null,
      lessons: [{ id: 'senzaora', date: inTenDays, duration: 60, status: 'scheduled' }],
      messages: []
    });
    click('cancel', 'senzaora');
    click('reschedule', 'senzaora');
    assert.strictEqual(titles.length, 2, JSON.stringify(titles));
    for (const title of titles) assert.ok(!title.includes('undefined') && !title.includes(' · '), title);
  }]
];

(async () => {
  let failed = 0;
  for (const [name, run] of tests) {
    try {
      await run();
      console.log('  ok   ' + name);
    } catch (error) {
      failed += 1;
      console.log('  NO   ' + name + '\n       ' + (error && error.message));
    }
  }
  if (failed) {
    console.log(`\nPortale del cliente (pagina): FALLITO, ${failed} prove non superate su ${tests.length}`);
    process.exit(1);
  }
  console.log(`\nPortale del cliente (pagina): tutte le ${tests.length} prove superate`);
})().catch(error => { console.error(error); process.exit(1); });
