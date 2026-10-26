# Tileset Atlas Optimization

## Problem

**Current state:**
- 20+ individual image files per tileset (grass.png, dirt.png, cliff.png, elevation.png, fences…)
- Each tile composite draws from multiple source images → **thousands of GPU texture binds per frame** during scroll/zoom
- `tileCache` stores 200+ separate 32×32 `Canvas` objects → each = separate GPU texture
- **GPU-bound** at 50% zoom: 15–23 ms/frame rebuild (budget: 16.6 ms)

---

## Solution: Two Independent Optimizations

### 1. Source Sprite Atlas (Build/Load Time)
**One HTTP request → one GPU texture for all source sprites.**

| Before | After |
|--------|-------|
| 20+ fetches (`grass.png`, `dirt.png`, `cliff.png`…) | 1 fetch (`tileset-atlas.png`) + 1 JSON manifest |
| 20+ `Image` objects, 20+ GPU textures | 1 `Canvas`/`Image`, 1 GPU texture |
| `buildTileCanvas()` binds 3–5 textures per tile | `buildTileCanvas()` binds **1 texture** (the atlas) |

**Implementation:**
- Pack all terrain/cliff/elevation/ramp/fence sprites into one atlas canvas
- Store per-terrain coordinates: `{x, y, cols, rows, variants}`
- Modify `buildTileCanvas()` to read from atlas via coordinates

---

### 2. Composite Tile Atlas (Runtime)
**One big canvas + coordinate cache instead of 200 small canvases.**

| Before | After |
|--------|-------|
| `tileCache = Map<key, Canvas32x32>` (200 GPU textures) | `tileCache = Map<key, {x,y}>` (200 tiny JS objects) |
| Cache miss: create 32×32 canvas, composite, store | Cache miss: **draw composite directly into atlas slot**, store coords |
| Rebuild: 1600 `drawImage(tile)` → 1600 texture binds | Rebuild: 1600 `drawImage(atlas, x, y…)` → **1 texture bind** |

**Implementation:**
- Allocate 2048×2048 atlas canvas at startup
- On first tile use: pack composite into next free 32×32 slot
- Draw loop reads from atlas via cached coordinates
- Handle atlas full → clear + rebuild; tileset change → clear cache

---

## Expected Gains (Both Combined)

| Scenario | Current | Optimized | Speedup |
|----------|---------|-----------|---------|
| Cold load / map change | 300–500 ms | 50–80 ms | **6–8×** |
| Scroll rebuild (100% zoom) | 8–12 ms | 1–2 ms | **6–8×** |
| Scroll rebuild (50% zoom) | 15–23 ms | 1–2 ms | **10–15×** |
| GPU memory (terrain) | ~10 MB | ~2 MB | **5× less** |

---

## Implementation Phases

| Phase | Files | Effort | Risk |
|-------|-------|--------|------|
| **A: Source Atlas** | `editor/tileset.js`, `editor/tilemath.js` | ~2 hrs | Low |
| **B: Composite Atlas** | `game/game.js` | ~4 hrs | Medium |

**Start with Phase A** — delivers 70% of gains, works with existing cache, benefits editor too (shared `tilemath.js`).

---

## Notes

- Atlas size for "world" tileset: ~3072×512 px (well under 4096 limit)
- Water rendering already uses atlas pattern (`_waterAtlas`) — apply same logic to terrain
- Phase B optional: only add if Phase A doesn't eliminate 50% zoom hitches