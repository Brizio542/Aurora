'use strict';
/* Aurora – player di musica in streaming (PWA).
   Sorgenti: Internet Archive (nessuna chiave), Audius (nessuna chiave), Jamendo (client_id gratuito).
   Offline: i brani di Internet Archive e Jamendo si salvano nel browser (IndexedDB). */

const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const main = $('#main');
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const state = {
  queue: [], index: -1, shuffle: false, repeat: 0, // repeat: 0 off, 1 coda, 2 brano
  favs: store.get('favs', []),
  recents: store.get('recents', []),
  jamKey: store.get('jamKey', ''),
  searchSrc: store.get('searchSrc', 'all'),
  downloads: [], dlIds: new Set(), progress: new Map(),
  view: null,
};

const GENRES = [
  ['Jazz', 'jazz', 265], ['Rock', 'rock', 350], ['Elettronica', 'electronic', 190], ['Classica', 'classical', 40],
  ['Pianoforte', 'piano', 285], ['Ambient', 'ambient', 160], ['Folk', 'folk', 25], ['Blues', 'blues', 215],
  ['Hip hop', 'hip hop', 320], ['Lo-fi', 'lofi', 300],
];

/* ---------- utilità ---------- */
const fmt = (s) => {
  if (!isFinite(s) || s <= 0) return '';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const fmtT = (s) => (fmt(s) || '0:00');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const placeholder = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2d2457"/><text x="32" y="42" font-size="30" text-anchor="middle" fill="#8b5cf6">♪</text></svg>');
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const fixImg = (img) => { img.onerror = () => { img.onerror = null; img.src = placeholder; }; return img; };
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('Errore di rete (' + r.status + ')');
  return r.json();
}

/* ---------- archivio offline (IndexedDB) ---------- */
const idb = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('aurora', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('tracks', { keyPath: 'id' });
      r.onsuccess = () => { this._db = r.result; res(r.result); };
      r.onerror = () => rej(r.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('tracks', mode);
      const out = fn(t.objectStore('tracks'));
      t.oncomplete = () => res(out.result);
      t.onerror = () => rej(t.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  get(id) { return this.tx('readonly', (s) => s.get(id)); },
  put(rec) { return this.tx('readwrite', (s) => s.put(rec)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
};

async function refreshDownloads() {
  try {
    const recs = await idb.all();
    state.downloads = recs.map((r) => r.meta);
    state.dlIds = new Set(recs.map((r) => r.id));
  } catch { state.downloads = []; state.dlIds = new Set(); }
}

function flash(msg, err) {
  let t = $('#toast');
  if (!t) { t = el('div'); t.id = 'toast'; t.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(var(--player-h) + var(--nav-h) + 14px);z-index:40;padding:10px 16px;border-radius:12px;background:#000d;max-width:90vw;font-size:14px'; document.body.appendChild(t); }
  t.textContent = msg; t.style.color = err ? '#f9a8d4' : '#fff'; t.hidden = false;
  clearTimeout(flash._t); flash._t = setTimeout(() => { t.hidden = true; }, 3500);
}

async function downloadTrack(t) {
  if (t.src === 'audius') return flash('I brani Audius sono solo in streaming: offline non disponibile.', true);
  if (state.progress.has(t.id)) return;
  state.progress.set(t.id, 0); syncMarks();
  try {
    const r = await fetch(t.url);
    if (!r.ok) throw new Error('Download non riuscito (' + r.status + ')');
    const total = +r.headers.get('content-length') || 0;
    const reader = r.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (total) { state.progress.set(t.id, Math.min(99, Math.round((got / total) * 100))); syncMarks(); }
    }
    const blob = new Blob(chunks, { type: r.headers.get('content-type') || 'audio/mpeg' });
    await idb.put({ id: t.id, meta: { ...t, offline: true }, blob });
    await refreshDownloads();
    flash('Scaricato: ' + t.title);
  } catch (e) {
    flash((e && e.message) || 'Download non riuscito: il server potrebbe bloccare il salvataggio dal browser.', true);
  } finally {
    state.progress.delete(t.id); syncMarks();
    if (state.view?.type === 'downloads') show(state.view);
  }
}
async function removeDownload(t) {
  await idb.del(t.id); await refreshDownloads(); syncMarks();
  if (state.view?.type === 'downloads') show(state.view);
}
function toggleDl(t) {
  if (state.dlIds.has(t.id)) { if (confirm('Rimuovere il download di "' + t.title + '"?')) removeDownload(t); }
  else downloadTrack(t);
}
function toggleFav(t) {
  const i = state.favs.findIndex((f) => f.id === t.id);
  if (i >= 0) state.favs.splice(i, 1); else state.favs.push(stripTrack(t));
  store.set('favs', state.favs); syncMarks();
  if (state.view?.type === 'library') show(state.view);
}
const stripTrack = (t) => ({ kind: 'track', src: t.src, id: t.id, title: t.title, artist: t.artist, album: t.album, cover: t.cover, url: t.url, duration: t.duration });

/* ---------- sorgenti ---------- */
const sources = {
  async archive(query) {
    const q = query.trim() || 'jazz';
    const lucene = `(${q}) AND mediatype:audio AND (collection:audio_music OR collection:netlabels OR collection:etree OR collection:opensource_audio)`;
    const url = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent(lucene) +
      '&fl[]=identifier&fl[]=title&fl[]=creator&rows=24&sort[]=downloads+desc&output=json';
    const data = await getJSON(url);
    return (data.response?.docs || []).map((d) => ({
      kind: 'album', src: 'archive', id: d.identifier,
      title: Array.isArray(d.title) ? d.title[0] : d.title || d.identifier,
      artist: Array.isArray(d.creator) ? d.creator.join(', ') : d.creator || 'Artista sconosciuto',
      cover: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
    }));
  },
  async archiveTracks(album) {
    const data = await getJSON('https://archive.org/metadata/' + encodeURIComponent(album.id));
    const files = (data.files || []).filter((f) => /mp3/i.test(f.format || '') || /\.mp3$/i.test(f.name || ''));
    const seen = new Set();
    return files.filter((f) => !seen.has(f.name) && seen.add(f.name)).map((f) => ({
      kind: 'track', src: 'archive', id: album.id + '/' + f.name,
      title: f.title || f.name.replace(/\.mp3$/i, ''),
      artist: f.creator || album.artist, album: album.title, cover: album.cover,
      url: `https://archive.org/download/${encodeURIComponent(album.id)}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
      duration: parseFloat(f.length) || 0,
    }));
  },
  async jamendo(query) {
    if (!state.jamKey) throw new Error('Per Jamendo inserisci il Client ID in ⚙ Impostazioni.');
    const p = new URLSearchParams({ client_id: state.jamKey, format: 'json', limit: '30', audioformat: 'mp32', imagesize: '200' });
    if (query.trim()) p.set('search', query.trim()); else p.set('order', 'popularity_week');
    const data = await getJSON('https://api.jamendo.com/v3.0/tracks/?' + p);
    if (data.headers?.status === 'failed') throw new Error(data.headers.error_message || 'Errore Jamendo');
    return (data.results || []).map((t) => ({
      kind: 'track', src: 'jamendo', id: 'j' + t.id, title: t.name, artist: t.artist_name,
      album: t.album_name, cover: t.image || t.album_image, url: t.audio, duration: t.duration,
    }));
  },
  async audius(query) {
    const q = query.trim();
    const base = 'https://api.audius.co/v1/tracks';
    const url = q ? `${base}/search?query=${encodeURIComponent(q)}&app_name=aurora&limit=30` : `${base}/trending?app_name=aurora&limit=30`;
    const data = await getJSON(url);
    return (data.data || []).map((t) => ({
      kind: 'track', src: 'audius', id: 'a' + t.id, title: t.title, artist: t.user?.name || 'Artista',
      cover: t.artwork?.['150x150'] || t.artwork?.['480x480'],
      url: `https://api.audius.co/v1/tracks/${t.id}/stream?app_name=aurora`, duration: t.duration,
    }));
  },
};
const SRC_NAME = { archive: 'Internet Archive', jamendo: 'Jamendo', audius: 'Audius' };

/* ---------- navigazione (con tasto Indietro) ---------- */
function go(view, replace) {
  const depth = history.state?.depth || 0;
  const st = { view, depth: replace ? depth : depth + 1 };
  if (replace) history.replaceState(st, ''); else history.pushState(st, '');
  show(view);
}
window.addEventListener('popstate', (e) => show(e.state?.view || { type: 'home' }));
$('#btnBack').onclick = () => history.back();
document.querySelectorAll('#nav button').forEach((b) => {
  b.onclick = () => {
    const type = b.dataset.go;
    if (state.view?.type === type && type !== 'search') { main.scrollIntoView(); window.scrollTo(0, 0); return; }
    go({ type });
  };
});

const TITLES = { search: 'Cerca', library: 'Preferiti', downloads: 'Scaricati', queue: 'In coda' };
function greeting() { const h = new Date().getHours(); return h < 6 ? 'Buonanotte' : h < 13 ? 'Buongiorno' : h < 19 ? 'Buon pomeriggio' : 'Buonasera'; }

function show(view) {
  state.view = view;
  const tab = ['home', 'search', 'library', 'downloads'].includes(view.type) ? view.type : null;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.go === tab));
  $('#viewTitle').textContent = view.type === 'home' ? greeting() : view.type === 'album' ? '' : TITLES[view.type] || '';
  $('#btnBack').hidden = !(history.state?.depth > 0);
  main.innerHTML = '';
  window.scrollTo(0, 0);
  ({ home: renderHome, search: renderSearch, library: renderLibrary, downloads: renderDownloads, queue: renderQueue, album: renderAlbum }[view.type] || renderHome)(view);
  syncMarks();
}

/* ---------- componenti ---------- */
function openItem(it, list) {
  if (it.kind === 'album') return go({ type: 'album', album: it });
  const tracks = list.filter((x) => x.kind === 'track');
  playQueue(tracks, tracks.indexOf(it));
}

function rowEl(it, list) {
  const li = el('li', 'row'); li.dataset.id = it.id;
  const img = fixImg(el('img')); img.loading = 'lazy'; img.alt = ''; img.src = it.cover || placeholder;
  const t = el('div', 't', `<b>${esc(it.title)}</b><span>${esc(it.artist)}${it.album && it.kind === 'track' ? ' · ' + esc(it.album) : ''}</span>`);
  li.append(img, t);
  if (it.kind === 'album') {
    li.append(el('span', 'badge', 'album'), el('span', 'chev', '›'));
  } else {
    li.append(el('span', 'd', fmt(it.duration)));
    const f = el('button', 'mini fav'); f.setAttribute('aria-label', 'Preferito');
    f.onclick = (e) => { e.stopPropagation(); toggleFav(it); };
    li.append(f);
    if (it.src !== 'audius') {
      const d = el('button', 'mini dl'); d.setAttribute('aria-label', 'Scarica per offline');
      d.onclick = (e) => { e.stopPropagation(); toggleDl(it); };
      li.append(d);
    }
  }
  li.onclick = () => openItem(it, list);
  return li;
}
function listEl(items) { const ul = el('ul', 'list'); items.forEach((it) => ul.appendChild(rowEl(it, items))); return ul; }

function cardEl(it, list) {
  const b = el('button', 'card'); b.dataset.id = it.id;
  const img = fixImg(el('img')); img.loading = 'lazy'; img.alt = ''; img.src = it.cover || placeholder;
  b.append(img, el('b', null, esc(it.title)), el('span', null, esc(it.artist)));
  b.onclick = () => openItem(it, list);
  return b;
}

function section(title) {
  const s = el('section', 'section');
  if (title) s.appendChild(el('h2', null, esc(title)));
  main.appendChild(s);
  return s;
}

async function shelf(title, loader, opts = {}) {
  const s = section(title);
  const body = el('div', 'skeleton', 'Carico…'); s.appendChild(body);
  try {
    const items = await loader();
    if (!items.length) { s.remove(); return; }
    const c = el('div', 'cards');
    items.slice(0, 20).forEach((it) => c.appendChild(cardEl(it, items)));
    body.replaceWith(c);
    syncMarks();
  } catch (e) {
    if (opts.quiet) s.remove(); else body.replaceWith(el('div', 'note err', esc(e.message || 'Non disponibile')));
  }
}

function playHeader(list, label) {
  const a = el('div', 'actions');
  const p = el('button', 'btn primary', '▶ Riproduci'); p.onclick = () => list.length && playQueue(list, 0);
  const s = el('button', 'btn', '⤮ Casuale'); s.onclick = () => { if (!list.length) return; state.shuffle = true; syncMarks(); playQueue(list, Math.floor(Math.random() * list.length)); };
  a.append(p, s);
  return a;
}

/* ---------- viste ---------- */
function renderHome() {
  const g = section('Esplora per genere');
  const tiles = el('div', 'tiles');
  GENRES.forEach(([label, q, h]) => {
    const b = el('button', 'tile', esc(label)); b.style.setProperty('--h', h);
    b.onclick = () => go({ type: 'search', q });
    tiles.appendChild(b);
  });
  g.appendChild(tiles);

  if (state.recents.length) {
    const s = section('Ascoltati di recente');
    const c = el('div', 'cards');
    state.recents.forEach((it) => c.appendChild(cardEl(it, state.recents)));
    s.appendChild(c);
  }
  shelf('In tendenza su Audius', () => sources.audius(''), { quiet: true });
  if (state.jamKey) shelf('Popolari su Jamendo', () => sources.jamendo(''), { quiet: true });
  else { const s = section('Jamendo'); s.appendChild(el('div', 'note', 'Aggiungi il tuo Client ID gratuito in ⚙ Impostazioni per vedere anche i brani popolari di Jamendo.')); }
  shelf('Jazz da Internet Archive', () => sources.archive('jazz'), { quiet: true });
  shelf('Classica da Internet Archive', () => sources.archive('classical piano'), { quiet: true });
}

let searchToken = 0, searchTimer;
function renderSearch(view) {
  const bar = el('form', 'searchbar');
  const input = el('input'); input.type = 'search'; input.placeholder = 'Brani, artisti, generi…'; input.value = view.q || ''; input.autocomplete = 'off';
  bar.appendChild(input);
  const pills = el('div', 'pills');
  [['all', 'Tutto'], ['audius', 'Audius'], ['jamendo', 'Jamendo'], ['archive', 'Internet Archive']].forEach(([k, label]) => {
    const b = el('button', k === state.searchSrc ? 'on' : '', label); b.type = 'button';
    b.onclick = () => { state.searchSrc = k; store.set('searchSrc', k); pills.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); run(); };
    pills.appendChild(b);
  });
  const out = el('div');
  main.append(bar, pills, out);

  const run = async () => {
    const q = input.value.trim();
    if (history.state) history.replaceState({ ...history.state, view: { type: 'search', q } }, '');
    state.view = { type: 'search', q };
    const mine = ++searchToken;
    out.innerHTML = '';
    if (!q) {
      const tiles = el('div', 'tiles');
      GENRES.forEach(([label, gq, h]) => { const b = el('button', 'tile', esc(label)); b.style.setProperty('--h', h); b.onclick = () => { input.value = gq; run(); }; tiles.appendChild(b); });
      out.append(el('h2', null, 'Esplora tutto'), tiles);
      return;
    }
    out.appendChild(el('div', 'skeleton', 'Cerco…'));
    const list = state.searchSrc === 'all' ? ['audius', 'jamendo', 'archive'] : [state.searchSrc];
    const results = await Promise.allSettled(list.map((s) => sources[s](q)));
    if (mine !== searchToken) return;
    out.innerHTML = '';
    const tracks = [], albums = [], notes = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') r.value.forEach((x) => (x.kind === 'album' ? albums : tracks).push(x));
      else if (!(list[i] === 'jamendo' && !state.jamKey && state.searchSrc === 'all')) notes.push(`${SRC_NAME[list[i]]}: ${r.reason?.message || 'non disponibile'}`);
    });
    if (tracks.length) { const s = el('section', 'section'); s.append(el('h2', null, 'Brani'), listEl(tracks)); out.appendChild(s); }
    if (albums.length) { const s = el('section', 'section'); s.append(el('h2', null, 'Album (Internet Archive)'), listEl(albums)); out.appendChild(s); }
    if (!tracks.length && !albums.length) out.appendChild(el('div', 'empty', 'Nessun risultato.'));
    notes.forEach((n) => out.appendChild(el('div', 'note err', esc(n))));
    syncMarks();
  };
  bar.onsubmit = (e) => { e.preventDefault(); clearTimeout(searchTimer); run(); };
  input.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(run, 500); };
  run();
  if (!view.q) input.focus();
}

async function renderAlbum(view) {
  const a = view.album;
  const hero = el('div', 'hero');
  const img = fixImg(el('img')); img.alt = ''; img.src = a.cover || placeholder;
  hero.append(img, el('div', null, `<p>Album</p><h2>${esc(a.title)}</h2><p>${esc(a.artist)}</p>`));
  main.appendChild(hero);
  const body = el('div', 'skeleton', 'Carico le tracce…'); main.appendChild(body);
  try {
    const tracks = await sources.archiveTracks(a);
    if (state.view?.album !== a) return;
    if (!tracks.length) return body.replaceWith(el('div', 'empty', 'Nessuna traccia MP3 in questo album.'));
    const wrap = el('div'); wrap.append(playHeader(tracks), listEl(tracks));
    body.replaceWith(wrap); syncMarks();
  } catch (e) { body.replaceWith(el('div', 'note err', esc(e.message))); }
}

function renderTrackList(items, emptyMsg) {
  if (!items.length) return main.appendChild(el('div', 'empty', emptyMsg));
  main.append(playHeader(items), listEl(items));
}
function renderLibrary() { renderTrackList(state.favs, 'Non hai ancora preferiti: tocca ♡ accanto a un brano.'); }
function renderDownloads() { renderTrackList(state.downloads, 'Nessun brano scaricato. Tocca ⬇ accanto a un brano di Internet Archive o Jamendo.'); }
function renderQueue() { renderTrackList(state.queue, 'La coda è vuota: avvia un brano per riempirla.'); }

/* ---------- player ---------- */
let objUrl = null;
function playQueue(tracks, start) {
  state.queue = tracks.slice(); state.index = Math.max(0, start);
  load(true);
}
async function load(autoplay) {
  const t = state.queue[state.index];
  if (!t) return;
  if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
  let src = t.url;
  if (state.dlIds.has(t.id)) {
    try { const rec = await idb.get(t.id); if (rec?.blob) src = objUrl = URL.createObjectURL(rec.blob); } catch {}
  }
  if (state.queue[state.index] !== t) return;
  audio.src = src;
  $('#player').hidden = false;
  $('#title').textContent = t.title;
  $('#artist').textContent = t.artist;
  const cover = fixImg($('#cover')); cover.src = t.cover || placeholder;
  document.title = `${t.title} – Aurora`;
  state.recents = [stripTrack(t), ...state.recents.filter((x) => x.id !== t.id)].slice(0, 20);
  store.set('recents', state.recents);
  if (autoplay) audio.play().catch(() => flash('Tocca play per avviare la riproduzione.', true));
  setMediaSession(t);
  syncMarks();
}
function next(auto) {
  if (!state.queue.length) return;
  if (auto && state.repeat === 2) { audio.currentTime = 0; audio.play(); return; }
  let i = state.index + 1;
  if (state.shuffle && state.queue.length > 1) { do { i = Math.floor(Math.random() * state.queue.length); } while (i === state.index); }
  if (i >= state.queue.length) { if (state.repeat === 1) i = 0; else { audio.pause(); return; } }
  state.index = i; load(true);
}
function prev() {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  state.index = (state.index - 1 + state.queue.length) % state.queue.length; load(true);
}
const togglePlay = () => (audio.paused ? audio.play().catch(() => {}) : audio.pause());

/* aggiorna evidenziazioni e pulsanti ♡ / ⬇ ovunque */
function syncMarks() {
  const cur = state.queue[state.index];
  document.querySelectorAll('[data-id]').forEach((n) => {
    const id = n.dataset.id;
    n.classList.toggle('playing', !!cur && id === cur.id);
    const f = n.querySelector('.fav');
    if (f) { const on = state.favs.some((x) => x.id === id); f.textContent = on ? '♥' : '♡'; f.classList.toggle('on', on); }
    const d = n.querySelector('.dl');
    if (d) { const p = state.progress.get(id); d.textContent = p != null ? p + '%' : state.dlIds.has(id) ? '✔' : '⬇'; d.classList.toggle('on', state.dlIds.has(id)); }
  });
  if (cur) {
    const fav = state.favs.some((x) => x.id === cur.id), dl = state.dlIds.has(cur.id), p = state.progress.get(cur.id);
    $('#btnFav').textContent = fav ? '♥' : '♡'; $('#btnFav').classList.toggle('on', fav);
    $('#btnDl').textContent = p != null ? p + '%' : dl ? '✔' : '⬇'; $('#btnDl').classList.toggle('on', dl);
    $('#btnDl').hidden = cur.src === 'audius';
  }
  $('#btnShuffle').classList.toggle('on', state.shuffle);
}

function setMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: t.artist, album: t.album || '', artwork: t.cover ? [{ src: t.cover, sizes: '200x200' }] : [],
  });
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  h('play', () => audio.play()); h('pause', () => audio.pause());
  h('previoustrack', prev); h('nexttrack', () => next(false));
  h('seekto', (d) => { audio.currentTime = d.seekTime; });
}

/* ---------- eventi ---------- */
audio.addEventListener('play', () => { $('#btnPlay').textContent = '⏸'; });
audio.addEventListener('pause', () => { $('#btnPlay').textContent = '▶'; });
audio.addEventListener('ended', () => next(true));
audio.addEventListener('error', () => { if (!audio.src) return; flash('Brano non riproducibile, passo al successivo.', true); setTimeout(() => next(false), 900); });
audio.addEventListener('loadedmetadata', () => { $('#tDur').textContent = fmtT(audio.duration); });
let seeking = false;
audio.addEventListener('timeupdate', () => {
  $('#tCur').textContent = fmtT(audio.currentTime);
  if (!seeking && audio.duration) $('#seek').value = Math.round((audio.currentTime / audio.duration) * 1000);
});
$('#seek').addEventListener('input', () => { seeking = true; });
$('#seek').addEventListener('change', (e) => { if (audio.duration) audio.currentTime = (e.target.value / 1000) * audio.duration; seeking = false; });
$('#vol').addEventListener('input', (e) => { audio.volume = e.target.value / 100; store.set('vol', e.target.value); });
$('#btnPlay').onclick = togglePlay;
$('#btnNext').onclick = () => next(false);
$('#btnPrev').onclick = prev;
$('#btnFav').onclick = () => { const t = state.queue[state.index]; if (t) toggleFav(t); };
$('#btnDl').onclick = () => { const t = state.queue[state.index]; if (t) toggleDl(t); };
$('#btnQueue').onclick = () => { if (state.view?.type !== 'queue') go({ type: 'queue' }); };
$('#btnShuffle').onclick = () => { state.shuffle = !state.shuffle; syncMarks(); };
$('#btnRepeat').onclick = (e) => {
  state.repeat = (state.repeat + 1) % 3;
  e.currentTarget.textContent = ['⟲', '🔁', '🔂'][state.repeat];
  e.currentTarget.classList.toggle('on', state.repeat > 0);
};
document.addEventListener('keydown', (e) => {
  if (/INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  if (e.code === 'ArrowRight') next(false);
  if (e.code === 'ArrowLeft') prev();
});

/* impostazioni */
const dlg = $('#dlgSettings');
$('#btnSettings').onclick = () => { $('#jamKey').value = state.jamKey; dlg.showModal(); };
$('#btnSaveSettings').onclick = () => {
  state.jamKey = $('#jamKey').value.trim(); store.set('jamKey', state.jamKey);
  setTimeout(() => state.view && show(state.view), 0);
};

/* installazione: il banner compare solo se l'app NON è già installata */
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches || navigator.standalone === true;
let deferred = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); deferred = e;
  if (!isStandalone() && !store.get('installed', false) && !store.get('installDismissed', false)) $('#installBar').hidden = false;
});
window.addEventListener('appinstalled', () => { store.set('installed', true); $('#installBar').hidden = true; deferred = null; });
$('#btnInstall').onclick = async () => { if (deferred) { deferred.prompt(); await deferred.userChoice; deferred = null; } $('#installBar').hidden = true; };
$('#btnInstallClose').onclick = () => { store.set('installDismissed', true); $('#installBar').hidden = true; };
if (isStandalone()) store.set('installed', true);

/* avvio */
(async function init() {
  const v = store.get('vol', 80);
  $('#vol').value = v; audio.volume = v / 100;
  await refreshDownloads();
  const start = navigator.onLine ? { type: 'home' } : { type: 'downloads' };
  history.replaceState({ view: start, depth: 0 }, '');
  show(start);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
