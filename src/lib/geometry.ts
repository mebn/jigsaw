// Jigsaw geometry: grid sizing, edge shapes, piece outlines and initial scatter.

// A point (x, y), or along an edge profile (u, v).
type Point = [number, number]
// A random number generator: each call gives the next number in [0, 1).
type Rng = () => number
// An edge profile: [u, v] points along an edge (see profiles). len is the edge's length in units of
// the short side; most ignore it.
type Profile = (r: Rng, len?: number) => Point[]

// What a jigsaw is cut from: its grid, the picture's size, the shape of its pieces and its seed.
// longPieces is a boolean, or 0/1 as the server stores it.
export interface PuzzleSpec {
  cols: number
  rows: number
  width: number
  height: number
  shape: string
  seed: number
  longPieces?: boolean | number
}

// For each cell, the cell its piece starts at (see unitsFor()), or null when every cell is a piece of
// its own.
export type Units = Int32Array | null

// One piece (grid cell) as buildPuzzle() makes it.
export interface Piece {
  i: number
  col: number
  row: number
  // The middle of its grid cell, in image pixels.
  cx: number
  cy: number
  // The outline as x, y pairs relative to (cx, cy), clockwise; the last point is the first again.
  outline: Float32Array
  // Where each side (top, right, bottom, left) starts in outline, by point, then the last point.
  sides: number[]
  // In a long piece: which sides (top, right, bottom, left) are inside it, not cut.
  inner?: boolean[]
}

// A cut jigsaw, from buildPuzzle(): the grid cell's size (w, h), the short side S, how far a piece
// reaches past its cell (pad), every piece and the long pieces' units.
export interface PuzzleGeometry {
  w: number
  h: number
  S: number
  pad: number
  pieces: Piece[]
  unit: Units
}

// A box to lay out with pack().
export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

// Where a piece starts out (see scatter()): cell i at (x, y), turned r quarter turns, in group g.
export interface PiecePlacement {
  i: number
  x: number
  y: number
  r: number
  g: number
}

// See longPaths().
interface LongPaths {
  pts: number[]
  code: number[]
}

function rng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// The shapes a new jigsaw can have. Older jigsaws may also have round, arrow, square or wobbly
// pieces, which still work (see profiles).
export const SHAPES: string[] = ['classic', 'dovetail', 'wave', 'mixed', 'jagged']

// Max perpendicular reach of a tab, in units of the piece's short side.
const TAB_REACH = 0.4

// Shapes whose inner corners are moved off the grid, by up to this much (in units of the short
// side), so every piece has its own size and its edges their own lengths and angles.
const WARP: Record<string, number> = { classic: 0.05, wobbly: 0.1, mixed: 0.1, jagged: 0.14 }

// How far a piece can reach past the middle of its grid cell's edges, in units of the short side.
const reachFor = (shape: string) => TAB_REACH + (WARP[shape] || 0)

export const MAX_NEW_PIECES = 4000

export function gridFor(count: number, width: number, height: number): { cols: number; rows: number } {
  // Start with the short side so panoramas still get two rows and portrait
  // pictures get the same cuts as their landscape counterparts.
  const aspect = Math.max(width, height) / Math.min(width, height)
  const short = Math.max(2, Math.round(Math.sqrt(count / aspect)))
  const long = Math.max(short, Math.min(Math.floor(MAX_NEW_PIECES / short), Math.round(count / short)))
  return width >= height ? { cols: long, rows: short } : { cols: short, rows: long }
}

// ---- edge profiles --------------------------------------------------------
// Each profile returns [u, v] points with u in [0, 1] along the edge and v the
// perpendicular offset in units of the piece's short side.

// Curves are drawn as this many times the given steps, so outlines stay smooth zoomed far in.
const DETAIL = 3

function cubic(out: Point[], p0: Point, p1: Point, p2: Point, p3: Point, steps: number) {
  steps *= DETAIL
  for (let s = 1; s <= steps; s++) {
    const t = s / steps
    const m = 1 - t
    const a = m * m * m
    const b = 3 * m * m * t
    const c = 3 * m * t * t
    const d = t * t * t
    out.push([
      a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
      a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
    ])
  }
}

const j = (r: Rng, amount: number) => (r() * 2 - 1) * amount

// Where a tab or hole sits along its edge: always a little off the middle, like on a real jigsaw,
// to either side by 60 to 100% of max.
const off = (r: Rng, max = 0.07) => 0.5 + (r() < 0.5 ? -1 : 1) * max * (0.6 + r() * 0.4)

// A knob on a neck, like the classic tab, shaped by its options: size scales all of it, pos is
// where its middle sits along the edge, lean moves the head to one side, neck, head and tall scale
// the neck's width, the head's width and the height, and a, e and c lift the edge before the knob,
// after it and the knob itself.
interface KnobOptions {
  size?: number
  pos?: number
  lean?: number
  neck?: number
  head?: number
  tall?: number
  a?: number
  e?: number
  c?: number
}
function knob({ size = 1, pos = 0.5, lean = 0, neck = 1, head = 1, tall = 1, a = 0, e = 0, c = 0 }: KnobOptions): Point[] {
  const t = 0.1 * size
  const m = pos
  const n = t * neck
  const hw = 2 * t * head
  const ht = 3 * t * tall
  const p: Point[] = [
    [0, 0],
    [m * 0.4, a],
    [m, -t + c],
    [m - n, t + c],
    [m - hw + lean, ht + c],
    [m + hw + lean, ht + c],
    [m + n, t + c],
    [m, -t + c],
    [1 - (1 - m) * 0.4, e],
    [1, 0],
  ]
  const out = [p[0]]
  cubic(out, p[0], p[1], p[2], p[3], 10)
  cubic(out, p[3], p[4], p[5], p[6], 14)
  cubic(out, p[6], p[7], p[8], p[9], 10)
  return out
}

// A classic tab with everything about it a little different from edge to edge, placed along the
// edge by at (see off()).
const wobblyKnob = (r: Rng, at: (r: Rng) => number = (r) => 0.5 + j(r, 0.05)) =>
  knob({
    size: 0.85 + r() * 0.3,
    pos: at(r),
    lean: j(r, 0.04),
    neck: 0.8 + r() * 0.4,
    head: 0.85 + r() * 0.25,
    tall: 0.85 + r() * 0.3,
    a: j(r, 0.07),
    e: j(r, 0.07),
    c: j(r, 0.03),
  })

// A tab like on a jigsaw from a good maker: the classic smooth S from the edge into the neck and a
// round head, set a little off the middle, leaning a little and a little lopsided, on an edge that
// stays calm around it and bows a little on its own. Sizes are in units of the short side, whatever
// the edge's length (len, also in units of the short side), so a tab on a long edge isn't stretched.
function classic(r: Rng, len = 1): Point[] {
  const m = len / 2 + j(r, Math.min(0.15, 0.09 + 0.3 * Math.max(0, len - 1)))
  const t = 0.1 * (0.92 + r() * 0.16)
  // Half the neck's width, the head's half widths (left, right) and heights (left, right), and lean.
  const n = t * (0.85 + r() * 0.2)
  const wl = 2 * t * (0.92 + r() * 0.16)
  const wr = wl * (0.9 + r() * 0.2)
  const hl = 3 * t * (0.92 + r() * 0.16)
  const hr = hl * (0.94 + r() * 0.12)
  const lean = j(r, 0.035)
  // The edge lifts a little before the tab and after it, and the tab with it.
  const a = j(r, 0.02)
  const e = j(r, 0.02)
  const c = j(r, 0.01)
  const bow = j(r, 0.012)
  const p: Point[] = [
    [0, 0],
    [m * 0.4, a],
    [m, -t + c],
    [m - n, t + c],
    [m - wl + lean, hl + c],
    [m + wr + lean, hr + c],
    [m + n, t + c],
    [m, -t + c],
    [len - (len - m) * 0.4, e],
    [len, 0],
  ]
  const out = [p[0]]
  cubic(out, p[0], p[1], p[2], p[3], 12)
  cubic(out, p[3], p[4], p[5], p[6], 18)
  cubic(out, p[6], p[7], p[8], p[9], 12)
  return out.map(([x, v]): Point => {
    const u = x / len
    return [u, v + bow * Math.sin(Math.PI * u)]
  })
}

const profiles: Record<string, Profile> = {
  classic,
  round(r) {
    const cu = 0.5 + j(r, 0.05)
    const c = 0.1
    const R = 0.16
    const du = Math.sqrt(R * R - c * c)
    const t1 = Math.atan2(-c, -du)
    const t2 = Math.atan2(-c, du)
    const span = Math.PI * 2 - (t2 - t1)
    const out: Point[] = [[0, 0]]
    const steps = 28 * DETAIL
    for (let s = 0; s <= steps; s++) {
      const th = t1 - (span * s) / steps
      out.push([cu + R * Math.cos(th), c + R * Math.sin(th)])
    }
    out.push([1, 0])
    return out
  },
  dovetail(r) {
    const b = off(r, 0.05) - 0.5
    return [
      [0, 0],
      [0.39 + b, 0],
      [0.31 + b, 0.24],
      [0.69 + b, 0.24],
      [0.61 + b, 0],
      [1, 0],
    ]
  },
  arrow(r) {
    const b = j(r, 0.05)
    return [
      [0, 0],
      [0.42 + b, 0],
      [0.42 + b, 0.08],
      [0.32 + b, 0.08],
      [0.5 + b, 0.28],
      [0.68 + b, 0.08],
      [0.58 + b, 0.08],
      [0.58 + b, 0],
      [1, 0],
    ]
  },
  wave(r) {
    const amp = 0.09 + j(r, 0.02)
    const h2 = j(r, 0.03)
    const m = off(r, 0.05)
    const out: Point[] = []
    const steps = 32 * DETAIL
    for (let s = 0; s <= steps; s++) {
      const u = s / steps
      // The crest and trough meet off the middle, at m, instead of at 0.5.
      const t = u < m ? (u / m) * 0.5 : 0.5 + ((u - m) / (1 - m)) * 0.5
      out.push([u, amp * Math.sin(Math.PI * 2 * t) + h2 * Math.sin(Math.PI * 4 * t)])
    }
    return out
  },
  square() {
    return [
      [0, 0],
      [1, 0],
    ]
  },
  wobbly: (r) => wobblyKnob(r),
  // Every edge gets its own kind of tab: a classic one, a ball on a thin neck, a dovetail or two
  // small knobs side by side.
  mixed(r) {
    const k = r()
    if (k < 0.4) return wobblyKnob(r, off)
    if (k < 0.6)
      return knob({ size: 0.9 + r() * 0.2, pos: off(r), lean: j(r, 0.03), neck: 0.55 + r() * 0.15, head: 0.95 + r() * 0.15, a: j(r, 0.05), e: j(r, 0.05) })
    if (k < 0.8) {
      const m = off(r, 0.05)
      const n = 0.07 + r() * 0.04
      const top = n + 0.06 + r() * 0.05
      const d = 0.2 + r() * 0.07
      return [
        [0, 0],
        [0.2, j(r, 0.04)],
        [m - n, 0],
        [m - top, d],
        [m + top, d],
        [m + n, 0],
        [0.8, j(r, 0.04)],
        [1, 0],
      ]
    }
    // Two knobs, each drawn on half the edge, both moved the same way off the middle of their half.
    const pos = off(r, 0.08)
    const half = (u0: number) =>
      knob({ size: 0.6 + r() * 0.1, pos, neck: 1.8 + r() * 0.4, head: 1.8 + r() * 0.3, tall: 1.3 + r() * 0.2, a: j(r, 0.03), e: j(r, 0.03) }).map(
        ([u, v]): Point => [u0 + u * 0.5, v],
      )
    return [...half(0), ...half(0.5).slice(1)]
  },
  // Straight lines and sharp corners: a kinked edge with an angular head on a neck.
  jagged(r) {
    const m = off(r)
    const n = 0.07 + r() * 0.04
    const hw = 0.13 + r() * 0.05
    const nh = 0.1 + r() * 0.05
    const ht = 0.24 + r() * 0.06
    const lean = j(r, 0.04)
    return [
      [0, 0],
      [0.2 + j(r, 0.06), j(r, 0.06)],
      [m - n, 0],
      [m - n + lean / 2, nh],
      [m - hw + lean, nh],
      [m - hw * 0.6 + lean, ht],
      [m + hw * 0.6 + lean, ht],
      [m + hw + lean, nh],
      [m + n + lean / 2, nh],
      [m + n, 0],
      [0.8 + j(r, 0.06), j(r, 0.06)],
      [1, 0],
    ]
  },
}

// ---- jigsaw layout ---------------------------------------------------------

// The share of cells that try to start a big piece, see unitsFor.
const LONG_SHARE = 0.22

// Big pieces (longPieces): two to five cells cut as one piece, in any shape the cells make: a line,
// an L, a T, an S, a square and so on. Each grows from a cell into free cells next to it; some grow
// in a straight line. Returns, per cell, the cell its piece starts at (the lowest index in it), or
// null when every cell is a piece of its own. Every cell is still a piece to the engine; the cells
// of a big piece start out joined.
export function unitsFor({ cols, rows, seed, longPieces }: Pick<PuzzleSpec, 'cols' | 'rows' | 'seed' | 'longPieces'>): Units {
  if (!longPieces) return null
  const n = cols * rows
  const unit = Int32Array.from({ length: n }, (_, i) => i)
  const taken = new Uint8Array(n)
  const r = rng(seed ^ 0x6c078965)
  const order = Array.from({ length: n }, (_, k) => k)
  for (let k = n - 1; k > 0; k--) {
    const m = Math.floor(r() * (k + 1))
    ;[order[k], order[m]] = [order[m], order[k]]
  }
  const free = (i: number, dc: number, dr: number) => {
    const c = (i % cols) + dc
    const row = ((i / cols) | 0) + dr
    const q = row * cols + c
    return c >= 0 && c < cols && row >= 0 && row < rows && !taken[q] ? q : -1
  }
  const STEPS: Point[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]
  for (const i of order) {
    if (taken[i] || r() > LONG_SHARE) continue
    const size = 2 + Math.floor(r() * 4)
    const line = r() < 0.25 ? STEPS[Math.floor(r() * 4)] : null
    const cells = [i]
    taken[i] = 1
    while (cells.length < size) {
      let q = -1
      if (line) q = free(cells[cells.length - 1], ...line)
      else {
        const edge = [...new Set(cells.flatMap((c) => STEPS.map((d) => free(c, ...d))))].filter((x) => x >= 0)
        if (edge.length) q = edge[Math.floor(r() * edge.length)]
      }
      if (q < 0) break
      taken[q] = 1
      cells.push(q)
    }
    if (cells.length < 2) {
      taken[i] = 0
      continue
    }
    const first = Math.min(...cells)
    for (const q of cells) unit[q] = first
  }
  return unit
}

// The cells of every big piece, by the cell it starts at.
export function unitCells(unit: Units): Map<number, number[]> {
  const m = new Map<number, number[]>()
  if (!unit) return m
  unit.forEach((u, i) => {
    if (!m.has(u)) m.set(u, [])
    m.get(u)!.push(i)
  })
  for (const [u, list] of m) if (list.length < 2) m.delete(u)
  return m
}

// Builds outlines for every piece. Coordinates are in image pixels, relative to
// the centre of the piece's grid cell. Outlines run clockwise (y down).
export function buildPuzzle({ cols, rows, width, height, shape, seed, longPieces }: PuzzleSpec): PuzzleGeometry {
  const w = width / cols
  const h = height / rows
  const S = Math.min(w, h)
  const r = rng(seed)
  const profile = profiles[shape] || profiles.classic
  // Cells of one long piece meet along a straight line with nothing drawn on it.
  const unit = unitsFor({ cols, rows, seed, longPieces })
  const inside = (a: number, b: number) => unit && unit[a] === unit[b]

  // The corners of the grid. In warped shapes the inner ones move off it, and those on the border
  // move along it, from their own random numbers so the edges below come out as before.
  const warp = (WARP[shape] || 0) * S
  const wr = rng(seed ^ 0x2545f491)
  const C: Point[][] = []
  for (let y = 0; y <= rows; y++) {
    C.push([])
    for (let x = 0; x <= cols; x++) {
      const dx = warp && x > 0 && x < cols ? j(wr, warp) : 0
      const dy = warp && y > 0 && y < rows ? j(wr, warp) : 0
      C[y].push([x * w + dx, y * h + dy])
    }
  }
  // An edge from corner A to corner B along a profile, its tabs pushed out along normal (nx, ny).
  // The profile gets the edge's length in units of the short side; most ignore it.
  const edge = (A: Point, B: Point, nx: number, ny: number): Point[] => {
    const sign = r() < 0.5 ? -1 : 1
    const ex = B[0] - A[0]
    const ey = B[1] - A[1]
    return profile(r, Math.hypot(ex, ey) / S).map(([u, v]): Point => [A[0] + u * ex + v * S * sign * nx, A[1] + u * ey + v * S * sign * ny])
  }
  const dir = (A: Point, B: Point) => {
    const l = Math.hypot(B[0] - A[0], B[1] - A[1])
    return [(B[0] - A[0]) / l, (B[1] - A[1]) / l]
  }

  // Horizontal edges between row y-1 and y, vertical edges between col x-1 and x.
  const H: Point[][][] = []
  for (let y = 0; y <= rows; y++) {
    H.push([])
    for (let x = 0; x < cols; x++) {
      const A = C[y][x]
      const B = C[y][x + 1]
      if (y === 0 || y === rows || inside((y - 1) * cols + x, y * cols + x)) H[y].push([A, B])
      else {
        const [dx, dy] = dir(A, B)
        H[y].push(edge(A, B, -dy, dx))
      }
    }
  }
  const V: Point[][][] = []
  for (let y = 0; y < rows; y++) {
    V.push([])
    for (let x = 0; x <= cols; x++) {
      const A = C[y][x]
      const B = C[y + 1][x]
      if (x === 0 || x === cols || inside(y * cols + x - 1, y * cols + x)) V[y].push([A, B])
      else {
        const [dx, dy] = dir(A, B)
        V[y].push(edge(A, B, dy, -dx))
      }
    }
  }

  const pieces: Piece[] = []
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const cx = x * w + w / 2
      const cy = y * h + h / 2
      const i = y * cols + x
      const pts: number[] = []
      const sides: number[] = []
      const add = (edge: Point[], reverse: boolean) => {
        sides.push(Math.max(0, pts.length / 2 - 1))
        const e = reverse ? [...edge].reverse() : edge
        for (let k = pts.length ? 1 : 0; k < e.length; k++) pts.push(e[k][0] - cx, e[k][1] - cy)
      }
      add(H[y][x], false)
      add(V[y][x + 1], false)
      add(H[y + 1][x], true)
      add(V[y][x], true)
      sides.push(pts.length / 2 - 1)
      const piece: Piece = { i, col: x, row: y, cx, cy, outline: Float32Array.from(pts), sides }
      if (unit) {
        const inner = [
          y > 0 && inside(i, i - cols)!,
          x < cols - 1 && inside(i, i + 1)!,
          y < rows - 1 && inside(i, i + cols)!,
          x > 0 && inside(i, i - 1)!,
        ]
        if (inner.some(Boolean)) piece.inner = inner
      }
      pieces.push(piece)
    }
  }
  return { w, h, S, pad: S * reachFor(shape), pieces, unit }
}

// For each line of piece p's outline, from one point to the next, which side (0 to 3: top, right,
// bottom, left) it's on, plus 4 when that side is cut (not inside a long piece).
export function sideCodes(p: Pick<Piece, 'sides' | 'inner'>): number[] {
  const out: number[] = []
  for (let s = 0; s < 4; s++) {
    for (let k = p.sides[s]; k < p.sides[s + 1]; k++) out.push(s | (p.inner?.[s] ? 0 : 4))
  }
  // The line from the last point back to the first, which is the same point.
  out.push(3 | 4)
  return out
}

export function outlinePath(outline: ArrayLike<number>): Path2D {
  const p = new Path2D()
  p.moveTo(outline[0], outline[1])
  for (let k = 2; k < outline.length; k += 2) p.lineTo(outline[k], outline[k + 1])
  p.closePath()
  return p
}

// For drawing a cell of a long piece so its cells look like one piece: its outline pushed out a
// little over the sides inside the piece (grow), so the cells overlap instead of leaving a hairline
// between them. pts is its corners as x, y pairs, and code[k] the line from corner k to the next's
// side code (see sideCodes()). Null for a cell that's a piece of its own.
export function longPaths(p: Pick<Piece, 'outline' | 'sides' | 'inner'>, grow: number): LongPaths | null {
  if (!p.inner) return null
  const o = p.outline
  // The corners, as x, y pairs, and for each line from one to the next which side it's on and
  // whether that's a cut side (see sideCodes()).
  const pts = [o[0], o[1]]
  const code: number[] = []
  const to = (x: number, y: number, s: number, c: boolean) => {
    pts.push(x, y)
    code.push(s | (c ? 4 : 0))
  }
  for (let s = 0; s < 4; s++) {
    const a = p.sides[s]
    const b = p.sides[s + 1]
    if (p.inner[s]) {
      // A straight side: from point a to point b, pushed outwards.
      const ax = o[a * 2]
      const ay = o[a * 2 + 1]
      const bx = o[b * 2]
      const by = o[b * 2 + 1]
      const l = Math.hypot(bx - ax, by - ay) || 1
      const nx = (by - ay) / l
      const ny = -(bx - ax) / l
      to(ax + nx * grow, ay + ny * grow, s, false)
      to(bx + nx * grow, by + ny * grow, s, false)
      to(bx, by, s, false)
      continue
    }
    for (let k = a + 1; k <= b; k++) to(o[k * 2], o[k * 2 + 1], s, true)
  }
  return { pts, code }
}

// Room around a module when laying modules out side by side: enough that tabs don't overlap
// and neighbours stay out of snapping range of each other.
export function packExtent({ w, h, pad }: Pick<PuzzleGeometry, 'w' | 'h' | 'pad'>): number {
  return Math.max(w, h) / 2 + pad * 0.7
}

// Lays boxes ({ x0, y0, x1, y1 }) out in a square grid centred on 0, each near where it lies now,
// so neighbours stay neighbours (or in random order, with shuffle, or in the order given, with
// keep): the top boxes fill the first row, left to right, the next ones the second, and so on. A
// grid sorted again stays as it is. Every column is as wide as its widest box and every row as
// tall as its tallest. Returns the new centre of each box. S is the puzzle's piece size (see
// buildPuzzle).
export function pack(boxes: Box[], S: number, shuffle = false, keep = false): Point[] {
  const gap = S * 0.12
  const cols = Math.ceil(Math.sqrt(boxes.length))
  const at = boxes.map((b, k) => ({ k, x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }))
  let order = at.map((o) => o.k)
  if (!keep && !shuffle) {
    at.sort((a, b) => a.y - b.y || a.x - b.x)
    order = []
    for (let n = 0; n < at.length; n += cols) order.push(...at.slice(n, n + cols).sort((a, b) => a.x - b.x).map((o) => o.k))
  }
  if (shuffle)
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
  const rows = Math.ceil(boxes.length / cols)
  const cw = new Array<number>(cols).fill(0)
  const rh = new Array<number>(rows).fill(0)
  order.forEach((k, n) => {
    const b = boxes[k]
    cw[n % cols] = Math.max(cw[n % cols], b.x1 - b.x0)
    rh[(n / cols) | 0] = Math.max(rh[(n / cols) | 0], b.y1 - b.y0)
  })
  const starts = (sizes: number[]) => {
    let at = -(sizes.reduce((a, b) => a + b, 0) + gap * (sizes.length - 1)) / 2
    return sizes.map((v) => {
      const s = at
      at += v + gap
      return s
    })
  }
  const xs = starts(cw)
  const ys = starts(rh)
  const out = new Array<Point>(boxes.length)
  order.forEach((k, n) => {
    const c = n % cols
    const r = (n / cols) | 0
    out[k] = [xs[c] + cw[c] / 2, ys[r] + rh[r] / 2]
  })
  return out
}

// The pieces of a jigsaw, each a list of cells: one cell, or the cells of a long piece.
function piecesOf(room: PuzzleSpec): number[][] {
  const unit = unitsFor(room)
  const n = room.cols * room.rows
  if (!unit) return Array.from({ length: n }, (_, i) => [i])
  const m = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    if (!m.has(unit[i])) m.set(unit[i], [])
    m.get(unit[i])!.push(i)
  }
  return [...m.values()]
}

// Quarter turns: k of them, any whole number, as 0 to 3.
export const mod4 = (k: number) => ((k % 4) + 4) % 4
const COS = [1, 0, -1, 0]
const SIN = [0, 1, 0, -1]
// (x, y) turned k quarter turns clockwise (on the screen, y down).
export function rot(x: number, y: number, k: number): Point {
  k = mod4(k)
  return [x * COS[k] - y * SIN[k], x * SIN[k] + y * COS[k]]
}

// Where cell i sits from cell a in a grid cols wide of cells w by h, when both are turned k quarter
// turns together (as the cells of one group are).
export const gridOffset = (cols: number, w: number, h: number, a: number, i: number, k: number) =>
  rot(((i % cols) - (a % cols)) * w, (((i / cols) | 0) - ((a / cols) | 0)) * h, k)

// The cells next to cell i in a grid of cols by rows: left, right, above and below, those there are.
export function neighbours(i: number, cols: number, rows: number) {
  const c = i % cols
  const out: number[] = []
  if (c > 0) out.push(i - 1)
  if (c < cols - 1) out.push(i + 1)
  if (i >= cols) out.push(i - cols)
  if (i < (rows - 1) * cols) out.push(i + cols)
  return out
}

// Lays the pieces out in shuffled order in the same tight grid as sorting a selection (G) does,
// each with a random quarter-turn rotation. A long piece gets a box as long as it is. A new seed
// gives a new layout of the same pieces.
export function scatter(room: PuzzleSpec, seed = room.seed): PiecePlacement[] {
  const geo = { w: room.width / room.cols, h: room.height / room.rows, S: 0, pad: 0 }
  geo.S = Math.min(geo.w, geo.h)
  geo.pad = geo.S * reachFor(room.shape)
  const r = rng(seed ^ 0x9e3779b9)
  const order = piecesOf(room)
  for (let k = order.length - 1; k > 0; k--) {
    const m = Math.floor(r() * (k + 1))
    ;[order[k], order[m]] = [order[m], order[k]]
  }
  // Every piece gets a box around it, kept in the shuffled order.
  const e = packExtent(geo)
  let at = 0
  const items = order.map((cells) => {
    const k = Math.floor(r() * 4)
    const offs = cells.map((i) => gridOffset(room.cols, room.width / room.cols, room.height / room.rows, cells[0], i, k))
    const xs = offs.map((o) => o[0])
    const ys = offs.map((o) => o[1])
    const x0 = Math.min(...xs) - e
    const x1 = Math.max(...xs) + e
    const box = { x0: at, y0: Math.min(...ys) - e, x1: at + x1 - x0, y1: Math.max(...ys) + e }
    at = box.x1
    return { cells, k, offs, box, mid: [(x0 + x1) / 2, (box.y0 + box.y1) / 2] as Point }
  })
  const spots = pack(items.map((t) => t.box), geo.S, false, true)
  const out = new Array<PiecePlacement>(room.cols * room.rows)
  items.forEach(({ cells, k, offs, mid }, n) => {
    const [x, y] = spots[n]
    cells.forEach((i, c) => {
      out[i] = { i, x: x - mid[0] + offs[c][0], y: y - mid[1] + offs[c][1], r: k, g: cells[0] }
    })
  })
  return out
}

// The jigsaw the warped shapes' sample pieces come from, by shape: its middle piece has two tabs and
// two holes.
const SAMPLE_SEED: Record<string, number> = { classic: 65 }

// SVG path for a single sample piece (used by the shape picker icon).
export function samplePiecePath(shape: string, size = 100): string {
  // Warped shapes show the middle piece of a small jigsaw, crooked corners and all.
  if (WARP[shape]) {
    const geo = buildPuzzle({ cols: 3, rows: 3, width: size * 3, height: size * 3, shape, seed: SAMPLE_SEED[shape] ?? 15 })
    const o = geo.pieces[4].outline
    const pts: string[] = []
    for (let k = 0; k < o.length; k += 2) pts.push(`${(o[k] + size / 2).toFixed(2)} ${(o[k + 1] + size / 2).toFixed(2)}`)
    return 'M' + pts.join('L') + 'Z'
  }
  const profile = profiles[shape] || profiles.classic
  // Every random number the same, a little past the middle, so the tabs sit a little off centre.
  const fixed = () => 0.75
  const e = profile(fixed)
  const pts: string[] = []
  const push = (x: number, y: number) => pts.push(`${x.toFixed(2)} ${y.toFixed(2)}`)
  // top out, right in, bottom out, left in
  for (const [u, v] of e) push(u * size, -v * size)
  for (const [u, v] of e) push(size - v * size, u * size)
  for (const [u, v] of [...e].reverse()) push(u * size, size + v * size)
  for (const [u, v] of [...e].reverse()) push(v * size, u * size)
  return 'M' + pts.join('L') + 'Z'
}
