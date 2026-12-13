// Bus song queue server. Zero dependencies, needs Node 18+.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// ---------- config ----------
const PORT = Number(process.env.PORT) || 3000;
const YT_KEY = process.env.YOUTUBE_API_KEY || '';          // enables in-app search + exact durations
const SCREEN_KEY = process.env.SCREEN_KEY || '';           // only the bus screen may report "song ended"
const ADMIN_KEY = process.env.ADMIN_KEY || SCREEN_KEY;     // controller (driver/guide) key; open phone page with /?admin=KEY
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const LIMIT = num(process.env.LIMIT, 0);                   // songs per passenger in the queue (0 = no limit)
const FAIR_ROUNDS = num(process.env.FAIR_ROUNDS, 3);       // a person's songs beyond this go to the back
const MAX_MINUTES = num(process.env.MAX_MINUTES, 10);      // longest clip allowed (0 = no limit; needs YOUTUBE_API_KEY)
const RECENT_BLOCK = num(process.env.RECENT_BLOCK, 10);    // can't re-add a song played within the last N songs
const VOTE_SECS = num(process.env.VOTE_SECS, 20);
const PREV_RESTART_MS = 3000;
const VOLUME_STEP = 10;
const SAY_COOLDOWN_MS = 15000;
const PUBLIC = path.join(__dirname, 'public');
const parsePlaylist = (s) => { const m = String(s || '').match(/[?&]list=([\w-]+)/) || String(s || '').trim().match(/^([\w-]{10,})$/); return m ? m[1] : null; };
const FALLBACK = parsePlaylist(process.env.FALLBACK_PLAYLIST);   // plays when the queue is empty

// ---------- state ----------
let seq = 0;
const state = {
  now: null,        // {id, yt, title, author, dur, cid}
  queue: [],
  hist: [],
  startedAt: 0,
  restartSeq: 0,
  vote: null,       // {kind, yes:Set, no:Set, deadline, timer}
  msg: { seq: 0, text: '' },
  volume: 100,
  locked: false,
  banner: null,     // {seq, text, by}
};
const anon = new Map();               // cid -> "ผู้โดยสาร N"
const nicks = new Map();              // cid -> nickname
const lastPlayed = new Map();         // cid -> seq when their song last started
const lastSay = new Map();            // cid -> ms
const clients = new Map();            // res -> cid
const alias = (cid) => {
  if (nicks.has(cid)) return nicks.get(cid);
  if (!anon.has(cid)) anon.set(cid, 'ผู้โดยสาร ' + (anon.size + 1));
  return anon.get(cid);
};

// ---------- persistence (file, or Upstash Redis REST if configured) ----------
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'state.json');
const UP_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UP_KEY = 'busqueue';
let saveWarned = false;
const dump = () => ({
  seq, now: state.now, queue: state.queue, hist: state.hist.slice(-30), volume: state.volume, locked: state.locked,
  lastPlayed: [...lastPlayed], nicks: [...nicks], anon: [...anon],
});
async function storeLoad() {
  try {
    if (UP_URL) {
      const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN }, body: JSON.stringify(['GET', UP_KEY]), signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      return j.result ? JSON.parse(j.result) : null;
    }
    if (fs.existsSync(FILE)) return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) { console.log('load state failed:', e.message); }
  return null;
}
async function storeSave(obj) {
  const text = JSON.stringify(obj);
  try {
    if (UP_URL) {
      const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(['SET', UP_KEY, text]), signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } else {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE + '.tmp', text);
      fs.renameSync(FILE + '.tmp', FILE);
    }
  } catch (e) { if (!saveWarned) { saveWarned = true; console.log('save state failed (queue will not survive restarts):', e.message); } }
}
function restore(d) {
  if (!d) return;
  seq = Math.max(seq, Number(d.seq) || 0);
  state.now = d.now || null;
  state.queue = Array.isArray(d.queue) ? d.queue : [];
  state.hist = Array.isArray(d.hist) ? d.hist : [];
  state.volume = num(d.volume, 100);
  state.locked = !!d.locked;
  state.startedAt = Date.now();
  for (const [k, v] of d.lastPlayed || []) lastPlayed.set(k, v);
  for (const [k, v] of d.nicks || []) nicks.set(k, v);
  for (const [k, v] of d.anon || []) anon.set(k, v);
}
let saveTimer = null;
function persist() { clearTimeout(saveTimer); saveTimer = setTimeout(() => storeSave(dump()), 1000); }

// ---------- queue logic ----------
const voters = () => {
  const s = new Set(state.queue.map((x) => x.cid));
  if (state.now) s.add(state.now.cid);
  return s;
};
const tally = () => {
  const vs = [...voters()];
  const y = vs.filter((c) => state.vote.yes.has(c)).length;
  const n = vs.filter((c) => state.vote.no.has(c)).length;
  return { total: vs.length, y, n, need: Math.floor(vs.length / 2) + 1 };
};
function say(text) { state.msg = { seq: ++seq, text }; }
function clearVote() { if (state.vote) clearTimeout(state.vote.timer); state.vote = null; }

// Fair ordering: take turns between people; whoever played most recently goes last in a round;
// each person's songs beyond FAIR_ROUNDS go after all the fair ones.
function reorder() {
  const rank = new Map(), count = new Map(), first = new Map();
  for (const s of [...state.queue].sort((a, b) => a.id - b.id)) {
    const r = count.get(s.cid) || 0;
    count.set(s.cid, r + 1); rank.set(s.id, r);
    if (r === 0) first.set(s.cid, s.id);
  }
  state.queue.sort((a, b) =>
    (b.pin ? 1 : 0) - (a.pin ? 1 : 0) ||
    (rank.get(a.id) >= FAIR_ROUNDS) - (rank.get(b.id) >= FAIR_ROUNDS) ||
    rank.get(a.id) - rank.get(b.id) ||
    (lastPlayed.get(a.cid) || 0) - (lastPlayed.get(b.cid) || 0) ||
    first.get(a.cid) - first.get(b.cid) ||
    a.id - b.id);
}
function advance() {
  clearVote();
  if (state.now) { state.hist.push(state.now); if (state.hist.length > 30) state.hist.shift(); }
  state.now = state.queue.shift() || null;
  if (state.now) { delete state.now.pin; lastPlayed.set(state.now.cid, ++seq); }
  state.startedAt = Date.now();
  reorder();
}
function goPrevious() {
  if (!state.now) return;
  if (!state.hist.length || Date.now() - state.startedAt > PREV_RESTART_MS) {
    state.restartSeq++;
    state.startedAt = Date.now();
  } else {
    state.now.pin = true;
    state.queue.unshift(state.now);
    state.now = state.hist.pop();
    state.startedAt = Date.now();
  }
}
const setVolume = (v) => { state.volume = Math.max(10, Math.min(100, v)); };

// ---------- voting ----------
const KIND = { skip: 'ข้ามเพลง', prev: 'ย้อนกลับ', volup: 'เพิ่มเสียง', voldown: 'ลดเสียง' };
function finishVote(text) { clearVote(); say(text); }
function applyVote() {
  const kind = state.vote.kind;
  clearVote();
  if (kind === 'skip') { say('เสียงข้างมากเห็นด้วย: ข้ามเพลง'); advance(); }
  else if (kind === 'prev') { say('เสียงข้างมากเห็นด้วย: ย้อนกลับ'); goPrevious(); }
  else { setVolume(state.volume + (kind === 'volup' ? VOLUME_STEP : -VOLUME_STEP)); say(`เสียงข้างมากเห็นด้วย: ${KIND[kind]} (${state.volume}%)`); }
}
function checkVote() {
  if (!state.vote) return;
  const t = tally();
  if (t.y >= t.need) return applyVote();
  if (t.y + (t.total - t.y - t.n) < t.need) finishVote('เสียงไม่พอ ไม่' + KIND[state.vote.kind]);
}
function timeoutVote() {
  if (!state.vote) return;
  const t = tally();
  if (t.y >= t.need) applyVote(); else finishVote('หมดเวลาโหวด เสียงไม่พอ');
  broadcast();
}

// ---------- snapshots / SSE ----------
function etas() {                      // seconds until each queued song starts (null if unknown)
  let t = 0, ok = true;
  if (state.now) { if (state.now.dur) t = Math.max(0, state.now.dur - (Date.now() - state.startedAt) / 1000); else ok = false; }
  return state.queue.map((s) => { const v = ok ? Math.round(t) : null; if (s.dur) t += s.dur; else ok = false; return v; });
}
const out = (s, cid, eta) => s && ({ id: s.id, yt: s.yt, title: s.title, author: s.author, dur: s.dur || 0, by: alias(s.cid), mine: s.cid === cid, eta });
function snapshot(cid) {
  const v = state.vote, vs = [...voters()], e = etas();
  return {
    me: alias(cid),
    nick: nicks.get(cid) || '',
    now: out(state.now, cid, 0),
    queue: state.queue.map((s, i) => out(s, cid, e[i])),
    restartSeq: state.restartSeq,
    online: new Set(clients.values()).size,
    limit: LIMIT,
    maxMin: MAX_MINUTES,
    volume: state.volume,
    locked: state.locked,
    fallback: FALLBACK,
    banner: state.banner,
    msg: state.msg,
    vote: v && {
      kind: v.kind, deadline: v.deadline, ...tally(),
      voters: vs.map((c) => ({ name: alias(c), you: c === cid, vote: v.yes.has(c) ? 'yes' : v.no.has(c) ? 'no' : null })),
    },
  };
}
function broadcast() {
  for (const [res, cid] of clients) res.write('data: ' + JSON.stringify(snapshot(cid)) + '\n\n');
  persist();
}
setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 20000);

// ---------- youtube helpers ----------
const YT_ID = /(?:youtu\.be\/|[?&]v=|shorts\/|embed\/|live\/)([\w-]{11})|^([\w-]{11})$/;
const parseId = (s) => { const m = String(s || '').trim().match(YT_ID); return m && (m[1] || m[2]); };
const unescapeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const isoToSec = (d) => { const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || ''); return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0; };

async function lookup(yt) {
  if (YT_KEY) {                          // exact title, duration and embeddable check (1 quota unit)
    try {
      const u = new URL('https://www.googleapis.com/youtube/v3/videos');
      u.search = new URLSearchParams({ part: 'snippet,contentDetails,status', id: yt, key: YT_KEY });
      const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const j = await r.json();
        const v = j.items && j.items[0];
        if (!v) throw new Error('หาคลิปนี้ไม่เจอ');
        if (v.status && v.status.embeddable === false) throw new Error('เจ้าของคลิปไม่อนุญาตให้ฝังเล่น');
        if (v.snippet.liveBroadcastContent === 'live' || v.snippet.liveBroadcastContent === 'upcoming') throw new Error('ไม่รองรับไลฟ์สด');
        return { title: v.snippet.title, author: v.snippet.channelTitle, dur: isoToSec(v.contentDetails.duration) };
      }
    } catch (e) { if (e.message && /^(หา|เจ้า|ไม่รอง)/.test(e.message)) throw e; }
  }
  const url = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + yt);
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('หาคลิปนี้ไม่เจอ หรือเจ้าของไม่อนุญาตให้ฝังเล่น');
  const j = await r.json();
  return { title: j.title, author: j.author_name, dur: 0 };
}

const searchCache = new Map();   // saves YouTube API quota: same query within 1h is free
async function search(q, page) {
  const key = q.trim().toLowerCase() + '|' + (page || '');
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 3600000) return hit.v;
  const v = await searchApi(q, page);
  searchCache.set(key, { t: Date.now(), v });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
  return v;
}
async function searchApi(q, page) {
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.search = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '15', q, key: YT_KEY, ...(page ? { pageToken: page } : {}) });
  const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    const reason = e.error && e.error.errors && e.error.errors[0] && e.error.errors[0].reason;
    if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded') throw new Error('โควตาค้นหาของวันนี้หมดแล้ว วางลิงก์ YouTube แทนได้');
    throw new Error('ค้นหาไม่สำเร็จ (ตรวจ YOUTUBE_API_KEY)');
  }
  const j = await r.json();
  const items = (j.items || []).filter((i) => i.id && i.id.videoId).map((i) => ({
    yt: i.id.videoId,
    title: unescapeHtml(i.snippet.title),
    author: unescapeHtml(i.snippet.channelTitle),
    thumb: i.snippet.thumbnails && i.snippet.thumbnails.default && i.snippet.thumbnails.default.url,
  }));
  return { items, next: j.nextPageToken || null };
}

// ---------- http helpers ----------
function lanUrl() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${PORT}`;
  return `http://localhost:${PORT}`;
}
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (host && !/^(localhost|127\.|\[::1\])/.test(host)) {
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return `${proto}://${host}`;
  }
  return lanUrl();
}
const ipOf = (req) => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const hits = new Map(), bad = new Map();
setInterval(() => { hits.clear(); bad.clear(); }, 60000);
const limited = (req) => { const ip = ipOf(req); const n = (hits.get(ip) || 0) + 1; hits.set(ip, n); return n > 120; };
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isAdmin = (k) => !!ADMIN_KEY && typeof k === 'string' && safeEq(k, ADMIN_KEY);

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const readJson = (req) => new Promise((ok, no) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > 10000) { no(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } });
});
const okCid = (c) => typeof c === 'string' && /^[\w-]{8,64}$/.test(c);
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const countMine = (cid) => state.queue.filter((x) => x.cid === cid).length;

// ---------- api ----------
async function api(req, res, p) {
  if (p === '/api/info') return send(res, 200, { url: baseUrl(req), search: !!YT_KEY, limit: LIMIT, fallback: FALLBACK, maxMin: MAX_MINUTES });
  if (p === '/api/search') {
    if (!YT_KEY) return send(res, 501, { error: 'ยังไม่ได้ตั้ง YOUTUBE_API_KEY' });
    const sp = new URL(req.url, 'http://x').searchParams;
    const q = sp.get('q') || '';
    const page = (sp.get('page') || '').replace(/[^\w-]/g, '').slice(0, 60);
    if (!q.trim()) return send(res, 200, { items: [], next: null });
    try { return send(res, 200, await search(q.slice(0, 100), page)); } catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  if (limited(req)) return send(res, 429, { error: 'ส่งคำสั่งถี่เกินไป รอสักครู่' });
  const b = await readJson(req);
  const cid = b.cid;

  if (p === '/api/ended') {               // reported by the big screen
    if (SCREEN_KEY && b.key !== SCREEN_KEY) return send(res, 403, { error: 'forbidden' });
    if (state.now && state.now.id === b.id) { advance(); broadcast(); }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin') {               // controller (driver/guide)
    const ip = ipOf(req);
    if ((bad.get(ip) || 0) >= 10) return send(res, 429, { error: 'ลองรหัสผิดหลายครั้ง รอสักครู่' });
    if (!isAdmin(b.key)) { bad.set(ip, (bad.get(ip) || 0) + 1); return send(res, 403, { error: 'รหัสผู้คุมไม่ถูกต้อง' }); }
    switch (b.action) {
      case 'check': return send(res, 200, { ok: true });
      case 'skip': if (state.now) { say('ผู้คุมจอข้ามเพลง'); advance(); } break;
      case 'prev': clearVote(); say('ผู้คุมจอย้อนกลับ'); goPrevious(); break;
      case 'remove':
        if (state.now && state.now.id === b.id) { say('ผู้คุมจอข้ามเพลง'); advance(); }
        else state.queue = state.queue.filter((x) => x.id !== b.id);
        reorder(); checkVote(); break;
      case 'lock': state.locked = !!b.value; say(state.locked ? 'ผู้คุมจอปิดรับเพลงชั่วคราว' : 'เปิดรับเพลงแล้ว'); break;
      case 'volume': setVolume(state.volume + (Number(b.value) || 0)); say(`ผู้คุมจอปรับเสียงเป็น ${state.volume}%`); break;
      case 'clear': state.queue = []; say('ผู้คุมจอล้างคิว'); checkVote(); break;
      default: return send(res, 400, { error: 'action' });
    }
    broadcast();
    return send(res, 200, { ok: true });
  }

  if (!okCid(cid)) return send(res, 400, { error: 'bad client id' });

  if (p === '/api/nick') {
    let n = clean(b.nick, 20);
    if (!n) nicks.delete(cid);
    else {
      const taken = (x) => [...clients.values(), ...nicks.keys()].some((c) => c !== cid && alias(c).toLowerCase() === x.toLowerCase());
      let cand = n, i = 2;
      while (taken(cand)) cand = `${n} ${i++}`;
      nicks.set(cid, cand);
    }
    broadcast();
    return send(res, 200, { ok: true, nick: nicks.get(cid) || '' });
  }

  if (p === '/api/say') {                 // short message shown on the big screen
    const text = clean(b.text, 80);
    if (!text) return send(res, 400, { error: 'พิมพ์ข้อความก่อน' });
    const wait = SAY_COOLDOWN_MS - (Date.now() - (lastSay.get(cid) || 0));
    if (wait > 0) return send(res, 429, { error: `ส่งได้อีกครั้งใน ${Math.ceil(wait / 1000)} วินาที` });
    lastSay.set(cid, Date.now());
    state.banner = { seq: ++seq, text, by: alias(cid) };
    broadcast();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/add') {
    if (state.locked) return send(res, 400, { error: 'ผู้คุมจอปิดรับเพลงชั่วคราว' });
    const yt = parseId(b.url || b.yt);
    if (!yt) return send(res, 400, { error: 'ลิงก์ YouTube ไม่ถูกต้อง' });
    const problem = () => {
      if (LIMIT && countMine(cid) >= LIMIT) return `ใส่ได้ไม่เกิน ${LIMIT} เพลงในคิว`;
      if ((state.now && state.now.yt === yt) || state.queue.some((s) => s.yt === yt)) return 'เพลงนี้อยู่ในคิวแล้ว';
      if (RECENT_BLOCK && state.hist.slice(-RECENT_BLOCK).some((s) => s.yt === yt)) return 'เพลงนี้เพิ่งเล่นไป รอสักพักค่อยขอใหม่';
      return '';
    };
    let msg = problem();
    if (msg) return send(res, 400, { error: msg });
    let info;
    try { info = await lookup(yt); } catch (e) { return send(res, 400, { error: e.message || 'ดึงข้อมูลคลิปไม่ได้' }); }
    if (MAX_MINUTES && YT_KEY && info.dur === 0) return send(res, 400, { error: 'ไม่รองรับคลิปนี้ (ไลฟ์สดหรือไม่ทราบความยาว)' });
    if (MAX_MINUTES && info.dur > MAX_MINUTES * 60) return send(res, 400, { error: `คลิปยาวเกิน ${MAX_MINUTES} นาที` });
    if (state.locked) return send(res, 400, { error: 'ผู้คุมจอปิดรับเพลงชั่วคราว' });
    msg = problem();                      // re-check after the await
    if (msg) return send(res, 400, { error: msg });
    const song = { id: ++seq, yt, title: info.title, author: info.author, dur: info.dur, cid };
    if (!state.now) { state.now = song; state.startedAt = Date.now(); lastPlayed.set(cid, ++seq); }
    else { state.queue.push(song); reorder(); }
    broadcast();
    return send(res, 200, { ok: true, position: state.queue.indexOf(song) + 1, song: { yt, title: info.title, author: info.author } });
  }
  if (p === '/api/remove') {
    const before = state.queue.length;
    state.queue = state.queue.filter((x) => !(x.id === b.id && x.cid === cid));
    if (state.queue.length !== before) { reorder(); checkVote(); broadcast(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/vote/start') {
    if (!KIND[b.kind]) return send(res, 400, { error: 'kind' });
    if (!state.now) return send(res, 400, { error: 'ยังไม่มีเพลงที่กำลังเล่น' });
    if (state.vote) return send(res, 409, { error: 'มีการโหวดอยู่แล้ว' });
    if (b.kind === 'volup' && state.volume >= 100) return send(res, 400, { error: 'เสียงสูงสุดแล้ว (100%)' });
    if (b.kind === 'voldown' && state.volume <= 10) return send(res, 400, { error: 'เสียงต่ำสุดแล้ว' });
    state.vote = { kind: b.kind, yes: new Set(), no: new Set(), deadline: Date.now() + VOTE_SECS * 1000 };
    state.vote.timer = setTimeout(timeoutVote, VOTE_SECS * 1000);
    if (voters().has(cid)) state.vote.yes.add(cid);
    checkVote(); broadcast();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/vote/cast') {
    const v = state.vote;
    if (!v) return send(res, 409, { error: 'ไม่มีการโหวด' });
    if (!voters().has(cid)) return send(res, 403, { error: 'คุณไม่มีเพลงในคิว จึงไม่ต้องโหวด' });
    if (v.yes.has(cid) || v.no.has(cid)) return send(res, 409, { error: 'โหวดไปแล้ว' });
    (b.ok ? v.yes : v.no).add(cid);
    checkVote(); broadcast();
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  try {
    if (p === '/events') {
      const cid = new URL(req.url, 'http://x').searchParams.get('cid') || 'screen-' + Math.random().toString(36).slice(2, 10);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      clients.set(res, cid);
      res.write('data: ' + JSON.stringify(snapshot(cid)) + '\n\n');
      broadcast();                                   // online count changed
      req.on('close', () => { clients.delete(res); broadcast(); });
      return;
    }
    if (p.startsWith('/api/')) return await api(req, res, p);
    if (p === '/screen' && SCREEN_KEY && new URL(req.url, 'http://x').searchParams.get('key') !== SCREEN_KEY) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('ต้องเปิดจอรถด้วย /screen?key=รหัสลับ');
    }
    const file = p === '/' ? 'phone.html' : p === '/screen' ? 'screen.html' : p.slice(1);
    const full = path.join(PUBLIC, file);
    if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: 'server error' }); else res.end();
  }
});

process.on('SIGTERM', () => { storeSave(dump()).finally(() => process.exit(0)); });
process.on('SIGINT', () => { storeSave(dump()).finally(() => process.exit(0)); });

(async () => {
  restore(await storeLoad());
  server.listen(PORT, () => {
    console.log(`Screen (open on the bus display): http://localhost:${PORT}/screen`);
    console.log(`Passengers scan QR -> ${lanUrl()}/  (when hosted online, the QR uses the site's own address)`);
    if (SCREEN_KEY) console.log('SCREEN_KEY is set: open /screen?key=<your key>');
    console.log(ADMIN_KEY ? 'Controller mode: open the phone page with /?admin=<ADMIN_KEY or SCREEN_KEY>' : 'Controller mode: OFF (set ADMIN_KEY or SCREEN_KEY)');
    console.log(YT_KEY ? 'YouTube search + durations: ON' : 'YouTube search: OFF (set YOUTUBE_API_KEY); paste-link works, clip length limit needs the key');
    console.log(FALLBACK ? 'Fallback playlist: ' + FALLBACK : 'Fallback playlist: none (set FALLBACK_PLAYLIST)');
    console.log(UP_URL ? 'State saved to Upstash Redis' : 'State saved to ' + FILE);
    if (state.now || state.queue.length) console.log(`Restored queue: now=${state.now ? state.now.title : '-'}, queued=${state.queue.length}`);
  });
})();
