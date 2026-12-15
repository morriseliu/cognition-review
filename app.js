'use strict';
/* 认知复盘库 — 条目数据存本机 IndexedDB + 用户自己的私有 Gist。
   本文件不含任何个人数据；Gist ID / token 只存在浏览器 localStorage。
   旧版 localStorage 数据迁移到 IndexedDB 后保留原样作备份，不再写入。 */
const INBOX_ID = 'inbox';
const LS_DATA = 'cognition-review-data-v1';
const LS_SETTINGS = 'cognition-review-settings-v1';
const IDB_NAME = 'cognition-review-db';
const IDB_STORE = 'kv';
const IDB_KEY = 'state-v1';
const GIST_FILE = 'cognition-review-data.json';
const GIST_CHUNK_MAX_BYTES = 800 * 1024; /* Gist API 对 >1MB 文件截断内容，每块控制在 800KB 内 */
const GIST_CHUNK_RE = /^cognition-review-data-(\d+)\.json$/;
const GIST_MANIFEST_FORMAT = 'cognition-review-chunked-v1';
const MAX_IMAGES = 3;        /* 每条最多 3 张图片 */
const IMG_MAX_EDGE = 1280;   /* 压缩后最长边 px */
const IMG_JPEG_QUALITY = 0.7;

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
function nowISO() { return new Date().toISOString(); }
function today() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

function emptyState() {
  return { version: 1, partitions: [{ id: INBOX_ID, name: '收件箱', createdAt: nowISO(), updatedAt: nowISO() }], entries: [] };
}

/* 合并：按 id 对齐，updatedAt 新的胜出；deleted:true 为墓碑，防同步复活。 */
function mergeList(a, b) {
  const map = new Map();
  for (const item of [...(a || []), ...(b || [])]) {
    if (!item || !item.id) continue;
    const old = map.get(item.id);
    if (!old || String(item.updatedAt || '') >= String(old.updatedAt || '')) map.set(item.id, item);
  }
  return [...map.values()];
}
/* 条目图片：旧数据没有 images 字段时按空数组；只保留 data URL，最多 3 张。 */
function entryImages(e) {
  if (!e || !Array.isArray(e.images)) return [];
  return e.images.filter(x => typeof x === 'string' && x.startsWith('data:image/')).slice(0, MAX_IMAGES);
}
function addImages(existing, incoming) {
  const cur = entryImages({ images: existing });
  const room = Math.max(0, MAX_IMAGES - cur.length);
  return cur.concat(entryImages({ images: incoming }).slice(0, room));
}
function removeImageAt(images, i) {
  const cur = entryImages({ images });
  if (i >= 0 && i < cur.length) cur.splice(i, 1);
  return cur;
}
/* 压缩目标尺寸：最长边压到 maxEdge，等比缩放，不放大。 */
function fitDimensions(w, h, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function mergeState(a, b) {
  const s = { version: 1, partitions: mergeList(a && a.partitions, b && b.partitions), entries: mergeList(a && a.entries, b && b.entries).map(e => ({ ...e, images: entryImages(e) })) };
  if (!s.partitions.some(p => p.id === INBOX_ID && !p.deleted)) {
    s.partitions.push({ id: INBOX_ID, name: '收件箱', createdAt: nowISO(), updatedAt: nowISO() });
  }
  return s;
}
function livePartitions(s) { return s.partitions.filter(p => !p.deleted); }
function liveEntries(s) {
  const ok = new Set(livePartitions(s).map(p => p.id));
  return s.entries.filter(e => !e.deleted).map(e => ok.has(e.partitionId) ? e : { ...e, partitionId: INBOX_ID });
}
function searchEntries(entries, kw) {
  kw = (kw || '').trim().toLowerCase();
  if (!kw) return entries;
  return entries.filter(e => [e.title, e.judgment, e.basis, e.result, e.lesson, e.suggestedPartition]
    .some(v => (v || '').toLowerCase().includes(kw)));
}

function isValidStateShape(s) {
  return !!s && typeof s === 'object' && Array.isArray(s.partitions) && Array.isArray(s.entries);
}

/* 同步诊断：token/Gist ID 粘贴时可能带入空格换行、全角字符、中文标点、零宽字符，
   混进请求头会非法，fetch 发出前直接抛 TypeError，看起来像网络问题（已实测复现）。
   全角字母数字先转半角救回来（全删会把整个 token 删空），其余只保留合法字符：
   token 是字母数字下划线（ghp_…/github_pat_…），Gist ID 是字母数字。 */
function toHalfWidth(s) {
  return s.replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ');
}
function cleanCredential(v) { return toHalfWidth(String(v || '')).replace(/[^A-Za-z0-9_]/g, ''); }
function cleanGistId(v) { return toHalfWidth(String(v || '')).replace(/[^A-Za-z0-9]/g, ''); }
/* fetch 网络层失败（连不上/超时/被墙）在 Safari 抛 TypeError；HTTP 错误是正常返回的响应。 */
function isNetworkError(e) { return !!e && (e.name === 'TypeError' || e instanceof TypeError); }
const NETWORK_ERROR_MSG = '连不上 GitHub，检查网络或代理后重试';
function httpSyncError(step, status) {
  let msg = step + '失败 HTTP ' + status;
  if (status === 401 || status === 403) msg += '：token 无效或权限不够';
  else if (status === 404) msg += '：Gist 不存在或 token 无权访问';
  return new Error(msg);
}
/* 网络层失败自动重试一次（间隔约 2 秒）；HTTP 错误不重试，原样返回响应。 */
async function fetchWithRetry(fetchFn, url, opts, sleepFn) {
  try {
    return await fetchFn(url, opts);
  } catch (e) {
    if (!isNetworkError(e)) throw e;
    await (sleepFn || (ms => new Promise(r => setTimeout(r, ms))))(2000);
    try {
      return await fetchFn(url, opts);
    } catch (e2) {
      if (isNetworkError(e2)) throw new Error(NETWORK_ERROR_MSG);
      throw e2;
    }
  }
}

/* Gist 同步切块：GIST_FILE 存清单，状态 JSON 切成多块同存一个 Gist。
   旧版单文件（GIST_FILE 直接是状态 JSON）可读，下次同步自动转切块格式。 */
function chunkFileName(i) { return 'cognition-review-data-' + String(i).padStart(3, '0') + '.json'; }
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
/* 按 UTF-8 字节数切分，不拆代理对；拼回与原文逐字一致。 */
function splitTextByBytes(text, maxBytes) {
  const chunks = [];
  let start = 0, bytes = 0, i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const chLen = cp > 0xFFFF ? 2 : 1;
    const chBytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + chBytes > maxBytes && i > start) {
      chunks.push(text.slice(start, i));
      start = i; bytes = 0;
    }
    bytes += chBytes; i += chLen;
  }
  if (start < text.length || chunks.length === 0) chunks.push(text.slice(start));
  return chunks;
}
/* 组装 PATCH 的 files：清单 + 全部块；Gist 里多余的旧块设 null 删除，不留残块。 */
function buildGistWritePayload(state, existingFileNames) {
  const text = JSON.stringify(state);
  const chunks = splitTextByBytes(text, GIST_CHUNK_MAX_BYTES);
  const files = {};
  files[GIST_FILE] = { content: JSON.stringify({ format: GIST_MANIFEST_FORMAT, chunks: chunks.length, length: text.length, hash: fnv1a(text) }) };
  chunks.forEach((c, i) => { files[chunkFileName(i)] = { content: c }; });
  for (const name of existingFileNames || []) {
    if (GIST_CHUNK_RE.test(name) && !(name in files)) files[name] = null;
  }
  return { files };
}
async function gistFileText(file, fetchRawText) {
  if (!file) return null;
  if (file.truncated || typeof file.content !== 'string') {
    if (file.raw_url && fetchRawText) return fetchRawText(file.raw_url);
    throw new Error('远端数据不完整');
  }
  return file.content;
}
/* 读远端状态：无数据文件返回 null；旧单文件直接解析；切块按清单拼回并校验。
   任何残缺/损坏都抛错，调用方中止同步，绝不拿本地数据覆盖远端。 */
async function readGistState(gist, fetchRawText) {
  const files = (gist && gist.files) || {};
  const main = files[GIST_FILE];
  if (!main) {
    if (Object.keys(files).some(n => GIST_CHUNK_RE.test(n))) throw new Error('远端数据不完整');
    return null;
  }
  const mainText = await gistFileText(main, fetchRawText);
  let parsed;
  try { parsed = JSON.parse(mainText); } catch (e) { throw new Error('远端数据损坏'); }
  if (isValidStateShape(parsed)) return parsed; /* 旧版单文件格式 */
  if (!parsed || parsed.format !== GIST_MANIFEST_FORMAT || !Number.isInteger(parsed.chunks) || parsed.chunks < 1) {
    throw new Error('远端数据损坏');
  }
  let text = '';
  for (let i = 0; i < parsed.chunks; i++) {
    const part = await gistFileText(files[chunkFileName(i)], fetchRawText);
    if (typeof part !== 'string') throw new Error('远端数据不完整');
    text += part;
  }
  if (text.length !== parsed.length || fnv1a(text) !== parsed.hash) throw new Error('远端数据损坏');
  let state;
  try { state = JSON.parse(text); } catch (e) { throw new Error('远端数据损坏'); }
  if (!isValidStateShape(state)) throw new Error('远端数据损坏');
  return state;
}

/* 存储层：io 由浏览器端注入（IndexedDB + localStorage），Node 测试注入假实现。
   loadState 规则：
   - IndexedDB 有合法数据 → 用它，localStorage 旧数据原样保留作备份，不读不写；
   - IndexedDB 无数据/数据不合法 → 读 localStorage 旧数据迁移写入 IndexedDB，
     迁移成功后只写 IndexedDB，旧数据冻结作备份，避免双写不一致；
   - IndexedDB 不可用或迁移写入失败 → 回退 localStorage（mode='ls'），界面提示受限；
   - localStorage 数据损坏 → 先备份到 corrupt 键，再从空开始。
   persistState 失败直接抛错，调用方必须提示，绝不静默；
   IndexedDB 模式下保存失败不改写 localStorage，避免新旧两份数据分叉。 */
function createStore(io) {
  let mode = null;
  async function loadState() {
    let idbValue = null, idbOk = true;
    try { idbValue = await io.idbGet(); } catch (e) { idbOk = false; }
    if (idbOk && isValidStateShape(idbValue)) {
      mode = 'idb';
      return { state: mergeState(emptyState(), idbValue), mode, migrated: false };
    }
    let raw = null;
    try { raw = io.lsGet(); } catch (e) { raw = null; }
    let state = emptyState(), migrated = false;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!isValidStateShape(parsed)) throw new Error('shape');
        state = mergeState(emptyState(), parsed);
        migrated = true;
      } catch (e) {
        try { io.lsBackupCorrupt(raw); } catch (_) {}
        state = emptyState();
      }
    }
    if (idbOk) {
      try {
        await io.idbPut(state);
        mode = 'idb';
        return { state, mode, migrated };
      } catch (e) { /* 迁移写入失败：回退 localStorage，数据仍在原处 */ }
    }
    mode = 'ls';
    return { state, mode, migrated: false };
  }
  async function persistState(state) {
    if (mode === 'idb') { await io.idbPut(state); return; }
    io.lsSet(JSON.stringify(state));
  }
  return { loadState, persistState, getMode: () => mode };
}

/* 自动创建 Gist：用 token 建 secret gist，初始文件直接是现有切块格式（清单+块），
   建完即含当前数据，随后同步读回合并不会冲突。已有 ID 时先确认再建，旧 ID 被替换。 */
function planAutoCreate(existingId) { return { needsConfirm: !!cleanGistId(existingId) }; }
async function createGist(fetchFn, token, state, sleepFn) {
  const headers = { 'Authorization': 'Bearer ' + cleanCredential(token), 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' };
  const payload = { description: '认知复盘库数据', public: false, files: buildGistWritePayload(state, []).files };
  const r = await fetchWithRetry(fetchFn, 'https://api.github.com/gists', { method: 'POST', headers, body: JSON.stringify(payload) }, sleepFn);
  if (!r.ok) throw httpSyncError('创建', r.status);
  const gist = await r.json();
  if (!gist || !gist.id) throw new Error('创建失败：GitHub 未返回 Gist ID');
  return gist.id;
}

/* 测试连接（分层诊断）：同步报「连不上 GitHub」时区分卡在哪一层。
   第一步无请求头 GET api.github.com 根路径（简单请求，无 CORS 预检）测网络直达；
   第二步带 Authorization 头 GET 目标 Gist（触发预检，与同步同路径）测预检/token/Gist；
   第三步只报清洗后 token 长度与前 4 位前缀、Gist ID 长度，判断粘贴是否完整，不露完整 token。
   每步超时 8 秒。返回一两行短句汇总。 */
async function fetchWithTimeout(fetchFn, url, opts, timeoutMs) {
  const ms = timeoutMs || 8000;
  const o = Object.assign({}, opts || {});
  let ctrl = null, timedOut = false;
  if (typeof AbortController !== 'undefined') { ctrl = new AbortController(); o.signal = ctrl.signal; }
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
      const err = new Error('timeout'); err.name = 'TimeoutError'; reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fetchFn(url, o), timeout]);
  } catch (e) {
    if (timedOut) { const err = new Error('timeout'); err.name = 'TimeoutError'; throw err; }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
async function testConnection(fetchFn, gistId, token, timeoutMs) {
  const id = cleanGistId(gistId), tk = cleanCredential(token);
  let step1;
  try {
    const r = await fetchWithTimeout(fetchFn, 'https://api.github.com/', {}, timeoutMs);
    step1 = '直连通 HTTP ' + r.status;
  } catch (e) {
    step1 = e && e.name === 'TimeoutError' ? '直连超时' : '直连不通（网络层）';
  }
  let step2;
  if (!id) step2 = '带token未测（无Gist ID）';
  else if (!tk) step2 = '带token未测（无token）';
  else {
    try {
      const headers = { 'Authorization': 'Bearer ' + tk, 'Accept': 'application/vnd.github+json' };
      const r = await fetchWithTimeout(fetchFn, 'https://api.github.com/gists/' + encodeURIComponent(id), { headers }, timeoutMs);
      if (r.status === 401 || r.status === 403) step2 = '带token通 HTTP ' + r.status + '（token问题）';
      else if (r.status === 404) step2 = '带token通 HTTP 404（Gist不存在）';
      else step2 = '带token通 HTTP ' + r.status;
    } catch (e) {
      step2 = e && e.name === 'TimeoutError' ? '带token超时' : '带token不通（网络层）';
    }
  }
  const tokenPart = tk ? 'token ' + tk.length + '位 ' + tk.slice(0, 4) : 'token 未填';
  const gistPart = 'Gist ID ' + id.length + '位';
  return [step1, step2, tokenPart, gistPart].join(' · ');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { INBOX_ID, MAX_IMAGES, IMG_MAX_EDGE, IMG_JPEG_QUALITY, GIST_FILE, GIST_CHUNK_MAX_BYTES, emptyState, mergeState, livePartitions, liveEntries, searchEntries, entryImages, addImages, removeImageAt, fitDimensions, isValidStateShape, createStore, chunkFileName, splitTextByBytes, buildGistWritePayload, readGistState, cleanCredential, cleanGistId, isNetworkError, httpSyncError, fetchWithRetry, NETWORK_ERROR_MSG, planAutoCreate, createGist, fetchWithTimeout, testConnection };
}

if (typeof document !== 'undefined') {
  let state = emptyState();
  let loaded = false;
  let currentPartition = INBOX_ID;
  let editingId = null;
  let editingImages = [];
  let syncTimer = null;

  const $ = id => document.getElementById(id);
  const esc = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* IndexedDB 读写整个 state（含图片 base64）。 */
  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IndexedDB 不可用')); return; }
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => db.close();
          resolve(db);
        };
        req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
        req.onblocked = () => setStatus('加载中…');
      });
    }
    return dbPromise;
  }
  async function idbGet() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbPut(value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('保存失败'));
      tx.onabort = () => reject(tx.error || new Error('保存失败'));
    });
  }
  const store = createStore({
    idbGet, idbPut,
    lsGet: () => localStorage.getItem(LS_DATA),
    lsSet: v => localStorage.setItem(LS_DATA, v),
    lsBackupCorrupt: raw => localStorage.setItem(LS_DATA + '-corrupt-backup', raw)
  });
  const limitTag = () => store.getMode() === 'ls' ? ' · 本机存储受限' : '';

  /* 本机存储写满/失败时明确报错并返回 false，绝不静默丢数据。 */
  async function persist() {
    try {
      await store.persistState(state);
      return true;
    } catch (e) {
      alert('保存失败：本机存储已满');
      return false;
    }
  }
  async function save() {
    if (!loaded) return false;
    if (!(await persist())) { render(); return false; } /* 失败也刷新列表，界面与内存一致 */
    render();
    scheduleSync();
    return true;
  }
  function settings() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      return { gistId: cleanGistId(s.gistId), token: cleanCredential(s.token) };
    } catch (e) { return {}; }
  }
  function setStatus(msg) { $('syncStatus').textContent = msg; }

  function render() {
    const parts = livePartitions(state);
    if (!parts.some(p => p.id === currentPartition)) currentPartition = INBOX_ID;
    const entries = liveEntries(state);
    $('partitions').innerHTML = parts.map(p => {
      const n = entries.filter(e => e.partitionId === p.id).length;
      return `<button class="chip${p.id === currentPartition ? ' active' : ''}" data-part="${esc(p.id)}">${esc(p.name)}<span class="n">${n}</span></button>`;
    }).join('');
    document.querySelectorAll('.chip').forEach(el => el.onclick = () => { currentPartition = el.dataset.part; render(); });

    const kw = $('search').value;
    let list = entries.filter(e => e.partitionId === currentPartition);
    list = searchEntries(list, kw).sort((x, y) => String(y.date).localeCompare(String(x.date)) || String(y.updatedAt).localeCompare(String(x.updatedAt)));

    if (list.length === 0) {
      $('list').innerHTML = '';
      return;
    }
    $('list').innerHTML = list.map(e => {
      const imgs = entryImages(e);
      return `
      <article class="card" data-id="${esc(e.id)}">
        <h3>${esc(e.title)}${e.suggestedPartition && e.partitionId === INBOX_ID ? `<span class="tag">建议：${esc(e.suggestedPartition)}</span>` : ''}</h3>
        <span class="date">${esc(e.date)}</span>
        <p>${esc(e.judgment)}</p>
        ${imgs.length ? `<div class="card-thumbs">${imgs.map(src => `<img class="card-thumb" src="${esc(src)}" alt="条目图片" loading="lazy">`).join('')}</div>` : ''}
      </article>`;
    }).join('');
    document.querySelectorAll('.card').forEach(el => el.onclick = () => openEntry(el.dataset.id));
    document.querySelectorAll('.card-thumb').forEach(img => img.onclick = ev => { ev.stopPropagation(); openLightbox(img.src); });
  }

  function fillPartitionSelect(selected) {
    $('fPartition').innerHTML = livePartitions(state)
      .map(p => `<option value="${esc(p.id)}"${p.id === selected ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  }
  function openLightbox(src) {
    $('lightboxImg').src = src;
    $('lightbox').classList.remove('hidden');
  }
  function closeLightbox() {
    $('lightbox').classList.add('hidden');
    $('lightboxImg').removeAttribute('src');
  }
  $('btnCloseLightbox').onclick = closeLightbox;
  $('lightbox').onclick = ev => { if (ev.target === $('lightbox')) closeLightbox(); };

  function renderEditImages() {
    $('fImageList').innerHTML = editingImages.map((src, i) => `
      <div class="thumb"><img src="${esc(src)}" alt="条目图片" data-i="${i}"><button type="button" class="thumb-del" data-i="${i}" aria-label="删除图片">×</button></div>`).join('');
    document.querySelectorAll('#fImageList .thumb img').forEach(img => img.onclick = () => openLightbox(editingImages[Number(img.dataset.i)]));
    document.querySelectorAll('#fImageList .thumb-del').forEach(btn => btn.onclick = () => {
      editingImages = removeImageAt(editingImages, Number(btn.dataset.i));
      renderEditImages();
    });
    const full = editingImages.length >= MAX_IMAGES;
    $('fImages').disabled = full;
    $('btnAddImage').classList.toggle('disabled', full);
  }

  /* 浏览器端压缩：最长边 1280px、JPEG 0.7，返回 base64 data URL。 */
  async function compressImage(file) {
    let source = null, w = 0, h = 0, objectUrl = null;
    try {
      try { source = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
      catch (e) { source = null; }
      if (source) {
        w = source.width; h = source.height;
      } else {
        objectUrl = URL.createObjectURL(file);
        source = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('图片读取失败'));
          img.src = objectUrl;
        });
        w = source.naturalWidth; h = source.naturalHeight;
      }
      const size = fitDimensions(w, h, IMG_MAX_EDGE);
      const canvas = document.createElement('canvas');
      canvas.width = size.width; canvas.height = size.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size.width, size.height);
      ctx.drawImage(source, 0, 0, size.width, size.height);
      return canvas.toDataURL('image/jpeg', IMG_JPEG_QUALITY);
    } finally {
      if (source && source.close) source.close();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }

  $('fImages').onchange = async ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    if (!files.length) return;
    const room = MAX_IMAGES - editingImages.length;
    if (room <= 0) { alert('每条最多 ' + MAX_IMAGES + ' 张图片'); return; }
    const picked = files.slice(0, room);
    for (const f of picked) {
      try {
        editingImages = addImages(editingImages, [await compressImage(f)]);
        renderEditImages();
      } catch (e) {
        alert('图片添加失败：' + (f.name || ''));
      }
    }
    if (files.length > room) alert('每条最多 ' + MAX_IMAGES + ' 张图片，已添加 ' + picked.length + ' 张');
  };

  function openEntry(id) {
    if (!loaded) return;
    editingId = id || null;
    const e = id ? liveEntries(state).find(x => x.id === id) : null;
    $('entryModalTitle').textContent = e ? '条目' : '记一条';
    $('fTitle').value = e ? e.title : '';
    $('fDate').value = e ? e.date : today();
    fillPartitionSelect(e ? e.partitionId : currentPartition);
    $('fJudgment').value = e ? e.judgment || '' : '';
    $('fBasis').value = e ? e.basis || '' : '';
    $('fResult').value = e ? e.result || '' : '待验证';
    $('fLesson').value = e ? e.lesson || '' : '';
    $('fMeta').innerHTML = e ? [e.suggestedPartition ? '建议分区：' + esc(e.suggestedPartition) : '', e.source ? '来源：' + esc(e.source) : ''].filter(Boolean).join('<br>') : '';
    editingImages = e ? entryImages(e) : [];
    renderEditImages();
    $('btnDeleteEntry').classList.toggle('hidden', !e);
    $('entryModal').classList.remove('hidden');
  }
  function closeEntry() { $('entryModal').classList.add('hidden'); editingId = null; editingImages = []; }

  $('btnAddEntry').onclick = () => openEntry(null);
  $('btnCancelEntry').onclick = closeEntry;
  $('btnSaveEntry').onclick = async () => {
    const title = $('fTitle').value.trim();
    if (!title) { alert('先填标题'); return; }
    const data = {
      title, date: $('fDate').value || today(), partitionId: $('fPartition').value,
      judgment: $('fJudgment').value.trim(), basis: $('fBasis').value.trim(),
      result: $('fResult').value.trim() || '待验证', lesson: $('fLesson').value.trim(),
      images: [...editingImages],
      updatedAt: nowISO()
    };
    if (editingId) {
      const e = state.entries.find(x => x.id === editingId);
      Object.assign(e, data);
    } else {
      const entry = { id: uid(), createdAt: nowISO(), source: '本人记录', ...data };
      state.entries.push(entry);
      editingId = entry.id; /* 保存失败重试时更新同一条，不重复建 */
    }
    currentPartition = data.partitionId;
    if (await save()) closeEntry(); /* 保存失败留在编辑界面，可重试 */
  };
  $('btnDeleteEntry').onclick = async () => {
    if (!editingId || !confirm('删除这条条目？')) return;
    const e = state.entries.find(x => x.id === editingId);
    e.deleted = true; e.updatedAt = nowISO();
    if (await save()) closeEntry(); /* 保存失败留在编辑界面，可重试 */
  };

  $('btnAddPartition').onclick = async () => {
    if (!loaded) return;
    const name = prompt('新分区名字：');
    if (!name || !name.trim()) return;
    if (livePartitions(state).some(p => p.name === name.trim())) { alert('已有同名分区'); return; }
    const p = { id: uid(), name: name.trim(), createdAt: nowISO(), updatedAt: nowISO() };
    state.partitions.push(p); currentPartition = p.id; await save();
  };
  $('btnRenamePartition').onclick = async () => {
    if (!loaded) return;
    if (currentPartition === INBOX_ID) { alert('收件箱不能改名'); return; }
    const p = state.partitions.find(x => x.id === currentPartition);
    const name = prompt('分区新名字：', p.name);
    if (!name || !name.trim()) return;
    p.name = name.trim(); p.updatedAt = nowISO(); await save();
  };
  $('btnDeletePartition').onclick = async () => {
    if (!loaded) return;
    if (currentPartition === INBOX_ID) { alert('收件箱不能删除'); return; }
    const p = state.partitions.find(x => x.id === currentPartition);
    const n = liveEntries(state).filter(e => e.partitionId === p.id).length;
    const msg = n ? `删除分区「${p.name}」？里面 ${n} 条条目会自动回到收件箱，不会丢。` : `删除空分区「${p.name}」？`;
    if (!confirm(msg)) return;
    for (const e of state.entries) if (!e.deleted && e.partitionId === p.id) { e.partitionId = INBOX_ID; e.updatedAt = nowISO(); }
    p.deleted = true; p.updatedAt = nowISO();
    currentPartition = INBOX_ID; await save();
  };

  $('search').oninput = render;

  /* 设置 / 导入导出 / Gist 同步 */
  $('btnSettings').onclick = () => {
    const s = settings();
    $('sGistId').value = s.gistId || ''; $('sToken').value = s.token || '';
    $('settingsModal').classList.remove('hidden');
  };
  $('btnCloseSettings').onclick = () => $('settingsModal').classList.add('hidden');
  $('btnSaveSettings').onclick = () => {
    try {
      const gistId = cleanGistId($('sGistId').value), token = cleanCredential($('sToken').value);
      $('sGistId').value = gistId; $('sToken').value = token;
      localStorage.setItem(LS_SETTINGS, JSON.stringify({ gistId, token }));
      setStatus('设置已保存' + limitTag());
    } catch (e) { alert('保存失败：本机存储已满'); }
  };
  $('btnExport').onclick = () => {
    if (!loaded) return;
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'cognition-review-export-' + today() + '.json'; a.click();
    URL.revokeObjectURL(a.href);
  };
  $('fileImport').onchange = ev => {
    const f = ev.target.files[0]; if (!f || !loaded) return;
    f.text().then(async t => {
      const incoming = JSON.parse(t);
      if (!incoming || !Array.isArray(incoming.entries)) throw new Error('格式不对');
      state = mergeState(state, incoming);
      if (await save()) {
        setStatus('导入完成，现有 ' + liveEntries(state).length + ' 条条目' + limitTag());
        $('settingsModal').classList.add('hidden');
      } else {
        setStatus('导入未保存：本机存储已满');
      }
    }).catch(e => alert('导入失败：' + e.message));
    ev.target.value = '';
  };

  let syncing = false, syncQueued = false;
  async function gistSync() {
    if (!loaded) return false;
    const s = settings();
    if (!s.token) { setStatus('先填 GitHub Token' + limitTag()); return false; }
    if (!s.gistId) { setStatus('未配置 Gist 同步' + limitTag()); return false; }
    if (syncing) { syncQueued = true; return false; }
    syncing = true;
    setStatus('同步中…');
    const headers = { 'Authorization': 'Bearer ' + s.token, 'Accept': 'application/vnd.github+json' };
    const doFetch = (url, opts) => fetchWithRetry(fetch, url, opts);
    const fetchRawText = async url => {
      const r = await doFetch(url, { headers });
      if (!r.ok) throw httpSyncError('读取', r.status);
      return r.text();
    };
    try {
      const r = await doFetch('https://api.github.com/gists/' + encodeURIComponent(s.gistId), { headers });
      if (!r.ok) throw httpSyncError('读取', r.status);
      const gist = await r.json();
      /* 远端残缺/损坏时 readGistState 抛错，中止同步：保留本地，不覆盖远端。 */
      const remote = await readGistState(gist, fetchRawText);
      if (remote) state = mergeState(state, remote);
      const payload = buildGistWritePayload(state, Object.keys(gist.files || {}));
      const w = await doFetch('https://api.github.com/gists/' + encodeURIComponent(s.gistId), {
        method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!w.ok) throw httpSyncError('写入', w.status);
      if (!(await persist())) { setStatus('已同步到 Gist，本机保存失败'); return false; }
      render();
      setStatus('已同步到私有 Gist · ' + new Date().toLocaleTimeString() + limitTag());
      return true;
    } catch (e) {
      setStatus('同步失败：' + e.message + limitTag());
      return false;
    } finally {
      syncing = false;
      if (syncQueued) { syncQueued = false; gistSync(); }
    }
  }
  function scheduleSync() {
    const s = settings();
    if (!s.gistId || !s.token) return;
    clearTimeout(syncTimer); syncTimer = setTimeout(gistSync, 2500);
  }
  $('btnSync').onclick = gistSync;
  $('btnSyncNow').onclick = () => { $('btnSaveSettings').click(); gistSync(); };
  $('btnCreateGist').onclick = async () => {
    if (!loaded) return;
    const token = cleanCredential($('sToken').value);
    $('sToken').value = token;
    if (!token) { setStatus('先填 GitHub Token'); return; }
    if (planAutoCreate($('sGistId').value).needsConfirm &&
        !confirm('将新建一个 Gist 并替换当前 Gist ID，本地数据会同步到新 Gist。继续？')) return;
    const btn = $('btnCreateGist');
    btn.disabled = true;
    setStatus('创建 Gist 中…');
    try {
      const id = await createGist(fetch, token, state);
      $('sGistId').value = id;
      localStorage.setItem(LS_SETTINGS, JSON.stringify({ gistId: id, token }));
      if (await gistSync()) setStatus('已创建 Gist 并同步 · ' + new Date().toLocaleTimeString() + limitTag());
    } catch (e) {
      setStatus('创建失败：' + e.message + limitTag());
    } finally {
      btn.disabled = false;
    }
  };
  $('btnTestConnection').onclick = async () => {
    const btn = $('btnTestConnection');
    btn.disabled = true;
    $('testResult').textContent = '测试中…';
    try {
      /* 测输入框里当前填的值（清洗后），不要求先保存设置。 */
      $('testResult').textContent = await testConnection(fetch, $('sGistId').value, $('sToken').value);
    } catch (e) {
      $('testResult').textContent = '测试失败：' + e.message;
    } finally {
      btn.disabled = false;
    }
  };

  setStatus('加载中…');
  store.loadState().then(r => {
    state = r.state;
    loaded = true;
    render();
    setStatus(store.getMode() === 'ls' ? '本机存储受限' : '');
  }).catch(() => {
    /* loadState 内部已处理 IndexedDB/localStorage 失败；走到这里只剩意外错误，
       不把空 state 当数据保存，loaded 保持 false，界面只给短提示。 */
    setStatus('加载失败');
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
