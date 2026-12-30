// Chiffrement de bout en bout côté application : clés des conversations, déchiffrement des messages et fichiers.
// (Les primitives cryptographiques sont dans lib/e2e.js.)
//
// - Message direct : clé dérivée de ECDH entre les deux personnes.
// - Canal : clé AES aléatoire, créée par le premier membre qui l'ouvre, puis transmise automatiquement, chiffrée
//   pour chacun, à tous ceux qui ont le droit de lire le canal (tous les comptes s'il est public, ses membres s'il est privé).
import { E2E } from '../lib/e2e.js';
import { api, post } from './api.js';
import { state, bus, isDm, dmOther, channel } from './state.js';

// Comptes qui doivent détenir la clé d'un canal
const audience = ch => {
  const c = channel(ch);
  if (!c) return [];
  return [...state.users.values()].filter(u => !u.deactivated && (!c.private || c.members.includes(u.name)));
};

// Un canal supprimé puis recréé sous le même nom pendant qu'on était déconnecté a une autre clé : la nôtre ne vaut plus
// rien, et chiffrer avec elle rendrait nos messages illisibles. On suit donc toujours ce que dit le serveur.
export async function applyKeys({ mine, holders, dm }) {
  state.holders = holders;
  state.dmKeys = dm?.mine || {}; state.dmPeer = dm?.peer || {}; state.dmOwed = new Set(dm?.owed || []);
  const added = [];
  const forget = ch => { state.chKeys.delete(ch); delete state.cache[ch]; };
  for (const ch of [...state.chKeys.keys()]) if (!mine[ch]) forget(ch);
  await Promise.all(Object.entries(mine).map(async ([ch, entry]) => {
    const old = state.chKeys.get(ch);
    if (old?.ct === entry.wrapped.ct) return; // déjà déchiffrée
    try {
      const ck = await E2E.unwrapChannelKey(state.priv, entry.wrapped, entry.fromPub, ch);
      ck.ct = entry.wrapped.ct;
      const same = old && String(new Uint8Array(old.raw)) === String(new Uint8Array(ck.raw));
      if (old && !same) forget(ch);
      state.chKeys.set(ch, ck);
      if (!same) added.push(ch);
    } catch { if (old) forget(ch); console.warn('Clé illisible pour #' + ch); }
  }));
  return added;
}
export const reloadKeys = async () => applyKeys(await api('/api/keys'));

export async function keyFor(ch) {
  if (isDm(ch)) {
    const pub = state.users.get(dmOther(ch))?.pub;
    return pub ? E2E.dmKey(state.priv, pub, ch) : null;
  }
  return state.chKeys.get(ch)?.key || null;
}
// Anciennes clés d'une conversation privée, reçues après avoir perdu la mienne
const received = new Map(); // conversation -> { ct, keys: Promise }
function receivedKeys(ch) {
  const e = state.dmKeys[ch];
  if (!e) return Promise.resolve([]);
  if (received.get(ch)?.ct !== e.wrapped.ct) received.set(ch, { ct: e.wrapped.ct, keys: E2E.unwrapDmKeys(state.priv, e.wrapped, e.fromPub, ch).catch(() => []) });
  return received.get(ch).keys;
}
// Redonne à l'autre personne l'accès à nos anciens messages : les clés de cette conversation seulement
export async function giveAccess(ch) {
  const other = state.users.get(dmOther(ch));
  const raws = [...await Promise.all((other.oldPubs || []).map(p => E2E.oldDmKey(state.priv, p, ch))), ...(await receivedKeys(ch)).map(k => k.raw)];
  await post('/api/keys/dm', { channel: ch, toPub: other.pub, enc: await E2E.wrapDmKeys(state.priv, raws, other.pub, ch) });
}
// Ouvre un contenu reçu. Message direct : si l'un de nous a réinitialisé son mot de passe, il a changé de clé ;
// ce qui date d'avant s'ouvre avec l'une des précédentes.
export async function openWith(ch, fn) {
  const old = isDm(ch) ? state.users.get(dmOther(ch))?.oldPubs || [] : [];
  let error;
  for (const get of [() => keyFor(ch), ...[...old].reverse().map(p => () => E2E.dmKey(state.priv, p, ch))]) {
    try {
      const key = await get();
      if (!key) throw new Error('Clé de chiffrement indisponible');
      return await fn(key);
    } catch (e) { error = error || e; }
  }
  if (isDm(ch)) for (const { key } of await receivedKeys(ch)) { try { return await fn(key); } catch {} }
  throw error;
}
// Clé publique du destinataire d'un message direct : jointe à l'envoi, pour que le serveur refuse un message chiffré avec
// une clé qu'il n'a plus
export const recipientPub = ch => (isDm(ch) ? state.users.get(dmOther(ch))?.pub : undefined);
export async function reloadUsers() { for (const u of (await api('/api/users')).users) state.users.set(u.name, u); }
export const hasKey = ch => isDm(ch) ? state.users.has(dmOther(ch)) : state.chKeys.has(ch);

// Le premier membre qui ouvre un canal sans clé la crée et la chiffre pour tous ceux qui doivent la recevoir.
// Une seule création à la fois par canal, et jamais d'après une copie hors ligne : une seconde clé rendrait
// illisibles les messages chiffrés avec elle.
const creating = new Map();
export function ensureChannelKey(ch) {
  if (isDm(ch) || state.stale || state.chKeys.has(ch) || (state.holders[ch] || []).length || !channel(ch)) return creating.get(ch) || Promise.resolve();
  if (!creating.has(ch)) creating.set(ch, createKey(ch).finally(() => creating.delete(ch)));
  return creating.get(ch);
}
async function createKey(ch) {
  const ck = await E2E.newChannelKey();
  const keys = {}, pubs = {};
  const targets = audience(ch);
  if (!targets.some(u => u.name === state.me)) targets.push(state.users.get(state.me));
  for (const { name, pub } of targets) { pubs[name] = pub; keys[name] = await E2E.wrapChannelKey(state.priv, ck.raw, pub, ch); }
  try {
    const r = await post('/api/keys', { channel: ch, keys, pubs });
    state.chKeys.set(ch, ck);
    state.holders[ch] = r.holders;
  } catch { (await reloadKeys()).forEach(c => bus.emit('key', c)); } // créée en même temps par quelqu'un, ou par un autre onglet : on récupère celle-là
}

// Partage les clés qu'on détient avec ceux qui ne les ont pas encore (nouveaux comptes, nouveaux membres).
// Délai aléatoire : quand plusieurs détenteurs sont connectés, un seul fait le travail.
let shareTimer;
export function scheduleShare() { clearTimeout(shareTimer); shareTimer = setTimeout(shareMissing, 300 + Math.random() * 1500); }
async function shareMissing() {
  for (const [ch, ck] of state.chKeys) {
    const have = new Set(state.holders[ch] || []);
    const missing = audience(ch).filter(u => !have.has(u.name));
    if (!missing.length) continue;
    const keys = {}, pubs = {};
    for (const { name, pub } of missing) { pubs[name] = pub; keys[name] = await E2E.wrapChannelKey(state.priv, ck.raw, pub, ch); }
    try { state.holders[ch] = (await post('/api/keys', { channel: ch, keys, pubs })).holders; } catch {}
  }
}

// Le contenu déchiffré vient du navigateur de l'auteur : chaque champ est remis au type attendu, pour qu'un message
// mal formé (client modifié, robot) ne casse pas l'affichage des autres.
const txt = v => (typeof v === 'string' ? v : '');
const num = v => (Number.isFinite(v) && v > 0 ? v : 0);
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const CLEAN = {
  file: f => ({ name: txt(f.name), type: txt(f.type), size: num(f.size), iv: txt(f.iv), ...(num(f.w) && num(f.h) ? { w: num(f.w), h: num(f.h) } : {}), ...(f.blur ? { blur: txt(f.blur) } : {}),
    ...(obj(f.voice) ? { voice: { duration: num(f.voice.duration), peaks: Array.isArray(f.voice.peaks) ? f.voice.peaks.slice(0, 100).map(num) : [] } } : {}) }),
  call: c => ({ ...c, kind: txt(c.kind), status: txt(c.status), duration: num(c.duration) }),
  shared: s => ({ ...s, user: txt(s.user), text: txt(s.text), ts: num(s.ts), id: num(s.id), ch: txt(s.ch), where: txt(s.where) }),
  poll: p => ({ ...p, question: txt(p.question), options: (Array.isArray(p.options) ? p.options : []).map(txt) }),
};

// Déchiffre un message reçu du serveur (en place). Les anciens messages d'avant le chiffrement sont marqués `legacy`.
export async function decryptMsg(m) {
  if (!m) return m;
  if (!m.enc) { m.legacy = true; if (m.file) m.atts = [m.file]; return m; }
  try {
    const p = await openWith(m.channel, key => E2E.decryptPayload(key, m.enc, m.channel));
    m.text = txt(p.text);
    // Pièces jointes : le serveur ne connaît que leur identifiant et leur taille, le reste est dans le message chiffré
    if (m.file) m.atts = [m.file, ...(m.files || [])].map((f, i) => ({ ...f, ...CLEAN.file(obj(i ? p.files?.[i - 1] : p.file) || {}), id: f.id, e2e: true }));
    for (const k of ['call', 'shared', 'poll']) if (obj(p[k])) m[k] = CLEAN[k](p[k]);
    m.locked = false;
  } catch { m.text = ''; m.locked = true; }
  return m;
}
// Le contenu à chiffrer d'un message déjà déchiffré (modification : les pièces jointes et le sondage sont conservés)
export const payloadOf = (m, text = m.text) => ({
  text, ...(m.atts?.length ? { file: fileMeta(m.atts[0]) } : {}), ...(m.atts?.length > 1 ? { files: m.atts.slice(1).map(fileMeta) } : {}),
  ...(m.shared ? { shared: m.shared } : {}), ...(m.poll ? { poll: m.poll } : {}),
});
export const decryptAll = list => Promise.all(list.map(decryptMsg));
// Clé d'un canal pas encore reçue (compte tout neuf, nouveau membre) : elle arrive en général en quelques
// secondes, partagée par un membre connecté. On l'attend un peu plutôt que d'échouer tout de suite.
export async function waitForKey(ch, ms = 8000) {
  if (isDm(ch) || state.chKeys.has(ch)) return;
  await ensureChannelKey(ch).catch(() => {});
  const end = Date.now() + ms;
  while (!state.chKeys.has(ch) && Date.now() < end) {
    await new Promise(r => setTimeout(r, 700));
    if (!state.chKeys.has(ch)) await reloadKeys().catch(() => {});
  }
}
export async function encryptFor(ch, payload) {
  await waitForKey(ch);
  const key = await keyFor(ch);
  if (!key) throw new Error(isDm(ch) ? 'Cette personne n’a pas de compte : impossible de lui écrire.' : 'La clé de chiffrement du canal n’est pas encore arrivée.');
  return E2E.encryptPayload(key, payload, ch);
}

// Fichiers chiffrés : téléchargés, déchiffrés dans le navigateur, puis affichés via une URL blob:.
// Les plus anciens sont libérés au-delà d'une certaine taille (ils sont simplement redemandés s'il le faut).
const files = new Map(); // id -> { url: Promise, size, ref }
const KEEP = 160 * 1024 * 1024;
async function loadFile(channel, f) {
  const res = await fetch(`/files/${f.id}`, { headers: { Authorization: 'Bearer ' + state.token } });
  if (!res.ok) throw new Error('Fichier introuvable');
  const data = await res.arrayBuffer();
  return new Blob([await openWith(channel, key => E2E.decryptFile(key, f.iv, data, channel))], { type: safeType(f.type) });
}
// Un document HTML ou SVG ouvert depuis une URL blob: s'exécuterait avec les droits de l'application : jamais
const safeType = t => (/^(image\/(?!svg)|video\/|audio\/|application\/pdf|text\/plain)/.test(t || '') ? t : 'application/octet-stream');
export function fileUrl(channel, f) {
  if (!f.e2e) return Promise.resolve(`/files/${f.id}/${encodeURIComponent(f.name || 'fichier')}?token=${encodeURIComponent(state.token)}`);
  let e = files.get(f.id);
  if (e) files.delete(f.id); // remis en fin de liste : utilisé récemment
  else {
    e = { size: f.size || 0, ref: '', url: loadFile(channel, f).then(blob => { e.blob = blob; return (e.ref = URL.createObjectURL(blob)); }) };
    e.url.catch(() => files.delete(f.id));
  }
  files.set(f.id, e);
  let total = 0;
  for (const x of files.values()) total += x.size;
  for (const [id, x] of files) {
    if (total <= KEEP || x === e) break;
    if (!x.ref || document.querySelector(`[src="${x.ref}"]`)) continue;
    URL.revokeObjectURL(x.ref);
    files.delete(id);
    total -= x.size;
  }
  return e.url;
}
// Un fichier qu'on vient d'envoyer s'affiche sans être retéléchargé
export function rememberFile(id, file) {
  const blob = new Blob([file], { type: safeType(file.type) }), ref = URL.createObjectURL(blob);
  files.set(id, { size: blob.size, ref, blob, url: Promise.resolve(ref) });
}
// Le contenu lui-même (aperçu d'un texte, transfert) : lu en mémoire, la politique de sécurité interdit fetch('blob:…')
export async function fileBlob(channel, f) {
  const url = await fileUrl(channel, f);
  return f.e2e ? files.get(f.id).blob : (await fetch(url)).blob();
}
const META = ['name', 'type', 'size', 'iv', 'voice', 'w', 'h', 'blur'];
export const fileMeta = f => Object.fromEntries(META.filter(k => f[k]).map(k => [k, f[k]]));
export async function encryptBlob(ch, blob) {
  await waitForKey(ch);
  const key = await keyFor(ch);
  if (!key) throw new Error('La clé de chiffrement n’est pas encore arrivée.');
  return E2E.encryptFile(key, await blob.arrayBuffer(), ch);
}
