package main

import (
	"strconv"
	"time"
)

type autoConf struct {
	en   bool
	min  int
	mode string
}

func autoScanConf() autoConf {
	en := getSetting("auto_scan_enabled") == "true"
	min, _ := strconv.Atoi(getSetting("auto_scan_interval_min"))
	if min < 1 {
		min = 30
	}
	mode := getSetting("auto_scan_mode")
	if mode != "incremental" && mode != "full" && mode != "verify" {
		mode = "incremental"
	}
	return autoConf{en, min, mode}
}

func resetAutoScanClock() {
	conf := autoScanConf()
	if conf.en {
		setSetting("next_auto_scan_at", time.Now().Add(time.Duration(conf.min)*time.Minute).UTC().Format(time.RFC3339))
	} else {
		setSetting("next_auto_scan_at", "")
	}
}

func autoScanTick() {
	conf := autoScanConf()
	if !conf.en {
		if getSetting("next_auto_scan_at") != "" {
			setSetting("next_auto_scan_at", "")
		}
		return
	}
	next, err := time.Parse(time.RFC3339, getSetting("next_auto_scan_at"))
	if err != nil {
		resetAutoScanClock()
		return
	}
	if time.Now().Before(next) {
		return
	}
	if isScanning() {
		return
	}
	rows, err := db.Query("SELECT id FROM libraries WHERE enabled=1")
	if err != nil {
		return
	}
	var ids []int64
	for rows.Next() {
		var id int64
		_ = rows.Scan(&id)
		ids = append(ids, id)
	}
	rows.Close()
	setSetting("next_auto_scan_at", time.Now().Add(time.Duration(conf.min)*time.Minute).UTC().Format(time.RFC3339))
	if len(ids) == 0 {
		return
	}
	_, _ = runScan(conf.mode, ids, "auto")
}

func bootstrap(c *Config) {
	// 默认库：库表为空且 KY_DEFAULT_LIB 目录存在 → 自动建库
	if c.DefaultLib != "" {
		var n int64
		_ = db.QueryRow("SELECT COUNT(*) FROM libraries").Scan(&n)
		if n == 0 {
			if st, err := osStat(c.DefaultLib); err == nil && st.IsDir() {
				_, _ = db.Exec(`INSERT INTO libraries(name,root_path,allowed_ext,excluded,skip_start_sec,skip_end_sec)
					VALUES('有声书', ?, 'mp3,flac,ogg,m4a,wav,opus,aac,ape,wma', '[]', 0, 0)`, c.DefaultLib)
			}
		}
	}
	if c.AutoScan && getSetting("auto_scan_env_seeded") != "1" {
		setSetting("auto_scan_enabled", "true")
		setSetting("auto_scan_env_seeded", "1")
	}
	if c.AutoScanMin > 0 && getSetting("auto_scan_min_env_seeded") != "1" {
		setSetting("auto_scan_enabled", "true")
		setSetting("auto_scan_interval_min", strconv.Itoa(c.AutoScanMin))
		setSetting("auto_scan_min_env_seeded", "1")
	}
	conf := autoScanConf()
	if conf.en && getSetting("next_auto_scan_at") == "" {
		resetAutoScanClock()
	}
	if c.AutoScan {
		rows, _ := db.Query("SELECT id FROM libraries WHERE enabled=1")
		var ids []int64
		if rows != nil {
			for rows.Next() {
				var id int64
				_ = rows.Scan(&id)
				ids = append(ids, id)
			}
			rows.Close()
		}
		if len(ids) > 0 && !isScanning() {
			go func() { _, _ = runScan("incremental", ids, "boot") }()
		}
	}
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for range t.C {
			autoScanTick()
		}
	}()
}
