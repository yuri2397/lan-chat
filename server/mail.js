// Envoi d'e-mails par SMTP (Brevo, OVH, Gmail…), sans dépendance. Facultatif : sans réglage, l'administrateur
// transmet lui-même les liens. Un message, un destinataire, texte seul : rien à échapper, rien à charger.
// Le mot de passe ne part que sur une connexion chiffrée (TLS direct sur le port 465, STARTTLS sinon).
const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');
const C = require('./config');

const TIMEOUT = 15e3;
const LOCAL = ['127.0.0.1', 'localhost', '::1'].includes(C.MAIL.host); // relais sur la même machine (et tests) : TLS facultatif
const enabled = () => !!(C.MAIL.host && C.MAIL.from && C.PUBLIC_URL);
const validEmail = s => typeof s === 'string' && s.length <= 254 && /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(s);

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
// En-tête non ASCII (RFC 2047), par morceaux de 75 caractères au plus. Tout passe en base64 : aucun saut de ligne possible.
function encodeHeader(s) {
  const parts = [''];
  for (const c of String(s)) { if (Buffer.byteLength(parts.at(-1) + c) > 42) parts.push(''); parts[parts.length - 1] += c; }
  return parts.map(p => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
}
const compose = ({ to, subject, text, fromName }) => [
  `From: ${encodeHeader(fromName)} <${C.MAIL.from}>`, `To: <${to}>`, `Subject: ${encodeHeader(subject)}`,
  `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${crypto.randomUUID()}@${C.MAIL.from.split('@')[1]}>`,
  'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', 'Auto-Submitted: auto-generated',
  '', b64(text).match(/.{1,76}/g).join('\r\n'), '',
].join('\r\n');

// Lit les réponses « 250-suite » … « 250 fin »
function reader(socket) {
  let buf = '', lines = [], error = null, wake = null;
  const ready = [];
  const bump = () => { wake?.(); wake = null; };
  const onData = d => {
    buf += d;
    if (buf.length > 65536) return onEnd(new Error('réponse SMTP trop longue'));
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const l = buf.slice(0, i).replace(/\r$/, '');
      lines.push(l);
      if (/^\d{3}( |$)/.test(l)) { ready.push({ code: Number(l.slice(0, 3)), text: lines.join('\n') }); lines = []; }
    }
    bump();
  };
  const onEnd = e => { error = error || (e instanceof Error ? e : new Error('connexion SMTP fermée')); bump(); };
  socket.on('data', onData).on('error', onEnd).on('close', onEnd);
  return {
    async next() { while (!ready.length) { if (error) throw error; await new Promise(r => { wake = r; }); } return ready.shift(); },
    // Avant STARTTLS : ce qui aurait été reçu en clair à l'avance est refusé (injection de réponses)
    detach() { socket.off('data', onData).off('error', onEnd).off('close', onEnd); if (buf || ready.length) throw new Error('réponse SMTP inattendue avant TLS'); },
  };
}

async function deliver(mail) {
  const { host, port, user, pass, from } = C.MAIL;
  const opts = { host, port, servername: net.isIP(host) ? undefined : host };
  let socket = port === 465 ? tls.connect(opts) : net.connect(opts);
  let secure = port === 465, r = reader(socket);
  const timer = setTimeout(() => socket.destroy(new Error('délai dépassé')), TIMEOUT);
  const cmd = async (line, ok, label) => {
    if (line !== null) socket.write(line + '\r\n');
    const a = await r.next();
    if (!ok.includes(a.code)) throw Object.assign(new Error(`${label} : ${a.text.replace(/\s+/g, ' ').slice(0, 200)}`), { code: a.code, step: label });
    return a.text;
  };
  try {
    const helo = `EHLO ${/^[\w.-]+$/.test(os.hostname()) ? os.hostname() : 'lanchat'}`;
    await cmd(null, [220], 'accueil');
    const caps = await cmd(helo, [250], 'EHLO');
    if (!secure && (!LOCAL || /STARTTLS/i.test(caps))) {
      await cmd('STARTTLS', [220], 'STARTTLS');
      r.detach();
      socket = tls.connect({ socket, servername: opts.servername, host });
      r = reader(socket);
      await cmd(helo, [250], 'EHLO');
      secure = true;
    }
    if (user) {
      await cmd('AUTH LOGIN', [334], 'connexion');
      await cmd(b64(user), [334], 'connexion');
      await cmd(b64(pass), [235], 'connexion');
    }
    await cmd(`MAIL FROM:<${from}>`, [250], 'expéditeur');
    await cmd(`RCPT TO:<${mail.to}>`, [250, 251], 'destinataire');
    await cmd('DATA', [354], 'contenu');
    await cmd(compose(mail) + '.', [250], 'contenu'); // base64 : aucune ligne ne commence par un point
    socket.write('QUIT\r\n');
  } finally { clearTimeout(timer); socket.end(); setTimeout(() => socket.destroy(), 1000).unref(); }
}

async function send(mail) {
  try { await deliver(mail); }
  catch (err) {
    console.error('E-mail :', err.message); // jamais le mot de passe ni le contenu
    throw new Error(err.step === 'connexion' ? 'le serveur de mail refuse l\'identifiant ou le mot de passe'
      : err.step === 'expéditeur' ? 'le serveur de mail refuse l\'adresse d\'expéditeur'
        : err.step === 'destinataire' ? 'le serveur de mail refuse cette adresse' : 'le serveur de mail ne répond pas correctement');
  }
}
module.exports = { enabled, validEmail, send, encodeHeader };
