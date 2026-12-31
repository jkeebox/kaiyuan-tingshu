package main

import (
	"os"
	"regexp"
	"strings"

	"github.com/dhowden/tag"
)

func extOf(name string) string {
	i := strings.LastIndex(name, ".")
	if i < 0 {
		return ""
	}
	return strings.ToLower(name[i+1:])
}

var fnSplitRe = regexp.MustCompile(`\s[—–-]\s`)

func parseFileName(fileName string) (artist, title string) {
	stem := stripExt(fileName)
	parts := fnSplitRe.Split(stem, 2)
	if len(parts) >= 2 {
		return strings.TrimSpace(parts[0]), strings.TrimSpace(strings.Join(parts[1:], " - "))
	}
	return "", strings.TrimSpace(stem)
}

func stripExt(name string) string {
	i := strings.LastIndex(name, ".")
	if i < 0 {
		return name
	}
	return name[:i]
}

var noisePatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(?:https?://|www\.)[^\s丨|｜、,，;；。()（）<>《》]+`),
	regexp.MustCompile(`(?i)[A-Za-z0-9][A-Za-z0-9.-]*\.(?:com|cn|net|top|vip|xyz|cc|org|io|me|tv|info|site|club|shop|link|app)\b`),
	regexp.MustCompile(`(?:扣扣|扣扣群|Q群|企鹅|QQ|qq|微信|weixin|wechat|公众号|vx|VX|wx)\s*[=:：号]?\s*[0-9A-Za-z_-]*`),
	regexp.MustCompile(`(?:趣音网|听书网|评书网|有声书网|书音网|懒人听书|相声网|评书馆)`),
	regexp.MustCompile(`(?i)(?:https?|www)`),
	regexp.MustCompile(`[（(]\s*[)）]`),
}

var edgePunct = regexp.MustCompile(`^[\s\-–—－_=＝:：,，、;；.。·~～|丨｜/\\[\]【】（）()]+|[\s\-–—－_=＝:：,，、;；.。·~～|丨｜/\\[\]【】（）()]+$`)

func cleanTitle(raw string) string {
	if raw == "" {
		return ""
	}
	s := raw
	for _, re := range noisePatterns {
		s = re.ReplaceAllString(s, " ")
	}
	s = strings.NewReplacer("丨", " ", "|", " ", "｜", " ").Replace(s)
	s = regexp.MustCompile(`[_=＝:：]{2,}`).ReplaceAllString(s, " ")
	s = regexp.MustCompile(`\s{2,}`).ReplaceAllString(s, " ")
	s = edgePunct.ReplaceAllString(s, "")
	if !strings.Contains(s, "【") {
		s = strings.ReplaceAll(s, "】", " ")
	}
	if !strings.Contains(s, "[") {
		s = strings.ReplaceAll(s, "]", " ")
	}
	if !strings.Contains(s, "】") {
		s = strings.ReplaceAll(s, "【", " ")
	}
	if !strings.Contains(s, "]") {
		s = strings.ReplaceAll(s, "[", " ")
	}
	s = regexp.MustCompile(`\s{2,}`).ReplaceAllString(s, " ")
	s = edgePunct.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

var epNoRe = regexp.MustCompile(`^\s*(\d{2,5})`)

func episodeNoOf(fileName string) string {
	if m := epNoRe.FindStringSubmatch(fileName); m != nil {
		return m[1]
	}
	return ""
}

var leadNoRe = regexp.MustCompile(`^\s*\d{2,5}[\s—–\-_]*`)

func titleFromFileName(fileName string) string {
	stem := leadNoRe.ReplaceAllString(stripExt(fileName), "")
	return cleanTitle(stem)
}

func noiseOnly(s string) bool {
	return s == "" || regexp.MustCompile(`^[\d\s.·\-—_]+$`).MatchString(s)
}

func bestTitle(rawTitle, fileName string) string {
	no := episodeNoOf(fileName)
	fromTag := cleanTitle(rawTitle)
	if !noiseOnly(fromTag) {
		return fromTag
	}
	fromName := titleFromFileName(fileName)
	if !noiseOnly(fromName) {
		return fromName
	}
	if no != "" {
		return "第 " + no + " 集"
	}
	return fromTag
}

// ---------------- 标签/时长（纯 Go，无 ffprobe） ----------------

type tagInfo struct {
	DurationMS  int64
	Title       string
	Artist      string
	Album       string
	AlbumArtist string
	Year        string
	TrackNo     string
	Genre       string
	TagSource   string
}

func parseTags(absPath string) (*tagInfo, error) {
	f, err := os.Open(absPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	info := &tagInfo{TagSource: "go-tags"}
	if m, err := tag.ReadFrom(f); err == nil {
		info.Title = cleanTitle(m.Title())
		info.Artist = cleanTitle(m.Artist())
		info.Album = cleanTitle(m.Album())
		info.AlbumArtist = cleanTitle(m.AlbumArtist())
		if y := m.Year(); y > 0 {
			info.Year = itoa(int64(y))
		}
		info.Genre = cleanTitle(m.Genre())
		if t, _ := m.Track(); t > 0 {
			info.TrackNo = itoa(int64(t))
		}
	}
	dur, err := mp3Duration(absPath)
	if err != nil {
		return nil, err
	}
	info.DurationMS = dur
	return info, nil
}

// ---------------- glob 排除 ----------------

func compileGlob(pattern string) *regexp.Regexp {
	re := strings.TrimSpace(pattern)
	re = regexp.QuoteMeta(re)
	re = strings.ReplaceAll(re, `\*\*`, "::DOUBLE::")
	re = strings.ReplaceAll(re, `\*`, "[^/]*")
	re = strings.ReplaceAll(re, "::DOUBLE::", ".*")
	re = strings.ReplaceAll(re, `\?`, "[^/]")
	return regexp.MustCompile("(?i)^" + re + "$")
}

func globMatch(rel string, patterns []string) bool {
	for _, p := range patterns {
		if compileGlob(p).MatchString(rel) {
			return true
		}
	}
	return false
}

func isExcluded(rel, baseName string, patterns []string) bool {
	if strings.Contains(rel, "/.") || strings.HasPrefix(rel, ".") {
		return true
	}
	if globMatch(rel, patterns) {
		return true
	}
	if baseName != "" && globMatch(baseName, patterns) {
		return true
	}
	return false
}
