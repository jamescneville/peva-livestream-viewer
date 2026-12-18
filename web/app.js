'use strict';
/* PEVA Livestream Viewer — schedule, playback, live capture, offline saves, highlights, casting. */
const API = 'https://api.boxcast.com';
const CHANNELS = ['dtwtpamurge4p7scvluf', 'o2rltcelxnc7q5lyndjt', 'jfgrogkeabvlrjhzrsvo', 'qmtdew1zwcgtwxb8ivbn', 'jte4ns4uly41ebsjcurs'];
const SEG_DUR = 12.012;
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/* ---------- settings ---------- */
const DEFAULTS = { pw: '', myCourt: 0, capQ: 720, autoCap: true, keepDays: 3, ver: 3, pre: 15, post: 15, fmt: 'mp4' };
const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('peva.settings') || '{}'));
// v3: live copies on by default, saved blocks expire after 3 days; reset older installs once
if ((JSON.parse(localStorage.getItem('peva.settings') || '{}').ver || 0) < 3) { settings.autoCap = true; settings.keepDays = 3; settings.ver = 3; localStorage.setItem('peva.settings', JSON.stringify(settings)); }
const saveSettings = () => localStorage.setItem('peva.settings', JSON.stringify(settings));

/* ---------- helpers ---------- */
function fmtT(s) {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
function fmtBytes(b) {
  if (b < 1e6) return Math.round(b / 1e3) + ' KB';
  if (b < 1e9) return (b / 1e6).toFixed(0) + ' MB';
  return (b / 1e9).toFixed(2) + ' GB';
}
const tm = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
async function fetchJSON(url) {
  const r = await fetch(url); if (!r.ok) throw new Error(url + ' → ' + r.status); return r.json();
}
async function fetchBuf(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status === 404) throw Object.assign(new Error('404'), { notFound: true }); if (!r.ok) throw new Error(r.status); return await r.arrayBuffer(); }
    catch (e) { err = e; if (e.notFound) break; await sleep(500 * (i + 1)); }
  }
  throw err;
}
async function fetchText(url) { const r = await fetch(url); if (!r.ok) throw new Error(r.status); return r.text(); }

/* ---------- HLS parsing ---------- */
function parseMaster(text, base) {
  const L = text.split(/\r?\n/), out = [];
  for (let i = 0; i < L.length; i++) {
    if (L[i].startsWith('#EXT-X-STREAM-INF')) {
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(L[i]), bw = /AVERAGE-BANDWIDTH=(\d+)/.exec(L[i]) || /BANDWIDTH=(\d+)/.exec(L[i]);
      out.push({ h: res ? +res[2] : 0, bw: bw ? +bw[1] : 0, url: new URL(L[i + 1], base).href });
    }
  }
  return out.sort((a, b) => a.h - b.h);
}
const pickVariant = (vs, h) => vs.filter((v) => v.h <= h).pop() || vs[0];
function parseMedia(text, base) {
  const L = text.split(/\r?\n/); let dur = 0, seq = 0, offset = null; const segs = [];
  for (const l of L) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = +l.split(':')[1];
    else if (l.startsWith('#EXT-X-BOXCAST-OFFSET:')) offset = +l.split(':')[1];
    else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8));
    else if (l && !l.startsWith('#')) {
      const url = new URL(l, base).href, n = /\/(\d+)\.ts/.exec(url);
      segs.push({ dur, url, n: n ? +n[1] : seq + segs.length }); dur = 0;
    }
  }
  return { segs, seq, offset, ended: text.includes('#EXT-X-ENDLIST') };
}
async function loadVariants(view) { return parseMaster(await fetchText(view.playlist), view.playlist); }

/* ---------- password / channel access ---------- */
async function sha512hex(s) {
  const b = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function pwOk(pw, cb) {
  if (!cb || !cb.crypt) return true;
  let r = (pw || '') + (cb.salt || '');
  for (let i = 0; i < 20; i++) r = await sha512hex(r);
  return r === cb.crypt;
}
const state = { bcs: [], allowed: [false, false, false, false, false], month: new Date(), day: new Date(), courtFilter: +settings.myCourt || 0, view: 'watch' };

async function checkAccess() {
  let info = (await PevaDB.get('kv', 'chinfo')) || {};
  await Promise.all(CHANNELS.map(async (id) => {
    try { const j = await fetchJSON(`${API}/channels/${id}`); info[id] = (j.content_settings || {}).cryptblock || null; } catch (e) { /* offline: use cached */ }
  }));
  await PevaDB.put('kv', info, 'chinfo');
  for (let i = 0; i < 5; i++) state.allowed[i] = info[CHANNELS[i]] === undefined ? false : await pwOk(settings.pw, info[CHANNELS[i]]);
  return state.allowed;
}

/* ---------- block names (from PEVA's public practice calendar) ---------- */
// blocks.json is built by the Pages workflow from the club's Google Calendar (browsers can't read it directly).
let CAL = []; // [{s, e, n}] in ms
async function loadBlocks() {
  let doc = null;
  for (const u of ['blocks.json', 'https://jamescneville.github.io/peva-livestream-viewer/blocks.json']) {
    try { const r = await fetch(u, { cache: 'no-cache' }); if (r.ok) { const j = await r.json(); if (j && j.blocks) { doc = j; break; } } } catch (e) { /* try next */ }
  }
  if (doc) PevaDB.put('kv', doc, 'blocks'); else doc = await PevaDB.get('kv', 'blocks');
  CAL = doc ? doc.blocks.map((x) => ({ s: Date.parse(x.s), e: Date.parse(x.e), n: shortName(x.n) })) : [];
}
function shortName(n) {
  const note = (/\*([^*]+)\*/.exec(n) || [])[1];
  const base = n.replace(/\*[^*]*\*/g, ' ').replace(/\s*\bpractice\b\s*/i, ' ').replace(/\s+/g, ' ').trim() || n;
  return note ? `${base} (${note.trim()})` : base;
}
// calendar blocks that overlap a livestream block by at least 10 minutes
const calFor = (b) => CAL.filter((c) => Math.min(c.e, +b.stop) - Math.max(c.s, +b.start) >= 600000);
function labelFor(b) { const c = calFor(b); return c.length ? c.map((x) => x.n).join(' + ') : b.title; }

/* ---------- schedule ---------- */
const tfOf = (b) => { const n = Date.now(); return n < b.start ? 'future' : n > b.stop ? 'past' : 'current'; };
function mkBc(x, i) {
  const title = x.name.replace(/\s*[-–]?\s*court\s*\d+\s*/i, ' ').replace(/\s*[-–]\s*$/, '').trim() || x.name;
  return { id: x.id, name: x.name, title, start: new Date(x.starts_at), stop: new Date(x.stops_at), court: i + 1, poster: x.preview || x.poster };
}
async function loadSchedule() {
  let raw = null;
  try {
    raw = await Promise.all(CHANNELS.map((id) => fetchJSON(`${API}/channels/${id}/broadcasts?s=-starts_at&l=1000`)));
    await PevaDB.put('kv', raw, 'sched');
  } catch (e) { raw = await PevaDB.get('kv', 'sched'); if (raw) toast('Offline — showing last known schedule'); }
  state.bcs = [];
  (raw || []).forEach((list, i) => { if (state.allowed[i]) list.forEach((x) => state.bcs.push(mkBc(x, i))); });
  state.bcs.sort((a, b) => a.start - b.start);
  renderWatch();
}

/* ---------- watch view ---------- */
function renderWatch() {
  const gate = $('#gate'), anyOk = state.allowed.some(Boolean);
  gate.classList.toggle('hidden', anyOk);
  if (!anyOk) {
    gate.innerHTML = settings.pw ? 'The stream password doesn’t match. <button id="gotoSet" class="gold">Open settings</button>'
      : 'Enter the stream password to unlock the livestreams. <button id="gotoSet" class="gold">Open settings</button>';
    $('#gotoSet').onclick = () => showView('settings');
  }
  const live = state.bcs.filter((b) => tfOf(b) === 'current');
  const ln = $('#livenow');
  const lg = {}; live.forEach((b) => { (lg[`${+b.start}|${+b.stop}`] = lg[`${+b.start}|${+b.stop}`] || []).push(b); });
  ln.innerHTML = live.length ? Object.values(lg).map((arr) => { arr.sort((a, b) => a.court - b.court); const f = arr[0];
    return `<div class="livegrp"><div class="lh"><span class="badge">LIVE</span><b>${esc(labelFor(f))}</b><span>${tm(f.start)}–${tm(f.stop)}</span></div><div class="courts">${arr.map((b) => `<button class="livecard ${b.court === settings.myCourt ? 'mine' : ''}" data-id="${b.id}">Court ${b.court}</button>`).join('')}</div></div>`; }).join('')
    : `<div class="nolive">${anyOk ? 'No court is live right now. Pick a day below to watch a recording.' : ''}</div>`;
  ln.querySelectorAll('.livecard').forEach((el) => el.onclick = () => openPlayer(state.bcs.find((b) => b.id === el.dataset.id)));
  renderCal(); renderDay();
}
function renderCal() {
  const m = state.month, y = m.getFullYear(), mo = m.getMonth();
  $('#monthLbl').textContent = m.toLocaleDateString([], { month: 'long', year: 'numeric' });
  const by = {};
  state.bcs.forEach((b) => { if (state.courtFilter && b.court !== state.courtFilter) return; (by[dayKey(b.start)] = by[dayKey(b.start)] || []).push(b); });
  const first = new Date(y, mo, 1), startD = new Date(y, mo, 1 - first.getDay()), today = dayKey(new Date()), sel = dayKey(state.day);
  let h = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(startD.getFullYear(), startD.getMonth(), startD.getDate() + i), k = dayKey(d), list = by[k];
    let dot = '';
    if (list) { const tf = list.map(tfOf); const c = tf.includes('current') ? 'var(--red)' : tf.includes('past') ? 'var(--gold)' : '#777'; dot = `<i class="d" style="background:${c}"></i>`; }
    h += `<button data-k="${k}" class="${d.getMonth() !== mo ? 'out ' : ''}${k === today ? 'today ' : ''}${k === sel ? 'sel ' : ''}${list ? '' : 'none'}">${d.getDate()}${dot || '<i class="d"></i>'}</button>`;
  }
  const g = $('#grid'); g.innerHTML = h;
  g.querySelectorAll('button').forEach((b) => b.onclick = () => { const [yy, mm, dd] = b.dataset.k.split('-'); state.day = new Date(+yy, mm - 1, +dd); if (state.day.getMonth() !== state.month.getMonth()) state.month = new Date(state.day); renderCal(); renderDay(); });
}
async function renderDay() {
  const d = state.day;
  $('#dayLbl').textContent = d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  $('#courtFilter').innerHTML = ['All', 1, 2, 3, 4, 5].map((c, i) => `<button class="chip ${state.courtFilter === i ? 'on' : ''}" data-c="${i}">${i ? 'Court ' + c : c}</button>`).join('');
  $('#courtFilter').querySelectorAll('button').forEach((b) => b.onclick = () => { state.courtFilter = +b.dataset.c; renderCal(); renderDay(); });
  const k = dayKey(d), list = state.bcs.filter((b) => dayKey(b.start) === k && (!state.courtFilter || b.court === state.courtFilter));
  const savedIds = new Set((await PevaDB.all('saved')).map((s) => s.id));
  const groups = {};
  list.forEach((b) => { const g = `${+b.start}|${+b.stop}`; (groups[g] = groups[g] || []).push(b); });
  const keys = Object.keys(groups).sort((a, b) => a.split('|')[0] - b.split('|')[0]);
  $('#blocks').innerHTML = keys.length ? keys.map((g) => {
    const arr = groups[g].sort((a, b) => a.court - b.court), f = arr[0];
    const mins = Math.round((f.stop - f.start) / 60000);
    return `<div class="block"><div class="when"><b>${tm(f.start)} – ${tm(f.stop)}</b><span>${esc(labelFor(f))} · ${Math.floor(mins / 60)}h ${mins % 60 ? mins % 60 + 'm' : ''}</span></div><div class="courts">${arr.map((b) => {
      const tf = tfOf(b);
      return `<button data-id="${b.id}" class="${tf === 'current' ? 'live' : tf === 'future' ? 'soon' : ''} ${savedIds.has(b.id) ? 'saved' : ''}">Court ${b.court}${tf === 'current' ? ' · Live' : tf === 'future' ? ' · Upcoming' : ''}</button>`;
    }).join('')}</div></div>`;
  }).join('') : `<div class="empty">${state.allowed.some(Boolean) ? 'No practice blocks on this day.' : 'Unlock with the stream password in Settings.'}</div>`;
  $('#blocks').querySelectorAll('button').forEach((el) => el.onclick = () => openPlayer(state.bcs.find((b) => b.id === el.dataset.id)));
}

/* ---------- saved view ---------- */
async function renderSaved() {
  const all = (await PevaDB.all('saved')).sort((a, b) => new Date(b.starts) - new Date(a.starts));
  if (navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate(); $('#storageInfo').textContent = `${fmtBytes(e.usage || 0)} used of ${fmtBytes(e.quota || 0)} available`;
  }
  const box = $('#savedList');
  if (!all.length) { box.innerHTML = '<div class="empty">Nothing saved yet. Open a block and tap “Save block for offline”, or just watch a live stream — it’s kept automatically.</div>'; return; }
  const marks = await PevaDB.all('marks');
  box.innerHTML = all.map((m) => {
    const s = new Date(m.starts), dur = m.durations.reduce((a, b, i) => a + (m.have[i] ? b : 0), 0), n = marks.filter((x) => x.bid === m.id).length;
    return `<div class="srow" data-id="${m.id}"><div class="grow"><b>Court ${m.court} · ${esc(m.title || m.name)}</b><span>${s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${tm(s)} · ${fmtT(dur)} stored · ${m.quality}p · ${fmtBytes(m.bytes || 0)} · ★ ${n}${m.partial ? ' · partial (captured live)' : ''}${m.capturing ? ' · incomplete' : ''}</span></div><button class="gold" data-a="watch">Watch</button><button data-a="export" class="ghost">Export</button><button data-a="del" class="ghost">Delete</button></div>`;
  }).join('');
  box.querySelectorAll('.srow').forEach((row) => row.querySelectorAll('button').forEach((btn) => btn.onclick = async () => {
    const m = all.find((x) => x.id === row.dataset.id), a = btn.dataset.a;
    const b = state.bcs.find((x) => x.id === m.id) || { id: m.id, name: m.name, title: m.title, court: m.court, start: new Date(m.starts), stop: new Date(m.stops), poster: m.poster };
    if (a === 'watch') openPlayer(b);
    if (a === 'export') exportRange(b, null, null, 'full');
    if (a === 'del' && confirm('Delete this saved video from the device? (Highlights are kept.)')) { await PevaDB.delSegs(m.id); await PevaDB.del('saved', m.id); renderSaved(); }
  }));
}

/* ---------- navigation ---------- */
function showView(v) {
  state.view = v;
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('hidden', el.id !== 'v-' + v));
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (v === 'saved') renderSaved();
  if (v === 'settings') syncSettingsUI();
}
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => showView(b.dataset.view));
$('#prevM').onclick = () => { state.month = new Date(state.month.getFullYear(), state.month.getMonth() - 1, 1); renderCal(); };
$('#nextM').onclick = () => { state.month = new Date(state.month.getFullYear(), state.month.getMonth() + 1, 1); renderCal(); };
$('#todayBtn').onclick = () => { state.day = new Date(); state.month = new Date(); renderCal(); renderDay(); };

/* ---------- settings UI ---------- */
function syncSettingsUI() {
  $('#pw').value = settings.pw; $('#myCourt').value = settings.myCourt; $('#capQ').value = settings.capQ;
  $('#autoCap').checked = settings.autoCap; $('#keepDays').value = settings.keepDays; $('#pre').value = settings.pre; $('#post').value = settings.post; $('#fmt').value = settings.fmt;
  updCapEst(); pwStatus();
  if (navigator.storage && navigator.storage.persisted) navigator.storage.persisted().then((p) => $('#persistInfo').textContent = p ? '✓ Protected' : 'Not protected yet');
}
const BPS = { 360: 1.4e6, 480: 2.0e6, 720: 3.2e6 };
function updCapEst() { $('#capEst').textContent = `About ${fmtBytes(BPS[settings.capQ] / 8 * 7200)} per 2 hours of video.`; }
function pwStatus() {
  const n = state.allowed.filter(Boolean).length, el = $('#pwStatus');
  if (!settings.pw) { el.textContent = 'Not set'; el.className = 'muted'; }
  else if (n) { el.textContent = `✓ Password accepted (${n} of 5 courts unlocked)`; el.className = 'ok'; }
  else { el.textContent = '✗ This password doesn’t match the stream password (or you’re offline)'; el.className = 'bad'; }
}
let pwT;
$('#pw').oninput = (e) => { settings.pw = e.target.value.trim(); saveSettings(); clearTimeout(pwT); pwT = setTimeout(async () => { await checkAccess(); pwStatus(); await loadSchedule(); }, 400); };
$('#pwShow').onclick = () => { const i = $('#pw'); i.type = i.type === 'password' ? 'text' : 'password'; $('#pwShow').textContent = i.type === 'password' ? 'Show' : 'Hide'; };
$('#myCourt').onchange = (e) => { settings.myCourt = +e.target.value; state.courtFilter = settings.myCourt; saveSettings(); renderWatch(); };
$('#capQ').onchange = (e) => { settings.capQ = +e.target.value; saveSettings(); updCapEst(); };
$('#keepDays').onchange = (e) => { settings.keepDays = +e.target.value; saveSettings(); purgeOld(); };
$('#autoCap').onchange = (e) => { settings.autoCap = e.target.checked; saveSettings(); };
$('#pre').onchange = (e) => { settings.pre = Math.max(0, +e.target.value || 0); saveSettings(); };
$('#post').onchange = (e) => { settings.post = Math.max(0, +e.target.value || 0); saveSettings(); };
$('#fmt').onchange = (e) => { settings.fmt = e.target.value; saveSettings(); };
$('#persist').onclick = async () => { const ok = navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; $('#persistInfo').textContent = ok ? '✓ Protected' : 'The browser declined — install the app and try again'; };

/* ---------- live capture ---------- */
const captures = new Map();
class Capturer {
  constructor(b, q) { this.b = b; this.q = q; this.stopped = false; this.onUpdate = () => {}; this.err = ''; }
  async variantUrl() {
    if (this.vurl && Date.now() - this.vAt < 600000) return this.vurl;
    this.view = await fetchJSON(`${API}/broadcasts/${this.b.id}/view`);
    if (this.view.status !== 'live') { this.live = false; if (!this.vurl) throw new Error('not live'); return this.vurl; }
    this.live = true;
    const v = pickVariant(await loadVariants(this.view), this.meta.quality || this.q);
    this.vurl = v.url; this.vAt = Date.now(); this.bw = v.bw; return v.url;
  }
  async prepare(fromStart) {
    const b = this.b;
    let m = await PevaDB.get('saved', b.id);
    if (!m) m = { id: b.id, name: b.name, title: b.title, court: b.court, starts: b.start.toISOString(), stops: b.stop.toISOString(), poster: b.poster, quality: this.q, durations: [], have: [], minN: null, offset0: 0, bytes: 0, partial: true, capturing: true, savedAt: Date.now() };
    m.capturing = true; this.meta = m;
    const url = await this.variantUrl();
    const pl = parseMedia(await fetchText(url), url);
    this.first = pl; this.fresh = m.minN == null;
    if (m.minN == null) {
      const n0 = pl.segs[0].n, off = pl.offset || 0;
      let minN = n0;
      if (fromStart && off > 30) {
        let lo = n0 - Math.ceil(off / 11.9) - 3, hi = n0;
        while (lo < hi) { const mid = (lo + hi) >> 1; (await this.exists(pl.segs[0].url, mid)) ? hi = mid : lo = mid + 1; }
        minN = hi;
      }
      m.minN = minN; m.offset0 = Math.max(0, off - (n0 - minN) * 12.0233); m.partial = m.offset0 > 60; // the CDN only keeps ~3h of a live block, so very long blocks can't be fully caught up
    }
    await PevaDB.put('saved', m);
  }
  // Extend an existing copy backwards to the earliest segment the CDN still has ("catch up from start" after "just from now").
  // Segments are stored by position (n - minN), so they are re-keyed upward by the number of segments added at the front.
  async extendBack() {
    const m = this.meta, pl = this.first, tpl = pl.segs[0].url, n0 = pl.segs[0].n;
    if (m.offset0 < 15) return 0;
    let lo = Math.max(0, n0 - Math.ceil((pl.offset || 0) / 11.9) - 3), hi = m.minN;
    while (lo < hi) { const mid = (lo + hi) >> 1; (await this.exists(tpl, mid)) ? hi = mid : lo = mid + 1; }
    const shift = m.minN - hi;
    if (shift <= 0) return 0;
    for (let i = m.have.length - 1; i >= 0; i--) { // high → low so a moved segment never lands on one still waiting to move
      if (m.have[i]) { const buf = await PevaDB.get('segs', `${m.id}:${i}`); if (buf) await PevaDB.put('segs', buf, `${m.id}:${i + shift}`); }
      await PevaDB.del('segs', `${m.id}:${i}`);
    }
    const pad = new Array(shift).fill(undefined);
    m.have = pad.concat(m.have); m.durations = pad.concat(m.durations);
    m.minN = hi; m.offset0 = Math.max(0, m.offset0 - shift * 12.0233); m.partial = m.offset0 > 60;
    await PevaDB.put('saved', m);
    return shift;
  }
  async halt() { this.stopped = true; if (this.runP) await this.runP; }
  async exists(tpl, n) {
    const c = new AbortController();
    try { const r = await fetch(tpl.replace(/\/\d+\.ts/, `/${n}.ts`), { signal: c.signal }); c.abort(); return r.ok; } catch (e) { return false; }
  }
  async fetchSeg(url, n, dur) {
    const m = this.meta, i = n - m.minN;
    if (i < 0 || m.have[i]) return;
    try {
      const buf = await fetchBuf(url);
      await PevaDB.put('segs', buf, `${m.id}:${i}`);
      m.have[i] = 1; m.durations[i] = dur || SEG_DUR; m.bytes += buf.byteLength;
    } catch (e) { if (e.notFound) { m.have[i] = 0; m.durations[i] = dur || SEG_DUR; } else throw e; }
  }
  fill() { const m = this.meta; for (let i = 0; i < m.durations.length; i++) if (m.durations[i] == null) m.durations[i] = SEG_DUR; }
  pending() { const m = this.meta; for (let i = 0; i < m.durations.length; i++) if (m.have[i] === undefined) return true; return false; }
  async tick() {
    const m = this.meta, url = await this.variantUrl();
    const pl = parseMedia(await fetchText(url), url), tpl = pl.segs[0].url;
    const jobs = []; this.total = pl.segs[pl.segs.length - 1].n - m.minN + 1;
    // backfill anything missing between minN and the current window (gap after being away, or "catch up from start")
    for (let n = m.minN; n < pl.segs[0].n; n++) { const i = n - m.minN; if (m.have[i] === undefined) jobs.push({ url: tpl.replace(/\/\d+\.ts/, `/${n}.ts`), n, dur: SEG_DUR }); }
    pl.segs.forEach((s) => jobs.push({ url: s.url, n: s.n, dur: s.dur }));
    let k = 0;
    const worker = async () => { while (k < jobs.length && !this.stopped) { const j = jobs[k++]; await this.fetchSeg(j.url, j.n, j.dur); if (k % 4 === 0) { this.fill(); await PevaDB.put('saved', m); this.onUpdate(); } } };
    await Promise.all([worker(), worker(), worker()]);
    this.total = pl.segs[pl.segs.length - 1].n - m.minN + 1; this.synced = !this.stopped;
    this.fill(); await PevaDB.put('saved', m); this.onUpdate();
    return pl.ended || this.live === false;
  }
  async run() {
    while (!this.stopped) {
      let done = false;
      try { done = await this.tick(); this.err = ''; } catch (e) { this.err = e.message; }
      if (done) break;
      await sleep(4000);
    }
    this.meta.capturing = false; await PevaDB.put('saved', this.meta); this.onUpdate(true);
    captures.delete(this.b.id);
  }
  stop() { this.stopped = true; }
}

/* ---------- player ---------- */
const vid = $('#vid');
let P = null; // current playback session
const isSafari = /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);
const nativeHls = () => !!vid.canPlayType('application/vnd.apple.mpegurl');

function rng() {
  let s = 0, e = 0;
  if (vid.seekable && vid.seekable.length) { s = vid.seekable.start(0); e = vid.seekable.end(vid.seekable.length - 1); }
  else if (isFinite(vid.duration)) e = vid.duration;
  // Safari's native HLS can report an infinite/NaN range for live streams; never let that reach the UI math
  if (!isFinite(s) || !isFinite(e) || e < s) { s = 0; e = isFinite(vid.currentTime) ? vid.currentTime : 0; }
  return [s, e];
}
function vmsg(html) { const el = $('#vmsg'); el.innerHTML = html || ''; el.classList.toggle('hidden', !html); }

async function openPlayer(b, seekWall) {
  if (!b) return;
  destroyPlayback();
  history.pushState({ p: 1 }, '');
  $('#player').classList.remove('hidden'); document.body.style.overflow = 'hidden';
  $('#pTitle').textContent = `Court ${b.court} · ${labelFor(b)}`;
  $('#pSub').textContent = `${b.start.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })} · ${tm(b.start)} – ${tm(b.stop)}`;
  const sib = state.bcs.filter((x) => +x.start === +b.start && +x.stop === +b.stop).sort((a, b) => a.court - b.court);
  $('#pCourts').innerHTML = sib.map((x) => `<button class="chip ${x.id === b.id ? 'on' : ''}" data-id="${x.id}">C${x.court}</button>`).join('');
  $('#pCourts').querySelectorAll('button').forEach((el) => el.onclick = () => { if (el.dataset.id !== b.id) { const wall = P && isFinite(vid.currentTime) ? P.t0 + P.streamTime() * 1000 : null; openPlayer(sib.find((x) => x.id === el.dataset.id), wall); } });
  P = { b, seekWall, base: 0, t0: +b.start, marks: await PevaDB.marksFor(b.id), mode: '', hls: null, streamTime() { return vid.currentTime + this.base; } };
  $('#capInfo').textContent = ''; $('#progress').classList.add('hidden');
  renderMarks(); vmsg('Loading…');
  let view = null;
  try { view = await fetchJSON(`${API}/broadcasts/${b.id}/view`); } catch (e) { /* offline */ }
  P.view = view;
  const saved = await PevaDB.get('saved', b.id), status = view && view.status;
  try {
    if (status === 'live') {
      if (settings.autoCap) await startLive(b, saved); else { P.mode = 'live-direct'; attach(view.playlist, { live: true }); }
    } else if (saved && !saved.partial && !saved.capturing) { P.mode = 'local'; P.base = saved.offset0 || 0; attach(localUrl(b.id), {}); }
    else if (status === 'recorded') { P.mode = 'remote'; attach(view.playlist, {}); }
    else if (saved && saved.have.some(Boolean)) { P.mode = 'local'; P.base = saved.offset0 || 0; attach(localUrl(b.id), {}); }
    else if (status === 'upcoming') vmsg(`This block hasn’t started yet.<br>It begins ${b.start.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`);
    else if (!view) vmsg('You’re offline and this block isn’t saved on this device.');
    else vmsg('No recording is available for this block.');
  } catch (e) { console.error(e); vmsg('Couldn’t start playback: ' + esc(e.message)); }
  updSaveBtn(); initCastUI();
}
const localUrl = (id) => new URL(`local/${encodeURIComponent(id)}/index.m3u8`, location.href).href;

async function startLive(b, saved, forceStart) {
  const mine = P;
  let cap = captures.get(b.id);
  if (!cap) {
    cap = new Capturer(b, saved ? saved.quality : settings.capQ);
    // offer to catch up from the beginning of the block when joining late
    let fromStart = false;
    const probe = new Capturer(b, cap.q); probe.meta = { quality: cap.q };
    const url = await probe.variantUrl(); const pl = parseMedia(await fetchText(url), url);
    if (P !== mine) return; // user left the player meanwhile
    if (isFinite(pl.offset)) mine.t0 = Date.now() - pl.offset * 1000; // wall-clock moment the stream began
    if (forceStart) fromStart = true;
    else if (!saved && pl.offset > 120) {
      const est = (probe.bw || BPS[cap.q]) / 8 * pl.offset;
      fromStart = await new Promise((res) => {
        vmsg(`<div>The stream started ${fmtT(pl.offset)} ago.<br><br><button id="cu1" class="gold">Catch up from the start (≈ ${fmtBytes(est)})</button> <button id="cu2">Just from now</button></div>`);
        $('#cu1').onclick = () => res(true); $('#cu2').onclick = () => res(false);
      });
      if (P !== mine) return;
      vmsg('Starting capture…');
    }
    await cap.prepare(fromStart || (saved && saved.minN != null));
    if (P !== mine) return;
    captures.set(b.id, cap); cap.runP = cap.run();
    if (cap.pending()) mine.catching = true; // resuming an interrupted catch-up: wait for the earlier part before playing
  }
  hookCapture(cap);
}
function hookCapture(cap) {
  P.cap = cap; P.mode = 'live'; P.base = cap.meta.offset0 || 0;
  cap.onUpdate = (end) => {
    const m = cap.meta, dur = m.durations.reduce((a, d, i) => a + (m.have[i] ? d : 0), 0);
    $('#capInfo').textContent = `● Keeping a copy: ${fmtT(dur)} · ${fmtBytes(m.bytes)}${cap.err ? ' · retrying…' : ''}${end ? ' · stream ended' : ''}`;
    if (!P || P.cap !== cap) return;
    if (!P.attached && P.catching) {
      if (cap.synced) { P.catching = false; P.base = m.offset0 || 0; attach(localUrl(P.b.id), { live: true }); P.attached = true; }
      else vmsg(`Catching up from the start… ${Math.min(99, Math.round(m.have.filter(Boolean).length / Math.max(1, cap.total || 1) * 100))}%`);
    } else if (!P.attached && m.have.filter(Boolean).length >= 2) { attach(localUrl(P.b.id), { live: true }); P.attached = true; }
    if (end && P.hls) { /* playlist now has ENDLIST; hls.js will pick it up on next reload */ }
  };
  vmsg('Starting capture…'); cap.onUpdate();
}

// "Catch up from start": works whether or not a copy is already being kept (live-direct, "just from now", or a copy left from earlier).
async function catchUpFromStart() {
  const mine = P; if (!mine || !(mine.mode === 'live' || mine.mode === 'live-direct') || mine.catching) return;
  const b = mine.b, saved = await PevaDB.get('saved', b.id), q = saved ? saved.quality : settings.capQ;
  const missing = saved ? saved.offset0 : (Date.now() - +b.start) / 1000;
  if (!confirm(`Download the part of this block you haven't kept, from the start (about ${fmtBytes(BPS[q] / 8 * Math.max(0, missing))})?`)) return;
  const keep = mine.streamTime(); mine.catching = true; mine.attached = false; mine.pendingSeek = keep;
  vmsg('Looking for the start…');
  try {
    const old = mine.cap; mine.cap = null; // detach first so the old capture's final update can't attach the player
    if (old) await old.halt();
    teardownMedia();
    const cap = new Capturer(b, q);
    await cap.prepare(true);
    if (P !== mine) return;
    if (!cap.fresh) await cap.extendBack();
    if (P !== mine) return;
    captures.set(b.id, cap); cap.runP = cap.run();
    mine.mode = 'live'; mine.noMore = cap.meta.offset0 > 60; hookCapture(cap);
    if (mine.noMore) toast('Only the last ~3 hours of a live block are available; downloading those', 5000);
  } catch (e) { mine.catching = false; vmsg('Couldn’t catch up: ' + esc(e.message)); }
}
$('#bCatch').onclick = catchUpFromStart;

function attach(url, { live } = {}) {
  teardownMedia();
  vmsg('');
  P.live = !!live; P.attached = true;
  // switching courts: land on the same wall-clock moment the other court was showing
  if (P.seekWall != null) { P.pendingSeek = Math.max(0, (P.seekWall - P.t0) / 1000); P.seekWall = null; }
  const startPos = P.pendingSeek != null ? P.pendingSeek - P.base : -1; P.pendingSeek = null;
  if (window.Hls && Hls.isSupported() && !(isSafari && nativeHls())) {
    const hls = new Hls({ startPosition: startPos, liveSyncDurationCount: 2, maxBufferLength: 60, backBufferLength: Infinity, enableWorker: true });
    P.hls = hls;
    hls.loadSource(url); hls.attachMedia(vid);
    hls.on(Hls.Events.MANIFEST_PARSED, (e, d) => {
      const q = $('#qual'); q.innerHTML = '<option value="-1">Auto</option>' + d.levels.map((l, i) => `<option value="${i}">${l.height}p</option>`).join('');
      q.classList.toggle('hidden', d.levels.length < 2); vid.play().catch(() => {});
    });
    hls.on(Hls.Events.ERROR, (e, d) => {
      if (!d.fatal) return;
      if (d.type === Hls.ErrorTypes.NETWORK_ERROR) { vmsg('Connection problem — retrying…'); setTimeout(() => { hls.startLoad(); vmsg(''); }, 3000); }
      else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else vmsg('Playback error: ' + esc(d.details));
    });
  } else {
    $('#qual').classList.add('hidden');
    vid.src = url;
    vid.addEventListener('loadedmetadata', () => { if (startPos > 0) vid.currentTime = startPos; vid.play().catch(() => {}); }, { once: true });
  }
}
function teardownMedia() { if (P && P.hls) { P.hls.destroy(); P.hls = null; } vid.removeAttribute('src'); vid.load(); }
function destroyPlayback() {
  air = null;
  if (P && P.cap) P.cap.stop();
  teardownMedia(); P = null;
}
function closePlayer() {
  destroyPlayback(); vid.pause();
  $('#player').classList.add('hidden'); document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen();
  if (state.view === 'saved') renderSaved(); else renderDay();
}
// Close immediately instead of waiting on history (iOS home-screen apps can swallow history.back()).
let skipPop = 0;
function leavePlayer() {
  if ($('#player').classList.contains('hidden')) return;
  closePlayer();
  if (history.state && history.state.p) { skipPop++; history.back(); }
}
$('#pBack').addEventListener('click', leavePlayer);
window.addEventListener('popstate', () => { if (skipPop) { skipPop--; return; } if (!$('#player').classList.contains('hidden')) closePlayer(); });

/* time of day */
// Stream time t (seconds from the start of the stream) → wall-clock time via P.t0.
function clockAt(t, secs) {
  const d = new Date((P ? P.t0 : 0) + t * 1000);
  return d.toLocaleTimeString([], secs ? { hour: 'numeric', minute: '2-digit', second: '2-digit' } : { hour: 'numeric', minute: '2-digit' });
}
// The timeline axis in stream seconds. On a live block with a kept copy it spans the whole scheduled block
// (so the live spot sits where it belongs); otherwise it is just the playable range.
function axis() {
  const [s, e] = rng(), base = P ? P.base : 0;
  let a0 = s + base, a1 = e + base, full = false;
  if (P && P.mode === 'live' && isFinite(P.t0)) { a0 = 0; a1 = Math.max((+P.b.stop - P.t0) / 1000, e + base, 60); full = true; }
  return { s, e, a0, a1, base, full };
}
function renderClockTicks(s, e) {
  const row = $('#clockrow');
  if (!P || !(e > s) || !isFinite(e)) { row.innerHTML = ''; row._h = ''; return; }
  const span = e - s, steps = [60, 300, 600, 900, 1800, 3600, 7200];
  const step = steps.find((x) => x >= span / 6) || 7200;
  const w0 = P.t0 + s * 1000, w1 = P.t0 + e * 1000; // s, e are stream seconds here
  const first = Math.ceil(w0 / (step * 1000)) * step * 1000;
  let html = '';
  for (let w = first, n = 0; w <= w1 && n < 40; w += step * 1000, n++) {
    const p = ((w - w0) / (w1 - w0)) * 100;
    if (p < 3 || p > 97) continue;
    html += `<span style="left:${p.toFixed(2)}%">${new Date(w).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>`;
  }
  if (row._h !== html) { row.innerHTML = html; row._h = html; }
}

// Calendar blocks shown on the timeline and as jump buttons
function renderBands(ax) {
  const el = $('#bands'), cs = P ? calFor(P.b) : [];
  if (!P || ax.a1 <= ax.a0 || !cs.length) { if (el._h) { el.innerHTML = ''; el._h = ''; } $('#blkChips').innerHTML = ''; $('#blkChips')._h = ''; return; }
  const pos = (ms) => ((ms - P.t0) / 1000 - ax.a0) / (ax.a1 - ax.a0);
  const html = cs.map((c, i) => { const l = Math.max(0, pos(c.s)), r = Math.min(1, pos(c.e)); return r > l ? `<i class="${i % 2 ? 'b2' : 'b1'}" style="left:${(l * 100).toFixed(2)}%;width:${((r - l) * 100).toFixed(2)}%" title="${esc(c.n)}"></i>` : ''; }).join('');
  if (el._h !== html) { el.innerHTML = html; el._h = html; }
  const chips = $('#blkChips'), ch = cs.map((c, i) => `<button class="chip" data-i="${i}" title="Jump to the start of this block">${esc(c.n)} · ${tm(new Date(c.s))}</button>`).join('');
  if (chips._h !== ch) { chips.innerHTML = ch; chips._h = ch; chips.querySelectorAll('button').forEach((bt) => bt.onclick = () => jumpWall(cs[+bt.dataset.i].s)); }
}
function jumpWall(ms) {
  const [s, e] = rng(), t = (ms - P.t0) / 1000 - P.base;
  if (t < s || t > e) { toast(P.mode === 'live' ? 'That part isn’t stored. Use “From start” to fetch it' : 'That time isn’t in this video'); return; }
  vid.currentTime = t; vid.play().catch(() => {});
}

/* controls */
const seekEl = $('#seek');
let dragging = false;
const stip = $('#stip');
function showTip(frac) {
  const ax = axis(); if (!P || ax.a1 <= ax.a0) return;
  const f = Math.min(1, Math.max(0, frac)), t = ax.a0 + f * (ax.a1 - ax.a0);
  const avail = t >= ax.s + ax.base - 1 && t <= ax.e + ax.base + 1;
  stip.innerHTML = `${clockAt(t, true)}<br><span style="opacity:.7">${fmtT(t)}${avail ? '' : ax.full && t > ax.e + ax.base ? ' · not yet' : ' · not stored'}</span>`;
  stip.style.left = `calc(8px + (100% - 16px) * ${f})`; stip.classList.remove('hidden');
}
seekEl.addEventListener('pointermove', (ev) => { const r = seekEl.getBoundingClientRect(); showTip((ev.clientX - r.left - 8) / (r.width - 16)); });
seekEl.addEventListener('pointerleave', () => { if (!dragging) stip.classList.add('hidden'); });
seekEl.addEventListener('input', () => showTip(seekEl.value / 1000));
seekEl.addEventListener('change', () => stip.classList.add('hidden'));
// Jump to a time of day (e.g. the start of a practice inside a long video)
$('#gotoT').onchange = (ev) => {
  const m = /^(\d+):(\d+)/.exec(ev.target.value); if (!m || !P) return;
  const [s, e] = rng(), base = new Date(P.t0);
  let w = new Date(base.getFullYear(), base.getMonth(), base.getDate(), +m[1], +m[2]).getTime();
  if (w < P.t0 - 60000) w += 864e5; // past midnight
  const t = (w - P.t0) / 1000 - P.base;
  if (t < s || t > e) { toast(P.mode === 'live' ? 'That time isn’t available yet or wasn’t stored' : 'That time isn’t in this video'); return; }
  vid.currentTime = t; vid.play().catch(() => {});
};
function updUI() {
  const ax = axis(), { s, e } = ax, cur = vid.currentTime;
  if (!dragging && ax.a1 > ax.a0) seekEl.value = Math.round(((cur + ax.base - ax.a0) / (ax.a1 - ax.a0)) * 1000);
  const av = $('#avail'); // the part of the block that can be scrubbed right now
  av.classList.toggle('hidden', !ax.full || e <= s);
  if (ax.full && e > s) { av.style.left = `calc(8px + (100% - 16px) * ${(s + ax.base - ax.a0) / (ax.a1 - ax.a0)})`; av.style.width = `calc((100% - 16px) * ${(e - s) / (ax.a1 - ax.a0)})`; }
  const off = P ? P.base : 0, live = P && (P.mode === 'live' || P.mode === 'live-direct');
  $('#time').textContent = `${fmtT(cur + off)} / ${fmtT(e + off)}`;
  const curBlk = P && (calFor(P.b).find((c) => { const w = P.t0 + (cur + off) * 1000; return w >= c.s && w < c.e; }) || null);
  $('#tod').textContent = P ? clockAt(cur + off, true) + (curBlk ? ` · ${curBlk.n}` : '') : '';
  renderBands(ax);
  renderClockTicks(ax.a0, ax.a1);
  $('#bPlay').textContent = vid.paused ? '▶' : '❚❚';
  const behind = e - cur;
  $('#bCatch').classList.toggle('hidden', !(live && !(P.catching) && !P.noMore && (!P.cap || P.cap.meta.partial)));
  $('#bLive').classList.toggle('hidden', !live); $('#bLive').style.opacity = behind > 25 ? 1 : .45;
  renderMarkPos();
}
setInterval(() => { if (P) updUI(); }, 250);
seekEl.oninput = () => { dragging = true; const ax = axis(); const T = ax.a0 + (seekEl.value / 1000) * (ax.a1 - ax.a0); vid.currentTime = Math.min(ax.e, Math.max(ax.s, T - ax.base)); };
seekEl.onchange = () => { dragging = false; };
const seekBy = (d) => { const [s, e] = rng(); vid.currentTime = Math.min(e - 0.5, Math.max(s, vid.currentTime + d)); };
$('#bPlay').onclick = () => (vid.paused ? vid.play() : vid.pause());
vid.onclick = () => (vid.paused ? vid.play() : vid.pause());
$('#bM10').onclick = () => seekBy(-10); $('#bP10').onclick = () => seekBy(10);
$('#bLive').onclick = () => { vid.currentTime = rng()[1] - 3; vid.play(); };
$('#speed').onchange = (e) => { vid.playbackRate = +e.target.value; };
$('#qual').onchange = (e) => { if (P && P.hls) P.hls.currentLevel = +e.target.value; };
$('#bVol').onclick = () => { vid.muted = !vid.muted; $('#bVol').textContent = vid.muted ? '🔇' : '🔊'; };
$('#bFs').onclick = () => {
  const st = $('#stage');
  if (document.fullscreenElement) document.exitFullscreen();
  else if (st.requestFullscreen) st.requestFullscreen();
  else if (st.webkitRequestFullscreen) st.webkitRequestFullscreen();
  else if (vid.webkitEnterFullscreen) vid.webkitEnterFullscreen(); // iPhone: only the video element can go fullscreen
};
$('#bPip').onclick = () => { if (document.pictureInPictureElement) document.exitPictureInPicture(); else if (vid.requestPictureInPicture) vid.requestPictureInPicture().catch(() => toast('Picture-in-picture isn’t available here')); else if (vid.webkitSetPresentationMode) vid.webkitSetPresentationMode('picture-in-picture'); };
document.addEventListener('keydown', (e) => {
  if ($('#player').classList.contains('hidden') || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range') return;
  const k = e.key.toLowerCase(); let used = true;
  if (k === ' ' || k === 'k') vid.paused ? vid.play() : vid.pause();
  else if (k === 'j') seekBy(-10); else if (k === 'l') seekBy(10);
  else if (k === 'arrowleft') seekBy(-5); else if (k === 'arrowright') seekBy(5);
  else if (k === ',') { vid.pause(); vid.currentTime -= 1 / 30; } else if (k === '.') { vid.pause(); vid.currentTime += 1 / 30; }
  else if (/^[1-5]$/.test(k)) { const c = [...$('#pCourts').querySelectorAll('button')].find((x) => x.textContent === 'C' + k); if (c) c.click(); }
  else if (k === 'h') addMark(); else if (k === 'm') $('#bVol').click(); else if (k === 'f') $('#bFs').click();
  else if (k === '[' || k === ']') { const sp = $('#speed'), i = Math.max(0, Math.min(sp.options.length - 1, sp.selectedIndex + (k === ']' ? 1 : -1))); sp.selectedIndex = i; sp.onchange({ target: sp }); }
  else if (k === 'escape') $('#pBack').click(); else used = false;
  if (used) e.preventDefault();
});

/* ---------- highlights ---------- */
function renderMarkPos() {
  if (!P) return;
  const ax = axis(), row = $('#marks');
  if (ax.a1 <= ax.a0) { row.innerHTML = ''; return; }
  const html = P.marks.map((m) => { const p = ((m.t - ax.a0) / (ax.a1 - ax.a0)) * 100; return p >= 0 && p <= 100 ? `<i style="left:${p}%"></i>` : ''; }).join('');
  if (row._h !== html) { row.innerHTML = html; row._h = html; }
}
function renderMarks() {
  P.marks.sort((a, b) => a.t - b.t);
  $('#hlCount').textContent = P.marks.length ? `${P.marks.length} saved` : '';
  const list = $('#hlList');
  list.innerHTML = P.marks.length ? P.marks.map((m) => `<div class="hl" data-id="${m.id}"><div class="hh"><button class="t" data-a="go" title="Stream time ${fmtT(m.t)}">${clockAt(m.t, true)}</button><input value="${esc(m.label)}" aria-label="Highlight note" data-a="label"><button class="ghost" data-a="del" title="Delete">✕</button></div><div class="ha"><button data-a="clip">Export clip</button><button class="ghost" data-a="mt">Move to now</button></div></div>`).join('')
    : '<div class="muted">Press ★ Highlight (or H) while watching to mark a moment. Notes and clips live here.</div>';
  list.querySelectorAll('.hl').forEach((row) => {
    const m = P.marks.find((x) => x.id === row.dataset.id);
    row.querySelector('[data-a=go]').onclick = () => { vid.currentTime = Math.max(0, m.t - P.base - 3); vid.play(); };
    row.querySelector('[data-a=label]').onchange = async (e) => { m.label = e.target.value; await PevaDB.put('marks', m); };
    row.querySelector('[data-a=del]').onclick = async () => { await PevaDB.del('marks', m.id); P.marks = P.marks.filter((x) => x !== m); renderMarks(); };
    row.querySelector('[data-a=mt]').onclick = async () => { m.t = P.streamTime(); await PevaDB.put('marks', m); renderMarks(); };
    row.querySelector('[data-a=clip]').onclick = () => exportRange(P.b, m.t - settings.pre, m.t + settings.post, 'clip-' + fmtT(m.t).replace(/:/g, 'h').replace(/(\d+)h(\d+)$/, '$1m$2s'));
  });
  renderMarkPos();
}
async function addMark() {
  if (!P || !vid.src && !P.hls) return;
  const m = { id: uid(), bid: P.b.id, t: P.streamTime(), label: `Highlight ${P.marks.length + 1}`, created: Date.now() };
  await PevaDB.put('marks', m); P.marks.push(m); renderMarks(); toast('★ Highlight added at ' + fmtT(m.t), 1800);
  const inp = $(`.hl[data-id="${m.id}"] input`); if (inp) { inp.focus(); inp.select(); }
}
$('#bHL').onclick = addMark;

/* ---------- save offline / export ---------- */
async function updSaveBtn() {
  const m = P && await PevaDB.get('saved', P.b.id), btn = $('#bSave');
  const live = P && P.mode.startsWith('live');
  btn.disabled = !!live;
  btn.textContent = live ? 'Live — copy is kept automatically' : m && !m.partial && !m.capturing ? '✓ Saved on this device (remove)' : 'Save block for offline';
  btn.dataset.state = m && !m.partial && !m.capturing ? 'saved' : 'none';
}
function progress(p, label) {
  const box = $('#progress'); box.classList.toggle('hidden', p == null);
  if (p != null) { $('div', box).style.width = p * 100 + '%'; $('span', box).textContent = label; }
}
$('#bSave').onclick = async () => {
  if (!P) return;
  const b = P.b;
  if ($('#bSave').dataset.state === 'saved') { if (confirm('Remove the saved copy from this device?')) { await PevaDB.delSegs(b.id); await PevaDB.del('saved', b.id); if (P.mode === 'local') { destroyPlayback(); closePlayer(); } else updSaveBtn(); } return; }
  try {
    const view = P.view || await fetchJSON(`${API}/broadcasts/${b.id}/view`);
    if (view.status !== 'recorded') return toast('Only finished, recorded blocks can be saved.');
    const v = pickVariant(await loadVariants(view), settings.capQ), pl = parseMedia(await fetchText(v.url), v.url);
    const prior = await PevaDB.get('saved', b.id);
    const m = Object.assign({ id: b.id, name: b.name, title: b.title, court: b.court, starts: b.start.toISOString(), stops: b.stop.toISOString(), poster: b.poster, quality: v.h, bytes: 0, offset0: 0, savedAt: Date.now() }, prior && prior.quality === v.h && !prior.partial ? prior : {});
    m.durations = pl.segs.map((s) => s.dur); m.have = m.have && m.have.length === pl.segs.length ? m.have : []; m.partial = false; m.capturing = true; m.minN = 0; m.offset0 = 0;
    await PevaDB.put('saved', m);
    $('#bSave').disabled = true; let done = m.have.filter(Boolean).length, k = 0;
    const total = pl.segs.length, fail = [];
    progress(done / total, `Saving… ${done}/${total}`);
    const worker = async () => {
      while (k < total) {
        const i = k++; if (m.have[i]) continue;
        try { const buf = await fetchBuf(pl.segs[i].url, 4); await PevaDB.put('segs', buf, `${b.id}:${i}`); m.have[i] = 1; m.bytes += buf.byteLength; done++; progress(done / total, `Saving… ${done}/${total} · ${fmtBytes(m.bytes)}`); }
        catch (e) { fail.push(i); }
        if (i % 20 === 0) await PevaDB.put('saved', m);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    for (let i = 0; i < total; i++) if (!m.have[i]) m.have[i] = 0;
    m.capturing = false; m.partial = fail.length > 0; await PevaDB.put('saved', m);
    progress(null); toast(fail.length ? `Saved with ${fail.length} missing pieces` : '✓ Saved for offline'); $('#bSave').disabled = false; updSaveBtn();
  } catch (e) { progress(null); $('#bSave').disabled = false; toast('Save failed: ' + e.message, 6000); }
};

async function pickSink(name, ext, mime) {
  if (window.showSaveFilePicker) {
    try {
      const h = await showSaveFilePicker({ suggestedName: `${name}.${ext}`, types: [{ description: ext.toUpperCase() + ' video', accept: { [mime]: ['.' + ext] } }] });
      return await h.createWritable();
    } catch (e) { if (e.name === 'AbortError') return null; }
  }
  const parts = [];
  return { write: async (c) => { parts.push(c); }, close: async () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(parts, { type: mime })); a.download = `${name}.${ext}`; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000); } };
}
async function segSource(b, s, e) {
  const m = await PevaDB.get('saved', b.id);
  if (m && m.durations.length) {
    let t = 0; const segs = [];
    m.durations.forEach((d, i) => { if (m.have[i]) { segs.push({ start: t, dur: d, get: () => PevaDB.get('segs', `${b.id}:${i}`) }); t += d; } });
    const base = m.offset0 || 0;
    const chosen = s == null ? segs : segs.filter((x) => x.start + x.dur >= s - base && x.start <= e - base);
    if (chosen.length) return chosen;
  }
  const view = await fetchJSON(`${API}/broadcasts/${b.id}/view`);
  if (view.status !== 'recorded') throw new Error('The recording isn’t available yet.');
  const vs = await loadVariants(view), v = vs[vs.length - 1], pl = parseMedia(await fetchText(v.url), v.url);
  let t = 0; const segs = pl.segs.map((x) => { const o = { start: t, dur: x.dur, get: () => fetchBuf(x.url, 4) }; t += x.dur; return o; });
  return s == null ? segs : segs.filter((x) => x.start + x.dur >= s && x.start <= e);
}
async function exportRange(b, s, e, tag) {
  const fmt = settings.fmt === 'mp4' && window.muxjs ? 'mp4' : 'ts';
  const nm = `PEVA_Court${b.court}_${dayKey(b.start)}_${String(b.start.getHours()).padStart(2, '0')}${String(b.start.getMinutes()).padStart(2, '0')}_${tag}`;
  const sink = await pickSink(nm, fmt, fmt === 'mp4' ? 'video/mp4' : 'video/mp2t'); // must be first await (user gesture)
  if (!sink) return;
  try {
    const segs = await segSource(b, s == null ? null : Math.max(0, s), e);
    if (!segs.length) throw new Error('Nothing to export in that range.');
    let tx, pending = [], sent = false;
    if (fmt === 'mp4') { tx = new muxjs.mp4.Transmuxer(); tx.on('data', (x) => { if (!sent) { pending.push(x.initSegment); sent = true; } pending.push(x.data); }); }
    for (let i = 0; i < segs.length; i++) {
      progress(i / segs.length, `Exporting ${i + 1}/${segs.length}`);
      const buf = await segs[i].get();
      if (tx) { tx.push(new Uint8Array(buf)); tx.flush(); for (const p of pending.splice(0)) await sink.write(p); } else await sink.write(new Uint8Array(buf));
    }
    await sink.close(); progress(null); toast(`✓ Exported ${fmtT(segs.reduce((a, x) => a + x.dur, 0))} as ${fmt.toUpperCase()}`);
  } catch (err) { progress(null); try { await sink.abort ? sink.abort() : sink.close(); } catch (x) { /* ignore */ } toast('Export failed: ' + err.message, 6000); }
}
$('#bExport').onclick = () => P && exportRange(P.b, null, null, 'full');

/* ---------- casting ---------- */
let castCtx = null;
function loadCastSdk() {
  if (loadCastSdk.done || window.pevaNative || !navigator.onLine) return; loadCastSdk.done = true;
  window.__onGCastApiAvailable = (ok) => {
    if (!ok) return;
    castCtx = cast.framework.CastContext.getInstance();
    castCtx.setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
    castCtx.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, showCastBtn);
    showCastBtn();
  };
  const s = document.createElement('script'); s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'; document.head.append(s);
}
function showCastBtn() {
  const ok = window.pevaNative ? true : castCtx && castCtx.getCastState() !== 'NO_DEVICES_AVAILABLE';
  $('#bCast').classList.toggle('hidden', !ok);
}
function initCastUI() {
  loadCastSdk(); showCastBtn();
  if (window.WebKitPlaybackTargetAvailabilityEvent && !initCastUI.air) {
    initCastUI.air = true;
    vid.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => $('#bAir').classList.toggle('hidden', e.availability !== 'available'));
  }
}
async function castUrl() {
  // Cast/AirPlay receivers fetch the stream themselves, so they need the online URL (not the on-device copy).
  const view = P.view || await fetchJSON(`${API}/broadcasts/${P.b.id}/view`);
  if (view.status !== 'live' && view.status !== 'recorded') throw new Error('No online stream to cast for this block.');
  return { url: view.playlist, live: view.status === 'live', view };
}
$('#bCast').onclick = async () => {
  if (!P) return;
  try {
    const { url, live } = await castUrl();
    if (window.pevaNative) return nativeCastPicker(url, live);
    const s0 = castCtx.getCurrentSession();
    if (s0) { castCtx.endCurrentSession(true); return; }
    await castCtx.requestSession();
    const sess = castCtx.getCurrentSession();
    const mi = new chrome.cast.media.MediaInfo(url, 'application/x-mpegurl');
    mi.streamType = live ? chrome.cast.media.StreamType.LIVE : chrome.cast.media.StreamType.BUFFERED;
    mi.metadata = new chrome.cast.media.GenericMediaMetadata(); mi.metadata.title = `PEVA Court ${P.b.court} — ${labelFor(P.b)}`;
    const req = new chrome.cast.media.LoadRequest(mi); req.currentTime = live ? undefined : Math.max(0, P.streamTime()); req.autoplay = true;
    await sess.loadMedia(req); vid.pause(); toast('Casting — control it from the TV or your phone. Tap Cast again to stop.', 5000);
  } catch (e) { if (e && e !== 'cancel' && e.message) toast('Cast: ' + e.message, 5000); }
};
// AirPlay: the TV fetches the stream itself, so it can't use the on-device copy (that is served from this phone).
// Swap the element to the online stream, show the picker, and switch back to the saved copy when AirPlay ends.
let air = null;
$('#bAir').onclick = () => {
  if (!P) return;
  if (P.mode === 'local' || P.mode === 'live') {
    const view = P.view; // cached when the player opened; no await here, so the tap still counts as a user gesture
    if (!view || (view.status !== 'live' && view.status !== 'recorded')) return toast('AirPlay needs the online stream, which isn’t available for this block.');
    const live = view.status === 'live';
    air = { mode: P.mode, base: P.base, st: P.streamTime(), url: localUrl(P.b.id) };
    P.mode = live ? 'live-direct' : 'remote'; P.base = 0; P.pendingSeek = live ? null : air.st;
    attach(view.playlist, { live });
  }
  if (vid.webkitShowPlaybackTargetPicker) vid.webkitShowPlaybackTargetPicker();
};
function restoreFromAir() {
  const a = air; air = null; if (!a || !P) return;
  const wasLive = a.mode === 'live', t = vid.currentTime;
  P.mode = a.mode; P.base = a.base; P.pendingSeek = wasLive ? null : t;
  attach(a.url, { live: wasLive });
}
vid.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => { if (air && !vid.webkitCurrentPlaybackTargetIsWireless) restoreFromAir(); });
async function nativeCastPicker(url, live) {
  const devs = await window.pevaNative.castList();
  if (!devs.length) return toast('No Chromecast devices found on this network.');
  const d = await new Promise((res) => {
    vmsg('<div>Cast to…<br><br>' + devs.map((x, i) => `<button class="gold" data-i="${i}">${esc(x.name)}</button>`).join(' ') + ' <button id="castNo">Cancel</button></div>');
    $('#vmsg').querySelectorAll('button[data-i]').forEach((el) => el.onclick = () => res(devs[+el.dataset.i]));
    $('#castNo').onclick = () => res(null);
  });
  vmsg('');
  if (!d) return;
  try {
    await window.pevaNative.castPlay(d.id, url, `PEVA Court ${P.b.court}`, live, live ? 0 : Math.max(0, P.streamTime()));
    vid.pause(); toast('Casting to ' + d.name);
  } catch (e) { toast('Cast failed: ' + (e.message || e), 6000); }
}

/* ---------- auto cleanup ---------- */
async function purgeOld() {
  if (!settings.keepDays) return;
  const cutoff = Date.now() - settings.keepDays * 864e5;
  for (const m of await PevaDB.all('saved')) {
    if (captures.has(m.id) || (m.savedAt || 0) > cutoff) continue;
    await PevaDB.delSegs(m.id); await PevaDB.del('saved', m.id); // highlights are kept; they still work on the online recording
  }
}

/* ---------- boot ---------- */
const netUI = () => $('#net').classList.toggle('hidden', navigator.onLine);
addEventListener('online', () => { netUI(); loadSchedule(); }); addEventListener('offline', netUI); netUI();
(async function boot() {
  if ('serviceWorker' in navigator && !window.pevaNative) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  if (window.pevaNative) { try { await navigator.serviceWorker.register('sw.js'); } catch (e) { console.warn('SW', e); } }
  // One-tap setup link: https://…/#pw=PASSWORD (the part after # never leaves the device). Stored, then removed from the address bar.
  const hm = /[#&]pw=([^&]*)/.exec(location.hash);
  if (hm) { settings.pw = decodeURIComponent(hm[1]).trim(); saveSettings(); history.replaceState(null, '', location.pathname + location.search); toast('Password saved on this device'); }
  // a capture interrupted by closing the app/tab is no longer running — finalise it so it plays as a normal VOD
  for (const m of await PevaDB.all('saved')) if (m.capturing && !captures.has(m.id)) { m.capturing = false; await PevaDB.put('saved', m); }
  await purgeOld();
  loadBlocks().then(() => { if (state.view === 'watch') renderWatch(); });
  await checkAccess();
  if (!settings.pw) showView('settings');
  await loadSchedule();
  // jump to the most recent day that has a block
  const past = state.bcs.filter((b) => b.start <= Date.now()).pop();
  if (past && !state.bcs.some((b) => dayKey(b.start) === dayKey(new Date()))) { state.day = new Date(past.start); state.month = new Date(past.start); renderWatch(); }
  setInterval(() => { if (state.view === 'watch' && $('#player').classList.contains('hidden')) renderWatch(); }, 60000);
})();
