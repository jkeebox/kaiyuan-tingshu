package main

import (
	"database/sql"
	"net/http"
	"os"
	"strings"
)

var mimeMap = map[string]string{
	"mp3": "audio/mpeg", "flac": "audio/flac", "ogg": "audio/ogg", "m4a": "audio/mp4",
	"wav": "audio/wav", "opus": "audio/ogg", "aac": "audio/aac", "ape": "audio/ape", "wma": "audio/x-ms-wma",
}

func normPathFor(libraryRoot, trackPath, normRoot string) string {
	if normRoot == "" || !strings.HasPrefix(trackPath, libraryRoot) {
		return ""
	}
	rel := strings.TrimPrefix(trackPath, libraryRoot)
	rel = strings.TrimLeft(rel, `/\`)
	dot := strings.LastIndex(rel, ".")
	if dot >= 0 {
		rel = rel[:dot]
	}
	return normRoot + "/" + rel + ".mp3"
}

func handleStream(c *Config, w http.ResponseWriter, r *http.Request, id int64) {
	var trackPath, ext string
	var libRoot sql.NullString
	err := db.QueryRow(`SELECT t.path,t.ext,l.root_path FROM tracks t
		LEFT JOIN libraries l ON l.id=t.library_id WHERE t.id=?`, id).
		Scan(&trackPath, &ext, &libRoot)
	if err != nil {
		writeJSON(w, http.StatusNotFound, envelope{Code: 404, Message: "track not found"})
		return
	}

	filePath := trackPath
	ctype := mimeMap[ext]
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	variant := "orig"

	if !regexpVorig(r.URL.RawQuery) {
		if cand := normPathFor(libRoot.String, trackPath, c.NormRoot); cand != "" {
			if st, err := os.Stat(cand); err == nil && st.Size() > 0 {
				filePath = cand
				ctype = "audio/mpeg"
				variant = "norm"
			}
		}
	}

	f, err := os.Open(filePath)
	if err != nil {
		writeJSON(w, http.StatusNotFound, envelope{Code: 404, Message: "file missing"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeJSON(w, http.StatusNotFound, envelope{Code: 404, Message: "file missing"})
		return
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "private, max-age=0")
	w.Header().Set("X-Audio-Variant", variant)
	// ServeContent 原生处理 Range/206/416，与旧实现行为一致
	http.ServeContent(w, r, st.Name(), st.ModTime(), f)
}

func regexpVorig(rawQuery string) bool {
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "v=orig" || strings.HasPrefix(part, "v=orig&") {
			return true
		}
	}
	return false
}
