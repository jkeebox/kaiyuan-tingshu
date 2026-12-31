package main

import (
	"bytes"
	"embed"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

//go:embed web/index.html web/login.html
var webFS embed.FS

var volPrefixRe = regexp.MustCompile(`^/vol[0-9]+/1000/`)

func audioDirOverride() string {
	data, err := os.ReadFile(filepath.Join(cfgGlobal.CfgDir, "audio_dir"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func readWeb(name string) ([]byte, error) {
	data, err := webFS.ReadFile("web/" + filepath.ToSlash(name))
	if err != nil {
		return nil, err
	}
	hostPath := audioDirOverride()
	if hostPath == "" {
		hostPath = cfgGlobal.HostLib
	}
	hint := hostPath
	if volPrefixRe.MatchString(hint) {
		hint = "我的文件/" + volPrefixRe.ReplaceAllString(hint, "")
	}
	s := string(data)
	repl := strings.NewReplacer(
		"__KY_DIR__", hostPath,
		"__KY_HINT__", hint,
		"__KY_BASE__", cfgGlobal.Base,
		"__KY_VER__", AppVersion,
		"__KY_NEED_SETUP__", bool01(AUTH == nil),
	)
	return []byte(repl.Replace(s)), nil
}

func bool01(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

func serveStatic(c *Config, w http.ResponseWriter, r *http.Request) {
	p := strings.SplitN(r.URL.Path, "?", 2)[0]
	if p == "" {
		p = "/"
	}
	if strings.Contains(p, "\x00") {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	clean := path.Clean(p)
	rel := strings.TrimPrefix(clean, "/")
	if rel == "" {
		rel = "index.html"
	}
	// 目录穿越防护：embed 路径必须在 web/ 下
	if strings.HasPrefix(rel, "..") || strings.Contains(rel, "../") {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	var data []byte
	var err error
	if strings.HasSuffix(rel, ".html") {
		data, err = readWeb(rel)
	} else {
		data, err = webFS.ReadFile("web/" + rel)
	}
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	ctype := "text/plain"
	switch path.Ext(rel) {
	case ".html":
		ctype = "text/html; charset=utf-8"
	case ".js":
		ctype = "text/javascript"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = bytes.NewReader(data).WriteTo(w)
}

func serveLogin(c *Config, w http.ResponseWriter) {
	data, err := readWeb("login.html")
	if err != nil {
		http.Error(w, "login page missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(data)
}
