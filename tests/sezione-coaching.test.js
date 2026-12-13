// Prova che la sezione «Alimentazione e allenamento» sia pronta per essere pubblicata, e che
// gli strumenti che la preparano e la fanno provare in locale facciano quello che devono.
//
// 1. LA VERSIONE GIÀ COMPILATA. Il codice della sezione non sta in questo repository: qui c'è
//    la versione già compilata (coaching-build/), che scripts/build-coaching.js copia nel sito.
//    Si controlla che:
//      • sia intera e identica a quella compilata (elenco con le impronte dei file)
//      • usi la stessa libreria Supabase di app.html
//      • sul computer dove c'è anche il suo codice, non sia più vecchia del codice
//      • i controlli che fermano la pubblicazione si accorgano davvero dei guasti
// 2. LO SCRIPT CHE LA PREPARA (scripts/build-coaching.js), con cartelle provvisorie e un finto
//    progetto della sezione: senza coaching-build/ la pubblicazione si ferma; la cartella si
//    aggiorna tutta o per niente, e solo se il codice della sezione supera i suoi controlli.
// 3. IL SERVER DI PROVA LOCALE (scripts/dev-server.js): non viene avviato, gli si passano le
//    richieste a mano. Deve rispondere come il progetto vero, non più largo: quello che passa
//    in locale deve passare anche online.
// uso: node tests/sezione-coaching.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { Readable, Writable } = require('stream');

const root = process.argv[2] || path.join(__dirname, '..');
const build = require(path.join(root, 'scripts/build-coaching.js'));
const HOW = 'Per rimediare: node scripts/make-dist.js sul computer dove c\'è la Coaching Platform.';

const tests = [];
const test = (name, run) => tests.push([name, run]);

const library = build.supabaseLibrary();
const manifest = build.readManifest();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sezione-coaching-'));
const walk = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')];
}).sort();
// Un collegamento (symlink) dentro una cartella, a qualunque profondità: il primo che si trova
const linkInside = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return full;
    if (entry.isDirectory()) { const found = linkInside(full); if (found) return found; }
  }
  return null;
};
// Copia file per file, seguendo i collegamenti: nella copia finisce il CONTENUTO dei file a cui
// puntano, mai un collegamento. (fs.cpSync con «dereference» non basta: nelle versioni di Node di
// adesso segue solo il collegamento di partenza, e quelli che stanno DENTRO la cartella li copia
// così come sono, cioè ancora puntati sui file veri.) Ogni file si scrive con «wx»: se al suo posto
// ci fosse già qualcosa, anche un collegamento, la scrittura si rifiuta invece di passarci attraverso.
const copyTree = (from, to, visiting = new Set()) => {
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    const real = fs.realpathSync(from);
    if (visiting.has(real)) throw new Error(`${from}: un collegamento rimanda a una cartella che la contiene`);
    visiting.add(real);
    fs.mkdirSync(to);
    for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), path.join(to, name), visiting);
    visiting.delete(real);
  } else if (stat.isFile()) {
    fs.writeFileSync(to, fs.readFileSync(from), { flag: 'wx' });
  } else {
    throw new Error(`${from}: non è né un file né una cartella`);
  }
};
// Una copia di coaching-build/ da rovinare apposta. Deve essere una copia VERA, file per file:
// se nella copia finisse un collegamento alla cartella vera (è successo: coaching-build/ era
// essa stessa un collegamento, e copiandola senza seguirlo la «copia» puntava ai file veri),
// le prove qui sotto cancellerebbero e ritoccherebbero i file veri. Quindi: un coaching-build/
// che è un collegamento viene rifiutato, i collegamenti al suo interno vengono seguiti (si copia
// il contenuto), e alla fine si ricontrolla che nella copia non ce ne sia nessuno.
const copyOf = (name, from = build.PREBUILT) => {
  if (fs.lstatSync(from).isSymbolicLink()) {
    throw new Error(`${from} è un collegamento a un'altra cartella: queste prove ne rovinano apposta una copia e non lavorano su collegamenti (rovinerebbero la cartella vera). Usa una copia vera della cartella.`);
  }
  const to = path.join(tmp, name);
  if (fs.existsSync(to)) throw new Error(`${to} esiste già: una copia di prova si fa sempre in una cartella nuova`);
  try {
    copyTree(from, to);
  } catch (error) {
    // (la copia a metà contiene solo file e cartelle scritti qui sopra: nessun collegamento)
    fs.rmSync(to, { recursive: true, force: true });
    throw error;
  }
  const link = linkInside(to);
  if (link) {
    fs.rmSync(to, { recursive: true, force: true });
    throw new Error(`nella copia di prova è rimasto un collegamento (${path.relative(to, link)}): non la uso`);
  }
  return to;
};
// Le prove non devono toccare la cartella vera: la sua fotografia (ogni file con la sua impronta)
// si prende adesso e si riconfronta alla fine, dopo l'ultima prova.
const snapshotOf = dir => {
  if (!fs.existsSync(dir)) return null;
  const real = fs.realpathSync(dir);
  const hash = file => {
    try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (error) { return `non si legge (${error.code})`; }
  };
  return Object.fromEntries(walk(real).map(rel => [rel, hash(path.join(real, rel))]));
};
const prebuiltAtStart = snapshotOf(build.PREBUILT);
// il contenuto di una cartella, file per file: per controllare che non sia cambiato nulla
const contentOf = dir => Object.fromEntries(walk(dir).map(rel => [rel, fs.readFileSync(path.join(dir, rel), 'utf8')]));

// Le prove chiamano buildCoaching con cartelle provvisorie al posto di quelle vere. Uno script
// che non le accetta userebbe quelle vere (compilando e riscrivendo coaching-build/): meglio fermarsi.
const prepare = (dist, options) => {
  assert.ok(typeof build.prepareCoaching === 'function' && build.BuildStop, 'scripts/build-coaching.js non accetta cartelle di prova: è una versione troppo vecchia per questa prova');
  return build.buildCoaching(dist, options);
};

// ── 1. La versione già compilata ─────────────────────────────────────
test('la versione compilata c\'è, è intera e usa la libreria di app.html', () => {
  assert.ok(library, 'in app.html ci sono SUPABASE_JS_FILE e SUPABASE_JS_INTEGRITY');
  assert.ok(manifest, 'coaching-build/build.json manca o non si legge. ' + HOW);
  assert.deepStrictEqual(build.prebuiltProblems(library), [], 'coaching-build/ non si può pubblicare. ' + HOW);
  assert.deepStrictEqual(build.prebuiltExtras(), [], 'in coaching-build/ ci sono file che non fanno parte della compilazione. ' + HOW);
  assert.ok(Object.keys(manifest.files).length >= 3, 'pagina, codice e stile');
});

test('è la versione «dentro FitFlow», con gli indirizzi giusti', () => {
  const index = fs.readFileSync(path.join(build.PREBUILT, 'index.html'), 'utf8');
  const linked = [...index.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]).filter(url => /\.(js|css)$/.test(url));
  assert.ok(linked.length >= 2, 'la pagina carica codice e stile');
  for (const url of linked) {
    assert.ok(url.startsWith('/coaching/'), 'indirizzo fuori dalla sezione: ' + url);
    assert.ok(url.slice('/coaching/'.length) in manifest.files, 'la pagina carica un file che non c\'è: ' + url);
  }
  const code = Object.keys(manifest.files).filter(name => name.endsWith('.js'))
    .map(name => fs.readFileSync(path.join(build.PREBUILT, name), 'utf8')).join('\n');
  assert.ok(code.includes('coaching_docs') && code.includes('coaching-portal'), 'dentro c\'è il collegamento con FitFlow (non la versione che gira da sola)');
  assert.ok(code.includes(library.file) && code.includes(library.integrity), 'carica la stessa libreria Supabase di app.html, con la sua impronta');
});

test('ha l\'aspetto nero e rosso di FitFlow fin dal primo istante', () => {
  const index = fs.readFileSync(path.join(build.PREBUILT, 'index.html'), 'utf8');
  // l'attributo accende le regole scure della sezione (solo sullo schermo: la stampa resta bianca)
  assert.ok(/<html\b[^>]*\sdata-look="fitflow"[^>]*>/.test(index), 'il tag <html> porta data-look="fitflow"');
  // la barra del telefono prende il fondo di FitFlow, come in app.html e client.html
  const theme = [...index.matchAll(/<meta\b[^>]*name="theme-color"[^>]*>/g)];
  assert.strictEqual(theme.length, 1, 'un solo colore per la barra del telefono');
  assert.ok(theme[0][0].includes('content="#141414"'), 'il colore della barra è quello di FitFlow (#141414)');
});

test('non è più vecchia del codice della sezione', () => {
  const source = build.findSource();
  if (!source) {
    console.log('       (qui il codice della sezione non c\'è: controllo saltato)');
    return;
  }
  assert.strictEqual(manifest.source, build.sourceFingerprint(source), 'il codice della sezione è cambiato dopo l\'ultima compilazione. ' + HOW);
});

test('un file mancante, modificato o una libreria diversa fermano la pubblicazione', () => {
  const names = Object.keys(manifest.files);
  const script = names.find(name => name.endsWith('.js'));

  let copy = copyOf('modificato');
  assert.deepStrictEqual(build.prebuiltProblems(library, copy), [], 'la copia intatta passa');
  fs.appendFileSync(path.join(copy, script), '\n// ritocco a mano');
  assert.deepStrictEqual(build.prebuiltProblems(library, copy), [`il file ${script} non è quello compilato`]);

  copy = copyOf('mancante');
  fs.rmSync(path.join(copy, script));
  assert.deepStrictEqual(build.prebuiltProblems(library, copy), [`manca il file ${script}`]);

  copy = copyOf('libreria');
  assert.strictEqual(build.prebuiltProblems({ file: library.file.replace(/\d+/, '9'), integrity: library.integrity }, copy).length, 1);
  assert.strictEqual(build.prebuiltProblems({ file: library.file, integrity: 'sha384-altra' }, copy).length, 1);
  assert.strictEqual(build.prebuiltProblems(null, copy).length, 1, 'senza libreria in app.html non si pubblica');

  copy = copyOf('senza-elenco');
  fs.rmSync(path.join(copy, build.MANIFEST));
  assert.strictEqual(build.prebuiltProblems(library, copy).length, 1);
  fs.writeFileSync(path.join(copy, build.MANIFEST), 'non è json');
  assert.strictEqual(build.prebuiltProblems(library, copy).length, 1);

  // Un elenco ritoccato a mano non può far pubblicare file fuori dalla cartella
  copy = copyOf('percorsi');
  fs.writeFileSync(path.join(tmp, 'fuori.txt'), 'x');
  const edited = build.readManifest(copy);
  edited.files['../fuori.txt'] = 'x';
  fs.writeFileSync(path.join(copy, build.MANIFEST), JSON.stringify(edited));
  assert.ok(build.prebuiltProblems(library, copy).some(problem => problem.includes('percorso non valido')));
});

test('nel sito finiscono solo i file compilati', () => {
  const copy = copyOf('in-piu');
  fs.writeFileSync(path.join(copy, 'appunti.txt'), 'dimenticato qui');
  fs.writeFileSync(path.join(copy, 'assets', 'vecchio-abc.js'), '// di una compilazione precedente');
  assert.deepStrictEqual(build.prebuiltProblems(library, copy), [], 'un file in più non ferma la pubblicazione');
  assert.deepStrictEqual(build.prebuiltExtras(copy), ['appunti.txt', 'assets/vecchio-abc.js']);
  const out = path.join(tmp, 'sito', 'coaching');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'resto-di-prima.js'), 'x');
  build.publishPrebuilt(out, copy);
  assert.deepStrictEqual(walk(out), Object.keys(manifest.files).sort(), 'né i file in più, né l\'elenco, né i resti di una pubblicazione precedente');
  for (const name of Object.keys(manifest.files)) {
    assert.ok(fs.readFileSync(path.join(out, name)).equals(fs.readFileSync(path.join(build.PREBUILT, name))), name);
  }
});

test('le copie di prova non si portano mai dietro un collegamento alla cartella vera', () => {
  // (tutto dentro la cartella provvisoria: una cartella «vera» finta e dei collegamenti verso di lei)
  const real = path.join(tmp, 'vera');
  fs.mkdirSync(path.join(real, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(real, 'index.html'), 'pagina');
  fs.writeFileSync(path.join(real, 'assets', 'app.js'), 'codice');
  fs.writeFileSync(path.join(real, build.MANIFEST), '{}');
  const before = contentOf(real);

  // coaching-build/ è un collegamento: la copia viene rifiutata, prima ancora di copiare
  // (prima veniva copiato il collegamento stesso, e le prove rovinavano i file veri)
  const link = path.join(tmp, 'collegamento');
  fs.symlinkSync(real, link, 'dir');
  assert.throws(() => copyOf('copia-da-collegamento', link), /è un collegamento/);
  assert.ok(!fs.existsSync(path.join(tmp, 'copia-da-collegamento')), 'nessuna copia creata');

  // una cartella vera con dentro un collegamento: nella copia c'è il CONTENUTO, non il collegamento
  const mixed = path.join(tmp, 'con-un-collegamento-dentro');
  fs.mkdirSync(mixed);
  fs.writeFileSync(path.join(mixed, 'index.html'), 'pagina');
  fs.symlinkSync(path.join(real, 'assets'), path.join(mixed, 'assets'), 'dir');
  fs.symlinkSync(path.join(real, build.MANIFEST), path.join(mixed, build.MANIFEST), 'file');
  const copy = copyOf('copia-senza-collegamenti', mixed);
  assert.strictEqual(linkInside(copy), null);
  assert.deepStrictEqual(walk(copy), ['assets/app.js', 'build.json', 'index.html']);
  assert.ok(fs.lstatSync(path.join(copy, 'assets')).isDirectory() && fs.lstatSync(path.join(copy, build.MANIFEST)).isFile());
  // la copia si può rovinare quanto si vuole: la cartella «vera» resta com'è
  fs.rmSync(path.join(copy, 'assets', 'app.js'));
  fs.rmSync(path.join(copy, build.MANIFEST));
  fs.appendFileSync(path.join(copy, 'index.html'), ' ');
  fs.writeFileSync(path.join(copy, 'assets', 'in-piu.js'), 'x');
  assert.deepStrictEqual(contentOf(real), before);
  assert.deepStrictEqual(snapshotOf(link), snapshotOf(real), 'la fotografia segue il collegamento: guarda i file veri');

  // un collegamento che rimanda a una cartella che lo contiene: la copia si ferma (non gira
  // all'infinito) e non lascia nulla a metà
  const loop = path.join(tmp, 'giro');
  fs.mkdirSync(loop);
  fs.writeFileSync(path.join(loop, 'index.html'), 'pagina');
  fs.symlinkSync(loop, path.join(loop, 'di-nuovo'), 'dir');
  assert.throws(() => copyOf('copia-del-giro', loop), /rimanda a una cartella che la contiene/);
  assert.ok(!fs.existsSync(path.join(tmp, 'copia-del-giro')), 'nessuna copia a metà');
});

// ── 2. Lo script che la prepara ──────────────────────────────────────
// Una «compilazione» finta: una pagina e i file che la pagina carica
function fakeCompiled(name, files) {
  const dir = path.join(tmp, name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('la cartella si aggiorna solo quando la compilazione cambia', () => {
  const compiled = path.join(tmp, 'compilata');
  fs.mkdirSync(path.join(compiled, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(compiled, 'index.html'), '<script src="/coaching/assets/a-1.js"></script>');
  fs.writeFileSync(path.join(compiled, 'assets', 'a-1.js'), 'uno');
  fs.writeFileSync(path.join(compiled, '.DS_Store'), 'del Finder');
  const dir = path.join(tmp, 'pronta');

  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-1', dir), true, 'la prima volta la crea');
  const first = fs.readFileSync(path.join(dir, build.MANIFEST), 'utf8');
  assert.deepStrictEqual(walk(dir), ['assets/a-1.js', 'build.json', 'index.html'], 'i file del Finder restano fuori');
  assert.deepStrictEqual(build.prebuiltProblems(library, dir), []);

  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-1', dir), false, 'niente di nuovo: non la tocca');
  assert.strictEqual(fs.readFileSync(path.join(dir, build.MANIFEST), 'utf8'), first);

  // Compilazione nuova: il file con il nome vecchio sparisce
  fs.rmSync(path.join(compiled, 'assets', 'a-1.js'));
  fs.writeFileSync(path.join(compiled, 'assets', 'a-2.js'), 'due');
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-2', dir), true);
  assert.deepStrictEqual(walk(dir), ['assets/a-2.js', 'build.json', 'index.html']);
  assert.strictEqual(build.readManifest(dir).source, 'impronta-2');

  // Cartella ritoccata a mano o libreria cambiata: viene rifatta
  fs.appendFileSync(path.join(dir, 'index.html'), ' ');
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-2', dir), true);
  assert.strictEqual(build.savePrebuilt(compiled, { file: 'altra', integrity: library.integrity }, 'impronta-2', dir), true);
  assert.strictEqual(build.readManifest(dir).supabaseFile, 'altra');
  assert.deepStrictEqual(fs.readdirSync(tmp).filter(name => name.startsWith('pronta')), ['pronta'], 'nessuna cartella provvisoria lasciata accanto');
});

test('l\'aggiornamento della cartella è tutto o niente: se si interrompe a metà resta la versione di prima, intera', () => {
  const compiled = fakeCompiled('compilata-due-volte', { 'index.html': 'pagina 1', 'assets/a-1.js': 'uno', 'assets/b-1.js': 'uno bis', 'assets/c-1.css': 'stile' });
  const dir = path.join(tmp, 'tutto-o-niente');
  const around = () => fs.readdirSync(tmp).filter(name => name.startsWith('tutto-o-niente')).sort();
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-1', dir), true);
  const before = contentOf(dir);

  // Esce una compilazione nuova, ma la copia si interrompe: al secondo file (disco pieno)…
  fakeCompiled('compilata-due-volte', { 'index.html': 'pagina 2', 'assets/a-2.js': 'due', 'assets/b-2.js': 'due bis', 'assets/c-2.css': 'stile nuovo' });
  const interrupted = (what, patch) => {
    const real = { copyFileSync: fs.copyFileSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
    patch(real);
    try {
      assert.throws(() => build.savePrebuilt(compiled, library, 'impronta-2', dir), /interrotto/, what);
    } finally {
      Object.assign(fs, real);
    }
    assert.deepStrictEqual(contentOf(dir), before, `${what}: la cartella è rimasta quella di prima, con il suo elenco`);
    assert.deepStrictEqual(build.prebuiltProblems(library, dir), [], `${what}: e si può ancora pubblicare`);
    assert.deepStrictEqual(around(), ['tutto-o-niente'], `${what}: nessuna cartella provvisoria lasciata accanto`);
  };
  let copies = 0;
  interrupted('copia interrotta al secondo file', real => {
    fs.copyFileSync = (...args) => { if (++copies === 2) throw new Error('interrotto: disco pieno'); return real.copyFileSync(...args); };
  });
  // …oppure proprio alla fine, quando si scrive l'elenco (prima restavano i file senza l'elenco,
  // e una pubblicazione fatta in quel momento sarebbe uscita senza la sezione)…
  interrupted('scrittura dell\'elenco interrotta', real => {
    fs.writeFileSync = (file, ...rest) => { if (String(file).endsWith(build.MANIFEST)) throw new Error('interrotto'); return real.writeFileSync(file, ...rest); };
  });
  // …oppure durante lo scambio delle due cartelle
  let renames = 0;
  interrupted('scambio interrotto', real => {
    fs.renameSync = (...args) => { if (++renames === 2) throw new Error('interrotto'); return real.renameSync(...args); };
  });

  // Senza interruzioni la versione nuova prende il posto della vecchia, per intero
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-2', dir), true);
  assert.deepStrictEqual(walk(dir), ['assets/a-2.js', 'assets/b-2.js', 'assets/c-2.css', 'build.json', 'index.html']);
  assert.deepStrictEqual(build.prebuiltProblems(library, dir), []);
  assert.deepStrictEqual(around(), ['tutto-o-niente']);

  // Resti di uno scambio interrotto dallo spegnimento del computer (la cartella vera già messa da
  // parte, quella nuova non ancora al suo posto): alla prossima volta si rimette la versione di prima
  fs.renameSync(dir, `${dir}.di-prima`);
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-2', dir), false, 'rimessa al suo posto: era già quella giusta');
  assert.deepStrictEqual(around(), ['tutto-o-niente']);
  assert.deepStrictEqual(build.prebuiltProblems(library, dir), []);
  // …e le cartelle provvisorie rimaste da un'interruzione spariscono anche se non c'è nulla da aggiornare
  fs.mkdirSync(`${dir}.nuova/assets`, { recursive: true });
  fs.writeFileSync(`${dir}.nuova/assets/a-metà.js`, 'copia rimasta a metà');
  fs.cpSync(dir, `${dir}.di-prima`, { recursive: true });
  assert.strictEqual(build.savePrebuilt(compiled, library, 'impronta-2', dir), false);
  assert.deepStrictEqual(around(), ['tutto-o-niente']);
  assert.deepStrictEqual(build.prebuiltProblems(library, dir), []);
});

test('senza il codice della sezione, una coaching-build/ che manca ferma la pubblicazione (prima usciva un sito senza sezione)', () => {
  const dist = path.join(tmp, 'sito-senza-codice');
  const out = path.join(dist, 'coaching');
  const lines = [];
  const options = extra => ({ source: null, library, env: {}, log: line => lines.push(line), warn: line => lines.push(line), throwOnStop: true, ...extra });
  const missing = path.join(tmp, 'non-esiste');

  // la cartella non c'è proprio (dimenticata fuori da git)
  assert.throws(() => prepare(dist, options({ prebuilt: missing })), build.BuildStop);
  assert.ok(!fs.existsSync(out), 'nessuna sezione a metà nel sito');
  assert.ok(lines.some(line => line.includes('manca non-esiste/build.json')), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('COACHING_OPTIONAL=1')), 'il messaggio dice come fare se la sezione non deve proprio uscire');
  assert.deepStrictEqual(build.prebuiltPlan(library, missing, {}), { action: 'fail', missing: true, problems: ['manca non-esiste/build.json'] });

  // ci sono i file ma non il loro elenco
  let copy = copyOf('senza-elenco-2');
  fs.rmSync(path.join(copy, build.MANIFEST));
  assert.throws(() => prepare(dist, options({ prebuilt: copy })), build.BuildStop);
  assert.ok(!fs.existsSync(out));

  // solo una scelta esplicita lascia uscire il sito senza la sezione
  lines.length = 0;
  assert.strictEqual(prepare(dist, options({ prebuilt: missing, env: { COACHING_OPTIONAL: '1' } })), false);
  assert.ok(!fs.existsSync(out));
  assert.ok(lines.some(line => line.includes('SENZA la sezione')), lines.join('\n'));
  assert.throws(() => prepare(dist, options({ prebuilt: missing, env: { COACHING_OPTIONAL: 'true' } })), build.BuildStop, 'vale solo il valore 1');

  // una cartella che c'è ma è guasta ferma la pubblicazione anche con quella scelta
  copy = copyOf('guasta');
  fs.appendFileSync(path.join(copy, 'index.html'), ' ');
  assert.throws(() => prepare(dist, options({ prebuilt: copy, env: { COACHING_OPTIONAL: '1' } })), build.BuildStop);
  assert.ok(!fs.existsSync(out));

  // cartella intera: si pubblica, con i soli file dell'elenco
  copy = copyOf('intera');
  assert.strictEqual(prepare(dist, options({ prebuilt: copy })), true);
  assert.deepStrictEqual(walk(out), Object.keys(manifest.files).sort());

  // Com'è per Netlify, che esegue lo script: se la cartella manca lo script esce con un errore
  // (la pubblicazione non parte e online resta il sito di prima)
  const asNetlify = env => spawnSync(process.execPath, ['-e', `
    const build = require(${JSON.stringify(path.join(root, 'scripts/build-coaching.js'))});
    const published = build.buildCoaching(${JSON.stringify(path.join(tmp, 'sito-netlify'))}, { source: null, prebuilt: ${JSON.stringify(missing)} });
    console.log('pubblicata: ' + published);
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const stopped = asNetlify({});
  assert.strictEqual(stopped.status, 1, 'lo script deve uscire con errore: ' + stopped.stdout + stopped.stderr);
  assert.ok(stopped.stderr.includes('manca non-esiste/build.json') && !stopped.stdout.includes('pubblicata'));
  const optional = asNetlify({ COACHING_OPTIONAL: '1' });
  assert.deepStrictEqual([optional.status, optional.stdout.includes('pubblicata: false')], [0, true], optional.stdout + optional.stderr);
});

// Un finto progetto della sezione: stesso nome di quello vero, e al posto di Vite, TypeScript e
// Vitest tre programmini che fanno finta. «vite» scrive una compilazione; i due controlli
// annotano di essere stati chiamati e falliscono se trovano un file «esito-…».
function fakeSource(name) {
  const dir = path.join(tmp, name);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write('package.json', JSON.stringify({ name: 'coaching-platform' }));
  write('index.html', '<div id="root"></div>');
  write('src/main.ts', 'uno');
  write('src/main.test.ts', 'una prova');
  write('node_modules/vite/bin/vite.js', `
    const fs = require('fs'), path = require('path');
    const out = process.argv[process.argv.indexOf('--outDir') + 1];
    const code = fs.readFileSync('src/main.ts', 'utf8').trim();
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(path.join(out, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(out, 'index.html'), '<script src="/coaching/assets/app-' + code + '.js"></script>');
    fs.writeFileSync(path.join(out, 'assets', 'app-' + code + '.js'), [code, process.env.VITE_HOST, process.env.VITE_SUPABASE_JS_FILE, process.argv.slice(2, 7).join(' ')].join('|'));
  `);
  // (se trova un file «salvato-durante-…» fa quello che farebbe una persona che salva un file della
  //  sezione proprio mentre il controllo gira: riscrive src/main.ts con quel contenuto, una volta sola)
  const check = (label, load) => `
    ${load}
    fs.appendFileSync('controlli.log', '${label} ' + process.argv.slice(2).join(' ') + ' in ' + process.cwd() + '\\n');
    if (fs.existsSync('salvato-durante-${label}')) { fs.writeFileSync('src/main.ts', fs.readFileSync('salvato-durante-${label}', 'utf8')); fs.rmSync('salvato-durante-${label}'); }
    if (fs.existsSync('esito-${label}')) { console.log(fs.readFileSync('esito-${label}', 'utf8')); process.exit(1); }
  `;
  write('node_modules/typescript/bin/tsc', check('tsc', "const fs = require('fs');"));
  write('node_modules/vitest/vitest.mjs', check('vitest', "import fs from 'node:fs';"));
  return { dir, write, remove: rel => fs.rmSync(path.join(dir, rel), { recursive: true, force: true }) };
}

test('la cartella da pubblicare si aggiorna solo se il codice della sezione supera i suoi controlli (tipi e prove)', () => {
  const source = fakeSource('sezione-finta');
  const real = fs.realpathSync(source.dir);
  const dist = path.join(tmp, 'sito-con-codice');
  const prebuilt = path.join(tmp, 'da-pubblicare');
  const lines = [];
  const options = { source: source.dir, prebuilt, library, log: line => lines.push(line), warn: line => lines.push(line), throwOnStop: true };
  const run = () => { lines.length = 0; source.remove('controlli.log'); return prepare(dist, options); };
  const compiled = () => walk(path.join(dist, 'coaching'));
  const published = () => (fs.existsSync(prebuilt) ? walk(prebuilt) : []);
  const checks = () => fs.readFileSync(path.join(source.dir, 'controlli.log'), 'utf8').trim().split('\n');
  const BOTH = [`tsc --noEmit in ${real}`, `vitest run in ${real}`];

  // Primissima volta, con un controllo che non passa: nessuna cartella da pubblicare viene creata
  source.write('esito-tsc', 'error TS1005');
  assert.strictEqual(run(), true);
  assert.deepStrictEqual([compiled(), published()], [['assets/app-uno.js', 'index.html'], []]);
  assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED) && line.includes('non c\'è ancora')), lines.join('\n'));
  source.remove('esito-tsc');

  // Tutto a posto: la cartella da pubblicare nasce dalla compilazione
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(compiled(), ['assets/app-uno.js', 'index.html']);
  assert.deepStrictEqual(published(), ['assets/app-uno.js', 'build.json', 'index.html']);
  assert.deepStrictEqual(checks(), BOTH, 'i due controlli girano nella cartella della sezione, con i suoi programmi');
  assert.ok(lines.some(line => line.includes('aggiornata: va salvata in git')), lines.join('\n'));
  const built = fs.readFileSync(path.join(dist, 'coaching', 'assets', 'app-uno.js'), 'utf8');
  assert.strictEqual(built, `uno|fitflow|${library.file}|build --mode fitflow --base /coaching/`, 'compilata nella versione «dentro FitFlow», con la libreria di app.html');
  const good = contentOf(prebuilt);

  // Il codice cambia e il controllo dei tipi non passa. La sezione si compila lo stesso, per
  // provarla qui; ma nella cartella che viene pubblicata non entra.
  source.write('src/main.ts', 'due');
  source.write('esito-tsc', 'src/main.ts(1,1): error TS2339: questa proprietà non esiste');
  assert.strictEqual(run(), true, 'la preparazione prosegue: dist/coaching/ serve per la prova in locale');
  assert.deepStrictEqual(compiled(), ['assets/app-due.js', 'index.html'], 'dist/coaching/ è compilata dal codice di adesso');
  assert.deepStrictEqual(contentOf(prebuilt), good, 'la cartella da pubblicare non è stata toccata');
  assert.deepStrictEqual(build.prebuiltProblems(library, prebuilt), [], 'e resta pubblicabile, nella versione di prima');
  assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED)), lines.join('\n'));
  assert.strictEqual(build.NOT_UPDATED, 'ATTENZIONE: coaching-build/ non aggiornata');
  assert.ok(lines.some(line => line.includes('il controllo dei tipi non è passato')), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('error TS2339')), 'si vede che cosa ha scritto il controllo');
  assert.ok(!lines.some(line => line.includes('va salvata in git')));
  assert.deepStrictEqual(checks(), BOTH, 'le prove si eseguono comunque: si vede subito tutto quello che c\'è da sistemare');

  // Tipi a posto, ma una prova non passa: uguale
  source.remove('esito-tsc');
  source.write('esito-vitest', ' Test Files  1 failed | 20 passed (21)');
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(contentOf(prebuilt), good);
  assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED)) && lines.some(line => line.includes('le prove non sono passate')) && lines.some(line => line.includes('1 failed')), lines.join('\n'));
  assert.ok(!lines.some(line => line.includes('il controllo dei tipi non è passato')));

  // Sistemato tutto: adesso la cartella da pubblicare si aggiorna
  source.remove('esito-vitest');
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(published(), ['assets/app-due.js', 'build.json', 'index.html']);
  assert.ok(!lines.some(line => line.startsWith('ATTENZIONE')) && lines.some(line => line.includes('va salvata in git')), lines.join('\n'));
  assert.strictEqual(build.readManifest(prebuilt).source, build.sourceFingerprint(source.dir));
  const second = contentOf(prebuilt);

  // Niente di nuovo: i controlli passano e la cartella non viene toccata
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(contentOf(prebuilt), second);
  assert.ok(!lines.some(line => line.includes('va salvata in git')));

  // Mancano i programmi dei controlli (dipendenze non installate): non si può dire che il
  // codice sia a posto, quindi non si aggiorna
  source.write('src/main.ts', 'tre');
  source.remove('node_modules/vitest');
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(compiled(), ['assets/app-tre.js', 'index.html']);
  assert.deepStrictEqual(contentOf(prebuilt), second);
  assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED)) && lines.some(line => line.includes('non trovo node_modules/vitest/vitest.mjs')), lines.join('\n'));

  // checkSource da solo: elenco vuoto quando tutto passa
  source.write('node_modules/vitest/vitest.mjs', 'process.exit(0)');
  assert.deepStrictEqual(build.checkSource(source.dir), []);
  // Controlli passati, ma la cartella da pubblicare non si riesce ad aggiornare (disco pieno):
  // la preparazione si ferma dicendo perché, e la cartella resta quella di prima, intera
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = (from, to) => { if (String(to).includes('da-pubblicare.nuova')) throw new Error('ENOSPC: disco pieno'); return realCopy(from, to); };
  try {
    lines.length = 0;
    assert.throws(() => prepare(dist, options), build.BuildStop);
  } finally {
    fs.copyFileSync = realCopy;
  }
  assert.ok(lines.some(line => line.includes('non riesco ad aggiornare da-pubblicare/') && line.includes('disco pieno')), lines.join('\n'));
  assert.deepStrictEqual(contentOf(prebuilt), second);
  assert.deepStrictEqual(fs.readdirSync(tmp).filter(name => name.startsWith('da-pubblicare')), ['da-pubblicare']);
  // …e se la compilazione stessa non riesce, la preparazione si ferma
  source.write('node_modules/vite/bin/vite.js', 'process.exit(1)');
  assert.throws(() => prepare(dist, options), build.BuildStop);
  assert.deepStrictEqual(contentOf(prebuilt), second);
});

test('se il codice della sezione cambia mentre compilazione e controlli sono in corso, la cartella da pubblicare non si aggiorna', () => {
  const source = fakeSource('sezione-che-cambia');
  const dist = path.join(tmp, 'sito-che-cambia');
  const prebuilt = path.join(tmp, 'da-pubblicare-mentre-cambia');
  const lines = [];
  const options = { source: source.dir, prebuilt, library, log: line => lines.push(line), warn: line => lines.push(line), throwOnStop: true };
  const run = () => { lines.length = 0; return prepare(dist, options); };
  const code = () => fs.readFileSync(path.join(source.dir, 'src/main.ts'), 'utf8');
  const compiled = () => walk(path.join(dist, 'coaching'));
  const written = () => build.readManifest(prebuilt).source;

  // Una prima versione buona: il codice è «uno»
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(walk(prebuilt), ['assets/app-uno.js', 'build.json', 'index.html']);
  assert.strictEqual(written(), build.sourceFingerprint(source.dir));
  const good = contentOf(prebuilt);

  // Il codice diventa «due» e parte la preparazione; mentre girano le prove qualcuno salva «tre».
  // Prima l'impronta si prendeva alla fine: la cartella riceveva la compilazione di «due» con
  // l'impronta di «tre», e risultava aggiornata con un codice mai compilato né controllato.
  for (const during of ['vitest', 'tsc']) {
    source.write('src/main.ts', 'due');
    source.write(`salvato-durante-${during}`, 'tre');
    assert.strictEqual(run(), true, 'la preparazione prosegue, come quando un controllo non passa');
    assert.strictEqual(code(), 'tre', 'il codice adesso è un altro');
    assert.deepStrictEqual(compiled(), ['assets/app-due.js', 'index.html'], 'in dist/coaching/ c\'è la compilazione di prima della modifica');
    assert.deepStrictEqual(contentOf(prebuilt), good, `modifica durante ${during}: la cartella da pubblicare non è stata toccata`);
    assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED) && line.includes('resta quella di prima')), lines.join('\n'));
    assert.ok(lines.some(line => line.includes(build.CHANGED_MEANWHILE)) && build.CHANGED_MEANWHILE.includes('è cambiato durante la preparazione'), lines.join('\n'));
    assert.ok(lines.some(line => line.includes('riesegui: node scripts/make-dist.js')), 'dice di rieseguire make-dist: ' + lines.join('\n'));
    assert.ok(!lines.some(line => line.includes('va salvata in git')));
    assert.notStrictEqual(written(), build.sourceFingerprint(source.dir), 'e la prova «non è più vecchia del codice» se ne accorge');
  }

  // Rieseguendo senza altre modifiche: «tre» viene compilato e controllato, e la cartella si
  // aggiorna con l'impronta del codice che contiene
  assert.strictEqual(run(), true);
  assert.deepStrictEqual(walk(prebuilt), ['assets/app-tre.js', 'build.json', 'index.html']);
  assert.strictEqual(written(), build.sourceFingerprint(source.dir));
  assert.ok(lines.some(line => line.includes('va salvata in git')) && !lines.some(line => line.startsWith('ATTENZIONE')), lines.join('\n'));

  // Primissima volta (nessuna cartella ancora) con una modifica durante i controlli: non nasce nulla
  const first = path.join(tmp, 'da-pubblicare-mai-nata');
  source.write('salvato-durante-vitest', 'quattro');
  lines.length = 0;
  assert.strictEqual(prepare(dist, { ...options, prebuilt: first }), true);
  assert.ok(!fs.existsSync(first), 'nessuna cartella da pubblicare creata');
  assert.ok(lines.some(line => line.startsWith(build.NOT_UPDATED) && line.includes('non c\'è ancora')), lines.join('\n'));
});

test('nell\'impronta del codice contano anche i file .env della sezione; le prove no', () => {
  const source = fakeSource('sezione-impronta');
  source.write('vite.config.ts', 'export default {}');
  source.write('public/logo.svg', '<svg/>');
  // l'impronta com'era calcolata finora: senza file .env deve restare identica, altrimenti la
  // versione compilata che c'è già risulterebbe «vecchia» senza che sia cambiato nulla
  const previous = () => {
    const hash = crypto.createHash('sha256');
    const add = rel => hash.update(rel + '\n').update(fs.readFileSync(path.join(source.dir, rel))).update('\n');
    for (const rel of ['index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json']) if (fs.existsSync(path.join(source.dir, rel))) add(rel);
    for (const dir of ['src', 'public']) for (const rel of walk(path.join(source.dir, dir))) if (!/\.test\.[a-z]+$/.test(rel)) add(`${dir}/${rel}`);
    return hash.digest('hex');
  };
  const base = build.sourceFingerprint(source.dir);
  assert.strictEqual(base, previous(), 'senza file .env è l\'impronta di sempre');
  source.write('src/altro.test.ts', 'una prova in più');
  source.write('.gitignore', 'dist');
  source.write('.environment', 'non è un file .env');
  source.write('appunti.txt', 'x');
  assert.strictEqual(build.sourceFingerprint(source.dir), base, 'prove e file che non entrano nella compilazione non contano');
  const seen = new Set([base]);
  const changed = (what, rel, text) => {
    source.write(rel, text);
    const now = build.sourceFingerprint(source.dir);
    assert.ok(!seen.has(now), what + ': l\'impronta deve cambiare');
    seen.add(now);
  };
  changed('un file .env nuovo', '.env', 'VITE_NOME=uno');
  changed('lo stesso file con un altro contenuto', '.env', 'VITE_NOME=due');
  changed('il file della versione «dentro FitFlow»', '.env.fitflow', 'VITE_HOST=fitflow');
  changed('un file locale', '.env.fitflow.local', 'VITE_PROVA=1');
  changed('il codice', 'src/main.ts', 'due');
  for (const rel of ['.env', '.env.fitflow', '.env.fitflow.local']) source.remove(rel);
  source.write('src/main.ts', 'uno');
  assert.strictEqual(build.sourceFingerprint(source.dir), base, 'tolti i file .env torna quella di prima');
});

test('il sito sa come pubblicarla', () => {
  const toml = fs.readFileSync(path.join(root, 'netlify.toml'), 'utf8');
  assert.ok(/command\s*=\s*"node scripts\/make-dist\.js"/.test(toml), 'Netlify prepara il sito con make-dist.js, che copia la sezione');
  assert.ok(/from\s*=\s*"\/coaching\/\*"\s*\n\s*to\s*=\s*"\/coaching\/index\.html"\s*\n\s*status\s*=\s*200/.test(toml), 'gli indirizzi interni della sezione portano alla sua pagina');
  assert.ok(fs.readFileSync(path.join(root, 'scripts/make-dist.js'), 'utf8').includes("require('./build-coaching').buildCoaching(DIST)"));
  const ignored = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map(line => line.trim());
  assert.ok(!ignored.some(line => line.replace(/\/$/, '') === 'coaching-build'), 'coaching-build/ deve poter essere salvata in git');
  // …ma non le due cartelle provvisorie che lo script le crea accanto mentre la aggiorna: se
  // l'aggiornamento si interrompe ne resta una, e un «salva tutto» la porterebbe in git
  for (const temporary of ['coaching-build.nuova/', 'coaching-build.di-prima/']) {
    assert.ok(ignored.includes(temporary), `.gitignore deve escludere ${temporary}`);
  }

  // Le regole di indirizzamento, nell'ordine in cui sono scritte (vale la prima che corrisponde)
  const rules = toml.split(/^\[\[redirects\]\]\s*$/m).slice(1).map(block => {
    const rule = {};
    for (const line of block.split('\n')) {
      const text = line.trim();
      if (text.startsWith('[')) break;
      const pair = text.match(/^([a-z]+)\s*=\s*"?([^"#]*?)"?\s*(?:#.*)?$/);
      if (pair) rule[pair[1]] = pair[2];
    }
    return rule;
  });
  const assets = rules.findIndex(rule => rule.from === '/coaching/assets/*');
  const fallback = rules.findIndex(rule => rule.from === '/coaching/*');
  assert.ok(assets >= 0, 'manca la regola per i file compilati che non esistono più');
  assert.strictEqual(rules[assets].status, '404', 'un file compilato che non c\'è più è un «non trovato», non la pagina della sezione con 200');
  assert.ok(!('force' in rules[assets]), 'senza force: i file che esistono vengono serviti normalmente');
  assert.ok(fallback >= 0 && assets < fallback, 'deve stare PRIMA della regola generale, altrimenti non vale mai');
  assert.strictEqual(rules[assets].to, '/coaching/index.html');
  assert.ok('index.html' in manifest.files, 'la pagina indicata dalla regola esiste nella sezione pubblicata');

  // Le regole di sicurezza più strette della sezione permettono solo la libreria Supabase alla
  // versione compilata: se la versione cambia e la regola no, il browser bloccherebbe la sezione
  const headerRules = toml.split(/^\[\[headers\]\]\s*$/m).slice(1).map(block => {
    const rule = {};
    for (const line of block.split('\n')) {
      const pair = line.trim().match(/^([A-Za-z-]+|for)\s*=\s*"(.*)"$/);
      if (pair) rule[pair[1]] = pair[2];
    }
    return rule;
  });
  const version = (manifest.supabaseFile || '').match(/^\/(@supabase\/supabase-js@[^/]+)\//);
  assert.ok(version, 'build.json indica la versione della libreria Supabase');
  for (const where of ['/coaching/*', '/coaching']) {
    const csp = headerRules.find(rule => rule.for === where)?.['Content-Security-Policy'] || '';
    for (const host of ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/']) {
      assert.ok(csp.includes(`${host}${version[1]}/`), `${where}: la regola deve permettere ${host}${version[1]}/`);
    }
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), `${where}: niente codice scritto dentro la pagina`);
  }
  for (const where of ['/coaching/portale', '/coaching/portale/']) {
    const rule = headerRules.find(r => r.for === where) || {};
    assert.strictEqual(rule['Referrer-Policy'], 'no-referrer', `${where}: il codice del link non deve uscire`);
    assert.ok(/script-src 'self';/.test(rule['Content-Security-Policy'] || '') && /connect-src 'self';/.test(rule['Content-Security-Policy']), `${where}: il portale usa solo questo sito`);
  }
  assert.strictEqual(headerRules.find(r => r.for === '/coaching/assets/*')?.['Cache-Control'], 'public, max-age=31536000, immutable', 'i file compilati si tengono in memoria');

  // coaching-build/ arriva a Netlify solo se è salvata in git, per intero. Qui è solo un promemoria:
  // se manca, a fermare la pubblicazione ci pensa lo script (vedi la prova qui sopra).
  if (fs.existsSync(path.join(root, '.git'))) {
    // lo conferma git stesso (domanda di sola lettura): 0 = escluso, 1 = non escluso
    const excluded = name => spawnSync('git', ['-C', root, 'check-ignore', '-q', name], { encoding: 'utf8' });
    const probe = excluded('coaching-build.nuova/assets/app.js');
    if (!probe.error && [0, 1].includes(probe.status)) {
      assert.strictEqual(probe.status, 0, 'git non esclude coaching-build.nuova/');
      assert.strictEqual(excluded('coaching-build.di-prima/build.json').status, 0, 'git non esclude coaching-build.di-prima/');
      assert.strictEqual(excluded('coaching-build/build.json').status, 1, 'git esclude coaching-build/, che invece va salvata');
    }
    const git = spawnSync('git', ['-C', root, 'ls-files', '--', 'coaching-build'], { encoding: 'utf8' });
    if (!git.error && git.status === 0) {
      const tracked = new Set(git.stdout.split('\n').map(line => line.trim().replace(/^coaching-build\//, '')).filter(Boolean));
      const untracked = [build.MANIFEST, ...Object.keys(manifest.files)].filter(name => !tracked.has(name));
      if (untracked.length) console.log(`       (promemoria: ${untracked.length} file di coaching-build/ non sono ancora salvati in git; vanno aggiunti tutti prima di pubblicare)`);
    }
  }
});

// ── 3. Il server di prova locale ─────────────────────────────────────
// scripts/dev-server.js viene caricato SENZA avviarlo: le richieste gli si passano a mano e
// nessuna esce da questo programma. Le funzioni vere della sezione (che lui fa girare) parlano
// con l'archivio tramite fetch: qui fetch riporta ogni loro richiesta allo stesso server finto.
const SERVER_FILE = path.join(root, 'scripts/dev-server.js');
const siteDir = fakeCompiled('sito-di-prova', {
  'app.html': '<title>FitFlow</title>',
  'coaching/index.html': '<title>pagina della sezione</title>',
  'coaching/assets/app-nuovo.js': 'codice nuovo'
});
const realFetch = globalThis.fetch;
let server = null;

function loadServer() {
  if (server) return server;
  assert.ok(fs.readFileSync(SERVER_FILE, 'utf8').includes('require.main === module'), 'scripts/dev-server.js si avvierebbe da solo appena caricato: è una versione troppo vecchia per questa prova');
  // Una porta su cui non risponde nessuno: se una richiesta vera dovesse mai partire, non può
  // arrivare alla prova locale eventualmente accesa su questo computer.
  process.env.PORT = '1';
  process.env.FITFLOW_DIST = siteDir;
  server = require(SERVER_FILE);
  assert.strictEqual(typeof server.handleRequest, 'function', 'scripts/dev-server.js non offre handleRequest alle prove');
  const origin = `http://127.0.0.1:${server.PORT}`;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    assert.ok(url.startsWith(origin + '/'), 'richiesta verso l\'esterno non prevista: ' + url);
    const headers = {};
    for (const [name, value] of Object.entries(init.headers || {})) headers[name.toLowerCase()] = String(value);
    const raw = init.body === undefined || init.body === null ? undefined : Buffer.from(init.body);
    const out = await call(init.method || 'GET', url.slice(origin.length), { raw, headers });
    const empty = !out.bytes.length || [204, 304].includes(out.status);
    return new Response(empty ? null : out.bytes, { status: out.status, headers: { 'content-type': String(out.headers['Content-Type'] || 'application/octet-stream') } });
  };
  return server;
}

// Una richiesta al server di prova, come arriverebbe dalla rete
async function call(method, target, { token, body, raw, headers = {} } = {}) {
  const { handleRequest, PORT } = loadServer();
  const payload = raw !== undefined ? raw : body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
  const req = Readable.from(payload && payload.length ? [payload] : []);
  req.method = method;
  req.url = target;
  req.headers = {
    host: `127.0.0.1:${PORT}`,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...headers
  };
  req.socket = { destroy() {} };
  const chunks = [];
  const res = new Writable({ write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  const sent = { status: 0, headers: {} };
  res.writeHead = (status, list = {}) => { sent.status = status; sent.headers = list; return res; };
  const finished = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await handleRequest(req, res);
  await finished;
  const bytes = Buffer.concat(chunks);
  const text = bytes.toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  return { status: sent.status, headers: sent.headers, bytes, text, json };
}

const REP = { prefer: 'return=representation' };
const enc = encodeURIComponent;
const serviceKey = () => loadServer().SERVICE_KEY;
// Riparte dai dati di prova e fa entrare il trainer di prova (quello con la sezione attiva)
async function freshServer() {
  const { SEED } = loadServer();
  await call('POST', '/__test/reset', { body: {} });
  const login = await call('POST', '/auth/v1/token?grant_type=password', { body: { email: SEED.email, password: SEED.password } });
  assert.strictEqual(login.status, 200, 'accesso del trainer di prova');
  return { token: login.json.access_token, id: login.json.user.id };
}
// Un secondo trainer, appena registrato: per lui la sezione NON è attiva
async function otherTrainer() {
  const signup = await call('POST', '/auth/v1/signup', { body: { email: 'altro@fitflow.test', password: 'una-password-di-prova' } });
  assert.strictEqual(signup.status, 200);
  return { token: signup.json.access_token, id: signup.json.user.id };
}
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([40, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(40, 7)]);
const putPhoto = name => call('POST', `/storage/v1/object/coaching-photos/${name}`, { token: serviceKey(), raw: WEBP, headers: { 'content-type': 'image/webp', 'x-upsert': 'true' } });

test('server di prova: un file compilato che non esiste più è un «non trovato», non la pagina della sezione', async () => {
  loadServer();
  const page = await call('GET', '/coaching/clienti/c1');
  assert.deepStrictEqual([page.status, page.text], [200, '<title>pagina della sezione</title>'], 'gli indirizzi interni portano alla pagina della sezione');
  assert.strictEqual((await call('GET', '/coaching')).status, 200);
  // le intestazioni di sicurezza di netlify.toml valgono anche qui (il file si legge ancora bene)
  assert.strictEqual(page.headers['X-Frame-Options'], 'DENY');
  assert.strictEqual((await call('GET', '/coaching/portale?t=codice-del-cliente')).headers['Referrer-Policy'], 'no-referrer');
  // le regole «/coaching/*» valgono anche qui: la sezione ha la sua politica stretta, il portale la propria
  const sectionCsp = (await call('GET', '/coaching/')).headers['Content-Security-Policy'];
  assert.ok(sectionCsp && !/script-src[^;]*'unsafe-inline'/.test(sectionCsp) && /connect-src 'self' https:\/\/[a-z0-9]+\.supabase\.co/.test(sectionCsp), 'politica della sezione: ' + sectionCsp);
  assert.strictEqual(page.headers['Content-Security-Policy'], sectionCsp, 'anche gli indirizzi interni della sezione');
  const portalCsp = (await call('GET', '/coaching/portale?t=codice-del-cliente')).headers['Content-Security-Policy'];
  assert.ok(/script-src 'self';/.test(portalCsp) && /connect-src 'self';/.test(portalCsp), 'politica del portale: ' + portalCsp);
  const asset = await call('GET', '/coaching/assets/app-nuovo.js');
  assert.deepStrictEqual([asset.status, asset.text, asset.headers['Content-Type']], [200, 'codice nuovo', 'text/javascript; charset=utf-8'], 'i file che esistono si servono come sempre');
  // una scheda rimasta aperta da prima della pubblicazione chiede un file con il nome vecchio
  for (const gone of ['/coaching/assets/app-vecchio.js', '/coaching/assets/stile-vecchio.css', '/coaching/assets/', '/coaching/assets/sotto/cartella.js']) {
    const out = await call('GET', gone);
    assert.strictEqual(out.status, 404, `${gone} → ${out.status}`);
    assert.ok(!out.text.includes('pagina della sezione'), gone + ': al posto del codice non deve arrivare la pagina');
  }
  assert.strictEqual((await call('GET', '/non-esiste.html')).status, 404);
});

test('server di prova: salvataggi e messaggi di FitFlow rispondono come sempre', async () => {
  // I filtri del server finto sono stati riscritti per la sezione: quello che FitFlow fa da
  // sempre (salvare i dati solo se nessun altro li ha cambiati, leggere e spostare i messaggi)
  // deve continuare a rispondere allo stesso modo.
  const trainer = await freshServer();
  const mine = `user_id=eq.${trainer.id}`;
  const state = await call('GET', `/rest/v1/user_app_state?select=app_data,updated_at&${mine}`, { token: trainer.token, headers: { accept: 'application/vnd.pgrst.object+json' } });
  assert.strictEqual(state.status, 200);
  assert.ok(Array.isArray(state.json.app_data.clients) && state.json.app_data.clients.length > 0);
  const save = (version, clients) => call('PATCH', `/rest/v1/user_app_state?${mine}&updated_at=eq.${enc(version)}&select=updated_at`, { token: trainer.token, body: { app_data: { ...state.json.app_data, clients } }, headers: REP });
  const stale = await save('2026-01-01T00:00:00.000000+00:00', []);
  assert.deepStrictEqual([stale.status, stale.json], [200, []], 'versione cambiata altrove: nessuna riga scritta');
  const saved = await save(state.json.updated_at, state.json.app_data.clients);
  assert.deepStrictEqual([saved.status, saved.json.length], [200, 1]);
  assert.notStrictEqual(saved.json[0].updated_at, state.json.updated_at);
  assert.strictEqual((await call('GET', `/rest/v1/user_app_state?select=updated_at&${mine}`, { token: trainer.token })).json[0].updated_at, saved.json[0].updated_at);

  // messaggi: tre scritti da un cliente
  const client = state.json.app_data.clients[0];
  assert.strictEqual((await call('POST', '/__test/client-message', { body: { clientId: client.id, text: 'Ciao', count: 3 } })).status, 200);
  const unread = await call('GET', '/rest/v1/client_messages?sender=eq.client&read=eq.false&select=id', { token: trainer.token });
  assert.deepStrictEqual([unread.status, unread.json.length], [200, 3]);
  const paged = await call('GET', `/rest/v1/client_messages?${mine}&select=*&order=created_at.asc,id.asc&limit=2&offset=2`, { token: trainer.token });
  assert.strictEqual(paged.json.length, 1, 'a pagine');
  // «nuovo link»: i messaggi con il codice vecchio passano a quello nuovo, una volta sola
  const move = () => call('PATCH', `/rest/v1/client_messages?client_id=eq.${enc(client.id)}&${mine}&client_token=neq.codice-nuovo-000`, { token: trainer.token, body: { client_token: 'codice-nuovo-000' } });
  assert.strictEqual((await move()).status, 204);
  const moved = await call('GET', `/rest/v1/client_messages?client_id=eq.${enc(client.id)}&client_token=eq.codice-nuovo-000&select=id`, { token: trainer.token });
  assert.strictEqual(moved.json.length, 3);
  assert.strictEqual((await call('GET', `/rest/v1/client_messages?client_id=eq.${enc(client.id)}&client_token=neq.codice-nuovo-000&select=id`, { token: trainer.token })).json.length, 0);
  // senza login, niente
  assert.strictEqual((await call('GET', `/rest/v1/user_app_state?select=updated_at&${mine}`)).status, 401);
});

test('server di prova: con il login del trainer i diari dei clienti («log:ID») si leggono soltanto', async () => {
  const trainer = await freshServer();
  const { db } = loadServer();
  const mine = `user_id=eq.${trainer.id}`;
  const docs = () => db.coachingDocs.filter(row => row.user_id === trainer.id).map(row => row.doc).sort();
  const post = (token, doc, data) => call('POST', '/rest/v1/coaching_docs?select=doc,updated_at', { token, body: { user_id: trainer.id, doc, data }, headers: REP });
  const patch = (token, filter, body) => call('PATCH', `/rest/v1/coaching_docs?${filter}&select=doc,updated_at`, { token, body, headers: REP });

  // i suoi documenti il trainer li crea…
  assert.strictEqual((await post(trainer.token, 'base', { order: ['c1'], state: {} })).status, 201);
  const sheet = await post(trainer.token, 'client:c1', { client: { id: 'c1' } });
  assert.strictEqual(sheet.status, 201);
  // …un diario no: 403, con il codice di una regola per riga non rispettata
  const refused = await post(trainer.token, 'log:c1', { dailyLogs: [] });
  assert.deepStrictEqual([refused.status, refused.json.code], [403, '42501']);
  assert.deepStrictEqual(docs(), ['base', 'client:c1']);
  // lo crea la funzione del portale, con la chiave di servizio
  const diary = { dailyLogs: [{ id: 'c1:2026-12-01', clientId: 'c1', weight: 61 }] };
  const created = await post(serviceKey(), 'log:c1', diary);
  assert.strictEqual(created.status, 201);
  const version = created.json[0].updated_at;
  const saved = () => db.coachingDocs.find(row => row.user_id === trainer.id && row.doc === 'log:c1');

  // il trainer lo legge, insieme ai suoi
  const read = await call('GET', `/rest/v1/coaching_docs?${mine}&select=doc,data&order=doc.asc`, { token: trainer.token });
  assert.deepStrictEqual(read.json.map(row => row.doc), ['base', 'client:c1', 'log:c1']);
  assert.deepStrictEqual(read.json[2].data, diary);

  // …ma non lo modifica: nessun errore e nessuna riga toccata, anche indicando la versione giusta
  for (const filter of [`${mine}&doc=eq.log:c1`, `${mine}&doc=eq.log:c1&updated_at=eq.${enc(version)}`, `${mine}&doc=like.log:*`]) {
    const out = await patch(trainer.token, filter, { data: { dailyLogs: [] } });
    assert.deepStrictEqual([out.status, out.json], [200, []], filter);
  }
  assert.deepStrictEqual([saved().data, saved().updated_at], [diary, version], 'il diario è rimasto com\'era');
  // …non lo elimina
  const removed = await call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.log:c1&select=doc`, { token: trainer.token, headers: REP });
  assert.deepStrictEqual([removed.status, removed.json], [200, []]);
  assert.strictEqual((await call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.log:c1`, { token: trainer.token })).status, 204);
  assert.ok(saved(), 'il diario c\'è ancora');
  // …e non può dare a un suo documento il nome di un diario
  const renamed = await patch(trainer.token, `${mine}&doc=eq.client:c1`, { doc: 'log:c2' });
  assert.deepStrictEqual([renamed.status, renamed.json.code], [403, '42501']);
  assert.deepStrictEqual(docs(), ['base', 'client:c1', 'log:c1']);

  // I suoi documenti invece li modifica, ma solo se sono ancora alla versione che conosce
  const stale = await patch(trainer.token, `${mine}&doc=eq.client:c1&updated_at=eq.${enc('2026-01-01T00:00:00.000000+00:00')}`, { data: { client: { id: 'c1', nota: 'vecchia' } } });
  assert.deepStrictEqual([stale.status, stale.json], [200, []], 'versione cambiata nel frattempo: nessuna riga');
  const fresh = await patch(trainer.token, `${mine}&doc=eq.client:c1&updated_at=eq.${enc(sheet.json[0].updated_at)}`, { data: { client: { id: 'c1', nota: 'nuova' } } });
  assert.deepStrictEqual([fresh.status, fresh.json.length], [200, 1]);
  assert.notStrictEqual(fresh.json[0].updated_at, sheet.json[0].updated_at, 'a ogni modifica la versione cambia');

  // Un «elimina tutti i miei documenti» toglie solo i suoi: il diario del cliente resta
  const all = await call('DELETE', `/rest/v1/coaching_docs?${mine}&select=doc`, { token: trainer.token, headers: REP });
  assert.deepStrictEqual(all.json.map(row => row.doc).sort(), ['base', 'client:c1']);
  assert.deepStrictEqual(docs(), ['log:c1']);
  // senza nemmeno un filtro la richiesta è rifiutata, per chiunque
  for (const token of [trainer.token, serviceKey()]) {
    for (const method of ['DELETE', 'PATCH']) {
      const out = await call(method, '/rest/v1/coaching_docs', { token, body: method === 'PATCH' ? { data: {} } : undefined });
      assert.deepStrictEqual([out.status, out.json.code], [400, '21000'], method);
    }
  }
  // La funzione invece il diario lo aggiorna (solo se è ancora quello che ha letto) e lo elimina
  const lost = await patch(serviceKey(), `${mine}&doc=eq.log:c1&updated_at=eq.${enc('2026-01-01T00:00:00.000000+00:00')}`, { data: { dailyLogs: [] } });
  assert.deepStrictEqual([lost.status, lost.json], [200, []]);
  const byFunction = await patch(serviceKey(), `${mine}&doc=eq.log:c1&updated_at=eq.${enc(version)}`, { data: { dailyLogs: [] } });
  assert.deepStrictEqual([byFunction.status, byFunction.json.length], [200, 1]);
  assert.strictEqual((await call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.log:c1`, { token: serviceKey(), headers: { prefer: 'return=minimal' } })).status, 204);
  assert.deepStrictEqual(docs(), []);
});

test('server di prova: senza la sezione attiva modificare ed eliminare non tocca nulla e non dà errore; creare è rifiutato', async () => {
  await freshServer();
  const other = await otherTrainer();
  const { db } = loadServer();
  const mine = `user_id=eq.${other.id}`;
  // dati rimasti da quando la sezione era attiva per questo account
  assert.strictEqual((await call('POST', '/rest/v1/coaching_docs', { token: serviceKey(), body: { user_id: other.id, doc: 'base', data: { vecchi: 'dati' } } })).status, 201);
  const row = () => db.coachingDocs.find(found => found.user_id === other.id);
  const before = { ...row() };

  const read = await call('GET', `/rest/v1/coaching_docs?${mine}&select=doc`, { token: other.token });
  assert.deepStrictEqual([read.status, read.json], [200, []], 'non li legge');
  const patched = await call('PATCH', `/rest/v1/coaching_docs?${mine}&select=doc`, { token: other.token, body: { data: {} }, headers: REP });
  assert.deepStrictEqual([patched.status, patched.json], [200, []], 'come l\'archivio vero: nessuna riga, nessun errore (non 403)');
  const removed = await call('DELETE', `/rest/v1/coaching_docs?${mine}&select=doc`, { token: other.token, headers: REP });
  assert.deepStrictEqual([removed.status, removed.json], [200, []]);
  assert.strictEqual((await call('DELETE', `/rest/v1/coaching_docs?${mine}`, { token: other.token })).status, 204);
  assert.deepStrictEqual(row(), before, 'i dati sono rimasti com\'erano');
  const created = await call('POST', '/rest/v1/coaching_docs', { token: other.token, body: { user_id: other.id, doc: 'client:c1', data: {} } });
  assert.deepStrictEqual([created.status, created.json.code], [403, '42501']);
  // gli accessi e i consensi dei clienti dal browser non si leggono proprio, sezione attiva o no
  for (const table of ['coaching_client_access', 'coaching_client_consent']) {
    const out = await call('GET', `/rest/v1/${table}?${mine}&select=*`, { token: other.token });
    assert.deepStrictEqual([out.status, out.json.code], [403, '42501'], table);
  }
});

test('server di prova: le foto dei check-in dal browser del trainer si leggono soltanto', async () => {
  const trainer = await freshServer();
  const other = await otherTrainer();
  const { db } = loadServer();
  const names = [`${trainer.id}/c1/foto00001-full`, `${trainer.id}/c1/foto00001-thumb`, `${trainer.id}/c2/foto00002-full`];
  for (const name of names) assert.strictEqual((await putPhoto(name)).status, 200, 'le carica la funzione, con la chiave di servizio');

  // il trainer le vede (solo le sue)
  const seen = await call('GET', `/storage/v1/object/coaching-photos/${names[0]}`, { token: trainer.token });
  assert.ok(seen.status === 200 && seen.bytes.equals(WEBP));
  const listed = await call('POST', '/storage/v1/object/list/coaching-photos', { token: trainer.token, body: { prefix: `${trainer.id}/c1`, limit: 100, offset: 0 } });
  assert.deepStrictEqual(listed.json.map(entry => entry.name), ['foto00001-full', 'foto00001-thumb']);
  assert.notStrictEqual((await call('GET', `/storage/v1/object/coaching-photos/${names[0]}`, { token: other.token })).status, 200);

  // non le carica…
  const upload = await call('POST', `/storage/v1/object/coaching-photos/${trainer.id}/c1/dal-browser-full`, { token: trainer.token, raw: WEBP, headers: { 'content-type': 'image/webp' } });
  assert.strictEqual(upload.status, 403);
  // …e non le elimina: la richiesta non dà errore, ma non toglie nulla
  const tried = await call('DELETE', '/storage/v1/object/coaching-photos', { token: trainer.token, body: { prefixes: names } });
  assert.deepStrictEqual([tried.status, tried.json], [200, []]);
  assert.deepStrictEqual([...db.photos.keys()].sort(), names, 'le foto ci sono ancora tutte');

  // le elimina la funzione, quando il trainer elimina un check-in o un cliente
  const gone = await call('DELETE', '/storage/v1/object/coaching-photos', { token: serviceKey(), body: { prefixes: names.slice(0, 2) } });
  assert.deepStrictEqual([gone.status, gone.json.map(entry => entry.name)], [200, names.slice(0, 2)]);
  assert.deepStrictEqual([...db.photos.keys()], [names[2]]);
});

test('server di prova: con la chiave di servizio risponde come l\'archivio vero (colonne, limiti, filtri, pagine)', async () => {
  const trainer = await freshServer();
  const { db, MAX_ROWS, MAX_DOC_BYTES, jsonbTextBytes } = loadServer();
  const mine = `user_id=eq.${trainer.id}`;
  const post = (table, body, token = serviceKey()) => call('POST', `/rest/v1/${table}?select=*`, { token, body, headers: REP });
  const get = (query, token = serviceKey()) => call('GET', `/rest/v1/${query}`, { token });
  const names = out => out.json.map(row => row.doc);

  // Una colonna che non esiste è un errore (prima veniva accettata, e online la richiesta sarebbe fallita)
  for (const [table, body] of [
    ['coaching_docs', { user_id: trainer.id, doc: 'base', data: {}, dati: {} }],
    ['coaching_client_access', { user_id: trainer.id, client_id: 'c1', salt: 's', hash: 'h', password: 'in chiaro' }],
    ['coaching_client_consent', { user_id: trainer.id, client_id: 'c1', version: 'v1', given_at: '2026-12-01T10:00:00Z', coach: 'Coach Prova' }]
  ]) {
    const out = await post(table, body);
    assert.deepStrictEqual([out.status, out.json.code], [400, 'PGRST204'], table);
  }
  assert.deepStrictEqual([db.coachingDocs.length, db.coachingClientAccess.length, db.coachingClientConsent.length], [0, 0, 0], 'e non è stato scritto nulla');
  // …e una colonna obbligatoria che manca pure
  assert.deepStrictEqual((await post('coaching_client_consent', { user_id: trainer.id, client_id: 'c1', version: 'v1' })).json.code, '23502');

  // Le righe giuste entrano, con i valori di partenza della tabella
  const access = await post('coaching_client_access', { user_id: trainer.id, client_id: 'c1', salt: 's', hash: 'h' });
  assert.strictEqual(access.status, 201);
  const { created_at: madeAt, updated_at: stamp, ...defaults } = access.json[0];
  assert.deepStrictEqual(defaults, { must_change: true, sessions: [], failed_count: 0, locked_until: null, last_login_at: null, usage: {}, user_id: trainer.id, client_id: 'c1', salt: 's', hash: 'h' });
  assert.strictEqual((await post('coaching_client_access', { user_id: trainer.id, client_id: 'c1', salt: 's', hash: 'h' })).status, 409, 'un solo accesso per cliente');
  const row = `coaching_client_access?${mine}&client_id=eq.c1`;
  const wrong = await call('PATCH', `/rest/v1/${row}&select=*`, { token: serviceKey(), body: { failed: 3 }, headers: REP });
  assert.deepStrictEqual([wrong.status, wrong.json.code], [400, 'PGRST204']);
  // la modifica «solo se è ancora la riga che ho letto» (stessa data, scritta in un altro modo va bene uguale)
  const zulu = stamp.replace('+00:00', 'Z');
  const kept = await call('PATCH', `/rest/v1/${row}&updated_at=eq.${enc(zulu)}&select=failed_count,updated_at`, { token: serviceKey(), body: { failed_count: 3 }, headers: REP });
  assert.deepStrictEqual([kept.status, kept.json.length, kept.json[0].failed_count], [200, 1, 3]);
  const late = await call('PATCH', `/rest/v1/${row}&updated_at=eq.${enc(stamp)}&select=failed_count`, { token: serviceKey(), body: { failed_count: 9 }, headers: REP });
  assert.deepStrictEqual([late.status, late.json], [200, []], 'la data di prima non ritrova più la riga');
  // confronti tra numeri
  assert.strictEqual((await get(`${row}&failed_count=gt.2&select=client_id`)).json.length, 1);
  assert.strictEqual((await get(`${row}&failed_count=gte.3&select=client_id`)).json.length, 1);
  assert.strictEqual((await get(`${row}&failed_count=lt.3&select=client_id`)).json.length, 0);
  assert.strictEqual((await get(`${row}&failed_count=lt.10&select=client_id`)).json.length, 1, 'numeri confrontati come numeri: 3 è meno di 10');
  assert.strictEqual((await get(`${row}&locked_until=is.null&select=client_id`)).json.length, 1);
  assert.strictEqual((await get(`${row}&locked_until=lt.2030-01-01T00:00:00Z&select=client_id`)).json.length, 0, 'un valore mancante non passa nessun confronto');

  // Un filtro che questo server non conosce, o su una colonna che non esiste, è un errore: non «tutte le righe»
  for (const query of [`coaching_docs?${mine}&doc=cs.{a}`, `coaching_docs?utente=eq.${trainer.id}`, `coaching_docs?${mine}&select=doc,dati`, `coaching_docs?${mine}&order=nome.asc`]) {
    assert.strictEqual((await get(query)).status, 400, query);
  }

  // Un documento non può superare i 3 MB, misurati come li misura l'archivio vero (che scrive
  // uno spazio dopo ogni «:» e ogni «,»: il suo testo è più lungo di quello di JSON.stringify)
  const text = size => ({ t: 'x'.repeat(size) });
  assert.strictEqual(jsonbTextBytes({ a: 1, b: [1, 2], c: { d: 'è' } }), Buffer.byteLength('{"a": 1, "b": [1, 2], "c": {"d": "è"}}'));
  assert.strictEqual(jsonbTextBytes(text(2999991)), MAX_DOC_BYTES);
  assert.strictEqual((await post('coaching_docs', { user_id: trainer.id, doc: 'log:grande', data: text(2999991) })).status, 201, 'esattamente 3 MB: entra');
  const tooBig = await post('coaching_docs', { user_id: trainer.id, doc: 'log:troppo', data: text(2999992) });
  assert.deepStrictEqual([tooBig.status, tooBig.json.code], [400, '23514'], 'un byte in più: rifiutato, con il codice che la funzione del portale riconosce');
  const grown = await call('PATCH', `/rest/v1/coaching_docs?${mine}&doc=eq.log:grande&select=doc`, { token: serviceKey(), body: { data: text(3100000) }, headers: REP });
  assert.deepStrictEqual([grown.status, grown.json.code], [400, '23514']);
  assert.strictEqual(db.coachingDocs.find(found => found.doc === 'log:grande').data.t.length, 2999991, 'il documento è rimasto quello di prima');
  const fromBrowser = await post('coaching_docs', { user_id: trainer.id, doc: 'client:troppo', data: text(3100000) }, trainer.token);
  assert.deepStrictEqual([fromBrowser.status, fromBrowser.json.code], [400, '23514'], 'lo stesso limite vale per i documenti del trainer');
  assert.deepStrictEqual((await post('coaching_docs', { user_id: trainer.id, doc: 'x'.repeat(201), data: {} })).json.code, '23514', 'nome del documento troppo lungo');
  assert.deepStrictEqual((await post('coaching_docs', { user_id: trainer.id, doc: 'senza-dati' })).json.code, '23502');
  db.coachingDocs.length = 0;

  // Filtri gt, lt e like (servono alle funzioni); le date si confrontano come date
  const at = n => `2026-12-01T10:00:00.00000${n}+00:00`;
  for (const [index, doc] of ['base', 'client:c1', 'client:c2', 'log:c1', 'log:c2'].entries()) {
    assert.strictEqual((await post('coaching_docs', { user_id: trainer.id, doc, data: { n: index } })).status, 201);
    db.coachingDocs[index].updated_at = at(index + 1);
  }
  const docsWhere = async filter => names(await get(`coaching_docs?${mine}&${filter}&select=doc&order=doc.asc`));
  assert.deepStrictEqual(await docsWhere('doc=like.log:*'), ['log:c1', 'log:c2']);
  assert.deepStrictEqual(await docsWhere(`doc=like.${enc('client:%')}`), ['client:c1', 'client:c2']);
  assert.deepStrictEqual(await docsWhere('doc=not.like.log:*'), ['base', 'client:c1', 'client:c2']);
  assert.deepStrictEqual(await docsWhere(`updated_at=gt.${enc(at(3))}`), ['log:c1', 'log:c2']);
  assert.deepStrictEqual(await docsWhere(`updated_at=lt.${enc(at(3))}`), ['base', 'client:c1']);
  assert.deepStrictEqual(await docsWhere(`updated_at=gte.${enc(at(3))}`), ['client:c2', 'log:c1', 'log:c2']);
  assert.deepStrictEqual(await docsWhere(`updated_at=gt.${enc('2026-12-01T10:00:00.000003Z')}`), ['log:c1', 'log:c2'], 'stessa data scritta in un altro modo');
  assert.deepStrictEqual(await docsWhere(`updated_at=gt.${enc('2026-12-01T11:00:00.000002+01:00')}`), ['client:c2', 'log:c1', 'log:c2'], 'e con un altro fuso orario');
  assert.deepStrictEqual(await docsWhere('doc=in.(base,log:c2)'), ['base', 'log:c2']);
  assert.deepStrictEqual(names(await get(`coaching_docs?${mine}&select=doc&order=doc.desc&limit=2`)), ['log:c2', 'log:c1']);
  // un pezzo di una colonna JSON con un altro nome, come lo chiedono le funzioni
  db.coachingDocs[0].data = { order: ['c1', 'c2'], state: {} };
  assert.deepStrictEqual((await get(`coaching_docs?${mine}&doc=eq.base&select=order:data-%3Eorder`)).json, [{ order: ['c1', 'c2'] }]);

  // Eliminare documenti con la chiave di servizio (lo fa la funzione quando il trainer toglie un
  // cliente dalla sezione): solo quelli indicati, per utente e per nome
  const removed = await call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.log:c1`, { token: serviceKey(), headers: { prefer: 'return=minimal' } });
  assert.deepStrictEqual([removed.status, removed.text], [204, '']);
  assert.deepStrictEqual(await docsWhere('doc=like.*'), ['base', 'client:c1', 'client:c2', 'log:c2']);
  const again = await call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.log:c1&select=doc`, { token: serviceKey(), headers: REP });
  assert.deepStrictEqual([again.status, again.json], [200, []], 'ripetuta: non c\'è più nulla da togliere, e non è un errore');

  // Al massimo 1000 righe per richiesta: chi vuole tutto chiede una pagina dopo l'altra
  db.coachingDocs.length = 0;
  for (let i = 0; i < MAX_ROWS + 5; i++) db.coachingDocs.push({ user_id: trainer.id, doc: `client:${String(i).padStart(5, '0')}`, data: {}, created_at: at(1), updated_at: at(1) });
  const page = query => get(`coaching_docs?${mine}&select=doc&order=doc.asc${query}`);
  assert.strictEqual((await page('')).json.length, 1000, 'senza limite: 1000, non tutte');
  assert.strictEqual((await page('&limit=5000')).json.length, 1000, 'chiederne di più non serve');
  assert.deepStrictEqual(names(await page('&limit=1000&offset=1000')), ['client:01000', 'client:01001', 'client:01002', 'client:01003', 'client:01004']);
  assert.strictEqual((await page('&limit=10')).json.length, 10);
  assert.strictEqual((await call('GET', `/rest/v1/coaching_docs?${mine}&select=doc`, { token: trainer.token })).json.length, 1000, 'vale anche per il trainer');
});

// ── Le richieste nuove delle funzioni e dell'app della sezione ──
// (la prova dal vivo le fa passare tutte da questo server: se qui risponde diversamente
//  dall'archivio vero, la prova dice «funziona» o «non funziona» per il motivo sbagliato)

test('server di prova: una foto che non c\'è risponde come Storage, e le funzioni la riconoscono come «non trovata»', async () => {
  const trainer = await freshServer();
  const other = await otherTrainer();
  const storage = require(path.join(root, 'netlify/functions/_lib/coaching-storage.js'));
  const objectMissing = storage._internal && storage._internal.objectMissing;
  assert.strictEqual(typeof objectMissing, 'function', 'netlify/functions/_lib/coaching-storage.js non offre più objectMissing alle prove');
  // una foto di un altro trainer c'è davvero, ma le regole non la lasciano vedere: per Storage è «non trovata»
  const theirs = `${other.id}/c9/foto00001-full`;
  assert.strictEqual((await putPhoto(theirs)).status, 200);
  for (const [who, token, name] of [
    ['funzione (chiave di servizio), foto mai caricata', serviceKey(), `${trainer.id}/c1/foto00009-full`],
    ['trainer, foto mai caricata', trainer.token, `${trainer.id}/c1/foto00009-thumb`],
    ['trainer, foto di un altro trainer', trainer.token, theirs]
  ]) {
    const out = await call('GET', `/storage/v1/object/coaching-photos/${name}`, { token });
    assert.ok([400, 404].includes(out.status), `${who}: ${out.status} ${out.text}`);
    assert.strictEqual(objectMissing(out.status, out.text), true, `${who}: «${out.status} ${out.text}» non viene riconosciuta come foto che non c'è`);
  }
  // e una foto che c'è non lo è
  const seen = await call('GET', `/storage/v1/object/coaching-photos/${theirs}`, { token: serviceKey() });
  assert.ok(seen.status === 200 && seen.bytes.equals(WEBP));
});

test('server di prova: un documento si elimina solo se è ancora alla versione letta, e la risposta dice che cosa è stato tolto', async () => {
  const trainer = await freshServer();
  const { db } = loadServer();
  const mine = `user_id=eq.${trainer.id}`;
  const exists = name => db.coachingDocs.some(row => row.user_id === trainer.id && row.doc === name);
  // così la chiede la funzione che toglie un cliente (con la chiave di servizio) e così l'app della
  // sezione (con il login del trainer): filtro sulla versione, risposta con le righe tolte
  for (const [who, token] of [['funzione (chiave di servizio)', serviceKey()], ['trainer', trainer.token]]) {
    const created = await call('POST', '/rest/v1/coaching_docs?select=doc,updated_at', { token, body: { user_id: trainer.id, doc: 'client:c1', data: { client: { id: 'c1' } } }, headers: REP });
    assert.strictEqual(created.status, 201, `${who}: ${created.text}`);
    const version = created.json[0].updated_at;
    const remove = at => call('DELETE', `/rest/v1/coaching_docs?${mine}&doc=eq.${enc('client:c1')}&updated_at=eq.${enc(at)}&select=doc`, { token, headers: REP });
    // versione diversa (il documento è stato riscritto nel frattempo): nessuna riga tolta, nessun errore
    const stale = await remove('2026-01-01T00:00:00.000000+00:00');
    assert.deepStrictEqual([stale.status, stale.json], [200, []], who);
    assert.ok(exists('client:c1'), `${who}: il documento c'è ancora`);
    // versione giusta: tolto, e la risposta lo dice
    const gone = await remove(version);
    assert.deepStrictEqual([gone.status, gone.json], [200, [{ doc: 'client:c1' }]], who);
    assert.ok(!exists('client:c1'), who);
    // ripetuta: non c'è più nulla da togliere, e non è un errore
    assert.deepStrictEqual(await remove(version).then(out => [out.status, out.json]), [200, []], who);
  }
});

test('server di prova: un documento creato con la sua versione la tiene (è la scheda rimessa al suo posto)', async () => {
  const trainer = await freshServer();
  const { db } = loadServer();
  const post = body => call('POST', '/rest/v1/coaching_docs?select=doc,created_at,updated_at', { token: serviceKey(), body: { user_id: trainer.id, data: {}, ...body }, headers: REP });
  const pair = out => [out.status, out.json && out.json.code];
  // Come l'archivio vero, che riscrive updated_at da sé solo alle modifiche: alla creazione resta
  // quella indicata (prima qui veniva sempre sostituita con il momento della scrittura)
  const kept = '2026-11-30T09:15:42.123456+00:00';
  const back = await post({ doc: 'client:c1', updated_at: kept, created_at: '2026-11-20T08:00:00.000001+00:00' });
  assert.strictEqual(back.status, 201, back.text);
  assert.deepStrictEqual([back.json[0].updated_at, back.json[0].created_at], [kept, '2026-11-20T08:00:00.000001+00:00']);
  // chi la conosceva la ritrova: una modifica «solo se è ancora quella versione» passa
  const patched = await call('PATCH', `/rest/v1/coaching_docs?user_id=eq.${trainer.id}&doc=eq.${enc('client:c1')}&updated_at=eq.${enc(kept)}&select=updated_at`, { token: serviceKey(), body: { data: { nota: 'dopo' } }, headers: REP });
  assert.deepStrictEqual([patched.status, patched.json.length], [200, 1], patched.text);
  assert.ok(patched.json[0].updated_at > kept, 'e la modifica le dà una versione nuova');
  // scritta come la scrive JavaScript (millesimi e «Z»): stesso istante, scritto come Postgres
  assert.strictEqual((await post({ doc: 'client:c2', updated_at: '2026-11-30T09:15:42.12Z' })).json[0].updated_at, '2026-11-30T09:15:42.120000+00:00');
  // senza versione: quella del momento della scrittura
  const plain = await post({ doc: 'client:c3' });
  assert.ok(plain.json[0].updated_at > patched.json[0].updated_at && plain.json[0].created_at === plain.json[0].updated_at);
  // vuota o che non è una data: errori, come nell'archivio vero, e nessuna riga creata
  assert.deepStrictEqual(pair(await post({ doc: 'client:c4', updated_at: null })), [400, '23502']);
  assert.deepStrictEqual(pair(await post({ doc: 'client:c5', updated_at: 'ieri' })), [400, '22007']);
  assert.ok(!db.coachingDocs.some(row => ['client:c4', 'client:c5'].includes(row.doc)));
});

test('server di prova: due scritture non hanno mai versioni in ordine inverso, nemmeno nello stesso millesimo', async () => {
  const trainer = await freshServer();
  const mine = `user_id=eq.${trainer.id}`;
  const created = await call('POST', '/rest/v1/coaching_docs?select=updated_at', { token: serviceKey(), body: { user_id: trainer.id, doc: 'client:c1', data: { n: 0 } }, headers: REP });
  assert.strictEqual(created.status, 201, created.text);
  // L'orologio si ferma: 1200 modifiche tutte nello stesso millesimo. Prima i milionesimi erano un
  // contatore che dopo mille scritture ripartiva da zero, e la versione tornava indietro: le
  // funzioni, che confrontano le versioni per sapere che cosa è stato scritto prima, sbagliavano.
  const RealDate = Date;
  const frozen = RealDate.now();
  class FrozenDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [frozen])); }
    static now() { return frozen; }
  }
  const versions = [created.json[0].updated_at];
  globalThis.Date = FrozenDate;
  try {
    for (let n = 1; n <= 1200; n++) {
      const at = versions[versions.length - 1];
      const out = await call('PATCH', `/rest/v1/coaching_docs?${mine}&doc=eq.${enc('client:c1')}&updated_at=eq.${enc(at)}&select=updated_at`, { token: serviceKey(), body: { data: { n } }, headers: REP });
      assert.strictEqual(out.status, 200, out.text);
      assert.strictEqual(out.json.length, 1, `modifica ${n}: la versione appena letta (${at}) non risulta più quella del documento`);
      versions.push(out.json[0].updated_at);
    }
  } finally {
    globalThis.Date = RealDate;
  }
  for (let i = 1; i < versions.length; i++) {
    assert.ok(versions[i] > versions[i - 1], `la versione è tornata indietro: ${versions[i - 1]} → ${versions[i]}`);
  }
});

test('server di prova: le letture dell\'app della sezione (senza i diari, in ordine e a pagine; solo alcuni documenti)', async () => {
  const trainer = await freshServer();
  const mine = `user_id=eq.${trainer.id}`;
  for (const doc of ['base', 'client:b', 'client:a', 'client:c', 'client:x,y']) {
    assert.strictEqual((await call('POST', '/rest/v1/coaching_docs', { token: trainer.token, body: { user_id: trainer.id, doc, data: { doc } } })).status, 201, doc);
  }
  for (const doc of ['log:a', 'log:b']) {
    assert.strictEqual((await call('POST', '/rest/v1/coaching_docs', { token: serviceKey(), body: { user_id: trainer.id, doc, data: { doc } } })).status, 201, doc);
  }
  const get = query => call('GET', `/rest/v1/coaching_docs?${query}`, { token: trainer.token });
  const keys = row => Object.keys(row).sort().join(',');
  // come le scrive supabase-js: .select('doc, data, updated_at').not('doc', 'like', 'log:%')
  // .order('doc').range(da, a) → doc=not.like.log:%25, order=doc.asc, offset e limit
  const withoutDiaries = `select=doc,data,updated_at&${mine}&doc=not.like.${enc('log:%')}&order=doc.asc`;
  const pages = [];
  for (let offset = 0; offset < 20; offset += 2) {
    const page = await get(`${withoutDiaries}&offset=${offset}&limit=2`);
    assert.strictEqual(page.status, 200, page.text);
    if (!page.json.length) break;
    assert.ok(page.json.every(row => keys(row) === 'data,doc,updated_at'), JSON.stringify(page.json));
    pages.push(page.json.map(row => row.doc));
  }
  assert.deepStrictEqual(pages, [['base', 'client:a'], ['client:b', 'client:c'], ['client:x,y']], 'tutte le pagine, nessun diario, nessun doppione');
  // «order=doc» senza direzione è crescente; «*» vale come «%»
  assert.deepStrictEqual((await get(`select=doc&${mine}&doc=not.like.log:*&order=doc`)).json.map(row => row.doc), ['base', 'client:a', 'client:b', 'client:c', 'client:x,y']);
  // solo alcuni documenti, con la loro versione: .select('doc, updated_at').in('doc', [...]).
  // supabase-js mette tra virgolette i nomi che contengono virgole o parentesi.
  const some = await get(`select=doc,updated_at&${mine}&doc=in.(${enc('client:b,log:a,"client:x,y"')})`);
  assert.strictEqual(some.status, 200, some.text);
  assert.deepStrictEqual(some.json.map(row => row.doc).sort(), ['client:b', 'client:x,y', 'log:a']);
  assert.ok(some.json.every(row => keys(row) === 'doc,updated_at'), JSON.stringify(some.json));
  assert.deepStrictEqual((await get(`select=doc&${mine}&doc=in.()`)).json, [], 'un elenco vuoto non trova nulla');
  // virgolette non chiuse: la richiesta è sbagliata, non «tutte le righe»
  assert.strictEqual((await get(`select=doc&${mine}&doc=in.(${enc('"client:a')})`)).status, 400);
});

test('server di prova: l\'archivio di FitFlow si crea solo se non c\'è già; sostituirlo serve una richiesta esplicita', async () => {
  const trainer = await freshServer();
  const { db } = loadServer();
  const before = JSON.stringify(db.states.get(trainer.id));
  const create = (who, preferExtra = '') => call('POST', '/rest/v1/user_app_state?select=updated_at', {
    token: who.token, body: { user_id: who.id, app_data: { clients: [] } }, headers: { prefer: `${preferExtra}return=representation` }
  });
  // c'è già: 409 con il codice della chiave duplicata, e non cambia nulla
  const refused = await create(trainer);
  assert.deepStrictEqual([refused.status, refused.json.code], [409, '23505'], refused.text);
  assert.strictEqual(JSON.stringify(db.states.get(trainer.id)), before, 'l\'archivio è rimasto com\'era');
  // l'«upsert» delle versioni di prima dell'app (resolution=merge-duplicates) lo sostituisce, come sempre
  const replaced = await create(trainer, 'resolution=merge-duplicates,');
  assert.strictEqual(replaced.status, 201, replaced.text);
  assert.strictEqual(db.states.get(trainer.id).app_data.clients.length, 0);
  // un account nuovo, senza archivio: si crea
  const other = await otherTrainer();
  const fresh = await create(other);
  assert.deepStrictEqual([fresh.status, fresh.json.length], [201, 1], fresh.text);
  assert.ok(db.states.has(other.id));
});

test('server di prova: le colonne che accetta sono quelle create dal file dell\'archivio', () => {
  const { COACHING_COLUMNS } = loadServer();
  const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261130190000_coaching_section.sql'), 'utf8');
  for (const table of ['coaching_access', 'coaching_docs', 'coaching_client_access', 'coaching_client_consent']) {
    const block = (sql.match(new RegExp(`create table if not exists public\\.${table} \\(\\n([\\s\\S]*?)\\n\\);`)) || [])[1];
    assert.ok(block, 'tabella non trovata nel file: ' + table);
    const columns = block.split('\n').map(line => (line.match(/^\s{2}([a-z_]+)\s+(?:uuid|text|jsonb|boolean|integer|timestamptz)\b/) || [])[1]).filter(Boolean);
    assert.ok(columns.length >= 2, table);
    assert.deepStrictEqual([...COACHING_COLUMNS[table]].sort(), columns.sort(), table + ': se cambia il file dell\'archivio va cambiato anche l\'elenco in scripts/dev-server.js');
  }
});

test('server di prova: le funzioni vere della sezione ci girano (elenco degli accessi, cliente tolto dalla sezione)', async () => {
  const trainer = await freshServer();
  const { db } = loadServer();
  const access = body => call('POST', '/.netlify/functions/coaching-access', { token: trainer.token, body });
  const service = (table, body) => call('POST', `/rest/v1/${table}`, { token: serviceKey(), body });

  const list = await access({ action: 'list' });
  assert.strictEqual(list.status, 200, list.text);
  assert.deepStrictEqual(list.json.access, []);
  assert.strictEqual((await call('POST', '/.netlify/functions/coaching-access', { body: { action: 'list' } })).status, 401, 'senza login la funzione non risponde');

  // Due clienti con scheda, diario, accesso, consenso e foto
  assert.strictEqual((await service('coaching_docs', { user_id: trainer.id, doc: 'base', data: { version: 6, order: ['c1', 'c2'], state: { coach: { name: 'Coach Prova' } } } })).status, 201);
  for (const id of ['c1', 'c2']) {
    for (const [table, body] of [
      ['coaching_docs', { user_id: trainer.id, doc: `client:${id}`, data: { client: { id } } }],
      ['coaching_docs', { user_id: trainer.id, doc: `log:${id}`, data: { checkins: [{ id: `k-${id}`, clientId: id, date: '2026-11-30', photos: { fronte: 'foto00001' } }] } }],
      ['coaching_client_access', { user_id: trainer.id, client_id: id, salt: 's', hash: 'h' }],
      ['coaching_client_consent', { user_id: trainer.id, client_id: id, version: '2026-12-01', given_at: '2026-12-01T09:00:00+00:00' }]
    ]) assert.strictEqual((await service(table, body)).status, 201, `${table} ${id}`);
    for (const size of ['full', 'thumb']) assert.strictEqual((await putPhoto(`${trainer.id}/${id}/foto00001-${size}`)).status, 200);
  }
  const left = () => ({
    docs: db.coachingDocs.map(row => row.doc).sort(),
    access: db.coachingClientAccess.map(row => row.client_id).sort(),
    consent: db.coachingClientConsent.map(row => row.client_id).sort(),
    photos: [...db.photos.keys()].map(name => name.slice(trainer.id.length + 1)).sort()
  });
  const everything = left();
  assert.deepStrictEqual((await access({ action: 'list' })).json.access.map(row => row.clientId), ['c1', 'c2']);

  // Finché il cliente è nell'elenco della sezione non si elimina nulla
  const listed = await access({ action: 'forget', clientId: 'c1' });
  assert.deepStrictEqual([listed.status, listed.json.listed], [409, true], listed.text);
  assert.deepStrictEqual(left(), everything);

  // Il trainer elimina il cliente: l'app della sezione salva il documento «base» senza di lui
  // nell'elenco e con lui tra quelli da finire di eliminare (state.pendingForget: la richiesta
  // esplicita, perché da un'assenza non si deduce mai un'eliminazione). Lo salva come fa l'app:
  // una modifica valida solo se il documento è ancora alla versione che conosce, che gliene dà
  // una nuova. (Prima qui l'elenco veniva cambiato direttamente in memoria, senza versione nuova
  // e senza richiesta esplicita: cose che con l'app vera non succedono, e che la funzione adesso,
  // giustamente, non prende per buone.)
  const base = db.coachingDocs.find(row => row.user_id === trainer.id && row.doc === 'base');
  const saveBase = async (order, pendingForget) => {
    const now = db.coachingDocs.find(row => row.user_id === trainer.id && row.doc === 'base');
    const saved = await call('PATCH', `/rest/v1/coaching_docs?user_id=eq.${trainer.id}&doc=eq.base&updated_at=eq.${enc(now.updated_at)}&select=updated_at`, {
      token: trainer.token, body: { data: { ...base.data, order, state: { ...base.data.state, pendingForget } } }, headers: REP
    });
    assert.deepStrictEqual([saved.status, saved.json.length], [200, 1], saved.text);
  };
  await saveBase(['c2'], ['c1']);
  // spariscono accesso, foto, diario, scheda e consenso di QUEL cliente
  const forgotten = await access({ action: 'forget', clientId: 'c1' });
  assert.deepStrictEqual([forgotten.status, forgotten.json], [200, { ok: true }], forgotten.text);
  const afterForget = {
    docs: ['base', 'client:c2', 'log:c2'], access: ['c2'], consent: ['c2'], photos: ['c2/foto00001-full', 'c2/foto00001-thumb']
  };
  assert.deepStrictEqual(left(), afterForget);
  // ripetuta (la richiesta è ancora aperta) non dà errore e non tocca altro
  assert.strictEqual((await access({ action: 'forget', clientId: 'c1' })).status, 200);
  assert.deepStrictEqual(left(), afterForget);
  // chiusa la richiesta, un'altra eliminazione non parte: non c'è più nulla da eliminare, e
  // l'altro cliente non si tocca nemmeno se non è nell'elenco ma non è stato chiesto di eliminarlo
  await saveBase([], []);
  for (const clientId of ['c1', 'c2']) {
    const out = await access({ action: 'forget', clientId });
    assert.deepStrictEqual([out.status, out.json.pending], [409, false], out.text);
  }
  assert.deepStrictEqual(left(), afterForget);
});

(async () => {
  let failed = 0;
  for (const [name, run] of tests) {
    try {
      await run();
      console.log('  ok   ' + name);
    } catch (error) {
      failed++;
      console.error('  NO   ' + name + '\n' + String((error && error.stack) || error).split('\n').map(line => '       ' + line).join('\n'));
    }
  }
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
  // Ultimo controllo, dopo tutte le prove: la cartella vera coaching-build/ è ancora identica a
  // com'era all'inizio (stessi file, stesse impronte). Le prove lavorano solo su copie: se qui
  // qualcosa è cambiato, una prova ha toccato i file veri, e va detto forte.
  const prebuiltAtEnd = snapshotOf(build.PREBUILT);
  const untouched = 'le prove non hanno toccato la cartella vera coaching-build/';
  try {
    assert.deepStrictEqual(prebuiltAtEnd, prebuiltAtStart, `coaching-build/ è cambiata mentre giravano le prove (${build.PREBUILT}). Se nessuno l'ha ricompilata nel frattempo, una prova ha toccato i file veri: rimettila com'era prima di pubblicare.`);
    console.log('  ok   ' + untouched);
  } catch (error) {
    failed++;
    console.error('  NO   ' + untouched + '\n' + String((error && error.stack) || error).split('\n').map(line => '       ' + line).join('\n'));
  }
  const total = tests.length + 1;
  if (failed) {
    console.error(`\nFALLITO: ${failed} ${failed === 1 ? 'prova non superata' : 'prove non superate'} su ${total}`);
    process.exitCode = 1;
  } else {
    console.log(`Sezione alimentazione e allenamento pronta da pubblicare: tutte le ${total} prove superate`);
  }
})();
