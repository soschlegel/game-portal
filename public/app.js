'use strict';
const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => { const x = Object.assign(document.createElement(tag), props); x.append(...kids); return x; };
const parse = (s, d) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
const when = t => new Date(t).toLocaleString('de-DE', { weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };

let user = parse(store.get('portal_user'), null), games = [], saves = {}, online = true, expired = false, registration = false, backupError = '', cached = null;

async function api(path, opt = {}) {
  const r = await fetch('/api' + path, {
    method: opt.method || 'GET', cache: 'no-store', body: opt.body && JSON.stringify(opt.body),
    headers: { 'X-Portal': '1', ...(user ? { 'X-Portal-User': String(user.id) } : {}), ...(opt.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error || 'Der Server antwortet nicht richtig.'), { status: r.status });
  return b;
}
function setUser(u) { user = u; store.set('portal_user', u ? JSON.stringify(u) : null); }

function localState(g) {
  const m = parse(store.get('portal_meta_' + g.id), null);
  return m && m.owner === (user ? user.id : null) ? m : null;
}
// Ohne Netz startet nur, was der Service Worker schon geholt hat (cached ist null, wenn das nicht prüfbar ist)
const playable = g => g.ready && (online || !cached || cached.has(g.id));
function stateText(g) {
  const m = localState(g), s = saves[g.id];
  if (!user) return m && m.chg ? 'Nur auf diesem Gerät gespeichert' : 'Noch nicht gespielt';
  if (m && m.played > m.synced) return online ? 'Letzte Änderungen noch nicht hochgeladen' : 'Wird hochgeladen, sobald du online bist';
  if (s) return `Gespeichert ${when(s.t)}`;
  return online ? 'Noch nicht gespielt' : playable(g) ? 'Offline spielbar' : 'Noch nicht für offline geladen';
}
function render() {
  $('#account').replaceChildren(...(user
    ? [el('span', { textContent: user.name }), ...(expired ? [el('button', { className: 'main', textContent: 'Neu anmelden', onclick: openLogin })] : [...(['admin', 'contributor'].includes(user.role) && online ? [el('button', { className: 'quiet', textContent: 'Spiele verwalten', onclick: openManage })] : []), ...(user.role === 'admin' && online ? [el('button', { className: 'quiet', textContent: 'Benutzer', onclick: openUsers })] : []), el('button', { className: 'quiet', textContent: 'Abmelden', onclick: logout })])]
    : [el('button', { className: 'main', textContent: 'Anmelden', onclick: openLogin })]));
  const note = !online ? 'Du bist offline. Spielen geht trotzdem, gespeichert wird später.'
    : expired ? 'Deine Anmeldung ist abgelaufen. Melde dich neu an, damit deine Stände wieder hochgeladen werden.'
    : backupError ? `Die Datensicherung schlägt fehl: ${backupError}` : '';
  $('#note').hidden = !note; $('#note').textContent = note;
  $('#games').replaceChildren(...games.map(g => {
    const row = el('div', { className: 'row' });
    if (playable(g)) row.append(el('a', { className: 'play', href: `/${g.id}/`, textContent: 'Spielen', ariaLabel: `${g.title} spielen` }));
    else if (!g.ready) row.append(el('span', { className: 'state', textContent: 'Wird gerade geholt, bitte gleich neu laden.' }));
    if (user && online && !expired && saves[g.id]) row.append(el('button', { className: 'quiet', textContent: 'Ältere Stände', onclick: () => openHistory(g) }));
    const art = el('div', { className: 'art' });
    if (g.cover) art.append(el('img', { src: g.cover, alt: '' }));
    return el('article', { className: 'card' }, art,
      el('div', { className: 'in' }, el('h2', { textContent: g.title }), el('p', { textContent: g.text }), el('p', { className: 'state', textContent: stateText(g) }), row));
  }));
  if (!games.length) $('#games').textContent = online ? 'Noch keine Spiele eingerichtet.' : 'Öffne die Seite einmal mit Internet, danach geht sie auch offline.';
}
/* Was beim Verlassen eines Spiels nicht mehr hochging, holt die Startseite nach. Bei einem Konflikt fragt das Spiel beim nächsten Öffnen. */
async function pushOpen() {
  for (const g of games) {
    const job = async () => {
      const key = 'portal_meta_' + g.id, m = localState(g);
      if (!m || m.played <= m.synced) return;
      const data = Object.fromEntries(g.saveKeys.map(k => [k, store.get(k)]).filter(e => e[1] !== null));
      if (!(g.saveKeys[0] in data)) return;
      const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 12), s = saves[g.id];
      if (m.sent && s && s.token === m.sent.token) { m.rev = s.rev; m.synced = m.sent.chg; }
      if (m.played <= m.synced) { delete m.sent; store.set(key, JSON.stringify(m)); return; }
      store.set(key, JSON.stringify({ ...m, sent: { token, chg: m.chg } }));
      const r = await api('/saves/' + g.id, { method: 'PUT', body: { base: m.rev, epoch: m.epoch, data, device: store.get('portal_device') || 'Gerät', token } });
      const n = localState(g);
      if (n) store.set(key, JSON.stringify({ ...n, epoch: r.epoch, rev: r.rev, synced: m.chg, sent: null }));
      saves[g.id] = { ...s, rev: r.rev, t: r.t };
    };
    try { await (navigator.locks ? navigator.locks.request('portal_' + g.id, job) : job()); } catch {}
  }
}
async function checkCached() {
  try { cached = new Set((await Promise.all(games.map(async g => await caches.match(`/${g.id}/`) && g.id))).filter(Boolean)); } catch { cached = null; }
}
/* Als App bleibt die Seite oft tagelang offen. Gibt es auf dem Server einen neuen Stand, lädt sie sich einmal neu. */
function updated(build) {
  const mine = document.documentElement.dataset.build;
  if (!build || !mine || build === mine || document.querySelector('dialog[open]')) return false;
  try {
    // Je Stand nur ein Versuch, sonst dreht sich die Seite bei schlechtem Netz im Kreis
    if (sessionStorage.getItem('portal_build') === build) return false;
    sessionStorage.setItem('portal_build', build);
  } catch { return false; }
  location.reload();
  return true;
}
async function load() {
  try { games = await api('/games'); } catch { games = games.length ? games : []; }
  try {
    const info = await api('/me'), me = info.user;
    backupError = info.backupError || ''; registration = !!info.registration;
    online = true;
    if (updated(info.build)) return;
    // Eine abgelaufene Anmeldung ist kein Abmelden: der Stand auf dem Gerät bleibt dieser Person
    expired = !!user && !me;
    if (me) setUser(me);
    saves = me ? (await api('/saves')).saves : {};
    if (me) await pushOpen();
  } catch { online = false; }
  await checkCached();
  render();
}

function openLogin() {
  const d = $('#login');
  d.querySelector('.err').hidden = true; d.querySelector('.switch').hidden = !registration;
  if (user) d.querySelector('[name=name]').value = user.name;
  d.showModal();
}
$('#login .link').onclick = () => { $('#login').close(); $('#register form').reset(); $('#register .err').hidden = true; $('#register').showModal(); };
$('#register .link').onclick = () => { $('#register').close(); openLogin(); };
for (const [id, path] of [['#login', '/login'], ['#register', '/register']]) $(id + ' form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, err = f.querySelector('.err'), b = f.querySelector('[type=submit]');
  err.hidden = true;
  if (f.repeat && f.repeat.value !== f.password.value) { err.textContent = 'Die beiden Passwörter sind nicht gleich.'; err.hidden = false; return; }
  b.disabled = true;
  try {
    setUser((await api(path, { method: 'POST', body: { name: f.name.value, password: f.password.value } })).user);
    f.reset(); $(id).close();
    await load();
  } catch (x) { err.textContent = x.status ? x.message : 'Keine Verbindung zum Server.'; err.hidden = false; }
  b.disabled = false;
});
async function logout() {
  const open = games.filter(g => { const m = localState(g); return m && m.played > m.synced; });
  if (open.length && !confirm(`Noch nicht hochgeladen: ${open.map(g => g.title).join(', ')}. Der Stand bleibt auf diesem Gerät und wird nach der nächsten Anmeldung hochgeladen. Trotzdem abmelden?`)) return;
  try { await api('/logout', { method: 'POST' }); } catch { $('#note').hidden = false; $('#note').textContent = 'Abmelden geht nur mit Verbindung zum Server.'; return; }
  setUser(null); expired = false; saves = {};
  render();
}
async function openHistory(g) {
  const d = $('#history'), ul = d.querySelector('ul'), err = d.querySelector('.err');
  d.querySelector('h2').textContent = `${g.title}: ältere Stände`;
  err.hidden = true; ul.replaceChildren();
  if (!d.open) d.showModal();
  const fail = x => { err.textContent = x.status ? x.message : 'Keine Verbindung zum Server.'; err.hidden = false; };
  try {
    const list = await api(`/saves/${g.id}/history`), head = Math.max(...list.map(s => s.rev || 0));
    ul.replaceChildren(...list.map(s => {
      const info = el('div', { textContent: when(s.t) }, el('small', { textContent: s.device + (s.rev === null ? ', bei der Auswahl nicht genommen' : '') }));
      if (s.rev === head) return el('li', {}, info, el('small', { textContent: 'Aktuell' }));
      return el('li', {}, info, el('button', { className: 'quiet', textContent: 'Zurückholen', onclick: async e => {
        e.target.disabled = true; err.hidden = true;
        try { await api(`/saves/${g.id}/restore`, { method: 'POST', body: { id: s.id } }); await load(); await openHistory(g); }
        catch (x) { fail(x); e.target.disabled = false; }
      } }));
    }));
  } catch (x) { fail(x); }
}
/* ---------- Benutzer (nur Admins, der Server prüft das selbst) ---------- */
const ROLES = { user: 'User', contributor: 'Contributor', admin: 'Admin' };
const usersErr = x => { const e = $('#users > .err'); e.textContent = x ? (x.status ? x.message : 'Keine Verbindung zum Server.') : ''; e.hidden = !x; };
function showSecret(text, password) {
  $('#secret').replaceChildren(text + ' Passwort: ', el('b', { textContent: password }), '. Es wird nur jetzt angezeigt.');
  $('#secret').hidden = false; $('#users').scrollTop = 0;
}
function roleSelect(u) {
  const s = el('select', { ariaLabel: `Rolle von ${u.name}`, disabled: u.id === user.id, title: u.id === user.id ? 'Die eigene Rolle kann nur ein anderer Admin ändern' : '' },
    ...Object.entries(ROLES).map(([value, textContent]) => el('option', { value, textContent, selected: value === u.role })));
  s.onchange = async () => {
    usersErr(); $('#secret').hidden = true; s.disabled = true;
    try {
      const r = await api(`/users/${u.id}/role`, { method: 'POST', body: { role: s.value } });
      u.role = r.role;
      $('#secret').textContent = `${r.name} ist jetzt ${ROLES[r.role]}.`; $('#secret').hidden = false;
    } catch (x) { usersErr(x); s.value = u.role; }
    s.disabled = false;
  };
  return s;
}
async function listUsers() {
  const list = await api('/users');
  $('#users ul').replaceChildren(...list.map(u => el('li', {},
    el('div', { textContent: u.name }, el('small', { textContent: [u.id === user.id && 'Das bist du', u.self && 'selbst registriert'].filter(Boolean).join(', ') })),
    el('div', { className: 'acts' }, roleSelect(u), el('button', { className: 'quiet', textContent: 'Passwort', ariaLabel: `Passwort von ${u.name} zurücksetzen`, onclick: () => {
      const f = $('#pass'); f.reset(); usersErr(); $('#secret').hidden = true;
      f.querySelector('h3').textContent = `Passwort für ${u.name}`;
      f.dataset.id = u.id; f.hidden = false; $('#add').hidden = true; f.password.focus();
    } }), ...(u.id === user.id ? [] : [el('button', { className: 'quiet danger', textContent: 'Löschen', ariaLabel: `Konto von ${u.name} löschen`, onclick: e => removeUser(u, e.target) })])))));
}
async function removeUser(u, b) {
  if (!confirm(`Konto „${u.name}“ mit allen Spielständen auf dem Server löschen? Das lässt sich nicht rückgängig machen.`)) return;
  usersErr(); closePass(); $('#secret').hidden = true; b.disabled = true;
  try {
    const r = await api('/users/' + u.id, { method: 'DELETE' });
    $('#secret').textContent = `Konto „${r.name}“ ist gelöscht.`; $('#secret').hidden = false; $('#users').scrollTop = 0;
    await listUsers();
  } catch (x) { usersErr(x); b.disabled = false; }
}
function closePass() { $('#pass').hidden = true; $('#add').hidden = false; }
async function openUsers() {
  usersErr(); closePass(); $('#add').reset(); $('#secret').hidden = true; $('#users ul').replaceChildren();
  $('#users').showModal();
  try { await listUsers(); } catch (x) { usersErr(x); }
}
$('#pass [type=button]').onclick = closePass;
for (const [id, send, text] of [
  ['#add', f => ['/users', { name: f.name.value, password: f.password.value, role: f.role.value }], n => `Konto „${n}“ ist angelegt.`],
  ['#pass', f => [`/users/${f.dataset.id}/password`, { password: f.password.value }], n => `Neues Passwort für „${n}“ gesetzt.`],
]) $(id).addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, b = f.querySelector('[type=submit]'), [path, body] = send(f);
  usersErr(); $('#secret').hidden = true; b.disabled = true;
  try {
    const r = await api(path, { method: 'POST', body });
    f.reset(); closePass(); showSecret(text(r.name), r.password);
    await listUsers();
  } catch (x) { usersErr(x); }
  b.disabled = false;
});
/* ---------- Spiele verwalten (Contributor und Admins, der Server prüft das selbst) ---------- */
let editing = null, cover = null; // gerade bearbeitetes Spiel (null = neues), neu gewähltes Titelbild
const showErr = (sel, x) => { const e = $(sel); e.textContent = x ? (x.status || x.own ? x.message : 'Keine Verbindung zum Server.') : ''; e.hidden = !x; };
const lines = v => v.split('\n').map(s => s.trim()).filter(Boolean);
async function listGames() {
  const list = await api('/manage/games');
  $('#manage ul').replaceChildren(...list.map(g => {
    const bad = g.problem ? `Nicht aktiv: ${g.problem}` : g.error ? `Letztes Abholen fehlgeschlagen: ${g.error.split('\n')[0]}` : '';
    return el('li', {},
      el('div', { textContent: g.title }, el('small', { textContent: g.fixed ? 'Fest eingebaut (games.json)' : `Eingetragen von ${g.by}` }), ...(bad ? [el('small', { className: 'bad', textContent: bad })] : [])),
      ...(g.fixed ? [] : [el('button', { className: 'quiet', textContent: 'Bearbeiten', ariaLabel: `${g.title} bearbeiten`, onclick: () => openGame(g) })]));
  }));
}
async function openManage(done) {
  const d = $('#manage'), p = d.querySelector('.done');
  showErr('#manage > .err'); p.hidden = typeof done !== 'string'; p.textContent = p.hidden ? '' : done;
  if (!d.open) { $('#manage ul').replaceChildren(); d.showModal(); }
  try { await listGames(); } catch (x) { showErr('#manage > .err', x); }
}
function showCover(src) { const i = $('#cover-view'); i.hidden = !src; if (src) i.src = src; else i.removeAttribute('src'); }
function openGame(g) {
  const f = $('#game form'), hint = $('#game .hint');
  editing = g; cover = null; f.reset(); showErr('#game .err'); hint.hidden = true;
  $('#game-t').textContent = g ? `${g.title} bearbeiten` : 'Neues Spiel';
  $('#game-rest').hidden = !g; f.querySelector('[type=submit]').hidden = !g; $('#remove-game').hidden = !g;
  f.querySelector('details').open = false;
  f.elements.id.disabled = !!g;
  f.elements.id.nextElementSibling.textContent = g ? 'Lässt sich nicht mehr ändern, daran hängen die Spielstände.' : `${location.host}/…/, lässt sich später nicht mehr ändern.`;
  if (g) {
    for (const k of ['repo', 'title', 'text', 'id', 'entry']) f.elements[k].value = g[k];
    for (const k of ['saveKeys', 'lockKeys']) f.elements[k].value = g[k].join('\n');
  }
  showCover(g && g.cover);
  $('#manage').close(); $('#game').showModal();
}
$('#new-game').onclick = () => openGame(null);
// Sperrt das Formular, solange der Server das Repo abholt
async function busy(button, text, fn) {
  const all = [...$('#game').querySelectorAll('button')], was = button.textContent;
  all.forEach(b => b.disabled = true); button.textContent = text; showErr('#game .err');
  try { await fn(); } catch (x) { showErr('#game .err', x); }
  all.forEach(b => b.disabled = false); button.textContent = was;
}
$('#check').onclick = e => busy(e.target, 'Wird geprüft …', async () => {
  const f = $('#game form'), x = f.elements, hint = $('#game .hint');
  hint.hidden = true;
  if (!x.repo.reportValidity()) return;
  let r;
  try { r = await api('/manage/check', { method: 'POST', body: { repo: x.repo.value, entry: x.entry.value } }); }
  catch (err) {
    // Heißt die Startdatei anders, muss das Feld dafür erreichbar sein
    if (err.status === 400 && /Startdatei/.test(err.message)) { $('#game-rest').hidden = false; f.querySelector('details').open = true; }
    throw err;
  }
  // Schon Ausgefülltes bleibt stehen
  const fill = (k, v) => { if (!x[k].value.trim()) x[k].value = v; };
  x.repo.value = r.repo; fill('title', r.title); fill('id', r.id); fill('entry', r.entry);
  fill('saveKeys', r.saveKeys.join('\n')); fill('lockKeys', r.lockKeys.join('\n'));
  hint.textContent = 'Das Spiel ist abrufbar. ' + (!r.saveKeys.length ? 'Unter welchem Schlüssel es speichert, war nicht zu erkennen. Bitte unten eintragen, sonst fehlen die Spielstände auf dem Server.'
    : r.complete ? 'Bitte prüfe unten die gefundenen Schlüssel.' : 'Bitte prüfe unten die Schlüssel, es sind vielleicht nicht alle gefunden worden.');
  hint.hidden = false; $('#game-rest').hidden = false; f.querySelector('[type=submit]').hidden = false;
});
// Schon im Browser verkleinern, Handyfotos wären sonst zu groß
$('#game [name=cover]').onchange = async e => {
  const file = e.target.files[0];
  cover = null; showErr('#game .err');
  if (!file) return showCover(editing && editing.cover);
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const c = el('canvas', { width: 1280, height: 800 }), s = Math.max(1280 / img.naturalWidth, 800 / img.naturalHeight), w = img.naturalWidth * s, h = img.naturalHeight * s;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#0e1b16'; ctx.fillRect(0, 0, 1280, 800); ctx.drawImage(img, (1280 - w) / 2, (800 - h) / 2, w, h);
    cover = c.toDataURL('image/jpeg', .86); showCover(cover);
  } catch { e.target.value = ''; showCover(editing && editing.cover); showErr('#game .err', { own: true, message: 'Dieses Bild lässt sich nicht öffnen.' }); }
  URL.revokeObjectURL(url);
};
$('#game form').addEventListener('submit', e => {
  e.preventDefault();
  const x = e.target.elements, send = e.target.querySelector('[type=submit]');
  if (send.hidden) return $('#check').click(); // Enter im ersten Schritt
  busy(send, 'Wird gespeichert …', async () => {
    const r = await api('/manage/games' + (editing ? '/' + editing.id : ''), { method: editing ? 'PUT' : 'POST', body: {
      id: x.id.value, title: x.title.value, text: x.text.value, repo: x.repo.value, entry: x.entry.value, saveKeys: lines(x.saveKeys.value), lockKeys: lines(x.lockKeys.value), ...(cover && { cover }) } });
    $('#game').close();
    await openManage(r.ready ? `„${r.title}“ ist gespeichert und spielbar.` : `„${r.title}“ ist gespeichert und wird noch geholt.`);
    load();
  });
});
$('#remove-game').onclick = e => {
  if (!confirm(`„${editing.title}“ für alle aus dem Portal entfernen? Die Spielstände bleiben auf dem Server und sind wieder da, wenn du das Spiel mit derselben Adresse neu einträgst.`)) return;
  busy(e.target, 'Wird entfernt …', async () => {
    const r = await api('/manage/games/' + editing.id, { method: 'DELETE' });
    $('#game').close();
    await openManage(`„${r.title}“ ist entfernt.`);
    load();
  });
};
/* ---------- Als App installieren ---------- */
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let installEvent = null;
addEventListener('beforeinstallprompt', e => { installEvent = e; $('#install').hidden = standalone; });
addEventListener('appinstalled', () => { installEvent = null; $('#install').hidden = true; });
if (ios && !standalone) $('#install').hidden = false;
$('#install button').onclick = async () => {
  if (installEvent) {
    const e = installEvent;
    installEvent = null; $('#install').hidden = true; // Jedes Angebot des Browsers gilt nur einmal
    await e.prompt();
    return;
  }
  // Auf iPhone und iPad hat die App einen eigenen Speicher, getrennt vom Browser
  $('#ios-save').textContent = user ? 'Melde dich in der App noch einmal an, dann sind deine Stände dort.'
    : 'Wichtig: Die App hat einen eigenen Speicher. Melde dich zuerst hier an und öffne deine Spiele einmal, damit die Stände hochgeladen werden. Danach meldest du dich auch in der App an.';
  $('#ios').showModal();
};
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => b.closest('dialog').close());
addEventListener('online', load);
addEventListener('offline', async () => { online = false; await checkCached(); render(); });
addEventListener('pageshow', e => { if (e.persisted) load(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && !document.querySelector('dialog[open]')) load(); });

load();
// Bittet den Browser, die Stände nicht von selbst zu löschen
navigator.storage?.persist?.().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(r => r.active.postMessage('store-games')).catch(() => {});
