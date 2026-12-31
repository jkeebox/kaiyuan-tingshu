import http from 'node:http';
import { promises as fs } from 'node:fs';
import { join, dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrypt, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { db, getSetting, setSetting, allSettings } from './db.mjs';
import { runScan, isScanning } from './scanner.mjs';
import { ffprobeAvailable } from './meta.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dir, '..', 'web');
const PORT = Number(process.env.PORT || 10530);
const HOST_LIB = (process.env.KY_HOST_LIB || '').trim();
const CN_LIB = (process.env.KY_DEFAULT_LIB || '').trim();
/* 展示用：容器内默认库路径映射回宿主可见路径 */
function hostOf(p) { const v = String(p || ''); if (CN_LIB && v === CN_LIB && HOST_LIB) return HOST_LIB; return v; }
const CFG_DIR = (process.env.KY_CFG_DIR || '/app/cfg').trim();
/* 响度标准化副本目录（可选）：空 = 全部按原始音源播 */
const NORM_ROOT = (process.env.KY_NORM_ROOT || '').trim();
/* 版本号：界面里不再写死，统一取 package.json（打包版由 manifest 同步升级） */
let PKG_VERSION = '';
try { PKG_VERSION = String(JSON.parse(await fs.readFile(join(__dir, '..', 'package.json'), 'utf8')).version || ''); } catch { PKG_VERSION = ''; }

const MIME = {
  mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
  wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', ape: 'audio/ape', wma: 'audio/x-ms-wma'
};

function sendJSON(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff'
  });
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

/* ---------------- 访问鉴权（v1.0.8） ----------------
 * 目的：所有可达接口都必须有身份边界，匿名请求既不能读曲目/音频，也不能改配置、建库、改目录。
 * 做法：首次打开由用户设置访问密码（scrypt 存 CFG_DIR/auth.json），登录后签发 HMAC 签名、
 *       HttpOnly 的会话 Cookie；除 health / auth 三个入口外，所有 /api/* 与前端页面都要登录。
 */
const AUTH_FILE = join(CFG_DIR, 'auth.json');
let AUTH = null;

async function loadAuth() {
  try {
    const o = JSON.parse(await fs.readFile(AUTH_FILE, 'utf8'));
    if (o && o.salt && o.hash && o.secret) AUTH = o;
  } catch { AUTH = null; }
  return AUTH;
}

function scryptHash(password, saltHex) {
  return new Promise((resolve, reject) => {
    scrypt(password, Buffer.from(saltHex, 'hex'), 32, (err, dk) => err ? reject(err) : resolve(dk.toString('hex')));
  });
}

async function saveAuth(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await scryptHash(password, salt);
  AUTH = { v: 1, salt, hash, secret: randomBytes(32).toString('hex'), createdAt: new Date().toISOString() };
  await fs.mkdir(CFG_DIR, { recursive: true });
  await fs.writeFile(AUTH_FILE, JSON.stringify(AUTH), { mode: 0o600 });
  try { await fs.chmod(AUTH_FILE, 0o600); } catch { /* 忽略 */ }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function signSess(exp) {
  const p = String(exp);
  const mac = createHmac('sha256', Buffer.from(AUTH.secret, 'hex')).update(p).digest('hex');
  return p + '.' + mac;
}

function isAuthed(req) {
  if (!AUTH) return false;
  const raw = parseCookies(req).ky_sess || '';
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expStr = raw.slice(0, dot);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = createHmac('sha256', Buffer.from(AUTH.secret, 'hex')).update(expStr).digest('hex');
  const got = raw.slice(dot + 1);
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(want, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

const COOKIE_ATTRS = '; Path=/; HttpOnly; SameSite=Lax';
function setSessCookie(res, days = 30) {
  const exp = Date.now() + days * 86400000;
  res.setHeader('Set-Cookie', `ky_sess=${signSess(exp)}; Max-Age=${days * 86400}${COOKIE_ATTRS}`);
}
function clearSessCookie(res) {
  res.setHeader('Set-Cookie', `ky_sess=; Max-Age=0${COOKIE_ATTRS}`);
}

/* 登录失败限速：同一来源 10 次失败后冷却 10 分钟 */
const loginFails = new Map();
function failKey(req) {
  return String(req.socket && req.socket.remoteAddress || 'unix');
}
function tooManyFails(req) {
  const k = failKey(req);
  const rec = loginFails.get(k);
  if (!rec) return false;
  if (Date.now() - rec.ts > 600000) { loginFails.delete(k); return false; }
  return rec.n >= 10;
}
function noteFail(req) {
  const k = failKey(req);
  const rec = loginFails.get(k);
  if (!rec || Date.now() - rec.ts > 600000) loginFails.set(k, { n: 1, ts: Date.now() });
  else { rec.n += 1; rec.ts = Date.now(); }
}

const MIN_PW = 6;
function pwOk(pw) { return typeof pw === 'string' && pw.length >= MIN_PW && pw.length <= 128; }

async function verifyPassword(pw) {
  if (!AUTH) return false;
  const got = await scryptHash(String(pw || ''), AUTH.salt);
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(AUTH.hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function libraryWithCounts() {
  const rows = db.prepare(`SELECT l.*,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id) AS total,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='active') AS active,
    (SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='missing') AS missing
    FROM libraries l ORDER BY l.sort_order, l.id`).all();
  return rows.map((r) => ({
    id: r.id, name: r.name, root_path: r.root_path, host_path: hostOf(r.root_path), enabled: r.enabled,
    allowed_ext: r.allowed_ext, excluded: safeJson(r.excluded, []),
    skip_start_sec: r.skip_start_sec || 0, skip_end_sec: r.skip_end_sec || 0,
    total: r.total, active: r.active, missing: r.missing
  }));
}

function safeJson(s, dflt) { try { return JSON.parse(s); } catch { return dflt; } }

// ---------- 路由 ----------
const routes = [];
function route(method, pattern, handler) { routes.push({ method, pattern, handler }); }

route('GET', /^\/api\/health$/, async (req, res) => sendJSON(res, 200, { code: 0, message: 'ok', data: { status: 'ok', scanning: isScanning(), ffprobe: await ffprobeAvailable(), version: PKG_VERSION, auto_scan: { ...autoScanConf(), next_at: getSetting('next_auto_scan_at') || '' } } }));

// ---------- 鉴权接口（这三个之外的 /api/* 一律要登录） ----------
route('GET', /^\/api\/auth\/status$/, async (req, res) => sendJSON(res, 200, { code: 0, data: { need_setup: !AUTH, authed: isAuthed(req) } }));

route('POST', /^\/api\/auth\/setup$/, async (req, res, body) => {
  if (AUTH) return sendJSON(res, 409, { code: 409, message: '访问密码已设置，请直接登录' });
  const pw = String((body && body.password) || '');
  if (!pwOk(pw)) return sendJSON(res, 400, { code: 400, message: `密码至少 ${MIN_PW} 位` });
  await saveAuth(pw);
  setSessCookie(res);
  sendJSON(res, 200, { code: 0, data: { need_setup: false, authed: true } });
});

route('POST', /^\/api\/auth\/login$/, async (req, res, body) => {
  if (!AUTH) return sendJSON(res, 409, { code: 409, message: '尚未设置访问密码，请先设置' });
  if (tooManyFails(req)) return sendJSON(res, 429, { code: 429, message: '尝试次数过多，请 10 分钟后再试' });
  const ok = await verifyPassword(body && body.password);
  if (!ok) { noteFail(req); return sendJSON(res, 401, { code: 401, message: '密码不正确' }); }
  loginFails.delete(failKey(req));
  setSessCookie(res);
  sendJSON(res, 200, { code: 0, data: { authed: true } });
});

route('POST', /^\/api\/auth\/logout$/, async (req, res) => {
  clearSessCookie(res);
  sendJSON(res, 200, { code: 0 });
});

route('POST', /^\/api\/auth\/password$/, async (req, res, body) => {
  if (!isAuthed(req)) return sendJSON(res, 401, { code: 401, message: '需要登录' });
  if (!(await verifyPassword(body && body.old_password))) return sendJSON(res, 401, { code: 401, message: '原密码不正确' });
  if (!pwOk(body && body.new_password)) return sendJSON(res, 400, { code: 400, message: `新密码至少 ${MIN_PW} 位` });
  await saveAuth(String(body.new_password));
  setSessCookie(res);
  sendJSON(res, 200, { code: 0, data: { authed: true } });
});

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
  if (['auto_scan_enabled', 'auto_scan_interval_min', 'auto_scan_mode'].some((k) => k in body)) resetAutoScanClock();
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

/* 媒体库内相对路径 → 标准化副本路径（副本统一为 .mp3） */
function normPathFor(track) {
  if (!NORM_ROOT) return null;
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

/* 前端定位用：build 取 index.html 的 mtime，页面换了就自动重载；norm 表示有没有标准化副本 */
let verCache = { at: 0, build: '' };
async function webBuild() {
  const now = Date.now();
  if (verCache.build && now - verCache.at < 3000) return verCache.build;
  try { const st = await fs.stat(join(WEB_DIR, 'index.html')); verCache = { at: now, build: String(Math.round(st.mtimeMs)) }; }
  catch { verCache = { at: now, build: '0' }; }
  return verCache.build;
}
async function hasNorm() {
  if (!NORM_ROOT) return false;
  try { const st = await fs.stat(NORM_ROOT); return st.isDirectory(); } catch { return false; }
}
route('GET', /^\/api\/ver$/, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  sendJSON(res, 200, { code: 0, data: { build: await webBuild(), version: PKG_VERSION, norm: await hasNorm() } });
});

route('GET', /^\/api\/tracks\/(\d+)\/stream$/, async (req, res, body, m) => {
  const track = db.prepare('SELECT * FROM tracks WHERE id=?').get(Number(m[1]));
  if (!track) return sendJSON(res, 404, { code: 404, message: 'track not found' });

  /* 默认播响度标准化副本（-16 LUFS 左右，听书不至于比音乐小一截）；?v=orig 强制原始音源 */
  let filePath = track.path;
  let type = MIME[track.ext] || 'application/octet-stream';
  let variant = 'orig';
  if (!/[?&]v=orig(&|$)/.test(req.url)) {
    const cand = normPathFor(track);
    if (cand) {
      try {
        const cst = await fs.stat(cand);
        if (cst.size > 0) { filePath = cand; type = 'audio/mpeg'; variant = 'norm'; }
      } catch { /* 没副本就用原片 */ }
    }
  }

  let st;
  try { st = await fs.stat(filePath); } catch { return sendJSON(res, 404, { code: 404, message: 'file missing' }); }
  const range = req.headers.range;
  if (range) {
    const mm = /bytes=(\d*)-(\d*)/.exec(range);
    let start = mm[1] ? Number(mm[1]) : 0;
    let end = mm[2] ? Number(mm[2]) : st.size - 1;
    if (isNaN(start)) start = 0;
    if (isNaN(end) || end >= st.size) end = st.size - 1;
    if (start > end) { res.writeHead(416); return res.end(); }
    const chunk = Buffer.alloc(end - start + 1);
    const fd = await fs.open(filePath, 'r');
    const { bytesRead } = await fd.read(chunk, 0, chunk.length, start);
    await fd.close();
    const body2 = bytesRead < chunk.length ? chunk.subarray(0, bytesRead) : chunk;
    res.writeHead(206, {
      'Content-Type': type, 'Content-Length': body2.length,
      'Content-Range': `bytes ${start}-${start + bytesRead - 1}/${st.size}`, 'Accept-Ranges': 'bytes',
      'X-Audio-Variant': variant
    });
    return res.end(body2);
  }
  const data = await fs.readFile(filePath);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Accept-Ranges': 'bytes', 'X-Audio-Variant': variant });
  res.end(data);
});

// ---------- 静态前端 ----------
async function readWeb(name) {
  let data = await fs.readFile(join(WEB_DIR, name));
  let ov = '';
  try { ov = (await fs.readFile(`${CFG_DIR}/audio_dir`, 'utf8')).trim(); } catch { /* 未设置 */ }
  const hostPath = ov || HOST_LIB || '';
  const hint = hostPath.replace(/^\/vol[0-9]+\/1000\//, '我的文件/');
  return Buffer.from(String(data)
    .split('__KY_DIR__').join(hostPath)
    .split('__KY_HINT__').join(hint)
    .split('__KY_BASE__').join((process.env.KY_BASE || '').trim())
    .split('__KY_VER__').join(PKG_VERSION || 'dev')
    .split('__KY_NEED_SETUP__').join(AUTH ? '0' : '1'), 'utf8');
}

async function serveStatic(req, res) {
  let p = req.url.split('?')[0];
  try { p = decodeURIComponent(p); } catch { res.writeHead(400); return res.end('bad request'); }
  if (p.includes('\0')) { res.writeHead(400); return res.end('bad request'); }
  if (p === '/') p = '/index.html';
  const file = resolve(WEB_DIR, '.' + p);
  /* 目录穿越防护：只允许 web 目录内的文件 */
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + sep)) {
    res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' }); res.end('not found'); return;
  }
  try {
    let data = await fs.readFile(file);
    const ext = extname(file).slice(1);
    if (ext === 'html') data = await readWeb(p.replace(/^\//, ''));
    const mime = ext === 'html' ? 'text/html; charset=utf-8' : ext === 'js' ? 'text/javascript' : 'text/plain';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

/* 未登录时只给登录页，不返回应用页面与其数据 */
async function serveLogin(res) {
  try {
    const data = await readWeb('login.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  } catch {
    res.writeHead(500); res.end('login page missing');
  }
}

/* 网关模式：/app/<appname>/ 前缀由前端带上来，服务端这里剥掉，路由仍按 /api/* 匹配 */
const BASE_PREFIX = (process.env.KY_BASE || '').replace(/\/+$/, '');

const PUBLIC_API = [
  /^\/api\/health$/,
  /^\/api\/ver$/,
  /^\/api\/auth\/status$/,
  /^\/api\/auth\/setup$/,
  /^\/api\/auth\/login$/,
  /^\/api\/auth\/logout$/
];

async function handleRequest(req, res) {
  try {
    if (BASE_PREFIX && (req.url === BASE_PREFIX || req.url.startsWith(BASE_PREFIX + '/'))) {
      req.url = req.url.slice(BASE_PREFIX.length) || '/';
    }
    /* 兜底：没有 KY_BASE 环境变量时也按 /app/<name> 形态剥一次 */
    const _pm = req.url.match(/^\/app\/[^\/]+(\/.*)?$/);
    if (_pm) req.url = _pm[1] || '/';
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      const isPublic = PUBLIC_API.some((re) => re.test(u.pathname));
      if (!isPublic && !isAuthed(req)) return sendJSON(res, 401, { code: 401, message: '需要登录后才能访问' });
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(u.pathname);
        if (m) { const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {}; return r.handler(req, res, body, m); }
      }
      return sendJSON(res, 404, { code: 404, message: 'no such api' });
    }
    if (!isAuthed(req)) return serveLogin(res);
    await serveStatic(req, res);
  } catch (e) {
    sendJSON(res, 500, { code: 500, message: e.message });
  }
}

/* ---------------- 自动扫描调度（v1.1.2） ----------------
 * 之前 settings 里的 auto_scan_enabled / interval_min / mode 没有任何读取方，
 * 只有 KY_AUTO_SCAN=1 在开机时扫一次，往库目录里丢新文件不会自动出现。
 * 这里按 settings 定时跑扫描（默认开启、30 分钟、增量），并与手动扫描互斥。
 */
let autoScanTimer = null;

function autoScanConf() {
  const en = String(getSetting('auto_scan_enabled') || 'false') === 'true';
  const min = Math.max(1, parseInt(getSetting('auto_scan_interval_min') || '30', 10) || 30);
  const raw = (getSetting('auto_scan_mode') || 'incremental').trim();
  const mode = ['incremental', 'full', 'verify'].includes(raw) ? raw : 'incremental';
  return { en, min, mode };
}

function resetAutoScanClock() {
  const { en, min } = autoScanConf();
  setSetting('next_auto_scan_at', en ? new Date(Date.now() + min * 60000).toISOString() : '');
}

async function autoScanTick() {
  try {
    const { en, min, mode } = autoScanConf();
    if (!en) { if (getSetting('next_auto_scan_at')) setSetting('next_auto_scan_at', ''); return; }
    const nextAt = Date.parse(getSetting('next_auto_scan_at') || '') || 0;
    if (!nextAt) { setSetting('next_auto_scan_at', new Date(Date.now() + min * 60000).toISOString()); return; }
    if (Date.now() < nextAt) return;
    if (isScanning()) return;                 /* 手动扫描在跑：不打断，下一轮再试 */
    const libs = db.prepare('SELECT id FROM libraries WHERE enabled=1').all();
    setSetting('next_auto_scan_at', new Date(Date.now() + min * 60000).toISOString());
    if (!libs.length) return;
    const r = await runScan({ mode, libraryIds: libs.map((l) => l.id), triggeredBy: 'auto' });
    console.log('[auto-scan] 完成：', JSON.stringify(r).slice(0, 200));
  } catch (e) {
    console.log('[auto-scan] 失败：', e.message);
    try { setSetting('next_auto_scan_at', new Date(Date.now() + 5 * 60000).toISOString()); } catch { /* 忽略 */ }
  }
}

function armAutoScan() {
  if (autoScanTimer) { clearInterval(autoScanTimer); autoScanTimer = null; }
  autoScanTimer = setInterval(autoScanTick, 30000);
  if (autoScanTimer.unref) autoScanTimer.unref();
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
      /* 打包版默认开启定时自动扫描（只播一次种，用户之后手动关掉不会被重启覆盖） */
      if (getSetting('auto_scan_env_seeded') !== '1') {
        setSetting('auto_scan_enabled', 'true');
        setSetting('auto_scan_env_seeded', '1');
        console.log('[bootstrap] 已开启定时自动扫描（默认每 30 分钟）');
      }
      const libs = db.prepare('SELECT id FROM libraries WHERE enabled=1').all();
      if (libs.length && !isScanning()) {
        runScan({ mode: 'incremental', libraryIds: libs.map((l) => l.id), triggeredBy: 'boot' })
          .then((r) => console.log('[bootstrap] 自动扫描完成：', JSON.stringify(r).slice(0, 200)))
          .catch((e) => console.log('[bootstrap] 自动扫描失败：', e.message));
      }
    }
    /* 定时扫描时钟：没有下次时间就按当前间隔排一次，然后挂上 30 秒一次的检查 */
    if (autoScanConf().en && !getSetting('next_auto_scan_at')) resetAutoScanClock();
    armAutoScan();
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

/* 通道策略（v1.0.8）：
 *  - 有 KY_SOCKET（飞牛网关）时只保留网关 unix socket 入口，容器内 TCP 仅绑 127.0.0.1 供自检，不做宿主发布；
 *  - 无 KY_SOCKET（普通 Docker）时才监听 TCP。
 */
const SOCKET = (process.env.KY_SOCKET || '').trim();
if (SOCKET) {
  (async () => {
    await loadAuth();
    try { await fs.rm(SOCKET, { force: true }); } catch { /* 旧 socket 残留 */ }
    const sockServer = http.createServer(handleRequest);
    sockServer.on('error', (e) => console.log(`[socket] ${e.message}`));
    sockServer.listen(SOCKET, async () => {
      try { await fs.chmod(SOCKET, 0o666); } catch { /* 忽略 */ }
      onListening(`unix:${SOCKET}`);
      server.listen(PORT, '127.0.0.1', () => onListening(`127.0.0.1:${PORT}（容器内自检，不对外）`));
    });
  })();
} else {
  (async () => {
    await loadAuth();
    server.listen(PORT, () => onListening(`:${PORT}`));
  })();
}
