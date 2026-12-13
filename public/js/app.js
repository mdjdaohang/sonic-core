/* ============================================================
   SONIC CORE · iOS/Android 移动端逻辑
   功能：搜索 / 播放 / 歌词 / 收藏 / 历史（删除 FM 电台与有声小说）
   ============================================================ */
'use strict';

/* API 地址：打包进 APP 时由 config.js 指定候选地址（模拟器/真机自动探测第一个可达的），
   同源部署（网页访问）时留空即可 */
let API_BASE = (window.SC_CONFIG && window.SC_CONFIG.apiCandidates) || '';
if (!Array.isArray(API_BASE)) API_BASE = API_BASE ? [API_BASE] : [];
if (!API_BASE.length) API_BASE = [''];

/* 启动时自动探测可达的服务器地址（模拟器 10.0.2.2 / 127.0.0.1 / 局域网 IP） */
async function detectApi() {
  if (API_BASE.length <= 1) return API_BASE[0] || '';
  for (const base of API_BASE) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(base + '/api/hot', { signal: ctrl.signal });
      clearTimeout(timer);
      if (r.ok) {
        toast('已连接服务器 · ' + base, 'info', 2000);
        return base;
      }
    } catch (e) { /* 尝试下一个 */ }
  }
  return API_BASE[0];
}
const api = {
  async _get(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(API_BASE + url, { signal: ctrl.signal });
      const j = await r.json().catch(() => ({ code: -1, msg: 'bad response' }));
      if (j.code !== undefined && j.code !== 200) throw new Error(j.msg || 'request failed');
      return j.data === undefined ? j : j.data;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('server timeout');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  },
  search: (kw, page) => api._get('/api/search?kw=' + encodeURIComponent(kw) + '&page=' + page),
  suggest: (kw) => api._get('/api/suggest?kw=' + encodeURIComponent(kw)),
  hot: () => api._get('/api/hot'),
  lyric: (id) => api._get('/api/lyric?id=' + encodeURIComponent(id)),
  play: (s) => api._get('/api/play?id=' + encodeURIComponent(s.id) +
    '&name=' + encodeURIComponent(s.name || '') +
    '&artist=' + encodeURIComponent((s.artists || []).join('/')) +
    '&duration=' + (s.duration || 0) +
    '&vip=' + (s.vip ? 1 : 0) +
    '&source=' + encodeURIComponent(s.source || s._source || '') +
    (s.url ? '&url=' + encodeURIComponent(s.url) : '')),
  getCollection: () => api._get('/api/collection'),
  saveCollection: (list) => fetch(API_BASE + '/api/collection', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(list),
  }).catch(() => {}),
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
}
function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, function (c) {
    if (c === '&') return '&amp;';
    if (c === '<') return '&lt;';
    if (c === '>') return '&gt;';
    if (c === '"') return '&quot;';
    return '&#39;';
  });
}
function toast(msg, type = 'info', ms = 2200) {
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'err' ? ' err' : '');
  el.innerHTML = '<i></i><span>' + esc(msg) + '</span>';
  $('#toastWrap').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, ms);
}

const PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%230b1220'/%3E%3Cpath d='M50 22a28 28 0 100 56 28 28 0 000-56zm0 18a10 10 0 110 20 10 10 0 010-20z' fill='%2322405f'/%3E%3C/svg%3E";
function coverUrl(pic) { return pic ? API_BASE + '/api/cover?u=' + encodeURIComponent(pic) : PLACEHOLDER; }

/* ---------------- 本地存储（历史记录） ---------------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
};

/* 服务器返回相对路径（/api/xxx），APP 模式拼成绝对地址 */
function fullUrl(p) {
  if (!API_BASE) return p;
  return API_BASE.replace(/\/$/, '') + '/' + String(p).replace(/^\//, '');
}

/* ---------------- 状态 ---------------- */
const state = {
  results: [], kw: '', page: 1, total: 0,
  queue: [],
  playCtx: [],
  cur: null,
  mode: store.get('sc_mode', 'loop'),
  recent: store.get('sc_recent', []),   // 最近聆听（首页）
  history: store.get('sc_history', []), // 播放历史（历史页）
  failCount: 0,
  failedIds: new Set(),
  lastRecentId: null,
};

const audio = $('#audio');
let expectedSrc = '';

/* ============================================================
   首页
   ============================================================ */
const FALLBACK_WORDS = ['晴天', '青花瓷', '起风了', '海阔天空', '稻香', '后来', '平凡之路', '光年之外', '卡农', '夜曲'];

async function loadHot() {
  let words = FALLBACK_WORDS;
  let online = false;
  try {
    const d = await api.hot();
    if (d && Array.isArray(d.list) && d.list.length) words = d.list;
    online = true;
  } catch (e) { /* fallback words */ }
  renderHotWords(words);
  if (!online) {
    toast('无法连接服务器，显示默认热门词（检查电脑防火墙是否放行 9800 端口）', 'err', 4000);
  }
}

/* 热搜词 → 取每首 TOP1 歌曲的真实封面渲染 */
async function renderHotWords(words) {
  const scroll = $('#hotScroll');
  scroll.innerHTML = '<div class="list-loading"><i></i>加载热门歌曲...</div>';
  const top = words.slice(0, 6);
  const cards = await Promise.all(top.map(async (w, i) => {
    try {
      const d = await api.search(w, 1);
      const s = (d.songs || [])[0];
      if (s && s.pic) {
        return { kw: w, song: s };
      }
    } catch (e) { /* ignore */ }
    return { kw: w, song: null };
  }));
  scroll.innerHTML = cards.map((c, i) => {
    const s = c.song;
    const cover = s ? coverUrl(s.pic) : PLACEHOLDER;
    const name = s ? esc(s.name) : esc(c.kw);
    const artist = s ? esc((s.artists || []).join(' / ')) : '热门搜索';
    return `
    <div class="hot-card" data-kw="${esc(c.kw)}">
      <div class="cover">
        <span class="rank ${i < 3 ? 'top' : ''}">${String(i + 1).padStart(2, '0')}</span>
        <img src="${cover}" alt="">
        <span class="play-float"><svg width="14" height="14" viewBox="0 0 24 24" fill="#eafcff"><path d="M8 5l11 7-11 7z"/></svg></span>
      </div>
      <div class="meta"><div class="name">${name}</div><div class="artist">${artist}</div></div>
    </div>`;
  }).join('');
  $$('#hotScroll .hot-card').forEach((c) =>
    c.addEventListener('click', () => openSearchPage(c.dataset.kw)));
  $$('#hotScroll img').forEach((img) =>
    img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true }));
}

const CATS = [
  { cn: '华语', kw: '华语', en: 'CN' }, { cn: '欧美', kw: '欧美', en: 'US' },
  { cn: '日韩', kw: '日韩', en: 'JP' }, { cn: '电子', kw: '电子', en: 'EDM' },
  { cn: '摇滚', kw: '摇滚', en: 'ROCK' }, { cn: '民谣', kw: '民谣', en: 'FOLK' },
  { cn: '说唱', kw: '说唱', en: 'HIP-HOP' }, { cn: '古典', kw: '古典', en: 'CLASSIC' },
];

/* 热门分类：每个分类取 TOP1 歌曲的真实封面做卡片，下方显示歌曲名 */
async function renderCats() {
  const grid = $('#catGrid');
  grid.innerHTML = '<div class="list-loading" style="grid-column:1/-1"><i></i>加载热门分类...</div>';
  const cards = await Promise.all(CATS.map(async (c) => {
    try {
      const d = await api.search(c.kw, 1);
      const s = (d.songs || [])[0];
      if (s && s.pic) return { cat: c, song: s };
    } catch (e) { /* ignore */ }
    return { cat: c, song: null };
  }));
  grid.innerHTML = cards.map((c) => {
    const s = c.song;
    const cover = s ? coverUrl(s.pic) : PLACEHOLDER;
    const name = s ? esc(s.name) : esc(c.cat.cn);
    return `
    <button class="cat-item" data-kw="${esc(c.cat.kw)}">
      <div class="cov-wrap"><img src="${cover}" alt=""></div>
      <div class="cn">${name}</div><div class="en">${esc(c.cat.cn)}</div>
    </button>`;
  }).join('');
  $$('#catGrid .cat-item').forEach((b) =>
    b.addEventListener('click', () => openSearchPage(b.dataset.kw)));
  $$('#catGrid img').forEach((img) =>
    img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true }));
}

/* 最近聆听 */
function renderRecent() {
  const strip = $('#recentStrip');
  if (!state.recent.length) {
    strip.innerHTML = '<div class="recent-empty" style="width:100%">暂无播放记录，去搜索第一首歌吧</div>';
    return;
  }
  strip.innerHTML = state.recent.map((s, i) => `
    <div class="mini-card" data-i="${i}">
      <div class="cv"><img src="${coverUrl(s.pic)}" alt=""></div>
      <div class="nm">${esc(s.name)}</div><div class="ar">${esc((s.artists || []).join(' / '))}</div>
    </div>`).join('');
  $$('#recentStrip .mini-card').forEach((c) =>
    c.addEventListener('click', () => playSong(state.recent[+c.dataset.i])));
  $$('#recentStrip img').forEach((img) =>
    img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true }));
}
$('#seeAllRecent').addEventListener('click', () => switchTab('hist'));

/* ============================================================
   搜索页
   ============================================================ */
let searchToken = 0;

function openSearchPage(kw) {
  $('#searchPage').classList.add('show');
  const input = $('#searchInput');
  input.value = kw || '';
  hideSuggest();
  startSearch(kw || input.value, 1);
}

async function startSearch(kw, page = 1) {
  kw = (kw || '').trim();
  if (!kw) return;
  state.kw = kw; state.page = page;
  const token = ++searchToken;
  $('#songList').innerHTML = '<div class="list-loading"><i></i>正在检索音源库...</div>';
  $('#resultMeta').textContent = '';
  $('#pager').hidden = true;
  $('#sugTitle').hidden = true;
  $('#sugChips').innerHTML = '';
  try {
    const d = await api.search(kw, page);
    if (token !== searchToken) return;
    state.results = d.songs || [];
    state.total = d.total || 0;
    renderResults();
  } catch (e) {
    if (token !== searchToken) return;
    $('#songList').innerHTML = '<div class="list-empty">' + esc(e.message || '搜索失败') + '</div>';
  }
}

function renderResults() {
  $('#resultMeta').textContent = state.kw + ' · 共 ' + state.total + ' 首';
  const pages = Math.max(1, Math.ceil(state.total / 30));
  $('#pager').hidden = pages <= 1;
  $('#pageInfo').textContent = state.page + ' / ' + pages;
  $('#prevPage').disabled = state.page <= 1;
  $('#nextPage').disabled = state.page >= pages;

  const list = $('#songList');
  list.innerHTML = state.results.map((s, i) => {
    const active = state.cur && String(state.cur.id) === String(s.id);
    return `
    <div class="song-row ${active ? 'playing' : ''}" data-i="${i}">
      <span class="idx">${active ? '' : (i + 1)}</span>
      <div class="cov"><img src="${coverUrl(s.pic)}" alt=""><div class="eq-mini"><i></i><i></i><i></i></div></div>
      <div class="info">
        <div class="sname">${esc(s.name)}</div>
        <div class="sartist">${esc((s.artists || []).join(' / '))}${s.album ? ' · ' + esc(s.album) : ''}</div>
      </div>
      <div class="acts">
        <button class="icon-btn fav-add" title="收藏">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 21s-7.5-4.6-9.5-9A5.6 5.6 0 0112 6.2 5.6 5.6 0 0121.5 12C19.5 16.4 12 21 12 21z" stroke="currentColor" stroke-width="1.7"/></svg>
        </button>
        <span class="dur">${fmtTime(s.duration)}</span>
      </div>
    </div>`;
  }).join('') || '<div class="list-empty">没有找到相关歌曲，换个关键词试试</div>';

  $$('#songList .song-row').forEach((row) => {
    const s = state.results[+row.dataset.i];
    row.addEventListener('click', () => {
      state.playCtx = state.results;
      playSong(s);
    });
    row.querySelector('.fav-add').addEventListener('click', (e) => { e.stopPropagation(); addQueue(s); });
  });
  $$('#songList .cov img').forEach((img) =>
    img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true }));
}

$('#prevPage').addEventListener('click', () => { if (state.page > 1) startSearch(state.kw, state.page - 1); });
$('#nextPage').addEventListener('click', () => { if (state.page < Math.ceil(state.total / 30)) startSearch(state.kw, state.page + 1); });

/* 联想词 */
function hideSuggest() { $('#suggestBox').innerHTML = ''; }
(function initSuggest() {
  const input = $('#searchInput');
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const kw = input.value.trim();
    if (!kw) { hideSuggest(); return; }
    timer = setTimeout(async () => {
      try {
        const d = await api.suggest(kw);
        const list = (d && d.list) || [];
        if (!list.length) { hideSuggest(); return; }
        $('#suggestBox').innerHTML = list.map((s) => {
          const kwFull = (s.artist ? s.artist + ' ' : '') + s.name;
          return `<div class="sug-item" data-kw="${esc(kwFull)}">${esc(s.name)}<span>${esc(s.artist || '')}</span></div>`;
        }).join('');
        $$('#suggestBox .sug-item').forEach((el) =>
          el.addEventListener('click', () => { input.value = el.dataset.kw; hideSuggest(); startSearch(el.dataset.kw); }));
      } catch (e) { /* 静默 */ }
    }, 240);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') startSearch(input.value); });
  $('#searchBtn').addEventListener('click', () => startSearch(input.value));
})();
$('#searchBack').addEventListener('click', () => {
  $('#searchPage').classList.remove('show');
  const hs = $('#viewHome .scroll');
  if (hs) hs.scrollTo(0, 0);
});

/* 设置页 */
$('#openSettings').addEventListener('click', () => switchTab('settings'));
$('#settingsBack').addEventListener('click', () => switchTab('home'));
$('#clearCacheBtn').addEventListener('click', () => {
  try {
    Object.keys(localStorage).forEach((k) => {
      if (/cache|recent|lyric/i.test(k)) localStorage.removeItem(k);
    });
  } catch (e) { /* ignore */ }
  toast('歌曲缓存已清理');
  setTimeout(() => location.reload(), 600);
});
function doHomeSearch() {
  const kw = $('#homeSearchInput').value.trim();
  if (!kw) { $('#homeSearchInput').focus(); return; }
  openSearchPage(kw);
}
$('#homeSearchBtn').addEventListener('click', doHomeSearch);
$('#homeSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doHomeSearch(); });

/* ============================================================
   播放核心
   ============================================================ */
function songMeta(s) {
  return { id: s.id, name: s.name, artists: s.artists || [], album: s.album || '', pic: s.pic || '', duration: s.duration || 0, vip: !!s.vip, _source: s._source || s.source || '', url: s.url || '' };
}

async function playSong(s, opts = {}) {
  if (!s) return;
  s = songMeta(s);
  state.cur = s;
  state.failCount = 0;
  updateNowUI(s);
  syncFavUI();
  highlightPlaying();
  if (!s.url) loadLyric(s.id);
  try {
    const d = await api.play(s);
    audio.src = fullUrl(d.url);
    expectedSrc = audio.src;
    audio.play().catch(() => {});
    if (!opts.silent) toast('已连接音源 · ' + (d.source || 'default'), 'info', 1500);
  } catch (e) {
    toast(e.message || '获取播放地址失败', 'err');
    playNext(1, true);
  }
}

async function retryPlay(s, n) {
  try {
    const d = await api._get('/api/play?retry=' + n + '&id=' + encodeURIComponent(s.id) +
      '&name=' + encodeURIComponent(s.name || '') +
      '&artist=' + encodeURIComponent((s.artists || []).join('/')) +
      '&duration=' + (s.duration || 0) +
      '&vip=' + (s.vip ? 1 : 0) +
      '&source=' + encodeURIComponent(s.source || s._source || ''));
    audio.src = fullUrl(d.url);
    expectedSrc = audio.src;
    audio.play().catch(() => {});
    toast('已切换备用线路 · ' + (d.source || ''), 'info', 1500);
  } catch (e) {
    state.failedIds.add(s.id);
    toast('多线路均无法播放，自动切换下一首', 'err');
    playNext(1, true);
  }
}

function playNext(dir = 1, auto = false) {
  const src = state.playCtx.length > 0 ? state.playCtx : state.queue;
  const usable = src.filter((q) => !state.failedIds.has(q.id) || (state.cur && String(q.id) === String(state.cur.id)));
  const pool = usable.length ? usable : src;
  if (!pool.length) return;
  if (state.mode === 'single' && !auto && state.cur) { playSong(state.cur, { silent: true }); return; }
  if (pool.length === 1) {
    if (state.mode === 'order' && auto) return;
    playSong(pool[0], { silent: true });
    return;
  }
  let idx = pool.findIndex((q) => state.cur && String(q.id) === String(state.cur.id));
  if (state.mode === 'shuffle') {
    let r;
    do { r = Math.floor(Math.random() * pool.length); } while (r === idx);
    idx = r;
  } else if (state.mode === 'order') {
    idx = idx + dir;
    if (idx < 0 || idx >= pool.length) return;
  } else {
    idx = (idx + dir + pool.length) % pool.length;
  }
  playSong(pool[idx], { silent: auto });
}

audio.addEventListener('error', () => {
  if (!audio.src || audio.src !== expectedSrc) return;
  if (!state.cur) return;
  state.failCount += 1;
  if (state.failCount <= 2) {
    toast('该线路失效，自动尝试备用线路...', 'info', 1600);
    retryPlay(state.cur, state.failCount);
  } else {
    state.failedIds.add(state.cur.id);
    state.failCount = 0;
    toast('多线路均无法播放，自动切换下一首', 'err');
    playNext(1, true);
  }
});

audio.addEventListener('ended', () => {
  if (state.mode === 'single' && state.cur) {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  playNext(1, true);
});

audio.addEventListener('playing', () => {
  syncPlayState();
  $('#miniPlayer').classList.add('show');
  $('#mpProgress').classList.add('show');
  if (state.cur && String(state.cur.id) !== String(state.lastRecentId)) {
    state.lastRecentId = state.cur.id;
    pushHistory(state.cur);
    pushRecent(state.cur);
  }
});

function syncPlayState() {
  const playing = !audio.paused && !audio.ended && audio.readyState > 2;
  $('#playerView').classList.toggle('playing', playing);
  $('#mpPlay').innerHTML = playing
    ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.4" height="14" rx="1"/><rect x="13.6" y="5" width="3.4" height="14" rx="1"/></svg>'
    : '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>';
  $('#bigPlay').innerHTML = playing
    ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.4" height="14" rx="1"/><rect x="13.6" y="5" width="3.4" height="14" rx="1"/></svg>'
    : '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>';
}

/* ---------- 进度 ---------- */
function updateProgress() {
  const dur = audio.duration || 0;
  const cur = audio.currentTime || 0;
  const pct = dur ? (cur / dur) * 100 : 0;
  $('#pFill').style.width = pct + '%';
  $('#mpProgress').firstElementChild.style.width = pct + '%';
  $('#mpFill').style.width = pct + '%';
  $('#curTime').textContent = fmtTime(cur);
  $('#durTime').textContent = dur ? fmtTime(dur) : '00:00';
  $('#mpCur').textContent = fmtTime(cur);
  $('#mpDur').textContent = dur ? fmtTime(dur) : '00:00';
}
audio.addEventListener('timeupdate', updateProgress);
audio.addEventListener('durationchange', updateProgress);

(function bindPBar() {
  const bar = $('#pBar');
  const set = (e) => {
    const r = bar.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    if (audio.duration) audio.currentTime = x * audio.duration;
    updateProgress();
  };
  bar.addEventListener('pointerdown', (e) => {
    bar.setPointerCapture(e.pointerId);
    set(e);
    const move = (ev) => set(ev);
    const up = () => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
})();

/* ---------- 播放模式 ---------- */
const MODES = [
  { id: 'loop', label: '收藏循环', ic: '.ic-mode-list' },
  { id: 'order', label: '顺序播放', ic: '.ic-mode-order' },
  { id: 'single', label: '单曲循环', ic: '.ic-mode-single' },
  { id: 'shuffle', label: '随机播放', ic: '.ic-mode-shuffle' },
];
function applyMode() {
  MODES.forEach((m) => { const el = $(m.ic); if (el) el.hidden = m.id !== state.mode; });
  $('#modeBtn').classList.toggle('on', state.mode === 'loop');
}
$('#modeBtn').addEventListener('click', () => {
  const i = MODES.findIndex((m) => m.id === state.mode);
  state.mode = MODES[(i + 1) % MODES.length].id;
  store.set('sc_mode', state.mode);
  applyMode();
  toast(MODES.find((m) => m.id === state.mode).label, 'info', 1300);
});

/* ---------- 正在播放 UI ---------- */
function updateNowUI(s) {
  const artist = (s.artists || []).join(' / ') || '未知歌手';
  $('#pName').textContent = s.name;
  $('#pArtist').textContent = artist;
  $('#mpName').textContent = s.name;
  $('#mpArtist').textContent = artist;
  const cu = coverUrl(s.pic);
  $('#discCover').src = cu;
  $('#mpCover').src = cu;
  $('#discCover').onerror = () => { $('#discCover').src = PLACEHOLDER; };
  $('#mpCover').onerror = () => { $('#mpCover').src = PLACEHOLDER; };
  document.title = s.name + ' · SONIC CORE';
}

function highlightPlaying() {
  if (!state.cur) return;
  const curId = String(state.cur.id);
  $$('.song-row').forEach((r) => {
    const i = +r.dataset.i;
    let song = null;
    if (r.closest('#songList')) song = state.results[i];
    else if (r.closest('#favList')) song = state.queue[i];
    else if (r.closest('#histList')) song = state.history[i];
    r.classList.toggle('playing', !!(song && String(song.id) === curId));
  });
}

/* ============================================================
   歌词
   ============================================================ */
let lrcLines = [], lrcActive = -1;
let lrcProgrammaticScroll = false, lrcScrollTimer = null;

function parseLrc(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const stamps = line.match(/\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/g);
    if (!stamps) continue;
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const t of stamps) {
      const m = t.match(/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/);
      if (!m) continue;
      const time = (+m[1]) * 60 + (+m[2]) + (m[3] ? Number('0.' + m[3]) : 0);
      out.push({ time, text: content });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

async function loadLyric(id) {
  const box = $('#lrcBox');
  lrcLines = []; lrcActive = -1;
  box.innerHTML = '<div class="lrc-line">♪ 歌词加载中 ♪</div>';
  try {
    const d = await api.lyric(id);
    const main = parseLrc(d.lrc);
    const trans = parseLrc(d.tlyric);
    const tmap = new Map(trans.map((t) => [t.time.toFixed(2), t.text]));
    lrcLines = main.map((l) => ({ time: l.time, text: l.text, tr: tmap.get(l.time.toFixed(2)) || '' }));
    if (!lrcLines.length) {
      box.innerHTML = '<div class="lrc-line">♪ 暂无歌词 ♪</div>';
      return;
    }
    box.innerHTML = lrcLines.map((l, i) =>
      `<div class="lrc-line" data-i="${i}">${esc(l.text || '···')}${l.tr ? '<br><span class="lrc-tr">' + esc(l.tr) + '</span>' : ''}</div>`).join('');
    $$('#lrcBox .lrc-line').forEach((el) =>
      el.addEventListener('click', () => {
        const l = lrcLines[+el.dataset.i];
        if (l && audio.duration) audio.currentTime = l.time;
      }));
  } catch (e) {
    box.innerHTML = '<div class="lrc-line">♪ 歌词获取失败 ♪</div>';
  }
}

/* 歌词跟随滚动：当前行高亮并平滑居中（同桌面版逻辑） */
function syncLrc() {
  if (!lrcLines.length || !audio.duration) return;
  const t = audio.currentTime + 0.2;
  let i = lrcLines.length - 1;
  while (i >= 0 && lrcLines[i].time > t) i--;
  if (i !== lrcActive) {
    lrcActive = i;
    const lines = $$('#lrcBox .lrc-line');
    lines.forEach((el, k) => el.classList.toggle('cur', k === i));
    const el = lines[i];
    if (el) {
      const box = $('#lrcBox');
      const target = Math.max(0, el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2);
      lrcProgrammaticScroll = true;
      box.scrollTo({ top: target, behavior: 'smooth' });
      setTimeout(() => { lrcProgrammaticScroll = false; }, 500);
    }
  }
}
audio.addEventListener('timeupdate', syncLrc);

/* 滑动歌词后松手 → 按当前停留在中间的那行跳转播放（无需点击） */
(function bindLrcScrub() {
  const box = $('#lrcBox');
  let scrubbing = false;
  const seekToCenter = () => {
    if (!lrcLines.length || !audio.duration) return;
    const lines = $$('#lrcBox .lrc-line');
    if (!lines.length) return;
    const center = box.scrollTop + box.clientHeight / 2;
    let best = 0, bestDist = Infinity;
    lines.forEach((el, k) => {
      const mid = el.offsetTop + el.offsetHeight / 2;
      const d = Math.abs(mid - center);
      if (d < bestDist) { bestDist = d; best = k; }
    });
    const l = lrcLines[best];
    if (l) {
      audio.currentTime = l.time;
      lrcActive = -1;
      syncLrc();
      toast('跳转至 ' + fmtTime(l.time), 'info', 900);
    }
  };
  box.addEventListener('touchstart', () => { scrubbing = true; clearTimeout(lrcScrollTimer); }, { passive: true });
  box.addEventListener('pointerdown', () => { scrubbing = true; clearTimeout(lrcScrollTimer); });
  box.addEventListener('scroll', () => {
    if (lrcProgrammaticScroll) return;
    clearTimeout(lrcScrollTimer);
    lrcScrollTimer = setTimeout(() => { scrubbing = false; seekToCenter(); }, 180);
  }, { passive: true });
  box.addEventListener('touchend', () => {
    clearTimeout(lrcScrollTimer);
    lrcScrollTimer = setTimeout(() => { scrubbing = false; seekToCenter(); }, 180);
  }, { passive: true });
})();

/* ============================================================
   收藏（服务端保存）
   ============================================================ */
function saveQueue() { api.saveCollection(state.queue); }

function renderFav() {
  $('#favCount').textContent = state.queue.length + ' 首歌曲';
  const list = $('#favList');
  list.innerHTML = state.queue.length ? state.queue.map((s, i) => `
    <div class="song-row" data-i="${i}">
      <div class="cov"><img src="${coverUrl(s.pic)}" alt=""><div class="eq-mini"><i></i><i></i><i></i></div></div>
      <div class="info">
        <div class="sname">${esc(s.name)}</div>
        <div class="sartist">${esc((s.artists || []).join(' / '))}</div>
      </div>
      <div class="acts">
        <button class="icon-btn liked fav-del" title="移除">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-7.5-4.6-9.5-9A5.6 5.6 0 0112 6.2 5.6 5.6 0 0121.5 12C19.5 16.4 12 21 12 21z"/></svg>
        </button>
        <span class="dur">${fmtTime(s.duration)}</span>
      </div>
    </div>`).join('')
    : '<div class="list-empty">收藏是空的<br>去搜索一首歌，点击 ♥ 收藏</div>';
  $$('#favList .song-row').forEach((row) => {
    const s = state.queue[+row.dataset.i];
    row.addEventListener('click', (e) => {
      if (e.target.closest('.fav-del')) {
        e.stopPropagation();
        state.queue.splice(+row.dataset.i, 1);
        saveQueue(); renderFav(); highlightPlaying();
        toast('已移除收藏');
        return;
      }
      state.playCtx = state.queue;
      playSong(s);
    });
    const img = row.querySelector('img');
    if (img) img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true });
  });
}

function addQueue(s) {
  s = songMeta(s);
  if (state.queue.some((q) => String(q.id) === String(s.id))) { toast('已在收藏中'); return; }
  state.queue.push(s);
  saveQueue();
  renderFav();
  toast('已加入收藏');
}

$('#clearFav').addEventListener('click', () => {
  state.queue = [];
  saveQueue(); renderFav(); highlightPlaying();
  toast('收藏已清空');
});

async function loadCollection() {
  try {
    const list = await api.getCollection();
    if (Array.isArray(list) && list.length) {
      state.queue = list;
      renderFav();
    }
  } catch (e) { /* 首次使用 */ }
}

/* ============================================================
   历史记录（本地存储）
   ============================================================ */
function pushHistory(s) {
  const item = songMeta(s);
  item.time = Date.now();
  state.history = [item].concat(state.history.filter((r) => String(r.id) !== String(item.id))).slice(0, 200);
  store.set('sc_history', state.history);
  renderHistory();
}
function pushRecent(s) {
  const item = songMeta(s);
  state.recent = [item].concat(state.recent.filter((r) => String(r.id) !== String(item.id))).slice(0, 12);
  store.set('sc_recent', state.recent);
  renderRecent();
}

function fmtWhen(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
}

function renderHistory() {
  const list = $('#histList');
  if (!state.history.length) {
    list.innerHTML = '<div class="list-empty">暂无播放记录<br>去搜索第一首歌吧</div>';
    return;
  }
  list.innerHTML = state.history.map((s, i) => `
    <div class="song-row" data-i="${i}">
      <div class="cov"><img src="${coverUrl(s.pic)}" alt=""></div>
      <div class="info">
        <div class="sname">${esc(s.name)}</div>
        <div class="sartist">${esc((s.artists || []).join(' / '))}</div>
      </div>
      <div class="acts">
        <button class="icon-btn hist-del" title="删除这条记录">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
        </button>
        <span class="time-label">${fmtWhen(s.time)}</span>
        <span class="dur">${fmtTime(s.duration)}</span>
      </div>
    </div>`).join('');
  $$('#histList .song-row').forEach((row) =>
    row.addEventListener('click', () => {
      state.playCtx = state.history;
      playSong(state.history[+row.dataset.i]);
    }));
  $$('#histList .hist-del').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const i = +btn.closest('.song-row').dataset.i;
      const name = state.history[i] && state.history[i].name;
      state.history.splice(i, 1);
      store.set('sc_history', state.history);
      renderHistory();
      toast('已删除「' + (name || '记录') + '」', 'info', 1600);
    }));
  $$('#histList img').forEach((img) =>
    img.addEventListener('error', () => { img.src = PLACEHOLDER; }, { once: true }));
}

$('#clearHist').addEventListener('click', () => {
  state.history = [];
  store.set('sc_history', []);
  renderHistory();
  toast('历史已清空');
});

/* ============================================================
   Tab 切换
   ============================================================ */
function switchTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#viewHome').classList.toggle('hidden-view', name !== 'home');
  $('#viewFav').classList.toggle('hidden-view', name !== 'fav');
  $('#viewHist').classList.toggle('hidden-view', name !== 'hist');
  $('#viewSettings').classList.toggle('hidden-view', name !== 'settings');
  const tb = document.querySelector('.tabbar');
  if (tb) tb.classList.toggle('hidden-view', name === 'settings');
  const mp = $('#miniPlayer');
  const mpProg = $('#mpProgress');
  if (mp) mp.classList.toggle('hidden-view', name === 'settings');
  if (mpProg) mpProg.classList.toggle('hidden-view', name === 'settings');
  if (name === 'home') {
    const hs = $('#viewHome .scroll');
    if (hs) hs.scrollTo(0, 0);
  }
  if (name === 'fav') renderFav();
  if (name === 'hist') renderHistory();
}
$$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

/* ============================================================
   播放器交互
   ============================================================ */
$('#mpPlay').addEventListener('click', () => {
  if (!state.cur) {
    if (state.queue.length) playSong(state.queue[0]);
    else if (state.results.length) playSong(state.results[0]);
    return;
  }
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
});
$('#bigPlay').addEventListener('click', () => $('#mpPlay').click());
$('#mpNext').addEventListener('click', () => playNext(1));
$('#mpPrev').addEventListener('click', () => playNext(-1));
$('#nextBtn').addEventListener('click', () => playNext(1));
$('#prevBtn').addEventListener('click', () => playNext(-1));
$('#playerClose').addEventListener('click', () => $('#playerView').classList.remove('show'));
$('#mpCoverWrap').addEventListener('click', () => $('#playerView').classList.add('show'));
$('#mpName').addEventListener('click', () => $('#playerView').classList.add('show'));

function isFav(s) { return state.queue.some((q) => String(q.id) === String(s.id)); }
function syncFavUI() {
  const on = !!(state.cur && isFav(state.cur));
  $('#favToggle').classList.toggle('liked', on);
  $('#playerFav').classList.toggle('liked', on);
  const p = document.querySelector('#playerFav svg path');
  if (p) p.setAttribute('fill', on ? 'currentColor' : 'none');
}

$('#favToggle').addEventListener('click', () => {
  if (!state.cur) return;
  if (isFav(state.cur)) {
    state.queue = state.queue.filter((q) => String(q.id) !== String(state.cur.id));
    toast('已取消收藏');
  } else {
    addQueue(state.cur);
  }
  syncFavUI();
  renderFav();
});
$('#playerFav').addEventListener('click', () => $('#favToggle').click());

/* 频谱（迷你条动画，用 CSS 已有，此处播放页 EQ 由 CSS 处理） */

/* ============================================================
   初始化
   ============================================================ */
(async function init() {
  API_BASE = await detectApi();
  applyMode();
  renderCats();
  renderRecent();
  renderHistory();
  renderFav();
  loadHot();
  loadCollection();
})();
