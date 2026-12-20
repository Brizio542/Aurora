'use strict';
/* Aurora – player di musica in streaming (PWA).
   Fonti: Internet Archive, Audius, Jamendo (client_id gratuito), anteprime iTunes, YouTube (chiave gratuita).
   Offline: i brani scaricabili (Internet Archive, Jamendo se consentito) si salvano nel browser (IndexedDB). */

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
  searches: store.get('searches', []),
  jamKey: store.get('jamKey', ''),
  ytKey: store.get('ytKey', ''),
  downloads: [], dlIds: new Set(), progress: new Map(),
  view: null,
  settings: { audius: true, archive: true, archive78: true, jamendo: true, itunes: true, youtube: true, fullService: 'spotify', onlyDownloadable: false, autoNext: true, ...store.get('settings', {}) },
};
const APP_VERSION = '1.4';
const saveSettings = () => store.set('settings', state.settings);
function enabledSources() {
  const s = state.settings, out = [];
  if (s.audius && !s.onlyDownloadable) out.push('audius');
  if (s.jamendo) out.push('jamendo');
  if (s.archive) out.push('archive');
  if (s.archive78) out.push('archive78');
  if (s.itunes && !s.onlyDownloadable) out.push('itunes');
  if (s.youtube && state.ytKey && !s.onlyDownloadable) out.push('youtube');
  return out;
}
/* scaricabile: Internet Archive sì, Jamendo solo se lo permette il brano, gli altri mai */
const canDl = (t) => t.src === 'archive' || (t.src === 'jamendo' && t.downloadable === true);
const fmtBytes = (b) => (b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB');

const GENRES = [
  ['Jazz', 'jazz', 265], ['Rock', 'rock', 350], ['Elettronica', 'electronic', 190], ['Classica', 'classical', 40],
  ['Pianoforte', 'piano', 285], ['Ambient', 'ambient', 160], ['Folk', 'folk', 25], ['Blues', 'blues', 215],
  ['Hip hop', 'hip hop', 320], ['Lo-fi', 'lofi', 300], ['Pop', 'pop', 330], ['Metal', 'metal', 0],
];

/* ---------- utilità ---------- */
const fmt = (s) => (!isFinite(s) || s <= 0 ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
const fmtT = (s) => fmt(s) || '0:00';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const decodeHtml = (s) => { const t = document.createElement('textarea'); t.innerHTML = s; return t.value; };
const placeholder = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2d2457"/><text x="32" y="42" font-size="30" text-anchor="middle" fill="#8b5cf6">♪</text></svg>');
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const fixImg = (img) => { img.onerror = () => { img.onerror = null; img.src = placeholder; }; return img; };
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) {
    let msg = 'Errore di rete (' + r.status + ')';
    try { const j = await r.json(); if (j?.error?.message) msg = j.error.message; } catch {}
    throw new Error(msg);
  }
  return r.json();
}
function flash(msg, err) {
  let t = $('#toast');
  if (!t) { t = el('div'); t.id = 'toast'; t.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(var(--player-h) + var(--nav-h) + 14px);z-index:40;padding:10px 16px;border-radius:12px;background:#000d;max-width:90vw;font-size:14px'; document.body.appendChild(t); }
  t.textContent = msg; t.style.color = err ? '#f9a8d4' : '#fff'; t.hidden = false;
  clearTimeout(flash._t); flash._t = setTimeout(() => { t.hidden = true; }, 4000);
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
  renderSidebar();
}
const stripTrack = (t) => ({ kind: 'track', src: t.src, id: t.id, title: t.title, artist: t.artist, album: t.album, cover: t.cover, url: t.url, dlUrl: t.dlUrl, downloadable: t.downloadable, link: t.link, videoId: t.videoId, duration: t.duration });

async function downloadTrack(t) {
  if (!canDl(t)) {
    return flash(t.src === 'itunes' ? 'Questa è un\'anteprima di 30 secondi: non si può scaricare. Usa ↗ per ascoltare il brano intero sul tuo servizio.'
      : t.src === 'audius' ? 'Questo brano è di Audius: si può solo ascoltare in streaming. I brani di Internet Archive si possono scaricare.'
      : t.src === 'youtube' ? 'I video di YouTube si possono solo ascoltare in streaming.'
      : 'L\'artista non permette il download di questo brano: si può solo ascoltare in streaming.', true);
  }
  if (state.progress.has(t.id)) return;
  state.progress.set(t.id, 0); syncMarks();
  try { navigator.storage?.persist?.(); } catch {}
  try {
    const r = await fetch(t.dlUrl || t.url);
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
    await idb.put({ id: t.id, meta: { ...stripTrack(t), offline: true }, blob });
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
  store.set('favs', state.favs); syncMarks(); renderSidebar();
  if (state.view?.type === 'library') show(state.view);
}

/* ---------- sorgenti ---------- */
const sources = {
  async archiveSearch(query, collections, fallback) {
    const words = query.replace(/["':()\[\]{}^~*?\\\/!&|+-]/g, ' ').trim().split(/\s+/).filter(Boolean).join(' ') || fallback;
    const lucene = `(${words}) AND mediatype:audio AND (${collections.map((c) => 'collection:' + c).join(' OR ')})`;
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
  archive(query) { return this.archiveSearch(query, ['audio_music', 'netlabels', 'etree', 'opensource_audio'], 'jazz'); },
  archive78(query) { return this.archiveSearch(query, ['78rpm', 'georgeblood'], 'jazz'); },
  async archiveTracks(album) {
    const data = await getJSON('https://archive.org/metadata/' + encodeURIComponent(album.id));
    const mp3 = (data.files || []).filter((f) => /\.mp3$/i.test(f.name || ''));
    const vbr = mp3.filter((f) => /VBR MP3/i.test(f.format || ''));
    const files = vbr.length ? vbr : mp3;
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
    if (!state.jamKey) throw new Error('Per Jamendo inserisci il Client ID in Impostazioni.');
    const p = new URLSearchParams({ client_id: state.jamKey, format: 'json', limit: '30', audioformat: 'mp32', imagesize: '200' });
    if (query.trim()) p.set('search', query.trim()); else p.set('order', 'popularity_week');
    const data = await getJSON('https://api.jamendo.com/v3.0/tracks/?' + p);
    if (data.headers?.status === 'failed') throw new Error(data.headers.error_message || 'Errore Jamendo');
    return (data.results || []).map((t) => ({
      kind: 'track', src: 'jamendo', id: 'j' + t.id, title: t.name, artist: t.artist_name,
      album: t.album_name, cover: t.image || t.album_image, url: t.audio, duration: t.duration,
      downloadable: t.audiodownload_allowed === true, dlUrl: t.audiodownload_allowed === true ? t.audiodownload : undefined,
    }));
  },
  async itunes(query) {
    const q = query.trim();
    if (!q) return [];
    const d = await getJSON('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&media=music&entity=song&limit=30&country=IT');
    return (d.results || []).filter((r) => r.previewUrl).map((r) => ({
      kind: 'track', src: 'itunes', id: 'i' + r.trackId, title: r.trackName, artist: r.artistName, album: r.collectionName,
      cover: (r.artworkUrl100 || '').replace('100x100', '200x200'), url: r.previewUrl, duration: 30, link: r.trackViewUrl,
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
  async youtube(query) {
    if (!state.ytKey) throw new Error('Per YouTube inserisci la chiave API in Impostazioni.');
    const q = query.trim();
    if (!q) return [];
    const p = new URLSearchParams({ part: 'snippet', type: 'video', videoCategoryId: '10', videoEmbeddable: 'true', maxResults: '20', q, key: state.ytKey });
    const d = await getJSON('https://www.googleapis.com/youtube/v3/search?' + p);
    return (d.items || []).filter((i) => i.id?.videoId).map((i) => ({
      kind: 'track', src: 'youtube', id: 'y' + i.id.videoId, videoId: i.id.videoId,
      title: decodeHtml(i.snippet.title), artist: decodeHtml(i.snippet.channelTitle),
      cover: i.snippet.thumbnails?.medium?.url || i.snippet.thumbnails?.default?.url,
    }));
  },
};
const SRC_NAME = { archive: 'Internet Archive', archive78: 'Dischi d\'epoca', jamendo: 'Jamendo', audius: 'Audius', itunes: 'Anteprime 30s', youtube: 'YouTube' };

/* apre il brano intero sul servizio scelto nelle impostazioni */
function openFull(t) {
  const q = encodeURIComponent(`${t.artist} ${t.title}`);
  const s = state.settings.fullService;
  const url = s === 'ytmusic' ? 'https://music.youtube.com/search?q=' + q : s === 'apple' ? (t.link || 'https://music.apple.com/it/search?term=' + q) : 'https://open.spotify.com/search/' + q;
  window.open(url, '_blank', 'noopener');
}

/* ---------- navigazione (con tasto Indietro) ---------- */
function go(view, replace) {
  const depth = history.state?.depth || 0;
  const st = { view, depth: replace ? depth : depth + 1 };
  if (replace) history.replaceState(st, ''); else history.pushState(st, '');
  show(view);
}
window.addEventListener('popstate', (e) => show(e.state?.view || { type: 'home' }));
$('#btnBack').onclick = () => history.back();
const goHome = () => { if (state.view?.type === 'home') { show(state.view); } else go({ type: 'home' }); };
$('#brand').onclick = goHome;
$('#brandTop').onclick = goHome;
document.querySelectorAll('#nav button').forEach((b) => {
  b.onclick = () => {
    const type = b.dataset.go;
    if (state.view?.type === type && type !== 'search') { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    go({ type });
  };
});
/* ingranaggio: un clic apre le impostazioni, un secondo clic torna indietro */
$('#btnSettings').onclick = () => {
  if (state.view?.type === 'settings') { if (history.state?.depth > 0) history.back(); else go({ type: 'home' }, true); }
  else go({ type: 'settings' });
};

const TITLES = { search: 'Cerca', library: 'Preferiti', downloads: 'Scaricati', queue: 'In coda', settings: 'Impostazioni' };
function greeting() { const h = new Date().getHours(); return h < 6 ? 'Buonanotte' : h < 13 ? 'Buongiorno' : h < 19 ? 'Buon pomeriggio' : 'Buonasera'; }

function show(view) {
  state.view = view;
  const tab = ['home', 'search', 'library', 'downloads'].includes(view.type) ? view.type : null;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.go === tab));
  $('#btnSettings').classList.toggle('on', view.type === 'settings');
  $('#btnSettings').title = view.type === 'settings' ? 'Chiudi le impostazioni' : 'Impostazioni';
  $('#viewTitle').textContent = view.type === 'home' ? greeting() : view.type === 'album' ? '' : TITLES[view.type] || '';
  $('#btnBack').hidden = !(history.state?.depth > 0);
  main.innerHTML = '';
  main.style.animation = 'none'; void main.offsetWidth; main.style.animation = '';
  window.scrollTo(0, 0);
  ({ home: renderHome, search: renderSearch, library: renderLibrary, downloads: renderDownloads, queue: renderQueue, album: renderAlbum, settings: renderSettings }[view.type] || renderHome)(view);
  syncMarks();
}

/* ---------- componenti ---------- */
function openItem(it, list) {
  if (it.kind === 'album') return go({ type: 'album', album: it });
  const tracks = list.filter((x) => x.kind === 'track');
  playQueue(tracks, tracks.indexOf(it));
}
const eqEl = () => el('span', 'eq', '<i></i><i></i><i></i>');

function rowEl(it, list) {
  const li = el('li', 'row'); li.dataset.id = it.id;
  const img = fixImg(el('img')); img.loading = 'lazy'; img.alt = ''; img.src = it.cover || placeholder;
  const t = el('div', 't', `<b>${esc(it.title)}</b><span>${esc(it.artist)}${it.album && it.kind === 'track' ? ' · ' + esc(it.album) : ''}</span>`);
  li.append(img, t);
  if (it.kind === 'album') {
    li.append(el('span', 'badge', 'album'), el('span', 'chev', '›'));
  } else {
    li.append(eqEl());
    if (it.src === 'youtube') li.append(el('span', 'badge yt', 'YouTube'));
    li.append(el('span', 'd', fmt(it.duration)));
    if (it.src === 'itunes') {
      li.append(el('span', 'badge', '30s'));
      const full = el('button', 'mini'); full.textContent = '↗'; full.title = 'Ascolta il brano intero sul tuo servizio'; full.setAttribute('aria-label', 'Ascolta il brano intero');
      full.onclick = (e) => { e.stopPropagation(); openFull(it); };
      li.append(full);
    }
    const f = el('button', 'mini fav'); f.setAttribute('aria-label', 'Preferito');
    f.onclick = (e) => { e.stopPropagation(); toggleFav(it); };
    li.append(f);
    const ok = canDl(it) || state.dlIds.has(it.id);
    const d = el('button', 'mini dl' + (ok ? '' : ' na'));
    d.setAttribute('aria-label', ok ? 'Scarica per offline' : 'Download non disponibile (solo streaming)');
    d.title = ok ? 'Scarica per ascoltare offline' : 'Solo streaming: non scaricabile';
    d.textContent = '⬇';
    d.onclick = (e) => { e.stopPropagation(); toggleDl(it); };
    li.append(d);
  }
  li.onclick = () => openItem(it, list);
  return li;
}
function listEl(items) { const ul = el('ul', 'list'); items.forEach((it) => ul.appendChild(rowEl(it, items))); return ul; }

function cardEl(it, list) {
  const b = el('button', 'card'); b.dataset.id = it.id;
  const cov = el('div', 'cov');
  const img = fixImg(el('img')); img.loading = 'lazy'; img.alt = ''; img.src = it.cover || placeholder;
  cov.append(img, el('span', 'pbtn', it.kind === 'album' ? '›' : '▶'));
  b.append(cov, el('b', null, esc(it.title)), el('span', 's', esc(it.artist)));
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
  const body = el('div', 'skeleton'); s.appendChild(body);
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
function playHeader(list) {
  const a = el('div', 'actions');
  const p = el('button', 'btn primary', '▶ Riproduci'); p.onclick = () => list.length && playQueue(list, 0);
  const s = el('button', 'btn', '⤮ Casuale'); s.onclick = () => { if (!list.length) return; state.shuffle = true; syncMarks(); playQueue(list, Math.floor(Math.random() * list.length)); };
  a.append(p, s);
  return a;
}

/* ---------- barra laterale: la tua libreria ---------- */
function renderSidebar() {
  const lib = $('#lib');
  if (!lib) return;
  lib.innerHTML = '';
  const mkRow = (t, list) => {
    const b = el('button', 'lrow'); b.dataset.id = t.id;
    const img = fixImg(el('img')); img.alt = ''; img.loading = 'lazy'; img.src = t.cover || placeholder;
    b.append(img, el('div', null, `<b>${esc(t.title)}</b><span>${esc(t.artist)}</span>`));
    b.onclick = () => playQueue(list, list.indexOf(t));
    return b;
  };
  const favs = el('div', 'lsec'); favs.appendChild(el('h3', null, 'Preferiti'));
  if (state.favs.length) {
    state.favs.slice(-8).reverse().forEach((t) => favs.appendChild(mkRow(t, state.favs)));
    if (state.favs.length > 8) { const m = el('button', 'lmore', 'Vedi tutti (' + state.favs.length + ')'); m.onclick = () => go({ type: 'library' }); favs.appendChild(m); }
  } else favs.appendChild(el('div', 'lempty', '<b>♡</b>Tocca il cuore accanto a un brano: i tuoi preferiti compariranno qui.'));
  lib.appendChild(favs);
  if (state.downloads.length) {
    const d = el('div', 'lsec'); d.appendChild(el('h3', null, 'Offline'));
    const b = el('button', 'lrow'); b.append(el('div', null, `<b>⬇ ${state.downloads.length} brani scaricati</b><span>Ascoltabili senza connessione</span>`)); b.onclick = () => go({ type: 'downloads' });
    d.appendChild(b); lib.appendChild(d);
  }
  if (state.recents.length) {
    const r = el('div', 'lsec'); r.appendChild(el('h3', null, 'Ascoltati di recente'));
    state.recents.slice(0, 6).forEach((t) => r.appendChild(mkRow(t, state.recents)));
    lib.appendChild(r);
  }
  syncMarks();
}

/* ---------- viste ---------- */
function renderHome() {
  const hs = el('form', 'homesearch', '<input type="search" placeholder="Cosa vuoi ascoltare? Brani, artisti, generi…" autocomplete="off"><button type="submit">Cerca</button>');
  hs.onsubmit = (e) => { e.preventDefault(); const q = hs.querySelector('input').value.trim(); go({ type: 'search', q, submit: !!q }); };
  main.appendChild(hs);

  const q = section('Accesso rapido');
  const quick = el('div', 'quick'); q.appendChild(quick);
  const qa = (cls, icon, label, fn) => { const b = el('button', 'qtile ' + cls, `<span class="qi">${icon}</span><span>${esc(label)}</span>`); b.onclick = fn; quick.appendChild(b); };
  qa('fav', '♥', 'Preferiti' + (state.favs.length ? ' · ' + state.favs.length : ''), () => go({ type: 'library' }));
  qa('dl', '⬇', 'Scaricati' + (state.downloads.length ? ' · ' + state.downloads.length : ''), () => go({ type: 'downloads' }));
  state.recents.slice(0, 4).forEach((t) => {
    const b = el('button', 'qtile'); b.dataset.id = t.id;
    const img = fixImg(el('img')); img.alt = ''; img.src = t.cover || placeholder;
    b.append(img, el('span', null, esc(t.title)));
    b.onclick = () => playQueue(state.recents, state.recents.indexOf(t));
    quick.appendChild(b);
  });

  const g = section('Esplora per genere');
  const tiles = el('div', 'tiles');
  GENRES.forEach(([label, gq, h]) => {
    const b = el('button', 'tile', esc(label)); b.style.setProperty('--h', h);
    b.onclick = () => go({ type: 'search', q: gq, submit: true });
    tiles.appendChild(b);
  });
  g.appendChild(tiles);

  if (state.favs.length > 1) {
    const s = section('I tuoi preferiti'); const c = el('div', 'cards');
    state.favs.slice().reverse().slice(0, 20).forEach((it) => c.appendChild(cardEl(it, state.favs)));
    s.appendChild(c);
  }
  const on = enabledSources();
  if (on.includes('audius')) shelf('In tendenza su Audius', () => sources.audius(''), { quiet: true });
  if (on.includes('jamendo')) {
    if (state.jamKey) shelf('Popolari su Jamendo', () => sources.jamendo(''), { quiet: true });
    else { const s = section('Jamendo'); const b = el('button', 'btn', 'Attiva Jamendo nelle impostazioni'); b.onclick = () => go({ type: 'settings' }); s.append(el('div', 'note', 'Serve un Client ID gratuito per vedere i brani di Jamendo.'), b); }
  }
  if (on.includes('archive')) {
    shelf('Jazz da Internet Archive', () => sources.archive('jazz'), { quiet: true });
    shelf('Classica da Internet Archive', () => sources.archive('classical piano'), { quiet: true });
  }
  if (on.includes('archive78')) shelf('Dischi d\'epoca a 78 giri: jazz', () => sources.archive78('jazz'), { quiet: true });
}

let searchToken = 0, searchTimer;
function renderSearch(view) {
  const bar = el('form', 'searchbar', '<input type="search" placeholder="Cerca su tutte le fonti: brani, artisti, generi…" autocomplete="off"><button type="submit">Cerca</button>');
  const input = bar.querySelector('input'); input.value = view.q || '';
  const out = el('div');
  main.append(bar, out);

  const remember = (q) => { state.searches = [q, ...state.searches.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8); store.set('searches', state.searches); };
  const showEmpty = () => {
    if (state.searches.length) {
      const s = el('section', 'section'); s.appendChild(el('h2', null, 'Ricerche recenti'));
      const c = el('div', 'chips');
      state.searches.forEach((q) => { const b = el('button', 'chip', esc(q)); b.onclick = () => { input.value = q; run(true); }; c.appendChild(b); });
      const clr = el('button', 'chip', 'Cancella'); clr.onclick = () => { state.searches = []; store.set('searches', []); run(); };
      c.appendChild(clr); s.appendChild(c); out.appendChild(s);
    }
    const s = el('section', 'section'); s.appendChild(el('h2', null, 'Esplora tutto'));
    const tiles = el('div', 'tiles');
    GENRES.forEach(([label, gq, h]) => { const b = el('button', 'tile', esc(label)); b.style.setProperty('--h', h); b.onclick = () => { input.value = gq; run(true); }; tiles.appendChild(b); });
    s.appendChild(tiles); out.appendChild(s);
  };

  const run = (submit) => {
    const q = input.value.trim();
    if (history.state) history.replaceState({ ...history.state, view: { type: 'search', q } }, '');
    state.view = { type: 'search', q };
    const mine = ++searchToken;
    out.innerHTML = '';
    if (!q) { showEmpty(); return; }
    if (submit) remember(q);
    /* cerca sempre su tutte le fonti attive; YouTube solo con Invio per non consumare la quota gratuita */
    const hasYt = enabledSources().includes('youtube');
    const list = enabledSources().filter((s) => (s !== 'youtube' || submit) && !(s === 'jamendo' && !state.jamKey));
    const b = { tracks: [], albums: [], yt: [], previews: [] }, notes = [];
    let pending = list.length;
    const draw = () => {
      out.innerHTML = '';
      const sec = (title, items, hint) => { if (!items.length) return; const s = el('section', 'section'); s.appendChild(el('h2', null, esc(title))); if (hint) s.appendChild(el('p', 'hint', esc(hint))); s.appendChild(listEl(items)); out.appendChild(s); };
      sec('Brani', b.tracks);
      sec('YouTube (solo streaming)', b.yt);
      sec('Album e dischi (Internet Archive)', b.albums);
      sec('Anteprime di 30 secondi', b.previews, 'Dal catalogo commerciale. Tocca ↗ per ascoltare il brano intero su ' + ({ spotify: 'Spotify', ytmusic: 'YouTube Music', apple: 'Apple Music' }[state.settings.fullService] || 'Spotify') + '.');
      if (pending > 0) out.appendChild(el('div', 'skeleton thin'));
      else if (!b.tracks.length && !b.yt.length && !b.albums.length && !b.previews.length) out.appendChild(el('div', 'empty', 'Nessun risultato per "' + esc(q) + '".'));
      if (hasYt && !submit && pending === 0) out.appendChild(el('div', 'note', 'Premi Invio per cercare anche su YouTube.'));
      notes.forEach((n) => out.appendChild(el('div', 'note err', esc(n))));
      syncMarks();
    };
    draw();
    list.forEach((s) => {
      sources[s](q).then((r) => {
        if (mine !== searchToken) return;
        r.forEach((x) => (x.kind === 'album' ? b.albums : x.src === 'itunes' ? b.previews : x.src === 'youtube' ? b.yt : b.tracks).push(x));
      }).catch((e) => { if (mine === searchToken) notes.push(`${SRC_NAME[s]}: ${e.message || 'non disponibile'}`); })
        .finally(() => { if (mine !== searchToken) return; pending--; draw(); });
    });
  };
  bar.onsubmit = (e) => { e.preventDefault(); clearTimeout(searchTimer); run(true); };
  input.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => run(false), 450); };
  if (view.submit) run(true); else run(false);
  if (!view.q) input.focus();
}

async function renderAlbum(view) {
  const a = view.album;
  const hero = el('div', 'hero');
  const img = fixImg(el('img')); img.alt = ''; img.src = a.cover || placeholder;
  hero.append(img, el('div', null, `<p>Album</p><h2>${esc(a.title)}</h2><p>${esc(a.artist)}</p>`));
  main.appendChild(hero);
  const body = el('div', 'skeleton'); main.appendChild(body);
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
function renderDownloads() { renderTrackList(state.downloads, 'Nessun brano scaricato. Tocca ⬇ accanto a un brano scaricabile (Internet Archive, e Jamendo se l\'artista lo permette).'); }
function renderQueue() { renderTrackList(state.queue, 'La coda è vuota: avvia un brano per riempirla.'); }

/* ---------- impostazioni ---------- */
function renderSettings() {
  const wrap = el('div', 'settings'); main.appendChild(wrap);
  const sec = (title, hint) => { const s = el('section', 'section'); s.appendChild(el('h2', null, esc(title))); if (hint) s.appendChild(el('p', 'hint', esc(hint))); wrap.appendChild(s); return s; };
  const toggle = (s, label, desc, key, after) => {
    const row = el('label', 'setrow'); row.appendChild(el('div', null, `<b>${esc(label)}</b><span>${esc(desc)}</span>`));
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!state.settings[key];
    cb.onchange = () => { state.settings[key] = cb.checked; saveSettings(); if (after) after(); };
    row.appendChild(cb); s.appendChild(row);
  };
  const action = (s, label, desc, btnText, fn, danger) => {
    const row = el('div', 'setrow'); row.appendChild(el('div', null, `<b>${esc(label)}</b><span>${esc(desc)}</span>`));
    const b = el('button', 'btn' + (danger ? ' danger' : ''), esc(btnText)); b.onclick = () => fn(b, row); row.appendChild(b); s.appendChild(row);
    return row;
  };
  const keyRow = (s, title, desc, getKey, setKey, testFn, ph) => {
    const r = el('div', 'setrow col'); r.innerHTML = `<div><b>${esc(title)}</b><span>${esc(desc)}</span></div>`;
    const inp = el('input'); inp.type = 'text'; inp.placeholder = ph; inp.value = getKey(); inp.autocomplete = 'off'; inp.spellcheck = false;
    const br = el('div', 'actions');
    const save = el('button', 'btn primary', 'Salva'); save.onclick = () => { setKey(inp.value.trim()); flash(inp.value.trim() ? 'Chiave salvata.' : 'Chiave rimossa.'); };
    const test = el('button', 'btn', 'Verifica'); test.onclick = async () => {
      setKey(inp.value.trim()); test.textContent = 'Controllo…';
      try { flash(await testFn()); } catch (e) { flash(e.message || 'Verifica non riuscita.', true); }
      test.textContent = 'Verifica';
    };
    br.append(save, test); r.append(inp, br); s.appendChild(r);
  };

  const f = sec('Fonti musicali', 'Aurora cerca sempre su tutte le fonti attive. Qui scegli quali tenere.');
  toggle(f, 'Internet Archive', 'Scaricabile offline. Nessuna chiave richiesta.', 'archive');
  toggle(f, 'Dischi d\'epoca (Internet Archive)', 'Centinaia di migliaia di registrazioni a 78 giri: jazz, swing, opera. Scaricabili offline.', 'archive78');
  toggle(f, 'Jamendo', 'Scaricabile offline solo se l\'artista lo permette. Serve il Client ID (qui sotto).', 'jamendo');
  toggle(f, 'Audius', 'Solo streaming: non si può scaricare. Nessuna chiave richiesta.', 'audius');
  toggle(f, 'YouTube', 'Brani interi dal lettore ufficiale di YouTube, solo streaming. Serve una chiave gratuita (qui sotto).', 'youtube');
  toggle(f, 'Anteprime dal catalogo commerciale', 'Estratti di 30 secondi forniti da Apple, non scaricabili. Servono a trovare un brano e aprirlo per intero sul tuo servizio.', 'itunes');
  const fr = el('label', 'setrow'); fr.appendChild(el('div', null, '<b>Servizio per i brani interi</b><span>Dove si apre il pulsante ↗ delle anteprime. Serve un tuo account su quel servizio.</span>'));
  const sel = el('select'); [['spotify', 'Spotify'], ['ytmusic', 'YouTube Music'], ['apple', 'Apple Music']].forEach(([v, l]) => { const o = el('option', null, l); o.value = v; sel.appendChild(o); });
  sel.value = state.settings.fullService; sel.onchange = () => { state.settings.fullService = sel.value; saveSettings(); };
  fr.appendChild(sel); f.appendChild(fr);
  toggle(f, 'Mostra solo brani scaricabili', 'Nasconde Audius, YouTube e anteprime da Home e ricerca.', 'onlyDownloadable');

  const k = sec('Chiavi di accesso', 'Restano salvate solo in questo browser.');
  keyRow(k, 'Jamendo Client ID', 'Gratis su developer.jamendo.com: crea un\'app e copia il Client ID.',
    () => state.jamKey, (v) => { state.jamKey = v; store.set('jamKey', v); },
    async () => { const r = await sources.jamendo(''); return r.length ? 'Jamendo funziona: ' + r.length + ' brani trovati.' : 'Chiave accettata ma nessun brano restituito.'; }, 'Incolla qui il Client ID');
  keyRow(k, 'Chiave API di YouTube', 'Su console.cloud.google.com crea un progetto, abilita "YouTube Data API v3" e crea una chiave API (gratis, circa 100 ricerche al giorno). Consiglio: limita la chiave a questo sito.',
    () => state.ytKey, (v) => { state.ytKey = v; store.set('ytKey', v); },
    async () => { const r = await sources.youtube('musica'); return r.length ? 'YouTube funziona: ' + r.length + ' risultati.' : 'Chiave accettata ma nessun risultato.'; }, 'Incolla qui la chiave API');

  const p = sec('Riproduzione');
  toggle(p, 'Brano successivo automatico', 'Quando un brano finisce parte il successivo in coda.', 'autoNext');

  const o = sec('Offline e spazio');
  const info = el('div', 'setrow col'); info.innerHTML = '<div><b>Download</b><span id="dlInfo">Calcolo…</span></div>'; o.appendChild(info);
  (async () => {
    let bytes = 0; try { (await idb.all()).forEach((r) => { bytes += r.blob?.size || 0; }); } catch {}
    let site = '';
    try { const e = await navigator.storage?.estimate?.(); if (e?.quota) site = ` Spazio usato dal sito: ${fmtBytes(e.usage || 0)} su ${fmtBytes(e.quota)} disponibili.`; } catch {}
    let pers = ''; try { pers = (await navigator.storage?.persisted?.()) ? ' I download sono protetti dalla pulizia automatica.' : ' Il browser potrebbe cancellare i download se manca spazio.'; } catch {}
    const n = $('#dlInfo'); if (n) n.textContent = `${state.downloads.length} brani scaricati (${fmtBytes(bytes)}).${site}${pers}`;
  })();
  action(o, 'Proteggi i download', 'Chiede al browser di non cancellarli automaticamente.', 'Proteggi', async () => {
    try { const ok = await navigator.storage.persist(); flash(ok ? 'Download protetti.' : 'Il browser non ha concesso la protezione (succede se non usi spesso il sito o se l\'app non è installata).', !ok); } catch { flash('Non supportato da questo browser.', true); }
  });
  action(o, 'Elimina tutti i download', 'Libera spazio. I brani resteranno ascoltabili in streaming.', 'Elimina', async () => {
    if (!state.downloads.length) return flash('Non ci sono download.');
    if (!confirm('Eliminare tutti i ' + state.downloads.length + ' brani scaricati?')) return;
    for (const t of state.downloads.slice()) await idb.del(t.id);
    await refreshDownloads(); flash('Download eliminati.'); show(state.view);
  }, true);

  const d = sec('I tuoi dati', 'Preferiti e ascolti restano su questo dispositivo: usa esporta/importa per spostarli.');
  action(d, 'Esporta preferiti', state.favs.length + ' brani nel file.', 'Esporta', () => {
    const blob = new Blob([JSON.stringify(state.favs, null, 2)], { type: 'application/json' });
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = 'aurora-preferiti.json'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
  action(d, 'Importa preferiti', 'Da un file esportato in precedenza.', 'Importa', () => {
    const fi = el('input'); fi.type = 'file'; fi.accept = 'application/json,.json';
    fi.onchange = async () => {
      try {
        const arr = JSON.parse(await fi.files[0].text());
        if (!Array.isArray(arr)) throw new Error();
        let n = 0;
        arr.forEach((t) => {
          const okUrl = t && (t.src === 'youtube' || (typeof t.url === 'string' && /^https:\/\//.test(t.url)));
          if (t && typeof t.id === 'string' && typeof t.title === 'string' && okUrl && !state.favs.some((x) => x.id === t.id)) {
            state.favs.push(stripTrack({ ...t, title: String(t.title).slice(0, 200), artist: String(t.artist ?? '').slice(0, 200) })); n++;
          }
        });
        store.set('favs', state.favs); renderSidebar(); flash(n + ' preferiti importati.');
      } catch { flash('File non valido.', true); }
    };
    fi.click();
  });
  action(d, 'Cancella "ascoltati di recente"', 'Svuota la lista nella Home.', 'Cancella', () => { state.recents = []; store.set('recents', []); renderSidebar(); flash('Cronologia cancellata.'); });
  action(d, 'Cancella tutti i preferiti', 'Non si può annullare.', 'Cancella', () => {
    if (!state.favs.length) return flash('Non hai preferiti.');
    if (confirm('Cancellare tutti i ' + state.favs.length + ' preferiti?')) { state.favs = []; store.set('favs', []); syncMarks(); renderSidebar(); flash('Preferiti cancellati.'); }
  }, true);

  const a = sec('App');
  const inst = isStandalone() || store.get('installed', false);
  if (inst && !deferred) a.appendChild(el('div', 'setrow col', '<div><b>Installazione</b><span>Aurora risulta già installata su questo dispositivo.</span></div>'));
  else if (deferred) action(a, 'Installa Aurora', 'La installa come app, con icona propria.', 'Installa', () => doInstall());
  else a.appendChild(el('div', 'setrow col', '<div><b>Installazione</b><span>Il browser non ha proposto l\'installazione automatica. Cerca l\'icona di installazione a destra nella barra degli indirizzi (monitor con freccia) oppure apri il menu del browser (tre puntini o tre righe) e scegli "Installa Aurora" / "Installa pagina come app". Su iPhone: Condividi → Aggiungi alla schermata Home.</span></div>'));
  action(a, 'Cerca aggiornamenti', 'Ricarica l\'app e prende l\'ultima versione pubblicata.', 'Aggiorna', async () => {
    try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); } catch {}
    location.reload();
  });
  a.appendChild(el('div', 'note', 'Aurora versione ' + APP_VERSION));
}

/* ---------- YouTube: lettore ufficiale incorporato ---------- */
let yt = null, ytApi = null, ytTimer = null;
const curTrack = () => state.queue[state.index];
const curIsYT = () => curTrack()?.src === 'youtube';
function loadYTApi() {
  if (ytApi) return ytApi;
  ytApi = new Promise((res, rej) => {
    window.onYouTubeIframeAPIReady = () => res();
    const s = el('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = () => { ytApi = null; rej(new Error('YouTube non raggiungibile.')); };
    document.head.appendChild(s);
  });
  return ytApi;
}
async function ensureYT() {
  await loadYTApi();
  if (yt) return yt;
  $('#ytBox').hidden = false;
  yt = await new Promise((res) => {
    const p = new YT.Player('ytFrame', {
      width: 200, height: 200, playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
      events: {
        onReady: () => res(p),
        onStateChange: (e) => {
          if (!curIsYT()) return;
          if (e.data === 1) { setPlayingUI(true); } else if (e.data === 2) { setPlayingUI(false); } else if (e.data === 0) { setPlayingUI(false); if (state.settings.autoNext || state.repeat === 2) next(true); }
        },
        onError: () => { flash('Questo video non si può riprodurre qui, passo al successivo.', true); setTimeout(() => next(false), 900); },
      },
    });
  });
  return yt;
}
function startYtTimer() {
  clearInterval(ytTimer);
  ytTimer = setInterval(() => {
    if (!curIsYT() || !yt?.getCurrentTime) return;
    const c = yt.getCurrentTime() || 0, d = yt.getDuration() || 0;
    $('#tCur').textContent = fmtT(c); $('#tDur').textContent = fmtT(d);
    if (!seeking && d) $('#seek').value = Math.round((c / d) * 1000);
  }, 500);
}
const curTime = () => (curIsYT() ? (yt?.getCurrentTime?.() || 0) : audio.currentTime);
function setPlayingUI(on) {
  $('#btnPlay').textContent = on ? '⏸' : '▶';
  document.body.classList.toggle('is-playing', on);
}

/* ---------- player ---------- */
let objUrl = null;
function playQueue(tracks, start) {
  state.queue = tracks.slice(); state.index = Math.max(0, start);
  load(true);
}
async function load(autoplay) {
  const t = curTrack();
  if (!t) return;
  if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
  $('#player').hidden = false;
  $('#title').textContent = t.title;
  $('#artist').textContent = t.artist;
  const cover = fixImg($('#cover')); cover.src = t.cover || placeholder;
  document.title = `${t.title} – Aurora`;
  $('#seek').value = 0; $('#tCur').textContent = '0:00'; $('#tDur').textContent = t.duration ? fmtT(t.duration) : '0:00';
  state.recents = [stripTrack(t), ...state.recents.filter((x) => x.id !== t.id)].slice(0, 20);
  store.set('recents', state.recents); renderSidebar();
  if (t.src === 'youtube') {
    audio.pause(); audio.removeAttribute('src');
    try {
      const p = await ensureYT();
      if (curTrack() !== t) return;
      $('#ytBox').hidden = false;
      p.loadVideoById(t.videoId); startYtTimer();
    } catch (e) { flash(e.message || 'YouTube non disponibile.', true); }
  } else {
    if (yt) { try { yt.pauseVideo(); } catch {} }
    $('#ytBox').hidden = true;
    let src = t.url;
    if (state.dlIds.has(t.id)) {
      try { const rec = await idb.get(t.id); if (rec?.blob) src = objUrl = URL.createObjectURL(rec.blob); } catch {}
    }
    if (curTrack() !== t) return;
    audio.src = src;
    if (autoplay) audio.play().catch(() => flash('Tocca play per avviare la riproduzione.', true));
  }
  setMediaSession(t);
  syncMarks();
}
function next(auto) {
  if (!state.queue.length) return;
  if (auto && state.repeat === 2) { if (curIsYT()) { yt.seekTo(0); yt.playVideo(); } else { audio.currentTime = 0; audio.play(); } return; }
  let i = state.index + 1;
  if (state.shuffle && state.queue.length > 1) { do { i = Math.floor(Math.random() * state.queue.length); } while (i === state.index); }
  if (i >= state.queue.length) { if (state.repeat === 1) i = 0; else { audio.pause(); try { yt?.pauseVideo(); } catch {} return; } }
  state.index = i; load(true);
}
function prev() {
  if (curTime() > 3) { if (curIsYT()) yt.seekTo(0, true); else audio.currentTime = 0; return; }
  state.index = (state.index - 1 + state.queue.length) % state.queue.length; load(true);
}
function togglePlay() {
  if (curIsYT()) { if (!yt) return; yt.getPlayerState() === 1 ? yt.pauseVideo() : yt.playVideo(); return; }
  audio.paused ? audio.play().catch(() => {}) : audio.pause();
}

/* aggiorna evidenziazioni e pulsanti ♡ / ⬇ ovunque */
function syncMarks() {
  const cur = curTrack();
  document.querySelectorAll('[data-id]').forEach((n) => {
    const id = n.dataset.id;
    n.classList.toggle('playing', !!cur && id === cur.id);
    const f = n.querySelector('.fav');
    if (f) { const on = state.favs.some((x) => x.id === id); f.textContent = on ? '♥' : '♡'; f.classList.toggle('on', on); }
    const d = n.querySelector('.dl:not(.na)');
    if (d) { const p = state.progress.get(id); d.textContent = p != null ? p + '%' : state.dlIds.has(id) ? '✔' : '⬇'; d.classList.toggle('on', state.dlIds.has(id)); }
  });
  if (cur) {
    const fav = state.favs.some((x) => x.id === cur.id), dl = state.dlIds.has(cur.id), p = state.progress.get(cur.id);
    $('#btnFav').textContent = fav ? '♥' : '♡'; $('#btnFav').classList.toggle('on', fav);
    $('#btnDl').textContent = p != null ? p + '%' : dl ? '✔' : '⬇'; $('#btnDl').classList.toggle('on', dl);
    const nodl = !canDl(cur) && !dl;
    $('#btnFull').hidden = cur.src !== 'itunes';
    $('#btnDl').hidden = cur.src === 'itunes';
    $('#btnDl').classList.toggle('na', nodl);
    if (nodl) $('#btnDl').textContent = '⬇';
  }
  $('#btnShuffle').classList.toggle('on', state.shuffle);
}

function setMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: t.artist, album: t.album || '', artwork: t.cover ? [{ src: t.cover, sizes: '200x200' }] : [],
  });
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  h('play', togglePlay); h('pause', togglePlay);
  h('previoustrack', prev); h('nexttrack', () => next(false));
  h('seekto', (d) => { if (curIsYT()) yt.seekTo(d.seekTime, true); else audio.currentTime = d.seekTime; });
}

/* ---------- eventi ---------- */
audio.addEventListener('play', () => { if (!curIsYT()) setPlayingUI(true); });
audio.addEventListener('pause', () => { if (!curIsYT()) setPlayingUI(false); });
audio.addEventListener('ended', () => { if (state.settings.autoNext || state.repeat === 2) next(true); });
audio.addEventListener('error', () => { if (!audio.getAttribute('src') || curIsYT()) return; flash('Brano non riproducibile, passo al successivo.', true); setTimeout(() => next(false), 900); });
audio.addEventListener('loadedmetadata', () => { $('#tDur').textContent = fmtT(audio.duration); });
let seeking = false;
audio.addEventListener('timeupdate', () => {
  if (curIsYT()) return;
  $('#tCur').textContent = fmtT(audio.currentTime);
  if (!seeking && audio.duration) $('#seek').value = Math.round((audio.currentTime / audio.duration) * 1000);
});
$('#seek').addEventListener('input', () => { seeking = true; });
$('#seek').addEventListener('change', (e) => {
  if (curIsYT()) { const d = yt?.getDuration?.() || 0; if (d) yt.seekTo((e.target.value / 1000) * d, true); }
  else if (audio.duration) audio.currentTime = (e.target.value / 1000) * audio.duration;
  seeking = false;
});
$('#vol').addEventListener('input', (e) => { audio.volume = e.target.value / 100; try { yt?.setVolume(+e.target.value); } catch {} store.set('vol', e.target.value); });
$('#btnPlay').onclick = togglePlay;
$('#btnNext').onclick = () => next(false);
$('#btnPrev').onclick = prev;
$('#btnFav').onclick = () => { const t = curTrack(); if (t) toggleFav(t); };
$('#btnDl').onclick = () => { const t = curTrack(); if (t) toggleDl(t); };
$('#btnFull').onclick = () => { const t = curTrack(); if (t) openFull(t); };
$('#btnQueue').onclick = () => { if (state.view?.type !== 'queue') go({ type: 'queue' }); };
$('#btnShuffle').onclick = () => { state.shuffle = !state.shuffle; syncMarks(); };
$('#btnRepeat').onclick = (e) => {
  state.repeat = (state.repeat + 1) % 3;
  e.currentTarget.textContent = ['⟲', '🔁', '🔂'][state.repeat];
  e.currentTarget.classList.toggle('on', state.repeat > 0);
};
document.addEventListener('keydown', (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if (e.key === '/' && !typing) { e.preventDefault(); if (state.view?.type !== 'search') go({ type: 'search' }); else document.querySelector('.searchbar input')?.focus(); return; }
  if (typing) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  if (e.code === 'ArrowRight') next(false);
  if (e.code === 'ArrowLeft') prev();
});

/* installazione */
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches || matchMedia('(display-mode: minimal-ui)').matches || navigator.standalone === true;
let deferred = null;
const DISMISS_MS = 7 * 24 * 3600 * 1000;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); deferred = e; store.set('installed', false);
  const at = store.get('installDismissedAt', 0);
  if (!isStandalone() && Date.now() - at > DISMISS_MS) $('#installBar').hidden = false;
  if (state.view?.type === 'settings') show(state.view);
});
window.addEventListener('appinstalled', () => { store.set('installed', true); $('#installBar').hidden = true; deferred = null; if (state.view?.type === 'settings') show(state.view); });
async function doInstall() {
  if (!deferred) return false;
  deferred.prompt(); await deferred.userChoice; deferred = null; $('#installBar').hidden = true; return true;
}
$('#btnInstall').onclick = doInstall;
$('#btnInstallClose').onclick = () => { store.set('installDismissedAt', Date.now()); $('#installBar').hidden = true; };
if (isStandalone()) store.set('installed', true);

/* avvio */
(async function init() {
  const v = store.get('vol', 80);
  $('#vol').value = v; audio.volume = v / 100;
  await refreshDownloads();
  const start = navigator.onLine ? { type: 'home' } : { type: 'downloads' };
  history.replaceState({ view: start, depth: 0 }, '');
  show(start);
  renderSidebar();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
