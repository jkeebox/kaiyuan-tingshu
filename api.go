package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type envelope struct {
	Code    int    `json:"code"`
	Message string `json:"message,omitempty"`
	Data    any    `json:"data,omitempty"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func okJSON(w http.ResponseWriter, data any) {
	writeJSON(w, http.StatusOK, envelope{Code: 0, Message: "ok", Data: data})
}

func errJSON(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, envelope{Code: code, Message: msg})
}

func readBody(r *http.Request) (map[string]any, error) {
	defer r.Body.Close()
	lr := io.LimitReader(r.Body, 1<<20)
	dec := json.NewDecoder(lr)
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		if errors.Is(err, io.EOF) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	return m, nil
}

func bodyInt(m map[string]any, key string, def int64) int64 {
	v, ok := m[key]
	if !ok {
		return def
	}
	switch t := v.(type) {
	case float64:
		return int64(t)
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(t), 10, 64)
		return n
	}
	return def
}

func bodyFloat(m map[string]any, key string) float64 {
	v, ok := m[key]
	if !ok {
		return 0
	}
	switch t := v.(type) {
	case float64:
		return t
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(t), 64)
		return f
	}
	return 0
}

func bodyString(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// ---------------- 路由注册 ----------------

type apiRoute struct {
	method string
	re     *regexp.Regexp
	fn     func(c *Config, w http.ResponseWriter, r *http.Request, m []string)
}

var apiRoutes []apiRoute

func apiGet(p string, fn func(*Config, http.ResponseWriter, *http.Request, []string)) {
	apiRoutes = append(apiRoutes, apiRoute{"GET", regexp.MustCompile("^" + p + "$"), fn})
}
func apiPost(p string, fn func(*Config, http.ResponseWriter, *http.Request, []string)) {
	apiRoutes = append(apiRoutes, apiRoute{"POST", regexp.MustCompile("^" + p + "$"), fn})
}
func apiPut(p string, fn func(*Config, http.ResponseWriter, *http.Request, []string)) {
	apiRoutes = append(apiRoutes, apiRoute{"PUT", regexp.MustCompile("^" + p + "$"), fn})
}
func apiDelete(p string, fn func(*Config, http.ResponseWriter, *http.Request, []string)) {
	apiRoutes = append(apiRoutes, apiRoute{"DELETE", regexp.MustCompile("^" + p + "$"), fn})
}

var publicAPI = []*regexp.Regexp{
	regexp.MustCompile(`^/api/health$`),
	regexp.MustCompile(`^/api/ver$`),
	regexp.MustCompile(`^/api/auth/status$`),
	regexp.MustCompile(`^/api/auth/setup$`),
	regexp.MustCompile(`^/api/auth/login$`),
	regexp.MustCompile(`^/api/auth/logout$`),
}

func (c *Config) routeAPI(w http.ResponseWriter, r *http.Request) {
	isPublic := false
	for _, re := range publicAPI {
		if re.MatchString(r.URL.Path) {
			isPublic = true
			break
		}
	}
	if !isPublic && !isAuthed(r) {
		errJSON(w, http.StatusUnauthorized, "需要登录后才能访问")
		return
	}
	for _, rt := range apiRoutes {
		if rt.method != r.Method {
			continue
		}
		if m := rt.re.FindStringSubmatch(r.URL.Path); m != nil {
			rt.fn(c, w, r, m)
			return
		}
	}
	errJSON(w, http.StatusNotFound, "no such api")
}

// ---------------- 数据行结构 ----------------

type trackRow struct {
	ID         int64    `json:"id"`
	LibraryID  int64    `json:"library_id"`
	FileName   string   `json:"file_name"`
	Title      *string  `json:"title"`
	Artist     *string  `json:"artist"`
	Album      *string  `json:"album"`
	DurationMS int64    `json:"duration_ms"`
	Status     string   `json:"status"`
	Ext        string   `json:"ext"`
	SkipStart  float64  `json:"skip_start_sec"`
	SkipEnd    float64  `json:"skip_end_sec"`
}

type trackDetail struct {
	*trackRow
	Path string `json:"path"`
}

const trackSelect = `SELECT t.id,t.library_id,t.file_name,t.title,t.artist,t.album,t.duration_ms,t.status,t.ext,
	COALESCE(NULLIF(t.skip_start_sec,0),l.skip_start_sec,0),
	COALESCE(NULLIF(t.skip_end_sec,0),l.skip_end_sec,0) `

func scanTrackRow(rows interface {
	Scan(...any) error
}) (*trackRow, error) {
	var t trackRow
	if err := rows.Scan(&t.ID, &t.LibraryID, &t.FileName, &t.Title, &t.Artist, &t.Album,
		&t.DurationMS, &t.Status, &t.Ext, &t.SkipStart, &t.SkipEnd); err != nil {
		return nil, err
	}
	return &t, nil
}

type libOut struct {
	ID         int64    `json:"id"`
	Name       string   `json:"name"`
	RootPath   string   `json:"root_path"`
	HostPath   string   `json:"host_path"`
	Enabled    int64    `json:"enabled"`
	AllowedExt string   `json:"allowed_ext"`
	Excluded   []string `json:"excluded"`
	SkipStart  float64  `json:"skip_start_sec"`
	SkipEnd    float64  `json:"skip_end_sec"`
	SortOrder  int64    `json:"-"`
	Total      int64    `json:"total"`
	Active     int64    `json:"active"`
	Missing    int64    `json:"missing"`
}

func registerRoutes(c *Config) {
	// health
	apiGet("/api/health", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		conf := autoScanConf()
		okJSON(w, map[string]any{
			"status":   "ok",
			"scanning": isScanning(),
			"ffprobe":  false,
			"native_parser": true,
			"version":  AppVersion,
			"auto_scan": map[string]any{
				"en": conf.en, "min": conf.min, "mode": conf.mode,
				"next_at": getSetting("next_auto_scan_at"),
			},
		})
	})

	// ver
	apiGet("/api/ver", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		w.Header().Set("Cache-Control", "no-store")
		okJSON(w, map[string]any{"build": BuildID, "version": AppVersion, "norm": c.NormRoot != ""})
	})

	// auth
	apiGet("/api/auth/status", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		okJSON(w, map[string]any{"need_setup": AUTH == nil, "authed": isAuthed(r)})
	})
	apiPost("/api/auth/setup", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		if AUTH != nil {
			errJSON(w, http.StatusConflict, "访问密码已设置，请直接登录")
			return
		}
		pw := bodyString(body, "password")
		if !pwOK(pw) {
			errJSON(w, http.StatusBadRequest, "密码至少 6 位")
			return
		}
		if err := saveAuth(pw); err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		setSessCookie(w, 30)
		okJSON(w, map[string]any{"need_setup": false, "authed": true})
	})
	apiPost("/api/auth/login", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		if AUTH == nil {
			errJSON(w, http.StatusConflict, "尚未设置访问密码，请先设置")
			return
		}
		if tooManyFails(r) {
			errJSON(w, http.StatusTooManyRequests, "尝试次数过多，请 10 分钟后再试")
			return
		}
		pw := bodyString(body, "password")
		if !verifyPassword(pw) {
			noteFail(r)
			errJSON(w, http.StatusUnauthorized, "密码不正确")
			return
		}
		setSessCookie(w, 30)
		okJSON(w, map[string]any{"authed": true})
	})
	apiPost("/api/auth/logout", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		clearSessCookie(w)
		okJSON(w, nil)
	})
	apiPost("/api/auth/password", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		oldPW := bodyString(body, "old_password")
		newPW := bodyString(body, "new_password")
		if !verifyPassword(oldPW) {
			errJSON(w, http.StatusUnauthorized, "原密码不正确")
			return
		}
		if !pwOK(newPW) {
			errJSON(w, http.StatusBadRequest, "新密码至少 6 位")
			return
		}
		if err := saveAuth(newPW); err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		setSessCookie(w, 30)
		okJSON(w, map[string]any{"authed": true})
	})

	// settings
	apiGet("/api/settings", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		data := map[string]any{}
		for k, v := range allSettings() {
			data[k] = v
		}
		data["host_lib"] = c.HostLib
		data["container_lib"] = c.DefaultLib
		data["track_count"] = scalarInt("SELECT COUNT(*) FROM tracks WHERE status='active'")
		data["missing_count"] = scalarInt("SELECT COUNT(*) FROM tracks WHERE status='missing'")
		okJSON(w, data)
	})
	apiPut("/api/settings", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		_, hasAuto := body["auto_scan_enabled"]
		_, hasInt := body["auto_scan_interval_min"]
		_, hasMode := body["auto_scan_mode"]
		for k, v := range body {
			setSetting(k, stringify(v))
		}
		if hasAuto || hasInt || hasMode {
			resetAutoScanClock()
		}
		okJSON(w, allSettings())
	})

	// app-dir
	apiGet("/api/app-dir", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		okJSON(w, map[string]any{
			"host_lib": c.HostLib, "container_lib": c.DefaultLib, "override": audioDirOverride(),
		})
	})
	apiPost("/api/app-dir", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		p := strings.TrimRight(bodyString(body, "host_path"), "/")
		if !regexp.MustCompile(`^/vol[0-9]+/1000/[^/]`).MatchString(p) {
			errJSON(w, http.StatusBadRequest, "请填存储空间下的绝对路径，例如 /vol1/1000/AudioBook")
			return
		}
		if err := os.MkdirAll(c.CfgDir, 0o755); err != nil {
			errJSON(w, http.StatusInternalServerError, "写入失败："+err.Error())
			return
		}
		if err := os.WriteFile(filepath.Join(c.CfgDir, "audio_dir"), []byte(p+"\n"), 0o644); err != nil {
			errJSON(w, http.StatusInternalServerError, "写入失败："+err.Error())
			return
		}
		okJSON(w, map[string]any{"override": p, "need_restart": true})
	})

	// libraries
	apiGet("/api/libraries", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		rows, err := db.Query(`SELECT l.id,l.name,l.root_path,l.enabled,l.allowed_ext,l.excluded,
			l.skip_start_sec,l.skip_end_sec,l.sort_order,
			(SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id),
			(SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='active'),
			(SELECT COUNT(*) FROM tracks t WHERE t.library_id=l.id AND t.status='missing')
			FROM libraries l ORDER BY l.sort_order,l.id`)
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		defer rows.Close()
		items := []libOut{}
		for rows.Next() {
			var o libOut
			var excluded string
			if err := rows.Scan(&o.ID, &o.Name, &o.RootPath, &o.Enabled, &o.AllowedExt, &excluded,
				&o.SkipStart, &o.SkipEnd, &o.SortOrder, &o.Total, &o.Active, &o.Missing); err != nil {
				continue
			}
			o.HostPath = o.RootPath
			if c.DefaultLib != "" && c.HostLib != "" && o.RootPath == c.DefaultLib {
				o.HostPath = c.HostLib
			}
			o.Excluded = []string{}
			_ = json.Unmarshal([]byte(excluded), &o.Excluded)
			items = append(items, o)
		}
		okJSON(w, map[string]any{"items": items})
	})
	apiPost("/api/libraries", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		name, root := bodyString(body, "name"), bodyString(body, "root_path")
		if name == "" || root == "" {
			errJSON(w, http.StatusBadRequest, "name 和 root_path 必填")
			return
		}
		allowed := bodyString(body, "allowed_ext")
		if allowed == "" {
			allowed = "mp3,flac,ogg,m4a,wav,opus,aac,ape,wma"
		}
		res, err := db.Exec(`INSERT INTO libraries(name,root_path,allowed_ext,excluded,skip_start_sec,skip_end_sec)
			VALUES(?,?,?, '[]', ?, ?)`,
			name, root, allowed, bodyFloat(body, "skip_start_sec"), bodyFloat(body, "skip_end_sec"))
		if err != nil {
			errJSON(w, http.StatusBadRequest, err.Error())
			return
		}
		id, _ := res.LastInsertId()
		okJSON(w, map[string]any{"id": id})
	})
	apiPut(`/api/libraries/(\d+)`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		var curName, curRoot, curAllowed, curExcluded string
		var curEnabled int64
		var curStart, curEnd float64
		err := db.QueryRow(`SELECT name,root_path,enabled,allowed_ext,excluded,skip_start_sec,skip_end_sec
			FROM libraries WHERE id=?`, id).Scan(&curName, &curRoot, &curEnabled, &curAllowed, &curExcluded,
			&curStart, &curEnd)
		if err != nil {
			errJSON(w, http.StatusNotFound, "not found")
			return
		}
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		name := curName
		if s := bodyString(body, "name"); s != "" {
			name = s
		}
		root := curRoot
		if s := bodyString(body, "root_path"); s != "" {
			root = s
		}
		enabled := curEnabled
		if v, ok := body["enabled"]; ok {
			if b, ok := v.(bool); ok {
				if b {
					enabled = 1
				} else {
					enabled = 0
				}
			}
		}
		allowed := curAllowed
		if s := bodyString(body, "allowed_ext"); s != "" {
			allowed = s
		}
		excluded := curExcluded
		if _, ok := body["excluded"]; ok {
			b, _ := json.Marshal(body["excluded"])
			excluded = string(b)
		}
		start := curStart
		if _, ok := body["skip_start_sec"]; ok {
			start = bodyFloat(body, "skip_start_sec")
		}
		end := curEnd
		if _, ok := body["skip_end_sec"]; ok {
			end = bodyFloat(body, "skip_end_sec")
		}
		_, err = db.Exec(`UPDATE libraries SET name=?,root_path=?,enabled=?,allowed_ext=?,excluded=?,
			skip_start_sec=?,skip_end_sec=?,updated_at=datetime('now') WHERE id=?`,
			name, root, enabled, allowed, excluded, start, end, id)
		if err != nil {
			errJSON(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, nil)
	})
	apiDelete(`/api/libraries/(\d+)`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		_, _ = db.Exec("DELETE FROM libraries WHERE id=?", id)
		okJSON(w, nil)
	})

	// tracks
	apiGet("/api/tracks", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		q := r.URL.Query()
		page := int64(1)
		if n, _ := strconv.ParseInt(q.Get("page"), 10, 64); n > 0 {
			page = n
		}
		pageSize := int64(50)
		if ps := getSetting("page_size"); ps != "" {
			pageSize, _ = strconv.ParseInt(ps, 10, 64)
		}
		if n, _ := strconv.ParseInt(q.Get("page_size"), 10, 64); n > 0 {
			pageSize = n
		}
		status := q.Get("status")
		if status == "" {
			status = "active"
		}
		where := []string{"t.status = ?"}
		args := []any{status}
		if lib := q.Get("library_id"); lib != "" {
			if n, err := strconv.ParseInt(lib, 10, 64); err == nil {
				where = append(where, "t.library_id = ?")
				args = append(args, n)
			}
		}
		if s := q.Get("q"); s != "" {
			where = append(where, "(t.file_name LIKE ? OR t.title LIKE ? OR t.artist LIKE ?)")
			args = append(args, "%"+s+"%", "%"+s+"%", "%"+s+"%")
		}
		sort := q.Get("sort")
		if sort == "" {
			sort = getSetting("default_sort")
		}
		orderCol := "t.file_name"
		if sort == "duration" {
			orderCol = "t.duration_ms"
		}
		var total int64
		err := db.QueryRow("SELECT COUNT(*) FROM tracks t WHERE "+strings.Join(where, " AND "), args...).Scan(&total)
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		var offset int64
		if o := q.Get("offset"); o != "" {
			offset, _ = strconv.ParseInt(o, 10, 64)
			if offset < 0 {
				offset = 0
			}
		} else {
			offset = (page - 1) * pageSize
		}
		rows, err := db.Query(trackSelect+`FROM tracks t LEFT JOIN libraries l ON l.id=t.library_id
			WHERE `+strings.Join(where, " AND ")+" ORDER BY "+orderCol+" LIMIT ? OFFSET ?",
			append(args, pageSize, offset)...)
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		defer rows.Close()
		items := []*trackRow{}
		for rows.Next() {
			t, err := scanTrackRow(rows)
			if err == nil {
				items = append(items, t)
			}
		}
		okJSON(w, map[string]any{
			"items": items, "total": total, "page": page, "page_size": pageSize, "offset": offset,
		})
	})

	// tracks/window
	apiGet("/api/tracks/window", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		q := r.URL.Query()
		span, _ := strconv.ParseInt(q.Get("span"), 10, 64)
		if span < 0 {
			span = 0
		}
		if span > 40 {
			span = 40
		}
		var total int64
		_ = db.QueryRow("SELECT COUNT(*) FROM tracks WHERE status='active'").Scan(&total)
		if total == 0 {
			okJSON(w, map[string]any{"items": []any{}, "index": 0, "first": 0, "total": 0})
			return
		}
		var index int64 = -1
		id, _ := strconv.ParseInt(q.Get("id"), 10, 64)
		if id > 0 {
			var fn string
			err := db.QueryRow("SELECT file_name FROM tracks WHERE id=?", id).Scan(&fn)
			if err == nil {
				_ = db.QueryRow("SELECT COUNT(*) FROM tracks WHERE status='active' AND file_name < ?", fn).Scan(&index)
			}
		}
		if index < 0 {
			around, _ := strconv.ParseInt(q.Get("around"), 10, 64)
			index = around
			if index < 0 {
				index = 0
			}
			if index > total-1 {
				index = total - 1
			}
		}
		before := span
		if before > index {
			before = index
		}
		after := total - index - 1
		if span < after {
			after = span
		}
		rows, err := db.Query(trackSelect+`FROM tracks t LEFT JOIN libraries l ON l.id=t.library_id
			WHERE t.status='active' ORDER BY t.file_name LIMIT ? OFFSET ?`,
			before+after+1, index-before)
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		defer rows.Close()
		items := []*trackRow{}
		for rows.Next() {
			t, err := scanTrackRow(rows)
			if err == nil {
				items = append(items, t)
			}
		}
		okJSON(w, map[string]any{
			"items": items, "index": index, "first": index - before, "total": total,
		})
	})

	// track by id
	apiGet(`/api/tracks/(\d+)`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		var path string
		row := db.QueryRow(trackSelect+`,t.path FROM tracks t LEFT JOIN libraries l ON l.id=t.library_id WHERE t.id=?`, id)
		var t trackRow
		err := row.Scan(&t.ID, &t.LibraryID, &t.FileName, &t.Title, &t.Artist, &t.Album,
			&t.DurationMS, &t.Status, &t.Ext, &t.SkipStart, &t.SkipEnd, &path)
		if err != nil {
			errJSON(w, http.StatusNotFound, "track not found")
			return
		}
		okJSON(w, &trackDetail{trackRow: &t, Path: path})
	})

	// track skip
	apiPut(`/api/tracks/(\d+)/skip`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		var exists int64
		if err := db.QueryRow("SELECT COUNT(*) FROM tracks WHERE id=?", id).Scan(&exists); err != nil || exists == 0 {
			errJSON(w, http.StatusNotFound, "track not found")
			return
		}
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		start, end := bodyFloat(body, "skip_start_sec"), bodyFloat(body, "skip_end_sec")
		if start < 0 {
			start = 0
		}
		if end < 0 {
			end = 0
		}
		_, _ = db.Exec("UPDATE tracks SET skip_start_sec=?,skip_end_sec=?,updated_at=datetime('now') WHERE id=?",
			start, end, id)
		okJSON(w, map[string]any{"id": id, "skip_start_sec": start, "skip_end_sec": end})
	})

	// play-state
	apiGet("/api/play-state", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		trackID, _ := strconv.ParseInt(getSetting("last_track_id"), 10, 64)
		pos, _ := strconv.ParseInt(getSetting("last_position_ms"), 10, 64)
		var outTrack any
		if trackID > 0 {
			var status string
			row := db.QueryRow(trackSelect+`FROM tracks t LEFT JOIN libraries l ON l.id=t.library_id WHERE t.id=?`, trackID)
			var t trackRow
			err := row.Scan(&t.ID, &t.LibraryID, &t.FileName, &t.Title, &t.Artist, &t.Album,
				&t.DurationMS, &t.Status, &t.Ext, &t.SkipStart, &t.SkipEnd)
			_ = db.QueryRow("SELECT status FROM tracks WHERE id=?", trackID).Scan(&status)
			if err == nil && t.Status == "active" {
				outTrack = &t
			}
		}
		okJSON(w, map[string]any{
			"track_id": chooseID(outTrack), "position_ms": choosePos(outTrack, pos), "track": outTrack,
		})
	})
	apiPut("/api/play-state", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		trackID := bodyInt(body, "track_id", 0)
		pos := bodyInt(body, "position_ms", 0)
		if pos < 0 {
			pos = 0
		}
		if trackID > 0 {
			var exists int64
			if err := db.QueryRow("SELECT COUNT(*) FROM tracks WHERE id=?", trackID).Scan(&exists); err != nil || exists == 0 {
				errJSON(w, http.StatusNotFound, "track not found")
				return
			}
		}
		setSetting("last_track_id", strconv.FormatInt(trackID, 10))
		setSetting("last_position_ms", strconv.FormatInt(pos, 10))
		okJSON(w, map[string]any{"track_id": trackID, "position_ms": pos})
	})

	// diag
	apiPost("/api/diag", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		body["ts"] = time.Now().UTC().Format(time.RFC3339)
		line, _ := json.Marshal(body)
		logPath := filepath.Join(c.DataDir, "diag.log")
		if st, err := os.Stat(logPath); err == nil && st.Size() > 1<<20 {
			_ = os.WriteFile(logPath, append(line, '\n'), 0o644)
		} else {
			f, err := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
			if err == nil {
				_, _ = f.Write(append(line, '\n'))
				_ = f.Close()
			}
		}
		okJSON(w, nil)
	})

	// scan
	apiPost("/api/scan", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		if isScanning() {
			errJSON(w, http.StatusConflict, "scan already in progress")
			return
		}
		body, err := readBody(r)
		if err != nil {
			errJSON(w, http.StatusBadRequest, "invalid request")
			return
		}
		mode := bodyString(body, "mode")
		valid := map[string]bool{"incremental": true, "verify": true, "full": true, "meta": true, "clean": true}
		if !valid[mode] {
			mode = "incremental"
		}
		var ids []int64
		if raw, ok := body["library_ids"].([]any); ok {
			for _, v := range raw {
				if n, ok := v.(float64); ok {
					ids = append(ids, int64(n))
				}
			}
		}
		res, err := runScan(mode, ids, "manual")
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		okJSON(w, res)
	})

	// scan jobs
	apiGet("/api/scan/jobs", func(c *Config, w http.ResponseWriter, r *http.Request, _ []string) {
		maps, err := queryMaps("SELECT * FROM scan_jobs ORDER BY id DESC LIMIT 50")
		if err != nil {
			errJSON(w, http.StatusInternalServerError, err.Error())
			return
		}
		okJSON(w, map[string]any{"items": maps})
	})
	apiGet(`/api/scan/jobs/(\d+)`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		job, err := queryMaps("SELECT * FROM scan_jobs WHERE id=?", id)
		if err != nil || len(job) == 0 {
			errJSON(w, http.StatusNotFound, "not found")
			return
		}
		events, _ := queryMaps("SELECT * FROM scan_events WHERE job_id=? ORDER BY id", id)
		okJSON(w, map[string]any{"job": job[0], "events": events})
	})

	// stream
	apiGet(`/api/tracks/(\d+)/stream`, func(c *Config, w http.ResponseWriter, r *http.Request, m []string) {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		handleStream(c, w, r, id)
	})
}

func scalarInt(q string) int64 {
	var n int64
	if err := db.QueryRow(q).Scan(&n); err != nil {
		return 0
	}
	return n
}

func stringify(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case bool:
		if t {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

func chooseID(t any) int64 {
	if t == nil {
		return 0
	}
	return t.(*trackRow).ID
}

func choosePos(t any, def int64) int64 {
	if t == nil {
		return 0
	}
	return def
}
