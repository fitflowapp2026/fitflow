#!/usr/bin/env node
/**
 * Prepara la sezione «Alimentazione e allenamento» dentro dist/coaching/.
 *
 * La sezione è un progetto a parte (la «Coaching Platform», fatta con React) e il
 * suo codice NON sta in questo repository. Qui dentro c'è la sua versione già
 * compilata, nella cartella coaching-build/: è quella che il sito pubblica.
 * Viene chiamata da scripts/make-dist.js.
 *
 * DUE CASI
 *   • Sul computer dove c'è anche la Coaching Platform: la sezione viene compilata
 *     ogni volta dal suo codice, nella versione «dentro FitFlow» (stesso accesso e
 *     stesso archivio di FitFlow), e dist/coaching/ è subito pronta da provare qui.
 *     Poi si eseguono i controlli del suo progetto (i tipi e le prove, con i suoi
 *     programmi): solo se passano coaching-build/ viene aggiornata, e quelle modifiche
 *     vanno salvate in git insieme al resto. Se non passano, coaching-build/ NON viene
 *     toccata: la versione da pubblicare resta quella di prima, e lo si dice con
 *     «ATTENZIONE: coaching-build/ non aggiornata». Così un lavoro a metà non finisce
 *     nella cartella che viene pubblicata solo perché si è avviata la prova in locale.
 *     Lo stesso succede se il codice della sezione cambia mentre compilazione e controlli
 *     sono in corso: la cartella non viene toccata e lo script va rieseguito.
 *   • Dove la Coaching Platform non c'è (Netlify, un altro computer): si pubblica
 *     coaching-build/ così com'è, dopo aver controllato che sia intera e che usi la
 *     stessa libreria Supabase di app.html. Se un controllo non passa la
 *     pubblicazione si ferma: meglio il sito di prima che una sezione rotta.
 *     Anche se coaching-build/ non c'è proprio (o manca il suo elenco build.json) la
 *     pubblicazione si ferma: altrimenti uscirebbe un sito senza la sezione, con il
 *     portale dei clienti irraggiungibile e nessun avviso. Solo chi vuole davvero un
 *     sito senza sezione lo dice con la variabile COACHING_OPTIONAL=1.
 *
 * DOVE CERCA IL CODICE DELLA SEZIONE, IN ORDINE
 *   1. la cartella indicata dalla variabile COACHING_SRC
 *   2. la cartella che contiene questa (sistemazione sul computer di lavoro)
 *
 * La libreria Supabase è la stessa di app.html: versione e impronta vengono lette
 * da lì, così restano scritte in un posto solo. Se in app.html cambiano, la
 * sezione va ricompilata (basta rieseguire scripts/make-dist.js sul computer dove
 * c'è la Coaching Platform): tests/sezione-coaching.test.js se ne accorge.
 *
 * USO:  node scripts/build-coaching.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROJECT_NAME = 'coaching-platform';
const PREBUILT = path.join(ROOT, 'coaching-build');
const MANIFEST = 'build.json';
// Che cosa, nel progetto della sezione, decide il risultato della compilazione
const SOURCE_FILES = ['index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json'];
const SOURCE_DIRS = ['src', 'public'];
// I file di configurazione (.env, .env.fitflow, .env.local…): la compilazione li legge
const ENV_FILE = /^\.env(\..+)?$/;
const SKIP = new Set(['.DS_Store']);
const LABEL = 'Sezione alimentazione e allenamento';
// I controlli del progetto della sezione, con i programmi che ha già installati
// (gli stessi di «npm run typecheck» e «npm test» lanciati da quella cartella)
const SOURCE_CHECKS = [
  { failed: 'il controllo dei tipi non è passato', bin: ['node_modules', 'typescript', 'bin', 'tsc'], args: ['--noEmit'] },
  { failed: 'le prove non sono passate', bin: ['node_modules', 'vitest', 'vitest.mjs'], args: ['run'] }
];
const CHECK_TIMEOUT_MS = 10 * 60 * 1000;
const NOT_UPDATED = 'ATTENZIONE: coaching-build/ non aggiornata';
const CHANGED_MEANWHILE = 'il codice della sezione è cambiato durante la preparazione (mentre giravano la compilazione e i controlli)';

// La preparazione non può andare avanti: il messaggio dice perché. Chi usa lo script
// da riga di comando (o da make-dist.js) vede le righe e lo script esce con errore.
class BuildStop extends Error {
  constructor(lines) {
    super(lines[0]);
    this.name = 'BuildStop';
    this.lines = lines;
  }
}
const stop = (...lines) => { throw new BuildStop(lines); };

function findSource() {
  const candidates = [process.env.COACHING_SRC, path.join(ROOT, '..')].filter(Boolean);
  for (const dir of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.name === PROJECT_NAME) return path.resolve(dir);
    } catch (_) { /* non è qui */ }
  }
  return null;
}

function supabaseLibrary(root = ROOT) {
  const app = fs.readFileSync(path.join(root, 'app.html'), 'utf8');
  const file = (app.match(/SUPABASE_JS_FILE\s*=\s*'([^']+)'/) || [])[1];
  const integrity = (app.match(/SUPABASE_JS_INTEGRITY\s*=\s*'([^']+)'/) || [])[1];
  return file && integrity ? { file, integrity } : null;
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Tutti i file di una cartella: percorso relativo scritto con «/», in ordine
function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full, base));
    else if (entry.isFile()) found.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return found.sort();
}

// I file .env* nella cartella del progetto (non nelle sottocartelle), in ordine
function envFiles(source) {
  if (!fs.existsSync(source)) return [];
  return fs.readdirSync(source, { withFileTypes: true })
    .filter(entry => entry.isFile() && ENV_FILE.test(entry.name))
    .map(entry => entry.name)
    .sort();
}

// Impronta del codice della sezione: cambia quando cambia qualcosa che finisce
// nella compilazione (le prove non contano). Contano anche i file .env*: cambiano
// il risultato senza che cambi una riga di codice. Finché non ce ne sono, l'impronta
// è la stessa di prima.
function sourceFingerprint(source) {
  const hash = crypto.createHash('sha256');
  const add = rel => hash.update(rel + '\n').update(fs.readFileSync(path.join(source, rel))).update('\n');
  for (const rel of SOURCE_FILES) if (fs.existsSync(path.join(source, rel))) add(rel);
  for (const rel of envFiles(source)) add(rel);
  for (const dir of SOURCE_DIRS) {
    for (const rel of listFiles(path.join(source, dir))) {
      if (!/\.test\.[a-z]+$/.test(rel)) add(`${dir}/${rel}`);
    }
  }
  return hash.digest('hex');
}

// I file compilati di una cartella con la loro impronta (l'elenco stesso non conta)
function fileHashes(dir) {
  const files = {};
  for (const rel of listFiles(dir)) if (rel !== MANIFEST) files[rel] = sha256(path.join(dir, rel));
  return files;
}

function readManifest(dir = PREBUILT) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    const ok = manifest && typeof manifest === 'object' && manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files);
    return ok ? manifest : null;
  } catch (_) {
    return null;
  }
}

const safePath = rel => typeof rel === 'string' && rel !== '' && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');

// Che cosa non va nella versione già compilata: elenco vuoto = si può pubblicare.
// Un file in più non è un errore (non viene pubblicato): si pubblicano solo i
// file dell'elenco, e solo se sono identici a quelli compilati.
function prebuiltProblems(library, dir = PREBUILT) {
  const manifest = readManifest(dir);
  if (!manifest) return [`manca ${path.basename(dir)}/${MANIFEST}, o non si legge`];
  const problems = [];
  if (!library || manifest.supabaseFile !== library.file || manifest.supabaseIntegrity !== library.integrity) {
    problems.push('è stata compilata con una libreria Supabase diversa da quella di app.html');
  }
  const names = Object.keys(manifest.files);
  if (!names.includes('index.html')) problems.push("nell'elenco dei file manca index.html");
  for (const rel of names) {
    if (!safePath(rel)) { problems.push(`percorso non valido nell'elenco: ${rel}`); continue; }
    const file = path.join(dir, rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) problems.push(`manca il file ${rel}`);
    else if (sha256(file) !== manifest.files[rel]) problems.push(`il file ${rel} non è quello compilato`);
  }
  return problems;
}

// File presenti nella cartella ma non nell'elenco: restano fuori dal sito
function prebuiltExtras(dir = PREBUILT) {
  const manifest = readManifest(dir);
  if (!manifest) return [];
  return listFiles(dir).filter(rel => rel !== MANIFEST && !(rel in manifest.files));
}

const sameFiles = (a, b) => {
  const left = Object.keys(a || {}).sort();
  const right = Object.keys(b || {}).sort();
  return left.length === right.length && left.every((name, index) => name === right[index] && a[name] === b[name]);
};

// Aggiorna coaching-build/ con la compilazione appena fatta. Se non è cambiato
// nulla la cartella non viene toccata (così git non segnala modifiche finte).
//
// L'aggiornamento è «tutto o niente»: la versione nuova si prepara per intero in una
// cartella provvisoria accanto a quella vera (coaching-build.nuova), la si ricontrolla,
// e solo alla fine le due si scambiano, con due cambi di nome. Se qualcosa va storto a
// metà (disco pieno, finestra chiusa) coaching-build/ resta quella di prima, intera:
// non può più restare una cartella con i file ma senza il suo elenco.
function savePrebuilt(out, library, fingerprint, dir = PREBUILT) {
  const fresh = `${dir}.nuova`;
  const old = `${dir}.di-prima`;
  // Resti di un aggiornamento interrotto dallo spegnimento del computer: se lo scambio era
  // a metà si rimette a posto la versione di prima, poi le cartelle provvisorie si tolgono.
  if (!fs.existsSync(dir) && fs.existsSync(old)) fs.renameSync(old, dir);
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.rmSync(old, { recursive: true, force: true });

  const files = fileHashes(out);
  const previous = readManifest(dir);
  const unchanged = previous
    && previous.source === fingerprint
    && sameFiles(previous.files, files)
    && prebuiltProblems(library, dir).length === 0
    && prebuiltExtras(dir).length === 0;
  if (unchanged) return false;

  try {
    for (const rel of Object.keys(files)) {
      const to = path.join(fresh, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(out, rel), to);
    }
    const manifest = {
      nota: 'Versione compilata della sezione «Alimentazione e allenamento». Non modificare a mano: la aggiorna scripts/build-coaching.js.',
      builtAt: new Date().toISOString(),
      supabaseFile: library.file,
      supabaseIntegrity: library.integrity,
      source: fingerprint,
      files
    };
    fs.mkdirSync(fresh, { recursive: true });
    fs.writeFileSync(path.join(fresh, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    // La copia deve risultare identica alla compilazione prima di prendere il posto di quella vera
    const problems = prebuiltProblems(library, fresh);
    if (problems.length) throw new Error(`la copia di ${path.basename(dir)}/ non è riuscita: ${problems[0]}`);
    const hadPrevious = fs.existsSync(dir);
    if (hadPrevious) fs.renameSync(dir, old);
    try {
      fs.renameSync(fresh, dir);
    } catch (error) {
      // lo scambio non è riuscito: torna al suo posto la versione di prima
      if (hadPrevious) fs.renameSync(old, dir);
      throw error;
    }
  } catch (error) {
    fs.rmSync(fresh, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(old, { recursive: true, force: true });
  return true;
}

// Copia nel sito i soli file dell'elenco (già controllati)
function publishPrebuilt(out, dir = PREBUILT) {
  const manifest = readManifest(dir);
  fs.rmSync(out, { recursive: true, force: true });
  for (const rel of Object.keys(manifest.files)) {
    const to = path.join(out, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(dir, rel), to);
  }
  return manifest;
}

function compile(source, out, library) {
  const vite = path.join(source, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(vite)) stop(`✕  ${LABEL}: mancano le dipendenze. Esegui "npm install" in ${source}`);
  try {
    execFileSync(process.execPath, [
      vite, 'build',
      '--mode', 'fitflow',
      '--base', '/coaching/',
      '--outDir', out,
      '--emptyOutDir',
      '--logLevel', 'warn'
    ], {
      cwd: source,
      stdio: 'inherit',
      env: {
        ...process.env,
        VITE_HOST: 'fitflow',
        VITE_SUPABASE_JS_FILE: library.file,
        VITE_SUPABASE_JS_INTEGRITY: library.integrity
      }
    });
  } catch (error) {
    stop(`✕  ${LABEL}: compilazione non riuscita.`);
  }
  if (!fs.existsSync(path.join(out, 'index.html'))) stop(`✕  ${LABEL}: manca dist/coaching/index.html dopo la compilazione.`);
}

// Le ultime righe di quello che ha scritto un controllo: bastano a capire che cosa non va
function lastLines(text, max = 25) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map(line => line.trimEnd()).filter(line => line.trim());
  return lines.slice(-max);
}

// Esegue i controlli del progetto della sezione, dalla sua cartella e con i suoi
// programmi. Elenco vuoto = tutto a posto. Si eseguono tutti, anche se il primo non
// passa: così si vede subito tutto quello che c'è da sistemare.
function checkSource(source) {
  const problems = [];
  for (const check of SOURCE_CHECKS) {
    const bin = path.join(source, ...check.bin);
    if (!fs.existsSync(bin)) {
      problems.push({ failed: `non trovo ${check.bin.join('/')}: esegui "npm install" in ${source}`, output: [] });
      continue;
    }
    // senza colori: di quello che scrivono si riportano le ultime righe, come testo semplice
    const env = { ...process.env, NO_COLOR: '1' };
    delete env.FORCE_COLOR;
    const run = spawnSync(process.execPath, [bin, ...check.args], {
      cwd: source,
      encoding: 'utf8',
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env
    });
    if (run.status === 0) continue;
    const why = run.error && run.error.code === 'ETIMEDOUT' ? ' (non ha finito in tempo)' : '';
    problems.push({ failed: check.failed + why, output: lastLines(`${run.stdout || ''}\n${run.stderr || ''}`) });
  }
  return problems;
}

// Che cosa fare della versione già compilata quando il codice della sezione non c'è:
//   { action: 'publish' }           si pubblica coaching-build/ così com'è
//   { action: 'skip' }              niente sezione, per scelta esplicita (COACHING_OPTIONAL=1)
//   { action: 'fail', problems }    la pubblicazione si ferma
// Una cartella che c'è ma è guasta ferma la pubblicazione anche con COACHING_OPTIONAL=1:
// quella variabile dice «va bene senza sezione», non «va bene una sezione rotta».
function prebuiltPlan(library, dir = PREBUILT, env = process.env) {
  if (!fs.existsSync(path.join(dir, MANIFEST))) {
    if (env.COACHING_OPTIONAL === '1') return { action: 'skip' };
    return { action: 'fail', missing: true, problems: [`manca ${path.basename(dir)}/${MANIFEST}`] };
  }
  const problems = prebuiltProblems(library, dir);
  return problems.length ? { action: 'fail', missing: false, problems } : { action: 'publish' };
}

// Il lavoro vero. Risponde { published, updated, problems }:
//   published  dist/coaching/ è pronta
//   updated    coaching-build/ è stata aggiornata (va salvata in git)
//   problems   controlli del codice non passati, oppure codice cambiato mentre giravano
//              (in tutti e due i casi coaching-build/ è rimasta com'era)
// Quando la preparazione deve fermarsi lancia BuildStop.
// Le opzioni servono alle prove: altre cartelle al posto di quelle vere.
function prepareCoaching(dist, options = {}) {
  const out = path.join(dist, 'coaching');
  const prebuilt = options.prebuilt || PREBUILT;
  const env = options.env || process.env;
  const log = options.log || console.log;
  const warn = options.warn || console.error;
  const library = 'library' in options ? options.library : supabaseLibrary();
  const source = 'source' in options ? options.source : findSource();
  const folder = `${path.basename(prebuilt)}/`;

  if (source) {
    if (!library) stop('✕  In app.html non trovo SUPABASE_JS_FILE / SUPABASE_JS_INTEGRITY: la sezione non saprebbe quale libreria caricare.');
    // L'impronta del codice si prende PRIMA di compilare: è il codice che viene davvero
    // compilato e controllato qui sotto, ed è quella che finisce nell'elenco build.json.
    const fingerprint = sourceFingerprint(source);
    compile(source, out, library);
    // dist/coaching/ è pronta da provare qui. Nella cartella che viene pubblicata la
    // compilazione entra solo se il codice della sezione supera i suoi controlli.
    const problems = checkSource(source);
    const kept = () => (readManifest(prebuilt) ? 'La versione da pubblicare resta quella di prima.' : 'Una versione da pubblicare non c\'è ancora.');
    if (problems.length) {
      for (const problem of problems) {
        warn(`✕  ${LABEL}: ${problem.failed}.`);
        for (const line of problem.output) warn(`     ${line}`);
      }
      warn(`${NOT_UPDATED}. ${kept()}`);
      warn('   dist/coaching/ è compilata dal codice di adesso e si può provare su questo computer;');
      warn(`   per aggiornare ${folder} sistema quello che non passa e riesegui: node scripts/make-dist.js`);
      return { published: true, updated: false, problems };
    }
    // I controlli durano (anche minuti): se nel frattempo qualcuno ha salvato un file della
    // sezione, quello che è stato compilato e controllato non è più il codice di adesso.
    // Prima l'impronta si prendeva solo qui, alla fine: la cartella riceveva la compilazione
    // del codice di prima con l'impronta di quello nuovo, e risultava «aggiornata» con un
    // codice mai compilato né controllato. Adesso, se le due impronte non coincidono, la
    // cartella da pubblicare non si tocca: va rifatto tutto.
    if (sourceFingerprint(source) !== fingerprint) {
      const changed = { failed: CHANGED_MEANWHILE, output: [] };
      warn(`✕  ${LABEL}: ${changed.failed}.`);
      warn(`${NOT_UPDATED}. ${kept()}`);
      warn('   dist/coaching/ è compilata dal codice di prima della modifica: non è quello di adesso.');
      warn(`   Per aggiornare ${folder} (e dist/coaching/) riesegui: node scripts/make-dist.js`);
      return { published: true, updated: false, problems: [changed] };
    }
    let updated = false;
    try {
      updated = savePrebuilt(out, library, fingerprint, prebuilt);
    } catch (error) {
      // (disco pieno, permessi…) l'aggiornamento è tutto o niente: la cartella è rimasta com'era
      stop(
        `✕  ${LABEL}: non riesco ad aggiornare ${folder} (${error && error.message ? error.message : error}).`,
        `   ${folder} è rimasta quella di prima. dist/coaching/ è compilata e si può provare su questo computer.`
      );
    }
    log(`✓  dist/coaching/ pronta — sezione alimentazione e allenamento${updated ? ` (${folder} aggiornata: va salvata in git)` : ''}`);
    return { published: true, updated, problems: [] };
  }

  const plan = prebuiltPlan(library, prebuilt, env);
  if (plan.action === 'skip') {
    log(`·  ${LABEL}: non c'è ${folder} e COACHING_OPTIONAL=1: il sito viene preparato SENZA la sezione.`);
    return { published: false, updated: false, problems: [] };
  }
  if (plan.action === 'fail' && plan.missing) {
    stop(
      `✕  ${LABEL}: ${plan.problems[0]}. Senza, il sito uscirebbe senza la sezione e senza il portale dei clienti.`,
      `   La cartella ${folder} va salvata in git per intero, con il suo elenco ${MANIFEST}.`,
      "   Per rifarla: node scripts/make-dist.js sul computer dove c'è la Coaching Platform.",
      '   Solo se il sito deve davvero uscire senza la sezione: imposta la variabile COACHING_OPTIONAL=1.'
    );
  }
  if (plan.action === 'fail') {
    stop(
      `✕  ${LABEL}: la versione già compilata (${folder}) non si può pubblicare:`,
      ...plan.problems.map(problem => `     - ${problem}`),
      "   Va ricompilata sul computer dove c'è la Coaching Platform: node scripts/make-dist.js"
    );
  }
  const extras = prebuiltExtras(prebuilt);
  if (extras.length) log(`·  ${LABEL}: ${extras.length} file in più in ${folder} restano fuori dal sito (${extras.slice(0, 3).join(', ')}${extras.length > 3 ? '…' : ''}).`);
  const manifest = publishPrebuilt(out, prebuilt);
  log(`✓  dist/coaching/ pronta — sezione alimentazione e allenamento (versione compilata il ${String(manifest.builtAt || '').slice(0, 10) || '?'})`);
  return { published: true, updated: false, problems: [] };
}

// Come lo usa scripts/make-dist.js: risponde true se dist/coaching/ è pronta, false se
// il sito viene preparato senza la sezione (solo con COACHING_OPTIONAL=1). Se la
// preparazione deve fermarsi scrive il motivo ed esce con errore: la pubblicazione non
// parte e online resta il sito di prima.
function buildCoaching(dist, options = {}) {
  try {
    return prepareCoaching(dist, options).published;
  } catch (error) {
    if (!(error instanceof BuildStop)) throw error;
    const warn = options.warn || console.error;
    for (const line of error.lines) warn(line);
    if (options.throwOnStop) throw error;
    process.exit(1);
  }
}

module.exports = {
  buildCoaching, prepareCoaching, findSource, supabaseLibrary, sourceFingerprint, readManifest,
  prebuiltProblems, prebuiltExtras, prebuiltPlan, savePrebuilt, publishPrebuilt, checkSource,
  BuildStop, PREBUILT, MANIFEST, NOT_UPDATED, CHANGED_MEANWHILE
};

if (require.main === module) buildCoaching(path.join(ROOT, 'dist'));
