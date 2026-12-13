// Sezione «Alimentazione e allenamento»: il consenso del cliente.
//
// Nel portale il cliente registra peso, misure e foto: sono dati sulla salute, e per
// trattarli serve il suo consenso esplicito. Glielo chiede il portale al primo ingresso
// (dopo la password); senza, non si legge e non si registra nulla.
//
// ┌──────────────────────────────────────────────────────────────────────────────┐
// │ IL TESTO QUI SOTTO È UNA BOZZA: va fatto controllare a un consulente privacy  │
// │ prima di pubblicare. A ogni modifica del testo va cambiata CONSENT_VERSION:   │
// │ così chi aveva accettato la versione di prima lo rilegge e lo riaccetta.      │
// └──────────────────────────────────────────────────────────────────────────────┘
//
// DOVE VIENE REGISTRATO (tabella coaching_client_consent, leggibile solo con la chiave
// di servizio: dal browser non la scrive né il cliente né il trainer)
//   - quale versione del testo è stata accettata e quando
//   - se e quando il consenso è stato ritirato
//   - la storia: ogni consenso dato o ritirato, con data, versione e chi era indicato
//     nel testo come titolare (nome, studio e indirizzo del coach in quel momento)
// Il testo dice chi è il titolare con il nome del coach: finché nelle Impostazioni del
// trainer il nome manca, il consenso non si chiede e non si registra (lo controllano
// coaching-portal, che non mostra il testo, e coaching-access, che non crea l'accesso).
// La riga resta anche se il trainer toglie o rinnova la password del cliente: serve a
// poter dimostrare il consenso finché esistono i dati raccolti. Sparisce quando il
// trainer elimina il cliente dalla sezione o il proprio account.
'use strict';

const { rest, restAll, enc, list, isObject } = require('./coaching-auth');
const { tableMissing } = require('./supabase');

const TABLE = 'coaching_client_consent';
// È la versione con cui la sezione viene pubblicata la prima volta: le correzioni al testo
// fatte prima di allora non la cambiano, perché nessun cliente l'ha ancora accettata.
const CONSENT_VERSION = '2026-12-01';
const MAX_HISTORY = 30;

const clean = (value, max = 120) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * Chi compare nel testo come titolare: nome, studio e indirizzo del coach, ripuliti.
 * `coach` viene dalle impostazioni del trainer. Senza `name` il titolare non è indicato.
 */
function controllerOf(coach) {
  return { name: clean(coach?.name), brand: clean(coach?.brand), email: clean(coach?.email, 200) };
}

/** Il testo che il cliente legge prima di acconsentire. `coach` viene dalle impostazioni del trainer. */
function consentTerms(coach) {
  const { name, brand, email } = controllerOf(coach);
  // Il titolare si riconosce dal nome: il solo nome dello studio non basta (di partenza è
  // quello della piattaforma). Alla sezione serve quindi il nome del coach nelle Impostazioni.
  const signed = name ? (brand && brand !== name ? `${name} (${brand})` : name) : '';
  const who = signed ? `${signed}, il tuo coach, ti segue` : 'Il tuo coach ti segue';
  const contact = email
    ? ` Per qualsiasi richiesta sui tuoi dati puoi scrivere a ${email}.`
    : ' Per qualsiasi richiesta sui tuoi dati puoi rivolgerti direttamente al tuo coach.';
  return {
    version: CONSENT_VERSION,
    title: 'I tuoi dati e il tuo consenso',
    intro: 'Qui registri informazioni personali, e alcune riguardano la tua salute. Prima di cominciare leggi come vengono usate.',
    points: [
      {
        title: 'Chi usa i tuoi dati',
        text: `${who} nel percorso di alimentazione e allenamento ed è il titolare del trattamento: decide a cosa servono i tuoi dati e ne risponde.${contact}`
      },
      {
        title: 'Quali dati',
        text: 'Quelli che registri tu: i pasti che segni come fatti, il peso, le misure del corpo, le risposte ai check-in (per esempio energia, fame e sonno), le note, i carichi degli allenamenti e le foto dei check-in. E quelli che il tuo coach annota per seguirti: per esempio età, altezza, obiettivo, eventuali allergie, intolleranze o infortuni. Peso, misure, foto, allergie e infortuni sono dati che riguardano la salute.'
      },
      {
        title: 'A cosa servono',
        text: 'A preparare e adattare il tuo piano alimentare e la tua scheda di allenamento, e a seguire i tuoi progressi. Non vengono usati per pubblicità e non vengono ceduti ad altri.'
      },
      {
        title: 'Chi li vede e dove stanno',
        text: 'Li vedete tu e il tuo coach. Sono conservati sui server dei fornitori tecnici della piattaforma FitFlow, che li custodiscono soltanto per farla funzionare. Le foto stanno in un archivio privato, senza indirizzi pubblici.'
      },
      {
        title: 'Per quanto tempo',
        text: 'Per la durata del tuo percorso con il coach. Puoi chiedere in ogni momento che vengano cancellati.'
      },
      {
        title: 'I tuoi diritti',
        text: 'Puoi chiedere al tuo coach di vedere i tuoi dati, correggerli, riceverne una copia o farli cancellare. Puoi ritirare questo consenso quando vuoi dal Profilo: da quel momento qui non si registra e non si consulta più nulla finché non lo dai di nuovo; per far cancellare ciò che hai già registrato devi chiederlo al tuo coach. Puoi anche rivolgerti al Garante per la protezione dei dati personali (www.garanteprivacy.it).'
      }
    ],
    // l'elenco tra parentesi è lo stesso dell'ultima frase di «Quali dati»: vanno cambiati insieme
    accept: 'Ho letto e do il mio consenso al trattamento dei miei dati, compresi quelli sulla salute (peso, misure, foto, allergie e infortuni), per le finalità descritte qui sopra.'
  };
}

// ── Righe ─────────────────────────────────────────────────────────────
const rowFilter = (userId, clientId) => `user_id=eq.${enc(userId)}&client_id=eq.${enc(clientId)}`;

async function readConsent(userId, clientId) {
  const result = await rest(`${TABLE}?${rowFilter(userId, clientId)}&select=*`);
  if (!result.ok) throw new Error('Errore database');
  return list(result.data)[0] || null;
}

/** vale solo il consenso dato alla versione attuale del testo e non ritirato */
const isCurrent = row => isObject(row) && row.version === CONSENT_VERSION && Boolean(row.given_at) && !row.withdrawn_at;

const historyOf = row => list(row?.history).filter(isObject).slice(-(MAX_HISTORY - 1));

async function write(userId, clientId, existing, patch) {
  if (existing) {
    const result = await rest(`${TABLE}?${rowFilter(userId, clientId)}&select=*`, { method: 'PATCH', body: patch, prefer: 'return=representation' });
    if (!result.ok) throw new Error('Errore database');
    return list(result.data)[0] || null;
  }
  const created = await rest(`${TABLE}?select=*`, { method: 'POST', body: { user_id: userId, client_id: clientId, ...patch }, prefer: 'return=representation' });
  // creata nello stesso istante da un altro dispositivo: vale come già esistente
  if (created.status === 409) return write(userId, clientId, true, patch);
  if (!created.ok) throw new Error('Errore database');
  return list(created.data)[0] || null;
}

// `coach` sono i dati del coach che il cliente ha appena letto nel testo: restano scritti
// nella storia, così si può sempre dire a chi è stato dato il consenso anche se in seguito
// il coach cambia nome o studio.
async function giveConsent(userId, clientId, coach, now = new Date()) {
  const controller = controllerOf(coach);
  // un consenso senza titolare indicato non si registra: chi chiama lo controlla prima
  if (!controller.name) throw new Error('Titolare del trattamento non indicato');
  const existing = await readConsent(userId, clientId);
  if (isCurrent(existing)) return existing;
  const at = now.toISOString();
  return write(userId, clientId, existing, {
    version: CONSENT_VERSION,
    given_at: at,
    withdrawn_at: null,
    history: [...historyOf(existing), { event: 'dato', version: CONSENT_VERSION, at, controller }]
  });
}

async function withdrawConsent(userId, clientId, now = new Date()) {
  const existing = await readConsent(userId, clientId);
  if (!existing || existing.withdrawn_at) return existing;
  const at = now.toISOString();
  // il ritiro riguarda il consenso dato l'ultima volta: stesso titolare che il cliente aveva letto
  const given = list(existing.history).filter(event => isObject(event) && event.event === 'dato').pop();
  return write(userId, clientId, existing, {
    withdrawn_at: at,
    history: [...historyOf(existing), {
      event: 'ritirato', version: existing.version || '', at,
      ...(isObject(given?.controller) ? { controller: controllerOf(given.controller) } : {})
    }]
  });
}

// Con `missingOk` una tabella che non esiste vale come elenco vuoto (serve alla copia
// dei dati, che deve riuscire anche se la sezione è installata solo in parte).
async function listConsent(userId, { missingOk = false } = {}) {
  const result = await restAll(`${TABLE}?user_id=eq.${enc(userId)}&select=client_id,version,given_at,withdrawn_at,history&order=client_id.asc`, 'client_id');
  if (missingOk && tableMissing(result)) return [];
  if (!result.ok) throw new Error('Errore database');
  return list(result.data);
}

async function deleteConsent(userId, clientId) {
  const result = await rest(`${TABLE}?${rowFilter(userId, clientId)}`, { method: 'DELETE', prefer: 'return=minimal' });
  if (!result.ok) throw new Error('Errore database');
}

/** quello che il trainer (e la copia dei dati) può sapere del consenso di un cliente */
const publicConsent = row => ({
  clientId: row.client_id,
  version: row.version || '',
  givenAt: row.given_at || '',
  withdrawnAt: row.withdrawn_at || null,
  current: isCurrent(row),
  history: list(row.history).filter(isObject).map(event => ({
    event: String(event.event || ''), version: String(event.version || ''), at: String(event.at || ''),
    // chi era indicato come titolare nel testo letto dal cliente (null: non era ancora annotato)
    controller: isObject(event.controller) ? controllerOf(event.controller) : null
  }))
});

module.exports = {
  TABLE, CONSENT_VERSION, MAX_HISTORY, consentTerms, controllerOf,
  readConsent, isCurrent, giveConsent, withdrawConsent, listConsent, deleteConsent, publicConsent
};
