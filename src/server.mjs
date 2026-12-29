import http from 'node:http';
import { promises as fs } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getSetting, setSetting, allSettings } from './db.mjs';
import { runScan, isScanning } from './scanner.mjs';
import { ffprobeAvailable } from './meta.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dir, '..', 'web');
const PORT = Number(process.env.PORT || 10530);
const HOST_LIB = (process.env.KY_HOST_LIB || '').trim();
const CFG_DIR = (process.env.KY_CFG_DIR || '/app/cfg').trim();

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

route('GET', /^\/api\/health$/, async (req, res) => sendJSON(res, 200, { code: 0, message: 'ok', data: { status: 'ok', scanning: isScanning(), ffprobe: await ffprobeAvailable() } }));

route('GET', /^\/api\/settings$/, async (req, res) => {
  const data = allSettings();
  data.host_lib = HOST_LIB;
  data.container_lib = (process.env.KY_DEFAULT_LIB || '').trim();
  data.track_count = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='active'").get().c;
  data.missing_count = db.prepare("SELECT COUNT(*) c FROM tracks WHERE status='missing'").get().c;
  sendJSON(res, 200, { code: 0, message: 'ok', data });
});

route('PUT', /^\/api\/settings$/, async (req, res, body) => {
  for (const [k, v] of Object.entries(body)) setSetting(k, v);
 sendJSON(res, 200, { code: 0, message: 'ok', data: allSettings() });
});

route('GET', /^\/api\/app-dir$/, async (req, res) => {
  let override = '';
  try { override = (await fs.readFile(`${CFG_DIR}/audio_dir`, 'utf8')).trim(); } catch { /* 未设置 */ }
  sendJSON(res, 200, { code: 0, data: { host_lib: HOST_LIB, container_lib: (process.env.KY_DEFAULT_LIB || '').trim(), override } });
});

route('POST', /^\/api\/app-dir$/, async (req, res, body) => {
  const p = String((body && body.host_path) || '').trim().replace(/\/+$/, '');
  if (!/^\/vol[0-9]+\/1000\/[^\/]/.test(p)) {
    return sendJSON(res, 400, { code: 400, message: '请填存储空间下的绝对路径，例如 /vol1/1000/AudioBook' });
  }
  try {
    await fs.mkdir(CFG_DIR, { recursive: true });
    await fs.writeFile(`${CFG_DIR}/audio_dir`, p + '\n');
  } catch (e) {
    return sendJSON(res, 500, { code: 500, message: '写入失败：' + e.message });
  }
  sendJSON(res, 200, { code: 0, message: 'ok', data: { override: p, need_restart: true } });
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

route('GET', /^\/api\/tracks\/(\d+)\/stream$/, async (req, res, body, m) => {
  const track = db.prepare('SELECT * FROM tracks WHERE id=?').get(Number(m[1]));
  if (!track) return sendJSON(res, 404, { code: 404, message: 'track not found' });
  let st;
  try { st = await fs.stat(track.path); } catch { return sendJSON(res, 404, { code: 404, message: 'file missing' }); }

  const type = MIME[track.ext] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const mm = /bytes=(\d*)-(\d*)/.exec(range);
    let start = mm[1] ? Number(mm[1]) : 0;
    let end = mm[2] ? Number(mm[2]) : st.size - 1;
    if (isNaN(start)) start = 0;
    if (isNaN(end) || end >= st.size) end = st.size - 1;
    if (start > end) { res.writeHead(416); return res.end(); }
    const chunk = Buffer.alloc(end - start + 1);
    const fd = await fs.open(track.path, 'r');
    const { bytesRead } = await fd.read(chunk, 0, chunk.length, start);
    await fd.close();
    const body = bytesRead < chunk.length ? chunk.subarray(0, bytesRead) : chunk;
    res.writeHead(206, {
      'Content-Type': type, 'Content-Length': body.length,
      'Content-Range': `bytes ${start}-${start + bytesRead - 1}/${st.size}`, 'Accept-Ranges': 'bytes'
    });
    return res.end(body);
  }
  const data = await fs.readFile(track.path);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
  res.end(data);
});

// ---------- 静态前端 ----------
async function serveStatic(req, res) {
  let p = req.url.split('?')[0];
  if (p === '/') p = '/index.html';
  const file = join(WEB_DIR, p);
  try {
    let data = await fs.readFile(file);
    const ext = extname(file).slice(1);
    if (ext === 'html') {
      let ov = '';
      try { ov = (await fs.readFile(`${CFG_DIR}/audio_dir`, 'utf8')).trim(); } catch { /* 未设置 */ }
      const hostPath = ov || HOST_LIB || '';
      const hint = hostPath.replace(/^\/vol[0-9]+\/1000\//, '我的文件/');
      data = Buffer.from(String(data)
        .split('__KY_DIR__').join(hostPath)
        .split('__KY_HINT__').join(hint)
        .split('__KY_BASE__').join((process.env.KY_BASE || '').trim()), 'utf8');
    }
    const mime = ext === 'html' ? 'text/html; charset=utf-8' : ext === 'js' ? 'text/javascript' : 'text/plain';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

/* 网关模式：/app/<appname>/ 前缀由前端带上来，服务端这里剥掉，路由仍按 /api/* 匹配 */
const BASE_PREFIX = (process.env.KY_BASE || '').replace(/\/+$/, '');

async function handleRequest(req, res) {
  try {
    if (BASE_PREFIX && (req.url === BASE_PREFIX || req.url.startsWith(BASE_PREFIX + '/'))) {
      req.url = req.url.slice(BASE_PREFIX.length) || '/';
    }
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
}

/* 打包版引导：KY_DEFAULT_LIB 指定的目录在库表为空时自动建库；KY_AUTO_SCAN=1 时启动后自动增量扫描 */
const DEFAULT_LIB = (process.env.KY_DEFAULT_LIB || '').trim();
const AUTO_SCAN = String(process.env.KY_AUTO_SCAN || '') === '1';

async function bootstrap() {
  try {
    if (DEFAULT_LIB) {
      const empty = (db.prepare('SELECT COUNT(*) AS c FROM libraries').get()?.c || 0) === 0;
      const st = await fs.stat(DEFAULT_LIB).catch(() => null);
      if (empty && st && st.isDirectory()) {
        db.prepare(`INSERT INTO libraries(name, root_path, allowed_ext, excluded, skip_start_sec, skip_end_sec)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run('有声书', DEFAULT_LIB, 'mp3,flac,ogg,m4a,wav,opus,aac,ape,wma', '[]', 0, 0);
        console.log(`[bootstrap] 已创建默认书库：${DEFAULT_LIB}`);
      }
    }
    if (AUTO_SCAN) {
      const libs = db.prepare('SELECT id FROM libraries WHERE enabled=1').all();
      if (libs.length && !isScanning()) {
        runScan({ mode: 'incremental', libraryIds: libs.map((l) => l.id), triggeredBy: 'boot' })
          .then((r) => console.log('[bootstrap] 自动扫描完成：', JSON.stringify(r).slice(0, 200)))
          .catch((e) => console.log('[bootstrap] 自动扫描失败：', e.message));
      }
    }
  } catch (e) {
    console.log('[bootstrap] 跳过：', e.message);
  }
}

const server = http.createServer(handleRequest);

let booted = false;
function onListening(where) {
  console.log(`kaiyuan-audiobooks listening on ${where}`);
  if (booted) return;
  booted = true;
  bootstrap();
}

/* 同时对外提供两条通道：TCP 端口（默认 10530）与可选 unix socket（飞牛网关模式） */
const SOCKET = (process.env.KY_SOCKET || '').trim();
if (SOCKET) {
  (async () => {
    try { await fs.rm(SOCKET, { force: true }); } catch { /* 旧 socket 残留 */ }
    const sockServer = http.createServer(handleRequest);
    sockServer.on('error', (e) => console.log(`[socket] ${e.message}`));
    sockServer.listen(SOCKET, async () => {
      try { await fs.chmod(SOCKET, 0o666); } catch { /* 忽略 */ }
      onListening(`unix:${SOCKET}`);
    });
  })();
}

server.listen(PORT, () => onListening(`:${PORT}`));
