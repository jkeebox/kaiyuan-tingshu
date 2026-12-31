import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(__dir, '..', 'data');
mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.DB_PATH || join(DATA_DIR, 'kaiyuan-tingshu.db');

// 兼容旧库文件名：kaiyuan-tingshu.db 不存在时，按新旧顺序把历史库（kaiyuan-music.db / music-next.db，含 -wal/-shm）改名过来，保留播放进度与曲目 ID
if (!process.env.DB_PATH && !existsSync(DB_PATH)) {
  for (const legacyName of ['kaiyuan-music.db', 'music-next.db']) {
    const legacy = join(DATA_DIR, legacyName);
    if (!existsSync(legacy)) continue;
    for (const suffix of ['', '-wal', '-shm']) {
      const from = legacy + suffix;
      if (existsSync(from)) {
        try { renameSync(from, DB_PATH + suffix); } catch { /* 保持原样，交给 sqlite 重建 */ }
      }
    }
    break;
  }
}

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS libraries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  root_path     TEXT NOT NULL UNIQUE,
  enabled       INTEGER NOT NULL DEFAULT 1,
  allowed_ext   TEXT NOT NULL DEFAULT 'mp3,flac,ogg,m4a,wav,opus,aac,ape,wma',
  excluded      TEXT NOT NULL DEFAULT '[]',
  skip_start_sec REAL NOT NULL DEFAULT 0,
  skip_end_sec   REAL NOT NULL DEFAULT 0,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tracks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id       INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  path             TEXT NOT NULL UNIQUE,
  file_name        TEXT NOT NULL,
  ext              TEXT NOT NULL,
  size             INTEGER NOT NULL DEFAULT 0,
  mtime            INTEGER NOT NULL DEFAULT 0,
  inode            TEXT,
  hash             TEXT,
  duration_ms      INTEGER NOT NULL DEFAULT 0,
  title            TEXT,
  artist           TEXT,
  album            TEXT,
  album_artist     TEXT,
  year             TEXT,
  track_no         TEXT,
  genre            TEXT,
  tag_source       TEXT,
  status           TEXT NOT NULL DEFAULT 'active',
  missing_reason   TEXT,
  skip_start_sec   REAL NOT NULL DEFAULT 0,
  skip_end_sec     REAL NOT NULL DEFAULT 0,
  artist_manual    INTEGER NOT NULL DEFAULT 0,
  title_manual     INTEGER NOT NULL DEFAULT 0,
  first_scanned_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_verified_at TEXT,
  last_scanned_at  TEXT,
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tracks_library    ON tracks(library_id, status);
CREATE INDEX IF NOT EXISTS idx_tracks_artist     ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_file_name  ON tracks(file_name);
CREATE INDEX IF NOT EXISTS idx_tracks_status     ON tracks(status);

CREATE TABLE IF NOT EXISTS tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS track_tags (
  track_id   INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id)   ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (track_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_track_tags_tag ON track_tags(tag_id);

CREATE TABLE IF NOT EXISTS playlists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    INTEGER NOT NULL REFERENCES tracks(id)    ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist ON playlist_tracks(playlist_id, position);

CREATE TABLE IF NOT EXISTS scan_jobs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type       TEXT NOT NULL,
  status         TEXT NOT NULL,
  triggered_by   TEXT NOT NULL DEFAULT 'manual',
  libraries      TEXT NOT NULL DEFAULT '[]',
  started_at     TEXT,
  finished_at    TEXT,
  scanned        INTEGER NOT NULL DEFAULT 0,
  added          INTEGER NOT NULL DEFAULT 0,
  updated        INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  marked_missing INTEGER NOT NULL DEFAULT 0,
  restored       INTEGER NOT NULL DEFAULT 0,
  failed         INTEGER NOT NULL DEFAULT 0,
  removed        INTEGER NOT NULL DEFAULT 0,
  note           TEXT,
  error          TEXT
);
CREATE TABLE IF NOT EXISTS scan_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  path       TEXT,
  message    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_scan_events_job ON scan_events(job_id);

CREATE TABLE IF NOT EXISTS cache_items (
  key          TEXT PRIMARY KEY,
  cache_type   TEXT NOT NULL,
  ref_type     TEXT,
  ref_id       INTEGER,
  path         TEXT,
  size         INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  expires_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_cache_ref ON cache_items(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache_items(expires_at);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

db.exec(SCHEMA);

// 轻量迁移：为老库补上新增列
const trackCols = db.prepare('PRAGMA table_info(tracks)').all().map((c) => c.name);
const addColumn = (name, ddl) => {
  if (!trackCols.includes(name)) db.exec(`ALTER TABLE tracks ADD COLUMN ${ddl}`);
};
addColumn('skip_start_sec', 'skip_start_sec REAL NOT NULL DEFAULT 0');
addColumn('skip_end_sec', 'skip_end_sec REAL NOT NULL DEFAULT 0');

const libCols = db.prepare('PRAGMA table_info(libraries)').all().map((c) => c.name);
const addLibColumn = (name, ddl) => {
  if (!libCols.includes(name)) db.exec(`ALTER TABLE libraries ADD COLUMN ${ddl}`);
};
addLibColumn('skip_start_sec', 'skip_start_sec REAL NOT NULL DEFAULT 0');
addLibColumn('skip_end_sec', 'skip_end_sec REAL NOT NULL DEFAULT 0');

const DEFAULT_SETTINGS = {
  auto_scan_enabled: 'false',
  auto_scan_interval_min: '30',
  auto_scan_mode: 'incremental',
  next_auto_scan_at: '',
  missing_retention_days: '30',
  cache_max_mb: '512',
  cache_ttl_hours: '72',
  default_sort: 'file_name',
  page_size: '50',
  auto_play_next: 'true'
};

for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)').run(key, value);
}

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  db.prepare(`INSERT INTO settings(key, value, updated_at) VALUES (?, ?, datetime('now'))
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
    .run(key, String(value));
}

export function allSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
