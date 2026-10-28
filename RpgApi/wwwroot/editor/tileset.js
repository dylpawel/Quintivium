import { loadImage } from './imaging.js'

export async function loadTilesetRegistry() {
  const res = await fetch('../tilesets/tilesets.json')
  return res.json()
}

export async function loadTileset(path) {
  const res = await fetch(path)
  const def = await res.json()

  const base = path.substring(0, path.lastIndexOf('/') + 1)

  // Everything is independent, so fetch/decode it all concurrently.
  const img  = p => (p ? loadImage(base + p) : null)
  const mask = (p, build) => (p ? build(base + p) : null)

  const [
    terrains,
    cliffImg, cliffMaskCanvas,
    elevationImg, elevationBottomImg,
    elevationMaskCanvas, elevationShadowMaskCanvas,
    elevationShadowImg, elevationBottomShadowImg,
    rampImg, rampShadowImg,
    fences
  ] = await Promise.all([
    Promise.all(def.terrains.map(async t => {
      const [tImg, topImg] = await Promise.all([
        t.sprite ? loadImage(base + t.sprite) : createEmptyTile(def.tileSize),
        img(t.topSprite)
      ])
      return {
        ...t,
        base:     t.base     ?? false,
        variants: t.variants ?? 1,
        img:      tImg,
        topImg
      }
    })),
    img(def.cliff),
    mask(def.cliffMask, buildAlphaMask),
    img(def.elevation),
    img(def.elevationBottom),
    mask(def.elevationMask, buildAlphaMask),
    mask(def.elevationMask, buildInverseAlphaMask),
    img(def.elevationShadow),
    img(def.elevationBottomShadow),
    img(def.ramp),
    img(def.rampShadow),
    Promise.all((def.fences ?? []).map(async f => ({ ...f, img: await loadImage(base + f.sprite) })))
  ])

  return {
    ...def,
    terrains,
    cliffImg,
    cliffMaskCanvas,
    elevationImg,
    elevationBottomImg,
    elevationMaskCanvas,
    elevationShadowMaskCanvas,
    elevationShadowImg,
    elevationBottomShadowImg,
    rampImg,
    rampShadowImg,
    fences,
    fenceMap: Object.fromEntries(fences.map(f => [f.id, f])),
    baseTerrain:  terrains.find(t => t.base),
    waterTerrain: terrains.find(t => t.water) ?? terrains.find(t => t.base),
    priorityList: [...terrains].sort((a, b) =>
      def.priority.indexOf(a.id) - def.priority.indexOf(b.id)
    )
  }
}

function createEmptyTile(size) {
  const mc = document.createElement('canvas')
  mc.width = size
  mc.height = size
  const ctx = mc.getContext('2d')
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, size, size)
  const img = new Image()
  img.src = mc.toDataURL()
  return img
}

async function buildAlphaMask(src) {
  const img = await loadImage(src)
  const mc = document.createElement('canvas')
  mc.width  = img.width
  mc.height = img.height
  const mctx = mc.getContext('2d')
  mctx.drawImage(img, 0, 0)
  const id = mctx.getImageData(0, 0, mc.width, mc.height)
  const d = id.data
  for (let i = 0; i < d.length; i += 4) {
    // luminance of the B&W pixel becomes the alpha; RGB set to white
    d[i + 3] = Math.round((d[i] * 0.299 + d[i+1] * 0.587 + d[i+2] * 0.114))
    d[i] = d[i+1] = d[i+2] = 255
  }
  mctx.putImageData(id, 0, 0)
  return mc
}

async function buildInverseAlphaMask(src) {
  const img = await loadImage(src)
  const mc = document.createElement('canvas')
  mc.width  = img.width
  mc.height = img.height
  const mctx = mc.getContext('2d')
  mctx.drawImage(img, 0, 0)
  const id = mctx.getImageData(0, 0, mc.width, mc.height)
  const d = id.data
  for (let i = 0; i < d.length; i += 4) {
    // white pixels in mask = shadow area; alpha = luminance (white→opaque), RGB = black
    d[i + 3] = Math.round((d[i] * 0.299 + d[i+1] * 0.587 + d[i+2] * 0.114))
    d[i] = d[i+1] = d[i+2] = 0
  }
  mctx.putImageData(id, 0, 0)
  return mc
}