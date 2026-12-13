// Sezione «Alimentazione e allenamento»: la cartella privata delle foto dei check-in
// (Supabase Storage, «coaching-photos»), usata con la chiave di servizio.
//
// Percorso dei file:  <id del trainer>/<id del cliente>/<nome della foto>-full | -thumb
//
// Qui stanno le operazioni che riguardano le foto di un trainer nel loro insieme:
//   - l'elenco e la lettura, per la copia dei suoi dati
//   - lo svuotamento della cartella, quando elimina l'account
//   - lo svuotamento della cartella di un cliente, quando lo elimina dalla sezione
//   - l'eliminazione delle foto di un check-in, quando elimina quel check-in
// e quelle che servono al portale del cliente oltre al caricamento: rileggere una sua
// foto, misurare quanto occupa la sua cartella (per il tetto totale) e togliere il file
// appena caricato se nel frattempo il suo accesso è stato tolto.
// Le righe delle tabelle spariscono da sole con l'account (on delete cascade); i file
// di Storage no, e vanno tolti passando da Storage: cancellarli con una query
// lascerebbe i file veri al loro posto.
//
// Ogni percorso parte SEMPRE dall'id del trainer verificato: da qui non si può
// leggere né togliere nulla dalla cartella di un altro.
//
// QUANDO STORAGE NON RISPONDE BENE
// Un guasto non vuol mai dire «non c'è nulla»: una foto risulta assente solo se Storage lo
// dice in modo esplicito. Per i guasti di un momento (errore 5xx, troppe richieste, rete
// caduta) ogni richiesta si ripete due volte prima di arrendersi con un errore.
'use strict';

const { getEnv } = require('./utils');
const { isUserId } = require('./supabase');

const PHOTO_BUCKET = 'coaching-photos';
const PAGE = 1000;       // voci per lettura: è anche il massimo che Storage elimina in una richiesta
const MAX_ROUNDS = 100;  // per non girare all'infinito se qualcosa non torna
const MAX_DEPTH = 4;     // trainer / cliente / foto, con un po' di margine
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
// Quante cartelle di clienti si lavorano insieme: una alla volta, con tanti clienti, non si
// finirebbe nel tempo concesso a una funzione; tutte insieme sarebbero troppe richieste.
const PARALLEL = 6;
// Le attese (in millesimi di secondo) prima del secondo e del terzo tentativo di una richiesta
const timing = { waits: [150, 400] };

/** il nome di una foto, come lo sceglie il portale del cliente */
const PHOTO_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const transient = status => status >= 500 || status === 429;

const baseUrl = () => `${getEnv('SUPABASE_URL').replace(/\/$/, '')}/storage/v1`;
const serviceHeaders = () => {
  const key = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  return { apikey: key, Authorization: `Bearer ${key}` };
};

// Una richiesta a Storage con risposta JSON. Un guasto di un momento (5xx, 429, rete
// caduta) si ritenta; ogni altra risposta torna a chi chiama così com'è.
async function storageJson(path, { method = 'POST', body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= timing.waits.length;
    let result = null;
    try {
      const response = await fetch(`${baseUrl()}/${path}`, {
        method,
        headers: { ...serviceHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
      result = { status: response.status, ok: response.ok, data, text };
    } catch (error) {
      if (last) throw error;
    }
    if (result && (result.ok || !transient(result.status) || last)) return result;
    await sleep(timing.waits[attempt]);
  }
}

// Lavora gli elementi a gruppi di `limit` insieme e restituisce i risultati nello stesso
// ordine. Al primo errore non ne comincia altri, aspetta quelli già partiti e solo allora
// segnala l'errore: nessuna richiesta resta in giro dopo la risposta.
async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  let failed = null;
  const runner = async () => {
    while (!failed && next < items.length) {
      const at = next++;
      try {
        results[at] = await work(items[at], at);
      } catch (error) {
        failed = failed || { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runner));
  if (failed) throw failed.error;
  return results;
}

// La cartella delle foto non esiste (la sezione non è stata installata nell'archivio).
// Vale SOLO se Storage lo dice in modo esplicito: un indirizzo sbagliato o un guasto
// non devono mai passare per «non c'è nulla da eliminare».
function bucketMissing(result) {
  if (result.ok) return false;
  const said = `${result.data?.error || ''} ${result.data?.message || ''} ${result.data?.code || ''}`;
  return /bucket not found|nosuchbucket/i.test(said);
}

// La foto chiesta non esiste. Anche questo vale SOLO se lo dice Storage, che per un file
// assente risponde 404 (oppure 400, nelle versioni di prima) con un corpo che lo dichiara:
// statusCode 404, errore «not_found», codice «NoSuchKey» o messaggio «Object not found».
// Un 404 senza quel corpo arriva da qualcos'altro (indirizzo sbagliato, servizio non
// raggiungibile) ed è un guasto, come ogni altra risposta negativa.
function objectMissing(status, text) {
  if (status !== 404 && status !== 400) return false;
  let said = null;
  try { said = text ? JSON.parse(text) : null; } catch (_) { said = null; }
  if (!said || typeof said !== 'object' || Array.isArray(said)) return false;
  if (String(said.statusCode ?? '') === '404') return true;
  if ([said.error, said.code].some(word => typeof word === 'string' && /^(not_found|nosuchkey)$/i.test(word))) return true;
  if (typeof said.message === 'string' && /object not found|specified key does not exist/i.test(said.message)) return true;
  return bucketMissing({ ok: false, data: said });
}

function fail(what, result) {
  // Il dettaglio resta nei log del server
  console.error(`[coaching-storage] ${what} → ${result.status} ${String(result.text || '').slice(0, 200)}`);
  throw new Error('Errore archivio foto');
}

// Le voci dentro una cartella (un livello solo). I file hanno un id, le sottocartelle no.
// Risponde null se la cartella delle foto non esiste.
async function listFolder(prefix, offset = 0) {
  const result = await storageJson(`object/list/${PHOTO_BUCKET}`, {
    body: { prefix, limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } }
  });
  if (bucketMissing(result)) return null;
  if (!result.ok || !Array.isArray(result.data)) fail('elenco', result);
  return result.data.filter(entry => entry && typeof entry.name === 'string' && entry.name !== '' && !entry.name.includes('/'));
}

const isFile = entry => entry.id !== null && entry.id !== undefined;

// Toglie i file indicati (al massimo PAGE per volta) e dice quanti ne ha tolti davvero.
// Un file che non c'è (più) non è un errore: semplicemente non viene contato.
async function removeFiles(root, paths) {
  if (!paths.every(path => path.startsWith(`${root}/`))) throw new Error('Percorso fuori dalla cartella del trainer');
  const result = await storageJson(`object/${PHOTO_BUCKET}`, { method: 'DELETE', body: { prefixes: paths } });
  // la cartella delle foto non esiste: non c'è nessun file da togliere
  if (bucketMissing(result)) return 0;
  if (!result.ok) fail('eliminazione', result);
  return Array.isArray(result.data) ? result.data.length : paths.length;
}

// Svuota una cartella: legge le prime voci, toglie i file, scende nelle sottocartelle,
// e rilegge dall'inizio finché non resta nulla. Si rilegge sempre dall'inizio perché
// quello che è stato letto è stato appena eliminato. `width` dice quante sottocartelle
// lavorare insieme: più di una solo per le cartelle dei clienti, più in giù una alla volta.
async function emptyFolder(root, prefix, depth, width = 1) {
  let removed = 0;
  let stuck = false;   // un giro in cui i file letti non risultano tolti
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const entries = await listFolder(prefix);
    if (!entries || !entries.length) return removed;
    const files = entries.filter(isFile).map(entry => `${prefix}/${entry.name}`);
    const folders = entries.filter(entry => !isFile(entry)).map(entry => `${prefix}/${entry.name}`);
    // Più in profondità di così non si scende: meglio fermarsi che lasciare file senza saperlo
    if (depth === 0 && folders.length) throw new Error('Cartelle delle foto troppo annidate');
    let progress = 0;
    if (files.length) progress += await removeFiles(root, files);
    const inside = await mapLimit(folders, width, folder => emptyFolder(root, folder, depth - 1));
    for (const count of inside) progress += count;
    removed += progress;
    if (!progress) {
      // Restano solo sottocartelle vuote: va bene così
      if (!files.length) return removed;
      // File letti ma che non risultano tolti. Può darsi che li avesse già tolti un primo
      // tentativo di cui si è persa la risposta: si rilegge una volta per vedere. Se ci
      // sono ancora ci si ferma con un errore, così chi chiama può ripetere tutto.
      if (stuck) throw new Error('Foto non eliminate');
      stuck = true;
      continue;
    }
    stuck = false;
    // Cartella letta per intero e svuotata senza scarti: non serve rileggerla
    if (prefix !== root && entries.length < PAGE && !folders.length && progress === files.length) return removed;
  }
  throw new Error('Troppe foto da eliminare in una volta');
}

// Elimina tutte le foto del trainer. Risponde quante ne ha tolte (0 anche quando la
// cartella delle foto non esiste). La cartella del trainer viene riletta alla fine:
// si esce senza errori solo quando risulta vuota.
async function deleteTrainerPhotos(userId) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  return emptyFolder(userId, userId, MAX_DEPTH, PARALLEL);
}

// L'id di un cliente diventa il nome della sua cartella: non può essere «.» o «..» né
// contenere barre, altrimenti il percorso uscirebbe dalla cartella del cliente (o del
// trainer). FitFlow non crea mai id così: possono arrivare solo da dati scritti a mano.
const CLIENT_FOLDER_RE = /^[^/\\]{1,120}$/;
const validClientFolder = clientId => typeof clientId === 'string' && CLIENT_FOLDER_RE.test(clientId)
  && clientId !== '.' && clientId !== '..';

// Elimina tutte le foto di UN cliente del trainer (il trainer lo ha eliminato dalla sezione):
// anche quelle rimaste senza check-in, che l'app non saprebbe più nominare.
// Risponde quante ne ha tolte. Un nome di cartella non valido non ha foto da togliere.
async function deleteClientPhotos(userId, clientId) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validClientFolder(clientId)) return 0;
  const folder = `${userId}/${clientId}`;
  return emptyFolder(folder, folder, MAX_DEPTH);
}

// Elimina le foto indicate di UN cliente (quelle di un check-in che il trainer elimina):
// per ogni nome i due file, la foto intera e la miniatura. I nomi che non hanno la forma
// di una foto si ignorano. Risponde quanti file ha tolto davvero; ripetere la richiesta
// quando i file non ci sono più non è un errore.
async function deleteCheckinPhotos(userId, clientId, photoIds) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validClientFolder(clientId)) throw new Error('Cliente non valido');
  const names = [...new Set((Array.isArray(photoIds) ? photoIds : []).filter(id => typeof id === 'string' && PHOTO_ID_RE.test(id)))];
  if (!names.length) return 0;
  const folder = `${userId}/${clientId}`;
  return removeFiles(folder, names.flatMap(name => [`${folder}/${name}-full`, `${folder}/${name}-thumb`]));
}

// Tutte le voci di una cartella, una pagina alla volta fino a una pagina vuota
async function listAll(prefix) {
  const entries = [];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const page = await listFolder(prefix, entries.length);
    if (!page) return null;
    if (!page.length) return entries;
    entries.push(...page);
  }
  throw new Error('Troppe foto');
}

// Quanto occupa la cartella di UN cliente: numero di file, peso totale in byte e nomi dei
// file (per sapere se un caricamento sostituisce un file che c'è già). Si misura leggendo
// l'elenco di Storage, non con un conto tenuto a parte: il portale rimanda lo stesso nome
// più volte, e le eliminazioni del trainer tolgono file senza passare da qui.
// Risponde null se la cartella delle foto non esiste.
async function clientPhotoUsage(userId, clientId) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validClientFolder(clientId)) throw new Error('Cliente non valido');
  const entries = await listAll(`${userId}/${clientId}`);
  if (!entries) return null;
  const files = entries.filter(isFile);
  return {
    files: files.length,
    bytes: files.reduce((sum, entry) => sum + (Number(entry.metadata?.size) || 0), 0),
    names: new Set(files.map(entry => entry.name))
  };
}

// Tutte le foto del trainer, per la copia dei dati: percorso dentro la sua cartella
// («cliente/foto-full»), peso e tipo, nell'ordine dell'elenco (per nome, cartella per
// cartella). Elenco vuoto se la cartella delle foto non esiste.
async function listTrainerPhotos(userId) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  const walk = async (prefix, depth, width) => {
    const entries = await listAll(prefix);
    if (!entries) return [];
    const parts = await mapLimit(entries, width, async entry => {
      const path = `${prefix}/${entry.name}`;
      if (isFile(entry)) {
        return [{
          path: path.slice(userId.length + 1),
          size: Number(entry.metadata?.size) || 0,
          type: typeof entry.metadata?.mimetype === 'string' ? entry.metadata.mimetype : ''
        }];
      }
      return depth > 0 ? walk(path, depth - 1, 1) : [];
    });
    return parts.flat();
  };
  return walk(userId, MAX_DEPTH, PARALLEL);
}

// Un percorso dentro la cartella del trainer, come lo restituisce l'elenco
const PHOTO_PATH_RE = /^[^/\\]{1,200}(\/[^/\\]{1,200}){0,4}$/;
const validPhotoPath = path => typeof path === 'string' && path.length <= 600 && PHOTO_PATH_RE.test(path)
  && !path.split('/').some(part => part === '.' || part === '..');

// Legge un file dalla cartella del trainer (percorso dentro la sua cartella) e dice com'è
// andata, senza mai confondere i tre casi:
//   { photo: { type, bytes } }   letto
//   { missing: true }            non esiste: lo ha detto Storage (vedi objectMissing)
//   { failed: 'che cosa' }       ogni altro esito: errore di Storage, rete caduta, risposta
//                                vuota, troppo grande o con dentro qualcosa che non è quello
//                                atteso. Prima di arrendersi riprova due volte.
// `problemWith(bytes)` è il controllo di chi chiama sul contenuto: restituisce il problema,
// oppure '' se va bene.
async function readPhoto(userId, path, problemWith = () => '') {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validPhotoPath(path)) throw new Error('Percorso della foto non valido');
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  let problem = '';
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${baseUrl()}/object/${PHOTO_BUCKET}/${userId}/${encoded}`, { headers: serviceHeaders() });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length) problem = 'risposta vuota';
        else if (bytes.length > MAX_PHOTO_BYTES) problem = 'foto oltre il peso massimo';
        else problem = String(problemWith(bytes) || '');
        if (!problem) return { photo: { type: String(response.headers?.get('content-type') || '').split(';')[0].trim(), bytes } };
      } else {
        const text = await response.text();
        if (objectMissing(response.status, text)) return { missing: true };
        problem = `${response.status} ${String(text || '').slice(0, 200)}`;
      }
    } catch (error) {
      problem = `rete: ${error?.message || error}`;
    }
    if (attempt >= timing.waits.length) break;
    await sleep(timing.waits[attempt]);
  }
  return { failed: problem || 'esito sconosciuto' };
}

// Legge una foto del trainer. Risponde null SOLO se la foto non esiste davvero (lo dice
// Storage, vedi objectMissing) o se il percorso non può essere di una sua foto. Per ogni
// altro esito (errore di Storage, rete caduta, risposta vuota o troppo grande) riprova
// due volte e poi si ferma con un errore: nella copia dei dati una foto che non si è
// riusciti a leggere non deve mai passare per una foto che non c'è più.
async function readTrainerPhoto(userId, path) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validPhotoPath(path)) return null;
  const read = await readPhoto(userId, path);
  if (read.photo) return read.photo;
  if (read.missing) return null;
  // Il dettaglio resta nei log del server
  console.error(`[coaching-storage] lettura foto → ${read.failed}`);
  throw new Error('Errore archivio foto');
}

// Toglie UN file appena caricato da un cliente (la foto intera oppure la miniatura): serve
// quando, a caricamento finito, si scopre che l'accesso di quel cliente non c'è più.
// Risponde quanti file ha tolto (0 se non c'era già più).
async function deleteClientPhotoFile(userId, clientId, photoId, size) {
  if (!isUserId(userId)) throw new Error('Id utente non valido');
  if (!validClientFolder(clientId)) throw new Error('Cliente non valido');
  if (typeof photoId !== 'string' || !PHOTO_ID_RE.test(photoId) || (size !== 'full' && size !== 'thumb')) throw new Error('Foto non valida');
  const folder = `${userId}/${clientId}`;
  return removeFiles(folder, [`${folder}/${photoId}-${size}`]);
}

module.exports = {
  PHOTO_BUCKET, PAGE, PARALLEL, PHOTO_ID_RE, validClientFolder,
  deleteTrainerPhotos, deleteClientPhotos, deleteCheckinPhotos, deleteClientPhotoFile,
  listTrainerPhotos, readTrainerPhoto, readPhoto, validPhotoPath, clientPhotoUsage,
  // per le prove
  _internal: { timing, objectMissing, mapLimit }
};
