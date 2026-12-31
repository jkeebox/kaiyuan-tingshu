package main

import (
	"net/http"
	"os"
)

var mimeMap = map[string]string{
	"mp3": "audio/mpeg", "flac": "audio/flac", "ogg": "audio/ogg", "m4a": "audio/mp4",
	"wav": "audio/wav", "opus": "audio/ogg", "aac": "audio/aac", "ape": "audio/ape", "wma": "audio/x-ms-wma",
}

// 只播原始文件：不再有“标准化副本”第二目录，音量提升一律由前端增益完成。
func handleStream(c *Config, w http.ResponseWriter, r *http.Request, id int64) {
	var trackPath, ext string
	err := db.QueryRow(`SELECT path,ext FROM tracks WHERE id=?`, id).Scan(&trackPath, &ext)
	if err != nil {
		writeJSON(w, http.StatusNotFound, envelope{Code: 404, Message: "track not found"})
		return
	}

	ctype := mimeMap[ext]
	if ctype == "" {
		ctype = "application/octet-stream"
	}

	f, err := os.Open(trackPath)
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
	// ServeContent 原生处理 Range/206/416
	http.ServeContent(w, r, st.Name(), st.ModTime(), f)
}
