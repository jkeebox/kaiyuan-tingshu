package main

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"strconv"
)

var cfgGlobal *Config

var errConflict = errors.New("scan already in progress")
var errNoLib = errors.New("没有启用的媒体库")

func itoa(v int64) string { return strconv.FormatInt(v, 10) }

func fmtSscan(s string, v *int64) (int, error) {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, err
	}
	*v = n
	return 1, nil
}

func netSplitHostPort(addr string) (string, string, error) {
	return net.SplitHostPort(addr)
}

func jsonUnmarshalArray(s string, v *[]string) error {
	return json.Unmarshal([]byte(s), v)
}

func osStat(path string) (os.FileInfo, error) { return os.Stat(path) }

func isNotExist(err error) bool { return os.IsNotExist(err) }

func stringsInt64(ids []int64) []string {
	out := make([]string, len(ids))
	for i, v := range ids {
		out[i] = strconv.FormatInt(v, 10)
	}
	return out
}

