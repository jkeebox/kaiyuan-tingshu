package main

import (
	"net/http"
	"regexp"
	"strings"
)

type Config struct {
	Port        string
	DataDir     string
	DBPath      string
	CfgDir      string
	NormRoot    string
	Socket      string
	Base        string
	HostLib     string
	DefaultLib  string
	AutoScan    bool
	AutoScanMin int
}

var appPrefixRe = regexp.MustCompile(`^/app/[^/]+(/.*)?$`)

func (c *Config) handle(w http.ResponseWriter, r *http.Request) {
	// 网关子路径前缀剥离：先按注入的 KY_BASE，再兜底 /app/<name>
	if c.Base != "" {
		b := strings.TrimRight(c.Base, "/")
		if r.URL.Path == b {
			r.URL.Path = "/"
		} else if strings.HasPrefix(r.URL.Path, b+"/") {
			r.URL.Path = r.URL.Path[len(b):]
		}
	}
	if m := appPrefixRe.FindStringSubmatch(r.URL.Path); m != nil {
		if m[1] == "" {
			r.URL.Path = "/"
		} else {
			r.URL.Path = m[1]
		}
	}

	if strings.HasPrefix(r.URL.Path, "/api/") {
		c.routeAPI(w, r)
		return
	}
	if !isAuthed(r) {
		serveLogin(c, w)
		return
	}
	serveStatic(c, w, r)
}
