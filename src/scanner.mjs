import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { db } from './db.mjs';
import { extOf, parseFileName, parseTags, cleanTitle, bestTitle } from './meta.mjs';
import { isExcluded } from './glob.mjs';

let running = false;
export function isScanning() { return running; }

function libsScope(libraryIds) {
  if (libraryIds && libraryIds.length) {
    return db.prepare('SELECT * FROM libraries WHERE id IN (' + libraryIds.map(() => '?').join(',') + ') AND enabled = 1').all(...libraryIds);
  }
  return db.prepare('SELECT * FROM libraries WHERE enabled = 1').all();
}

async function walkLibrary(lib) {
  const allowed = lib.allowed_ext.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  let excluded = [];
  try { excluded = JSON.parse(lib.excluded || '[]'); } catch { excluded = []; }

  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      addEvent(currentJobId, 'error', dir, '无法读取目录: ' + e.message);
      return;
    }
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      const rel = relative(lib.root_path, abs);
      if (ent.isDirectory()) {
        if (!isExcluded(rel, excluded, ent.name)) await walk(abs);
      } else if (ent.isFile()) {
        const ext = extOf(ent.name);
        if (!allowed.includes(ext)) continue;
        if (isExcluded(rel, excluded, ent.name)) continue;
        let st;
        try { st = await fs.stat(abs); } catch (e) {
          addEvent(currentJobId, 'error', abs, 'stat 失败: ' + e.message);
          continue;
        }
        out.push({ path: abs, name: ent.name, ext, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
      }
    }
  }
  await walk(lib.root_path);
  return out;
}

let currentJobId = null;

function addEvent(jobId, level, path, message) {
  db.prepare('INSERT INTO scan_events(job_id, level, path, message) VALUES (?, ?, ?, ?)')
    .run(jobId, level, path ?? null, message ?? '');
}

const selByPath = db.prepare('SELECT * FROM tracks WHERE path = ?');
const insTrack = db.prepare(`INSERT INTO tracks
  (library_id, path, file_name, ext, size, mtime, duration_ms, title, artist, album, album_artist,
   year, track_no, genre, tag_source, status, first_scanned_at, last_verified_at, last_scanned_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'), datetime('now'))`);
const updTrack = db.prepare(`UPDATE tracks SET size=?, mtime=?, file_name=?, ext=?,
  duration_ms=CASE WHEN ?>0 THEN ? ELSE duration_ms END,
  title=?, artist=?, album=COALESCE(?, album), album_artist=COALESCE(?, album_artist),
  year=COALESCE(?, year), track_no=COALESCE(?, track_no), genre=COALESCE(?, genre),
  tag_source=COALESCE(?, tag_source),
  status='active', missing_reason=NULL, last_verified_at=datetime('now'), last_scanned_at=datetime('now'),
  updated_at=datetime('now') WHERE id=?`);
const touchTrack = db.prepare(`UPDATE tracks SET last_verified_at=datetime('now') WHERE id=?`);

/**
 * 新增/更新单条音轨。标签解析只在「新文件 / 文件变化 / 库里还没有时长」时触发，
 * 避免每次增量扫描都对整库跑一遍 ffprobe。
 */
async function upsertFile(lib, file, counts) {
  const existing = selByPath.get(file.path);
  const fn = parseFileName(file.name);
  const changed = !!existing && (existing.size !== file.size || existing.mtime !== file.mtime);
  const needProbe = !existing || changed || !existing.duration_ms;
  const tags = needProbe ? await parseTags(file.path) : null;

  const title = existing && existing.title_manual ? existing.title : bestTitle(tags?.title || fn.title, file.name);
  const artist = existing && existing.artist_manual ? existing.artist : (cleanTitle(tags?.artist || fn.artist) || null);

  if (!existing) {
    insTrack.run(lib.id, file.path, file.name, file.ext, file.size, file.mtime,
      tags?.duration_ms || 0, title, artist, tags?.album || null, tags?.album_artist || null,
      tags?.year || null, tags?.track_no || null, tags?.genre || null, tags?.tag_source || 'file_name');
    counts.added++;
    return;
  }

  if (changed || tags) {
    updTrack.run(file.size, file.mtime, file.name, file.ext,
      tags?.duration_ms || 0, tags?.duration_ms || 0,
      title, artist, tags?.album || null, tags?.album_artist || null,
      tags?.year || null, tags?.track_no || null, tags?.genre || null,
      tags?.tag_source || null, existing.id);
    if (changed) counts.updated++;
    else counts.metaUpdated = (counts.metaUpdated || 0) + 1;
    return;
  }

  touchTrack.run(existing.id);
  counts.skipped++;
}

/** 只补标签/时长：挑没有时长或没走过 ffprobe 的记录，逐条解析。 */
async function fillMetadata(libIds, counts) {
  const ids = libIds.length ? libIds : [-1];
  const rows = db.prepare(`SELECT id, path, file_name, title, title_manual, artist, artist_manual FROM tracks
    WHERE library_id IN (${ids.map(() => '?').join(',')})
      AND (duration_ms IS NULL OR duration_ms <= 0 OR tag_source IS NULL OR tag_source <> 'ffprobe')`)
    .all(...ids);
  counts.probed = (counts.probed || 0) + rows.length;
  for (const t of rows) {
    let tags = null;
    try { tags = await parseTags(t.path); } catch { tags = null; }
    if (!tags) { counts.probeFailed = (counts.probeFailed || 0) + 1; continue; }
    const title = t.title_manual ? t.title : bestTitle(tags.title || t.title, t.file_name);
    const artist = t.artist_manual ? t.artist : (cleanTitle(tags.artist) || null);
    db.prepare(`UPDATE tracks SET duration_ms=?, title=?, artist=?,
        album=COALESCE(?, album), album_artist=COALESCE(?, album_artist), year=COALESCE(?, year),
        track_no=COALESCE(?, track_no), genre=COALESCE(?, genre), tag_source='ffprobe',
        updated_at=datetime('now') WHERE id=?`)
      .run(tags.duration_ms, title, artist, tags.album || null, tags.album_artist || null,
        tags.year || null, tags.track_no || null, tags.genre || null, t.id);
    counts.metaUpdated = (counts.metaUpdated || 0) + 1;
  }
}

/** 只清洗已有标题/作者/专辑：不重新解析音频，纯正则过一遍库里的文本字段。 */
function cleanExisting(libIds, counts) {
  const ids = libIds.length ? libIds : [-1];
  const rows = db.prepare(`SELECT id, file_name, title, artist, album, album_artist,
      title_manual, artist_manual FROM tracks WHERE library_id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids);
  const upd = db.prepare(`UPDATE tracks SET title=?, artist=?, album=?, album_artist=?,
      updated_at=datetime('now') WHERE id=?`);
  counts.cleaned = 0;
  for (const t of rows) {
    const title = t.title_manual ? t.title : bestTitle(t.title, t.file_name);
    const artist = t.artist_manual ? t.artist : (cleanTitle(t.artist) || null);
    const album = cleanTitle(t.album) || null;
    const albumArtist = cleanTitle(t.album_artist) || null;
    if (title === t.title && artist === t.artist && album === t.album && albumArtist === t.album_artist) continue;
    upd.run(title, artist, album, albumArtist, t.id);
    counts.cleaned++;
  }
}

async function verifyTrack(track, counts) {
  try {
    const st = await fs.stat(track.path);
    if (track.status !== 'active') {
      db.prepare(`UPDATE tracks SET status='active', missing_reason=NULL, size=?, mtime=?,
        last_verified_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
        .run(st.size, Math.floor(st.mtimeMs / 1000), track.id);
      counts.restored++;
    } else {
      touchTrack.run(track.id);
    }
  } catch (e) {
    if (track.status === 'active') {
      db.prepare(`UPDATE tracks SET status='missing', missing_reason=?, last_verified_at=datetime('now'),
        updated_at=datetime('now') WHERE id=?`)
        .run(e.code === 'ENOENT' ? '文件不存在' : e.message, track.id);
      counts.markedMissing++;
    }
  }
}

export async function runScan({ mode = 'incremental', libraryIds = [], triggeredBy = 'manual' } = {}) {
  if (running) return { conflict: true, message: 'scan already in progress' };
  running = true;
  const job = db.prepare(`INSERT INTO scan_jobs(job_type, status, triggered_by, libraries, started_at)
    VALUES (?, 'running', ?, ?, datetime('now'))`)
    .run(mode, triggeredBy, JSON.stringify(libraryIds));
  currentJobId = Number(job.lastInsertRowid);
  const counts = {
    scanned: 0, added: 0, updated: 0, skipped: 0, markedMissing: 0,
    restored: 0, failed: 0, probed: 0, probeFailed: 0, metaUpdated: 0, cleaned: 0
  };

  try {
    const libs = libsScope(libraryIds);
    if (libs.length === 0) throw new Error('没有启用的媒体库');
    const libIds = libs.map((l) => l.id);

    if (mode === 'incremental' || mode === 'full') {
      for (const lib of libs) {
        const files = await walkLibrary(lib);
        counts.scanned += files.length;
        for (const f of files) {
          try { await upsertFile(lib, f, counts); }
          catch (e) { counts.failed++; addEvent(currentJobId, 'error', f.path, e.message); }
        }
      }
    }

    /* 失效检测：三种扫描都做一遍（只 stat，成本极低）。
     * v1.1.2 之前只有 verify/full 会跑，日常点「增量扫描」删掉/改名的文件仍显示有效，成了点了播不出的幽灵条目。 */
    if (mode === 'incremental' || mode === 'verify' || mode === 'full') {
      const rows = db.prepare('SELECT * FROM tracks WHERE library_id IN (' + libIds.map(() => '?').join(',') + ')')
        .all(...libIds);
      for (const t of rows) await verifyTrack(t, counts);
    }

    if (mode === 'meta' || mode === 'full') {
      await fillMetadata(libIds, counts);
    }

    if (mode === 'clean' || mode === 'full') {
      cleanExisting(libIds, counts);
    }

    db.prepare(`UPDATE scan_jobs SET status='done', scanned=?, added=?, updated=?, skipped=?,
      marked_missing=?, restored=?, failed=?, note=?, finished_at=datetime('now') WHERE id=?`)
      .run(counts.scanned, counts.added, counts.updated, counts.skipped,
        counts.markedMissing, counts.restored, counts.failed,
        `probed=${counts.probed} meta_updated=${counts.metaUpdated} probe_failed=${counts.probeFailed} cleaned=${counts.cleaned || 0}`,
        currentJobId);
    return { jobId: currentJobId, ...counts };
  } catch (e) {
    db.prepare(`UPDATE scan_jobs SET status='failed', error=?, finished_at=datetime('now') WHERE id=?`)
      .run(e.message, currentJobId);
    addEvent(currentJobId, 'error', null, e.message);
    throw e;
  } finally {
    running = false;
    currentJobId = null;
  }
}
