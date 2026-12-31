package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/crypto/scrypt"
)

type authFile struct {
	V         int    `json:"v"`
	Salt      string `json:"salt"`
	Hash      string `json:"hash"`
	Secret    string `json:"secret"`
	CreatedAt string `json:"createdAt"`
}

var AUTH *authFile
var authPath string

func loadAuth() {
	authPath = filepath.Join(cfgGlobal.CfgDir, "auth.json")
	data, err := os.ReadFile(authPath)
	if err != nil {
		AUTH = nil
		return
	}
	var a authFile
	if err := json.Unmarshal(data, &a); err != nil || a.Salt == "" || a.Hash == "" || a.Secret == "" {
		AUTH = nil
		return
	}
	AUTH = &a
}

func scryptHash(password, saltHex string) (string, error) {
	salt, err := hex.DecodeString(saltHex)
	if err != nil {
		return "", err
	}
	dk, err := scrypt.Key([]byte(password), salt, 1<<14, 8, 1, 32)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(dk), nil
}

func saveAuth(password string) error {
	saltB := make([]byte, 16)
	if _, err := rand.Read(saltB); err != nil {
		return err
	}
	secretB := make([]byte, 32)
	if _, err := rand.Read(secretB); err != nil {
		return err
	}
	salt := hex.EncodeToString(saltB)
	hash, err := scryptHash(password, salt)
	if err != nil {
		return err
	}
	AUTH = &authFile{
		V: 1, Salt: salt, Hash: hash,
		Secret:    hex.EncodeToString(secretB),
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := os.MkdirAll(cfgGlobal.CfgDir, 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(AUTH)
	if err != nil {
		return err
	}
	return os.WriteFile(authPath, data, 0o600)
}

func parseCookies(r *http.Request) map[string]string {
	out := map[string]string{}
	for _, c := range r.Cookies() {
		out[c.Name] = c.Value
	}
	return out
}

func signSess(exp string) string {
	mac := hmac.New(sha256.New, mustHex(AUTH.Secret))
	mac.Write([]byte(exp))
	return exp + "." + hex.EncodeToString(mac.Sum(nil))
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		return []byte(s)
	}
	return b
}

func isAuthed(r *http.Request) bool {
	if AUTH == nil {
		return false
	}
	raw := parseCookies(r)["ky_sess"]
	dot := -1
	for i := 0; i < len(raw); i++ {
		if raw[i] == '.' {
			dot = i
			break
		}
	}
	if dot <= 0 {
		return false
	}
	expStr := raw[:dot]
	var exp int64
	if _, err := fmtSscan(expStr, &exp); err != nil || exp < time.Now().UnixMilli() {
		return false
	}
	mac := hmac.New(sha256.New, mustHex(AUTH.Secret))
	mac.Write([]byte(expStr))
	want := hex.EncodeToString(mac.Sum(nil))
	got := raw[dot+1:]
	return hmac.Equal([]byte(got), []byte(want))
}

const cookieAttrs = "; Path=/; HttpOnly; SameSite=Lax"

func setSessCookie(w http.ResponseWriter, days int) {
	exp := time.Now().UnixMilli() + int64(days)*86400000
	cookie := "ky_sess=" + signSess(itoa(exp)) + "; Max-Age=" + itoa(int64(days*86400)) + cookieAttrs
	w.Header().Add("Set-Cookie", cookie)
}

func clearSessCookie(w http.ResponseWriter) {
	w.Header().Add("Set-Cookie", "ky_sess=; Max-Age=0"+cookieAttrs)
}

// 登录失败限速
var (
	failMu  sync.Mutex
	failMap = map[string]*failRec{}
)

type failRec struct {
	n  int
	ts time.Time
}

func failKey(r *http.Request) string {
	host, _, err := netSplitHostPort(r.RemoteAddr)
	if err != nil {
		return "unix"
	}
	return host
}

func tooManyFails(r *http.Request) bool {
	k := failKey(r)
	failMu.Lock()
	defer failMu.Unlock()
	rec := failMap[k]
	if rec == nil {
		return false
	}
	if time.Since(rec.ts) > 10*time.Minute {
		delete(failMap, k)
		return false
	}
	return rec.n >= 10
}

func noteFail(r *http.Request) {
	k := failKey(r)
	failMu.Lock()
	defer failMu.Unlock()
	rec := failMap[k]
	if rec == nil || time.Since(rec.ts) > 10*time.Minute {
		failMap[k] = &failRec{n: 1, ts: time.Now()}
		return
	}
	rec.n++
	rec.ts = time.Now()
}

const minPW = 6
const maxPW = 128

func pwOK(pw string) bool {
	return len(pw) >= minPW && len(pw) <= maxPW
}

func verifyPassword(pw string) bool {
	if AUTH == nil {
		return false
	}
	got, err := scryptHash(pw, AUTH.Salt)
	if err != nil {
		return false
	}
	return hmac.Equal([]byte(got), []byte(AUTH.Hash))
}
