import { neighbours } from '../../shared/grid.ts'
import type { RoomDetails } from '../../shared/protocol.ts'
import type { PuzzleGeometry } from './geometry.ts'

// Pieces joined to each other, outlined as one: cells lists them, and edges is the border around them
// all, as lines of x, y pairs. Everything is relative to the middle of the first cell, before any turn.
// The patch's own middle is (cx, cy).
export interface Patch {
  cells: number[]
  edges: number[][]
  cx: number
  cy: number
}

// The pieces connected since the last visit (newPieces) as patches: those next to each other in the
// same group (by groups, each cell's group) go together, and a long piece is always whole.
export function newPatches(newPieces: NonNullable<RoomDetails['newPieces']>, groups: ArrayLike<number>, cols: number, rows: number, geo: PuzzleGeometry): Patch[] {
  const unit = (i: number) => geo.unit?.[i] ?? i
  const units = new Set(newPieces.map(([i]) => unit(i)))
  const fresh = new Set(geo.pieces.filter(({ i }) => units.has(unit(i))).map(({ i }) => i))
  const joined = (i: number, j: number) => unit(i) === unit(j) || groups[i] === groups[j]
  const left = new Set(fresh)
  const patches: Patch[] = []
  for (const start of left) {
    left.delete(start)
    const cells = [start]
    for (const i of cells) for (const j of neighbours(i, cols, rows)) if (joined(i, j) && left.delete(j)) cells.push(j)
    const inside = new Set(cells)
    const o = geo.pieces[start]
    const edges: number[][] = []
    let x0 = 0, y0 = 0, x1 = 0, y1 = 0
    for (const i of cells) {
      const { outline, sides, cx, cy, col, row } = geo.pieces[i]
      const dx = cx - o.cx
      const dy = cy - o.cy
      x0 = Math.min(x0, dx)
      y0 = Math.min(y0, dy)
      x1 = Math.max(x1, dx)
      y1 = Math.max(y1, dy)
      // The cells across its top, right, bottom and left sides.
      const across = [row ? i - cols : -1, col < cols - 1 ? i + 1 : -1, row < rows - 1 ? i + cols : -1, col ? i - 1 : -1]
      across.forEach((j, side) => {
        if (inside.has(j)) return
        const line: number[] = []
        for (let k = sides[side]; k <= sides[side + 1]; k++) line.push(outline[k * 2] + dx, outline[k * 2 + 1] + dy)
        edges.push(line)
      })
    }
    patches.push({ cells, edges, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 })
  }
  return patches
}
