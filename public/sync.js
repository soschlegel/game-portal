/* Wird beim Ausliefern ganz oben in jedes Spiel eingebettet, das Spiel selbst bleibt unverändert.
   Das Spiel speichert wie immer in localStorage. Dieses Script merkt sich Änderungen und gleicht sie
   mit dem Server ab. Schlüssel, die es selbst anlegt, beginnen mit "portal_". */
(() => {
  'use strict';
  const G = window.__PORTAL_GAME, KEYS = G.saveKeys, MAIN = KEYS[0];
  // Selbsttests und Testmodi der Spiele nicht anfassen
  if (/[?&](selftest|sim)=1/.test(location.search)) return;
  let ls;
  try { ls = window.localStorage; ls.getItem('x'); } catch { return; }

  const P = Storage.prototype, rawSet = P.setItem, rawRemove = P.removeItem;
  const get = k => ls.getItem(k), set = (k, v) => rawSet.call(ls, k, v), remove = k => rawRemove.call(ls, k);
  const parse = (s, d) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
  const META = 'portal_meta_' + G.id, USER = 'portal_user';
  const stashKey = o => `portal_stash_${G.id}_${o ?? 'gast'}`;

  /* meta: owner = wem der lokale Stand gehört (null = ohne Anmeldung), rev = Nummer des Serverstands, auf dem er aufbaut,
     chg = Zähler aller Schreibvorgänge, played = chg-Wert beim letzten Schreiben nach einer Eingabe, synced = zuletzt abgeglichen */
  const fresh = owner => ({ owner, rev: 0, chg: 0, played: 0, synced: 0 });
  const meta = () => parse(get(META), null) || fresh(null);
  const setMeta = m => set(META, JSON.stringify(m));
  const user = () => parse(get(USER), null);
  const read = () => Object.fromEntries(KEYS.map(k => [k, get(k)]).filter(e => e[1] !== null));
  function write(data) { for (const k of KEYS) data[k] === undefined ? remove(k) : set(k, data[k]); }
  /* Nur was nach einer Eingabe gespeichert wurde, zählt als offen. Spiele speichern auch von selbst,
     das allein darf keinen Konflikt auslösen. */
  const open = m => m.played > m.synced;

  /* Vor dem Spielstart: liegt hier der Stand einer anderen Person, wird getauscht */
  function swapOwner() {
    const u = user(), id = u ? u.id : null, m = meta();
    if (m.owner === id) return;
    const cur = read(), mine = parse(get(stashKey(id)), null);
    if (MAIN in cur) set(stashKey(m.owner), JSON.stringify({ meta: m, data: cur }));
    if (mine) { write(mine.data); setMeta(mine.meta); remove(stashKey(id)); }
    else if (m.owner === null && MAIN in cur) {
      // Erste Anmeldung auf diesem Gerät: bisher ohne Konto Gespieltes mitnehmen
      setMeta({ ...fresh(id), chg: m.chg, played: m.played, synced: 0 });
    } else { write({}); setMeta(fresh(id)); }
    clearLocks();
  }
  const clearLocks = () => G.lockKeys.forEach(remove);
  try { swapOwner(); } catch (e) { console.error('Portal: Nutzerwechsel', e); return; }

  let frozen = false, touched = false, timer = 0, busy = null, dialog = false, retry = 0;
  for (const t of ['pointerdown', 'touchstart', 'keydown']) addEventListener(t, e => { if (!inUi(e)) touched = true; }, { capture: true, passive: true });

  function noted(k) {
    if (!KEYS.includes(k)) return;
    const m = meta();
    m.chg++;
    if (touched) m.played = m.chg;
    setMeta(m);
    if (touched) schedule(30000);
  }
  P.setItem = function (k, v) {
    if (this !== ls) return rawSet.call(this, k, v);
    if (frozen) return;
    rawSet.call(this, k, v);
    noted(String(k));
  };
  P.removeItem = function (k) {
    if (this !== ls) return rawRemove.call(this, k);
    if (frozen) return;
    rawRemove.call(this, k);
    noted(String(k));
  };
  /* Ab hier schreibt das Spiel nichts mehr, sonst würde es beim Neuladen den neuen Stand überschreiben */
  function reload() { frozen = true; clearLocks(); location.reload(); }

  const device = (() => {
    const a = navigator.userAgent;
    const os = /iPhone/.test(a) ? 'iPhone' : /iPad/.test(a) || (/Macintosh/.test(a) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(a) ? 'Android' : /Windows/.test(a) ? 'Windows-PC' : /Macintosh/.test(a) ? 'Mac' : /Linux/.test(a) ? 'Linux-PC' : 'Gerät';
    const br = /Edg\//.test(a) ? 'Edge' : /Firefox|FxiOS/.test(a) ? 'Firefox' : /Chrome|CriOS/.test(a) ? 'Chrome' : /Safari/.test(a) ? 'Safari' : '';
    return br ? `${os}, ${br}` : os;
  })();
  try { set('portal_device', device); } catch {}
  async function api(method, sub, body, uid, leaving) {
    const s = body && JSON.stringify(body);
    const r = await fetch('/api/saves/' + G.id + sub, {
      method, body: s, cache: 'no-store', credentials: 'same-origin',
      headers: { 'X-Portal': '1', 'X-Portal-User': String(uid), ...(s ? { 'Content-Type': 'application/json' } : {}) },
      // Beim Verlassen der Seite weitersenden; Browser erlauben das nur bis 64 KB
      keepalive: !!leaving && new Blob([s]).size < 60000,
    });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('login'), { login: true });
    if (!r.ok && r.status !== 409) throw new Error('Server ' + r.status);
    return { status: r.status, body: await r.json() };
  }

  function schedule(ms) { if (!timer) timer = setTimeout(() => { timer = 0; sync(); }, ms); }
  function sync(check) {
    if (busy) return busy;
    const job = () => run(check);
    busy = (navigator.locks ? navigator.locks.request('portal_' + G.id, job) : job())
      .then(() => { retry = 0; }, e => {
        if (e.login) { status('login'); return; }
        status('offline');
        retry = Math.min((retry || 15000) * 2, 300000);
        schedule(retry);
      }).finally(() => { busy = null; });
    return busy;
  }
  async function run(check) {
    const u = user();
    if (!u) return status('guest');
    if (frozen || dialog || meta().owner !== u.id) return;
    if (check) {
      const { body: s } = await api('GET', '', null, u.id);
      let m = meta();
      if (m.owner !== u.id || frozen) return;
      // Letzter Upload kam an, nur die Antwort nicht (Seite geschlossen, Netz weg)
      if (m.sent && s.token === m.sent.token && s.rev !== m.rev) setMeta(m = { ...m, rev: s.rev, synced: m.sent.chg, sent: null });
      // Auf dem Server wurde eine Sicherung eingespielt. Dieses Gerät kann weiter sein, also nie still überschreiben.
      if (s.rev > 0 && m.rev > 0 && m.epoch && m.epoch !== s.epoch) {
        return JSON.stringify(read()) === JSON.stringify(s.data) ? take(s) : conflict(s, u, true);
      }
      if (m.epoch !== s.epoch) setMeta(m = { ...m, epoch: s.epoch });
      if (s.rev !== m.rev) {
        if (s.rev > 0 && open(m)) return conflict(s, u);
        if (s.rev > 0) return take(s);
        // Server kennt nichts (mehr): lokalen Stand neu hochladen
        setMeta({ ...m, rev: 0, played: m.chg, synced: -1 });
      }
    }
    if (!await push(u)) {
      const { body: s } = await api('GET', '', null, u.id);
      return conflict(s, u, !!meta().epoch && meta().epoch !== s.epoch);
    }
  }
  /* Bis zum fetch läuft hier alles ohne Warten, damit es auch beim Schließen der Seite noch losgeht */
  async function push(u, leaving) {
    const m = meta(), data = read();
    if (!open(m) || !(MAIN in data)) { status('ok'); return true; }
    status('busy');
    const token = newToken();
    setMeta({ ...m, sent: { token, chg: m.chg } });
    const r = await api('PUT', '', { base: m.rev, epoch: m.epoch, data, device, token }, u.id, leaving);
    if (r.status === 409) return false;
    const n = meta();
    if (n.owner === u.id) setMeta({ ...n, epoch: r.body.epoch, rev: r.body.rev, synced: m.chg, sent: null });
    // Was während des Hochladens gespielt wurde, kommt beim nächsten Mal mit
    status(open(meta()) ? 'busy' : 'ok');
    return true;
  }
  const newToken = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  function leave() {
    const u = user();
    if (busy || !u || frozen || dialog || meta().owner !== u.id || !open(meta())) return;
    busy = push(u, true).then(ok => { if (!ok) schedule(1000); }, () => schedule(15000)).finally(() => { busy = null; });
  }
  function take(s) {
    if (JSON.stringify(read()) === JSON.stringify(s.data)) { const m = meta(); setMeta({ ...m, epoch: s.epoch, rev: s.rev, synced: m.chg, sent: null }); return status('ok'); }
    frozen = true;
    write(s.data);
    setMeta({ ...fresh(meta().owner), epoch: s.epoch, rev: s.rev });
    reload();
  }

  /* ---------- Anzeige ---------- */
  let host = null, root = null, state = '';
  const inUi = e => host && e.composedPath().includes(host);
  const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; };
  const TEXT = { ok: 'Gespeichert', busy: 'Wird gespeichert', offline: 'Offline, wird später gespeichert', login: 'Bitte neu anmelden', guest: 'Nur auf diesem Gerät gespeichert' };
  function ui() {
    if (root || !document.body) return root;
    host = el('div');
    host.style.cssText = 'position:fixed;z-index:2147483000;left:0;top:0;width:0;height:0';
    root = host.attachShadow({ mode: 'open' });
    const css = el('style');
    css.textContent = `
      *{box-sizing:border-box;font-family:system-ui,sans-serif}
      .tab{position:fixed;left:0;top:42%;width:22px;height:52px;padding:0;border:0;border-radius:0 12px 12px 0;background:#10201acc;color:#e9f1ea;display:grid;place-items:center;cursor:pointer;-webkit-tap-highlight-color:transparent}
      .tab::after{content:"";width:8px;height:8px;border-radius:50%;background:#8a978f}
      .tab[data-s=ok]::after{background:#7fd6a0}.tab[data-s=busy]::after{background:#8fc4f0}.tab[data-s=offline]::after{background:#f0c36a}.tab[data-s=login]::after{background:#f08a78}
      .tab:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #fff;outline-offset:2px}
      .menu{position:fixed;left:30px;top:42%;background:#10201a;color:#e9f1ea;border:1px solid #ffffff2e;border-radius:14px;padding:12px 14px;font-size:15px;max-width:260px;display:grid;gap:10px;box-shadow:0 10px 40px #0009}
      .menu a{color:#e9f1ea;font-weight:600;padding:8px 0}
      .back{position:fixed;inset:0;background:#000b;display:grid;place-items:center;padding:16px;overflow:auto}
      .box{background:#10201a;color:#e9f1ea;border:1px solid #ffffff2e;border-radius:18px;padding:20px;max-width:420px;width:100%}
      h2{margin:0 0 8px;font-size:20px;line-height:1.25}p{margin:0 0 14px;font-size:15px;line-height:1.45;color:#c3d0c7}
      .box button{display:block;width:100%;text-align:left;margin-top:10px;padding:12px 14px;min-height:56px;border-radius:12px;border:1px solid #ffffff40;background:#1b3329;color:inherit;font-size:16px;font-weight:600;cursor:pointer}
      .box button span{display:block;font-weight:400;font-size:14px;color:#c3d0c7;margin-top:2px}.box button:disabled{opacity:.6}
      .err{color:#ffb3a6;margin:12px 0 0}[hidden]{display:none!important}`;
    const tab = el('button', 'tab');
    const menu = el('div', 'menu'); menu.hidden = true;
    const info = el('div'), home = el('a', '', 'Zur Spieleauswahl');
    home.href = '/';
    menu.append(info, home);
    tab.onclick = () => { menu.hidden = !menu.hidden; tab.setAttribute('aria-expanded', String(!menu.hidden)); };
    document.addEventListener('pointerdown', e => { if (!inUi(e)) { menu.hidden = true; tab.setAttribute('aria-expanded', 'false'); } }, true);
    root.append(css, tab, menu);
    root.tab = tab; root.info = info; root.home = home;
    document.body.append(host);
    paint();
    return root;
  }
  function status(s) { state = s; paint(); }
  function paint() {
    if (!root) return;
    root.tab.dataset.s = state;
    root.tab.setAttribute('aria-label', 'Spieleportal: ' + (TEXT[state] || 'Verbinde'));
    root.info.textContent = TEXT[state] || 'Verbinde';
    root.home.textContent = state === 'login' || state === 'guest' ? 'Zur Anmeldung' : 'Zur Spieleauswahl';
  }
  const when = t => new Date(t).toLocaleString('de-DE', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

  function conflict(s, u, restored) {
    if (dialog || !ui()) return;
    dialog = true;
    const back = el('div', 'back'), box = el('div', 'box');
    back.setAttribute('role', 'dialog'); back.setAttribute('aria-modal', 'true'); back.setAttribute('aria-label', 'Zwei Spielstände');
    const err = el('p', 'err'); err.hidden = true; err.setAttribute('role', 'alert');
    const mk = (t, sub) => { const b = el('button', '', t); b.append(el('span', '', sub)); return b; };
    const here = mk('Stand von diesem Gerät', 'Der Stand, den du gerade siehst');
    const there = mk('Stand vom Server', `Gespeichert ${when(s.t)}, ${s.device}`);
    const act = fn => async () => {
      here.disabled = there.disabled = true; err.hidden = true;
      try { await fn(); } catch (e) {
        err.textContent = e.login ? 'Bitte zuerst auf der Startseite neu anmelden.' : 'Keine Verbindung. Bitte gleich noch einmal versuchen.';
        err.hidden = false; here.disabled = there.disabled = false;
      }
    };
    const close = () => { back.remove(); dialog = false; };
    here.onclick = act(async () => {
      const m = meta(), r = await api('PUT', '', { base: s.rev, epoch: s.epoch, data: read(), device, token: newToken() }, u.id);
      if (r.status === 409) { const { body } = await api('GET', '', null, u.id); close(); return conflict(body, u); }
      setMeta({ ...meta(), epoch: r.body.epoch, rev: r.body.rev, synced: m.chg, sent: null });
      close(); status('ok');
    });
    there.onclick = act(async () => {
      const data = read();
      if (MAIN in data) await api('POST', '/archive', { data, device }, u.id);
      close();
      take(s);
    });
    box.append(el('h2', '', 'Welcher Spielstand soll weitergehen?'),
      el('p', '', `${restored ? 'Auf dem Server wurde eine Sicherung eingespielt.' : `${G.title} wurde auf zwei Geräten gespielt.`} Der andere Stand bleibt auf der Startseite unter „Ältere Stände“ erhalten.`), here, there, err);
    back.append(box); root.append(back); here.focus();
  }

  /* ---------- Ablauf ---------- */
  addEventListener('storage', e => { if (e.key === USER && (parse(e.newValue, null)?.id ?? null) !== meta().owner) reload(); });
  addEventListener('online', () => sync(true));
  // Erst nach dem Spiel anmelden: beim Verlassen soll es zuerst selbst speichern
  document.addEventListener('DOMContentLoaded', () => {
    addEventListener('visibilitychange', () => {
      if (document.hidden) leave();
      else { touched = false; sync(true); }
    });
    addEventListener('pagehide', leave);
  });
  addEventListener('pageshow', e => { if (e.persisted && (user()?.id ?? null) !== meta().owner) reload(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ui); else ui();
  sync(true);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
