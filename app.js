'use strict';
/* 认知复盘库 — 数据只存本机 localStorage + 用户自己的私有 Gist。
   本文件不含任何个人数据；Gist ID / token 只存在浏览器 localStorage。 */
const INBOX_ID = 'inbox';
const LS_DATA = 'cognition-review-data-v1';
const LS_SETTINGS = 'cognition-review-settings-v1';
const GIST_FILE = 'cognition-review-data.json';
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

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { INBOX_ID, MAX_IMAGES, IMG_MAX_EDGE, IMG_JPEG_QUALITY, emptyState, mergeState, livePartitions, liveEntries, searchEntries, entryImages, addImages, removeImageAt, fitDimensions };
}

if (typeof document !== 'undefined') {
  let state = load();
  let currentPartition = INBOX_ID;
  let editingId = null;
  let editingImages = [];
  let syncTimer = null;

  const $ = id => document.getElementById(id);
  const esc = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function load() {
    try {
      const raw = localStorage.getItem(LS_DATA);
      if (raw) return mergeState(emptyState(), JSON.parse(raw));
    } catch (e) { /* 损坏则从空开始，不覆盖原数据前先备份 */ try { localStorage.setItem(LS_DATA + '-corrupt-backup', localStorage.getItem(LS_DATA)); } catch (_) {} }
    return emptyState();
  }
  /* 本机存储写满时明确报错并返回 false，绝不静默丢数据。 */
  function persist() {
    try {
      localStorage.setItem(LS_DATA, JSON.stringify(state));
      return true;
    } catch (e) {
      alert('保存失败：本机存储已满，图片太多或太大。删掉一些图片后再保存。');
      return false;
    }
  }
  function save() {
    if (!persist()) return false;
    render();
    scheduleSync();
    return true;
  }
  function settings() {
    try { return JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (e) { return {}; }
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
  $('btnSaveEntry').onclick = () => {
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
    if (save()) closeEntry(); /* 存储满时留在编辑界面，删图后可再保存 */
  };
  $('btnDeleteEntry').onclick = () => {
    if (!editingId || !confirm('删除这条条目？')) return;
    const e = state.entries.find(x => x.id === editingId);
    e.deleted = true; e.updatedAt = nowISO();
    closeEntry(); save();
  };

  $('btnAddPartition').onclick = () => {
    const name = prompt('新分区名字：');
    if (!name || !name.trim()) return;
    if (livePartitions(state).some(p => p.name === name.trim())) { alert('已有同名分区'); return; }
    const p = { id: uid(), name: name.trim(), createdAt: nowISO(), updatedAt: nowISO() };
    state.partitions.push(p); currentPartition = p.id; save();
  };
  $('btnRenamePartition').onclick = () => {
    if (currentPartition === INBOX_ID) { alert('收件箱不能改名'); return; }
    const p = state.partitions.find(x => x.id === currentPartition);
    const name = prompt('分区新名字：', p.name);
    if (!name || !name.trim()) return;
    p.name = name.trim(); p.updatedAt = nowISO(); save();
  };
  $('btnDeletePartition').onclick = () => {
    if (currentPartition === INBOX_ID) { alert('收件箱不能删除'); return; }
    const p = state.partitions.find(x => x.id === currentPartition);
    const n = liveEntries(state).filter(e => e.partitionId === p.id).length;
    const msg = n ? `删除分区「${p.name}」？里面 ${n} 条条目会自动回到收件箱，不会丢。` : `删除空分区「${p.name}」？`;
    if (!confirm(msg)) return;
    for (const e of state.entries) if (!e.deleted && e.partitionId === p.id) { e.partitionId = INBOX_ID; e.updatedAt = nowISO(); }
    p.deleted = true; p.updatedAt = nowISO();
    currentPartition = INBOX_ID; save();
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
    localStorage.setItem(LS_SETTINGS, JSON.stringify({ gistId: $('sGistId').value.trim(), token: $('sToken').value.trim() }));
    setStatus('设置已保存（只存在这台设备浏览器里）');
  };
  $('btnExport').onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'cognition-review-export-' + today() + '.json'; a.click();
    URL.revokeObjectURL(a.href);
  };
  $('fileImport').onchange = ev => {
    const f = ev.target.files[0]; if (!f) return;
    f.text().then(t => {
      const incoming = JSON.parse(t);
      if (!incoming || !Array.isArray(incoming.entries)) throw new Error('格式不对');
      state = mergeState(state, incoming);
      if (save()) {
        setStatus('导入完成，现有 ' + liveEntries(state).length + ' 条条目');
        $('settingsModal').classList.add('hidden');
      } else {
        setStatus('导入未保存：本机存储已满，图片太多或太大');
      }
    }).catch(e => alert('导入失败：' + e.message));
    ev.target.value = '';
  };

  async function gistSync() {
    const s = settings();
    if (!s.gistId || !s.token) { setStatus('未配置 Gist 同步（设置里填 Gist ID 和 token）；数据已存本机'); return; }
    setStatus('同步中…');
    const headers = { 'Authorization': 'Bearer ' + s.token, 'Accept': 'application/vnd.github+json' };
    try {
      const r = await fetch('https://api.github.com/gists/' + encodeURIComponent(s.gistId), { headers });
      if (!r.ok) throw new Error('读取 Gist 失败 HTTP ' + r.status);
      const gist = await r.json();
      const file = gist.files && gist.files[GIST_FILE];
      if (file && file.content) {
        try { state = mergeState(state, JSON.parse(file.content)); } catch (e) { /* 远端损坏则以本地为准推送 */ }
      }
      const w = await fetch('https://api.github.com/gists/' + encodeURIComponent(s.gistId), {
        method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(state, null, 2) } } })
      });
      if (!w.ok) throw new Error('写入 Gist 失败 HTTP ' + w.status);
      if (!persist()) { setStatus('已同步到 Gist，但本机存储已满，图片太多或太大'); return; }
      render();
      setStatus('已同步到私有 Gist · ' + new Date().toLocaleTimeString());
    } catch (e) {
      setStatus('同步失败：' + e.message + '（数据已存本机，稍后再同步）');
    }
  }
  function scheduleSync() {
    const s = settings();
    if (!s.gistId || !s.token) return;
    clearTimeout(syncTimer); syncTimer = setTimeout(gistSync, 2500);
  }
  $('btnSync').onclick = gistSync;
  $('btnSyncNow').onclick = () => { $('btnSaveSettings').click(); gistSync(); };

  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
