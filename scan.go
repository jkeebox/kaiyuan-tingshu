package main

import (
	"database/sql"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
	"sync"
)

type LibRow struct {
	ID         int64
	Name       string
	RootPath   string
	Enabled    int64
	AllowedExt string
	Excluded   string
	SkipStart  float64
	SkipEnd    float64
	SortOrder  int64
}

type fileItem struct {
	path string
	name string
	ext  string
	size int64
	mtime int64
}

var (
	scanMu      sync.Mutex
	scanningNow bool
)

func isScanning() bool {
	scanMu.Lock()
	defer scanMu.Unlock()
	return scanningNow
}

func libsScope(ids []int64) ([]LibRow, error) {
	q := "SELECT id,name,root_path,enabled,allowed_ext,excluded,skip_start_sec,skip_end_sec,sort_order FROM libraries "
	var rows *sql.Rows
	var err error
	if len(ids) > 0 {
		q += "WHERE id IN (" + placeholders(len(ids)) + ") AND enabled=1"
		rows, err = db.Query(q, int64Slice(ids)...)
	} else {
		q += "WHERE enabled=1"
		rows, err = db.Query(q)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LibRow
	for rows.Next() {
		var l LibRow
		if err := rows.Scan(&l.ID, &l.Name, &l.RootPath, &l.Enabled, &l.AllowedExt, &l.Excluded,
			&l.SkipStart, &l.SkipEnd, &l.SortOrder); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func placeholders(n int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = "?"
	}
	return strings.Join(parts, ",")
}

func int64Slice(ids []int64) []any {
	out := make([]any, len(ids))
	for i, v := range ids {
		out[i] = v
	}
	return out
}

func walkLibrary(lib LibRow) ([]fileItem, error) {
	allowed := map[string]bool{}
	for _, e := range strings.Split(lib.AllowedExt, ",") {
		e = strings.ToLower(strings.TrimSpace(e))
		if e != "" {
			allowed[e] = true
		}
	}
	patterns := []string{}
	if err := jsonUnmarshalArray(lib.Excluded, &patterns); err != nil {
		patterns = nil
	}

	var out []fileItem
	err := filepath.WalkDir(lib.RootPath, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, rerr := filepath.Rel(lib.RootPath, path)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if rel != "." && isExcluded(rel, d.Name(), patterns) {
				return filepath.SkipDir
			}
			return nil
		}
		ext := extOf(d.Name())
		if !allowed[ext] {
			return nil
		}
		if isExcluded(rel, d.Name(), patterns) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		out = append(out, fileItem{
			path: path, name: d.Name(), ext: ext,
			size:  info.Size(),
			mtime: info.ModTime().Unix(),
		})
		return nil
	})
	return out, err
}

func addEvent(jobID int64, level, path, message string) {
	_, _ = db.Exec("INSERT INTO scan_events(job_id, level, path, message) VALUES(?, ?, ?, ?)",
		jobID, level, nullable(path), nullable(message))
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

type scanCounts struct {
	JobID         int64 `json:"jobId"`
	Scanned       int   `json:"scanned"`
	Added         int   `json:"added"`
	Updated       int   `json:"updated"`
	Skipped       int   `json:"skipped"`
	MarkedMissing int   `json:"markedMissing"`
	Restored      int   `json:"restored"`
	Failed        int   `json:"failed"`
	Probed        int   `json:"probed"`
	ProbeFailed   int   `json:"probeFailed"`
	MetaUpdated   int   `json:"metaUpdated"`
	Cleaned       int   `json:"cleaned"`
}

func upsertFile(lib LibRow, f fileItem, c *scanCounts) error {
	var (
		existingID, exSize, exMtime, exDur int64
		exTitle, exArtist                  sql.NullString
		titleManual, artistManual          int64
	)
	row := db.QueryRow(`SELECT id,size,mtime,duration_ms,title,artist,title_manual,artist_manual FROM tracks WHERE path=?`, f.path)
	err := row.Scan(&existingID, &exSize, &exMtime, &exDur, &exTitle, &exArtist, &titleManual, &artistManual)
	existing := err == nil
	if err != nil && err != sql.ErrNoRows {
		return err
	}

	fnArtist, fnTitle := parseFileName(f.name)
	changed := existing && (exSize != f.size || exMtime != f.mtime)
	needProbe := !existing || changed || exDur == 0

	var tags *tagInfo
	if needProbe {
		t, perr := parseTags(f.path)
		if perr == nil {
			tags = t
		}
	}

	var title, artist string
	if existing {
		if titleManual == 1 && exTitle.Valid {
			title = exTitle.String
		} else if tags != nil {
			title = bestTitle(tags.Title, f.name)
		} else {
			title = bestTitle(fnTitle, f.name)
		}
		if artistManual == 1 && exArtist.Valid {
			artist = exArtist.String
		} else if tags != nil {
			artist = cleanTitle(tags.Artist)
		} else {
			artist = cleanTitle(fnArtist)
		}
	} else {
		if tags != nil {
			title = bestTitle(tags.Title, f.name)
			artist = cleanTitle(tags.Artist)
		} else {
			title = bestTitle(fnTitle, f.name)
			artist = cleanTitle(fnArtist)
		}
	}

	if !existing {
		var dur int64
		var tSource any
		if tags != nil {
			dur = tags.DurationMS
			tSource = tags.TagSource
		}
		_, err := db.Exec(`INSERT INTO tracks
			(library_id,path,file_name,ext,size,mtime,duration_ms,title,artist,album,album_artist,
			 year,track_no,genre,tag_source,status,first_scanned_at,last_verified_at,last_scanned_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',datetime('now'),datetime('now'),datetime('now'))`,
			lib.ID, f.path, f.name, f.ext, f.size, f.mtime, dur,
			nullable(title), nullable(artist), nil, nil, nil, nil, nil, tSource)
		if err != nil {
			return err
		}
		c.Added++
		return nil
	}

	if changed || tags != nil {
		var dur int64
		var tSource any
		if tags != nil {
			dur = tags.DurationMS
			tSource = tags.TagSource
		} else {
			dur = exDur
		}
		_, err := db.Exec(`UPDATE tracks SET size=?,mtime=?,file_name=?,ext=?,
			duration_ms=CASE WHEN ?>0 THEN ? ELSE duration_ms END,
			title=?,artist=?,album=COALESCE(?,album),album_artist=COALESCE(?,album_artist),
			year=COALESCE(?,year),track_no=COALESCE(?,track_no),genre=COALESCE(?,genre),
			tag_source=COALESCE(?,tag_source),
			status='active',missing_reason=NULL,last_verified_at=datetime('now'),last_scanned_at=datetime('now'),
			updated_at=datetime('now') WHERE id=?`,
			f.size, f.mtime, f.name, f.ext,
			dur, dur,
			nullable(title), nullable(artist), nil, nil, nil, nil, nil, tSource, existingID)
		if err != nil {
			return err
		}
		if changed {
			c.Updated++
		} else {
			c.MetaUpdated++
		}
		return nil
	}

	_, _ = db.Exec("UPDATE tracks SET last_verified_at=datetime('now') WHERE id=?", existingID)
	c.Skipped++
	return nil
}

func verifyTrack(id int64, path string, c *scanCounts) {
	info, err := osStat(path)
	var status string
	_ = db.QueryRow("SELECT status FROM tracks WHERE id=?", id).Scan(&status)
	if err != nil {
		if status == "active" {
			reason := "文件不存在"
			if !isNotExist(err) {
				reason = err.Error()
			}
			_, _ = db.Exec(`UPDATE tracks SET status='missing',missing_reason=?,last_verified_at=datetime('now'),
				updated_at=datetime('now') WHERE id=?`, reason, id)
			c.MarkedMissing++
		}
		return
	}
	if status != "active" {
		_, _ = db.Exec(`UPDATE tracks SET status='active',missing_reason=NULL,size=?,mtime=?,
			last_verified_at=datetime('now'),updated_at=datetime('now') WHERE id=?`,
			info.Size(), info.ModTime().Unix(), id)
		c.Restored++
		return
	}
	_, _ = db.Exec("UPDATE tracks SET last_verified_at=datetime('now') WHERE id=?", id)
}

func fillMetadata(ids []int64, c *scanCounts) {
	q := "SELECT id,path,file_name,title_manual,artist_manual FROM tracks WHERE (duration_ms IS NULL OR duration_ms<=0 OR tag_source IS NULL OR tag_source='')"
	var rows *sql.Rows
	var err error
	if len(ids) > 0 {
		q += " AND library_id IN (" + placeholders(len(ids)) + ")"
		rows, err = db.Query(q, int64Slice(ids)...)
	} else {
		rows, err = db.Query(q)
	}
	if err != nil {
		return
	}
	type rowT struct {
		id, tm, am int64
		path, fn   string
	}
	var list []rowT
	for rows.Next() {
		var r rowT
		if err := rows.Scan(&r.id, &r.path, &r.fn, &r.tm, &r.am); err != nil {
			continue
		}
		list = append(list, r)
	}
	rows.Close()
	c.Probed += len(list)
	for _, r := range list {
		tags, err := parseTags(r.path)
		if err != nil || tags == nil {
			c.ProbeFailed++
			continue
		}
		_, err = db.Exec(`UPDATE tracks SET duration_ms=?,title=?,artist=?,album=COALESCE(?,album),
			album_artist=COALESCE(?,album_artist),year=COALESCE(?,year),track_no=COALESCE(?,track_no),
			genre=COALESCE(?,genre),tag_source=?,updated_at=datetime('now') WHERE id=?`,
			tags.DurationMS, nullable(tags.Title), nullable(tags.Artist), nil, nil, nil, nil, nil,
			tags.TagSource, r.id)
		if err == nil {
			c.MetaUpdated++
		}
	}
}

func cleanExisting(ids []int64, c *scanCounts) {
	q := "SELECT id,file_name,title,artist,album,album_artist,title_manual,artist_manual FROM tracks"
	var rows *sql.Rows
	var err error
	if len(ids) > 0 {
		q += " WHERE library_id IN (" + placeholders(len(ids)) + ")"
		rows, err = db.Query(q, int64Slice(ids)...)
	} else {
		rows, err = db.Query(q)
	}
	if err != nil {
		return
	}
	type rowT struct {
		id, tm, am int64
		fn, title, artist, album, aa string
	}
	var list []rowT
	for rows.Next() {
		var r rowT
		var title, artist, album, aa sql.NullString
		if err := rows.Scan(&r.id, &r.fn, &title, &artist, &album, &aa, &r.tm, &r.am); err != nil {
			continue
		}
		r.title = title.String
		r.artist = artist.String
		r.album = album.String
		r.aa = aa.String
		list = append(list, r)
	}
	rows.Close()
	for _, r := range list {
		title := r.title
		if r.tm != 1 {
			title = bestTitle(r.title, r.fn)
		}
		artist := r.artist
		if r.am != 1 {
			artist = cleanTitle(r.artist)
		}
		album := cleanTitle(r.album)
		aa := cleanTitle(r.aa)
		if title == r.title && artist == r.artist && album == r.album && aa == r.aa {
			continue
		}
		_, _ = db.Exec(`UPDATE tracks SET title=?,artist=?,album=?,album_artist=?,updated_at=datetime('now') WHERE id=?`,
			nullable(title), nullable(artist), nullable(album), nullable(aa), r.id)
		c.Cleaned++
	}
}

func runScan(mode string, libraryIDs []int64, triggeredBy string) (*scanCounts, error) {
	scanMu.Lock()
	if scanningNow {
		scanMu.Unlock()
		return nil, errConflict
	}
	scanningNow = true
	scanMu.Unlock()
	defer func() {
		scanMu.Lock()
		scanningNow = false
		scanMu.Unlock()
	}()

	res, err := db.Exec("INSERT INTO scan_jobs(job_type,status,triggered_by,libraries,started_at) VALUES(?, 'running', ?, ?, datetime('now'))",
		mode, triggeredBy, "["+strings.Join(stringsInt64(libraryIDs), ",")+"]")
	if err != nil {
		return nil, err
	}
	jobID, _ := res.LastInsertId()
	c := &scanCounts{JobID: jobID}

	// 任何意外 panic 都要把任务收尾，避免 scan_jobs 永远停在 running
	defer func() {
		if rec := recover(); rec != nil {
			_, _ = db.Exec("UPDATE scan_jobs SET status='failed',error=?,finished_at=datetime('now') WHERE id=?",
				"panic: "+fmt.Sprint(rec), jobID)
			panic(rec)
		}
	}()

	libs, err := libsScope(libraryIDs)
	if err != nil {
		failJob(jobID, err)
		return nil, err
	}
	if len(libs) == 0 {
		err := errNoLib
		failJob(jobID, err)
		return nil, err
	}
	libIds := make([]int64, 0, len(libs))
	for _, l := range libs {
		libIds = append(libIds, l.ID)
	}

	if mode == "incremental" || mode == "full" {
		for _, lib := range libs {
			files, err := walkLibrary(lib)
			if err != nil {
				c.Failed++
				addEvent(jobID, "error", lib.RootPath, err.Error())
				continue
			}
			c.Scanned += len(files)
			for _, f := range files {
				if err := upsertFile(lib, f, c); err != nil {
					c.Failed++
					addEvent(jobID, "error", f.path, err.Error())
				}
			}
		}
	}

	if mode == "incremental" || mode == "verify" || mode == "full" {
		rows, err := queryMaps("SELECT id,path FROM tracks WHERE library_id IN ("+placeholders(len(libIds))+")",
			int64Slice(libIds)...)
		if err == nil {
			for _, m := range rows {
				id, _ := m["id"].(int64)
				path, _ := m["path"].(string)
				verifyTrack(id, path, c)
			}
		}
	}

	if mode == "meta" || mode == "full" {
		fillMetadata(libIds, c)
	}
	if mode == "clean" || mode == "full" {
		cleanExisting(libIds, c)
	}

	note := "probed=" + itoa(int64(c.Probed)) + " meta_updated=" + itoa(int64(c.MetaUpdated)) +
		" probe_failed=" + itoa(int64(c.ProbeFailed)) + " cleaned=" + itoa(int64(c.Cleaned))
	_, _ = db.Exec(`UPDATE scan_jobs SET status='done',scanned=?,added=?,updated=?,skipped=?,marked_missing=?,
		restored=?,failed=?,note=?,finished_at=datetime('now') WHERE id=?`,
		c.Scanned, c.Added, c.Updated, c.Skipped, c.MarkedMissing, c.Restored, c.Failed, note, jobID)
	return c, nil
}

func failJob(jobID int64, err error) {
	_, _ = db.Exec("UPDATE scan_jobs SET status='failed',error=?,finished_at=datetime('now') WHERE id=?",
		err.Error(), jobID)
	addEvent(jobID, "error", "", err.Error())
}
