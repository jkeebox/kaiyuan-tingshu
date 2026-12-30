import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getSetting, setSetting, allSettings } from './db.mjs';
import { runScan, isScanning } from './scanner.mjs';
import { ffprobeAvailable } from './meta.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dir, '..', 'web');
const PORT = Number(process.env.PORT || 10530);
// 响度标准化副本根目录（与媒体库同构，缺文件自动回落原始音源）
const NORM_ROOT = process.env.NORM_ROOT || '/media/audiobook-norm';

const MIME = {
  mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
  wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', ape: 'audio/ape', wma: 'audio/x-ms-wma'
};

function sendJSON(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid request')); }
    });
    req.on('error', reject);
  });
}

function libraryWithCounts() {
  const rows = db.prepare(`SELECT l.*,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id) AS total,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='active') AS active,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='missing') AS missing
    FROM libraries l ORDER BY l.sort_order, l.id`).all();
  return rows.map((r) => ({
    id: r.id, name: r.name, root_path: r.root_path, enabled: r.enabled,
    allowed_ext: r.allowed_ext, excluded: safeJson(r.excluded, []),
    skip_start_sec: r.skip_start_sec || 0, skip_end_sec: r.skip_end_sec || 0,
    total: r.total, active: r.active, missing: r.missing
  }));
}

function safeJson(s, dflt) { try { return JSON.parse(s); } catch { return dflt; } }

// ---------- 路由 ----------
const routes = [];
function route(method, pattern, handler) { routes.push({ method, pattern, handler }); }

route('GET', /^\/api\/health$/, async (req, res) => sendJSON(res, 200, { code: 0, message: 'ok', data: { status: 'ok', scanning: isScanning(), ffprobe: await ffprobeAvailable(), norm_root: NORM_ROOT } }));

route('GET', /^\/api\/settings$/, async (req, res) => {
  const data = allSettings();
  data.track_count = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='active'").get().c;
  data.missing_count = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='missing'").get().c;
  sendJSON(res, 200, { code: 0, message: 'ok', data });
});

route('PUT', /^\/api\/settings$/, async (req, res, body) => {
  for (const [k, v] of Object.entries(body)) setSetting(k, v);
 sendJSON(res, 200, { code: 0, message: 'ok', data: allSettings() });
});

route('GET', /^\/api\/libraries$/, async (req, res) => sendJSON(res, 200, { code: 0, data: { items: libraryWithCounts() } }));

route('POST', /^\/api\/libraries$/, async (req, res, body) => {
  if (!body.name || !body.root_path) return sendJSON(res, 400, { code: 400, message: 'name 和 root_path 必填' });
  try {
    const r = db.prepare(`INSERT INTO libraries(name, root_path, allowed_ext, excluded, skip_start_sec, skip_end_sec)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(body.name, body.root_path,
        body.allowed_ext || 'mp3,flac,ogg,m4a,wav,opus,aac,ape,wma',
        JSON.stringify(body.excluded || []),
        Math.max(0, Number(body.skip_start_sec || 0)), Math.max(0, Number(body.skip_end_sec || 0)));
    sendJSON(res, 200, { code: 0, data: { id: Number(r.lastInsertRowid) } });
  } catch (e) { sendJSON(res, 400, { code: 400, message: e.message }); }
});

route('PUT', /^\/api\/libraries\/(\d+)$/, async (req, res, body, m) => {
  const id = Number(m[1]);
  const cur = db.prepare('SELECT * FROM libraries WHERE id=?').get(id);
  if (!cur) return sendJSON(res, 404, { code: 404, message: 'not found' });
  const startSec = body.skip_start_sec === undefined ? (cur.skip_start_sec || 0) : Math.max(0, Number(body.skip_start_sec || 0));
  const endSec = body.skip_end_sec === undefined ? (cur.skip_end_sec || 0) : Math.max(0, Number(body.skip_end_sec || 0));
  db.prepare(`UPDATE libraries SET name=?, root_path=?, enabled=?, allowed_ext=?, excluded=?,
      skip_start_sec=?, skip_end_sec=?, updated_at=datetime('now') WHERE id=?`)
    .run(body.name || cur.name, body.root_path || cur.root_path,
      body.enabled === undefined ? cur.enabled : (body.enabled ? 1 : 0),
 body.allowed_ext || cur.allowed_ext, JSON.stringify(body.excluded || safeJson(cur.excluded, [])),
 startSec, endSec, id);
  sendJSON(res, 200, { code: 0 });
});

route('DELETE', /^\/api\/libraries\/(\d+)$/, async (req, res, body, m) => {
  db.prepare('DELETE FROM libraries WHERE id=?').run(Number(m[1]));
  sendJSON(res, 200, { code: 0 });
});

route('GET', /^\/api\/tracks$/, async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const page = Math.max(1, Number(u.searchParams.get('page') || 1));
  const pageSize = Math.max(1, Number(u.searchParams.get('page_size') || getSetting('page_size') || 50));
  const status = u.searchParams.get('status') || 'active';
  const libraryId = u.searchParams.get('library_id');
  const q = u.searchParams.get('q') || '';
  const sort = u.searchParams.get('sort') || getSetting('default_sort') || 'file_name';

  const where = ["t.status = ?"];
  const args = [status];
  if (libraryId) { where.push('t.library_id = ?'); args.push(libraryId); }
  if (q) { where.push('(t.file_name LIKE ? OR t.title LIKE ? OR t.artist LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const order = sort === 'duration' ? 't.duration_ms' : 't.file_name';

  const total = db.prepare(`SELECT COUNT(*) c FROM tracks t WHERE ${where.join(' AND ')}`).get(...args).c;
  const offsetParam = u.searchParams.get('offset');
  const offset = offsetParam != null && offsetParam !== ''
    ? Math.max(0, Number(offsetParam) || 0)
    : (page - 1) * pageSize;
  const rows = db.prepare(`SELECT t.id, t.library_id, t.file_name, t.title, t.artist, t.album, t.duration_ms,
      t.status, t.ext,
      COALESCE(NULLIF(t.skip_start_sec, 0), l.skip_start_sec, 0) AS skip_start_sec,
      COALESCE(NULLIF(t.skip_end_sec, 0), l.skip_end_sec, 0) AS skip_end_sec
    FROM tracks t LEFT JOIN libraries l ON l.id = t.library_id
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...args, pageSize, offset);
  sendJSON(res, 200, { code: 0, data: { items: rows, total, page, page_size: pageSize, offset } });
});

// 以某集为中心取邻近剧集（含它在全库有效曲目中的序号），供选集抽屉与跨页上一集/下一集使用
route('GET', /^\/api\/tracks\/window$/, async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const span = Math.min(40, Math.max(0, Number(u.searchParams.get('span') || 10) || 0));
  const total = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='active'").get().c;
  if (!total) return sendJSON(res, 200, { code: 0, data: { items: [], index: 0, first: 0, total: 0 } });
  let index = null;
  const id = Number(u.searchParams.get('id') || 0);
  if (id) {
    const row = db.prepare('SELECT file_name FROM tracks WHERE id=?').get(id);
    if (row) index = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='active' AND file_name < ?").get(row.file_name).c;
  }
  if (index == null) {
    const around = Number(u.searchParams.get('around') || 0) || 0;
    index = Math.max(0, Math.min(total - 1, Math.floor(around)));
  }
  const before = Math.min(span, index);
  const after = Math.min(span, Math.max(0, total - index - 1));
  const rows = db.prepare(`SELECT t.id, t.library_id, t.file_name, t.title, t.artist, t.album, t.duration_ms,
      t.status, t.ext,
      COALESCE(NULLIF(t.skip_start_sec, 0), l.skip_start_sec, 0) AS skip_start_sec,
      COALESCE(NULLIF(t.skip_end_sec, 0), l.skip_end_sec, 0) AS skip_end_sec
    FROM tracks t LEFT JOIN libraries l ON l.id = t.library_id
    WHERE t.status='active' ORDER BY t.file_name LIMIT ? OFFSET ?`)
    .all(before + after + 1, index - before);
  sendJSON(res, 200, { code: 0, data: { items: rows, index, first: index - before, total } });
});

route('GET', /^\/api\/tracks\/(\d+)$/, async (req, res, body, m) => {
  const track = db.prepare(`SELECT t.id, t.library_id, t.file_name, t.title, t.artist, t.album,
      t.duration_ms, t.status, t.ext, t.path,
      COALESCE(NULLIF(t.skip_start_sec, 0), l.skip_start_sec, 0) AS skip_start_sec,
      COALESCE(NULLIF(t.skip_end_sec, 0), l.skip_end_sec, 0) AS skip_end_sec
    FROM tracks t LEFT JOIN libraries l ON l.id = t.library_id WHERE t.id=?`).get(Number(m[1]));
  if (!track) return sendJSON(res, 404, { code: 404, message: 'track not found' });
  sendJSON(res, 200, { code: 0, data: track });
});

route('PUT', /^\/api\/tracks\/(\d+)\/skip$/, async (req, res, body, m) => {
  const id = Number(m[1]);
  const cur = db.prepare('SELECT id FROM tracks WHERE id=?').get(id);
  if (!cur) return sendJSON(res, 404, { code: 404, message: 'track not found' });
  const startSec = Math.max(0, Number(body.skip_start_sec || 0));
  const endSec = Math.max(0, Number(body.skip_end_sec || 0));
  db.prepare(`UPDATE tracks SET skip_start_sec=?, skip_end_sec=?, updated_at=datetime('now') WHERE id=?`)
    .run(startSec, endSec, id);
  sendJSON(res, 200, { code: 0, data: { id, skip_start_sec: startSec, skip_end_sec: endSec } });
});

route('GET', /^\/api\/play-state$/, async (req, res) => {
  const trackId = Number(getSetting('last_track_id') || 0);
  const positionMs = Number(getSetting('last_position_ms') || 0);
  let track = null;
  if (trackId) {
    const row = db.prepare(`SELECT t.id, t.library_id, t.file_name, t.title, t.artist, t.duration_ms,
        t.status, t.ext,
        COALESCE(NULLIF(t.skip_start_sec, 0), l.skip_start_sec, 0) AS skip_start_sec,
        COALESCE(NULLIF(t.skip_end_sec, 0), l.skip_end_sec, 0) AS skip_end_sec
      FROM tracks t LEFT JOIN libraries l ON l.id = t.library_id WHERE t.id=?`).get(trackId);
    if (row && row.status === 'active') track = row;
  }
  sendJSON(res, 200, { code: 0, data: { track_id: track ? track.id : 0, position_ms: track ? positionMs : 0, track } });
});

route('PUT', /^\/api\/play-state$/, async (req, res, body) => {
  const trackId = Number(body.track_id || 0);
  const positionMs = Math.max(0, Number(body.position_ms || 0));
  if (trackId) {
    const track = db.prepare('SELECT id FROM tracks WHERE id=?').get(trackId);
    if (!track) return sendJSON(res, 404, { code: 404, message: 'track not found' });
  }
  setSetting('last_track_id', trackId);
  setSetting('last_position_ms', positionMs);
  sendJSON(res, 200, { code: 0, data: { track_id: trackId, position_ms: positionMs } });
});

// 前端诊断上报：异常/心跳写本地 diag.log，供事后回溯手机现场；任何失败都不影响播放
const DIAG_LOG = join(__dir, '..', 'data', 'diag.log');
route('POST', /^\/api\/diag$/, async (req, res, body) => {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...body });
    const st = await fs.stat(DIAG_LOG).catch(() => null);
    if (st && st.size > 1024 * 1024) await fs.writeFile(DIAG_LOG, line + '\n');
    else await fs.appendFile(DIAG_LOG, line + '\n');
  } catch { /* 诊断通道失败静默 */ }
  sendJSON(res, 200, { code: 0 });
});

route('POST', /^\/api\/scan$/, async (req, res, body) => {
  if (isScanning()) return sendJSON(res, 409, { code: 409, message: 'scan already in progress' });
  try {
    const MODES = ['incremental', 'verify', 'full', 'meta', 'clean'];
    const mode = MODES.includes(body.mode) ? body.mode : 'incremental';
    const result = await runScan({ mode, libraryIds: body.library_ids || [], triggeredBy: 'manual' });
    sendJSON(res, 200, { code: 0, data: result });
  } catch (e) { sendJSON(res, 500, { code: 500, message: e.message }); }
});

route('GET', /^\/api\/scan\/jobs$/, async (req, res) => {
  const rows = db.prepare('SELECT * FROM scan_jobs ORDER BY id DESC LIMIT 50').all();
 sendJSON(res, 200, { code: 0, data: { items: rows } });
});

route('GET', /^\/api\/scan\/jobs\/(\d+)$/, async (req, res, body, m) => {
  const job = db.prepare('SELECT * FROM scan_jobs WHERE id=?').get(Number(m[1]));
  if (!job) return sendJSON(res, 404, { code: 404, message: 'not found' });
  const events = db.prepare('SELECT * FROM scan_events WHERE job_id=? ORDER BY id').all(job.id);
  sendJSON(res, 200, { code: 0, data: { job, events } });
});

// 媒体库内的相对路径 → 标准化副本路径（统一转成 .mp3）
function normPathFor(track) {
  try {
    const lib = db.prepare('SELECT root_path FROM libraries WHERE id=?').get(track.library_id);
    if (!lib || !lib.root_path) return null;
    let rel = String(track.path || '');
    if (!rel.startsWith(lib.root_path)) return null;
    rel = rel.slice(lib.root_path.length).replace(/^[/\\]+/, '');
    rel = rel.replace(/\.[^./\\]+$/, '') + '.mp3';
    return join(NORM_ROOT, rel);
  } catch { return null; }
}

route('GET', /^\/api\/tracks\/(\d+)\/stream$/, async (req, res, body, m) => {
  const track = db.prepare('SELECT * FROM tracks WHERE id=?').get(Number(m[1]));
  if (!track) return sendJSON(res, 404, { code: 404, message: 'track not found' });

  // 默认给响度标准化副本（-16 LUFS），?v=orig 强制原始音源
  let filePath = track.path;
  let type = MIME[track.ext] || 'application/octet-stream';
  let variant = 'orig';
  if (!/[?&]v=orig(&|$)/.test(req.url)) {
    const cand = normPathFor(track);
    if (cand) {
      try {
        const cst = await fs.stat(cand);
        if (cst.size > 0) { filePath = cand; type = 'audio/mpeg'; variant = 'norm'; } 
      } catch {}
    }
  }

  let st;
  try { st = await fs.stat(filePath); } catch { return sendJSON(res, 404, { code: 404, message: 'file missing' }); }

  const total = st.size;
  // 真流式：用 createReadStream 边读边发，避免整曲 Buffer 分配与首字节被整文件读盘阻塞
  let start = 0, end = total - 1, code = 200;
  const range = req.headers.range;
  if (range) {
    const mm = /bytes=(\d*)-(\d*)/.exec(range);
    if (mm) {
      if (mm[1]) {
        start = Number(mm[1]);
        if (mm[2]) end = Number(mm[2]);
      } else if (mm[2]) {
        // 后缀范围：bytes=-N 表示最后 N 字节
        start = Math.max(0, total - Number(mm[2]));
        end = total - 1;
      }
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' });
        return res.end();
      }
      code = 206;
    }
  }
  if (total === 0) { res.writeHead(200, { 'Content-Type': type, 'Content-Length': 0 }); return res.end(); }

  const headers = {
    'Content-Type': type,
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=0',
    'X-Audio-Variant': variant
  };
  if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(code, headers);
  const stream = createReadStream(filePath, { start, end });
  stream.on('error', () => { try { res.destroy(); } catch {} });
  res.on('close', () => { try { stream.destroy(); } catch {} });
  stream.pipe(res);
});

// ---------- 静态前端 ----------
// 版本探针：取 index.html 的 mtime 当 build 号，前端发现变化就自动重载，避免"改了却一直是旧脚本"
const WEB_INDEX = join(WEB_DIR, 'index.html');
let verCache = { at: 0, build: '' };
async function webBuild() {
  const now = Date.now();
  if (verCache.build && now - verCache.at < 3000) return verCache.build;
  try { const st = await fs.stat(WEB_INDEX); verCache = { at: now, build: String(Math.round(st.mtimeMs)) }; }
  catch { verCache = { at: now, build: '0' }; }
  return verCache.build;
}
route('GET', /^\/api\/ver$/, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  sendJSON(res, 200, { code: 0, data: { build: await webBuild() } });
});

async function serveStatic(req, res) {
  let p = req.url.split('?')[0];
  if (p === '/') p = '/index.html';
  const file = join(WEB_DIR, p);
  try {
    const data = await fs.readFile(file);
    const ext = extname(file).slice(1);
    const mime = ext === 'html' ? 'text/html; charset=utf-8' : ext === 'js' ? 'text/javascript' : 'text/plain';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // 兼容飞牛网关前缀 /app/<name>/...，剥掉前缀后按原有路由处理
    const _pm = req.url.match(/^\/app\/[^\/]+(\/.*)?$/);
    if (_pm) req.url = _pm[1] || '/';
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(u.pathname);
        if (m) { const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {}; return r.handler(req, res, body, m); }
      }
      return sendJSON(res, 404, { code: 404, message: 'no such api' });
    }
    await serveStatic(req, res);
  } catch (e) {
    sendJSON(res, 500, { code: 500, message: e.message });
  }
});

server.listen(PORT, () => console.log(`kaiyuan-audiobooks listening on :${PORT}`));
