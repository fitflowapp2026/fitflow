// Sezione «Alimentazione e allenamento»: accesso del cliente con link + password.
//
// Il link personale di FitFlow dice CHI è il cliente; per aprire piani, peso e check-in
// serve anche una password. La crea il trainer (temporanea) e il cliente la cambia al
// primo ingresso. Qui stanno le regole comuni alle due funzioni:
//   coaching-access.js  → il trainer crea, rinnova e toglie l'accesso
//   coaching-portal.js  → il cliente entra, sceglie la password, legge e registra
//
// COSA VIENE CONSERVATO (tabella coaching_client_access, leggibile solo con la chiave
// di servizio: né il trainer né il cliente la vedono dal browser)
//   - mai la password: solo la sua impronta (scrypt, con un «sale» diverso per ognuno)
//   - mai il codice di sessione: solo la sua impronta (sha256)
//   - i tentativi sbagliati di fila, per bloccare chi prova a indovinare (dopo 20 l'accesso
//     si ferma finché il trainer non crea una nuova password temporanea)
//   - in «usage»: il conto delle foto del giorno e, in tempSetAt, quando è stata creata la
//     password temporanea (vale 7 giorni)
//
// COME SI SCRIVE SULLA RIGA DI UN ACCESSO
// Più richieste possono arrivare nello stesso istante (due dispositivi, o qualcuno che
// prova tante password insieme). Per questo la riga non si riscrive mai «alla cieca»:
// ogni modifica vale solo se la riga è ancora quella letta (patchAccessIf). Chi arriva
// secondo non scrive nulla: rilegge e ricalcola, oppure rinuncia. Così un tentativo non
// può cancellarne un altro, e una scrittura in ritardo non può rimettere al loro posto
// le sessioni tolte da un rinnovo o da un cambio di password.
'use strict';

const crypto = require('crypto');
const { getEnv } = require('./utils');
const { tableMissing, isUserId } = require('./supabase');

const TABLE = 'coaching_client_access';
const DOCS = 'coaching_docs';
const enc = encodeURIComponent;
const list = value => (Array.isArray(value) ? value : []);
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// ── Archivio (chiave di servizio) ─────────────────────────────────────
async function rest(path, { method = 'GET', body, prefer } = {}) {
  const key = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  const response = await fetch(`${getEnv('SUPABASE_URL').replace(/\/$/, '')}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!response.ok && response.status !== 409) {
    // Il dettaglio resta nei log del server: al browser arriva solo un errore generico
    console.error(`[coaching] ${method} ${path.split('?')[0]} → ${response.status} ${text.slice(0, 300)}`);
  }
  return { status: response.status, ok: response.ok, data };
}

// Tutte le righe di una lettura, una pagina alla volta fino a una pagina vuota:
// l'archivio ne restituisce al massimo 1000 per richiesta (o meno, se è impostato
// così), quindi una pagina corta non vuol dire che siano finite.
// Il percorso deve avere già un ordinamento stabile. `key` è la colonna che distingue
// una riga dall'altra: se tra una pagina e la successiva nasce una riga nuova, quelle
// dopo scorrono di un posto e l'ultima della pagina arriverebbe due volte. Con la
// chiave ogni riga compare una volta sola (vale l'ultima lettura).
const PAGE_ROWS = 1000;
const MAX_PAGES = 300;
async function restAll(path, key) {
  const rows = new Map();
  let fetched = 0;   // quante ne ha consegnate l'archivio: è da lì che riparte la pagina dopo
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await rest(`${path}&limit=${PAGE_ROWS}&offset=${fetched}`);
    if (!result.ok || !Array.isArray(result.data)) return { ...result, ok: false };
    if (!result.data.length) return { status: 200, ok: true, data: [...rows.values()] };
    for (const row of result.data) {
      fetched++;
      // una riga senza chiave non si può confrontare con le altre: resta com'è
      rows.set(key && isObject(row) && typeof row[key] === 'string' ? row[key] : Symbol('riga senza chiave'), row);
    }
  }
  throw new Error('Troppe righe');
}

// La sezione è attiva per questo account? «No» si risponde solo quando lo dice l'archivio:
// nessuna riga, oppure la tabella non esiste (sezione non installata). Se invece la lettura
// non riesce (archivio lento o momentaneamente giù) è un errore, non un «no»: chi chiama
// risponde «riprova», e al cliente non viene detto che la sezione è spenta.
async function hasSection(userId) {
  const access = await rest(`coaching_access?user_id=eq.${enc(userId)}&select=user_id`);
  if (tableMissing(access)) return false;
  if (!access.ok) throw new Error('Errore database');
  return list(access.data).length > 0;
}

// ── Documenti della sezione (coaching_docs) ───────────────────────────
// Sempre filtrati sull'utente indicato e sul nome esatto del documento.
async function readDoc(userId, doc) {
  const result = await rest(`${DOCS}?user_id=eq.${enc(userId)}&doc=eq.${enc(doc)}&select=data,updated_at`);
  if (!result.ok) throw new Error('Errore database');
  return list(result.data)[0] || null;
}

// «Solo se è ancora quella letta» si controlla sulla colonna updated_at, che l'archivio
// riscrive da sé a ogni modifica (un automatismo delle tabelle della sezione). Qui la si
// manda comunque, diversa a ogni scrittura: se quell'automatismo dovesse mancare la riga
// cambierebbe versione lo stesso, e il controllo non diventerebbe, in silenzio, sempre vero.
const nextVersion = () => new Date().toISOString().replace('Z', `${String(crypto.randomInt(1000)).padStart(3, '0')}Z`);

// Riscrive un documento solo se è ancora quello letto (stessa updated_at). Restituisce la
// risposta dell'archivio: un elenco vuoto vuol dire che nel frattempo è cambiato.
async function patchDocIf(userId, doc, data, expectedUpdatedAt) {
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new Error('Versione del documento mancante');
  return rest(
    `${DOCS}?user_id=eq.${enc(userId)}&doc=eq.${enc(doc)}&updated_at=eq.${enc(expectedUpdatedAt)}&select=updated_at`,
    { method: 'PATCH', body: { data, updated_at: nextVersion() }, prefer: 'return=representation' }
  );
}

// Crea un documento. Restituisce la risposta dell'archivio: stato 409 se esiste già (lo ha
// creato nel frattempo un'altra richiesta), altrimenti la riga creata con la sua versione.
// `version` serve solo a rimettere al suo posto un documento appena tolto, identico a
// com'era: alla creazione l'archivio tiene la versione indicata (la cambia da sé solo a
// ogni modifica), così chi conosceva quel documento lo ritrova alla versione che conosceva.
function insertDoc(userId, doc, data, version) {
  return rest(`${DOCS}?select=updated_at`, {
    method: 'POST',
    body: { user_id: userId, doc, data, ...(version ? { updated_at: version } : {}) },
    prefer: 'return=representation'
  });
}

// Elimina UN documento di quell'utente, e solo se è ancora quello letto (stessa updated_at):
// un documento riscritto nel frattempo resta dov'è. Risponde true se lo ha tolto, false se
// non c'era più oppure era cambiato (chi chiama lo rilegge per sapere quale delle due).
// Senza un id utente valido, un nome preciso e la versione letta non parte nessuna richiesta:
// un'eliminazione senza filtri, o «alla cieca», non deve poter esistere. E vale solo se è
// l'archivio a dire che cosa ha tolto: una risposta che non lo dice è un errore.
async function deleteDocIf(userId, doc, expectedUpdatedAt) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (typeof doc !== 'string' || !doc || doc.length > 200) throw new Error('Documento non valido');
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new Error('Versione del documento mancante');
  const result = await rest(
    `${DOCS}?user_id=eq.${enc(userId)}&doc=eq.${enc(doc)}&updated_at=eq.${enc(expectedUpdatedAt)}&select=doc`,
    { method: 'DELETE', prefer: 'return=representation' }
  );
  if (!result.ok || !Array.isArray(result.data)) throw new Error('Errore database');
  return result.data.length > 0;
}

// ── Password ──────────────────────────────────────────────────────────
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;
const SCRYPT = { N: 16384, r: 8, p: 1 };

const newSalt = () => crypto.randomBytes(16).toString('base64');

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), Buffer.from(String(salt), 'base64'), 32, SCRYPT).toString('base64');
}

function samePassword(password, row) {
  if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD) return false;
  if (!row || typeof row.salt !== 'string' || typeof row.hash !== 'string') return false;
  const given = Buffer.from(hashPassword(password, row.salt), 'base64');
  const saved = Buffer.from(row.hash, 'base64');
  return given.length === saved.length && crypto.timingSafeEqual(given, saved);
}

// La password che il cliente sceglie (decisione del coach del 2 dicembre):
//   - almeno 10 caratteri;
//   - non una delle password più usate (elenco qui sotto, italiane comprese), confrontata in
//     minuscolo, anche senza i numeri o i segni in fondo («Juventus1897» vale «juventus») e
//     senza spazi, trattini, punti e trattini bassi;
//   - senza il nome o il cognome del cliente (le parti di almeno 3 lettere, maiuscole e
//     accenti non contano);
//   - senza sequenze o ripetizioni semplici: 5 caratteri di fila in ordine («12345», «abcde»,
//     «54321») o vicini sulla tastiera («qwert», «asdfg»), 4 caratteri uguali di fila
//     («aaaa»), un carattere che da solo è più di metà della password, meno di 4 caratteri
//     diversi, oppure la stessa parte ripetuta («ciaociao»).
// La password temporanea la genera il server (generatePassword) e non passa di qui.
const COMMON_PASSWORDS = new Set(`
password passw0rd p4ssw0rd p@ssw0rd p@ssword passwd pass1234 password1 password12 password123
qwerty qwertyuiop qwertz qwertzuiop azerty azertyuiop asdfgh asdfghjkl zxcvbn zxcvbnm yxcvbnm
qwerty1 qwerty123 qwertyu 1q2w3e4r 1q2w3e4r5t 1q2w3e4r5t6y 1qaz2wsx 1qaz2wsx3edc qazwsx qazwsxedc
zaq12wsx zaq1zaq1 qweasd qweasdzxc qwe123 123qwe 1234qwer asd123 abc123 abcd1234 a1b2c3d4 aa123456
0123456789 1234567890 12345678901 123456789a 0987654321 9876543210 1111111111 0000000000 2222222222
1122334455 1234512345 1231231231 1212121212 1029384756 0102030405 1357924680 9999999999 5555555555
iloveyou iloveu loveyou loveme lovely mylove letmein welcome welcome1 admin admin123 administrator
root toor master monkey dragon football baseball basketball soccer hockey superman batman spiderman
starwars pokemon princess sunshine shadow michael jennifer jordan hunter ranger buster thomas tigger
harley hello hello123 freedom whatever trustno1 computer internet secret secret123 changeme default
guest login access test test123 testing google samsung apple iphone android facebook instagram
whatsapp youtube netflix chocolate cookie butterfly flower summer winter spring autumn charlie
jessica ashley amanda nicole matthew joshua anthony william maggie ginger cheese pepper orange
banana purple yellow silver golden diamond killer hacker ninja matrix mustang porsche mercedes
yankees liverpool chelsea arsenal barcelona realmadrid manchester babygirl angel angels forever
friends heaven blink182 michelle jasmine qwertyuiop123 passwordpassword myspace linkedin
ciao ciaociao ciaobella ciaone ciaoamore ciaomamma amore amoremio amoreamore ilmioamore tiamo
tiamotanto tiamodavvero tvb tvtb tvukdb tesoro tesoromio tesorino cucciolo cucciola cucciolotto
principessa principe stella stellina stellamia luna sole mare cielo fiore angelo angioletto
bambino bambina mamma papa mammaepapa mammamia famiglia lamiafamiglia italia italiano italiana
roma milano napoli torino palermo genova bologna firenze venezia bari catania verona padova
trieste brescia sardegna sicilia calabria puglia toscana juventus juve forzajuve forzajuventus
finoallafine inter forzainter internazionale milan forzamilan acmilan forzanapoli lazio
forzalazio forzaroma asroma fiorentina forzaviola granata sampdoria genoa atalanta cagliari
parola parolachiave parolasegreta segreto segreta chiave accesso entra entrare benvenuto
benvenuta buongiorno buonanotte buonasera grazie prego calcio pallone vespa ferrari lamborghini
pizza pasta spaghetti lasagna gelato nutella cioccolato cioccolata caffe cappuccino vino birra
gatto gattino gattina micio micia cane cagnolino cagnolina pippo pluto topolino topolina paperino
minnie biancaneve cenerentola cicciobello ciccio cicciopasticcio totti maradona vasco ligabue
sempre persempre felicita felice speranza libero liberta destino dolce dolcezza bellissima
bellissimo bella bello carina carino orsetto orsacchiotto coccinella farfalla margherita girasole
rosa primavera estate inverno autunno natale pasqua domenica lunedi venerdi sabato gennaio
febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre lavoro
ufficio scuola casa casamia lamiacasa portatile telefono cellulare posta utente nomeutente
amministratore sistema prova prova123 provaprova palestra fitness allenamento dieta coach
personaltrainer fitflow bodybuilding crossfit corsa running salute benessere forza forzaitalia
laura giulia giulio giuseppe giovanni giovanna francesco francesca alessandro alessandra alessio
andrea antonio antonella marco mario maria marta martina matteo michele michela luca lucia luigi
lorenzo leonardo davide daniele daniela federico federica fabio filippo gabriele giorgia giorgio
paolo paola pietro roberto roberta riccardo simone simona stefano stefania valentina valerio
vincenzo chiara claudia cristina elena elisa emma sara sofia silvia anna beatrice camilla carlo
domenico enrico emanuele gianluca giacomo ilaria irene massimo maurizio nicola nicoletta
salvatore sergio teresa tommaso aurora alice ginevra greta noemi rebecca viola mattia edoardo
christian manuel samuele diego tiziana patrizia rossella serena veronica monica barbara angela
rossi russo ferrari esposito bianchi romano colombo ricci marino greco bruno gallo conti deluca
mancini costa giordano rizzo lombardi moretti
`.trim().split(/\s+/));

// righe della tastiera (italiana, inglese, tedesca e francese) e delle cifre
const KEYBOARD_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertzuiop', 'yxcvbnm', 'azertyuiop', 'qsdfghjklm', 'wxcvbn'];
const RUN = 5;
const plain = value => String(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function isCommon(lower) {
  const variants = new Set([lower, lower.replace(/[\s._-]+/g, '')]);
  for (const value of [...variants]) {
    variants.add(value.replace(/\d+$/, ''));
    variants.add(value.replace(/[^a-z]+$/, ''));
    variants.add(value.replace(/^[^a-z]+|[^a-z]+$/g, ''));
  }
  return [...variants].some(value => COMMON_PASSWORDS.has(value));
}

function hasName(lower, names) {
  const parts = list(names).flatMap(name => (typeof name === 'string' ? plain(name).split(/[^a-z]+/) : []));
  return parts.some(part => part.length >= 3 && lower.includes(part));
}

function isSimple(lower) {
  const chars = [...lower];
  // 5 caratteri di fila in ordine, avanti o indietro (solo cifre con cifre, lettere con lettere)
  let up = 1;
  let down = 1;
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1];
    const b = chars[i];
    const kin = (/\d/.test(a) && /\d/.test(b)) || (/[a-z]/.test(a) && /[a-z]/.test(b));
    const step = b.codePointAt(0) - a.codePointAt(0);
    up = kin && step === 1 ? up + 1 : 1;
    down = kin && step === -1 ? down + 1 : 1;
    if (up >= RUN || down >= RUN) return true;
  }
  // 5 tasti vicini sulla stessa riga della tastiera, avanti o indietro
  for (const row of KEYBOARD_ROWS) {
    const back = [...row].reverse().join('');
    for (let i = 0; i + RUN <= row.length; i++) {
      if (lower.includes(row.slice(i, i + RUN)) || lower.includes(back.slice(i, i + RUN))) return true;
    }
  }
  if (/(.)\1{3}/su.test(lower)) return true;                     // «aaaa», «1111»
  const counts = new Map();
  for (const c of chars) counts.set(c, (counts.get(c) || 0) + 1);
  if (Math.max(...counts.values()) * 2 > chars.length) return true;   // un carattere per più di metà
  if (counts.size < 4) return true;                                // «ababababab», «1212121212»
  return /^(.+)\1+$/su.test(lower);                               // «ciaociao», «marco1marco1»
}

/** il motivo per cui la password scelta non va bene, oppure '' se va bene */
function passwordProblem(password, names = []) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return `La password deve avere almeno ${MIN_PASSWORD} caratteri.`;
  if (password.length > MAX_PASSWORD) return 'La password è troppo lunga.';
  const lower = plain(password);
  if (isCommon(lower)) return 'Questa password è troppo comune: scegline una meno facile da indovinare.';
  if (hasName(lower, names)) return 'La password non deve contenere il tuo nome o cognome.';
  if (isSimple(lower)) return 'Evita sequenze o ripetizioni come «12345» o «aaaa».';
  return '';
}

// senza caratteri che si confondono (0/O, 1/l/I): es. «Kp7m-Rt4x-9Wqe»
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generatePassword() {
  const chars = Array.from({ length: 12 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12)].map(group => group.join('')).join('-');
}

// ── Tentativi sbagliati ───────────────────────────────────────────────
// Dopo 5 errori di fila l'accesso si blocca per 5 minuti; ogni errore successivo
// raddoppia l'attesa, fino a un'ora. Un ingresso riuscito azzera il conto.
const MAX_FAILS = 5;
const lockMinutes = failed => (failed < MAX_FAILS ? 0 : Math.min(60, 5 * 2 ** (failed - MAX_FAILS)));
// Dopo 20 errori di fila l'accesso si FERMA: nessun ingresso, nemmeno con la password
// giusta, finché il trainer non crea una nuova password temporanea (che azzera il conto).
// Il conto resta nella colonna failed_count: non si scrive mai una data di blocco «infinita».
const STOP_FAILS = 20;
const isStopped = row => (Number(row?.failed_count) || 0) >= STOP_FAILS;

// ── Scadenza della password temporanea ────────────────────────────────
// Una password temporanea vale 7 giorni da quando il trainer l'ha creata: dopo, se il
// cliente non l'ha ancora usata per sceglierne una propria (must_change ancora vero),
// non fa più entrare. Il momento della creazione sta nella colonna «usage» (usage.tempSetAt):
// updated_at cambia a ogni modifica e created_at resta quello del primo accesso. Chi riscrive
// «usage» (il conto delle foto) deve lasciare com'è tutto il resto: vedi usageKept.
// Una riga senza tempSetAt (creata prima di questa regola) conta dalla sua created_at: nel
// dubbio la password scade prima, mai dopo.
const TEMP_DAYS = 7;
const TEMP_MS = TEMP_DAYS * 86400000;

/** quando è stata creata la password temporanea (in millesimi di secondo), oppure NaN */
function tempSetTime(row) {
  const saved = isObject(row?.usage) && typeof row.usage.tempSetAt === 'string' ? Date.parse(row.usage.tempSetAt) : NaN;
  return Number.isFinite(saved) ? saved : (typeof row?.created_at === 'string' ? Date.parse(row.created_at) : NaN);
}

/** la password temporanea di questa riga non vale più? (solo finché il cliente deve sceglierne una) */
function tempExpired(row, now = Date.now()) {
  if (row?.must_change !== true) return false;
  const at = tempSetTime(row);
  return !(Number.isFinite(at) && now < at + TEMP_MS);
}

/** «usage» senza il conto delle foto (day, photos, busy): quello che chi conta le foto deve lasciare com'è */
function usageKept(row) {
  if (!isObject(row?.usage)) return {};
  const { day, photos, busy, ...rest } = row.usage;
  return rest;
}

// ── Sessioni ──────────────────────────────────────────────────────────
// Dopo l'ingresso il telefono riceve un codice casuale e lo rimanda a ogni richiesta:
// la password non resta sul telefono. Sul server c'è solo l'impronta del codice.
const SESSION_DAYS = 90;
// La sessione aperta con la password TEMPORANEA serve solo a sceglierne una propria (e a
// uscire): dura pochi minuti. Chi chiude la pagina a metà e la riapre più tardi deve
// rimettere la password temporanea; chi usa dopo lo stesso dispositivo non può più
// sceglierla al posto del cliente.
const LIMITED_MS = 30 * 60_000;
const MAX_SESSIONS = 5;
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('base64url');

function newSession(limited = false, now = Date.now()) {
  const value = crypto.randomBytes(32).toString('base64url');
  const exp = now + (limited ? LIMITED_MS : SESSION_DAYS * 86400000);
  return { value, record: { h: sha256(value), exp, ...(limited ? { limited: true } : {}) } };
}

const liveSessions = (row, now = Date.now()) =>
  list(row?.sessions).filter(s => isObject(s) && typeof s.h === 'string' && Number(s.exp) > now);

function findSession(row, value, now = Date.now()) {
  if (typeof value !== 'string' || value.length < 20 || value.length > 100) return null;
  const h = sha256(value);
  return liveSessions(row, now).find(s => s.h === h) || null;
}

// ── Righe ─────────────────────────────────────────────────────────────
const rowFilter = (userId, clientId) => `user_id=eq.${enc(userId)}&client_id=eq.${enc(clientId)}`;

// L'accesso di un cliente, oppure null se non c'è. «Non c'è» vale solo quando lo dice
// l'archivio (nessuna riga, o tabella non ancora creata): una lettura non riuscita è un
// errore, mai un «accesso non creato».
async function readAccess(userId, clientId) {
  const result = await rest(`${TABLE}?${rowFilter(userId, clientId)}&select=*`);
  if (tableMissing(result)) return null;
  if (!result.ok) throw new Error('Errore database');
  return list(result.data)[0] || null;
}

// Con `missingOk` una tabella che non esiste vale come elenco vuoto (serve alla copia
// dei dati, che deve riuscire anche se la sezione è installata solo in parte).
async function listAccess(userId, { missingOk = false } = {}) {
  const result = await restAll(`${TABLE}?user_id=eq.${enc(userId)}&select=client_id,must_change,created_at,last_login_at,locked_until,failed_count,usage&order=client_id.asc`, 'client_id');
  if (missingOk && tableMissing(result)) return [];
  if (!result.ok) throw new Error('Errore database');
  return list(result.data);
}

async function insertAccess(row) {
  const result = await rest(`${TABLE}?select=*`, { method: 'POST', body: row, prefer: 'return=representation' });
  if (result.status === 409) return null;
  if (!result.ok) throw new Error('Errore database');
  return list(result.data)[0] || null;
}

// L'UNICO modo di modificare la riga di un accesso: scrive solo se la riga è ancora
// quella letta (`expectedUpdatedAt` è la sua updated_at, che cambia a ogni modifica).
// Restituisce la riga scritta, oppure null se nel frattempo un'altra richiesta l'ha
// cambiata (o tolta): in quel caso non è stato scritto nulla.
async function patchAccessIf(userId, clientId, patch, expectedUpdatedAt) {
  // senza la versione letta non si scrive: una modifica «alla cieca» non deve poter partire
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new Error('Versione della riga mancante');
  const result = await rest(
    `${TABLE}?${rowFilter(userId, clientId)}&updated_at=eq.${enc(expectedUpdatedAt)}&select=*`,
    { method: 'PATCH', body: { ...patch, updated_at: nextVersion() }, prefer: 'return=representation' }
  );
  if (!result.ok) throw new Error('Errore database');
  return list(result.data)[0] || null;
}

// Modifica la riga partendo SEMPRE da com'è adesso. `change(riga)` restituisce le colonne
// da scrivere, oppure null se non c'è (più) nulla da scrivere. Se un'altra richiesta cambia
// la riga nel frattempo, la si rilegge e si ricalcola: al massimo ACCESS_TRIES volte.
// `first` è la riga già letta da chi chiama; senza (undefined) la si legge qui, e conviene
// quando si sa già che quella in mano è superata.
// Va usata solo dove ripetere è innocuo (chiudere una sessione, contare una foto, rinnovare
// la password): mai per provare di nuovo una password.
//   { row, written: true }    scritta
//   { row, written: false }   nulla da scrivere (row = null: l'accesso non c'è più)
//   { lost: true, … }         la riga continuava a cambiare: non è stato scritto nulla
const ACCESS_TRIES = 3;
async function updateAccess(userId, clientId, first, change) {
  let row = first;
  for (let attempt = 0; attempt < ACCESS_TRIES; attempt++) {
    if (attempt > 0 || row === undefined) row = await readAccess(userId, clientId);
    const patch = row ? change(row) : null;
    if (!patch) return { row: row || null, written: false };
    const saved = await patchAccessIf(userId, clientId, patch, row.updated_at);
    if (saved) return { row: saved, written: true };
  }
  return { row: null, written: false, lost: true };
}

async function deleteAccess(userId, clientId) {
  const result = await rest(`${TABLE}?${rowFilter(userId, clientId)}`, { method: 'DELETE', prefer: 'return=minimal' });
  if (!result.ok) throw new Error('Errore database');
}

/**
 * quello che il trainer può sapere di un accesso: mai impronte né sessioni.
 * stopped: fermo dopo 20 errori di fila (serve una nuova password temporanea);
 * tempExpiresAt / tempExpired: scadenza della password temporanea, solo finché il cliente
 * deve ancora sceglierne una propria (altrimenti null e false)
 */
const publicAccess = row => {
  const now = Date.now();
  const mustChange = row.must_change === true;
  const at = mustChange ? tempSetTime(row) : NaN;
  return {
    clientId: row.client_id,
    mustChange,
    createdAt: row.created_at || '',
    lastLoginAt: row.last_login_at || null,
    locked: Boolean(row.locked_until && Date.parse(row.locked_until) > now),
    stopped: isStopped(row),
    tempExpiresAt: Number.isFinite(at) ? new Date(at + TEMP_MS).toISOString() : null,
    tempExpired: tempExpired(row, now)
  };
};

module.exports = {
  rest, restAll, enc, list, isObject, hasSection, readDoc, patchDocIf, insertDoc, deleteDocIf,
  MIN_PASSWORD, MAX_PASSWORD, MAX_FAILS, STOP_FAILS, TEMP_DAYS, TEMP_MS, MAX_SESSIONS, SESSION_DAYS, LIMITED_MS, ACCESS_TRIES,
  COMMON_PASSWORDS, newSalt, hashPassword, samePassword, passwordProblem, generatePassword, lockMinutes,
  isStopped, tempSetTime, tempExpired, usageKept,
  sha256, newSession, liveSessions, findSession,
  readAccess, listAccess, insertAccess, patchAccessIf, updateAccess, deleteAccess, publicAccess
};
