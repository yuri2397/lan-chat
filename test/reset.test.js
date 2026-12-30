// Réinitialisation du mot de passe par un administrateur : lien, e-mail (faux serveur SMTP), nouvelle identité, et
// lecture des anciens messages privés par le correspondant, avec le vrai chiffrement du navigateur.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 6500 + Math.floor(Math.random() * 400), SMTP = PORT + 500, BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lanchat-reset-'));
const U = {}, mails = [];
let server, smtp, E2E, refuse = false;

async function call(method, url, { as, body } = {}) {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(as ? { Authorization: 'Bearer ' + U[as].token } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
async function secrets(pw) {
  const kdfSalt = E2E.randomB64(16), { authKey, encKey } = await E2E.deriveFromPassword(pw, kdfSalt), id = await E2E.createIdentity(encKey);
  return { priv: id.priv, body: { authKey, kdfSalt, pub: id.pub, encPriv: id.encPriv } };
}
async function register(name) {
  const s = await secrets('ancien-' + name);
  const r = await call('POST', '/api/register', { body: { name, code: 'test', ...s.body } });
  assert.equal(r.status, 201);
  U[name] = { token: r.data.token, priv: s.priv, pub: s.body.pub };
}
const token = p => /#\/reset\/([\w-]+)/.exec(p)[1];

before(async () => {
  globalThis.isSecureContext = true;
  ({ E2E } = await import('../public/js/lib/e2e.js'));
  smtp = net.createServer(s => {
    let buf = '', data = null, login = null; const m = { auth: [] };
    const say = l => s.write(l + '\r\n');
    s.on('error', () => {});
    say('220 test');
    s.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const l = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) { if (l === '.') { m.data = data.join('\n'); mails.push(m); data = null; say('250 ok'); } else data.push(l); continue; }
        if (login !== null) { m.auth.push(Buffer.from(l, 'base64').toString()); if (++login === 2) { login = null; say(refuse ? '535 5.7.8 Authentication failed' : '235 ok'); } else say('334 UGFzc3dvcmQ6'); continue; }
        if (/^EHLO/.test(l)) s.write('250-test\r\n250 AUTH LOGIN\r\n');
        else if (l === 'AUTH LOGIN') { login = 0; say('334 VXNlcm5hbWU6'); }
        else if (/^MAIL FROM/.test(l)) { m.from = l; say('250 ok'); }
        else if (/^RCPT TO/.test(l)) { m.to = l; say('250 ok'); }
        else if (l === 'DATA') { data = []; say('354 go'); }
        else if (l === 'QUIT') { say('221 bye'); s.end(); }
      }
    });
  }).listen(SMTP, '127.0.0.1');
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT), LANCHAT_HTTP: '1', LANCHAT_CODE: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL || '', LANCHAT_PUSH: '0',
      MAIL_HOST: '127.0.0.1', MAIL_PORT: String(SMTP), MAIL_USERNAME: 'relais', MAIL_PASSWORD: 'secret-smtp', MAIL_FROM_ADDRESS: 'noreply@exemple.test', LANCHAT_PUBLIC_URL: 'https://chat.exemple.test/' } });
  await new Promise((ok, ko) => { const t = setTimeout(() => ko(new Error('pas démarré')), 15000); server.stdout.on('data', d => { if (String(d).includes('démarré')) { clearTimeout(t); setTimeout(ok, 100); } }); });
  for (const n of ['chef', 'awa', 'moussa', 'adjointe']) await register(n);
  await call('POST', '/api/admin/users/adjointe', { as: 'chef', body: { role: 'admin' } });
});
after(() => { server?.kill(); smtp?.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('réinitialisation : droits', async () => {
  assert.equal((await call('POST', '/api/admin/users/awa/reset', { as: 'moussa', body: {} })).status, 403);
  assert.equal((await call('POST', '/api/admin/users/chef/reset', { as: 'adjointe', body: {} })).status, 403);
  assert.equal((await call('POST', '/api/admin/users/adjointe/reset', { as: 'adjointe', body: {} })).status, 400);
  assert.equal((await call('POST', '/api/admin/users/personne/reset', { as: 'chef', body: {} })).status, 404);
  assert.equal((await call('POST', '/api/admin/users/__proto__/reset', { as: 'chef', body: {} })).status, 404);
  for (const email of ['x', 'a@b', 'a@b.sn\r\nRCPT TO:<c@d.sn>', 'a@b.sn,c@d.sn', 'a@b.sn>']) assert.equal((await call('POST', '/api/admin/users/awa/reset', { as: 'chef', body: { email } })).status, 400, email);
  assert.equal(mails.length, 0);
});

test('réinitialisation : e-mail, lien unique, nouvelle identité', async () => {
  const dm = '@awa|moussa';
  const seal = async (from, to, text) => E2E.encryptPayload(await E2E.dmKey(U[from].priv, U[to].pub, dm), { text }, dm);
  const sent = (await call('POST', '/api/messages', { as: 'moussa', body: { channel: dm, enc: await seal('moussa', 'awa', 'avant') } })).data;
  const ck = await E2E.newChannelKey(), wrap = async n => E2E.wrapChannelKey(U.moussa.priv, ck.raw, U[n].pub, 'general');
  assert.equal((await call('POST', '/api/keys', { as: 'moussa', body: { channel: 'general', keys: { moussa: await wrap('moussa'), awa: await wrap('awa') } } })).status, 200);

  const first = (await call('POST', '/api/admin/users/awa/reset', { as: 'chef', body: {} })).data;
  const r = (await call('POST', '/api/admin/users/awa/reset', { as: 'chef', body: { email: 'awa@exemple.sn' } })).data;
  assert.equal(r.sent, true); assert.equal(r.error, null);
  assert.deepEqual(mails[0].auth, ['relais', 'secret-smtp']);
  assert.equal(mails[0].to, 'RCPT TO:<awa@exemple.sn>');
  const [head, content] = mails[0].data.split('\n\n'), text = Buffer.from(content, 'base64').toString();
  assert.match(head, /^From: =\?UTF-8\?B\?.+\?= <noreply@exemple\.test>$/m);
  assert.ok(text.includes('https://chat.exemple.test' + r.path));
  assert.equal((await call('POST', '/api/reset/check', { body: { token: token(first.path) } })).status, 410); // remplacé par le second
  assert.equal((await call('POST', '/api/reset/check', { body: { token: token(r.path) } })).data.name, 'awa');

  const old = U.awa.token, s = await secrets('nouveau-mot-de-passe');
  assert.equal((await call('POST', '/api/reset/finish', { body: { token: token(r.path) } })).status, 400); // incomplet : le lien reste valable
  const both = await Promise.all([1, 2].map(() => call('POST', '/api/reset/finish', { body: { token: token(r.path), ...s.body } })));
  assert.deepEqual(both.map(x => x.status).sort(), [200, 410]);
  Object.assign(U.awa, { token: both.find(x => x.status === 200).data.token, priv: s.priv, oldPub: U.awa.pub, pub: s.body.pub });
  assert.equal((await fetch(BASE + '/api/users', { headers: { Authorization: 'Bearer ' + old } })).status, 401);
  assert.equal((await call('POST', '/api/login', { body: { name: 'awa', authKey: s.body.authKey } })).status, 200);

  // La clé du canal est à re-partager, et Moussa peut le faire
  let keys = (await call('GET', '/api/keys', { as: 'moussa' })).data;
  assert.deepEqual(keys.holders.general, ['moussa']);
  await call('POST', '/api/keys', { as: 'moussa', body: { channel: 'general', keys: { awa: await wrap('awa') } } });
  const mine = (await call('GET', '/api/keys', { as: 'awa' })).data.mine.general;
  assert.deepEqual([...(await E2E.unwrapChannelKey(U.awa.priv, mine.wrapped, mine.fromPub, 'general')).raw], [...ck.raw]);

  // Moussa relit l'ancien message privé et le nouveau ; Awa seulement le nouveau
  const { state } = await import('../public/js/core/state.js'), K = await import('../public/js/core/keys.js');
  const next = (await call('POST', '/api/messages', { as: 'awa', body: { channel: dm, enc: await seal('awa', 'moussa', 'après') } })).data;
  const users = new Map((await call('GET', '/api/users', { as: 'moussa' })).data.users.map(u => [u.name, u]));
  assert.deepEqual(users.get('awa').oldPubs, [U.awa.oldPub]);
  const read = async (me, m) => { Object.assign(state, { me, priv: U[me].priv, users }); const x = await K.decryptMsg({ ...m }); return x.locked ? null : x.text; };
  assert.equal(await read('moussa', sent), 'avant');
  assert.equal(await read('moussa', next), 'après');
  assert.equal(await read('awa', sent), null);
  assert.equal(await read('awa', next), 'après');
});

test('réinitialisation : e-mail refusé, le lien reste utilisable à la main', async () => {
  refuse = true;
  const r = (await call('POST', '/api/admin/users/moussa/reset', { as: 'chef', body: { email: 'm@exemple.sn' } })).data;
  assert.equal(r.sent, false);
  assert.match(r.error, /identifiant ou le mot de passe/);
  assert.equal((await call('POST', '/api/reset/check', { body: { token: token(r.path) } })).status, 200);
  await call('POST', '/api/admin/users/moussa', { as: 'chef', body: { deactivated: true } });
  assert.equal((await call('POST', '/api/reset/check', { body: { token: token(r.path) } })).status, 410);
});

const reset = async (name, as = 'chef') => {
  const link = (await call('POST', `/api/admin/users/${name}/reset`, { as, body: {} })).data, s = await secrets('encore-un-' + name);
  const r = await call('POST', '/api/reset/finish', { body: { token: token(link.path), ...s.body } });
  assert.equal(r.status, 200);
  U[name] = { token: r.data.token, priv: s.priv, pub: s.body.pub };
};

test('réinitialisation : le lien suit les droits de son auteur et le mot de passe', async () => {
  await register('fatou');
  const link = (await call('POST', '/api/admin/users/fatou/reset', { as: 'adjointe', body: {} })).data, check = l => call('POST', '/api/reset/check', { body: { token: token(l.path) } });
  assert.equal((await check(link)).status, 200);
  await call('POST', '/api/admin/users/fatou', { as: 'chef', body: { role: 'admin' } });
  assert.equal((await check(link)).status, 410); // une administratrice ne peut pas en réinitialiser une autre
  await call('POST', '/api/admin/users/fatou', { as: 'chef', body: { role: 'member' } });
  await call('POST', '/api/admin/users/adjointe', { as: 'chef', body: { role: 'member' } });
  assert.equal((await check(link)).status, 410);
  const other = (await call('POST', '/api/admin/users/fatou/reset', { as: 'chef', body: {} })).data;
  const { kdfSalt } = (await call('GET', '/api/prelogin?name=fatou')).data, { authKey } = await E2E.deriveFromPassword('ancien-fatou', kdfSalt), s = await secrets('retrouve');
  assert.equal((await call('POST', '/api/me/password', { as: 'fatou', body: { currentKey: authKey, ...s.body } })).status, 200);
  assert.equal((await check(other)).status, 410);
});

test('réinitialisation : rien ne part chiffré avec l\'ancienne clé', async () => {
  for (const n of ['ibou', 'khady']) await register(n);
  const dm = '@ibou|khady', oldPub = U.khady.pub;
  const real = globalThis.fetch;
  globalThis.fetch = (u, o) => real(String(u).startsWith('/') ? BASE + u : u, o); // le vrai code du navigateur
  try {
    const { state } = await import('../public/js/core/state.js'), K = await import('../public/js/core/keys.js'), { send } = await import('../public/js/core/outbox.js');
    Object.assign(state, { me: 'ibou', priv: U.ibou.priv, token: U.ibou.token, users: new Map() });
    await K.reloadUsers();
    const enc = await K.encryptFor(dm, { text: 'lundi' });
    const planned = (await call('POST', '/api/scheduled', { as: 'ibou', body: { channel: dm, enc, at: Date.now() + 3600e3 } })).data;
    const ck = await E2E.newChannelKey(), wrapped = await E2E.wrapChannelKey(U.ibou.priv, ck.raw, oldPub, 'liens');
    await reset('khady');
    // Envoi programmé : refusé, avec la raison
    const late = await call('POST', `/api/scheduled/${planned.id}/send`, { as: 'ibou' });
    assert.equal(late.status, 409); assert.match(late.data.error, /réinitialisé/);
    // Clé de canal préparée pour l'ancienne identité : ignorée
    const k = await call('POST', '/api/keys', { as: 'ibou', body: { channel: 'liens', keys: { ibou: await E2E.wrapChannelKey(U.ibou.priv, ck.raw, U.ibou.pub, 'liens'), khady: wrapped }, pubs: { khady: oldPub } } });
    assert.deepEqual(k.data.holders, ['ibou']);
    // Message direct : ce navigateur ne sait pas encore que la clé a changé ; il le chiffre de nouveau tout seul
    assert.equal(state.users.get('khady').pub, oldPub);
    const sent = await send(dm, { text: 'bonjour' });
    assert.equal(sent.text, 'bonjour');
    const m = (await call('GET', `/api/messages?channel=${encodeURIComponent(dm)}`, { as: 'khady' })).data.messages.at(-1);
    assert.equal((await E2E.decryptPayload(await E2E.dmKey(U.khady.priv, U.ibou.pub, dm), m.enc, dm)).text, 'bonjour');
  } finally { globalThis.fetch = real; }
});

test('réinitialisation : le correspondant redonne accès aux anciens messages', async () => {
  for (const n of ['lamine', 'penda', 'sokhna']) await register(n);
  const dm = '@lamine|penda', real = globalThis.fetch;
  globalThis.fetch = (u, o) => real(String(u).startsWith('/') ? BASE + u : u, o);
  try {
    const { state } = await import('../public/js/core/state.js'), K = await import('../public/js/core/keys.js'), { send } = await import('../public/js/core/outbox.js');
    const as = async me => { Object.assign(state, { me, priv: U[me].priv, pub: U[me].pub, token: U[me].token, users: new Map(), chKeys: new Map() }); await K.reloadUsers(); await K.reloadKeys(); };
    const read = async me => { await as(me); const { messages } = (await call('GET', `/api/messages?channel=${encodeURIComponent(dm)}`, { as: me })).data; return (await K.decryptAll(messages) || messages).map(m => (m.locked ? null : m.text)); };
    const say = async (me, text) => { await as(me); assert.ok(await send(dm, { text })); };

    await say('lamine', 'un'); await say('penda', 'deux');
    await as('lamine'); assert.equal(state.dmOwed.size, 0); // rien à redonner tant que personne n'a changé de clé
    await reset('penda');
    await say('penda', 'trois');
    assert.deepEqual(await read('penda'), [null, null, 'trois']);
    assert.deepEqual(await read('lamine'), ['un', 'deux', 'trois']);
    assert.deepEqual([...state.dmOwed], [dm]);

    // Refus : pas dans la conversation, clé périmée, message direct inventé
    const enc = await E2E.wrapDmKeys(U.lamine.priv, [], U.penda.pub, dm);
    assert.equal((await call('POST', '/api/keys/dm', { as: 'sokhna', body: { channel: dm, toPub: U.penda.pub, enc } })).status, 400);
    assert.equal((await call('POST', '/api/keys/dm', { as: 'lamine', body: { channel: dm, toPub: 'autre', enc } })).status, 409);
    assert.equal((await call('POST', '/api/keys/dm', { as: 'lamine', body: { channel: '@lamine|personne', toPub: U.penda.pub, enc } })).status, 400);

    await as('lamine'); await K.giveAccess(dm); await K.reloadKeys();
    assert.equal(state.dmOwed.size, 0);
    assert.deepEqual(await read('penda'), ['un', 'deux', 'trois']);
    await as('lamine'); await assert.rejects(K.giveAccess(dm), /déjà/);

    // L'autre change de clé à son tour : ce qui a été reçu reste lisible, et peut être rendu
    await reset('lamine');
    assert.deepEqual(await read('lamine'), [null, null, null]);
    assert.deepEqual(await read('penda'), ['un', 'deux', 'trois']);
    assert.deepEqual([...state.dmOwed], [dm]);
    await K.giveAccess(dm);
    assert.deepEqual(await read('lamine'), ['un', 'deux', 'trois']);
    // Une nouvelle réinitialisation efface les clés reçues, et l'accès peut être redonné encore une fois
    await reset('penda');
    assert.deepEqual(await read('penda'), [null, null, null]);
    await as('lamine'); assert.deepEqual([...state.dmOwed], [dm]); await K.giveAccess(dm);
    assert.deepEqual(await read('penda'), ['un', 'deux', 'trois']);

    // Les deux ont changé de clé avant de se redonner accès : seul ce que l'un lit encore est proposé
    await reset('penda'); await say('penda', 'quatre'); await reset('lamine');
    await as('lamine'); assert.equal(state.dmOwed.size, 0);
    await as('penda'); await K.giveAccess(dm);
    assert.deepEqual(await read('lamine'), [null, null, null, 'quatre']);
    assert.equal(state.dmOwed.size, 0); // rien de plus à rendre à Penda
    assert.ok(state.dmPeer[dm] > 0);
    await assert.rejects(K.giveAccess(dm), /déjà/);
  } finally { globalThis.fetch = real; }
});
