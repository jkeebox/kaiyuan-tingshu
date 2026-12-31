package main

import (
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
)

// 构建时注入：-ldflags "-X main.AppVersion=1.1.5 -X main.BuildID=..."
var AppVersion = "dev"
var BuildID = "0"

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func main() {
	// 同时兼容商店容器（KY_*）与早期 compose（NORM_ROOT / KY_AUTO_SCAN_MIN）
	norm := strings.TrimSpace(os.Getenv("KY_NORM_ROOT"))
	if norm == "" {
		norm = strings.TrimSpace(os.Getenv("NORM_ROOT"))
	}
	autoScan := strings.TrimSpace(os.Getenv("KY_AUTO_SCAN")) == "1"
	autoMin, _ := strconv.Atoi(strings.TrimSpace(os.Getenv("KY_AUTO_SCAN_MIN")))
	if autoMin > 0 {
		autoScan = true
	}
	cfg := &Config{
		Port:       env("PORT", "10530"),
		DataDir:    env("DATA_DIR", "/app/data"),
		DBPath:     strings.TrimSpace(os.Getenv("DB_PATH")),
		CfgDir:     env("KY_CFG_DIR", "/app/cfg"),
		NormRoot:   norm,
		Socket:     strings.TrimSpace(os.Getenv("KY_SOCKET")),
		Base:       strings.TrimSpace(os.Getenv("KY_BASE")),
		HostLib:    strings.TrimSpace(os.Getenv("KY_HOST_LIB")),
		DefaultLib: strings.TrimSpace(os.Getenv("KY_DEFAULT_LIB")),
		AutoScan:   autoScan,
		AutoScanMin: autoMin,
	}
	if cfg.DBPath == "" {
		cfg.DBPath = cfg.DataDir + "/kaiyuan-tingshu.db"
	}
	cfgGlobal = cfg

	if err := openDB(cfg); err != nil {
		log.Fatalf("open db: %v", err)
	}
	loadAuth()
	registerRoutes(cfg)

	handler := http.HandlerFunc(cfg.handle)

	if cfg.Socket != "" {
		// 飞牛网关模式：unix socket 对外 + 容器内 TCP 仅 127.0.0.1
		_ = os.Remove(cfg.Socket)
		sockLn, err := net.Listen("unix", cfg.Socket)
		if err != nil {
			log.Fatalf("listen unix: %v", err)
		}
		if err := os.Chmod(cfg.Socket, 0o666); err != nil {
			log.Printf("chmod socket: %v", err)
		}
		go func() {
			log.Printf("listening unix:%s", cfg.Socket)
			if err := http.Serve(sockLn, handler); err != nil {
				log.Fatalf("serve unix: %v", err)
			}
		}()
		go bootstrap(cfg)
		tcpLn, err := net.Listen("tcp", "127.0.0.1:"+cfg.Port)
		if err != nil {
			log.Fatalf("listen tcp: %v", err)
		}
		log.Printf("listening 127.0.0.1:%s (self-check only)", cfg.Port)
		log.Fatal(http.Serve(tcpLn, handler))
	}

	go bootstrap(cfg)
	ln, err := net.Listen("tcp", ":"+cfg.Port)
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	log.Printf("listening :%s", cfg.Port)
	log.Fatal(http.Serve(ln, handler))
}
