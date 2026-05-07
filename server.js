const express = require('express');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

let chromium;
try {
  const { chromium: chromiumExtra } = require('playwright-extra');
  const StealthPlugin = require('puppeteer-extra-plugin-stealth');
  chromiumExtra.use(StealthPlugin());
  chromium = chromiumExtra;
  console.log('[stealth] playwright-extra + stealth loaded');
} catch (_) {
  chromium = require('playwright').chromium;
  console.log('[stealth] falling back to plain playwright');
}

const app = express();
app.use(express.json());

const DATA_DIR = process.env.DATA_DIR || '/opt/douyin-fetcher';
const DOWNLOADS_DIR = process.env.DOWNLOADS_DIR || path.join(DATA_DIR, 'downloads');
const COOKIE_FILE = process.env.COOKIE_FILE || path.join(DATA_DIR, 'douyin_cookies.json');
const LEGACY_COOKIE_FILE = process.env.LEGACY_COOKIE_FILE || path.join(DATA_DIR, 'cookies_douyin.json');
const JOBS_FILE = process.env.JOBS_FILE || path.join(DATA_DIR, 'jobs.json');
const COUNTER_FILE = process.env.COUNTER_FILE || path.join(DATA_DIR, 'counter.json');
const DOWNLOADED_AWEMES_FILE = process.env.DOWNLOADED_AWEMES_FILE || path.join(DATA_DIR, 'downloaded_awemes.json');
const WATCHED_USER_PAGES_FILE = process.env.WATCHED_USER_PAGES_FILE || path.join(DATA_DIR, 'watched_user_pages.json');
const D905_OUTPUTS_DIR = process.env.D905_OUTPUTS_DIR || path.join(DATA_DIR, 'd905_outputs');
const CHROME_PATH = process.env.CHROME_PATH || undefined;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_CONCURRENT = parsePositiveInteger(process.env.MAX_CONCURRENT, 2);
const USER_PAGE_MAX_PAGES = 80;
const AUDIO_SAMPLE_RATE = '16000';
const AUDIO_CHANNELS = '1';
const LISTEN_HOST = process.env.HOST || '0.0.0.0';
const LISTEN_PORT = parsePositiveInteger(process.env.PORT, 8787);

let activeDownloads = 0;

// ─── helpers ────────────────────────────────────────────────────────────────

function randomId() {
  return crypto.randomBytes(8).toString('hex');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function normalizeSameSite(value) {
  if (!value) return 'None';
  const v = String(value).toLowerCase();
  if (v === 'strict') return 'Strict';
  if (v === 'lax') return 'Lax';
  return 'None';
}

function toPlaywrightStorageState(rawCookies) {
  const list = Array.isArray(rawCookies)
    ? rawCookies
    : (Array.isArray(rawCookies?.cookies) ? rawCookies.cookies : null);
  if (!list || list.length === 0) {
    throw new Error('MISSING_COOKIES');
  }
  return {
    cookies: list.map(cookie => ({
      name: String(cookie.name || ''),
      value: String(cookie.value || ''),
      domain: String(cookie.domain || '.douyin.com'),
      path: cookie.path || '/',
      expires: Number(cookie.expirationDate || cookie.expires || -1),
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      sameSite: normalizeSameSite(cookie.sameSite),
    })).filter(cookie => cookie.name && cookie.value),
    origins: Array.isArray(rawCookies?.origins) ? rawCookies.origins : [],
  };
}

function getCookieStatus() {
  const file = fs.existsSync(COOKIE_FILE) ? COOKIE_FILE : (fs.existsSync(LEGACY_COOKIE_FILE) ? LEGACY_COOKIE_FILE : null);
  if (!file) return { loaded: false, count: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const count = Array.isArray(raw)
      ? raw.length
      : (Array.isArray(raw?.cookies) ? raw.cookies.length : 0);
    return { loaded: count > 0, count, file };
  } catch {
    return { loaded: false, count: 0, file, error: 'parse error' };
  }
}

function loadDouyinCookieSource() {
  const file = fs.existsSync(COOKIE_FILE) ? COOKIE_FILE : (fs.existsSync(LEGACY_COOKIE_FILE) ? LEGACY_COOKIE_FILE : null);
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw?.cookies)) {
      return { type: 'storageState', file, count: raw.cookies.length };
    }
    if (Array.isArray(raw)) {
      const storageState = toPlaywrightStorageState(raw);
      return { type: 'legacyArray', file, cookies: storageState.cookies, count: storageState.cookies.length };
    }
  } catch (e) {
    console.warn('[cookie] load failed:', e.message);
  }
  return null;
}

function extractVideoUrl(raw) {
  if (!raw) return null;
  const re = /https?:\/\/(?:v\.douyin\.com\/[A-Za-z0-9_\-]+\/?|www\.douyin\.com\/video\/\d+[^\s]*|www\.douyin\.com\/user\/[A-Za-z0-9_\-]+[^\s]*|iesdouyin\.com\/share\/user\/\d+[^\s]*|b23\.tv\/[A-Za-z0-9]+|www\.bilibili\.com\/video\/[A-Za-z0-9]+[^\s]*|v\.kuaishou\.com\/[A-Za-z0-9]+|www\.kuaishou\.com\/short-video\/[A-Za-z0-9]+[^\s]*)/;
  const m = raw.match(re);
  return m ? m[0] : null;
}

function extractAwemeIdFromUrl(raw) {
  if (!raw) return null;
  const m = String(raw).match(/(?:douyin\.com\/video|iesdouyin\.com\/share\/video)\/(\d+)/);
  return m ? m[1] : null;
}

function stripAbnormalPathChars(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/[\u200B-\u200D\u2060\uFE00-\uFE0F]/g, '')
    .replace(/(?:\p{Extended_Pictographic}|\p{So})/gu, '');
}

function cleanPathPart(raw, fallback = 'untitled', maxLen = 80) {
  const text = stripAbnormalPathChars(raw)
    .replace(/[\/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (text || fallback).slice(0, maxLen);
}

function buildAuthorFolderLabel(authorName, authorId) {
  const name = cleanPathPart(authorName || '', 'unknown_author', 40);
  const id = cleanPathPart(authorId || '', '', 40);
  return `(${name}${id})`;
}

function buildAuthorFolderPath(authorName, authorId) {
  return path.join(DOWNLOADS_DIR, buildAuthorFolderLabel(authorName, authorId));
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function isPathWithinBase(targetPath, baseDir) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

const STATIC_ASSET_HOSTS = ['douyinstatic.com', 'effectcdn', 'byteeffecttos', 'data.bilibili.com'];

function isStaticAsset(url) {
  return STATIC_ASSET_HOSTS.some(h => url.includes(h));
}

function getReferer(cleanUrl) {
  if (cleanUrl.includes('bilibili') || cleanUrl.includes('b23.tv')) return 'https://www.bilibili.com';
  if (cleanUrl.includes('kuaishou') || cleanUrl.includes('kwai')) return 'https://www.kuaishou.com/';
  return 'https://www.douyin.com/';
}

function uniqueUrls(urls) {
  return [...new Set((urls || []).filter(url => typeof url === 'string' && /^https?:\/\//.test(url)))];
}

function firstPositiveNumber(values) {
  for (const value of values || []) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

function parsePositiveInteger(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function collectBitRateUrls(bitRate) {
  const addrs = [
    bitRate?.play_addr,
    bitRate?.play_addr_h264,
    bitRate?.play_addr_265,
    bitRate?.play_addr_h265,
    bitRate?.play_addr_bytevc1,
    bitRate?.play_addr_lowbr,
  ];
  const urls = [];
  for (const addr of addrs) {
    if (Array.isArray(addr?.url_list)) urls.push(...addr.url_list);
  }
  return uniqueUrls(urls).filter(url => !isStaticAsset(url));
}

function getBitRateShortEdge(bitRate) {
  const width = firstPositiveNumber([
    bitRate?.width,
    bitRate?.play_addr?.width,
    bitRate?.play_addr_h264?.width,
    bitRate?.play_addr_265?.width,
    bitRate?.play_addr_h265?.width,
  ]);
  const height = firstPositiveNumber([
    bitRate?.height,
    bitRate?.play_addr?.height,
    bitRate?.play_addr_h264?.height,
    bitRate?.play_addr_265?.height,
    bitRate?.play_addr_h265?.height,
  ]);
  if (!width || !height) return 0;
  return Math.min(width, height);
}

function pickPreferredDouyinLowBitrate(detail) {
  const bitRates = Array.isArray(detail?.bit_rate)
    ? detail.bit_rate
    : (Array.isArray(detail?.video?.bit_rate) ? detail.video.bit_rate : []);
  const candidates = [];

  for (const bitRate of bitRates) {
    const urls = collectBitRateUrls(bitRate);
    if (urls.length === 0) continue;

    const shortEdge = getBitRateShortEdge(bitRate);
    const gearName = String(bitRate?.gear_name || '');
    const bitrateValue = firstPositiveNumber([
      bitRate?.bit_rate,
      bitRate?.bps,
      bitRate?.bitrate,
    ]);
    const looksLike480p = /(480|540)/.test(gearName) || (shortEdge >= 430 && shortEdge <= 560);

    candidates.push({
      gearName,
      shortEdge,
      bitrateValue,
      isH265: Boolean(bitRate?.is_h265),
      urls,
      looksLike480p,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (Number(b.looksLike480p) !== Number(a.looksLike480p)) {
      return Number(b.looksLike480p) - Number(a.looksLike480p);
    }
    const edgeA = a.shortEdge > 0 ? Math.abs(a.shortEdge - 480) : 9999;
    const edgeB = b.shortEdge > 0 ? Math.abs(b.shortEdge - 480) : 9999;
    if (edgeA !== edgeB) return edgeA - edgeB;
    const bitrateA = a.bitrateValue > 0 ? a.bitrateValue : Number.MAX_SAFE_INTEGER;
    const bitrateB = b.bitrateValue > 0 ? b.bitrateValue : Number.MAX_SAFE_INTEGER;
    if (bitrateA !== bitrateB) return bitrateA - bitrateB;
    return Number(a.isH265) - Number(b.isH265);
  });

  return candidates[0];
}

function pickBestUrl(candidates) {
  const real = candidates.filter(c => !isStaticAsset(c.url));
  const all = real.length > 0 ? real : candidates;
  const vod = all.find(c => c.url.includes('douyinvod'));
  if (vod) return vod.url;
  const tos = all.find(c => c.url.includes('video/tos'));
  if (tos) return tos.url;
  const bili = all.find(c => c.url.includes('bilivideo'));
  if (bili) return bili.url;
  const mp4 = all.find(c => c.url.includes('.mp4') && !c.url.includes('.m3u8'));
  if (mp4) return mp4.url;
  const ct = all.find(c => c.contentType && c.contentType.includes('video'));
  if (ct) return ct.url;
  const m3u8 = all.find(c => c.url.includes('.m3u8'));
  if (m3u8) return m3u8.url;
  return null;
}

function downloadWithFfmpeg(videoUrl, savePath, referer) {
  return new Promise((resolve, reject) => {
    const headers = [
      `User-Agent: ${UA}`,
      `Referer: ${referer || 'https://www.douyin.com/'}`,
      'Origin: https://www.douyin.com',
    ].join('\r\n') + '\r\n';
    const args = ['-y', '-headers', headers, '-i', videoUrl, '-c', 'copy', savePath];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(savePath) && fs.statSync(savePath).size > 10000) {
        resolve(savePath);
      } else {
        reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-500)}`));
      }
    });
  });
}

function downloadWithCurl(videoUrl, savePath, referer) {
  return new Promise((resolve, reject) => {
    const args = [
      '-L', '-A', UA,
      '-H', `Referer: ${referer || 'https://www.douyin.com/'}`,
      '-H', 'Origin: https://www.douyin.com',
      '--max-time', '120', '-o', savePath, videoUrl,
    ];
    const proc = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(savePath) && fs.statSync(savePath).size > 10000) {
        resolve(savePath);
      } else {
        reject(new Error(`curl exit ${code}`));
      }
    });
  });
}

function cleanupFileIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  try { fs.unlinkSync(filePath); } catch (_) {}
}

function probeHasAudioStream(videoPath) {
  return new Promise(resolve => {
    const args = [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=index',
      '-of', 'csv=p=0',
      videoPath,
    ];
    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.on('close', code => {
      if (code !== 0) return resolve(false);
      resolve(stdout.trim().length > 0);
    });
    proc.on('error', () => resolve(false));
  });
}

async function downloadFromTargets(targets, savePath, referer) {
  const errors = [];
  for (const target of targets) {
    cleanupFileIfExists(savePath);
    try {
      await downloadWithFfmpeg(target.url, savePath, referer);
      return { url: target.url, source: target.source, method: 'ffmpeg' };
    } catch (e1) {
      console.warn(`[download:${target.source}] ffmpeg failed`, e1.message, '→ trying curl...');
      cleanupFileIfExists(savePath);
      try {
        await downloadWithCurl(target.url, savePath, referer);
        return { url: target.url, source: target.source, method: 'curl' };
      } catch (e2) {
        errors.push(`${target.source}:${e2.message}`);
        console.warn(`[download:${target.source}] curl failed`, e2.message);
      }
    }
  }
  throw new Error(errors.join(' | ') || 'all download targets failed');
}

function extractWavAudio(videoPath, wavPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-i', videoPath,
      '-vn',
      '-acodec', 'pcm_s16le',
      '-ar', AUDIO_SAMPLE_RATE,
      '-ac', AUDIO_CHANNELS,
      wavPath,
    ];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(wavPath) && fs.statSync(wavPath).size > 1000) {
        resolve(wavPath);
      } else {
        if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
        reject(new Error(`ffmpeg wav exit ${code}: ${stderr.slice(-500)}`));
      }
    });
  });
}

// ─── filename helpers ────────────────────────────────────────────────────────

function nextCounter() {
  let n = 1;
  if (fs.existsSync(COUNTER_FILE)) {
    try { n = JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8')).n || 1; } catch {}
  }
  fs.writeFileSync(COUNTER_FILE, JSON.stringify({ n: n + 1 }));
  return n;
}

function cleanTitle(raw) {
  if (!raw) return 'untitled';
  return stripAbnormalPathChars(raw)
    .replace(/【[^】]*】/g, '')
    .replace(/#\S*/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/，/g, ',')
    .replace(/[\/\\*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    || 'untitled';
}

function buildFilename(counter, authorName, authorId, title, width = 2) {
  const now = new Date();
  const M  = now.getMonth() + 1;
  const D  = now.getDate();
  const HH = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const num = String(counter).padStart(width, '0');
  const t  = cleanTitle(title);
  return `${num}(${authorName || ''}${authorId || ''})${t}${M}.${D}.${HH}:${mm}.mp4`;
}

function buildWavPath(videoPath) {
  const parsed = path.parse(videoPath);
  return path.join(parsed.dir, `${parsed.name}.wav`);
}

function countExistingMp4Files(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  try {
    return fs.readdirSync(dirPath).filter(name => name.toLowerCase().endsWith('.mp4')).length;
  } catch {
    return 0;
  }
}

function normalizeJob(job) {
  return {
    ...job,
    files: Array.isArray(job?.files) ? job.files : [],
    audio_files: Array.isArray(job?.audio_files) ? job.audio_files : [],
    errors: Array.isArray(job?.errors) ? job.errors : [],
    skipped: Array.isArray(job?.skipped) ? job.skipped : [],
    discovered_total: Number.isFinite(job?.discovered_total) ? job.discovered_total : null,
  };
}

function loadDownloadedAwemes(filePath = DOWNLOADED_AWEMES_FILE) {
  if (!fs.existsSync(filePath)) return {};
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return {}; }
}

function saveDownloadedAwemes(index, filePath = DOWNLOADED_AWEMES_FILE) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(index, null, 2));
}

function rememberDownloadedAweme(awemeId, data, filePath = DOWNLOADED_AWEMES_FILE) {
  if (!awemeId) return;
  const index = loadDownloadedAwemes(filePath);
  index[awemeId] = {
    aweme_id: awemeId,
    sequence_num: data?.sequence_num ?? null,
    saved_path: data?.saved_path || null,
    wav_path: data?.wav_path || null,
    user_page: data?.user_page || null,
    source_url: data?.source_url || null,
    updated_at: new Date().toISOString(),
  };
  saveDownloadedAwemes(index, filePath);
}

function loadWatchedUserPages() {
  if (!fs.existsSync(WATCHED_USER_PAGES_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(WATCHED_USER_PAGES_FILE, 'utf8')); } catch { return {}; }
}

function saveWatchedUserPages(index) {
  ensureDir(path.dirname(WATCHED_USER_PAGES_FILE));
  fs.writeFileSync(WATCHED_USER_PAGES_FILE, JSON.stringify(index, null, 2));
}

function normalizeWatchedUserPage(entry = {}) {
  return {
    user_page: entry?.user_page || '',
    author_name: entry?.author_name || '',
    author_id: entry?.author_id || '',
    output_dir: entry?.output_dir || '',
    history_file: entry?.history_file || '',
    source_url: entry?.source_url || null,
    include_all_visible_works: entry?.include_all_visible_works !== false,
    prefer_low_bitrate: Boolean(entry?.prefer_low_bitrate),
    last_discovered_total: Number.isFinite(entry?.last_discovered_total) ? entry.last_discovered_total : null,
    known_aweme_ids: Array.isArray(entry?.known_aweme_ids) ? [...new Set(entry.known_aweme_ids.map(v => String(v || '')).filter(Boolean))] : [],
    last_job_id: entry?.last_job_id || null,
    last_checked_at: entry?.last_checked_at || null,
    created_at: entry?.created_at || null,
    updated_at: entry?.updated_at || null,
  };
}

function rememberWatchedUserPage(data) {
  const userPageUrl = String(data?.user_page || '').split('?')[0];
  if (!userPageUrl) return;
  const index = loadWatchedUserPages();
  const prev = normalizeWatchedUserPage(index[userPageUrl]);
  const now = new Date().toISOString();
  index[userPageUrl] = {
    ...prev,
    user_page: userPageUrl,
    author_name: data?.author_name || prev.author_name || '',
    author_id: data?.author_id || prev.author_id || '',
    output_dir: data?.output_dir || prev.output_dir || '',
    history_file: data?.history_file || prev.history_file || '',
    source_url: data?.source_url || prev.source_url || null,
    include_all_visible_works: data?.include_all_visible_works !== undefined
      ? Boolean(data.include_all_visible_works)
      : prev.include_all_visible_works,
    prefer_low_bitrate: data?.prefer_low_bitrate !== undefined
      ? Boolean(data.prefer_low_bitrate)
      : prev.prefer_low_bitrate,
    last_discovered_total: Number.isFinite(data?.last_discovered_total)
      ? data.last_discovered_total
      : prev.last_discovered_total,
    known_aweme_ids: Array.isArray(data?.known_aweme_ids) && data.known_aweme_ids.length > 0
      ? [...new Set(data.known_aweme_ids.map(v => String(v || '')).filter(Boolean))]
      : prev.known_aweme_ids,
    last_job_id: data?.last_job_id || prev.last_job_id || null,
    last_checked_at: data?.last_checked_at || now,
    created_at: prev.created_at || now,
    updated_at: now,
  };
  saveWatchedUserPages(index);
}

function backfillWatchedUserPagesFromJobs() {
  const jobs = loadJobs();
  const watched = loadWatchedUserPages();
  let changed = false;

  for (const job of Object.values(jobs)) {
    const userPageUrl = String(job?.user_page || '').split('?')[0];
    if (!userPageUrl) continue;
    if (watched[userPageUrl]) continue;

    const outputDir = String(job?.output_dir || '');
    const folderName = outputDir ? path.basename(outputDir) : '';
    const authorName = folderName.replace(/^\(/, '').replace(/\)$/, '');

    watched[userPageUrl] = normalizeWatchedUserPage({
      user_page: userPageUrl,
      author_name: authorName,
      author_id: '',
      output_dir: outputDir,
      history_file: job?.history_file || '',
      source_url: job?.source_url || null,
      include_all_visible_works: job?.include_all_visible_works !== false,
      prefer_low_bitrate: Boolean(job?.prefer_low_bitrate),
      last_discovered_total: Number.isFinite(job?.discovered_total) ? job.discovered_total : null,
      last_job_id: job?.job_id || null,
      last_checked_at: job?.updated_at || job?.created_at || null,
      created_at: job?.created_at || null,
      updated_at: job?.updated_at || null,
    });
    changed = true;
  }

  if (changed) {
    saveWatchedUserPages(watched);
  }
}

function listWatchedUserPages() {
  backfillWatchedUserPagesFromJobs();
  return Object
    .values(loadWatchedUserPages())
    .map(normalizeWatchedUserPage)
    .filter(item => item.user_page)
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

function getWatchedUserPageAliases(item = {}) {
  const outputDir = String(item.output_dir || '');
  const folderName = outputDir ? path.basename(outputDir) : '';
  const folderNameNoParens = folderName.replace(/^\(/, '').replace(/\)$/, '');
  const aliases = [
    item.user_page,
    item.author_name,
    item.author_id,
    folderName,
    folderNameNoParens,
  ];
  return [...new Set(aliases.map(v => String(v || '').trim()).filter(Boolean))];
}

function getWatchedUserPageMatchScore(item, selector) {
  const needle = String(selector || '').trim().toLowerCase();
  if (!needle) return 0;
  let best = 0;
  getWatchedUserPageAliases(item).forEach(alias => {
    const hay = String(alias || '').trim().toLowerCase();
    if (!hay) return;
    if (hay === needle) {
      best = Math.max(best, 3);
      return;
    }
    if (hay.includes(needle)) {
      best = Math.max(best, 2);
      return;
    }
    if (needle.includes(hay)) {
      best = Math.max(best, 1);
    }
  });
  return best;
}

function matchesWatchedUserPageSelector(item, selector) {
  return getWatchedUserPageMatchScore(item, selector) > 0;
}

function filterWatchedUserPagesBySelectors(items, selectors) {
  const cleanSelectors = Array.isArray(selectors)
    ? selectors.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  if (cleanSelectors.length === 0) return items;

  const exactMatches = items.filter(item => cleanSelectors.some(selector => getWatchedUserPageMatchScore(item, selector) === 3));
  if (exactMatches.length > 0) return exactMatches;

  return items.filter(item => cleanSelectors.some(selector => matchesWatchedUserPageSelector(item, selector)));
}

function parseDouyinPostPage(json, targetSecUid, awemeIds, options = {}) {
  const list = Array.isArray(json?.aweme_list) ? json.aweme_list : [];
  const filterBySecUid = Boolean(options.filter_by_sec_uid);
  let added = 0;
  list.forEach(a => {
    if (!a?.aweme_id) return;
    if (filterBySecUid && targetSecUid && a.author?.sec_uid && a.author.sec_uid !== targetSecUid) return;
    const before = awemeIds.size;
    awemeIds.add(a.aweme_id);
    if (awemeIds.size > before) added++;
  });
  return {
    added,
    totalInPage: list.length,
    hasMore: !(json?.has_more === 0 || json?.has_more === false),
    nextMaxCursor: json?.max_cursor ?? null,
    statusCode: json?.status_code,
  };
}

function buildUnsignedDouyinPostPath(firstApiUrl, maxCursor) {
  const url = new URL(firstApiUrl);
  url.searchParams.set('max_cursor', String(maxCursor));
  url.searchParams.delete('a_bogus');
  url.searchParams.delete('x-secsdk-web-signature');
  url.searchParams.delete('X-Bogus');
  return `${url.pathname}?${url.searchParams.toString()}`;
}

async function triggerDouyinPostPage(page, firstApiUrl, maxCursor) {
  const relativeUrl = buildUnsignedDouyinPostPath(firstApiUrl, maxCursor);
  const [response] = await Promise.all([
    page.waitForResponse(
      r => r.url().includes('/aweme/v1/web/aweme/post/') && r.url().includes(`max_cursor=${maxCursor}`),
      { timeout: 15000 }
    ),
    page.evaluate(rawPath => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', rawPath, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('accept', 'application/json, text/plain, */*');
      xhr.send();
    }, relativeUrl),
  ]);
  return response.json().catch(() => null);
}

async function createDouyinBrowserContext() {
  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  };
  if (CHROME_PATH) {
    launchOptions.executablePath = CHROME_PATH;
  }
  const browser = await chromium.launch(launchOptions);
  const cookieSource = loadDouyinCookieSource();
  const contextOptions = {
    viewport: { width: 1366, height: 768 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    userAgent: UA,
    extraHTTPHeaders: { 'Accept-Language': 'zh-CN,zh;q=0.9' },
  };
  if (cookieSource?.type === 'storageState') {
    contextOptions.storageState = cookieSource.file;
  }
  const context = await browser.newContext(contextOptions);
  if (cookieSource?.type === 'legacyArray' && cookieSource.cookies.length > 0) {
    await context.addCookies(cookieSource.cookies);
    console.log('[cookie] array cookies loaded from', cookieSource.file, `(${cookieSource.count})`);
  }
  return { browser, context, cookieSource };
}

async function collectDouyinUserPageAwemeIds(userPageUrl, options = {}) {
  const normalizedUserPageUrl = String(userPageUrl || '').split('?')[0];
  const includeAllVisibleWorks = options.include_all_visible_works !== false;
  const awemeIds = new Set();
  const cookieStatus = getCookieStatus();
  const authorProfile = {
    name: options.author_name || '',
    id: options.author_id || '',
  };
  let browser, context, page;

  try {
    ({ browser, context } = await createDouyinBrowserContext());
    page = await context.newPage();

    const targetSecUid = normalizedUserPageUrl ? normalizedUserPageUrl.split('/user/')[1]?.split('?')[0] : null;
    let interceptHasMore = true;
    let firstApiUrl = null;
    let nextMaxCursor = 0;
    let firstPageBlockedHint = null;

    page.on('response', async response => {
      try {
        const rUrl = response.url();
        if (!rUrl.includes('/aweme/v1/web/aweme/post/')) return;
        if (!firstApiUrl) {
          firstApiUrl = rUrl;
          firstPageBlockedHint = response.headers()['whale-decision-custom'] || null;
        }
        const json = await response.json().catch(() => null);
        if (!json) return;
        const parsed = parseDouyinPostPage(json, targetSecUid, awemeIds, {
          filter_by_sec_uid: !includeAllVisibleWorks,
        });
        const firstAuthor = Array.isArray(json?.aweme_list) ? json.aweme_list.find(a => a?.author) : null;
        if (firstAuthor?.author) {
          if (!authorProfile.name) authorProfile.name = firstAuthor.author.nickname || '';
          if (!authorProfile.id) authorProfile.id = firstAuthor.author.unique_id || firstAuthor.author.short_id || '';
        }
        interceptHasMore = parsed.hasMore;
        if (parsed.nextMaxCursor !== null) nextMaxCursor = parsed.nextMaxCursor;
        if (parsed.totalInPage > 0) {
          console.log(`[watch-check] first-page +${parsed.added}/${parsed.totalInPage} (total=${awemeIds.size} has_more=${json.has_more} cursor=${nextMaxCursor}) ${normalizedUserPageUrl}`);
        }
      } catch (_) {}
    });

    await page.goto(normalizedUserPageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await sleep(2000);

    if (!firstApiUrl) {
      return { ok: false, error: 'USER_PAGE_API_NOT_FOUND', user_page: normalizedUserPageUrl };
    }

    let paginationBlocked = null;
    let pageLimitReached = false;
    for (let pageNum = 0; pageNum < USER_PAGE_MAX_PAGES; pageNum++) {
      if (!interceptHasMore) {
        console.log('[watch-check] has_more=false, all videos collected');
        break;
      }

      try {
        const pageJson = await triggerDouyinPostPage(page, firstApiUrl, nextMaxCursor);
        const parsed = parseDouyinPostPage(pageJson, targetSecUid, awemeIds, {
          filter_by_sec_uid: !includeAllVisibleWorks,
        });
        if (!Array.isArray(pageJson?.aweme_list) || pageJson.aweme_list.length === 0) {
          paginationBlocked = {
            reason: firstPageBlockedHint?.includes('no_login') || !cookieStatus.loaded
              ? 'COOKIE_REQUIRED_FOR_USER_PAGE_PAGINATION'
              : 'USER_PAGE_PAGINATION_BLOCKED',
            detail: pageJson?.status_code === 0 ? 'empty aweme_list from direct page API' : 'no aweme_list in response',
          };
          console.log(`[watch-check] pagination blocked at cursor=${nextMaxCursor} status_code=${pageJson?.status_code}`);
          break;
        }
        interceptHasMore = parsed.hasMore;
        if (parsed.nextMaxCursor !== null) nextMaxCursor = parsed.nextMaxCursor;
        console.log(`[watch-check] page ${pageNum + 1}: +${parsed.added}/${parsed.totalInPage} total=${awemeIds.size} has_more=${interceptHasMore}`);
      } catch (_) {
        paginationBlocked = {
          reason: firstPageBlockedHint?.includes('no_login') || !cookieStatus.loaded
            ? 'COOKIE_REQUIRED_FOR_USER_PAGE_PAGINATION'
            : 'USER_PAGE_PAGINATION_FAILED',
          detail: 'direct page API request timed out',
        };
        console.log(`[watch-check] direct API timeout at cursor=${nextMaxCursor}, total=${awemeIds.size}`);
        break;
      }
    }

    if (interceptHasMore && !paginationBlocked) {
      pageLimitReached = true;
      console.log(`[watch-check] pagination limit reached after ${USER_PAGE_MAX_PAGES} extra pages, total=${awemeIds.size}`);
    }

    if (interceptHasMore && pageLimitReached) {
      return {
        ok: false,
        error: 'USER_PAGE_PAGINATION_LIMIT_REACHED',
        detail: `has_more=true after ${USER_PAGE_MAX_PAGES} extra pages`,
        user_page: normalizedUserPageUrl,
        collected: awemeIds.size,
        cookies_loaded: cookieStatus.loaded,
      };
    }

    if (interceptHasMore && paginationBlocked) {
      return {
        ok: false,
        error: paginationBlocked.reason,
        detail: paginationBlocked.detail,
        user_page: normalizedUserPageUrl,
        collected: awemeIds.size,
        first_page_blocked_hint: firstPageBlockedHint,
        cookies_loaded: cookieStatus.loaded,
      };
    }

    if (awemeIds.size === 0) {
      return { ok: false, error: 'NO_VIDEOS_FOUND', user_page: normalizedUserPageUrl };
    }

    return {
      ok: true,
      user_page: normalizedUserPageUrl,
      aweme_ids: [...awemeIds],
      author_profile: authorProfile,
      include_all_visible_works: includeAllVisibleWorks,
      cookies_loaded: cookieStatus.loaded,
    };
  } catch (err) {
    console.error('[watch-check error]', err.message);
    return awemeIds.size === 0
      ? { ok: false, error: 'BROWSER_ERROR', detail: err.message, user_page: normalizedUserPageUrl }
      : {
          ok: true,
          user_page: normalizedUserPageUrl,
          aweme_ids: [...awemeIds],
          author_profile: authorProfile,
          include_all_visible_works: includeAllVisibleWorks,
          cookies_loaded: cookieStatus.loaded,
        };
  } finally {
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

function createUserPageIncrementalJob({
  awemeIds,
  userPageUrl,
  authorProfile = {},
  includeAllVisibleWorks = true,
  preferLowBitrate = false,
  sourceUrl = null,
  baselineAwemeIds = null,
  assignSequenceByDiscoveryOrder = false,
  outputDirOverride = null,
  historyFileOverride = null,
  discoveredTotalOverride = null,
  knownAwemeIdsOverride = null,
  skipWatchRegistration = false,
}) {
  const authorFolder = outputDirOverride || buildAuthorFolderPath(authorProfile.name, authorProfile.id);
  const historyFile = historyFileOverride || path.join(authorFolder, 'downloaded_awemes.json');
  ensureDir(authorFolder);
  const discoveredIds = Array.isArray(awemeIds) ? [...new Set(awemeIds)] : [];
  const knownAwemeIds = Array.isArray(knownAwemeIdsOverride) ? [...new Set(knownAwemeIdsOverride)] : discoveredIds;
  const discoveredTotal = parsePositiveInteger(discoveredTotalOverride, knownAwemeIds.length);
  let downloadedIndex = loadDownloadedAwemes(historyFile);
  const existingMp4Count = countExistingMp4Files(authorFolder);
  const downloadedCountBeforeSeed = Object.keys(downloadedIndex).length;
  const looksLikeExistingBaseline = (
    discoveredIds.length > 0 &&
    existingMp4Count > 0 &&
    existingMp4Count >= Math.max(discoveredIds.length - 5, 1) &&
    downloadedCountBeforeSeed < Math.max(Math.min(discoveredIds.length, existingMp4Count) - 5, 1)
  );

  if (looksLikeExistingBaseline) {
    console.log(`[user-page] seeding history from existing files: folder=${authorFolder} mp4=${existingMp4Count} discovered=${discoveredIds.length} history=${downloadedCountBeforeSeed}`);
    discoveredIds.forEach((awemeId, idx) => {
      if (downloadedIndex[awemeId]) return;
      downloadedIndex[awemeId] = {
        aweme_id: awemeId,
        sequence_num: idx + 1,
        saved_path: null,
        wav_path: null,
        user_page: userPageUrl,
        source_url: sourceUrl || userPageUrl,
        updated_at: new Date().toISOString(),
      };
    });
    saveDownloadedAwemes(downloadedIndex, historyFile);
  }

  const baselineSet = Array.isArray(baselineAwemeIds) && baselineAwemeIds.length > 0
    ? new Set(baselineAwemeIds.map(v => String(v || '')).filter(Boolean))
    : null;
  const existingCount = Math.max(Object.keys(downloadedIndex).length, baselineSet ? baselineSet.size : 0);
  const totalAfterRun = Math.max(discoveredIds.length, existingCount);
  const sequenceWidth = totalAfterRun >= 100 ? 3 : 2;
  const tasks = [];
  const skipped = [];
  let nextSequence = existingCount + 1;

  for (const [idx, awemeId] of discoveredIds.entries()) {
    const url = `https://www.douyin.com/video/${awemeId}`;
    const downloadedMeta = downloadedIndex[awemeId] || null;
    if ((baselineSet && baselineSet.has(awemeId)) || downloadedMeta) {
      skipped.push({
        aweme_id: awemeId,
        url,
        sequence_num: downloadedMeta?.sequence_num ?? null,
        saved_path: downloadedMeta?.saved_path || null,
        wav_path: downloadedMeta?.wav_path || null,
        updated_at: downloadedMeta?.updated_at || null,
      });
    } else {
      const sequenceNum = assignSequenceByDiscoveryOrder ? (idx + 1) : nextSequence++;
      tasks.push({
        url,
        aweme_id: awemeId,
        sequence_num: sequenceNum,
        sequence_width: sequenceWidth,
        prefer_low_bitrate: Boolean(preferLowBitrate),
      });
    }
  }

  console.log(`[user-page] discovered=${discoveredIds.length} new=${tasks.length} skipped=${skipped.length} folder=${authorFolder}`);
  const job_id = randomId();
  saveJob(job_id, {
    status: tasks.length > 0 ? 'pending' : 'done',
    total: tasks.length,
    discovered_total: discoveredTotal,
    done: 0,
    failed: 0,
    files: [],
    audio_files: [],
    errors: [],
    skipped,
    user_page: userPageUrl,
    output_dir: authorFolder,
    history_file: historyFile,
    include_all_visible_works: includeAllVisibleWorks,
  });

  if (!skipWatchRegistration) {
    rememberWatchedUserPage({
      user_page: userPageUrl,
      author_name: authorProfile.name || '',
      author_id: authorProfile.id || '',
      output_dir: authorFolder,
      history_file: historyFile,
      source_url: sourceUrl,
      include_all_visible_works: includeAllVisibleWorks,
      prefer_low_bitrate: Boolean(preferLowBitrate),
      last_discovered_total: discoveredTotal,
      known_aweme_ids: knownAwemeIds,
      last_job_id: job_id,
      last_checked_at: new Date().toISOString(),
    });
  }

  if (tasks.length > 0) {
    processJob(job_id, tasks, {
      user_page: userPageUrl,
      output_dir: authorFolder,
      history_file: historyFile,
      prefer_low_bitrate: Boolean(preferLowBitrate),
    });
  }

  return {
    ok: true,
    job_id,
    total: tasks.length,
    discovered_total: discoveredTotal,
    skipped_existing: skipped.length,
    user_page: userPageUrl,
    output_dir: authorFolder,
    prefer_low_bitrate: Boolean(preferLowBitrate),
    include_all_visible_works: includeAllVisibleWorks,
    author_name: authorProfile.name || '',
    author_id: authorProfile.id || '',
  };
}

// ─── job persistence (sync = atomic in Node.js event loop) ─────────────────

function loadJobs() {
  if (!fs.existsSync(JOBS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')); } catch { return {}; }
}

function saveJob(job_id, data) {
  const jobs = loadJobs();
  jobs[job_id] = normalizeJob(data);
  fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs, null, 2));
}

function getJob(job_id) {
  const job = loadJobs()[job_id];
  return job ? normalizeJob(job) : null;
}

// mutate(job) runs synchronously — no awaits inside → atomic
function updateJobAtomic(job_id, mutate) {
  const jobs = loadJobs();
  if (!jobs[job_id]) return;
  jobs[job_id] = normalizeJob(jobs[job_id]);
  mutate(jobs[job_id]);
  fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs, null, 2));
}

// ─── concurrency limiter ────────────────────────────────────────────────────

async function withLimit(fn) {
  while (activeDownloads >= MAX_CONCURRENT) {
    await sleep(500);
  }
  activeDownloads++;
  try { return await fn(); }
  finally { activeDownloads--; }
}

// ─── core download (extracted from legacy /fetch) ───────────────────────────

async function downloadVideo(rawUrl, options = {}) {
  const cleanUrl = extractVideoUrl(rawUrl);
  if (!cleanUrl) return { ok: false, error: 'NO_DOUYIN_URL_FOUND', raw: rawUrl };
  const outputDir = options.output_dir || DOWNLOADS_DIR;
  const preferLowBitrate = Boolean(options.prefer_low_bitrate);
  ensureDir(outputDir);

  console.log(`[download] "${rawUrl.slice(0, 80)}" → ${cleanUrl}`);
  const candidates = [];
  let browser, context, page;
  let title = null, cover = null;
  let videoMeta = null; // { title, authorName, authorId } from API intercept

  try {
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    };
    if (CHROME_PATH) {
      launchOptions.executablePath = CHROME_PATH;
    }
    browser = await chromium.launch(launchOptions);

    const cookieSource = loadDouyinCookieSource();
    const contextOptions = {
      viewport: { width: 1366, height: 768 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      userAgent: UA,
      extraHTTPHeaders: { 'Accept-Language': 'zh-CN,zh;q=0.9' },
    };
    if (cookieSource?.type === 'storageState') {
      contextOptions.storageState = cookieSource.file;
      console.log('[cookie] storageState loaded from', cookieSource.file);
    }

    context = await browser.newContext(contextOptions);
    if (cookieSource?.type === 'legacyArray' && cookieSource.cookies.length > 0) {
      await context.addCookies(cookieSource.cookies);
      console.log('[cookie] array cookies loaded from', cookieSource.file, `(${cookieSource.count})`);
    }
    page = await context.newPage();

    page.on('response', async response => {
      try {
        const respUrl = response.url();
        const ct = response.headers()['content-type'] || '';

        // 拦截抖音元数据 API，提取标题/作者名/抖音号 + 高清 URL
        if (!videoMeta && (
          respUrl.includes('/aweme/v1/web/aweme/detail') ||
          respUrl.includes('/aweme/v1/web/feed')
        )) {
          const json = await response.json().catch(() => null);
          const detail = json?.aweme_detail || json?.aweme_list?.[0];
          if (detail?.desc) {
            videoMeta = {
              title:      detail.desc,
              authorName: detail.author?.nickname || '',
              authorId:   detail.author?.unique_id || detail.author?.short_id || '',
              quality_urls: [],
              quality_label: null,
            };
            const bitRates = detail.bit_rate || detail.video?.bit_rate || [];
            if (bitRates.length > 0) {
              const gears = bitRates.map(b => b.gear_name).join(', ');
              console.log(`[quality] available: ${gears}`);
              if (preferLowBitrate) {
                const preferredBitRate = pickPreferredDouyinLowBitrate(detail);
                if (preferredBitRate) {
                  videoMeta.quality_urls = preferredBitRate.urls;
                  videoMeta.quality_label = preferredBitRate.gearName || `${preferredBitRate.shortEdge || 'unknown'}p`;
                  console.log(`[quality] prefer low bitrate: ${videoMeta.quality_label} urls=${preferredBitRate.urls.length} short_edge=${preferredBitRate.shortEdge || 'unknown'} bitrate=${preferredBitRate.bitrateValue || 'unknown'}`);
                }
              }
            }
            console.log(`[api-meta] ${videoMeta.authorName}(${videoMeta.authorId}): ${videoMeta.title.slice(0, 40)}`);
          }
        }

        const isVideo =
          ct.includes('video') ||
          respUrl.includes('.mp4') ||
          respUrl.includes('mime_type=video') ||
          respUrl.includes('douyinvod') ||
          respUrl.includes('video/tos') ||
          respUrl.includes('aweme/v1/play') ||
          respUrl.includes('bilivideo.com') ||
          respUrl.includes('bilivideo.cn') ||
          respUrl.includes('upos-sz-mirror') ||
          (respUrl.includes('kwimgs.com') && respUrl.includes('/bs2/') && !respUrl.includes('/emotion/') && !respUrl.includes('.png') && !respUrl.includes('.jpg')) ||
          (respUrl.includes('kwimgs.com') && respUrl.includes('video')) ||
          respUrl.includes('txmov') ||
          respUrl.includes('yximgs.com') ||
          respUrl.includes('.m3u8');
        if (isVideo) {
          console.log(`[net] candidate: ${respUrl.slice(0, 120)}`);
          candidates.push({ url: respUrl, contentType: ct });
        }
      } catch (_) {}
    });

    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);

    try {
      await page.evaluate(() => window.scrollBy(0, 300));
      await sleep(500);
      await page.mouse.click(683, 384);
      await page.mouse.click(683, 300);
    } catch (_) {}

    const waitTime = 10000 + Math.random() * 10000;
    console.log(`[download] waiting ${Math.round(waitTime / 1000)}s for network...`);
    await sleep(waitTime);

    try {
      ({ title, cover } = await page.evaluate(() => {
        const og = prop => {
          const el = document.querySelector(`meta[property="og:${prop}"], meta[name="og:${prop}"]`);
          return el ? el.getAttribute('content') : null;
        };
        return { title: og('title') || document.title || null, cover: og('image') || null };
      }));
    } catch (_) {}

    console.log(`[meta] title=${title ? title.slice(0, 60) : 'null'} cover=${cover ? 'yes' : 'no'}`);
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  } catch (err) {
    console.error('[browser error]', err.message);
    if (browser) await browser.close().catch(() => {});
    if (candidates.length === 0) return { ok: false, error: 'BROWSER_ERROR', detail: err.message };
  }

  const networkVideoUrl = pickBestUrl(candidates);
  const downloadTargets = [];
  for (const url of videoMeta?.quality_urls || []) {
    downloadTargets.push({ url, source: 'bit_rate_api' });
  }
  if (networkVideoUrl) {
    downloadTargets.push({ url: networkVideoUrl, source: 'network' });
  }
  const uniqueTargets = [];
  const seenTargets = new Set();
  for (const target of downloadTargets) {
    if (!target?.url || seenTargets.has(target.url)) continue;
    seenTargets.add(target.url);
    uniqueTargets.push(target);
  }
  if (uniqueTargets.length === 0) {
    return { ok: false, error: 'NO_VIDEO_URL_FOUND', candidates_count: candidates.length };
  }

  // 构建规范文件名，API 元数据优先，OG title 兜底
  const finalTitle      = videoMeta?.title      || title      || '';
  const finalAuthorName = videoMeta?.authorName || '';
  const finalAuthorId   = videoMeta?.authorId   || '';
  const counter = Number.isFinite(options.sequence_num) ? options.sequence_num : nextCounter();
  const sequenceWidth = Number.isFinite(options.sequence_width) ? options.sequence_width : 2;
  const filename = buildFilename(counter, finalAuthorName, finalAuthorId, finalTitle, sequenceWidth);
  const savePath = path.join(outputDir, filename);
  const wavPath = buildWavPath(savePath);
  const fileId   = String(counter).padStart(sequenceWidth, '0'); // 保持 cover 命名一致
  const coverPath = cover ? path.join(outputDir, `${fileId}.jpg`) : null;

  if (cover) {
    try { await downloadWithCurl(cover, coverPath); console.log(`[cover] saved ${coverPath}`); } catch (_) {}
  }

  const meta = { title: finalTitle || null, cover_path: coverPath && fs.existsSync(coverPath) ? coverPath : null };
  const referer = getReferer(cleanUrl);
  let downloadedTarget;

  try {
    downloadedTarget = await downloadFromTargets(uniqueTargets, savePath, referer);
    console.log(`[download] selected ${downloadedTarget.source} via ${downloadedTarget.method}: ${downloadedTarget.url.slice(0, 120)}`);
  } catch (e) {
    return {
      ok: false,
      error: 'DOWNLOAD_FAILED',
      video_url: uniqueTargets[0]?.url || null,
      saved_path: null,
      wav_path: null,
      detail: e.message,
    };
  }

  let hasAudioStream = await probeHasAudioStream(savePath);
  if (!hasAudioStream) {
    const fallbackTargets = uniqueTargets.filter(target => target.url !== downloadedTarget?.url);
    if (fallbackTargets.length > 0) {
      console.warn(`[audio-check] downloaded file has no audio stream, retrying fallback target for ${cleanUrl}`);
      try {
        downloadedTarget = await downloadFromTargets(fallbackTargets, savePath, referer);
        console.log(`[download] fallback selected ${downloadedTarget.source} via ${downloadedTarget.method}: ${downloadedTarget.url.slice(0, 120)}`);
        hasAudioStream = await probeHasAudioStream(savePath);
      } catch (e) {
        return {
          ok: false,
          error: 'DOWNLOAD_FAILED',
          video_url: downloadedTarget?.url || uniqueTargets[0]?.url || null,
          saved_path: null,
          wav_path: null,
          detail: `no audio stream in primary download; fallback failed: ${e.message}`,
        };
      }
    }
  }

  if (!hasAudioStream) {
    return {
      ok: false,
      error: 'AUDIO_STREAM_MISSING',
      video_url: downloadedTarget?.url || uniqueTargets[0]?.url || null,
      saved_path: savePath,
      wav_path: null,
      detail: 'downloaded mp4 contains no audio stream',
    };
  }

  try {
    await extractWavAudio(savePath, wavPath);
    console.log(`[done] saved ${savePath}`);
    console.log(`[audio] saved ${wavPath}`);
    return {
      ok: true,
      source_url: cleanUrl,
      video_url: downloadedTarget?.url || uniqueTargets[0]?.url || null,
      saved_path: savePath,
      wav_path: wavPath,
      meta,
    };
  } catch (e1) {
    return {
      ok: false,
      error: 'AUDIO_EXTRACT_FAILED',
      video_url: downloadedTarget?.url || uniqueTargets[0]?.url || null,
      saved_path: savePath,
      wav_path: null,
      detail: e1.message,
    };
  }
}

// ─── async batch processor ───────────────────────────────────────────────────

async function processJob(job_id, items, options = {}) {
  const tasks = (items || []).map(item => typeof item === 'string' ? { url: item, aweme_id: extractAwemeIdFromUrl(item) } : item);
  updateJobAtomic(job_id, j => { j.status = 'running'; });

  if (tasks.length === 0) {
    updateJobAtomic(job_id, j => { j.status = 'done'; });
    console.log(`[job] ${job_id} finished (nothing to download)`);
    return;
  }

  await Promise.all(tasks.map(async ({ url, aweme_id, sequence_num, sequence_width, prefer_low_bitrate }) => {
    try {
      const result = await withLimit(() => downloadVideo(url, {
        output_dir: options.output_dir,
        sequence_num,
        sequence_width,
        prefer_low_bitrate: prefer_low_bitrate ?? options.prefer_low_bitrate,
      }));
      if (result.ok) {
        rememberDownloadedAweme(aweme_id, {
          sequence_num: sequence_num ?? null,
          saved_path: result.saved_path,
          wav_path: result.wav_path,
          user_page: options.user_page || null,
          source_url: url,
        }, options.history_file);
        updateJobAtomic(job_id, j => {
          j.done++;
          j.files.push(result.saved_path);
          j.audio_files.push(result.wav_path);
        });
      } else {
        updateJobAtomic(job_id, j => {
          j.failed++;
          j.errors.push({
            url,
            error: result.error || result.detail || 'unknown',
            saved_path: result.saved_path || null,
          });
        });
      }
    } catch (e) {
      updateJobAtomic(job_id, j => { j.failed++; j.errors.push({ url, error: e.message }); });
    }
  }));

  updateJobAtomic(job_id, j => {
    j.status = (j.failed === tasks.length && tasks.length > 0) ? 'failed' : 'done';
  });
  console.log(`[job] ${job_id} finished`);
}

// ─── routes ──────────────────────────────────────────────────────────────────

// Synchronous single download (n8n single branch, timeout 90s on caller side)
app.post('/single', async (req, res) => {
  const { url, prefer_low_bitrate = false } = req.body || {};
  if (!url) return res.json({ ok: false, error: 'MISSING_URL' });
  const result = await downloadVideo(url, { prefer_low_bitrate });
  return res.json({
    ok: result.ok,
    saved_path: result.saved_path || null,
    wav_path: result.wav_path || null,
    video_url: result.video_url || null,
    meta: result.meta || { title: null, cover_path: null },
    ...(result.ok ? {} : { error: result.error, detail: result.detail }),
  });
});

app.post('/watched-user-pages/backfill-missing', async (req, res) => {
  const confirmBackfill = parseBoolean(
    req.body?.confirm_backfill ??
    req.body?.confirmBackfill ??
    req.body?.confirm_redownload_missing ??
    req.body?.confirmRedownloadMissing,
    false
  );
  if (!confirmBackfill) {
    return res.json({
      ok: false,
      error: 'BACKFILL_CONFIRMATION_REQUIRED',
      detail: 'backfill-missing may redownload deleted historical media; pass confirm_backfill=true to continue',
    });
  }

  const preferLowBitrateOverride = req.body?.prefer_low_bitrate;
  const targetUserPageList = Array.isArray(req.body?.user_pages)
    ? req.body.user_pages.map(v => String(v || '').split('?')[0]).filter(Boolean)
    : [];
  const targetUserPages = targetUserPageList.length > 0
    ? new Set(targetUserPageList)
    : null;
  const targetAuthorKeys = Array.isArray(req.body?.author_keys)
    ? req.body.author_keys.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  const watchedBase = listWatchedUserPages().filter(item => !targetUserPages || targetUserPages.has(item.user_page));
  const watched = targetAuthorKeys.length > 0
    ? filterWatchedUserPagesBySelectors(watchedBase, targetAuthorKeys)
    : watchedBase;

  if (watched.length === 0) {
    return res.json({
      ok: false,
      error: 'NO_WATCHED_USER_PAGES',
      detail: targetAuthorKeys.length > 0
        ? 'requested author label not found in watched list'
        : targetUserPages
          ? 'requested user_pages not found in watched list'
          : 'share a user page once before running backfill',
    });
  }

  const results = [];
  for (const watchedItem of watched) {
    const collected = await collectDouyinUserPageAwemeIds(watchedItem.user_page, {
      include_all_visible_works: watchedItem.include_all_visible_works,
      author_name: watchedItem.author_name,
      author_id: watchedItem.author_id,
    });
    if (!collected.ok) {
      results.push({
        ok: false,
        user_page: watchedItem.user_page,
        author_name: watchedItem.author_name,
        author_id: watchedItem.author_id,
        aliases: getWatchedUserPageAliases(watchedItem),
        error: collected.error,
        detail: collected.detail || null,
      });
      continue;
    }

    const jobResult = createUserPageIncrementalJob({
      awemeIds: collected.aweme_ids,
      userPageUrl: collected.user_page,
      authorProfile: {
        name: collected.author_profile?.name || watchedItem.author_name || '',
        id: collected.author_profile?.id || watchedItem.author_id || '',
      },
      includeAllVisibleWorks: watchedItem.include_all_visible_works,
      preferLowBitrate: preferLowBitrateOverride !== undefined
        ? Boolean(preferLowBitrateOverride)
        : Boolean(watchedItem.prefer_low_bitrate),
      sourceUrl: watchedItem.source_url || watchedItem.user_page,
      baselineAwemeIds: null,
      assignSequenceByDiscoveryOrder: true,
      outputDirOverride: watchedItem.output_dir || null,
      historyFileOverride: watchedItem.history_file || null,
    });
    results.push({
      ...jobResult,
      aliases: getWatchedUserPageAliases(watchedItem),
    });
  }

  const okCount = results.filter(item => item.ok).length;
  const authorsWithBackfill = results.filter(item => item.ok && item.total > 0).length;
  const totalMissingVideos = results.reduce((sum, item) => sum + (item.ok ? Number(item.total || 0) : 0), 0);
  return res.json({
    ok: okCount > 0,
    checked_total: results.length,
    success_total: okCount,
    authors_with_missing_videos: authorsWithBackfill,
    total_missing_videos: totalMissingVideos,
    results,
  });
});

// Create async batch job — returns immediately
app.post('/jobs', (req, res) => {
  const { urls, prefer_low_bitrate = false } = req.body || {};
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.json({ ok: false, error: 'MISSING_URLS' });
  }
  const job_id = randomId();
  saveJob(job_id, { status: 'pending', total: urls.length, done: 0, failed: 0, files: [], audio_files: [], errors: [] });
  processJob(job_id, urls, { prefer_low_bitrate }); // fire and forget
  return res.json({ ok: true, job_id, total: urls.length, prefer_low_bitrate });
});

// Query job progress
app.get('/jobs/:job_id', (req, res) => {
  const job = getJob(req.params.job_id);
  if (!job) return res.json({ ok: false, error: 'JOB_NOT_FOUND' });
  return res.json({ ok: true, ...job });
});

app.get('/watched-user-pages', (req, res) => {
  const watched = listWatchedUserPages().map(item => ({
    ...item,
    aliases: getWatchedUserPageAliases(item),
  }));
  return res.json({ ok: true, total: watched.length, items: watched });
});

app.post('/watched-user-pages/check-updates', async (req, res) => {
  const preferLowBitrateOverride = req.body?.prefer_low_bitrate;
  const targetUserPageList = Array.isArray(req.body?.user_pages)
    ? req.body.user_pages.map(v => String(v || '').split('?')[0]).filter(Boolean)
    : [];
  const targetUserPages = targetUserPageList.length > 0
    ? new Set(targetUserPageList)
    : null;
  const targetAuthorKeys = Array.isArray(req.body?.author_keys)
    ? req.body.author_keys.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  const watchedBase = listWatchedUserPages().filter(item => !targetUserPages || targetUserPages.has(item.user_page));
  const watched = targetAuthorKeys.length > 0
    ? filterWatchedUserPagesBySelectors(watchedBase, targetAuthorKeys)
    : watchedBase;

  if (watched.length === 0) {
    return res.json({
      ok: false,
      error: 'NO_WATCHED_USER_PAGES',
      detail: targetAuthorKeys.length > 0
        ? 'requested author label not found in watched list'
        : targetUserPages
          ? 'requested user_pages not found in watched list'
          : 'share a user page once before running update checks',
    });
  }

  const results = [];
  for (const watchedItem of watched) {
    const collected = await collectDouyinUserPageAwemeIds(watchedItem.user_page, {
      include_all_visible_works: watchedItem.include_all_visible_works,
      author_name: watchedItem.author_name,
      author_id: watchedItem.author_id,
    });
    if (!collected.ok) {
      results.push({
        ok: false,
        user_page: watchedItem.user_page,
        author_name: watchedItem.author_name,
        author_id: watchedItem.author_id,
        aliases: getWatchedUserPageAliases(watchedItem),
        error: collected.error,
        detail: collected.detail || null,
      });
      continue;
    }

    const jobResult = createUserPageIncrementalJob({
      awemeIds: collected.aweme_ids,
      userPageUrl: collected.user_page,
      authorProfile: {
        name: collected.author_profile?.name || watchedItem.author_name || '',
        id: collected.author_profile?.id || watchedItem.author_id || '',
      },
      includeAllVisibleWorks: watchedItem.include_all_visible_works,
      preferLowBitrate: preferLowBitrateOverride !== undefined
        ? Boolean(preferLowBitrateOverride)
        : Boolean(watchedItem.prefer_low_bitrate),
      sourceUrl: watchedItem.source_url || watchedItem.user_page,
      baselineAwemeIds: Array.isArray(watchedItem.known_aweme_ids) && watchedItem.known_aweme_ids.length > 0
        ? watchedItem.known_aweme_ids
        : collected.aweme_ids,
      outputDirOverride: watchedItem.output_dir || null,
      historyFileOverride: watchedItem.history_file || null,
    });
    results.push({
      ...jobResult,
      aliases: getWatchedUserPageAliases(watchedItem),
    });
  }

  const okCount = results.filter(item => item.ok).length;
  const authorsWithUpdates = results.filter(item => item.ok && item.total > 0).length;
  const totalNewVideos = results.reduce((sum, item) => sum + (item.ok ? Number(item.total || 0) : 0), 0);
  return res.json({
    ok: okCount > 0,
    checked_total: results.length,
    success_total: okCount,
    authors_with_updates: authorsWithUpdates,
    total_new_videos: totalNewVideos,
    results,
  });
});

// ─── /user-page: 从一条视频链接爬取作者主页所有视频并创建批量 job ────────────
app.post('/user-page', async (req, res) => {
  const { url, prefer_low_bitrate = true } = req.body || {};
  if (!url) return res.json({ ok: false, error: 'MISSING_URL' });
  const maxVideos = parsePositiveInteger(
    req.body?.max_videos ??
    req.body?.maxVideos ??
    req.body?.limit,
    0
  );
  const includeAllVisibleWorks = parseBoolean(
    req.body?.include_all_visible_works ??
    req.body?.includeAllVisibleWorks ??
    req.body?.all_visible_works ??
    req.body?.allVisibleWorks,
    true
  );

  const cleanUrl = extractVideoUrl(url);
  if (!cleanUrl) return res.json({ ok: false, error: 'NO_DOUYIN_URL_FOUND' });

  console.log(`[user-page] start from: ${cleanUrl}`);
  let browser, context, page;
  let userPageUrl = null;
  let authorProfile = { name: '', id: '' };

  try {
    ({ browser, context } = await createDouyinBrowserContext());
    page = await context.newPage();
    let authorSecUid = null;

    page.on('response', async response => {
      try {
        const respUrl = response.url();
        if (
          respUrl.includes('/aweme/v1/web/aweme/detail') ||
          respUrl.includes('/aweme/v1/web/feed')
        ) {
          const json = await response.json().catch(() => null);
          const detail = json?.aweme_detail || json?.aweme_list?.[0];
          if (detail?.author?.sec_uid) {
            authorSecUid = detail.author.sec_uid;
          }
          if (detail?.author) {
            if (!authorProfile.name) authorProfile.name = detail.author.nickname || '';
            if (!authorProfile.id) authorProfile.id = detail.author.unique_id || detail.author.short_id || '';
          }
        }
      } catch (_) {}
    });

    // Step 1: 打开视频页，提取作者主页 URL
    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);

    const resolvedAwemeId = extractAwemeIdFromUrl(page.url()) || extractAwemeIdFromUrl(cleanUrl);
    if (!userPageUrl && resolvedAwemeId && !page.url().includes('/video/')) {
      const canonicalVideoUrl = `https://www.douyin.com/video/${resolvedAwemeId}`;
      console.log(`[user-page] retry with canonical video url: ${canonicalVideoUrl}`);
      await page.goto(canonicalVideoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(3000);
    }

    if (!userPageUrl && /\/user\/[A-Za-z0-9_\-]+/.test(page.url())) {
      userPageUrl = page.url().split('?')[0];
      console.log(`[user-page] resolved directly to profile url: ${userPageUrl}`);
    }

    if (!userPageUrl && authorSecUid) {
      userPageUrl = `https://www.douyin.com/user/${authorSecUid}`;
    }

    if (!userPageUrl) {
      userPageUrl = await page.evaluate(() => {
        const links = [...document.querySelectorAll('a[href*="/user/"]')];
        const hit = links.find(a => /douyin\.com\/user\/[A-Za-z0-9_\-]{10,}/.test(a.href));
        return hit ? hit.href.split('?')[0] : null;
      }).catch(() => null);
    }

    // 兜底：从 DOM 里找 /user/ 路径
    if (!userPageUrl) {
      const html = await page.content().catch(() => '');
      const m = html.match(/https?:\/\/www\.douyin\.com\/user\/([A-Za-z0-9_\-]{10,})/);
      if (m) userPageUrl = m[0];
    }

    if (!userPageUrl) {
      await browser.close();
      return res.json({ ok: false, error: 'USER_PAGE_NOT_FOUND', video_url: cleanUrl });
    }
    console.log(`[user-page] profile: ${userPageUrl}`);
  } catch (err) {
    console.error('[user-page error]', err.message);
    if (browser) await browser.close().catch(() => {});
    return res.json({ ok: false, error: 'BROWSER_ERROR', detail: err.message });
  } finally {
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  const collected = await collectDouyinUserPageAwemeIds(userPageUrl, {
    include_all_visible_works: includeAllVisibleWorks,
    author_name: authorProfile.name,
    author_id: authorProfile.id,
  });
  if (!collected.ok) {
    return res.json(collected);
  }
  const watchedIndex = loadWatchedUserPages();
  const existingWatched = normalizeWatchedUserPage(watchedIndex[collected.user_page]);
  const limitedAwemeIds = maxVideos > 0
    ? collected.aweme_ids.slice(0, maxVideos)
    : collected.aweme_ids;
  return res.json(createUserPageIncrementalJob({
    awemeIds: limitedAwemeIds,
    userPageUrl: collected.user_page,
    authorProfile: {
      name: collected.author_profile?.name || authorProfile.name || '',
      id: collected.author_profile?.id || authorProfile.id || '',
    },
    includeAllVisibleWorks,
    preferLowBitrate: Boolean(prefer_low_bitrate),
    sourceUrl: cleanUrl,
    outputDirOverride: existingWatched.output_dir || null,
    historyFileOverride: existingWatched.history_file || null,
    discoveredTotalOverride: collected.aweme_ids.length,
    knownAwemeIdsOverride: collected.aweme_ids,
    skipWatchRegistration: maxVideos > 0,
  }));
});

app.post('/set-cookies', (req, res) => {
  const { platform = 'douyin', cookies } = req.body || {};
  if (platform !== 'douyin') {
    return res.json({ ok: false, error: 'UNSUPPORTED_PLATFORM', supported: ['douyin'] });
  }
  try {
    const storageState = toPlaywrightStorageState(cookies);
    fs.writeFileSync(COOKIE_FILE, JSON.stringify(storageState, null, 2));
    return res.json({ ok: true, platform, count: storageState.cookies.length, file: COOKIE_FILE });
  } catch (e) {
    return res.json({ ok: false, error: e.message || 'COOKIE_SAVE_FAILED' });
  }
});

app.get('/cookies', (req, res) => {
  return res.json({ ok: true, douyin: getCookieStatus(), file: COOKIE_FILE });
});

// Legacy endpoint — preserved for backwards compat
app.post('/fetch', async (req, res) => {
  const { url, prefer_low_bitrate = false } = req.body || {};
  if (!url) return res.json({ ok: false, error: 'MISSING_URL' });
  const result = await downloadVideo(url, { prefer_low_bitrate });
  return res.json(result);
});

app.post('/save-text-doc', (req, res) => {
  try {
    const rawText = typeof req.body?.file_text === 'string' ? req.body.file_text : '';
    if (!rawText.trim()) return res.json({ ok: false, error: 'EMPTY_FILE_TEXT' });

    const docType = cleanPathPart(req.body?.doc_type || 'doc', 'doc', 20);
    const docName = cleanPathPart(req.body?.doc_name || 'DKX作者分析', 'DKX作者分析', 80);
    const requestedPath = String(req.body?.save_path || '').trim();
    const now = new Date();
    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
      '_',
      String(now.getHours()).padStart(2, '0'),
      String(now.getMinutes()).padStart(2, '0'),
      String(now.getSeconds()).padStart(2, '0'),
    ].join('');
    const fallbackPath = path.join(D905_OUTPUTS_DIR, docName, `${stamp}_${docType}.txt`);
    const finalPath = requestedPath || fallbackPath;

    if (!isPathWithinBase(finalPath, D905_OUTPUTS_DIR)) {
      return res.json({ ok: false, error: 'INVALID_SAVE_PATH', base_dir: D905_OUTPUTS_DIR });
    }

    ensureDir(path.dirname(finalPath));
    fs.writeFileSync(finalPath, rawText, 'utf8');

    return res.json({
      ok: true,
      doc_type: req.body?.doc_type || docType,
      file_path: finalPath,
      doc_success: true,
      doc_status: 'success',
      bytes: Buffer.byteLength(rawText, 'utf8'),
    });
  } catch (e) {
    return res.json({ ok: false, error: e.message || 'SAVE_TEXT_DOC_FAILED' });
  }
});

app.get('/health', (req, res) => res.json({ ok: true, downloads: DOWNLOADS_DIR, active_downloads: activeDownloads }));

app.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[douyin-fetcher] listening on ${LISTEN_HOST}:${LISTEN_PORT}`);
  if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
});
