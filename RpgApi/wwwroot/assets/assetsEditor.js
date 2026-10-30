// ═══════════════════════════════════════════════════
//  STATE
// ═══════════════════════════════════════════════════
let state = {
  tilesets: [],
  assets: []
};
let pngFiles = {}; // filename → File object
let pngImages = {}; // filename → HTMLImageElement
let tilesetCanvases = {}; // tileset id → offscreen canvas
let folderHandle = null;
let fileHandle = null; // definitions.json handle
let selectedAssetIdx = null;
let selectedAssetIdxs = new Set(); // multi-select
let selectedRegion = null; // {x,y,w,h} in tile units
let isDragging = false;
let dragStart = null;
let isUnsaved = false;
let currentTilesetId = null;
let showPivot = false;
let showShadowRoot = false;
let tsBg = 'checker';
let previewBg = 'checker';
let previewZoom = 1;
let editingStateIdx = null; // null = editing base region; number = index into editorStates
let editorStates = []; // live copy of states being edited
let editorDefaultState = ''; // id of the default state
let previewStateIdx = 0; // which state is shown in the preview

window.openFolder = openFolder;
window.saveFile = saveFile;
window.exportFile = exportFile;
window.onShadowTypeChange = onShadowTypeChange;
window.switchLeftTab = switchLeftTab;
window.onTilesetChange = onTilesetChange;
window.onTsBgChange = onTsBgChange;
window.addTileset = addTileset;
window.addAsset = addAsset;
window.renderAssetList = renderAssetList;
window.copyJson = copyJson;
window.onPreviewZoomChange = onPreviewZoomChange;
window.onPreviewBgChange = onPreviewBgChange;
window.applyAsset = applyAsset;
window.deleteAsset = deleteAsset;

// ═══════════════════════════════════════════════════
//  FOLDER / FILE ACCESS
// ═══════════════════════════════════════════════════
async function openFolder() {
  try {
    folderHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    document.getElementById('overlay').style.display = 'none';
    await scanFolder();
  } catch(e) {
    if (e.name !== 'AbortError') showToast('Failed to open folder: ' + e.message, 'error');
  }
}

async function scanFolder() {
  pngFiles = {};
  fileHandle = null;

  for await (const [name, handle] of folderHandle.entries()) {
    if (handle.kind === 'file') {
      if (name.toLowerCase().endsWith('.png')) pngFiles[name] = handle;
      if (name === 'definitions.json') fileHandle = handle;
    }
  }

  if (fileHandle) {
    const file = await fileHandle.getFile();
    const text = await file.text();
    try {
      const loaded = JSON.parse(text);
      if (loaded.tilesets && loaded.assets) {
        state = loaded;
        showToast('Loaded definitions.json', 'success');
      }
    } catch(e) {
      showToast('definitions.json parse error', 'error');
    }
  }

  await loadPngImages();
  const migrated = migrateAssets();
  renderAll();
  setUnsaved(migrated > 0);
  if (migrated > 0) showToast(`Migrated ${migrated} asset(s) to states format — save to persist`, 'success');
}

async function loadPngImages() {
  pngImages = {};
  for (const [name, handle] of Object.entries(pngFiles)) {
    const file = await handle.getFile();
    const url = URL.createObjectURL(file);
    const img = new Image();
    await new Promise(res => { img.onload = res; img.src = url; });
    pngImages[name] = img;
  }
}

function getImageForTileset(ts) {
  if (!ts) return null;
  const fname = ts.file.split('/').pop();
  return pngImages[fname] || pngImages[ts.file] || null;
}

async function saveFile() {
  const json = buildJson();
  if (!fileHandle) {
    // create definitions.json in folder
    try {
      fileHandle = await folderHandle.getFileHandle('definitions.json', { create: true });
    } catch(e) {
      showToast('Cannot create file: ' + e.message, 'error'); return;
    }
  }
  try {
    const writable = await fileHandle.createWritable();
    await writable.write(json);
    await writable.close();
    setUnsaved(false);
    showToast('Saved definitions.json', 'success');
    localStorage.setItem('asseteditor_autosave', json);
  } catch(e) {
    showToast('Save failed: ' + e.message, 'error');
  }
}

function exportFile() {
  const json = buildJson();
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'definitions.json';
  a.click();
}

function buildJson() {
  // Canonical property order for assets and states
  const ASSET_KEYS  = ['id', 'tileset_id', 'states', 'defaultState', 'tags', 'surface',
                       'jitter', 'weight', 'flip', 'scaleMin', 'scaleMax', 'pivot',
                       'shadowRoot',
                       'ovalShadow', 'spriteShadow', 'skewShadow', 'rayTracedShadow', 'wind'];
  const STATE_KEYS  = ['id', 'region', 'traversable'];

  function reorder(obj, keyOrder) {
    const out = {};
    for (const k of keyOrder)      if (k in obj) out[k] = obj[k];
    for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k]; // preserve unknown keys at end
    return out;
  }

  // Sort assets so they appear grouped by tileset (same order as state.tilesets)
  const tsOrder = Object.fromEntries(state.tilesets.map((ts, i) => [ts.id, i]));
  const sortedAssets = [...state.assets].sort((a, b) => {
    const ai = tsOrder[a.tileset_id] ?? Infinity;
    const bi = tsOrder[b.tileset_id] ?? Infinity;
    if (ai !== bi) return ai - bi;
    return state.assets.indexOf(a) - state.assets.indexOf(b); // stable within same tileset
  });

  const orderedAssets = sortedAssets.map(asset => {
    // Only include shadowRoot if it's explicitly set and different from pivot
    const a = { ...asset };
    if (a.shadowRoot && a.pivot) {
      const [sx, sy] = a.shadowRoot;
      const [px, py] = a.pivot;
      if (sx === px && sy === py) {
        delete a.shadowRoot; // same as pivot, don't save
      }
    } else if (!a.shadowRoot || (Array.isArray(a.shadowRoot) && (isNaN(a.shadowRoot[0]) || isNaN(a.shadowRoot[1])))) {
      delete a.shadowRoot; // empty or invalid, don't save
    }
    const reordered = reorder(a, ASSET_KEYS);
    if (reordered.states) reordered.states = reordered.states.map(s => reorder(s, STATE_KEYS));
    return reordered;
  });

  let json = JSON.stringify({ tilesets: state.tilesets, assets: orderedAssets }, null, 2);
  // Collapse arrays of numbers onto one line: [0, 1] or [0, 1, 2, 3]
  json = json.replace(/\[\s*([\d.]+(?:,\s*[\d.]+)*)\s*\]/g,
    (_, nums) => '[' + nums.replace(/\s+/g, ' ').trim() + ']');
  // Collapse arrays of quoted strings onto one line: ["stones", "grass"]
  json = json.replace(/\[\s*("[\w-]+"(?:,\s*"[\w-]+")*)\s*\]/g,
    (_, strs) => '[' + strs.replace(/\s+/g, ' ').trim() + ']');
  return json;
}

function setUnsaved(v) {
  isUnsaved = v;
  const dot = document.getElementById('status-dot');
  const txt = document.getElementById('status-text');
  if (v) {
    dot.className = 'status-dot unsaved';
    txt.textContent = 'Unsaved changes';
  } else {
    dot.className = 'status-dot saved';
    txt.textContent = fileHandle ? 'definitions.json' : 'No file';
  }
  if (v) {
    localStorage.setItem('asseteditor_autosave', buildJson());
  }
}

function copyJson() {
  navigator.clipboard.writeText(buildJson());
  showToast('JSON copied to clipboard', 'success');
}

// ═══════════════════════════════════════════════════
//  TILESET VIEWER
// ═══════════════════════════════════════════════════
const ZOOM = 1;
import { SKEW_SHADOW_SKEW, SKEW_SHADOW_SCALE, applySkewTransform, makeSilhouette, computeRayTracedShadow } from '../editor/shadow.js'
const DEFAULT_OPACITY   = 0.35;
const DEFAULT_SPRITE_D  = 2;
const RAY_SHADOW_ANGLE  = 45;   // default angle degrees (light from top-left → shadow to bottom-right)
const RAY_SHADOW_LENGTH = 20;   // default shadow length in pixels

// ── Wind animation preview ────────────────────────────────
const windPreviewSheetCache = new Map();
let previewWindRaf = null;

function generateWindPreviewSheet(img, sx, sy, W, H, pivotYn, wind) {
  const frames = wind[0], amplitude = wind[1], rigidity = wind[2];
  const rootRow = Math.round(pivotYn * H);
  const src = document.createElement('canvas');
  src.width = W; src.height = H;
  const srcCtx = src.getContext('2d');
  srcCtx.drawImage(img, sx, sy, W, H, 0, 0, W, H);
  const pixels = srcCtx.getImageData(0, 0, W, H).data;
  function getPixel(x, y) {
    if (x < 0 || x >= W || y < 0 || y >= H) return [0, 0, 0, 0];
    const i = (y * W + x) * 4;
    return [pixels[i], pixels[i+1], pixels[i+2], pixels[i+3]];
  }
  function cubicCR(p0, p1, p2, p3, t) {
    const t2 = t*t, t3 = t2*t;
    return Math.max(0, Math.min(255,
      0.5*(2*p1+(-p0+p2)*t+(2*p0-5*p1+4*p2-p3)*t2+(-p0+3*p1-3*p2+p3)*t3)
    ))|0;
  }
  function sampleCubic(x, y) {
    const x1 = Math.floor(x), ft = x - x1;
    const c = [-1,0,1,2].map(dd => getPixel(x1+dd, y));
    return [0,1,2,3].map(ch => cubicCR(c[0][ch],c[1][ch],c[2][ch],c[3][ch],ft));
  }
  const sheet = document.createElement('canvas');
  sheet.width = W * frames; sheet.height = H;
  const sheetCtx = sheet.getContext('2d');
  for (let i = 0; i < frames; i++) {
    const t = frames > 1 ? i / (frames - 1) : 0;
    const swing = -Math.cos(t * Math.PI) * amplitude;
    const out = sheetCtx.createImageData(W, H);
    for (let row = 0; row < H; row++) {
      let sway = 0;
      if (row < rootRow) {
        const frac = row / rootRow;
        sway = swing * Math.pow(1 - frac, rigidity);
      }
      for (let col = 0; col < W; col++) {
        const [r, g, b, a] = sampleCubic(col - sway, row);
        const idx = (row * W + col) * 4;
        out.data[idx] = r; out.data[idx+1] = g; out.data[idx+2] = b; out.data[idx+3] = a;
      }
    }
    sheetCtx.putImageData(out, i * W, 0);
  }
  return sheet;
}

function getWindPreviewSheet(img, sx, sy, W, H, pivotYn, wind) {
  const key = `${img.src}:${sx}:${sy}:${W}:${H}:${pivotYn.toFixed(3)}:${wind}`;
  if (!windPreviewSheetCache.has(key)) windPreviewSheetCache.set(key, generateWindPreviewSheet(img, sx, sy, W, H, pivotYn, wind));
  return windPreviewSheetCache.get(key);
}

function getWindFramePreview(frames, fps = 12) {
  const cycleLen = (frames - 1) * 2;
  if (cycleLen <= 0) return 0;
  const t = Math.floor(performance.now() / (1000 / fps)) % cycleLen;
  return t < frames ? t : cycleLen - t;
}

function scheduleWindPreview() {
  if (previewWindRaf) { cancelAnimationFrame(previewWindRaf); previewWindRaf = null; }
  const frames    = parseInt(document.getElementById('ed-wind-frames')?.value);
  const amplitude = parseFloat(document.getElementById('ed-wind-amplitude')?.value);
  const rigidity  = parseFloat(document.getElementById('ed-wind-rigidity')?.value);
  const active = !isNaN(frames) && !isNaN(amplitude) && !isNaN(rigidity) && frames >= 2 && amplitude > 0 && rigidity > 0;
  if (active) {
    function tick() { renderPreview(); previewWindRaf = requestAnimationFrame(tick); }
    previewWindRaf = requestAnimationFrame(tick);
  } else {
    renderPreview();
  }
}

const windShadowCache = new Map();

function getWindSilhouetteFrames(wsheet, frames, sw, sh, sprW, sprH, sheetKey) {
  const key = `${sheetKey}:sil:${sprW}:${sprH}`;
  if (!windShadowCache.has(key)) {
    windShadowCache.set(key, Array.from({length: frames}, (_, fi) =>
      makeSilhouette(wsheet, fi * sw, 0, sw, sh, sprW, sprH)));
  }
  return windShadowCache.get(key);
}

function getWindRayTracedFrames(wsheet, frames, sw, sh, sheetKey, angleRad, length) {
  const key = `${sheetKey}:ray:${angleRad.toFixed(5)}:${length}`;
  if (!windShadowCache.has(key)) {
    windShadowCache.set(key, Array.from({length: frames}, (_, fi) =>
      computeRayTracedShadow(wsheet, fi * sw, 0, sw, sh, angleRad, length)));
  }
  return windShadowCache.get(key);
}

function onTilesetChange() {
  currentTilesetId = document.getElementById('tileset-select').value || null;
  selectedRegion = null;
  renderTilesetViewer();
}

function renderTilesetViewer() {
  const sel = document.getElementById('tileset-select');
  // rebuild options
  sel.innerHTML = '<option value="">— select tileset —</option>';
  state.tilesets.forEach(ts => {
    const opt = document.createElement('option');
    opt.value = ts.id;
    opt.textContent = ts.id;
    if (ts.id === currentTilesetId) opt.selected = true;
    sel.appendChild(opt);
  });

  const canvas = document.getElementById('tileset-canvas');
  const empty = document.getElementById('tileset-empty');
  const info = document.getElementById('tileset-info');

  if (!currentTilesetId) {
    canvas.style.display = 'none';
    empty.style.display = 'flex';
    info.textContent = 'No tileset selected';
    return;
  }

  const ts = state.tilesets.find(t => t.id === currentTilesetId);
  if (!ts) return;

  const img = getImageForTileset(ts);
  if (!img) {
    canvas.style.display = 'none';
    empty.style.display = 'flex';
    info.textContent = `PNG not found: ${ts.file}`;
    return;
  }

  empty.style.display = 'none';
  canvas.style.display = 'block';

  const tw = ts.size[0], th = ts.size[1];
  const cols = Math.floor(img.width / tw);
  const rows = Math.floor(img.height / th);

  canvas.width = img.width * ZOOM;
  canvas.height = img.height * ZOOM;

  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  // background
  const tsvWrap = document.getElementById('tileset-canvas-wrap');
  const bgFills = { white: '#ffffff', black: '#000000', grey: '#888888', green: '#205925' };
  if (tsBg === 'checker') {
    tsvWrap.style.background = 'repeating-conic-gradient(#1a1d24 0% 25%, #13151a 0% 50%) 0 0 / 16px 16px';
  } else {
    const fill = bgFills[tsBg];
    tsvWrap.style.background = fill;
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(img, 0, 0, img.width * ZOOM, img.height * ZOOM);

  // grid
  ctx.strokeStyle = 'rgba(79,142,247,0.25)';
  ctx.lineWidth = 0.5;
  for (let c = 0; c <= cols; c++) {
    ctx.beginPath(); ctx.moveTo(c * tw * ZOOM, 0); ctx.lineTo(c * tw * ZOOM, img.height * ZOOM); ctx.stroke();
  }
  for (let r = 0; r <= rows; r++) {
    ctx.beginPath(); ctx.moveTo(0, r * th * ZOOM); ctx.lineTo(img.width * ZOOM, r * th * ZOOM); ctx.stroke();
  }

  // existing asset regions
  state.assets.filter(a => a.tileset_id === currentTilesetId).forEach(a => {
    const reg = getAssetRegion(a);
    ctx.fillStyle = 'rgba(62,207,116,0.15)';
    ctx.strokeStyle = 'rgba(62,207,116,0.6)';
    ctx.lineWidth = 1;
    ctx.fillRect(reg.x * tw * ZOOM, reg.y * th * ZOOM, reg.w * tw * ZOOM, reg.h * th * ZOOM);
    ctx.strokeRect(reg.x * tw * ZOOM + 0.5, reg.y * th * ZOOM + 0.5, reg.w * tw * ZOOM - 1, reg.h * th * ZOOM - 1);
  });

  // selected region — blue highlight (base region or active state region)
  const blueRegion = editingStateIdx !== null ? getStateRegionFromInputs(editingStateIdx) : selectedRegion;
  if (blueRegion) {
    const r = blueRegion;
    ctx.fillStyle = 'rgba(79,142,247,0.25)';
    ctx.strokeStyle = 'rgba(79,142,247,0.9)';
    ctx.lineWidth = 2;
    ctx.fillRect(r.x * tw * ZOOM, r.y * th * ZOOM, r.w * tw * ZOOM, r.h * th * ZOOM);
    ctx.strokeRect(r.x * tw * ZOOM + 1, r.y * th * ZOOM + 1, r.w * tw * ZOOM - 2, r.h * th * ZOOM - 2);
  }

  // shadow then redraw sprite on top (only for base region editing)
  if (selectedRegion && editingStateIdx === null) {
    const r = selectedRegion;
    const spx = parseFloat(document.getElementById('ed-pivot-x')?.value);
    const spy = parseFloat(document.getElementById('ed-pivot-y')?.value);
    const pvx = isNaN(spx) ? 0.5 : spx;
    const pvy = isNaN(spy) ? 1.0 : spy;
    const ex = (r.x + pvx * r.w) * tw * ZOOM;
    const ey = (r.y + pvy * r.h) * th * ZOOM;
    const dw = r.w * tw * ZOOM, dh = r.h * th * ZOOM;
    const sdw = readShadowFromEditor();
    if (sdw.type === 'ovalShadow') {
      const [rx, ry, opacity] = sdw.v;
      if (rx > 0 && ry > 0 && !isNaN(opacity)) {
        ctx.beginPath();
        ctx.ellipse(ex, ey, rx * ZOOM, ry * ZOOM, 0, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(0,0,0,${opacity})`;
        ctx.fill();
      }
    } else if (sdw.type === 'spriteShadow') {
      const [d, opacity] = sdw.v;
      if (!isNaN(d) && !isNaN(opacity)) {
        const sil = makeSilhouette(img, r.x * tw, r.y * th, r.w * tw, r.h * th, dw, dh);
        ctx.save();
        ctx.globalAlpha = opacity;
        ctx.drawImage(sil, r.x * tw * ZOOM + d * ZOOM, r.y * th * ZOOM + d * ZOOM);
        ctx.restore();
      }
    } else if (sdw.type === 'skewShadow') {
      const [skew, sscale, opacity] = sdw.v;
      if (!isNaN(skew) && !isNaN(sscale) && !isNaN(opacity)) {
        const sil = makeSilhouette(img, r.x * tw, r.y * th, r.w * tw, r.h * th, dw, dh);
        ctx.save();
        ctx.globalAlpha = opacity;
        // Use shadowRoot for skew shadow if set, otherwise fall back to pivot
        const srx = parseFloat(document.getElementById('ed-shadow-root-x')?.value);
        const sry = parseFloat(document.getElementById('ed-shadow-root-y')?.value);
        const shadowRootXn = isNaN(srx) ? pvx : srx;
        const shadowRootYn = isNaN(sry) ? pvy : sry;
        ctx.translate(r.x * tw * ZOOM + (pvx - shadowRootXn) * dw, r.y * th * ZOOM);
        applySkewTransform(ctx, shadowRootYn, dh, skew, sscale);
        ctx.drawImage(sil, 0, 0);
        ctx.restore();
      }
    } else if (sdw.type === 'rayTracedShadow') {
      const [angleDeg, length, opacity] = sdw.v;
      if (!isNaN(angleDeg) && !isNaN(length) && !isNaN(opacity)) {
        const angleRad = angleDeg * Math.PI / 180;
        const shadow = getRayTracedShadow(img, r.x * tw, r.y * th, r.w * tw, r.h * th, angleRad, length);
        ctx.save();
        ctx.globalAlpha = opacity;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(shadow.canvas, r.x * tw * ZOOM + shadow.ox * ZOOM, r.y * th * ZOOM + shadow.oy * ZOOM, shadow.canvas.width * ZOOM, shadow.canvas.height * ZOOM);
        ctx.restore();
      }
    }
    // redraw selected sprite on top of shadow
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, r.x * tw, r.y * th, r.w * tw, r.h * th, r.x * tw * ZOOM, r.y * th * ZOOM, dw, dh);
  }

  // pivot dot
  if (showPivot && selectedRegion && editingStateIdx === null) {
    const r = selectedRegion;
    const px = parseFloat(document.getElementById('ed-pivot-x')?.value) ?? 0.5;
    const py = parseFloat(document.getElementById('ed-pivot-y')?.value) ?? 1.0;
    const dotX = (r.x + px * r.w) * tw * ZOOM;
    const dotY = (r.y + py * r.h) * th * ZOOM;
    ctx.beginPath();
    ctx.arc(dotX, dotY, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#f75f5f';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // shadowRoot dot
  if (showShadowRoot && selectedRegion && editingStateIdx === null) {
    const r = selectedRegion;
    const srx = parseFloat(document.getElementById('ed-shadow-root-x')?.value);
    const sry = parseFloat(document.getElementById('ed-shadow-root-y')?.value);
    // If shadowRoot is not set, don't draw it (it falls back to pivot)
    if (!isNaN(srx) && !isNaN(sry)) {
      const dotX = (r.x + srx * r.w) * tw * ZOOM;
      const dotY = (r.y + sry * r.h) * th * ZOOM;
      ctx.beginPath();
      ctx.arc(dotX, dotY, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#4f8ef7'; // blue for shadowRoot
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  info.textContent = `${cols}×${rows} tiles · ${tw}×${th}px · zoom ${ZOOM}x`;
}

function getTileAtEvent(e) {
  const canvas = document.getElementById('tileset-canvas');
  const rect = canvas.getBoundingClientRect();
  const ts = state.tilesets.find(t => t.id === currentTilesetId);
  if (!ts) return null;
  const tw = ts.size[0], th = ts.size[1];
  const x = Math.floor((e.clientX - rect.left) / (tw * ZOOM));
  const y = Math.floor((e.clientY - rect.top) / (th * ZOOM));
  const img = getImageForTileset(ts);
  const cols = Math.floor(img.width / tw);
  const rows = Math.floor(img.height / th);
  return { x: Math.max(0, Math.min(x, cols-1)), y: Math.max(0, Math.min(y, rows-1)) };
}

const tilesetCanvas = document.getElementById('tileset-canvas');

tilesetCanvas.addEventListener('mousedown', e => {
  const t = getTileAtEvent(e);
  if (!t) return;
  isDragging = true;
  dragStart = t;
  selectedRegion = { x: t.x, y: t.y, w: 1, h: 1 };
  renderTilesetViewer();
  updateEditorRegion();
});

tilesetCanvas.addEventListener('mousemove', e => {
  if (!isDragging || !dragStart) return;
  const t = getTileAtEvent(e);
  if (!t) return;
  const x = Math.min(dragStart.x, t.x);
  const y = Math.min(dragStart.y, t.y);
  const w = Math.abs(t.x - dragStart.x) + 1;
  const h = Math.abs(t.y - dragStart.y) + 1;
  selectedRegion = { x, y, w, h };
  renderTilesetViewer();
  updateEditorRegion();
});

tilesetCanvas.addEventListener('mouseup', () => { isDragging = false; });
tilesetCanvas.addEventListener('mouseleave', () => { isDragging = false; });

function updateEditorRegion() {
  if (selectedRegion === null) return;

  const targetIdx = editingStateIdx !== null ? editingStateIdx : 0;
  const el = document.querySelector(`.state-item[data-state-idx="${targetIdx}"]`);
  if (el) {
    el.querySelector('.state-rx').value = selectedRegion.x;
    el.querySelector('.state-ry').value = selectedRegion.y;
    el.querySelector('.state-rw').value = selectedRegion.w;
    el.querySelector('.state-rh').value = selectedRegion.h;
    const existingTrav = getTraversableStringFromEl(el.querySelector('.state-trav-wrap'));
    buildTraversableGrid(el.querySelector('.state-trav-wrap'), existingTrav, selectedRegion.w, selectedRegion.h);
  }
  // auto-suggest asset id when dragging without explicit state pick
  if (editingStateIdx === null) {
    const idInput = document.getElementById('ed-id');
    if (idInput && (!idInput.value || idInput.dataset.autofilled === 'true')) {
      const ts = document.getElementById('ed-tileset-id');
      const tsid = ts ? ts.value : (currentTilesetId || '');
      idInput.value = `${tsid}_${selectedRegion.x}_${selectedRegion.y}`;
      idInput.dataset.autofilled = 'true';
    }
    renderPreview();
  }
}

// ═══════════════════════════════════════════════════
//  ASSET LIST
// ═══════════════════════════════════════════════════
function renderAssetList() {
  const filter = document.getElementById('asset-search').value.toLowerCase();
  const list = document.getElementById('asset-list');
  const count = document.getElementById('asset-count');
  count.textContent = `(${state.assets.length})`;

  const filtered = state.assets.map((a, i) => ({ a, i }))
    .filter(({ a }) => {
      if (!filter) return true;
      return a.id.toLowerCase().includes(filter) ||
        (a.tags || []).some(t => t.toLowerCase().includes(filter));
    });

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state"><div class="empty-icon">📦</div><div class="empty-title">${state.assets.length === 0 ? 'No assets yet' : 'No matches'}</div><div class="empty-sub">${state.assets.length === 0 ? 'Select a region on the tileset viewer, then click + Add.' : 'Try a different filter.'}</div></div>`;
    return;
  }

  list.innerHTML = '';
  filtered.forEach(({ a, i }) => {
    const warn = getDuplicateWarning(a, i);
    const div = document.createElement('div');
    div.className = `asset-item ${selectedAssetIdxs.has(i) ? 'selected' : ''} ${warn ? 'has-warning' : ''}`;
    div.title = a.id;
    div.onclick = (e) => selectAsset(i, e.ctrlKey || e.metaKey);
    const tc = buildThumbCanvas(a, 64);
    if (tc) div.appendChild(tc);
    list.appendChild(div);
  });
}

function getDuplicateWarning(asset, idx) {
  const dupId = state.assets.find((a, i) => i !== idx && a.id === asset.id);
  if (dupId) return 'dup id';
  const reg = getAssetRegion(asset);
  const dupReg = state.assets.find((a, i) => {
    if (i === idx || a.tileset_id !== asset.tileset_id) return false;
    const r = getAssetRegion(a);
    return r.x === reg.x && r.y === reg.y && r.w === reg.w && r.h === reg.h;
  });
  if (dupReg) return 'dup region';
  return null;
}

function buildThumbCanvas(asset, size) {
  const ts = state.tilesets.find(t => t.id === asset.tileset_id);
  if (!ts) return null;
  const img = getImageForTileset(ts);
  if (!img) return null;
  const reg = getAssetRegion(asset);
  const tw = ts.size[0], th = ts.size[1];
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const sw = reg.w * tw, sh = reg.h * th;
  const scale = Math.min(size / sw, size / sh);
  const dw = sw * scale, dh = sh * scale;
  const dx = (size - dw) / 2, dy = (size - dh) / 2;
  ctx.drawImage(img, reg.x * tw, reg.y * th, sw, sh, dx, dy, dw, dh);
  return c;
}

// ═══════════════════════════════════════════════════
//  ASSET SELECTION & EDITOR
// ═══════════════════════════════════════════════════
function selectAsset(idx, ctrl = false) {
  if (ctrl) {
    if (selectedAssetIdxs.has(idx)) {
      selectedAssetIdxs.delete(idx);
      if (selectedAssetIdx === idx) {
        selectedAssetIdx = selectedAssetIdxs.size > 0 ? [...selectedAssetIdxs].at(-1) : null;
      }
    } else {
      selectedAssetIdxs.add(idx);
      selectedAssetIdx = idx;
    }
  } else {
    selectedAssetIdxs = new Set([idx]);
    selectedAssetIdx = idx;
  }
  if (selectedAssetIdx !== null) {
    const asset = state.assets[selectedAssetIdx];
    selectedRegion = getAssetRegion(asset);
    currentTilesetId = asset.tileset_id;
    editingStateIdx = null;
    previewStateIdx = 0;
    renderAssetList();
    renderEditor(asset);
    renderTilesetViewer();
  } else {
    editingStateIdx = null;
    renderAssetList();
    renderEditorEmpty();
    renderTilesetViewer();
  }
}

function addAsset() {
  const ts = currentTilesetId || (state.tilesets[0] ? state.tilesets[0].id : '');
  const reg = selectedRegion ? [selectedRegion.x, selectedRegion.y, selectedRegion.w, selectedRegion.h] : [0, 0, 1, 1];
  const id = ts && selectedRegion
    ? `${ts}_${selectedRegion.x}_${selectedRegion.y}`
    : `asset_${state.assets.length}`;
  const asset = { id, tileset_id: ts, states: [{ id: 'default', region: reg }], defaultState: 'default', tags: [] };
  state.assets.push(asset);
  selectedAssetIdx = state.assets.length - 1;
  selectedAssetIdxs = new Set([selectedAssetIdx]);
  setUnsaved(true);
  renderAll();
  renderEditor(asset);
}

function deleteAsset() {
  if (selectedAssetIdxs.size === 0 && selectedAssetIdx === null) return;
  const toDelete = selectedAssetIdxs.size > 0 ? [...selectedAssetIdxs] : [selectedAssetIdx];
  // remove highest indices first to preserve lower indices
  toDelete.sort((a, b) => b - a).forEach(i => state.assets.splice(i, 1));
  selectedAssetIdx = null;
  selectedAssetIdxs = new Set();
  setUnsaved(true);
  renderAll();
  renderEditorEmpty();
}

function renderEditorEmpty() {
  document.getElementById('editor-wrap').innerHTML = `<div class="empty-state"><div class="empty-icon">✏️</div><div class="empty-title">No asset selected</div><div class="empty-sub">Click an asset in the list or add a new one.</div></div>`;
  document.getElementById('editor-actions').style.display = 'none';
}

function renderEditor(asset) {
  if (previewWindRaf) { cancelAnimationFrame(previewWindRaf); previewWindRaf = null; }
  const wrap = document.getElementById('editor-wrap');
  const allTags = getAllTags();
  const allSurfaces = getAllSurfaces();
  const shadowType = asset.ovalShadow ? 'ovalShadow' : asset.spriteShadow ? 'spriteShadow' : (asset.skewShadow != null) ? 'skewShadow' : asset.rayTracedShadow ? 'rayTracedShadow' : 'none';

  wrap.innerHTML = `
    <div class="editor-body">
      <div class="preview-wrap">
        <div class="preview-state-nav" id="preview-state-nav" style="display:none">
          <button onclick="stepPreviewState(-1)" id="preview-prev">◄</button>
          <span class="preview-state-label" id="preview-state-label"></span>
          <button onclick="stepPreviewState(1)" id="preview-next">►</button>
        </div>
        <canvas id="preview-canvas"></canvas>
      </div>

      <div class="field-group">
        <div class="field-label">ID</div>
        <input type="text" id="ed-id" value="${esc(asset.id)}" oninput="this.dataset.autofilled='false'" />
        <div class="field-error" id="ed-id-error"></div>
      </div>

      <div class="field-group">
        <div class="field-label">Tileset</div>
        <select id="ed-tileset-id" onchange="onEditorTilesetChange()">
          ${state.tilesets.map(ts=>`<option value="${esc(ts.id)}" ${ts.id===asset.tileset_id?'selected':''}>${esc(ts.id)}</option>`).join('')}
        </select>
      </div>

      <div class="field-group" id="pivot-group">
        <div class="field-label">Pivot <span class="optional">normalized x·y — click preview to set</span></div>
        <div class="input-row">
          <input type="number" id="ed-pivot-x" value="${asset.pivot ? asset.pivot[0] : 0.5}" min="0" max="1" step="0.05" />
          <input type="number" id="ed-pivot-y" value="${asset.pivot ? asset.pivot[1] : 1.0}" min="0" max="1" step="0.05" />
        </div>
      </div>

      <div class="field-group">
        <div class="field-label">Shadow <span class="optional">omit to disable</span></div>
        <select id="ed-shadow-type" onchange="onShadowTypeChange()">
          <option value="none" ${shadowType==='none'?'selected':''}>none</option>
          <option value="ovalShadow" ${shadowType==='ovalShadow'?'selected':''}>ovalShadow</option>
          <option value="spriteShadow" ${shadowType==='spriteShadow'?'selected':''}>spriteShadow</option>
          <option value="skewShadow" ${shadowType==='skewShadow'?'selected':''}>skewShadow</option>
          <option value="rayTracedShadow" ${shadowType==='rayTracedShadow'?'selected':''}>rayTracedShadow</option>
        </select>
        <div id="ed-shadow-oval" style="${shadowType==='ovalShadow'?'':'display:none'}">
          <div class="input-row" style="margin-top:4px">
            <input type="number" id="ed-oval-rx" value="${asset.ovalShadow ? asset.ovalShadow[0] : ''}" min="0" placeholder="rx" oninput="renderPreview();renderTilesetViewer();" />
            <input type="number" id="ed-oval-ry" value="${asset.ovalShadow ? asset.ovalShadow[1] : ''}" min="0" placeholder="ry" oninput="renderPreview();renderTilesetViewer();" />
            <input type="number" id="ed-oval-a" value="${asset.ovalShadow ? asset.ovalShadow[2] : ''}" min="0" max="1" step="0.05" placeholder="0.35" oninput="renderPreview();renderTilesetViewer();" />
          </div>
          <div class="field-hint">rx · ry · opacity (def 0.35)</div>
        </div>
        <div id="ed-shadow-sprite" style="${shadowType==='spriteShadow'?'':'display:none'}">
          <div class="input-row" style="margin-top:4px">
            <input type="number" id="ed-sprite-d" value="${asset.spriteShadow ? asset.spriteShadow[0] : ''}" placeholder="2" oninput="renderPreview();renderTilesetViewer();" />
            <input type="number" id="ed-sprite-a" value="${asset.spriteShadow ? asset.spriteShadow[1] : ''}" min="0" max="1" step="0.05" placeholder="0.35" oninput="renderPreview();renderTilesetViewer();" />
          </div>
          <div class="field-hint">d (def 2) · opacity (def 0.35)</div>
        </div>
        <div id="ed-shadow-skew" style="${shadowType==='skewShadow'?'':'display:none'}">
          <div class="input-row" style="margin-top:4px">
            <input type="number" id="ed-skew-a" value="${typeof asset.skewShadow === 'number' ? asset.skewShadow : ''}" min="0" max="1" step="0.05" placeholder="0.35" oninput="renderPreview();renderTilesetViewer();" />
          </div>
          <div class="input-row" style="margin-top:4px">
            <input type="number" id="ed-shadow-root-x" value="${asset.shadowRoot ? asset.shadowRoot[0] : ''}" min="0" max="1" step="0.05" placeholder="shadow pivot x" />
            <input type="number" id="ed-shadow-root-y" value="${asset.shadowRoot ? asset.shadowRoot[1] : ''}" min="0" max="1" step="0.05" placeholder="shadow pivot y" />
          </div>
          <div class="field-hint">opacity (def 0.35) · shadow pivot (defaults to pivot)</div>
        </div>
        <div id="ed-shadow-raytrace" style="${shadowType==='rayTracedShadow'?'':'display:none'}">
          <div class="input-row" style="margin-top:4px">
            <input type="number" id="ed-ray-angle" value="${asset.rayTracedShadow ? asset.rayTracedShadow[0] : RAY_SHADOW_ANGLE}" min="0" max="360" placeholder="45" oninput="rayTracedCache.clear();renderPreview();renderTilesetViewer();" />
            <input type="number" id="ed-ray-length" value="${asset.rayTracedShadow ? asset.rayTracedShadow[1] : RAY_SHADOW_LENGTH}" min="1" placeholder="20" oninput="rayTracedCache.clear();renderPreview();renderTilesetViewer();" />
            <input type="number" id="ed-ray-a" value="${asset.rayTracedShadow ? asset.rayTracedShadow[2] : ''}" min="0" max="1" step="0.05" placeholder="0.35" oninput="renderPreview();renderTilesetViewer();" />
          </div>
          <div class="field-hint">angle° (45=top-left) · length · opacity (def 0.35)</div>
        </div>
      </div>

      <div class="field-group">
        <div class="field-label">States <span class="optional">_ inherit · B block · A allow</span></div>
        <div class="states-section" id="ed-states-list"></div>
        <button class="btn sm" onclick="addState()" style="margin-top:2px;align-self:flex-start">+ Add State</button>
      </div>

      <div class="field-group">
        <div class="field-label">Jitter <span class="optional">px, 0 = off</span></div>
        <input type="number" id="ed-jitter" value="${asset.jitter !== undefined ? asset.jitter : 0}" min="0" />
      </div>

      <div class="field-group">
        <div class="field-label">Weight <span class="optional">scatter freq, default 1</span></div>
        <input type="number" id="ed-weight" value="${asset.weight !== undefined ? asset.weight : 1}" min="0" step="0.1" />
      </div>

      <div class="field-group">
        <div class="field-label">Flip <span class="optional">horizontal mirror on place</span></div>
        <label class="checkbox-row">
          <input type="checkbox" id="ed-flip" ${asset.flip !== false ? 'checked' : ''} />
          <span class="checkbox-label">Allow random horizontal flip</span>
        </label>
      </div>

      <div class="field-group">
        <div class="field-label">Scale Range <span class="optional">80–120%, default 100%</span></div>
        <div class="scale-range-wrap">
          <div class="scale-range-row">
            <span class="scale-range-label-text">min</span>
            <input type="range" id="ed-scale-min" min="80" max="120" step="1" value="${Math.round((asset.scaleMin ?? 1.0) * 100)}" oninput="onScaleRangeChange()" />
            <span class="scale-range-val" id="ed-scale-min-val">${Math.round((asset.scaleMin ?? 1.0) * 100)}%</span>
          </div>
          <div class="scale-range-row">
            <span class="scale-range-label-text">max</span>
            <input type="range" id="ed-scale-max" min="80" max="120" step="1" value="${Math.round((asset.scaleMax ?? 1.0) * 100)}" oninput="onScaleRangeChange()" />
            <span class="scale-range-val" id="ed-scale-max-val">${Math.round((asset.scaleMax ?? 1.0) * 100)}%</span>
          </div>
          <div class="scale-range-summary" id="ed-scale-summary">${buildScaleSummary(asset.scaleMin ?? 1.0, asset.scaleMax ?? 1.0)}</div>
        </div>
      </div>

      <div class="field-group">
        <div class="field-label">Wind <span class="optional">leave blank to disable</span></div>
        <div class="input-row">
          <input type="number" id="ed-wind-frames" value="${asset.wind ? asset.wind[0] : ''}" min="2" max="30" step="1" placeholder="frames" oninput="scheduleWindPreview()" />
          <input type="number" id="ed-wind-amplitude" value="${asset.wind ? asset.wind[1] : ''}" min="0.5" max="20" step="0.5" placeholder="ampl" oninput="scheduleWindPreview()" />
          <input type="number" id="ed-wind-rigidity" value="${asset.wind ? asset.wind[2] : ''}" min="0.1" max="10" step="0.1" placeholder="rigid" oninput="scheduleWindPreview()" />
        </div>
        <div class="field-hint">frames · amplitude px · rigidity — e.g. 9 · 4 · 2.5</div>
      </div>

      <div class="field-group">
        <div class="field-label">Surface <span class="optional">omit = anywhere</span></div>
        ${buildTagsInput('ed-surface', asset.surface || [], allSurfaces, 'surface')}
      </div>

      <div class="field-group">
        <div class="field-label">Tags <span class="optional">optional</span></div>
        ${buildTagsInput('ed-tags', asset.tags || [], allTags)}
      </div>
    </div>`;

  document.getElementById('editor-actions').style.display = 'flex';
  initTagsInput('ed-tags');
  initTagsInput('ed-surface');
  editingStateIdx = null;
  previewStateIdx = 0;
  editorDefaultState = asset.defaultState || '';
  editorStates = (asset.states && asset.states.length > 0)
    ? JSON.parse(JSON.stringify(asset.states))
    : [{ id: 'default', region: asset.region || [0, 0, 1, 1], ...(asset.traversable ? { traversable: asset.traversable } : {}) }];
  renderStatesList();
  updatePreviewNav();
  requestAnimationFrame(() => scheduleWindPreview());
  wrap.scrollTop = 0;

  const pivotXInput = document.getElementById('ed-pivot-x');
  const pivotYInput = document.getElementById('ed-pivot-y');
  if (pivotXInput && pivotYInput) {
    [pivotXInput, pivotYInput].forEach(input => {
      input.addEventListener('focus', () => { showPivot = true; renderTilesetViewer(); rebuildAllStateTraversableGrids(); renderPreview(); if (previewCanvas) previewCanvas.style.cursor = 'crosshair'; });
      input.addEventListener('blur', () => { showPivot = false; renderTilesetViewer(); rebuildAllStateTraversableGrids(); renderPreview(); if (previewCanvas) previewCanvas.style.cursor = 'default'; });
      input.addEventListener('input', () => { renderTilesetViewer(); rebuildAllStateTraversableGrids(); renderPreview(); });
    });
  }

  const shadowRootXInput = document.getElementById('ed-shadow-root-x');
  const shadowRootYInput = document.getElementById('ed-shadow-root-y');
  if (shadowRootXInput && shadowRootYInput) {
    [shadowRootXInput, shadowRootYInput].forEach(input => {
      input.addEventListener('focus', () => { showShadowRoot = true; renderTilesetViewer(); renderPreview(); if (previewCanvas) previewCanvas.style.cursor = 'crosshair'; });
      input.addEventListener('blur', () => { showShadowRoot = false; renderTilesetViewer(); renderPreview(); if (previewCanvas) previewCanvas.style.cursor = 'default'; });
      input.addEventListener('input', () => { renderTilesetViewer(); renderPreview(); });
    });
  }

  const previewCanvas = document.getElementById('preview-canvas');
  if (previewCanvas) {
    previewCanvas.style.cursor = 'default';
    // Use mousedown so it fires BEFORE blur on the pivot/shadowRoot inputs (blur would set showPivot/showShadowRoot=false first).
    // preventDefault() keeps focus on the input so showPivot/showShadowRoot stays true.
    previewCanvas.addEventListener('mousedown', e => {
      if (!showPivot && !showShadowRoot) return;
      e.preventDefault();
      const rect = previewCanvas.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const padL = parseFloat(previewCanvas.dataset.padL) || 0;
      const padT = parseFloat(previewCanvas.dataset.padT) || 0;
      const sprW = parseFloat(previewCanvas.dataset.sprW) || 1;
      const sprH = parseFloat(previewCanvas.dataset.sprH) || 1;
      // scale from CSS pixels to canvas pixels
      const scaleX = previewCanvas.width / rect.width;
      const scaleY = previewCanvas.height / rect.height;
      const canvasX = cx * scaleX;
      const canvasY = cy * scaleY;
      const nx = Math.max(0, Math.min(1, (canvasX - padL) / sprW));
      const ny = Math.max(0, Math.min(1, (canvasY - padT) / sprH));
      if (showPivot) {
        pivotXInput.value = Math.round(nx * 100) / 100;
        pivotYInput.value = Math.round(ny * 100) / 100;
      }
      if (showShadowRoot) {
        shadowRootXInput.value = Math.round(nx * 100) / 100;
        shadowRootYInput.value = Math.round(ny * 100) / 100;
      }
      renderTilesetViewer();
      renderPreview();
    });
  }
}

function onEditorTilesetChange() {
  currentTilesetId = document.getElementById('ed-tileset-id').value;
  renderTilesetViewer();
}

function onPreviewZoomChange() {
  previewZoom = parseInt(document.getElementById('preview-zoom').value) || 1;
  renderPreview();
}

function onPreviewBgChange() {
  previewBg = document.getElementById('preview-bg').value;
  renderPreview();
}

function onTsBgChange() {
  tsBg = document.getElementById('ts-viewer-bg').value;
  renderTilesetViewer();
}

function buildScaleSummary(minVal, maxVal) {
  const mn = Math.round(minVal * 100), mx = Math.round(maxVal * 100);
  if (mn === mx) return mn === 100 ? 'no scaling' : `fixed ${mn}%`;
  return `random ${mn}% – ${mx}%`;
}

function onScaleRangeChange() {
  const minEl = document.getElementById('ed-scale-min');
  const maxEl = document.getElementById('ed-scale-max');
  if (!minEl || !maxEl) return;
  let mn = parseInt(minEl.value);
  let mx = parseInt(maxEl.value);
  if (mn > mx) { maxEl.value = mn; mx = mn; }
  document.getElementById('ed-scale-min-val').textContent = mn + '%';
  document.getElementById('ed-scale-max-val').textContent = mx + '%';
  document.getElementById('ed-scale-summary').textContent = buildScaleSummary(mn / 100, mx / 100);
}

function onShadowTypeChange() {
  const type = document.getElementById('ed-shadow-type')?.value;
  if (!type) return;
  document.getElementById('ed-shadow-oval').style.display = type === 'ovalShadow' ? '' : 'none';
  document.getElementById('ed-shadow-sprite').style.display = type === 'spriteShadow' ? '' : 'none';
  document.getElementById('ed-shadow-skew').style.display = type === 'skewShadow' ? '' : 'none';
  document.getElementById('ed-shadow-raytrace').style.display = type === 'rayTracedShadow' ? '' : 'none';
  renderPreview();
  renderTilesetViewer();
}

function readShadowFromEditor() {
  const type = document.getElementById('ed-shadow-type')?.value;
  if (type === 'ovalShadow') {
    const rx = parseFloat(document.getElementById('ed-oval-rx')?.value);
    const ry = parseFloat(document.getElementById('ed-oval-ry')?.value);
    const a  = parseFloat(document.getElementById('ed-oval-a')?.value);
    return { type, v: [rx, ry, isNaN(a) ? DEFAULT_OPACITY : a] };
  }
  if (type === 'spriteShadow') {
    const d = parseFloat(document.getElementById('ed-sprite-d')?.value);
    const a = parseFloat(document.getElementById('ed-sprite-a')?.value);
    return { type, v: [isNaN(d) ? DEFAULT_SPRITE_D : d, isNaN(a) ? DEFAULT_OPACITY : a] };
  }
  if (type === 'skewShadow') {
    const a = parseFloat(document.getElementById('ed-skew-a')?.value);
    return { type, v: [SKEW_SHADOW_SKEW, SKEW_SHADOW_SCALE, isNaN(a) ? DEFAULT_OPACITY : a] };
  }
  if (type === 'rayTracedShadow') {
    const angle  = parseFloat(document.getElementById('ed-ray-angle')?.value);
    const length = parseFloat(document.getElementById('ed-ray-length')?.value);
    const a      = parseFloat(document.getElementById('ed-ray-a')?.value);
    return { type, v: [isNaN(angle) ? RAY_SHADOW_ANGLE : angle, isNaN(length) ? RAY_SHADOW_LENGTH : length, isNaN(a) ? DEFAULT_OPACITY : a] };
  }
  return { type: 'none', v: [] };
}

// ── RAY TRACED SHADOW ───────────────────────────────
const rayTracedCache = new Map();

// Uses shared module's computeRayTracedShadow

function getRayTracedShadow(img, sx, sy, sw, sh, angleRad, length) {
  const key = `${img.src}:${sx}:${sy}:${sw}:${sh}:${angleRad.toFixed(5)}:${length}`;
  if (!rayTracedCache.has(key)) {
    rayTracedCache.set(key, computeRayTracedShadow(img, sx, sy, sw, sh, angleRad, length));
  }
  return rayTracedCache.get(key);
}

function onRegionEdit() { /* no-op: region lives in states */ }

function stepPreviewState(dir) {
  const count = editorStates.length;
  if (count <= 1) return;
  previewStateIdx = (previewStateIdx + dir + count) % count;
  renderPreview();
}

function updatePreviewNav() {
  const nav = document.getElementById('preview-state-nav');
  const label = document.getElementById('preview-state-label');
  if (!nav || !label) return;
  const count = editorStates.length;
  if (count > 1) {
    nav.style.display = 'flex';
    const s = editorStates[Math.min(previewStateIdx, count - 1)];
    label.textContent = s ? s.id : '';
    document.getElementById('preview-prev').disabled = false;
    document.getElementById('preview-next').disabled = false;
  } else {
    nav.style.display = 'none';
  }
}

function renderPreview() {
  const canvas = document.getElementById('preview-canvas');
  if (!canvas) return;
  const tsId = document.getElementById('ed-tileset-id') ? document.getElementById('ed-tileset-id').value : currentTilesetId;
  const ts = state.tilesets.find(t => t.id === tsId);
  if (!ts) { canvas.style.display = 'none'; return; }
  const img = getImageForTileset(ts);
  if (!img) { canvas.style.display = 'none'; return; }
  const { x, y, w, h } = (() => {
    // preview uses its own cycling index, independent of tileset-pick state
    const idx = Math.min(previewStateIdx, editorStates.length - 1);
    // try DOM first (has live edits), fall back to editorStates array
    const el = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
    if (el) return {
      x: parseInt(el.querySelector('.state-rx').value) || 0,
      y: parseInt(el.querySelector('.state-ry').value) || 0,
      w: Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1),
      h: Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1)
    };
    const s = editorStates[idx];
    if (s) { const r = normalizeRegion(s.region); return r; }
    return selectedRegion || { x: 0, y: 0, w: 1, h: 1 };
  })();

  // update nav bar
  updatePreviewNav();
  const tw = ts.size[0], th = ts.size[1];
  const sw = w * tw, sh = h * th;

  const maxW = 200, maxH = 140;
  const scale = Math.min(maxW / sw, maxH / sh, 6) * previewZoom;
  const sprW = Math.round(sw * scale);
  const sprH = Math.round(sh * scale);

  // make canvas visible early so even a partial render is shown
  canvas.style.display = 'block';

  const sdw = readShadowFromEditor();
  const px0 = parseFloat(document.getElementById('ed-pivot-x')?.value);
  const py0 = parseFloat(document.getElementById('ed-pivot-y')?.value);
  const pivotXn = isNaN(px0) ? 0.5 : px0;
  const pivotYn = isNaN(py0) ? 1.0 : py0;

  // shadowRoot for skew shadow (falls back to pivot if not set)
  const srx0 = parseFloat(document.getElementById('ed-shadow-root-x')?.value);
  const sry0 = parseFloat(document.getElementById('ed-shadow-root-y')?.value);
  const shadowRootXn = isNaN(srx0) ? pivotXn : srx0;
  const shadowRootYn = isNaN(sry0) ? pivotYn : sry0;

  // compute per-side padding from actual shadow geometry
  const MIN = 8;
  let padT = MIN, padB = MIN, padL = MIN, padR = MIN;

  if (sdw.type === 'ovalShadow' && !sdw.v.some(isNaN)) {
    const [rx, ry] = sdw.v;
    const ocx = pivotXn * sprW, ocy = pivotYn * sprH;
    padL = Math.max(padL, Math.ceil(Math.max(0, rx * scale - ocx)) + MIN);
    padR = Math.max(padR, Math.ceil(Math.max(0, ocx + rx * scale - sprW)) + MIN);
    padT = Math.max(padT, Math.ceil(Math.max(0, ry * scale - ocy)) + MIN);
    padB = Math.max(padB, Math.ceil(Math.max(0, ocy + ry * scale - sprH)) + MIN);
  } else if (sdw.type === 'spriteShadow' && !sdw.v.some(isNaN)) {
    const ds = sdw.v[0] * scale;
    padR = Math.max(padR, Math.ceil(Math.max(0,  ds)) + MIN);
    padB = Math.max(padB, Math.ceil(Math.max(0,  ds)) + MIN);
    padL = Math.max(padL, Math.ceil(Math.max(0, -ds)) + MIN);
    padT = Math.max(padT, Math.ceil(Math.max(0, -ds)) + MIN);
  } else if (sdw.type === 'skewShadow' && !sdw.v.some(isNaN)) {
    const [skew, sscale] = sdw.v;
    // transform: canvas_x = px - skew*(py - shadowRootYn*sprH)
    //            canvas_y = shadowRootYn*sprH + sscale*(shadowRootYn*sprH - py)
    const corners = [[0,0],[sprW,0],[0,sprH],[sprW,sprH]];
    const xOffset = (pivotXn - shadowRootXn) * sprW;
    const xs = corners.map(([px,py]) => (px + xOffset) - skew * (py - shadowRootYn * sprH));
    const ys = corners.map(([px,py]) => shadowRootYn * sprH + sscale * (shadowRootYn * sprH - py));
    padL = Math.max(padL, Math.ceil(Math.max(0, -Math.min(...xs))) + MIN);
    padR = Math.max(padR, Math.ceil(Math.max(0,  Math.max(...xs) - sprW)) + MIN);
    padT = Math.max(padT, Math.ceil(Math.max(0, -Math.min(...ys))) + MIN);
    padB = Math.max(padB, Math.ceil(Math.max(0,  Math.max(...ys) - sprH)) + MIN);
  } else if (sdw.type === 'rayTracedShadow' && !sdw.v.some(isNaN)) {
    const [angleDeg, length] = sdw.v;
    const angleRad = angleDeg * Math.PI / 180;
    const cos = Math.cos(angleRad), sin = Math.sin(angleRad);
    padR = Math.max(padR, (cos > 0 ? Math.ceil(cos * length * scale) : 0) + MIN);
    padL = Math.max(padL, (cos < 0 ? Math.ceil(-cos * length * scale) : 0) + MIN);
    padB = Math.max(padB, (sin > 0 ? Math.ceil(sin * length * scale) : 0) + MIN);
    padT = Math.max(padT, (sin < 0 ? Math.ceil(-sin * length * scale) : 0) + MIN);
  }

  canvas.width  = sprW + padL + padR;
  canvas.height = sprH + padT + padB;
  canvas.style.display = 'block';
  // store layout for pivot-click handler
  canvas.dataset.padL = padL;
  canvas.dataset.padT = padT;
  canvas.dataset.sprW = sprW;
  canvas.dataset.sprH = sprH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // preview background
  const previewWrap = canvas.parentElement;
  const bgMap = { checker: 'repeating-conic-gradient(#1a1d24 0% 25%, #13151a 0% 50%) 0 0 / 12px 12px', white: '#ffffff', black: '#000000', grey: '#888888', green: '#205925' };
  if (previewWrap) previewWrap.style.background = bgMap[previewBg] || bgMap.checker;

  const cx = pivotXn * sprW + padL;
  const cy = pivotYn * sprH + padT;

  // wind setup — computed once, shared by shadow and sprite draw
  const wf2 = parseInt(document.getElementById('ed-wind-frames')?.value);
  const wa2 = parseFloat(document.getElementById('ed-wind-amplitude')?.value);
  const wr2 = parseFloat(document.getElementById('ed-wind-rigidity')?.value);
  const windActive = !isNaN(wf2) && !isNaN(wa2) && !isNaN(wr2) && wf2 >= 2 && wa2 > 0 && wr2 > 0;
  let wsheet = null, wfi = 0, wsheetKey = '';
  if (windActive) {
    wsheet = getWindPreviewSheet(img, x * tw, y * th, sw, sh, pivotYn, [wf2, wa2, wr2]);
    wfi = getWindFramePreview(wf2);
    wsheetKey = `${img.src}:${x*tw}:${y*th}:${sw}:${sh}:${pivotYn.toFixed(3)}:${wf2},${wa2},${wr2}`;
  }

  // shadow (before sprite)
  if (sdw.type === 'ovalShadow') {
    const [rx, ry, opacity] = sdw.v;
    if (rx > 0 && ry > 0 && !isNaN(opacity)) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * scale, ry * scale, 0, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(0,0,0,${opacity})`;
      ctx.fill();
    }
  } else if (sdw.type === 'spriteShadow') {
    const [d, opacity] = sdw.v;
    if (!isNaN(d) && !isNaN(opacity)) {
      const sil = windActive
        ? getWindSilhouetteFrames(wsheet, wf2, sw, sh, sprW, sprH, wsheetKey)[wfi]
        : makeSilhouette(img, x * tw, y * th, sw, sh, sprW, sprH);
      ctx.save();
      ctx.globalAlpha = opacity;
      ctx.drawImage(sil, padL + d * scale, padT + d * scale);
      ctx.restore();
    }
  } else if (sdw.type === 'skewShadow') {
    const [skew, sscale, opacity] = sdw.v;
    if (!isNaN(skew) && !isNaN(sscale) && !isNaN(opacity)) {
      const sil = windActive
        ? getWindSilhouetteFrames(wsheet, wf2, sw, sh, sprW, sprH, wsheetKey)[wfi]
        : makeSilhouette(img, x * tw, y * th, sw, sh, sprW, sprH);
      ctx.save();
      ctx.globalAlpha = opacity;
      ctx.translate(padL + (pivotXn - shadowRootXn) * sprW, padT);
      applySkewTransform(ctx, shadowRootYn, sprH, skew, sscale);
      ctx.drawImage(sil, 0, 0);
      ctx.restore();
    }
  } else if (sdw.type === 'rayTracedShadow') {
    const [angleDeg, length, opacity] = sdw.v;
    if (!isNaN(angleDeg) && !isNaN(length) && !isNaN(opacity)) {
      const angleRad = angleDeg * Math.PI / 180;
      const shadow = windActive
        ? getWindRayTracedFrames(wsheet, wf2, sw, sh, wsheetKey, angleRad, length)[wfi]
        : getRayTracedShadow(img, x * tw, y * th, sw, sh, angleRad, length);
      ctx.save();
      ctx.globalAlpha = opacity;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(shadow.canvas, padL + shadow.ox * scale, padT + shadow.oy * scale, shadow.canvas.width * scale, shadow.canvas.height * scale);
      ctx.restore();
    }
  }

  // draw sprite
  if (windActive) {
    ctx.drawImage(wsheet, wfi * sw, 0, sw, sh, padL, padT, sprW, sprH);
  } else {
    ctx.drawImage(img, x * tw, y * th, sw, sh, padL, padT, sprW, sprH);
  }

  // --- Game grid overlay ---
  // The game uses 32x32 tiles. The pivot is the base/foot position.
  // In the editor, the pivot is placed at the center of a tile.
  // So the grid lines should be drawn every 32px (world), offset so that the pivot is at the center of a tile.
  // Canvas coordinates are already scaled by 'scale', so grid spacing = TILE_SIZE * scale.
  const TILE_SIZE = 32;
  const scaledTileSize = TILE_SIZE * scale;
  // Grid lines every scaledTileSize pixels. The pivot (cx, cy) should be at the center of a tile.
  // So grid lines are at: cx + k*scaledTileSize + scaledTileSize/2 (for vertical)
  // and cy + k*scaledTileSize + scaledTileSize/2 (for horizontal)
  // But we want to cover the whole canvas, so we find the first line left/above the canvas.
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  // Vertical lines
  const firstV = Math.floor((-padL - cx) / scaledTileSize) * scaledTileSize + cx + scaledTileSize / 2;
  for (let gx = firstV; gx < canvas.width; gx += scaledTileSize) {
    if (gx >= 0) {
      ctx.moveTo(gx + 0.5, 0);
      ctx.lineTo(gx + 0.5, canvas.height);
    }
  }
  // Horizontal lines
  const firstH = Math.floor((-padT - cy) / scaledTileSize) * scaledTileSize + cy + scaledTileSize / 2;
  for (let gy = firstH; gy < canvas.height; gy += scaledTileSize) {
    if (gy >= 0) {
      ctx.moveTo(0, gy + 0.5);
      ctx.lineTo(canvas.width, gy + 0.5);
    }
  }
  ctx.stroke();
  ctx.restore();

  // --- Traversability overlay ---
  // Read traversability from the currently previewed state
  const idx = Math.min(previewStateIdx, editorStates.length - 1);
  const stateEl = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
  if (stateEl) {
    const travWrap = stateEl.querySelector('.state-trav-wrap');
    if (travWrap) {
      const travGrid = travWrap.querySelector('.traversable-grid');
      if (travGrid) {
        const cells = Array.from(travGrid.querySelectorAll('.trav-cell'));
        if (cells.length > 0) {
          const match = travGrid.style.gridTemplateColumns.match(/repeat\((\d+)/);
          const w = match ? parseInt(match[1]) : 1;
          const h = cells.length / w;
          // Build traversable grid data
          const travData = [];
          for (let r = 0; r < h; r++) {
            travData[r] = [];
            for (let c = 0; c < w; c++) {
              travData[r][c] = cells[r * w + c].dataset.val || '_';
            }
          }
          // Draw red crossed lines for blocked cells (B)
          // Use the calculated grid's pivot position stored in the traversable-grid element
          const pivotGridX = parseInt(travGrid.dataset.pivotGridX || '0');
          const pivotGridY = parseInt(travGrid.dataset.pivotGridY || '0');
          const gridMinTx = parseInt(travGrid.dataset.gridMinTx || '0');
          const gridMinTy = parseInt(travGrid.dataset.gridMinTy || '0');

          // The grid's top-left corresponds to tile (gridMinTx, gridMinTy) relative to pivot tile (0,0)
          // Pivot tile is at (pivotGridX, pivotGridY) in grid coordinates
          // So grid cell (c, r) corresponds to tile (gridMinTx + c, gridMinTy + r)
          // The pivot tile (0,0) is at grid cell (pivotGridX, pivotGridY)
          // In canvas coords: pivot is at (cx, cy) = center of pivot tile
          // Tile (tx, ty) has its center at: pivot + (tx * scaledTileSize, ty * scaledTileSize)
          // Tile (tx, ty) top-left: pivot + ((tx - 0.5) * scaledTileSize, (ty - 0.5) * scaledTileSize)
          // For grid cell (c, r): tx = gridMinTx + c, ty = gridMinTy + r
          // Top-left in canvas: cx + (gridMinTx + c - 0.5) * scaledTileSize, cy + (gridMinTy + r - 0.5) * scaledTileSize
          ctx.save();
          // Ultra-thin diagonal crosshatch (like ▨) — clipped to each tile
          const dashWidth = Math.max(0.5, 1 / scale);
          ctx.lineWidth = dashWidth;
          const spacing = Math.max(12, 24 / scale); // distance between parallel lines (sparser)
          for (let r = 0; r < h; r++) {
            for (let c = 0; c < w; c++) {
              const val = travData[r][c];
              if (val === 'B' || val === 'A') {
                const tx = cx + (gridMinTx + c - 0.5) * scaledTileSize;
                const ty = cy + (gridMinTy + r - 0.5) * scaledTileSize;
                const x0 = tx, y0 = ty;
                const x1 = tx + scaledTileSize, y1 = ty + scaledTileSize;
                // Clip to tile bounds
                ctx.save();
                ctx.beginPath();
                ctx.rect(x0, y0, scaledTileSize, scaledTileSize);
                ctx.clip();
                ctx.beginPath();
                ctx.strokeStyle = val === 'B' ? 'rgba(247,95,95,0.25)' : 'rgba(62,207,116,0.25)';
                // Diagonal \ lines (bottom-left to top-right)
                for (let d = -scaledTileSize; d <= scaledTileSize; d += spacing) {
                  ctx.moveTo(x0 + d, y1);
                  ctx.lineTo(x1 + d, y0);
                }
                // Diagonal / lines (top-left to bottom-right)
                for (let d = -scaledTileSize; d <= scaledTileSize; d += spacing) {
                  ctx.moveTo(x0 + d, y0);
                  ctx.lineTo(x1 + d, y1);
                }
                ctx.stroke();
                ctx.restore();
              }
            }
          }
          ctx.restore();
        }
      }
    }
  }

  // pivot dot
  if (showPivot) {
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#f75f5f';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function applyAsset() {
  const targets = selectedAssetIdxs.size > 0 ? [...selectedAssetIdxs] : (selectedAssetIdx !== null ? [selectedAssetIdx] : []);
  if (targets.length === 0) return;
  const isMulti = targets.length > 1;

  const idVal = document.getElementById('ed-id').value.trim();
  const errEl = document.getElementById('ed-id-error');

  if (!isMulti) {
    if (!idVal) { errEl.textContent = 'ID is required'; document.getElementById('ed-id').classList.add('error'); return; }
    const dupId = state.assets.find((a, i) => !targets.includes(i) && a.id === idVal);
    if (dupId) { errEl.textContent = 'ID already exists'; document.getElementById('ed-id').classList.add('error'); return; }
  }
  errEl.textContent = '';
  document.getElementById('ed-id').classList.remove('error');

  const tags = getTagsFromInput('ed-tags');
  const surface = getTagsFromInput('ed-surface');
  const jitter = parseFloat(document.getElementById('ed-jitter').value) || 0;
  const weight = parseFloat(document.getElementById('ed-weight').value);
  const flip = document.getElementById('ed-flip')?.checked !== false;
  const scaleMin = parseInt(document.getElementById('ed-scale-min')?.value ?? 100) / 100;
  const scaleMax = parseInt(document.getElementById('ed-scale-max')?.value ?? 100) / 100;
  const pivotX = parseFloat(document.getElementById('ed-pivot-x')?.value);
  const pivotY = parseFloat(document.getElementById('ed-pivot-y')?.value);
  const shadowRootX = parseFloat(document.getElementById('ed-shadow-root-x')?.value);
  const shadowRootY = parseFloat(document.getElementById('ed-shadow-root-y')?.value);
  const sdwInfo = readShadowFromEditor();

  targets.forEach(idx => {
    const existing = state.assets[idx];
    const updated = { ...existing };

    if (!isMulti) {
      updated.id = idVal;
      delete updated.region;
      updated.tileset_id = document.getElementById('ed-tileset-id').value;
    }

    if (tags.length) updated.tags = tags; else delete updated.tags;
    if (surface.length) updated.surface = surface; else delete updated.surface;
    delete updated.traversable;
    if (jitter > 0) updated.jitter = jitter; else delete updated.jitter;
    if (!isNaN(weight) && weight !== 1) updated.weight = weight; else delete updated.weight;
    if (!flip) updated.flip = false; else delete updated.flip;
    if (scaleMin !== 1.0 || scaleMax !== 1.0) { updated.scaleMin = scaleMin; updated.scaleMax = Math.max(scaleMin, scaleMax); }
    else { delete updated.scaleMin; delete updated.scaleMax; }
    if (!isNaN(pivotX) && !isNaN(pivotY)) updated.pivot = [pivotX, pivotY]; else delete updated.pivot;
    // Save shadowRoot only if explicitly set and different from pivot
    if (!isNaN(shadowRootX) && !isNaN(shadowRootY)) {
      const [px, py] = updated.pivot || [0.5, 1.0];
      if (shadowRootX !== px || shadowRootY !== py) {
        updated.shadowRoot = [shadowRootX, shadowRootY];
      } else {
        delete updated.shadowRoot;
      }
    } else {
      delete updated.shadowRoot;
    }
    delete updated.ovalShadow; delete updated.spriteShadow; delete updated.skewShadow; delete updated.rayTracedShadow;
    if (sdwInfo.type === 'ovalShadow' && sdwInfo.v[0] > 0 && sdwInfo.v[1] > 0) updated.ovalShadow = sdwInfo.v;
    else if (sdwInfo.type === 'spriteShadow') updated.spriteShadow = sdwInfo.v;
    else if (sdwInfo.type === 'skewShadow') updated.skewShadow = sdwInfo.v[2];
    else if (sdwInfo.type === 'rayTracedShadow') updated.rayTracedShadow = sdwInfo.v;
    const wfA = parseInt(document.getElementById('ed-wind-frames')?.value);
    const waA = parseFloat(document.getElementById('ed-wind-amplitude')?.value);
    const wrA = parseFloat(document.getElementById('ed-wind-rigidity')?.value);
    delete updated.wind;
    if (!isNaN(wfA) && !isNaN(waA) && !isNaN(wrA) && wfA >= 2 && waA > 0 && wrA > 0) updated.wind = [wfA, waA, wrA];

    if (!isMulti) {
      const states = collectStates();
      if (states.length) updated.states = states; else delete updated.states;
      if (editorDefaultState) updated.defaultState = editorDefaultState; else delete updated.defaultState;
    }

    state.assets[idx] = updated;
  });

  setUnsaved(true);
  renderAll();
  renderEditor(state.assets[selectedAssetIdx]);
  showToast(isMulti ? `Updated ${targets.length} assets` : 'Asset updated', 'success');
}

// ═══════════════════════════════════════════════════
//  TAGS INPUT WIDGET
// ═══════════════════════════════════════════════════
function buildTagsInput(id, tags, suggestions, type = 'tag') {
  const tagsHtml = tags.map(t => `<span class="tag">${esc(t)}<span class="tag-remove" data-tag="${esc(t)}">×</span></span>`).join('');
  return `<div class="tags-input-wrap" id="${id}-wrap">
    ${tagsHtml}
    <input type="text" id="${id}-input" placeholder="add ${type}…" autocomplete="off" />
    <div class="tag-suggestions" id="${id}-suggestions" style="display:none;"></div>
  </div>`;
}

function initTagsInput(id) {
  const wrap = document.getElementById(`${id}-wrap`);
  const input = document.getElementById(`${id}-input`);
  const sugg = document.getElementById(`${id}-suggestions`);
  if (!wrap || !input) return;

  wrap.addEventListener('click', e => {
    if (e.target.classList.contains('tag-remove')) {
      const tag = e.target.dataset.tag;
      const span = e.target.parentElement;
      span.remove();
    } else {
      input.focus();
    }
  });

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      const val = input.value.trim().replace(/,/g, '');
      if (val) addTagToInput(id, val);
      input.value = '';
      sugg.style.display = 'none';
    } else if (e.key === 'Backspace' && !input.value) {
      const tags = wrap.querySelectorAll('.tag');
      if (tags.length) tags[tags.length - 1].remove();
    }
  });

  input.addEventListener('input', () => {
    const val = input.value.trim().toLowerCase();
    const all = id === 'ed-surface' ? getAllSurfaces() : getAllTags();
    const existing = getTagsFromInput(id);
    const matches = all.filter(t => t.toLowerCase().includes(val) && !existing.includes(t));
    if (val && matches.length) {
      sugg.innerHTML = matches.map(t => `<div class="tag-suggestion-item" data-val="${esc(t)}">${esc(t)}</div>`).join('');
      sugg.style.display = 'block';
    } else {
      sugg.style.display = 'none';
    }
  });

  sugg.addEventListener('click', e => {
    if (e.target.dataset.val) {
      addTagToInput(id, e.target.dataset.val);
      input.value = '';
      sugg.style.display = 'none';
      input.focus();
    }
  });

  document.addEventListener('click', e => {
    if (!wrap.contains(e.target)) sugg.style.display = 'none';
  });
}

function addTagToInput(id, val) {
  const wrap = document.getElementById(`${id}-wrap`);
  const input = document.getElementById(`${id}-input`);
  const existing = getTagsFromInput(id);
  if (existing.includes(val)) return;
  const span = document.createElement('span');
  span.className = 'tag';
  span.innerHTML = `${esc(val)}<span class="tag-remove" data-tag="${esc(val)}">×</span>`;
  span.querySelector('.tag-remove').addEventListener('click', () => span.remove());
  wrap.insertBefore(span, input);
}

function getTagsFromInput(id) {
  const wrap = document.getElementById(`${id}-wrap`);
  if (!wrap) return [];
  return Array.from(wrap.querySelectorAll('.tag')).map(s => s.childNodes[0].textContent.trim());
}

function getAllTags() {
  const set = new Set();
  state.assets.forEach(a => (a.tags || []).forEach(t => set.add(t)));
  return Array.from(set).sort();
}

function getAllSurfaces() {
  const set = new Set();
  state.assets.forEach(a => (a.surface || []).forEach(t => set.add(t)));
  return Array.from(set).sort();
}

// ═══════════════════════════════════════════════════
//  TRAVERSABLE MAP
// ═══════════════════════════════════════════════════

/**
 * Calculate traversability grid bounds from pivot + dimensions.
 * Pivot is at (0,0) in tile coordinates (center of pivot tile).
 * Traversability tiles are centered on integer coords: tile (tx,ty) covers [tx-0.5, tx+0.5) × [ty-0.5, ty+0.5).
 * Returns grid dimensions and pivot position within grid.
 * Includes tiles with ≥25% coverage by the sprite rectangle.
 * Always includes the pivot tile (0,0).
 */
function calculateTraversabilityGrid(pivotXn, pivotYn, w, h) {
  // Sprite rectangle in tile units, pivot at (0,0)
  const left   = -pivotXn * w;
  const right  = (1 - pivotXn) * w;
  const top    = -pivotYn * h;
  const bottom = (1 - pivotYn) * h;

  // Find all tiles with ≥25% coverage
  // Tiles are centered on integers: tile (tx,ty) covers [tx-0.5, tx+0.5) × [ty-0.5, ty+0.5)
  // Tile overlaps if: tx - 0.5 < right AND tx + 0.5 > left
  // → tx < right + 0.5 AND tx > left - 0.5
  const minTx = Math.floor(left - 0.5) + 1;  // ceil(left - 0.5)
  const maxTx = Math.ceil(right + 0.5) - 1;  // floor(right + 0.5)
  const minTy = Math.floor(top - 0.5) + 1;   // ceil(top - 0.5)
  const maxTy = Math.ceil(bottom + 0.5) - 1; // floor(bottom + 0.5)

  const covered = new Set();
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      // Tile bounds in pivot-centered coords
      const tileLeft   = tx - 0.5;
      const tileRight  = tx + 0.5;
      const tileTop    = ty - 0.5;
      const tileBottom = ty + 0.5;

      const overlapX = Math.max(0, Math.min(right, tileRight) - Math.max(left, tileLeft));
      const overlapY = Math.max(0, Math.min(bottom, tileBottom) - Math.max(top, tileTop));
      if (overlapX * overlapY >= 0.35) {
        covered.add(`${tx},${ty}`);
      }
    }
  }

  // ALWAYS include pivot tile (0,0) — source of truth
  covered.add('0,0');

  // Bounding rect of covered tiles
  let gMinTx = Infinity, gMaxTx = -Infinity;
  let gMinTy = Infinity, gMaxTy = -Infinity;
  for (const key of covered) {
    const [tx, ty] = key.split(',').map(Number);
    gMinTx = Math.min(gMinTx, tx);
    gMaxTx = Math.max(gMaxTx, tx);
    gMinTy = Math.min(gMinTy, ty);
    gMaxTy = Math.max(gMaxTy, ty);
  }

  const gridW = gMaxTx - gMinTx + 1;
  const gridH = gMaxTy - gMinTy + 1;
  const pivotGridX = 0 - gMinTx;  // pivot tile's column in grid
  const pivotGridY = 0 - gMinTy;  // pivot tile's row in grid

  return { gridW, gridH, pivotGridX, pivotGridY, gMinTx, gMinTy, covered };
}

function parseTraversable(str, w, h) {
  const grid = [];
  const rows = (typeof str === 'string' && str.length) ? str.split('|') : [];
  for (let r = 0; r < h; r++) {
    const rowStr = rows[r] || '';
    const row = [];
    for (let c = 0; c < w; c++) {
      const ch = rowStr[c];
      row.push(ch === 'B' || ch === 'A' ? ch : '_');
    }
    grid.push(row);
  }
  return grid;
}

function buildTraversableGrid(container, travStr, w, h) {
  if (!container) return;

  // Read pivot from global inputs (asset-level pivot)
  const pivotXn = parseFloat(document.getElementById('ed-pivot-x')?.value) ?? 0.5;
  const pivotYn = parseFloat(document.getElementById('ed-pivot-y')?.value) ?? 1.0;

  // Calculate traversability grid from pivot + dimensions
  const { gridW, gridH, pivotGridX, pivotGridY } = calculateTraversabilityGrid(pivotXn, pivotYn, w, h);

  // Parse existing traversable string into the calculated grid dimensions
  const grid = parseTraversable(travStr, gridW, gridH);

  const wrapper = document.createElement('div');
  wrapper.className = 'traversable-grid';
  wrapper.style.gridTemplateColumns = `repeat(${gridW}, 28px)`;
  // Store pivot cell position for rendering
  wrapper.dataset.pivotGridX = pivotGridX;
  wrapper.dataset.pivotGridY = pivotGridY;
  wrapper.dataset.gridMinTx = -pivotGridX; // gMinTx
  wrapper.dataset.gridMinTy = -pivotGridY; // gMinTy

  for (let r = 0; r < gridH; r++) {
    for (let c = 0; c < gridW; c++) {
      const val = grid[r][c];
      const cell = document.createElement('div');
      cell.dataset.val = val;
      cell.className = `trav-cell trav-${val}`;
      cell.textContent = val;
      // Highlight pivot cell
      if (r === pivotGridY && c === pivotGridX) {
        cell.classList.add('trav-pivot');
        cell.title = 'Pivot tile (0,0)';
      }
      cell.addEventListener('click', () => {
        const cycle = { '_': 'B', 'B': 'A', 'A': '_' };
        const next = cycle[cell.dataset.val] || 'B';
        cell.dataset.val = next;
        cell.textContent = next;
        cell.className = `trav-cell trav-${next}`;
        if (r === pivotGridY && c === pivotGridX) cell.classList.add('trav-pivot');
        renderPreview();
      });
      wrapper.appendChild(cell);
    }
  }
  container.innerHTML = '';
  container.appendChild(wrapper);
}

function rebuildActiveStateTraversableGrid() {
  if (editingStateIdx === null) return;
  const el = document.querySelector(`.state-item[data-state-idx="${editingStateIdx}"]`);
  if (!el) return;
  const travWrap = el.querySelector('.state-trav-wrap');
  if (!travWrap) return;
  const existingTrav = getTraversableStringFromEl(travWrap);
  const w = Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1);
  const h = Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1);
  buildTraversableGrid(travWrap, existingTrav, w, h);
}

function rebuildAllStateTraversableGrids() {
  document.querySelectorAll('.state-item').forEach((el, i) => {
    const travWrap = el.querySelector('.state-trav-wrap');
    if (!travWrap) return;
    const existingTrav = getTraversableStringFromEl(travWrap);
    const w = Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1);
    const h = Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1);
    buildTraversableGrid(travWrap, existingTrav, w, h);
  });
}

function refreshTraversableGrid() { /* no-op: traversability lives in states */ }

function getTraversableStringFromEl(container) {
  if (!container) return null;
  const gridEl = container.querySelector('.traversable-grid');
  if (!gridEl) return null;
  const cells = Array.from(gridEl.querySelectorAll('.trav-cell'));
  if (!cells.length) return null;
  const match = gridEl.style.gridTemplateColumns.match(/repeat\((\d+)/);
  const w = match ? parseInt(match[1]) : 1;
  const h = cells.length / w;
  const rows = [];
  for (let r = 0; r < h; r++) {
    let rowStr = '';
    for (let c = 0; c < w; c++) {
      rowStr += cells[r * w + c].dataset.val || '_';
    }
    rows.push(rowStr);
  }
  const str = rows.join('|');
  // omit if all inherit
  return /^[_|]+$/.test(str) ? null : str;
}

// ═══════════════════════════════════════════════════
//  STATES
// ═══════════════════════════════════════════════════

function getStateRegionFromInputs(idx) {
  const el = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
  if (!el) return null;
  return {
    x: parseInt(el.querySelector('.state-rx').value) || 0,
    y: parseInt(el.querySelector('.state-ry').value) || 0,
    w: Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1),
    h: Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1)
  };
}

function syncEditorStates() {
  document.querySelectorAll('.state-item').forEach((el, i) => {
    const id = el.querySelector('.state-id-input').value.trim();
    const x = parseInt(el.querySelector('.state-rx').value) || 0;
    const y = parseInt(el.querySelector('.state-ry').value) || 0;
    const w = Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1);
    const h = Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1);
    const travStr = getTraversableStringFromEl(el.querySelector('.state-trav-wrap'));
    editorStates[i] = { id, region: [x, y, w, h], ...(travStr ? { traversable: travStr } : {}) };
  });
}

function renderStatesList() {
  const listEl = document.getElementById('ed-states-list');
  if (!listEl) return;

  let html = editorStates.map((s, i) => {
    const reg = normalizeRegion(s.region);
    const isActive = editingStateIdx === i;
    const isDefault = editorDefaultState === s.id;
    return `<div class="state-item ${isActive ? 'state-active' : ''}" data-state-idx="${i}">
      <div class="state-item-header">
        <div class="field-label" style="font-size:9px;margin:0">State ID</div>
        <button class="btn sm ${isDefault ? 'primary' : ''}" onclick="setDefaultState(${i})" title="Set as default state" style="margin-left:auto;padding:2px 6px;font-size:10px">${isDefault ? '★ default' : '☆'}</button>
        <button class="btn sm danger" onclick="deleteState(${i})">✕</button>
      </div>
      <input type="text" class="state-id-input" value="${esc(s.id)}" placeholder="e.g. open, closed" oninput="onStateIdInput(${i})" />
      <div class="field-label" style="font-size:9px;margin-top:2px">
        Region
        <span class="state-pick-link" onclick="startStateRegionEdit(${i})">▣ pick from tileset</span>
      </div>
      <div class="input-row" style="gap:4px">
        <input type="number" class="state-rx" value="${reg.x}" min="0" placeholder="X" oninput="onStateRegionEdit(${i})" />
        <input type="number" class="state-ry" value="${reg.y}" min="0" placeholder="Y" oninput="onStateRegionEdit(${i})" />
        <input type="number" class="state-rw" value="${reg.w}" min="1" placeholder="W" oninput="onStateRegionEdit(${i})" />
        <input type="number" class="state-rh" value="${reg.h}" min="1" placeholder="H" oninput="onStateRegionEdit(${i})" />
      </div>
      <div class="field-label" style="font-size:9px;margin-top:2px">Traversable <span class="optional">_ B A</span></div>
      <div class="state-trav-wrap"></div>
    </div>`;
  }).join('');

  listEl.innerHTML = html;

  // build traversable grids for states
  editorStates.forEach((s, i) => {
    const el = listEl.querySelector(`.state-item[data-state-idx="${i}"]`);
    if (!el) return;
    const reg = normalizeRegion(s.region);
    buildTraversableGrid(el.querySelector('.state-trav-wrap'), s.traversable || null, reg.w, reg.h);
  });
}

function setDefaultState(idx) {
  const id = document.querySelector(`.state-item[data-state-idx="${idx}"] .state-id-input`)?.value.trim();
  editorDefaultState = (editorDefaultState === id) ? '' : (id || '');
  // re-render just the header buttons without full re-render
  document.querySelectorAll('.state-item').forEach((el, i) => {
    const sid = el.querySelector('.state-id-input')?.value.trim();
    const isDefault = editorDefaultState === sid && sid;
    const btn = el.querySelector('.state-item-header .btn:not(.danger)');
    if (btn) { btn.textContent = isDefault ? '★ default' : '☆'; btn.className = `btn sm ${isDefault ? 'primary' : ''}`; }
  });
}

function onStateIdInput(idx) {
  // if this state was the default, update editorDefaultState to the new id
  const el = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
  const btn = el?.querySelector('.state-item-header .btn:not(.danger)');
  if (btn?.classList.contains('primary')) {
    editorDefaultState = el.querySelector('.state-id-input')?.value.trim() || '';
  }
}

function addState() {
  syncEditorStates();
  editorStates.push({ id: `state_${editorStates.length}`, region: [0, 0, 1, 1] });
  renderStatesList();
}

function deleteState(idx) {
  syncEditorStates();
  editorStates.splice(idx, 1);
  if (editingStateIdx === idx) {
    editingStateIdx = null;
    renderTilesetViewer();
  } else if (editingStateIdx !== null && editingStateIdx > idx) {
    editingStateIdx--;
  }
  renderStatesList();
}

function startStateRegionEdit(idx) {
  editingStateIdx = idx;
  document.querySelectorAll('.state-item').forEach((el, i) => el.classList.toggle('state-active', i === idx));
  renderTilesetViewer();
  renderPreview();
}

function onStateRegionEdit(idx) {
  editingStateIdx = idx;
  document.querySelectorAll('.state-item').forEach((el, i) => el.classList.toggle('state-active', i === idx));
  const el = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
  if (el) {
    const w = Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1);
    const h = Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1);
    const existingTrav = getTraversableStringFromEl(el.querySelector('.state-trav-wrap'));
    buildTraversableGrid(el.querySelector('.state-trav-wrap'), existingTrav, w, h);
  }
  renderTilesetViewer();
  renderPreview();
}

function collectStates() {
  return Array.from(document.querySelectorAll('.state-item')).map(el => {
    const id = el.querySelector('.state-id-input').value.trim();
    if (!id) return null;
    const x = parseInt(el.querySelector('.state-rx').value) || 0;
    const y = parseInt(el.querySelector('.state-ry').value) || 0;
    const w = Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1);
    const h = Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1);
    const region = (w === 1 && h === 1) ? [x, y] : [x, y, w, h];
    const travStr = getTraversableStringFromEl(el.querySelector('.state-trav-wrap'));
    const s = { id, region };
    if (travStr) s.traversable = travStr;
    return s;
  }).filter(Boolean);
}

// ═══════════════════════════════════════════════════
//  TILESET MANAGER
// ═══════════════════════════════════════════════════
function renderTilesetManager() {
  const list = document.getElementById('tileset-list');
  if (!list) return;
  if (state.tilesets.length === 0) {
    list.innerHTML = `<div class="empty-state" style="padding:24px;"><div class="empty-icon">🗂</div><div class="empty-title">No tilesets</div><div class="empty-sub">Add one below.</div></div>`;
    return;
  }
  list.innerHTML = state.tilesets.map((ts, i) => {
    const img = getImageForTileset(ts);
    const status = img ? `<span class="te-loaded">✓ loaded</span>` : `<span class="te-missing">✗ missing</span>`;
    return `<div class="tileset-entry">
      <div style="flex:1;">
        <div class="te-id">${esc(ts.id)}</div>
        <div class="te-file">${esc(ts.file)} · ${ts.size[0]}×${ts.size[1]}</div>
      </div>
      ${status}
      <button class="btn sm danger" onclick="removeTileset(${i})">✕</button>
    </div>`;
  }).join('');
}

function addTileset() {
  const id = document.getElementById('new-ts-id').value.trim();
  const file = document.getElementById('new-ts-file').value.trim();
  const w = parseInt(document.getElementById('new-ts-w').value) || 16;
  const h = parseInt(document.getElementById('new-ts-h').value) || 16;
  if (!id || !file) { showToast('ID and file are required', 'error'); return; }
  if (state.tilesets.find(t => t.id === id)) { showToast('Tileset ID already exists', 'error'); return; }
  state.tilesets.push({ id, file, size: [w, h] });
  document.getElementById('new-ts-id').value = '';
  document.getElementById('new-ts-file').value = '';
  setUnsaved(true);
  renderAll();
}

function removeTileset(idx) {
  const ts = state.tilesets[idx];
  const refs = state.assets.filter(a => a.tileset_id === ts.id).length;
  if (refs > 0) {
    if (!confirm(`Tileset "${ts.id}" is referenced by ${refs} asset(s). Remove anyway?`)) return;
  }
  state.tilesets.splice(idx, 1);
  if (currentTilesetId === ts.id) currentTilesetId = null;
  setUnsaved(true);
  renderAll();
}

// ═══════════════════════════════════════════════════
//  TABS
// ═══════════════════════════════════════════════════
function switchLeftTab(name) {
  document.querySelectorAll('#left-tabs .tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  event.target.classList.add('active');
  document.getElementById(`tab-${name}`).classList.add('active');
  if (name === 'tilesets') renderTilesetManager();
}

// ═══════════════════════════════════════════════════
//  UTILS
// ═══════════════════════════════════════════════════
function normalizeRegion(r) {
  if (Array.isArray(r)) return { x: r[0]||0, y: r[1]||0, w: r[2]||1, h: r[3]||1 };
  return { x: r.x||0, y: r.y||0, w: r.w||1, h: r.h||1 };
}

// Returns the primary (first) state's region for an asset, with old-style region as fallback.
function getAssetRegion(asset) {
  if (asset.states && asset.states.length > 0) return normalizeRegion(asset.states[0].region);
  return normalizeRegion(asset.region || [0, 0, 1, 1]);
}

// Migrate all assets that still use old-style top-level region/traversable.
function migrateAssets() {
  let count = 0;
  state.assets.forEach(a => {
    if (!a.states || a.states.length === 0) {
      const s = { id: 'default', region: a.region || [0, 0, 1, 1] };
      if (a.traversable) s.traversable = a.traversable;
      a.states = [s];
      if (!a.defaultState) a.defaultState = 'default';
      delete a.region;
      delete a.traversable;
      count++;
    }
  });
  return count;
}

// Returns the region {x,y,w,h} currently being previewed: active state, or state 0 as fallback.
function getActiveEditRegion() {
  const idx = editingStateIdx !== null ? editingStateIdx : 0;
  const el = document.querySelector(`.state-item[data-state-idx="${idx}"]`);
  if (el) {
    return {
      x: parseInt(el.querySelector('.state-rx').value) || 0,
      y: parseInt(el.querySelector('.state-ry').value) || 0,
      w: Math.max(1, parseInt(el.querySelector('.state-rw').value) || 1),
      h: Math.max(1, parseInt(el.querySelector('.state-rh').value) || 1)
    };
  }
  return selectedRegion || { x: 0, y: 0, w: 1, h: 1 };
}

function esc(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function showToast(msg, type = '') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `show ${type}`;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 2500);
}

// ═══════════════════════════════════════════════════
//  RENDER ALL
// ═══════════════════════════════════════════════════
function renderAll() {
  renderTilesetViewer();
  renderAssetList();
  renderTilesetManager();
  renderJsonPreview();
}

function renderJsonPreview() {
  document.getElementById('json-preview').textContent = buildJson();
}

// ═══════════════════════════════════════════════════
//  KEYBOARD
// ═══════════════════════════════════════════════════
document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.key === 's') { e.preventDefault(); saveFile(); }
  if (e.key === 'Delete' && selectedAssetIdxs.size > 0 && document.activeElement.tagName !== 'INPUT') {
    deleteAsset();
  }
});

// ═══════════════════════════════════════════════════
//  SPLITTERS
// ═══════════════════════════════════════════════════
(function initSplitters() {
  const workspace = document.querySelector('.workspace');
  const MIN = 160, MAX = 700;

  function makeSplitter(splitterId, which) {
    const splitter = document.getElementById(splitterId);
    let dragging = false;
    let startX = 0;
    let startSize = 0;

    splitter.addEventListener('mousedown', e => {
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      const cols = getComputedStyle(workspace).gridTemplateColumns.split(' ').map(parseFloat);
      // cols: [leftW, 4, centerW, 4, rightW]
      startSize = which === 'left' ? cols[0] : cols[4];
      splitter.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      const delta = e.clientX - startX;
      const cols = getComputedStyle(workspace).gridTemplateColumns.split(' ').map(parseFloat);
      let leftW = cols[0];
      let rightW = cols[4];

      if (which === 'left') {
        leftW = Math.min(MAX, Math.max(MIN, startSize + delta));
      } else {
        rightW = Math.min(MAX, Math.max(MIN, startSize - delta));
      }
      workspace.style.gridTemplateColumns = `${leftW}px 4px 1fr 4px ${rightW}px`;
    });

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    });
  }

  makeSplitter('splitter-left', 'left');
  makeSplitter('splitter-right', 'right');
})();


// Check localStorage for autosave
(function init() {
  const saved = localStorage.getItem('asseteditor_autosave');
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed.tilesets && parsed.assets) {
        // We'll offer restore after folder is opened
        window._autosave = parsed;
      }
    } catch(e) {}
  }
  renderJsonPreview();
})();
