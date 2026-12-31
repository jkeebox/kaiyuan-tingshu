package main

import (
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

var db *sql.DB

const schemaSQL = `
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
`

var defaultSettings = map[string]string{
	"auto_scan_enabled":      "false",
	"auto_scan_interval_min": "30",
	"auto_scan_mode":         "incremental",
	"next_auto_scan_at":      "",
	"missing_retention_days": "30",
	"cache_max_mb":           "512",
	"cache_ttl_hours":        "72",
	"default_sort":           "file_name",
	"page_size":              "50",
	"auto_play_next":         "true",
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// 兼容旧库文件名：kaiyuan-music.db / music-next.db（含 -wal/-shm）改名过来
func migrateLegacyDB(dataDir, dbPath string) {
	if exists(dbPath) {
		return
	}
	for _, legacyName := range []string{"kaiyuan-music.db", "music-next.db"} {
		legacy := filepath.Join(dataDir, legacyName)
		if !exists(legacy) {
			continue
		}
		for _, suffix := range []string{"", "-wal", "-shm"} {
			from := legacy + suffix
			if !exists(from) {
				continue
			}
			_ = os.Rename(from, dbPath+suffix)
		}
		break
	}
}

func tableColumns(table string) (map[string]bool, error) {
	rows, err := db.Query("PRAGMA table_info(" + table + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt any
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func openDB(c *Config) error {
	if err := os.MkdirAll(c.DataDir, 0o755); err != nil {
		return err
	}
	migrateLegacyDB(c.DataDir, c.DBPath)

	q := url.Values{}
	q.Set("_pragma", "busy_timeout(5000)")
	dsn := "file:" + c.DBPath + "?" + q.Encode()
	var err error
	db, err = sql.Open("sqlite", dsn)
	if err != nil {
		return err
	}
	if err = db.Ping(); err != nil {
		return err
	}
	if _, err = db.Exec("PRAGMA foreign_keys = ON"); err != nil {
		return err
	}
	if _, err = db.Exec(schemaSQL); err != nil {
		return err
	}

	// 轻量列迁移
	trackCols, err := tableColumns("tracks")
	if err != nil {
		return err
	}
	if !trackCols["skip_start_sec"] {
		_, _ = db.Exec("ALTER TABLE tracks ADD COLUMN skip_start_sec REAL NOT NULL DEFAULT 0")
	}
	if !trackCols["skip_end_sec"] {
		_, _ = db.Exec("ALTER TABLE tracks ADD COLUMN skip_end_sec REAL NOT NULL DEFAULT 0")
	}
	libCols, err := tableColumns("libraries")
	if err != nil {
		return err
	}
	if !libCols["skip_start_sec"] {
		_, _ = db.Exec("ALTER TABLE libraries ADD COLUMN skip_start_sec REAL NOT NULL DEFAULT 0")
	}
	if !libCols["skip_end_sec"] {
		_, _ = db.Exec("ALTER TABLE libraries ADD COLUMN skip_end_sec REAL NOT NULL DEFAULT 0")
	}

	for k, v := range defaultSettings {
		_, err := db.Exec("INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)", k, v)
		if err != nil {
			return err
		}
	}
	return nil
}

func getSetting(key string) string {
	var v string
	err := db.QueryRow("SELECT value FROM settings WHERE key=?", key).Scan(&v)
	if err == sql.ErrNoRows {
		return ""
	}
	if err != nil {
		return ""
	}
	return v
}

func setSetting(key, value string) {
	_, _ = db.Exec(`INSERT INTO settings(key, value, updated_at) VALUES(?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`, key, value)
}

func allSettings() map[string]string {
	rows, err := db.Query("SELECT key, value FROM settings")
	if err != nil {
		return map[string]string{}
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			continue
		}
		out[k] = v
	}
	return out
}

// 通用：查询返回列名→值的映射
func queryMaps(query string, args ...any) ([]map[string]any, error) {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	for rows.Next() {
		raw := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range raw {
			ptrs[i] = &raw[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := map[string]any{}
		for i, c := range cols {
			v := raw[i]
			if b, ok := v.([]byte); ok {
				v = string(b)
			}
			m[c] = v
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

var _ = strings.TrimSpace
