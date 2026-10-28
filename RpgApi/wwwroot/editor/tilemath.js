// ─── Shared tile math + tile atlas ───────────────────────────────────────────
// Single source of truth for the dual-grid terrain algorithm shared between
// the game (game/game.js) and the editor (editor/editor.js). Clamping a copy in
// each file previously let them drift: the editor copy assumed every base
// terrain had a sprite sheet, which throws for sprite-less base terrains.
// Keep this framework-agnostic — no game/editor state, only `tileset` + TILE.

const TILE = 32

/**
 * Deterministic hash of a grid coordinate — produces visually uncorrelated
 * integers, avoiding the diagonal banding of a linear formula.
 */
export function tileHash(rx, ry) {
    let s = Math.imul(rx + 1, 0x9e3779b9) ^ Math.imul(ry + 1, 0x85ebca6b)
    s = Math.imul(s ^ (s >>> 16), 0x45d9f3b)
    s = Math.imul(s ^ (s >>> 16), 0x45d9f3b)
    return (s ^ (s >>> 16)) >>> 0
}

/**
 * Pick a variant sprite index for (rx,ry) from the first terrain in the
 * priority list that has more than one variant. 0 when none vary.
 */
export function getVariantIndex(tileset, rx, ry) {
    for (const t of tileset.priorityList)
        if ((t.variants ?? 1) > 1) return tileHash(rx, ry) % t.variants
    return 0
}

/**
 * Composite one dual-grid node into `cctx` at (ox, oy). Lowest-priority terrain
 * is filled first so feathered sprite edges blend against it instead of
 * transparent black; a sprite-less base terrain falls back to the tileset's
 * solid `backgroundColor`.
 */
export function buildTileInto(cctx, ox, oy, tileset, tl, tr, bl, br, rx, ry) {
    const base    = tileset.priorityList[0]
    const baseVar = tileHash(rx, ry) % (base.variants ?? 1)
    if (base.sprite) {
        cctx.drawImage(base.img, 15 * TILE, baseVar * TILE, TILE, TILE, ox, oy, TILE, TILE)
    } else {
        cctx.fillStyle = tileset.backgroundColor ?? '#000000'
        cctx.fillRect(ox, oy, TILE, TILE)
    }

    for (const terrain of tileset.priorityList) {
        const id   = terrain.id
        const mask = ((tl === id ? 1 : 0) << 3) | ((tr === id ? 1 : 0) << 2)
                   | ((bl === id ? 1 : 0) << 1) |  (br === id ? 1 : 0)
        if (!mask) continue
        const variant = tileHash(rx, ry) % (terrain.variants ?? 1)
        cctx.drawImage(terrain.img, mask * TILE, variant * TILE, TILE, TILE, ox, oy, TILE, TILE)
    }
}

/**
 * Many TILE×TILE composites packed into ONE canvas, so drawing a whole map
 * region samples a single texture instead of one small canvas per tile.
 *
 * Cache entries are `{x, y}` slot coordinates, grouped by `kind` (separate
 * key namespaces, e.g. plain / masked / ramp-shadow tiles). The atlas starts
 * with `rows` rows and doubles (up to `maxRows`) when full, keeping existing
 * entries valid. Only when it is full at `maxRows` is it cleared and refilled,
 * which invalidates every previously returned entry: use an entry (`draw`)
 * right after `get`, never hold it across other `get` calls.
 */
export class TileAtlas {
    constructor(cols = 64, rows = 16, maxRows = rows) {
        this.cols    = cols
        this.rows    = rows
        this.maxRows = Math.max(rows, maxRows)
        this.canvas  = document.createElement('canvas')
        this.canvas.width  = cols * TILE
        this.canvas.height = rows * TILE
        this.ctx     = this.canvas.getContext('2d')
        this.ctx.imageSmoothingEnabled = false
        this.maps    = []
        this.next    = 0
    }

    get capacity() { return this.cols * this.rows }
    get used()     { return this.next }

    /** Number of cached tiles of `kind`. */
    count(kind = 0) { return this.maps[kind]?.size ?? 0 }

    clear() {
        for (const m of this.maps) m?.clear()
        this.next = 0
    }

    #grow() {
        const old = document.createElement('canvas')
        old.width = this.canvas.width
        old.height = this.canvas.height
        old.getContext('2d').drawImage(this.canvas, 0, 0)
        this.rows = Math.min(this.maxRows, this.rows * 2)
        this.canvas.height = this.rows * TILE   // resizing wipes the canvas and resets ctx state
        this.ctx.imageSmoothingEnabled = false
        this.ctx.drawImage(old, 0, 0)
    }

    /**
     * Slot for (kind, key); on a miss, `paint(ctx, x, y)` composites the tile at
     * (x, y). The context is clipped to the slot, so any composite operation
     * (e.g. `destination-in`) only affects this tile.
     */
    get(kind, key, paint) {
        let m = this.maps[kind]
        if (!m) m = this.maps[kind] = new Map()
        let e = m.get(key)
        if (e) return e

        if (this.next >= this.capacity) {
            if (this.rows < this.maxRows) this.#grow()
            else this.clear()
        }
        const i = this.next++
        e = { x: (i % this.cols) * TILE, y: Math.floor(i / this.cols) * TILE }
        const ctx = this.ctx
        ctx.save()
        ctx.beginPath()
        ctx.rect(e.x, e.y, TILE, TILE)
        ctx.clip()
        ctx.clearRect(e.x, e.y, TILE, TILE)
        paint(ctx, e.x, e.y)
        ctx.restore()
        m.set(key, e)
        return e
    }

    draw(ctx, entry, dx, dy) {
        ctx.drawImage(this.canvas, entry.x, entry.y, TILE, TILE, dx, dy, TILE, TILE)
    }
}
