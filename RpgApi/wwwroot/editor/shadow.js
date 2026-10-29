/**
 * Shared Shadow Rendering Module
 * Used by: Asset Editor (assets/index.html), Map Editor (editor/editor.js), Game Engine (game/game.js)
 *
 * Provides unified shadow rendering for all 4 shadow types:
 * - oval: Simple ellipse shadow
 * - sprite: Direct silhouette shadow with offset
 * - skew: Skewed silhouette shadow using shadowRoot anchor
 * - ray: Ray-traced shadow from light angle
 */

// IIFE to avoid polluting global scope with top-level const declarations
// which would conflict with destructuring in assets/index.html inline script
(function() {
  // ─── Constants ────────────────────────────────────────────────────────────────
  const SKEW_SHADOW_SKEW = 0.7;
  const SKEW_SHADOW_SCALE = 0.5;

  // ─── Shadow Anchor ────────────────────────────────────────────────────────────
  /**
   * Get the shadow anchor point for skew shadows.
   * Falls back to pivot if shadowRoot is not set.
   * @param {Object} asset - Asset definition with pivot and optional shadowRoot
   * @returns {{x: number, y: number}} Normalized coordinates (0-1)
   */
  function getShadowAnchor(asset) {
    if (asset.shadowRoot && Array.isArray(asset.shadowRoot) && asset.shadowRoot.length === 2) {
      return { x: asset.shadowRoot[0], y: asset.shadowRoot[1] };
    }
    return { x: asset.pivot[0], y: asset.pivot[1] };
  }

  /**
   * Get both pivot and shadow anchor for an asset.
   * @param {Object} asset - Asset definition
   * @returns {{pivX: number, pivY: number, sdrX: number, sdrY: number}}
   */
  function getShadowGeometry(asset) {
    const pivX = asset.pivot[0];
    const pivY = asset.pivot[1];
    const anchor = getShadowAnchor(asset);
    return { pivX, pivY, sdrX: anchor.x, sdrY: anchor.y };
  }

  // ─── Skew Transform ───────────────────────────────────────────────────────────
  /**
   * Apply the skew shadow transform to a canvas context.
   * This transforms the coordinate system so the silhouette is drawn skewed
   * around the shadowRoot Y coordinate.
   *
   * @param {CanvasRenderingContext2D} ctx - Canvas context
   * @param {number} sdrY - Shadow root Y (normalized 0-1)
   * @param {number} dstH - Destination height in pixels
   * @param {number} skew - Skew factor (default: SKEW_SHADOW_SKEW)
   * @param {number} scale - Scale factor (default: SKEW_SHADOW_SCALE)
   */
  function applySkewTransform(ctx, sdrY, dstH, skew = SKEW_SHADOW_SKEW, scale = SKEW_SHADOW_SCALE) {
    const sdrYpx = Math.round(sdrY * dstH);
    ctx.transform(
      1, 0,
      -skew, -scale,
      sdrYpx * skew,
      sdrYpx * (1 + scale)
    );
  }

  /**
   * Apply flipX for skew shadows (flip around shadowRoot X).
   * @param {CanvasRenderingContext2D} ctx - Canvas context
   * @param {number} sdrX - Shadow root X (normalized 0-1)
   * @param {number} dstW - Destination width in pixels
   */
  function applySkewFlip(ctx, sdrX, dstW) {
    const sdrXpx = sdrX * dstW;
    ctx.translate(sdrXpx, 0);
    ctx.scale(-1, 1);
    ctx.translate(-sdrXpx, 0);
  }

  // ─── Silhouette Generation ────────────────────────────────────────────────────
  /**
   * Create a solid black silhouette from a source image region.
   * @param {HTMLImageElement|HTMLCanvasElement} source - Source image
   * @param {number} sx - Source X
   * @param {number} sy - Source Y
   * @param {number} sw - Source width
   * @param {number} sh - Source height
   * @param {number} dw - Destination width
   * @param {number} dh - Destination height
   * @returns {HTMLCanvasElement} Silhouette canvas
   */
  function makeSilhouette(source, sx, sy, sw, sh, dw, dh) {
    const sil = document.createElement('canvas');
    sil.width = dw;
    sil.height = dh;
    const ctx = sil.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, dw, dh);
    return sil;
  }

  /**
   * Get or create a cached silhouette for an asset state.
   * @param {Object} asset - Asset definition
   * @param {string} stateId - State ID (or undefined for default)
   * @param {Map} cache - Cache map to use
   * @returns {HTMLCanvasElement} Silhouette canvas
   */
  function getCachedSilhouette(asset, stateId, cache) {
    const key = asset.id + ':' + (stateId ?? asset.defaultState);
    if (cache.has(key)) return cache.get(key);

    const ts = asset.tileset;
    const state = asset.states.find(s => s.id === (stateId ?? asset.defaultState)) ?? asset.states[0];
    const [tx, ty, tw, th] = state.region;
    const srcW = tw * ts.size[0];
    const srcH = th * ts.size[1];

    const sil = document.createElement('canvas');
    sil.width = srcW;
    sil.height = srcH;
    const ctx = sil.getContext('2d');
    ctx.drawImage(ts.img, tx * ts.size[0], ty * ts.size[1], srcW, srcH, 0, 0, srcW, srcH);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, srcW, srcH);

    cache.set(key, sil);
    return sil;
  }

  // ─── Ray-Traced Shadow ────────────────────────────────────────────────────────
  /**
   * Compute a ray-traced shadow from a silhouette.
   * @param {HTMLImageElement|HTMLCanvasElement} source - Source image
   * @param {number} sx - Source X
   * @param {number} sy - Source Y
   * @param {number} sw - Source width
   * @param {number} sh - Source height
   * @param {number} angleRad - Light angle in radians
   * @param {number} length - Shadow length
   * @returns {{canvas: HTMLCanvasElement, ox: number, oy: number}} Shadow canvas and offset
   */
  function computeRayTracedShadow(source, sx, sy, sw, sh, angleRad, length) {
    const cos = Math.cos(angleRad), sin = Math.sin(angleRad);
    const eR = cos > 0 ? Math.ceil(cos * length) : 0;
    const eL = cos < 0 ? Math.ceil(-cos * length) : 0;
    const eB = sin > 0 ? Math.ceil(sin * length) : 0;
    const eT = sin < 0 ? Math.ceil(-sin * length) : 0;

    const src = document.createElement('canvas');
    src.width = sw; src.height = sh;
    const sc = src.getContext('2d');
    sc.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    const data = sc.getImageData(0, 0, sw, sh).data;

    const solid = (x, y) => x >= 0 && x < sw && y >= 0 && y < sh && data[(y * sw + x) * 4 + 3] > 10;

    const out = document.createElement('canvas');
    out.width = sw + eL + eR;
    out.height = sh + eT + eB;
    const oc = out.getContext('2d');
    oc.fillStyle = '#000';

    for (let py = 0; py < sh; py++) {
      for (let px = 0; px < sw; px++) {
        if (!solid(px, py)) continue;
        let edge = false;
        outer: for (let ny = -1; ny <= 1; ny++) {
          for (let nx = -1; nx <= 1; nx++) {
            if (nx === 0 && ny === 0) continue;
            if (!solid(px + nx, py + ny)) { edge = true; break outer; }
          }
        }
        if (!edge) continue;
        for (let step = 0.5; step <= length; step += 0.5) {
          oc.fillRect(Math.round(eL + px + cos * step), Math.round(eT + py + sin * step), 1, 1);
        }
      }
    }

    return { canvas: out, ox: -eL, oy: -eT };
  }

  /**
   * Get or create a cached ray-traced shadow for an asset state.
   * @param {Object} asset - Asset definition
   * @param {string} stateId - State ID (or undefined for default)
   * @param {Map} cache - Cache map to use
   * @returns {{canvas: HTMLCanvasElement, ox: number, oy: number}} Shadow canvas and offset
   */
  function getCachedRayTracedShadow(asset, stateId, cache) {
    const key = asset.id + ':' + (stateId ?? asset.defaultState);
    if (cache.has(key)) return cache.get(key);

    const s = asset.shadow;
    const ts = asset.tileset;
    const state = asset.states.find(st => st.id === (stateId ?? asset.defaultState)) ?? asset.states[0];
    const [tx, ty, tw, th] = state.region;
    const sw = tw * ts.size[0];
    const sh = th * ts.size[1];
    const angleRad = s.angle * Math.PI / 180;

    const result = computeRayTracedShadow(ts.img, tx * ts.size[0], ty * ts.size[1], sw, sh, angleRad, s.length);
    cache.set(key, result);
    return result;
  }

  // ─── Wind Silhouette (Simple Frame-Based) ─────────────────────────────────────
  /**
   * Get or create a wind-affected silhouette frame.
   * Used by editor and asset editor (simpler wind system).
   * @param {Object} asset - Asset definition
   * @param {string} stateId - State ID
   * @param {Array} wind - Wind config [frames, amplitude, rigidity]
   * @param {number} fi - Frame index
   * @param {Map} cache - Cache map to use
   * @param {Function} getWindSheet - Function to get wind sprite sheet
   * @returns {HTMLCanvasElement} Wind silhouette canvas
   */
  function getWindSilhouetteFrame(asset, stateId, wind, fi, cache, getWindSheet) {
    const key = `${asset.id}:${stateId ?? asset.defaultState}:${wind[0]}:${wind[1]}:${wind[2]}:${fi}`;
    if (cache.has(key)) return cache.get(key);

    const sheet = getWindSheet(asset, stateId, wind);
    const ts = asset.tileset;
    const state = asset.states.find(s => s.id === (stateId ?? asset.defaultState)) ?? asset.states[0];
    const [,, tw, th] = state.region;
    const W = tw * ts.size[0], H = th * ts.size[1];

    const sil = document.createElement('canvas');
    sil.width = W; sil.height = H;
    const sc = sil.getContext('2d');
    sc.drawImage(sheet, fi * W, 0, W, H, 0, 0, W, H);
    sc.globalCompositeOperation = 'source-in';
    sc.fillStyle = '#000';
    sc.fillRect(0, 0, W, H);

    cache.set(key, sil);
    return sil;
  }

  /**
   * Compute wind-affected ray-traced shadow frame.
   * @param {Object} asset - Asset definition
   * @param {string} stateId - State ID
   * @param {Array} wind - Wind config
   * @param {number} fi - Frame index
   * @param {Map} cache - Cache map
   * @param {Function} getWindSheet - Function to get wind sprite sheet
   * @returns {{canvas: HTMLCanvasElement, ox: number, oy: number}} Shadow canvas and offset
   */
  function computeWindRayTracedFrame(asset, stateId, wind, fi, cache, getWindSheet) {
    const key = `${asset.id}:${stateId ?? asset.defaultState}:${wind[0]}:${wind[1]}:${wind[2]}:${fi}`;
    if (cache.has(key)) return cache.get(key);

    const s = asset.shadow;
    const ts = asset.tileset;
    const state = asset.states.find(st => st.id === (stateId ?? asset.defaultState)) ?? asset.states[0];
    const [,, tw, th] = state.region;
    const sw = tw * ts.size[0], sh = th * ts.size[1];
    const sheet = getWindSheet(asset, stateId, wind);

    const angleRad = s.angle * Math.PI / 180;
    const cos = Math.cos(angleRad), sin = Math.sin(angleRad);
    const length = s.length;

    const extraR = cos > 0 ? Math.ceil(cos * length) : 0;
    const extraL = cos < 0 ? Math.ceil(-cos * length) : 0;
    const extraB = sin > 0 ? Math.ceil(sin * length) : 0;
    const extraT = sin < 0 ? Math.ceil(-sin * length) : 0;

    const src = document.createElement('canvas');
    src.width = sw; src.height = sh;
    const sc = src.getContext('2d');
    sc.drawImage(sheet, fi * sw, 0, sw, sh, 0, 0, sw, sh);
    const data = sc.getImageData(0, 0, sw, sh).data;

    const solid = (x, y) => x >= 0 && x < sw && y >= 0 && y < sh && data[(y * sw + x) * 4 + 3] > 10;

    const out = document.createElement('canvas');
    out.width = sw + extraL + extraR;
    out.height = sh + extraT + extraB;
    const oc = out.getContext('2d');
    oc.fillStyle = '#000';

    for (let py = 0; py < sh; py++) {
      for (let px = 0; px < sw; px++) {
        if (!solid(px, py)) continue;
        let edge = false;
        outer: for (let ny = -1; ny <= 1; ny++) {
          for (let nx = -1; nx <= 1; nx++) {
            if (nx === 0 && ny === 0) continue;
            if (!solid(px + nx, py + ny)) { edge = true; break outer; }
          }
        }
        if (!edge) continue;
        for (let step = 0.5; step <= length; step += 0.5) {
          oc.fillRect(Math.round(extraL + px + cos * step), Math.round(extraT + py + sin * step), 1, 1);
        }
      }
    }

    const result = { canvas: out, ox: -extraL, oy: -extraT };
    cache.set(key, result);
    return result;
  }

  /**
   * Get wind frame index for animation.
   * @param {number} frames - Number of wind frames
   * @param {number} phaseMs - Phase offset in milliseconds
   * @param {number} fps - Frames per second
   * @returns {number} Frame index
   */
  function getWindFrame(frames, phaseMs = 0, fps = 6) {
    const cycleLen = (frames - 1) * 2;
    if (cycleLen <= 0) return 0;
    const t = Math.floor((performance.now() + phaseMs) / (1000 / fps)) % cycleLen;
    return t < frames ? t : cycleLen - t;
  }

  // ─── Shadow Drawing Functions ─────────────────────────────────────────────────
  /**
   * Draw an oval shadow.
   * @param {CanvasRenderingContext2D} ctx - Target context
   * @param {Object} d - Decoration/placement object
   * @param {Object} asset - Asset definition
   * @param {number} TILE - Tile size (default 32)
   */
  function drawOvalShadow(ctx, d, asset, TILE = 32) {
    const s = asset.shadow;
    const cx = d.x * TILE + TILE / 2 + (d.dx || 0);
    const cy = d.y * TILE + TILE / 2 + (d.dy || 0);
    ctx.fillStyle = '#000';
    ctx.globalAlpha = s.opacity ?? 1;
    ctx.beginPath();
    ctx.ellipse(cx, cy, s.rx, s.ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  /**
   * Draw a sprite shadow (direct silhouette with offset).
   * @param {CanvasRenderingContext2D} ctx - Target context
   * @param {Object} d - Decoration/placement object
   * @param {Object} asset - Asset definition
   * @param {HTMLCanvasElement} sil - Silhouette canvas
   * @param {number} TILE - Tile size (default 32)
   */
  function drawSpriteShadow(ctx, d, asset, sil, TILE = 32) {
    const s = asset.shadow;
    const geom = getShadowGeometry(asset);
    const ts = asset.tileset;
    const state = asset.states.find(st => st.id === (d.stateId ?? asset.defaultState)) ?? asset.states[0];
    const [,, tw, th] = state.region;
    const dstW = tw * ts.size[0];
    const dstH = th * ts.size[1];
    const worldX = d.x * TILE + TILE / 2 + (d.dx || 0);
    const worldY = d.y * TILE + TILE / 2 + (d.dy || 0);

    ctx.save();
    ctx.globalAlpha = s.opacity ?? 1;
    ctx.translate(worldX + (s.d ?? 0), worldY + (s.d ?? 0));
    if (d.flipX) ctx.scale(-1, 1);
    ctx.drawImage(sil, Math.round(-geom.pivX * dstW), Math.round(-geom.pivY * dstH));
    ctx.restore();
  }

  /**
   * Draw a skew shadow (transformed silhouette anchored at shadowRoot).
   * @param {CanvasRenderingContext2D} ctx - Target context
   * @param {Object} d - Decoration/placement object
   * @param {Object} asset - Asset definition
   * @param {HTMLCanvasElement} sil - Silhouette canvas
   * @param {number} TILE - Tile size (default 32)
   */
  function drawSkewShadow(ctx, d, asset, sil, TILE = 32) {
    const s = asset.shadow;
    const geom = getShadowGeometry(asset);
    const ts = asset.tileset;
    const state = asset.states.find(st => st.id === (d.stateId ?? asset.defaultState)) ?? asset.states[0];
    const [,, tw, th] = state.region;
    const dstW = tw * ts.size[0];
    const dstH = th * ts.size[1];
    const worldX = d.x * TILE + TILE / 2 + (d.dx || 0);
    const worldY = d.y * TILE + TILE / 2 + (d.dy || 0);
    const dstX = worldX - geom.sdrX * dstW;
    const dstY = worldY - geom.sdrY * dstH;

    ctx.save();
    ctx.globalAlpha = s.opacity ?? 1;
    ctx.translate(dstX, dstY);
    applySkewTransform(ctx, geom.sdrY, dstH);
    if (d.flipX) {
      applySkewFlip(ctx, geom.sdrX, dstW);
    }
    ctx.drawImage(sil, 0, 0);
    ctx.restore();
  }

  /**
   * Draw a ray-traced shadow.
   * @param {CanvasRenderingContext2D} ctx - Target context
   * @param {Object} d - Decoration/placement object
   * @param {Object} asset - Asset definition
   * @param {{canvas: HTMLCanvasElement, ox: number, oy: number}} shadow - Precomputed shadow
   * @param {number} TILE - Tile size (default 32)
   */
  function drawRayTracedShadow(ctx, d, asset, shadow, TILE = 32) {
    const s = asset.shadow;
    const geom = getShadowGeometry(asset);
    const ts = asset.tileset;
    const state = asset.states.find(st => st.id === (d.stateId ?? asset.defaultState)) ?? asset.states[0];
    const [,, tw, th] = state.region;
    const dstW = tw * ts.size[0];
    const dstH = th * ts.size[1];
    const worldX = d.x * TILE + TILE / 2 + (d.dx || 0);
    const worldY = d.y * TILE + TILE / 2 + (d.dy || 0);
    const dstX = worldX - geom.pivX * dstW;
    const dstY = worldY - geom.pivY * dstH;

    ctx.save();
    ctx.globalAlpha = s.opacity ?? 1;
    ctx.imageSmoothingEnabled = false;

    if (d.flipX) {
      ctx.translate(worldX, 0);
      ctx.scale(-1, 1);
      ctx.translate(-worldX, 0);
    }
    ctx.drawImage(shadow.canvas, dstX + shadow.ox, dstY + shadow.oy);
    ctx.restore();
  }

  /**
   * Generic shadow dispatcher - calls the appropriate shadow drawing function.
   * @param {CanvasRenderingContext2D} ctx - Target context
   * @param {Object} d - Decoration/placement object
   * @param {Object} asset - Asset definition
   * @param {Object} sil - Silhouette canvas (for sprite/skew)
   * @param {Object} shadow - Ray-traced shadow object (for ray)
   * @param {number} TILE - Tile size (default 32)
   */
  function drawShadow(ctx, d, asset, sil, shadow, TILE = 32) {
    const s = asset.shadow;
    if (!s) return;

    switch (s.type) {
      case 'oval':
        drawOvalShadow(ctx, d, asset, TILE);
        break;
      case 'sprite':
        drawSpriteShadow(ctx, d, asset, sil, TILE);
        break;
      case 'skew':
        drawSkewShadow(ctx, d, asset, sil, TILE);
        break;
      case 'ray':
        drawRayTracedShadow(ctx, d, asset, shadow, TILE);
        break;
    }
  }

  // ─── Export to window for classic script loading ──────────────────────────────
  // This runs when loaded via <script src="shadow.js"> (classic script)
  // ES modules (editor.js, game.js) will also have access via window.ShadowModule
  // since they execute after classic scripts.
  if (typeof window !== 'undefined') {
    window.ShadowModule = {
      SKEW_SHADOW_SKEW,
      SKEW_SHADOW_SCALE,
      getShadowAnchor,
      getShadowGeometry,
      applySkewTransform,
      applySkewFlip,
      makeSilhouette,
      getCachedSilhouette,
      computeRayTracedShadow,
      getCachedRayTracedShadow,
      getWindSilhouetteFrame,
      computeWindRayTracedFrame,
      getWindFrame,
      drawOvalShadow,
      drawSpriteShadow,
      drawSkewShadow,
      drawRayTracedShadow,
      drawShadow
    };
  }
})();