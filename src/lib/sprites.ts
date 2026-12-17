// The GPU builds an outline distance atlas with its own mip levels, independent of the picture.
// See spriteBuilder.ts for the shape passes and gpu.ts for how the atlas is sampled.
import { longPaths } from './geometry.ts'
import type { Piece, PuzzleGeometry } from './geometry.ts'

// How many mip levels a sprite of size [w, h] gets: the sprite and its halved copies, at least
// [full, 1/2, 1/4, 1/8], and more for big sprites (jigsaws with few pieces), down to about 16 pixels.
export function mipLevels([w, h]: readonly number[]): number {
  return 1 + Math.max(3, Math.floor(Math.log2(Math.min(w, h) / 16)))
}

// How far the distance in shape reaches either side of the outline, in sprite pixels: 0 is this
// far outside, 255 this far inside, and the outline is half way.
export const SDF_R = 6

// How far a cell of a long piece reaches over its inner sides, in units of the short side, so its
// cells overlap a little and no hairline shows between them.
const GROW = 0.02

// Pixel size of every piece's sprite (they are all the same).
export function spriteSize({ w, h }: Pick<PuzzleGeometry, 'w' | 'h'>, margin: number, sc: number): [number, number] {
  return [Math.ceil((w + 2 * margin) * sc), Math.ceil((h + 2 * margin) * sc)]
}

// The paths used by both the GPU and timelapse. Only long pieces need different
// coordinates and a record of which segments are internal (bit 4 clear).
export function shapeOutline(p: Piece, geo: PuzzleGeometry) {
  return longPaths(p, geo.S * GROW) ?? { pts: p.outline, code: null }
}

// How a jigsaw's sprites are laid out, the same for every piece: how far a sprite reaches past its
// grid cell (margin, world units), sprite pixels per world unit (sc), its size in pixels, its size
// in world units and how many mip levels it has.
export interface SpriteFormat {
  margin: number
  sc: number
  size: [number, number]
  world: [number, number]
  levels: number
}

export function spriteFormat(geo: PuzzleGeometry, n: number): SpriteFormat {
  const { w, h, S, pad } = geo
  const margin = pad + S * 0.12
  // All the sprites together come to about 16 million pixels, at most 2 and at least 0.35 per unit.
  const area = n * (w + 2 * margin) * (h + 2 * margin)
  const sc = Math.min(2, Math.max(0.35, Math.sqrt(16e6 / area)))
  const size = spriteSize(geo, margin, sc)
  return { margin, sc, size, world: [size[0] / sc, size[1] / sc], levels: mipLevels(size) }
}

// Every piece's four corners in its sprite, for the GPU to keep them sharp (see PIECE in gpu.ts):
// per corner, its place in sprite pixels and the outward normals of the sides into and out of it,
// and whether both those sides are cut (not inside a long piece).
export function spriteCorners(geo: PuzzleGeometry, { sc, size: [spw, sph] }: SpriteFormat) {
  const out = new Float32Array(geo.pieces.length * 32)
  const normal = (ax: number, ay: number, bx: number, by: number) => {
    const l = Math.hypot(bx - ax, by - ay) || 1
    return [(by - ay) / l, -(bx - ax) / l]
  }
  for (const p of geo.pieces) {
    const o = p.outline
    const last = o.length / 2 - 1
    for (let s = 0; s < 4; s++) {
      const at = p.sides[s]
      const before = at > 0 ? at - 1 : last - 1
      const vx = o[at * 2]
      const vy = o[at * 2 + 1]
      const n1 = normal(o[before * 2], o[before * 2 + 1], vx, vy)
      const n2 = normal(vx, vy, o[at * 2 + 2], o[at * 2 + 3])
      const sharp = !p.inner || (!p.inner[s] && !p.inner[(s + 3) % 4])
      out.set([vx * sc + spw / 2, vy * sc + sph / 2, n1[0], n1[1], n2[0], n2[1], sharp ? 1 : 0, 0], p.i * 32 + s * 8)
    }
  }
  return out
}
