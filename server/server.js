'use strict';
/*
 * WesTube server — v1.0.0
 * Zero-dependency Node.js server (built-in modules only).
 * Serves the WesTube web app and exposes a small yt-dlp backed API:
 *   GET /api/info?url=<url>                → JSON metadata + format list
 *   GET /api/download?url=<url>&format=<id|mp3> → streams the media file
 *
 * Env:
 *   PORT       listen port (default 8078)
 *   YTDLP_BIN  path to the yt-dlp binary (default "yt-dlp")
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '8078', 10);
const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';
const APP_FILE = path.join(__dirname, '..', 'app', 'index.html');
const YTDLP_COMMON = ['--no-playlist', '--js-runtimes', 'node', '--no-warnings'];

/* ---------------------------------------------------------------- helpers */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

/** Run yt-dlp --dump-single-json once. */
function fetchInfoOnce(url) {
  return new Promise((resolve, reject) => {
    const args = ['--dump-single-json', ...YTDLP_COMMON, url];
    const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error('yt-dlp exited ' + code + ': ' + err.trim().slice(-400)));
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error('could not parse yt-dlp output'));
      }
    });
  });
}

/** fetchInfo with one retry — some extractors hit transient network/TLS errors. */
async function fetchInfo(url) {
  try {
    return await fetchInfoOnce(url);
  } catch (firstErr) {
    await new Promise((r) => setTimeout(r, 1200));
    return fetchInfoOnce(url);
  }
}

function pickThumbnail(data) {
  if (data.thumbnail) return data.thumbnail;
  if (Array.isArray(data.thumbnails) && data.thumbnails.length) {
    const withUrl = data.thumbnails.filter((t) => t && t.url);
    if (withUrl.length) return withUrl[withUrl.length - 1].url;
  }
  return null;
}

function shapeFormats(data) {
  const raw = Array.isArray(data.formats) ? data.formats : [];
  const videos = [];
  const audios = [];
  for (const f of raw) {
    if (!f || !f.format_id) continue;
    if (String(f.format_id).startsWith('sb')) continue; // storyboards
    const hasV = f.vcodec && f.vcodec !== 'none';
    const hasA = f.acodec && f.acodec !== 'none';
    if (!hasV && !hasA) continue;
    const ext = f.ext || '';
    const filesize = (typeof f.filesize === 'number' && f.filesize > 0)
      ? f.filesize
      : (typeof f.filesize_approx === 'number' && f.filesize_approx > 0 ? f.filesize_approx : null);
    if (hasV) {
      const height = typeof f.height === 'number' ? f.height : null;
      let label = height ? height + 'p' : (f.resolution || 'فيديو');
      if (f.fps) label += ' ' + Math.round(f.fps) + 'fps';
      videos.push({
        id: String(f.format_id),
        kind: hasA ? 'av' : 'video',
        label,
        ext,
        height,
        filesize,
        _bitrate: f.tbr || 0,
      });
    } else {
      const br = Math.round(f.abr || f.tbr || 0);
      audios.push({
        id: String(f.format_id),
        kind: 'audio',
        label: 'صوت ' + ext.toUpperCase() + (br ? ' ' + br + 'k' : ''),
        ext,
        height: null,
        filesize,
        _bitrate: br,
      });
    }
  }
  videos.sort((a, b) => ((b.height || 0) - (a.height || 0)) || (b._bitrate - a._bitrate));
  audios.sort((a, b) => b._bitrate - a._bitrate);
  return videos.concat(audios).map(({ _bitrate, ...rest }) => rest);
}

function shapeInfo(data) {
  return {
    title: data.title || '',
    thumbnail: pickThumbnail(data),
    duration: typeof data.duration === 'number' ? data.duration : null,
    uploader: data.uploader || data.channel || '',
    platform: data.extractor_key || data.extractor || '',
    webpage_url: data.webpage_url || data.original_url || '',
    formats: shapeFormats(data),
  };
}

/** Remove characters that are unsafe in filenames, cap the length. */
function sanitizeFilename(name) {
  let s = String(name || 'westube').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 120) s = s.slice(0, 120).trim();
  return s || 'westube';
}

function contentTypeFor(ext) {
  switch ((ext || '').toLowerCase()) {
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'mkv': return 'video/x-matroska';
    case 'mov': return 'video/quicktime';
    case 'mp3': return 'audio/mpeg';
    case 'm4a': return 'audio/mp4';
    case 'opus': return 'audio/ogg';
    case 'ogg': return 'audio/ogg';
    case 'wav': return 'audio/wav';
    default: return 'application/octet-stream';
  }
}

function disposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  const encoded = encodeURIComponent(filename).replace(/['()]/g, escape);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/* ---------------------------------------------------------------- handlers */

async function handleInfo(req, res, query) {
  const url = query.get('url') || '';
  if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'invalid url' });
  try {
    const data = await fetchInfo(url);
    sendJson(res, 200, shapeInfo(data));
  } catch (e) {
    sendJson(res, 502, { error: 'info failed', detail: String(e.message || e) });
  }
}

/**
 * Download with yt-dlp into a fresh temp dir (needed for merging and for
 * MP3 extraction — post-processing cannot write to stdout). Resolves with
 * the produced file path; the caller owns cleanup of the temp dir.
 */
function downloadToTemp(url, buildArgs, res) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'westube-'));
    const outTemplate = path.join(dir, 'dl.%(ext)s');
    const child = spawn(YTDLP, [...buildArgs(outTemplate), ...YTDLP_COMMON, url],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let errTail = '';
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    const onClientClose = () => { if (!child.killed) child.kill('SIGKILL'); };
    res.on('close', onClientClose);
    child.on('error', (e) => {
      res.removeListener('close', onClientClose);
      fs.rm(dir, { recursive: true, force: true }, () => {});
      reject(e);
    });
    child.on('close', (code) => {
      res.removeListener('close', onClientClose);
      if (code !== 0) {
        fs.rm(dir, { recursive: true, force: true }, () => {});
        return reject(new Error('yt-dlp exited ' + code + ': ' + errTail.trim().slice(-300)));
      }
      fs.readdir(dir, (err, files) => {
        const file = !err && files.find((f) => f.startsWith('dl.'));
        if (!file) {
          fs.rm(dir, { recursive: true, force: true }, () => {});
          return reject(new Error('yt-dlp produced no file'));
        }
        resolve({ dir, filePath: path.join(dir, file) });
      });
    });
  });
}

async function handleDownload(req, res, query) {
  const url = query.get('url') || '';
  const format = query.get('format') || '';
  if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'invalid url' });
  if (!format) return sendJson(res, 400, { error: 'missing format' });

  // Resolve title + the chosen format first so the saved file gets a real name.
  let info;
  try {
    info = shapeInfo(await fetchInfo(url));
  } catch (e) {
    return sendJson(res, 502, { error: 'info failed', detail: String(e.message || e) });
  }

  const sendFileHeaders = (ext, size) => {
    const headers = {
      'Content-Type': contentTypeFor(ext),
      'Content-Disposition': disposition(sanitizeFilename(info.title) + '.' + ext),
      'Cache-Control': 'no-store',
    };
    if (size != null) headers['Content-Length'] = size;
    res.writeHead(200, headers);
  };

  if (format === 'mp3' || (info.formats.find((f) => f.id === format) || {}).kind === 'video') {
    // Merge / MP3 paths: download to a temp file first, then stream it.
    const buildArgs = format === 'mp3'
      ? (tpl) => ['-x', '--audio-format', 'mp3', '-o', tpl]
      : (tpl) => ['-f', format + '+bestaudio', '--merge-output-format', 'mp4', '-o', tpl];
    const ext = format === 'mp3' ? 'mp3' : 'mp4';
    let tmp;
    try {
      tmp = await downloadToTemp(url, buildArgs, res);
    } catch (e) {
      if (!res.headersSent && !res.writableEnded) {
        return sendJson(res, 502, { error: 'download failed', detail: String(e.message || e) });
      }
      return;
    }
    const cleanup = () => fs.rm(tmp.dir, { recursive: true, force: true }, () => {});
    fs.stat(tmp.filePath, (err, st) => {
      if (err) { cleanup(); if (!res.writableEnded) res.end(); return; }
      sendFileHeaders(ext, st.size);
      const rs = fs.createReadStream(tmp.filePath);
      rs.on('error', () => { cleanup(); if (!res.writableEnded) res.end(); });
      rs.on('close', cleanup);
      res.on('close', () => rs.destroy());
      rs.pipe(res);
    });
    return;
  }

  // Direct format (combined av or audio): stream yt-dlp stdout straight through.
  const chosen = info.formats.find((f) => f.id === format);
  if (!chosen) return sendJson(res, 400, { error: 'unknown format id' });
  const ext = chosen.ext || 'bin';
  sendFileHeaders(ext, null);
  const child = spawn(YTDLP, ['-f', format, '-o', '-', ...YTDLP_COMMON, url],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let errTail = '';
  child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
  child.stdout.pipe(res);
  child.on('error', () => { if (!res.writableEnded) res.end(); });
  child.on('close', (code) => {
    if (code !== 0) console.error('[westube] download failed (' + code + '):', errTail.trim().slice(-300));
  });
  // If the client goes away, stop burning bandwidth/CPU on the download.
  res.on('close', () => {
    if (!child.killed) child.kill('SIGKILL');
  });
}

function handleStatic(req, res) {
  fs.readFile(APP_FILE, (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('app/index.html not found');
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

/* ---------------------------------------------------------------- server */

const server = http.createServer((req, res) => {
  let parsed;
  try {
    parsed = new URL(req.url, 'http://localhost');
  } catch (_) {
    return sendJson(res, 400, { error: 'bad request' });
  }
  const p = parsed.pathname;
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return handleStatic(req, res);
  if (p === '/api/info' || p === '/api/download') {
    // CORS: the Android app loads its UI from a file:// origin, so its
    // fetch() calls arrive with "Origin: null" and need an explicit grant.
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
        'Access-Control-Max-Age': '86400',
        'Content-Length': '0',
      });
      return res.end();
    }
    if (req.method === 'GET' && p === '/api/info') return void handleInfo(req, res, parsed.searchParams);
    if (req.method === 'GET' && p === '/api/download') return void handleDownload(req, res, parsed.searchParams);
  }
  if (req.method === 'GET' && p === '/healthz') return sendJson(res, 200, { ok: true, app: 'westube', version: '1.0.0' });
  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`[westube] listening on http://0.0.0.0:${PORT}  (yt-dlp: ${YTDLP})`);
});
