// 元数据解析：文件名兜底 + ffprobe 真实标签（时长/标题/作者/专辑/音轨号等）
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 20000);

export function extOf(fileName) {
  const i = fileName.lastIndexOf('.');
  return i >= 0 ? fileName.slice(i + 1).toLowerCase() : '';
}

export function parseFileName(fileName) {
  const stem = fileName.replace(/\.[^.]+$/, '');
  const m = stem.split(/\s[—–-]\s/);
  if (m.length >= 2) {
    return { artist: m[0].trim(), title: m.slice(1).join(' - ').trim() };
  }
  return { artist: '', title: stem.trim() };
}

/* ---------- 标题清洗：剥离资源站水印、网址、联系方式 ---------- */

// 依次抹掉的噪音：URL / 裸域名 / QQ·微信等联系方式 / 常见资源站名 / 空括号
const NOISE_PATTERNS = [
  /(?:https?:\/\/|www\.)[^\s丨|｜、,，;；，。()（）<>《》]+/gi,
  /[A-Za-z0-9][A-Za-z0-9.-]*\.(?:com|cn|net|top|vip|xyz|cc|org|io|me|tv|info|site|club|shop|link|app)\b/gi,
  /(?:扣扣|扣扣群|Q群|企鹅|QQ|qq|微信|weixin|wechat|公众号|vx|VX|wx)\s*[=:：号]?\s*[0-9A-Za-z_-]*/g,
  /(?:趣音网|听书网|评书网|有声书网|书音网|懒人听书|相声网|评书馆)/g,
  /(?:https?|www)/gi,
  /[（(]\s*[)）]/g
];

const EDGE_PUNCT = /^[\s\-–—－_=＝:：,，、;；.。·~～|丨｜/\\[\]【】（）()]+|[\s\-–—－_=＝:：,，、;；.。·~～|丨｜/\\[\]【】（）()]+$/g;

/** 去掉水印/网址/联系方式，返回干净的标题；全被抹掉时返回 '' */
export function cleanTitle(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw);
  for (const re of NOISE_PATTERNS) s = s.replace(re, ' ');
  s = s.replace(/[丨|｜]+/g, ' ');
  s = s.replace(/[_=＝:：]{2,}/g, ' ');
  s = s.replace(/\s{2,}/g, ' ');
  s = s.replace(EDGE_PUNCT, '');
  // 落单的括号：另一半已经被当噪音删掉了
  if (!s.includes('【')) s = s.replace(/】/g, ' ');
  if (!s.includes('[')) s = s.replace(/\]/g, ' ');
  if (!s.includes('】')) s = s.replace(/【/g, ' ');
  if (!s.includes(']')) s = s.replace(/\[/g, ' ');
  s = s.replace(/\s{2,}/g, ' ');
  s = s.replace(EDGE_PUNCT, '');
  return s.trim();
}

/** 文件名 → 集号（0001 这类） */
export function episodeNoOf(fileName) {
  const m = /^\s*(\d{2,5})/.exec(fileName || '');
  return m ? m[1] : '';
}

/** 从文件名去掉序号前缀后的干净标题 */
export function titleFromFileName(fileName) {
  const stem = String(fileName || '').replace(/\.[^.]+$/, '').replace(/^\s*\d{2,5}[\s—–\-_]*/, '');
  return cleanTitle(stem);
}

/**
 * 综合得出展示用标题：优先标签清洗结果，其次文件名清洗结果，
 * 两者都只剩数字时用「第 XXXX 集」。
 */
export function bestTitle(rawTitle, fileName) {
  const no = episodeNoOf(fileName);
  const isNoiseOnly = (s) => !s || /^[\d\s.·\-—_]+$/.test(s);
  const fromTag = cleanTitle(rawTitle);
  if (!isNoiseOnly(fromTag)) return fromTag;
  const fromName = titleFromFileName(fileName);
  if (!isNoiseOnly(fromName)) return fromName;
  if (no) return `第 ${no} 集`;
  return fromTag || fromName || '';
}

let probeAvailable = null;
export async function ffprobeAvailable() {
  if (probeAvailable !== null) return probeAvailable;
  try {
    await execFileAsync(FFPROBE, ['-version'], { timeout: 5000 });
    probeAvailable = true;
  } catch {
    probeAvailable = false;
  }
  return probeAvailable;
}

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s) out[String(k).toLowerCase()] = s;
  }
  return out;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function pick(obj, keys) {
  for (const k of keys) if (obj[k]) return obj[k];
  return null;
}

/**
 * 用 ffprobe 读取真实时长与标签。失败（无 ffprobe / 文件损坏 / 超时）返回 null，
 * 调用方保持原值，不做破坏性覆盖。
 */
export async function parseTags(absPath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error', '-hide_banner', '-print_format', 'json',
      '-show_format', '-show_streams', absPath
    ], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });

    const info = JSON.parse(stdout || '{}');
    const fmt = info.format || {};
    const fmtTags = lowerKeys(fmt.tags);
    const streams = Array.isArray(info.streams) ? info.streams : [];
    const audio = streams.find((s) => s.codec_type === 'audio') || {};
    const aTags = lowerKeys(audio.tags);

    let durationMs = Math.round(toNum(fmt.duration) * 1000);
    if (!durationMs && audio.duration) durationMs = Math.round(toNum(audio.duration) * 1000);
    if (!durationMs && audio.duration_ts && audio.time_base) {
      const [num, den] = String(audio.time_base).split('/').map(Number);
      if (num && den) durationMs = Math.round((toNum(audio.duration_ts) * num / den) * 1000);
    }
    if (!durationMs) return null;

    return {
      tag_source: 'ffprobe',
      duration_ms: durationMs,
      title: cleanTitle(pick(fmtTags, ['title']) || pick(aTags, ['title'])),
      artist: cleanTitle(pick(fmtTags, ['artist', 'album_artist', 'albumartist', 'author']) || pick(aTags, ['artist'])),
      album: cleanTitle(pick(fmtTags, ['album'])),
      album_artist: cleanTitle(pick(fmtTags, ['album_artist', 'albumartist'])),
      year: pick(fmtTags, ['date', 'year']),
      track_no: pick(fmtTags, ['track', 'tracknumber']),
      genre: cleanTitle(pick(fmtTags, ['genre'])),
      bit_rate: toNum(fmt.bit_rate) || toNum(audio.bit_rate) || 0
    };
  } catch {
    return null;
  }
}
