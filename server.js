// Bus song queue server. Zero dependencies, needs Node 18+.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const YT_KEY = process.env.YOUTUBE_API_KEY || '';   // optional: enables in-app search
const LIMIT = 0;            // songs per passenger in the queue (0 = no limit)
const FAIR_ROUNDS = 3;      // each person's first N songs are interleaved fairly; their extra songs go to the back
const VOTE_SECS = 20;       // time to vote
const PREV_RESTART_MS = 3000;
const PUBLIC = path.join(__dirname, 'public');
const SCREEN_KEY = process.env.SCREEN_KEY || '';   // set when hosted publicly: only the bus screen may advance songs

// ---------- state ----------
let seq = 0;
const state = {
  now: null,        // {id, yt, title, author, cid}
  queue: [],
  hist: [],
  startedAt: 0,
  restartSeq: 0,
  vote: null,       // {kind, yes:Set, no:Set, deadline, timer}
  msg: { seq: 0, text: '' },
};
const aliases = new Map();            // cid -> "ผู้โดยสาร N"
const clients = new Map();            // res -> cid
const alias = (cid) => {
  if (!aliases.has(cid)) aliases.set(cid, 'ผู้โดยสาร ' + (aliases.size + 1));
  return aliases.get(cid);
};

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

function clearVote() {
  if (state.vote) clearTimeout(state.vote.timer);
  state.vote = null;
}

// Fair ordering: take turns between people (round 1 = everyone's next song, round 2 = ...),
// whoever played most recently goes last within a round, and songs beyond FAIR_ROUNDS per person go after all fair ones.
const lastPlayed = new Map();   // cid -> seq when their song last started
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
    state.restartSeq++;                       // screen seeks back to 0:00
    state.startedAt = Date.now();
  } else {
    state.now.pin = true;                  // keep it first in the queue
    state.queue.unshift(state.now);
    state.now = state.hist.pop();
    state.startedAt = Date.now();
  }
}

const KIND = { skip: 'ข้ามเพลง', prev: 'ย้อนกลับ' };

function finishVote(text) { clearVote(); say(text); }
function applyVote() {
  const kind = state.vote.kind;
  clearVote();
  say('เสียงข้างมากเห็นด้วย: ' + KIND[kind]);
  if (kind === 'skip') advance(); else goPrevious();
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
function out(song) {
  return song && { id: song.id, yt: song.yt, title: song.title, author: song.author, by: alias(song.cid) };
}
function snapshot(cid) {
  const v = state.vote;
  const vs = [...voters()];
  return {
    me: alias(cid),
    now: out(state.now),
    queue: state.queue.map(out),
    restartSeq: state.restartSeq,
    online: new Set(clients.values()).size,
    limit: LIMIT,
    msg: state.msg,
    vote: v && {
      kind: v.kind,
      deadline: v.deadline,
      ...tally(),
      voters: vs.map((c) => ({ name: alias(c), you: c === cid, vote: v.yes.has(c) ? 'yes' : v.no.has(c) ? 'no' : null })),
    },
  };
}
function broadcast() {
  for (const [res, cid] of clients) res.write('data: ' + JSON.stringify(snapshot(cid)) + '\n\n');
}
setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 20000);

// ---------- youtube helpers ----------
const YT_ID = /(?:youtu\.be\/|[?&]v=|shorts\/|embed\/|live\/)([\w-]{11})|^([\w-]{11})$/;
const parseId = (s) => { const m = String(s || '').trim().match(YT_ID); return m && (m[1] || m[2]); };
const unescapeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function lookup(yt) {
  const url = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + yt);
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('หาคลิปนี้ไม่เจอ หรือเจ้าของไม่อนุญาตให้ฝังเล่น');
  const j = await r.json();
  return { title: j.title, author: j.author_name };
}
const searchCache = new Map();   // saves YouTube API quota: same query within 1h is free
async function search(q) {
  const key = q.trim().toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 3600000) return hit.v;
  const v = await searchApi(q);
  searchCache.set(key, { t: Date.now(), v });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
  return v;
}
async function searchApi(q) {
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.search = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '8', q, key: YT_KEY });
  const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    const reason = e.error && e.error.errors && e.error.errors[0] && e.error.errors[0].reason;
    if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded') throw new Error('โควตาค้นหาของวันนี้หมดแล้ว วางลิงก์ YouTube แทนได้');
    throw new Error('ค้นหาไม่สำเร็จ (ตรวจ YOUTUBE_API_KEY)');
  }
  const j = await r.json();
  return (j.items || []).map((i) => ({
    yt: i.id.videoId,
    title: unescapeHtml(i.snippet.title),
    author: unescapeHtml(i.snippet.channelTitle),
    thumb: i.snippet.thumbnails && i.snippet.thumbnails.default && i.snippet.thumbnails.default.url,
  }));
}

// ---------- http ----------
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (host && !/^(localhost|127\.|\[::1\])/.test(host)) {
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return `${proto}://${host}`;
  }
  return lanUrl();
}
// simple per-IP rate limit for POSTs
const hits = new Map();
setInterval(() => hits.clear(), 60000);
function limited(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const n = (hits.get(ip) || 0) + 1; hits.set(ip, n);
  return n > 120;
}
function lanUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${PORT}`;
  return `http://localhost:${PORT}`;
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const readJson = (req) => new Promise((ok, no) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > 10000) { no(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } });
});
const okCid = (c) => typeof c === 'string' && /^[\w-]{8,64}$/.test(c);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

async function api(req, res, p) {
  if (p === '/api/info') return send(res, 200, { url: baseUrl(req), search: !!YT_KEY, limit: LIMIT });
  if (p === '/api/search') {
    if (!YT_KEY) return send(res, 501, { error: 'ยังไม่ได้ตั้ง YOUTUBE_API_KEY' });
    const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
    if (!q.trim()) return send(res, 200, []);
    try { return send(res, 200, await search(q.slice(0, 100))); } catch (e) { return send(res, 502, { error: e.message }); }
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
  if (!okCid(cid)) return send(res, 400, { error: 'bad client id' });

  if (p === '/api/add') {
    const yt = parseId(b.url || b.yt);
    if (!yt) return send(res, 400, { error: 'ลิงก์ YouTube ไม่ถูกต้อง' });
    const mine = state.queue.filter((x) => x.cid === cid).length;
    if (LIMIT && mine >= LIMIT) return send(res, 400, { error: `ใส่ได้ไม่เกิน ${LIMIT} เพลงในคิว` });
    let info;
    try { info = await lookup(yt); } catch (e) { return send(res, 400, { error: e.message || 'ดึงข้อมูลคลิปไม่ได้' }); }
    // re-check after the await
    if (LIMIT && state.queue.filter((x) => x.cid === cid).length >= LIMIT) return send(res, 400, { error: `ใส่ได้ไม่เกิน ${LIMIT} เพลงในคิว` });
    const song = { id: ++seq, yt, title: info.title, author: info.author, cid };
    if (!state.now) { state.now = song; state.startedAt = Date.now(); lastPlayed.set(cid, ++seq); } else { state.queue.push(song); reorder(); }
    broadcast();
    return send(res, 200, { ok: true, position: state.queue.indexOf(song) + 1 });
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

http.createServer(async (req, res) => {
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
}).listen(PORT, () => {
  console.log(`Screen (open on the bus display): http://localhost:${PORT}/screen`);
  console.log(`Passengers scan QR -> ${lanUrl()}/  (when hosted online, the QR uses the site's own address)`);
  if (SCREEN_KEY) console.log('SCREEN_KEY is set: open /screen?key=<your key>');
  console.log(YT_KEY ? 'YouTube search: ON' : 'YouTube search: OFF (set YOUTUBE_API_KEY to enable); paste-link works');
});
