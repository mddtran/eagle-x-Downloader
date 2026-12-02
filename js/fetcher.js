// fetcher.js — gets videos / GIFs / images from a tweet using several sources, falling back to the next one on failure.
// Uses Node's https module (no CORS restrictions, unlike fetch inside the plugin window).

const https = require('https');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------- link tweet ----------
const TWEET_RE = /(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x|fxtwitter|vxtwitter|fixupx|fixvx)\.com\/([^/?#\s]+)\/status(?:es)?\/(\d+)/gi;

function parseTweetUrl(input) {
  TWEET_RE.lastIndex = 0;
  const m = TWEET_RE.exec(String(input));
  if (!m) return null;
  return { user: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
}

function extractTweetUrls(text) {
  const seen = new Set(), out = [];
  TWEET_RE.lastIndex = 0;
  let m;
  while ((m = TWEET_RE.exec(String(text)))) {
    if (seen.has(m[2])) continue;
    seen.add(m[2]);
    out.push(`https://x.com/${m[1]}/status/${m[2]}`);
  }
  return out;
}

// ---------- HTTP ----------
function request(url, { headers = {}, timeout = 15000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { headers: { 'user-agent': UA, ...headers }, timeout }, (res) => {
      const code = res.statusCode;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        return resolve(request(new URL(res.headers.location, url).href, { headers, timeout, redirects: redirects - 1 }));
      }
      if (code !== 200) { res.resume(); return reject(new Error(`HTTP ${code}`)); }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

async function getJson(url) {
  const res = await request(url, { headers: { accept: 'application/json' } });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// ---------- media helpers ----------
// Original image: drop the old query and append ?name=orig
function origImage(u) {
  const [raw, query = ''] = String(u).split('?');
  const base = raw.replace(/:(orig|large|medium|small|thumb)$/, '');
  const fmt = new URLSearchParams(query).get('format');
  return fmt && !/\.\w{3,4}$/.test(base) ? `${base}?format=${fmt}&name=orig` : `${base}?name=orig`;
}

function bestMp4(variants = []) {
  return variants
    .filter((v) => (v.content_type || '').includes('mp4') && v.url)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]?.url;
}

const dedupe = (arr) => {
  const s = new Set();
  return arr.filter((m) => m.url && !s.has(m.url) && s.add(m.url));
};

// ---------- source 1: FxTwitter ----------
async function viaFxTwitter({ user, id }) {
  const j = await getJson(`https://api.fxtwitter.com/${user}/status/${id}`);
  const t = j.tweet;
  if (!t) throw new Error('fxtwitter: no tweet data');
  const pick = (tw) => {
    const md = tw?.media || {};
    const list = md.all && md.all.length ? md.all : [...(md.videos || []), ...(md.photos || [])];
    return list.map((m) => (m.type === 'photo' ? { type: 'image', url: origImage(m.url) } : { type: 'video', url: m.url }));
  };
  let media = pick(t);
  if (!media.length) media = pick(t.quote); // tweet quote
  if (!media.length) throw new Error('fxtwitter: tweet has no media');
  return { source: 'fxtwitter', media: dedupe(media), text: t.text, author: t.author?.screen_name };
}

// ---------- source 2: Syndication (X embed API) ----------
const synToken = (id) => ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');

async function viaSyndication({ id }) {
  const j = await getJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${synToken(id)}`);
  const pick = (tw) =>
    (tw?.mediaDetails || [])
      .map((m) => {
        if (m.type === 'photo') return { type: 'image', url: origImage(m.media_url_https) };
        const u = bestMp4(m.video_info?.variants);
        return u ? { type: 'video', url: u } : null;
      })
      .filter(Boolean);
  let media = pick(j);
  if (!media.length) media = pick(j.quoted_tweet);
  if (!media.length) throw new Error('syndication: tweet has no media');
  return { source: 'syndication', media: dedupe(media), text: j.text, author: j.user?.screen_name };
}

// ---------- source 3: VxTwitter ----------
async function viaVxTwitter({ user, id }) {
  const j = await getJson(`https://api.vxtwitter.com/${user}/status/${id}`);
  const media = (j.media_extended || []).map((m) =>
    m.type === 'image' ? { type: 'image', url: origImage(m.url) } : { type: 'video', url: m.url }
  );
  if (!media.length) throw new Error('vxtwitter: tweet has no media');
  return { source: 'vxtwitter', media: dedupe(media), text: j.text, author: j.user_screen_name };
}

// ---------- source 4: yt-dlp (video only; supports cookies for tweets that require login) ----------
function ytdlpJson(url, { ytdlpPath = 'yt-dlp', cookiesFrom } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-J', '--no-warnings'];
    if (cookiesFrom) args.push('--cookies-from-browser', cookiesFrom);
    args.push(url);
    const p = spawn(ytdlpPath, args);
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => reject(new Error('yt-dlp failed to run (' + e.code + ')')));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('yt-dlp: ' + (err.trim().split('\n').pop() || 'error')));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

async function viaYtDlp({ url }, opts) {
  const j = await ytdlpJson(url, opts);
  const media = (j.entries || [j])
    .map((e) => {
      const f = (e.formats || [])
        .filter((x) => x.vcodec !== 'none' && x.protocol === 'https' && x.url)
        .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0))[0];
      return f ? { type: 'video', url: f.url } : null;
    })
    .filter(Boolean);
  if (!media.length) throw new Error('yt-dlp: no direct video found');
  return { source: 'yt-dlp', media: dedupe(media), text: j.description || j.title, author: j.uploader_id };
}

// ---------- run the source chain ----------
async function fetchTweetMedia(input, opts = {}) {
  const info = parseTweetUrl(input);
  if (!info) throw new Error('Not a valid tweet link');

  const chain = [viaFxTwitter, viaSyndication, viaVxTwitter, (i) => viaYtDlp(i, opts)];
  const errors = [];
  for (const fn of chain) {
    try {
      const r = await fn(info);
      if (r.media.length) return { ...r, tweetUrl: info.url, id: info.id, author: r.author || info.user };
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(
    'Could not get media. The tweet may have no video/image, may be deleted, or may require login (try setting cookies in Advanced settings).\n- ' +
      errors.join('\n- ')
  );
}

// ---------- file download ----------
function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-x-'));
}

function guessExt(url, contentType = '') {
  const ct = contentType.split(';')[0].trim();
  const map = { 'video/mp4': 'mp4', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  if (map[ct]) return map[ct];
  const u = new URL(url);
  const fromPath = path.extname(u.pathname).slice(1).toLowerCase();
  if (fromPath) return fromPath;
  return u.searchParams.get('format') || 'bin';
}

async function downloadMedia(url, baseName, dir) {
  const res = await request(url, { headers: { referer: 'https://x.com/' }, timeout: 30000 });
  const file = path.join(dir, `${baseName}.${guessExt(url, res.headers['content-type'])}`);
  await pipeline(res, fs.createWriteStream(file));
  return file;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

module.exports = { parseTweetUrl, extractTweetUrls, fetchTweetMedia, makeTempDir, downloadMedia, cleanup, origImage, guessExt };
