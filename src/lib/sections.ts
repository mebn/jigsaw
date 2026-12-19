import { neighbours } from '../../shared/grid.ts'
import type { RoomDetails } from '../../shared/protocol.ts'
import { pack } from './geometry.ts'
import type { PuzzleGeometry } from './geometry.ts'

// Keep only the pieces on new seams. Each connected patch gets its own
// position in the recap, so unrelated patches give no hints about placement.
export function layoutSections(room: Pick<RoomDetails, 'newPieces' | 'cols' | 'rows' | 'pieces'>, geo: PuzzleGeometry, portrait = false) {
  const highlights = new Map<number, string>()
  const units = new Map<number, string>()
  for (const [i, player] of room.newPieces ?? []) units.set(geo.unit?.[i] ?? i, player)
  for (const { i } of geo.pieces) {
    const player = units.get(geo.unit?.[i] ?? i)
    if (player) highlights.set(i, player)
  }

  const remaining = new Set(highlights.keys())
  const patches = []
  const gap = geo.S * 0.65
  for (const start of remaining) {
    remaining.delete(start)
    const cells = [start]
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const i of cells) {
      const { cx, cy } = geo.pieces[i]
      left = Math.min(left, cx)
      top = Math.min(top, cy)
      right = Math.max(right, cx)
      bottom = Math.max(bottom, cy)
      for (const j of neighbours(i, room.cols, room.rows)) {
        const samePiece = geo.unit && geo.unit[i] === geo.unit[j]
        if ((samePiece || room.pieces[i].g === room.pieces[j].g) && remaining.delete(j)) cells.push(j)
      }
    }
    const w = right - left + geo.w + 2 * geo.pad + gap
    const h = bottom - top + geo.h + 2 * geo.pad + gap
    patches.push({ cells, cx: (left + right) / 2, cy: (top + bottom) / 2, w, h })
  }

  // Reuse the table's grid layout, with more rows on a narrow screen.
  const boxes = patches.map(({ w, h }) => ({ x0: 0, y0: 0, x1: portrait ? h : w, y1: portrait ? w : h }))
  const centres = pack(boxes, geo.S, false, true)
  const positions = []
  let width = 0, height = 0
  for (const [k, patch] of patches.entries()) {
    const [x, y] = portrait ? [centres[k][1], centres[k][0]] : centres[k]
    width = Math.max(width, 2 * Math.abs(x) + patch.w)
    height = Math.max(height, 2 * Math.abs(y) + patch.h)
    for (const i of patch.cells) {
      const { cx, cy } = geo.pieces[i]
      positions.push({ i, x: x + cx - patch.cx, y: y + cy - patch.cy })
    }
  }
  for (const p of positions) {
    p.x += width / 2
    p.y += height / 2
  }
  return { positions, highlights, count: units.size, size: { w: width, h: height } }
}
