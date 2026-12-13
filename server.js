/**
 * SONIC CORE · 声核音乐播放器  —— 本地服务端
 * 零第三方依赖，仅使用 Node.js 内置模块。
 * 职责：静态页面托管 + 音源接口代理（搜索 / 联想 / 热搜 / 歌词 / 播放地址 / 音频流 / 封面）
 * 音源解析链：网易云外链 → GD镜像（VIP可解）→ QQ音乐
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { exec } = require('child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.SONIC_DATA_DIR || path.join(ROOT, 'data');
const COLLECTION_FILE = path.join(DATA_DIR, 'collection.json');
const RAW_PORT = process.env.PORT;
// 支持 PORT=0（由 Electron 使用随机端口）；不传则默认 9800
const PORT = (RAW_PORT !== undefined && String(RAW_PORT).trim() !== '') ? Number(RAW_PORT) : 9800;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* ---------------- 基础 HTTP 工具 ---------------- */

function fetchUp(urlStr, opts = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      rejectUnauthorized: false,
      headers: Object.assign({ 'User-Agent': UA }, opts.headers || {}),
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
        res.resume();
        resolve(fetchUp(new URL(res.headers.location, urlStr).href, opts, redirects + 1));
        return;
      }
      resolve({ status: res.statusCode, headers: res.headers, stream: res, finalUrl: urlStr });
    });
    req.on('error', reject);
    req.setTimeout(opts.timeout || 12000, () => req.destroy(new Error('upstream timeout')));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function fetchBuffer(urlStr, opts = {}, maxBytes = 20 * 1024 * 1024) {
  const r = await fetchUp(urlStr, opts);
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    r.stream.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { r.stream.destroy(new Error('response too large')); return; }
      chunks.push(c);
    });
    r.stream.on('end', resolve);
    r.stream.on('error', reject);
  });
  let buf = Buffer.concat(chunks);
  if ((r.headers['content-encoding'] || '').includes('gzip')) {
    try { buf = zlib.gunzipSync(buf); } catch (e) { /* 忽略解压失败 */ }
  }
  return { status: r.status, headers: r.headers, finalUrl: r.finalUrl, buf };
}

async function fetchText(urlStr, opts = {}, maxBytes = 8 * 1024 * 1024) {
  const r = await fetchBuffer(urlStr, opts, maxBytes);
  return { status: r.status, headers: r.headers, finalUrl: r.finalUrl, text: r.buf.toString('utf8') };
}

/** 读取 POST 请求体 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 网易云 POST JSON 接口 */
async function neteaseApi(apiPath) {
  const r = await fetchText('https://music.163.com' + apiPath, {
    method: 'POST',
    timeout: 10000,
    headers: {
      'Referer': 'https://music.163.com/',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': 'appver=2.0.2',
    },
  });
  return JSON.parse(r.text);
}

/* ---------------- 简易缓存 ---------------- */

class TCache {
  constructor(ttlMs, max = 300) { this.ttl = ttlMs; this.max = max; this.map = new Map(); }
  get(k) {
    const it = this.map.get(k);
    if (!it) return undefined;
    if (Date.now() - it.t > this.ttl) { this.map.delete(k); return undefined; }
    return it.v;
  }
  set(k, v) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(k, { t: Date.now(), v });
  }
  del(k) { this.map.delete(k); }
}

const searchCache = new TCache(2 * 60 * 1000);
const lyricCache = new TCache(30 * 60 * 1000);
const playUrlCache = new TCache(90 * 60 * 1000, 1000);
const coverCache = new TCache(6 * 60 * 60 * 1000, 120);

/* ---------------- 业务逻辑 ---------------- */

/** GD 镜像搜索接口（备用源），支持 netease / kuwo / tencent 等 source */
async function gdSearch(kw, source) {
  const r = await fetchText('https://music-api.gdstudio.xyz/api.php?types=search&source=' + source +
    '&name=' + encodeURIComponent(kw),
    { headers: { Referer: 'https://music.gdstudio.xyz/' }, timeout: 9000 }, 2 * 1024 * 1024);
  const arr = JSON.parse(r.text);
  if (!Array.isArray(arr)) return [];
  return arr.map((s) => ({
    id: String(s.id),
    name: s.name || '',
    artists: Array.isArray(s.artist) ? s.artist : (s.artist ? [s.artist] : []),
    album: s.album || '',
    pic: '', // GD 只返回 pic_id，无直链封面，前端走占位图
    duration: 0,
    fee: 0,
    vip: false,
    _source: source,
  }));
}

/** 酷狗搜索（独立备用源，不依赖网易云 / GD 镜像） */
async function kugouSearch(kw) {
  const r = await fetchText('https://songsearch.kugou.com/song_search_v2?keyword=' + encodeURIComponent(kw) +
    '&page=1&pagesize=30',
    { headers: { Referer: 'https://www.kugou.com/' }, timeout: 9000 }, 2 * 1024 * 1024);
  const j = JSON.parse(r.text);
  const lists = (j && j.data && j.data.lists) || [];
  return lists.map((s) => ({
    id: String(s.FileHash || s.AudioId || ''),
    name: s.SongName || '',
    artists: (s.SingerName || '').split(/[、,，/]/).filter(Boolean),
    album: s.AlbumName || '',
    pic: '',
    duration: Number(s.Duration) || 0,
    fee: 0,
    vip: false,
    _source: 'kugou',
  })).filter((s) => s.id);
}

async function doSearch(kw, page) {
  const key = kw + '|' + page;
  const hit = searchCache.get(key);
  if (hit) return hit;

  const limit = 30;
  const offset = (page - 1) * limit;

  // 主源：网易云 cloudsearch
  try {
    const api = '/api/cloudsearch/pc?s=' + encodeURIComponent(kw) +
      '&type=1&limit=' + limit + '&offset=' + offset;
    const j = await neteaseApi(api);
    if (j.code === 200 && j.result) {
      const songs = (j.result.songs || []).map((s) => ({
        id: s.id,
        name: s.name,
        artists: (s.ar || []).map((a) => a.name).filter(Boolean),
        album: s.al ? s.al.name : '',
        pic: s.al && s.al.picUrl ? s.al.picUrl.replace(/^http:\/\//, 'https://') : '',
        duration: Math.round((s.dt || 0) / 1000),
        fee: s.fee,
        vip: s.fee === 1,
      }));
      const data = { total: j.result.songCount || songs.length, songs };
      searchCache.set(key, data);
      return data;
    }
  } catch (e) { /* 主源失败，继续尝试备用源 */ }

  // 备用源：GD 镜像（按 source 依次尝试，取首个有结果的）
  for (const src of ['netease', 'kuwo', 'tencent']) {
    try {
      const all = await gdSearch(kw, src);
      if (!all.length) continue;
      const paged = all.slice(offset, offset + limit);
      const data = { total: all.length, songs: paged, fallback: true };
      searchCache.set(key, data);
      return data;
    } catch (e) { /* 该 source 失败，继续下一个 */ }
  }

  // 兜底源：酷狗搜索（独立域名，若网易云 / GD 镜像均不可达时使用）
  try {
    const all = await kugouSearch(kw);
    if (all.length) {
      const paged = all.slice(offset, offset + limit);
      const data = { total: all.length, songs: paged, fallback: true };
      searchCache.set(key, data);
      return data;
    }
  } catch (e) { /* 酷狗也失败 */ }

  throw new Error('所有搜索线路均不可用，请检查网络后重试');
}

async function doSuggest(kw) {
  const j = await neteaseApi('/api/search/suggest/web?s=' + encodeURIComponent(kw));
  const arr = (j.result && (j.result.songs || j.result.allMatch)) || [];
  const list = arr.slice(0, 10).map((s) => ({
    id: s.id,
    name: s.name,
    artist: s.artist || (s.artists || []).map((a) => a.name).join(' / '),
  }));
  return { list };
}

const FALLBACK_HOT = ['晴天', '青花瓷', '起风了', '海阔天空', '稻香', '后来', '平凡之路', '光年之外', '卡农', '夜曲'];

async function doHot() {
  const hit = searchCache.get('__hot__');
  if (hit) return hit;
  // 优先取网易云「飙升榜」真实曲目作为热门词
  try {
    const j = await neteaseApi('/api/playlist/detail?id=19723756');
    const tracks = j.result && j.result.tracks;
    if (Array.isArray(tracks) && tracks.length) {
      const names = tracks.map((t) => t.name).filter(Boolean);
      const words = names.filter((v, i) => names.indexOf(v) === i).slice(0, 10);
      const d = { list: words };
      searchCache.set('__hot__', d);
      return d;
    }
  } catch (e) { /* 使用兜底热词 */ }
  return { list: FALLBACK_HOT };
}

async function doLyric(id) {
  const hit = lyricCache.get(id);
  if (hit) return hit;
  const j = await neteaseApi('/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=1&kv=1&tv=-1');
  const data = {
    lrc: j.lrc && j.lrc.lyric ? j.lrc.lyric : '',
    tlyric: j.tlyric && j.tlyric.lyric ? j.tlyric.lyric : '',
  };
  lyricCache.set(id, data);
  return data;
}

/* ---------------- 电台 / FM / 有声小说 ---------------- */

/** 电台搜索（type=1009），供 FM 频道与有声小说检索 */
async function doRadioSearch(kw) {
  const key = 'rs|' + kw;
  const hit = searchCache.get(key);
  if (hit) return hit;
  const j = await neteaseApi('/api/cloudsearch/pc?s=' + encodeURIComponent(kw) + '&type=1009&limit=30&offset=0');
  const radios = ((j.result && j.result.djRadios) || []).map((r) => ({
    id: r.id,
    name: r.name || '',
    pic: (r.picUrl || '').replace(/^http:\/\//, 'https://'),
    count: r.programCount || 0,
    dj: (r.dj && r.dj.nickname) || (r.creator && r.creator.nickname) || '',
  }));
  const data = { total: (j.result && j.result.djRadiosCount) || radios.length, radios };
  searchCache.set(key, data);
  return data;
}

/** 电台节目列表（FM 单集 / 小说章节），asc=false 最新在前 */
async function doRadioPrograms(radioId, page) {
  const key = 'rp|' + radioId + '|' + page;
  const hit = searchCache.get(key);
  if (hit) return hit;
  const limit = 30;
  const offset = (page - 1) * limit;
  const j = await neteaseApi('/api/dj/program/byradio?radioId=' + encodeURIComponent(radioId) +
    '&limit=' + limit + '&offset=' + offset + '&asc=false');
  const list = ((j.programs || []).map((pr) => ({
    id: pr.id,
    songId: pr.mainSong && pr.mainSong.id,
    name: pr.name || '',
    pic: ((pr.coverUrl || (pr.mainSong && pr.mainSong.picUrl)) || '').replace(/^http:\/\//, 'https://'),
    duration: Math.round((pr.duration || 0) / 1000),
    dj: (pr.dj && pr.dj.nickname) || '',
    vip: !!(pr.mainSong && pr.mainSong.fee === 1),
  }))).filter((x) => x.songId);
  const data = { total: j.count || list.length, programs: list };
  searchCache.set(key, data);
  return data;
}

/* ---------------- 喜马拉雅专辑（借鉴 xmly-downloader-qt5 思路） ----------------
 * 安卓匿名接口：专辑信息 + 曲目列表（免费专辑 playUrl64 为 CDN 直链，可直接播放）
 * VIP/付费内容需登录解密，本应用不做破解，仅用于免费有声书音源补充。 */

const XMLY_UA = 'Dalvik/2.1.0 (Linux; U; Android 12; MI 11)';
const xmlyCache = new TCache(30 * 60 * 1000, 100);

async function fetchXmlyAlbum(aid) {
  let a = {};
  try {
    const r = await fetchText('http://mobile.ximalaya.com/mobile-album/album/page/ts-' + Date.now() +
      '?ac=WIFI&albumId=' + encodeURIComponent(aid) + '&device=android&pageId=1&pageSize=0',
      { timeout: 10000, headers: { 'User-Agent': XMLY_UA } });
    const j = JSON.parse(r.text);
    if (j.ret === 0 && j.data && j.data.mainInfo) a = j.data.mainInfo;
  } catch (e) { /* 部分专辑无该面板数据，走曲目兜底 */ }
  if (!a.albumTitle && !a.title) {
    // 兜底：从曲目列表接口取专辑标题 / 封面（曲目自带 albumTitle / albumImage）
    const t = await fetchXmlyTracks(aid, 1);
    const f = t.tracks[0] || {};
    return {
      id: String(aid),
      title: f.albumTitle || ('喜马拉雅专辑 ' + aid),
      cover: String(f.albumImage || f.cover || '').replace(/^http:\/\//, 'https://'),
      count: t.total,
      dj: f.anchor || '',
    };
  }
  return {
    id: String(aid),
    title: a.albumTitle || a.title || ('喜马拉雅专辑 ' + aid),
    cover: String(a.coverLarge || a.coverMiddle || a.coverSmall || '').replace(/^http:\/\//, 'https://'),
    count: a.tracksCount || 0,
    dj: a.nickname || a.anchorName || '',
  };
}

async function fetchXmlyTracks(aid, page) {
  const pageId = Math.max(0, page - 1);
  const r = await fetchText('http://mobwsa.ximalaya.com/mobile/playlist/album/page?albumId=' +
    encodeURIComponent(aid) + '&pageId=' + pageId,
    { timeout: 10000, headers: { 'User-Agent': XMLY_UA } });
  const j = JSON.parse(r.text);
  if (j.ret !== 0) throw new Error(j.ret === 76 ? '该专辑为付费内容或暂不可匿名收听' : '曲目获取失败，请稍后重试');
  const list = (j.list || []).map((t) => ({
    tid: t.trackId,
    name: t.title || ('第' + (t.orderNo || t.trackId) + '集'),
    url: String(t.playUrl64 || t.playPathHq || t.playPathAacv164 || t.playUrl32 || t.playUrl || '').replace(/^http:\/\//, 'https://'),
    duration: Number(t.duration) || 0,
    order: t.orderNo || 0,
    albumTitle: t.albumTitle || '',
    albumImage: String(t.albumImage || t.coverLarge || '').replace(/^http:\/\//, 'https://'),
  })).filter((t) => t.url);
  return { total: j.totalCount || list.length, maxPage: j.maxPageId || 1, page: pageId + 1, tracks: list };
}

/** 喜马拉雅站内搜索（返回免费专辑列表，过滤 VIP / 付费内容） */
async function fetchXmlySearch(kw) {
  const url = 'https://www.ximalaya.com/revision/search/main?kw=' + encodeURIComponent(kw) +
    '&page=1&rows=20&condition=relation&device=iphone';
  const r = await fetchText(url, {
    timeout: 10000,
    headers: { 'User-Agent': UA, 'Referer': 'https://www.ximalaya.com/' }
  });
  let j;
  try { j = JSON.parse(r.text); } catch (e) { throw new Error('喜马拉雅搜索解析失败'); }
  const data = j.data || {};
  const docs = ((data.albums || data.album || {}).docs) || [];
  const albums = docs.filter((d) => {
    // 过滤 VIP / 付费专辑，仅保留免费有声书
    if (d.isVip === true || d.isVip === 1) return false;
    if (d.isVipAlbum === true || d.isVipAlbum === 1) return false;
    if (d.paidType === 1 || d.paidType === '1') return false;
    if (d.isPaid === true || d.isPaid === 1) return false;
    if (d.vipType === 1 || d.vipType === '1') return false;
    return true;
  }).map((d) => {
    let pic = d.coverPath || d.cover || d.coverLarge || d.logoLink || '';
    if (pic && !/^https?:\/\//i.test(pic)) {
      pic = 'https://imagev2.ximalaya.com' + (pic.charAt(0) === '/' ? pic : '/' + pic);
    }
    return {
      id: String(d.id || d.albumId || ''),
      name: d.title || d.albumTitle || ('喜马拉雅专辑 ' + (d.id || '')),
      dj: d.nickname || d.anchorName || d.anchor || '',
      count: Number(d.tracks || d.trackCount || d.tracksCount || 0) || 0,
      pic: String(pic).replace(/^http:\/\//, 'https://'),
    };
  }).filter((a) => a.id);
  return { albums: albums };
}

/* 音源解析：主源网易云外链，备用源 GD 镜像 / QQ 音乐（按歌名+歌手跨站匹配） */

function normName(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s\-_·・•.。,，、()（）【】\[\]'"!?！？]/g, '')
    .replace(/(live|dj|伴奏|版|翻唱|纯音乐)$/g, '');
}

async function resolveQQ(name, artist, duration) {
  const w = (artist ? artist.split(/[,，、/]/)[0] + ' ' : '') + name;
  const searchBody = { req_0: { module: 'music.search.SearchCgiService', method: 'DoSearchForQQMusicDesktop',
    param: { remoteplace: 'txt.yqq.song', searchid: String(Date.now()), search_type: 0, query_from: 0,
      is_yqq_url_format: 1, n: 10, p: 1, w } } };
  const s = await fetchText('https://u.y.qq.com/cgi-bin/musicu.fcg?data=' + encodeURIComponent(JSON.stringify(searchBody)),
    { headers: { Referer: 'https://y.qq.com/' }, timeout: 7000 }, 2 * 1024 * 1024);
  const list = JSON.parse(s.text).req_0.data.body.song.list || [];
  if (!list.length) return null;

  const target = normName(name);
  let best = null, bestScore = -1e9;
  for (const it of list) {
    const songName = it.name || '';
    let score = 0;
    if (normName(songName) === target) score += 100;
    else if (normName(songName).includes(target) || target.includes(normName(songName))) score += 60;
    if (artist) {
      const singers = (it.singer || []).map((x) => x.name).join(',');
      if (singers.includes(artist.split(/[,，、/]/)[0])) score += 30;
    }
    if (duration && it.interval) score -= Math.min(60, Math.abs(it.interval - duration) / 3);
    if (score > bestScore) { bestScore = score; best = it; }
  }
  if (!best || bestScore < 60) return null;

  const guid = String(10000000 + Math.floor(Math.random() * 89999999));
  const vkBody = { req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
    param: { guid, songmid: [best.songmid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } } };
  const v = await fetchText('https://u.y.qq.com/cgi-bin/musicu.fcg?data=' + encodeURIComponent(JSON.stringify(vkBody)),
    { headers: { Referer: 'https://y.qq.com/' }, timeout: 7000 }, 1024 * 1024);
  const info = JSON.parse(v.text).req_0.data;
  const purl = info.midurlinfo[0].purl;
  if (!purl) return null;
  const sip = (info.sip || []).find((x) => x.startsWith('https')) || info.sip[0];
  const full = sip + purl;
  const probe = await fetchUp(full, { headers: { Range: 'bytes=0-1' }, timeout: 7000 });
  probe.stream.resume();
  const ct = probe.headers['content-type'] || '';
  if ((probe.status === 200 || probe.status === 206) && ct.includes('audio')) {
    return { url: full, source: 'qq' };
  }
  return null;
}

/** 酷狗播放地址解析（独立线路，不依赖网易云 / GD 镜像） */
async function resolveKugou(hash) {
  if (!hash) return null;
  const kgmid = crypto.createHash('md5').update(String(Date.now())).digest('hex');
  try {
    const r = await fetchText('https://m.kugou.com/api/v1/song/get_song_info?cmd=playInfo&hash=' + encodeURIComponent(hash),
      { headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
        'Referer': 'https://m.kugou.com/',
        'Cookie': 'kg_mid=' + kgmid,
      }, timeout: 9000 }, 64 * 1024);
    const j = JSON.parse(r.text);
    if (j && j.status === 1 && j.url) {
      const u = String(j.url).replace(/^http:\/\//, 'https://');
      if (await probeAudio(u)) return { url: u, source: 'kugou' };
    }
  } catch (e) { /* 酷狗播放解析失败 */ }
  return null;
}

/** 备用源：GD 公共镜像（VIP / 灰色曲目可解），按优先级尝试多个音源站 */
async function resolveMirror(id, preferred) {
  const all = ['netease', 'kuwo', 'tencent'];
  // 如果该歌曲来自备用源搜索，优先用其原生 source 解析播放地址
  const sources = preferred && all.includes(preferred)
    ? [preferred, ...all.filter((s) => s !== preferred)]
    : all;
  for (const src of sources) {
    try {
      const r = await fetchText('https://music-api.gdstudio.xyz/api.php?types=url&source=' + src +
        '&br=320&id=' + encodeURIComponent(id),
        { headers: { Referer: 'https://music.gdstudio.xyz/' }, timeout: 9000 }, 64 * 1024);
      const j = JSON.parse(r.text);
      if (j && j.url) {
        const u = String(j.url).replace(/^http:\/\//, 'https://');
        if (await probeAudio(u)) return { url: u, source: 'mirror-' + src };
      }
    } catch (e) { /* 尝试下一个音源 */ }
  }
  return null;
}

/** 探测 URL 是否返回真实音频（排除网易云外链的占位提示音频） */
async function probeAudio(url) {
  try {
    const r = await fetchUp(url, { headers: { Range: 'bytes=0-1' }, timeout: 8000 });
    r.stream.destroy();
    const ct = r.headers['content-type'] || '';
    const len = Number(r.headers['content-length'] || 0);
    if (r.status !== 200 && r.status !== 206) return false;
    if (!(ct.includes('audio') || ct.includes('octet-stream') || ct.includes('video'))) return false;
    // 网易云外链对无版权/VIP 歌会返回一个很短的占位提示音频，按体积过滤
    if (r.status === 200 && len && len < 200000) return false;
    return true;
  } catch (e) {
    return false;
  }
}

/** 播放地址解析总链路 */
async function resolvePlayUrl(id, meta) {
  const key = 'p|' + id;
  const hit = playUrlCache.get(key);
  if (hit) return hit;
  let r = null;

  // 来自酷狗搜索的歌，优先用酷狗播放接口
  if (meta.source === 'kugou') {
    r = await resolveKugou(id);
  }

  // 主源：网易云外链（非 VIP）
  if (!r && !meta.vip) {
    const ext = 'https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(id) + '.mp3';
    if (await probeAudio(ext)) r = { url: ext, source: 'netease' };
  }
  // 备用源：GD 镜像
  if (!r) r = await resolveMirror(id, meta.source);
  // 兜底：QQ 音乐按歌名匹配
  if (!r) r = await resolveQQ(meta.name, meta.artist, meta.duration);
  // 最后兜底：酷狗（若还没试过）
  if (!r && meta.source !== 'kugou') r = await resolveKugou(id);

  if (r) {
    r.proxy = '/api/stream?u=' + encodeURIComponent(r.url);
    playUrlCache.set(key, r);
  }
  return r;
}

/** 防 SSRF：只允许代理公网 http(s) 地址 */
function safeHost(u) {
  try {
    const h = new URL(u).hostname;
    if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.)/i.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    if (h === '[::1]' || h === '::1') return false;
    return true;
  } catch (e) { return false; }
}

/* ---------------- HTTP 服务 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  /* CORS：允许 APP（file:// 跨域）访问 */
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    /* ----- API ----- */
    if (p.startsWith('/api/')) {
      if (p === '/api/collection') {
        if (req.method === 'GET') {
          try {
            const data = await fs.promises.readFile(COLLECTION_FILE, 'utf8');
            return sendJSON(res, 200, JSON.parse(data));
          } catch (e) {
            return sendJSON(res, 200, []);
          }
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          let list;
          try { list = JSON.parse(body); } catch (e) { list = []; }
          await fs.promises.mkdir(DATA_DIR, { recursive: true });
          await fs.promises.writeFile(COLLECTION_FILE, JSON.stringify(list));
          return sendJSON(res, 200, { ok: true });
        }
      }
      if (p === '/api/search') {
        const kw = u.searchParams.get('kw') || '';
        const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
        if (!kw.trim()) throw new Error('请输入关键词');
        return sendJSON(res, 200, await doSearch(kw.trim(), page));
      }
      if (p === '/api/suggest') {
        const kw = u.searchParams.get('kw') || '';
        if (!kw.trim()) return sendJSON(res, 200, { list: [] });
        return sendJSON(res, 200, await doSuggest(kw.trim()));
      }
      if (p === '/api/hot') {
        return sendJSON(res, 200, await doHot());
      }
      if (p === '/api/lyric') {
        const id = u.searchParams.get('id');
        if (!id) throw new Error('缺少歌曲ID');
        return sendJSON(res, 200, await doLyric(id));
      }
      if (p === '/api/radio/search') {
        const kw = u.searchParams.get('kw') || '';
        if (!kw.trim()) throw new Error('请输入关键词');
        return sendJSON(res, 200, await doRadioSearch(kw.trim()));
      }
      if (p === '/api/radio/programs') {
        const rid = u.searchParams.get('rid');
        if (!rid) throw new Error('缺少电台ID');
        const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
        return sendJSON(res, 200, await doRadioPrograms(rid, page));
      }
      if (p === '/api/xmly/album') {
        const aid = u.searchParams.get('aid') || '';
        if (!/^\d+$/.test(aid)) throw new Error('请粘贴有效的喜马拉雅专辑链接或纯数字ID');
        const ck = 'xa|' + aid;
        let d = xmlyCache.get(ck);
        if (!d) { d = await fetchXmlyAlbum(aid); xmlyCache.set(ck, d); }
        return sendJSON(res, 200, d);
      }
      if (p === '/api/xmly/tracks') {
        const aid = u.searchParams.get('aid') || '';
        if (!/^\d+$/.test(aid)) throw new Error('专辑ID无效');
        const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
        const ck = 'xt|' + aid + '|' + page;
        let d = xmlyCache.get(ck);
        if (!d) { d = await fetchXmlyTracks(aid, page); xmlyCache.set(ck, d); }
        return sendJSON(res, 200, d);
      }
      if (p === '/api/xmly/search') {
        const kw = u.searchParams.get('kw') || '';
        if (!kw.trim()) throw new Error('请输入关键词');
        const ck = 'xs|' + kw.trim();
        let d = xmlyCache.get(ck);
        if (!d) { d = await fetchXmlySearch(kw.trim()); xmlyCache.set(ck, d); }
        return sendJSON(res, 200, d);
      }
      if (p === '/api/play') {
        const id = u.searchParams.get('id');
        if (!id) throw new Error('缺少歌曲ID');
        if (u.searchParams.get('retry')) playUrlCache.del('p|' + id);
        const meta = {
          name: u.searchParams.get('name') || '',
          artist: u.searchParams.get('artist') || '',
          duration: Number(u.searchParams.get('duration')) || 0,
          vip: u.searchParams.get('vip') === '1',
          source: u.searchParams.get('source') || '',
        };
        // 喜马拉雅等带直链的音源：直接校验并代理，不走搜索匹配链路
        const direct = u.searchParams.get('url');
        if (direct) {
          if (!/^https:\/\//i.test(direct) || !safeHost(direct)) throw new Error('非法音频地址');
          const ckey = 'p|x|' + direct;
          let dr = playUrlCache.get(ckey);
          if (!dr) {
            if (!(await probeAudio(direct))) throw new Error('该音频暂不可用');
            dr = { url: direct, source: 'xmly', proxy: '/api/stream?u=' + encodeURIComponent(direct) };
            playUrlCache.set(ckey, dr);
          }
          return sendJSON(res, 200, { url: dr.proxy, source: dr.source });
        }
        const r = await resolvePlayUrl(id, meta);
        if (!r) return sendJSON(res, 200, { code: 404, msg: '所有线路均未找到可播放音源' });
        return sendJSON(res, 200, { url: r.proxy, source: r.source });
      }
      if (p === '/api/cover') {
        const target = u.searchParams.get('u') || '';
        if (!/^https?:\/\//i.test(target) || !safeHost(target)) throw new Error('非法封面地址');
        const hit = coverCache.get(target);
        if (hit) {
          res.writeHead(200, { 'Content-Type': hit.ct, 'Cache-Control': 'public, max-age=86400' });
          return res.end(hit.buf);
        }
        const r = await fetchBuffer(target, { timeout: 10000 }, 10 * 1024 * 1024);
        if (r.status !== 200) throw new Error('封面获取失败');
        const ct = r.headers['content-type'] || 'image/jpeg';
        coverCache.set(target, { ct, buf: r.buf });
        res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' });
        return res.end(r.buf);
      }
      if (p === '/api/stream') {
        const target = u.searchParams.get('u') || '';
        if (!/^https?:\/\//i.test(target) || !safeHost(target)) throw new Error('非法音频地址');
        const h = {};
        if (req.headers.range) h.Range = req.headers.range;
        const up = await fetchUp(target, { headers: h, timeout: 20000 });
        const oh = {
          'Content-Type': up.headers['content-type'] || 'audio/mpeg',
          'Accept-Ranges': up.headers['accept-ranges'] || 'bytes',
          'Cache-Control': 'no-store',
        };
        for (const k of ['content-length', 'content-range']) if (up.headers[k]) oh[k] = up.headers[k];
        res.writeHead(up.status, oh);
        up.stream.pipe(res);
        up.stream.on('error', () => res.destroy());
        return;
      }
      return sendJSON(res, 404, { code: 404, msg: '接口不存在' });
    }

    /* ----- 静态文件 ----- */
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const file = p === '/' ? '/index.html' : p;
    const fp = path.normalize(path.join(PUBLIC_DIR, file));
    if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    let data;
    try { data = await fs.promises.readFile(fp); } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
    });
    return res.end(data);
  } catch (e) {
    try { sendJSON(res, 200, { code: 500, msg: (e && e.message) || '服务异常' }); } catch (e2) { /* ignore */ }
  }
});

/* ---------------- 启动 ---------------- */

let listenPort = PORT;
let retries = 0;

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE' && PORT === 9800 && retries < 10) {
    retries += 1;
    listenPort = PORT + retries;
    console.log('[SONIC CORE] 端口 9800 被占用，改用 ' + listenPort);
    setTimeout(() => server.listen(listenPort, '0.0.0.0'), 150);
    return;
  }
  console.error('[SONIC CORE] 服务启动失败:', (e && e.message) || e);
  process.exit(1);
});

server.listen(listenPort, '0.0.0.0', () => {
  const real = server.address().port;
  console.log('[SONIC CORE] 服务已启动: http://0.0.0.0:' + real + ' （模拟器/手机可访问）');
  // Electron 模式：把实际端口写给主进程
  if (process.env.SONIC_PORT_FILE) {
    try { fs.writeFileSync(process.env.SONIC_PORT_FILE, String(real)); } catch (e) { /* ignore */ }
  }
  // 网页版（bat 启动）：自动打开浏览器；Electron 模式通过 NO_OPEN=1 关闭
  if (!process.env.NO_OPEN && process.platform === 'win32') {
    exec('start "" "http://127.0.0.1:' + real + '/"');
  }
});
