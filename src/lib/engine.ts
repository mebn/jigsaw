// Imperative canvas engine: rendering (with WebGPU, see gpu.ts), camera, dragging, rotation and snapping.
import { buildPuzzle, gridOffset, mod4, neighbours, outlinePath, pack, packExtent, rot, scatter, unitCells } from './geometry.ts'
import { spriteCorners, spriteFormat } from './sprites.ts'
import type { SpriteFormat } from './sprites.ts'
import { createGpu, PieceInstances, premul, RefInstances, TrayInstances } from './gpu.ts'
import type { Box, PuzzleGeometry, PuzzleSpec } from './geometry.ts'
import type { Gpu, GpuOutline, Rgba } from './gpu.ts'
import { clientId, newId } from './api.ts'
import type { RoomSocket } from './api.ts'
import { TRAY_COLORS, cursorColor, trayColor } from './colors.ts'
import { LIMITS } from '../../shared/protocol.ts'
import { isTyping, overlays } from './overlays.ts'
import { Throttle } from './throttle.ts'
import { store } from './storage.ts'
import { calmMotion } from './motion.ts'
import { newPatches } from './sections.ts'
import type { ClientMessage, PieceMove, RefInput, ServerMessageOf, Spin, TrayInput } from '../../shared/protocol.ts'

// ---- types ------------------------------------------------------------------

// A point or size, [x, y].
type Vec2 = [number, number]
// A screen rectangle, [x0, y0, x1, y1].
type Rect4 = [number, number, number, number]
interface EngineRoom extends PuzzleSpec {
  id: string
}
// A reference image on the table: centre (x, y) and width w in world units, and the part of the
// picture it shows (trim*, fractions of it).
export type Ref = RefInput
// A tray on the table: top left corner (x, y) and size in world units, and the pieces in it, in the
// order they went in.
export type Tray = TrayInput & { color: string; pieces: number[] }
// A tray's name as it shows, if it has one.
export const trayName = (t: Tray) => t.name?.trim() || ''
// The order trays are listed in: numbered ones first, by number, then by name.
export const trayOrder = (a: Tray, b: Tray) => (a.num || 99) - (b.num || 99) || trayName(a).localeCompare(trayName(b))
// A tray's look, changed with setTrayLook().
type TrayLook = Partial<Pick<Tray, 'name' | 'color'>>
// A note as the engine knows it: by its id, at (x, y), its top left corner.
interface NoteData {
  id: string
  x: number
  y: number
}
// A note's box on the table, see NotesApi.get().
interface NoteBox extends NoteData {
  w: number
  h: number
}
// Something moved to (x, y): an image, note or tray.
export interface Spot {
  id: string
  x: number
  y: number
  // A note's tray, when it's moved onto one (see NotesApi.move()).
  tray?: string | null
}
// Set by the notes layer, see Engine.notes.
interface NotesApi {
  get(): NoteBox[]
  // The same with each note's text, who wrote it and when, for the search (see Search.tsx).
  find(): (NoteBox & { text: string; author: string; created: number })[]
  // send: null moves locally only, 'live' also relays, 'save' also stores.
  move(list: Spot[], send: null | 'live' | 'save'): void
  put(note: NoteData): void
  select(ids: Set<string>): void
  mark(colors: Map<string, string>): void
  remove(ids: string[]): void
  edit(id: string): void
  click(id: string): void
  // Each frame: notes stuck to trays follow their tray.
  follow(): void
  // A tray is going; save: this player removed it.
  trayGone(id: string, save: boolean): void
}
// An image, note or tray lifted off the table while it's moved (see raise()): value easing to
// target, 0 down and 1 up; client: the other player moving it, null for this one.
interface ObjLift {
  value: number
  target: number
  client: string | null
}
// An image, note or tray easing to where another player moved it (see glideTo()), as their pieces
// do: where it's drawn now (v) and where it's going (to), each x, y, then w (images, trays) and h
// (trays).
interface ObjGlide {
  kind: ObjKind
  id: string
  v: number[]
  to: number[]
}
// The camera: the world point in the middle of the view, and the zoom (screen px per world unit).
interface Cam {
  x: number
  y: number
  z: number
}
// A camera with the view's size, in CSS pixels.
export interface View extends Cam {
  w: number
  h: number
}
// How the screen is cut into panes for split screen: 1, not at all; 2, in halves side by side; 3,
// a half on the left and two quarters on the right; 4, in quarters. Each pane's [x0, y0, x1, y1] as
// fractions of the screen, in the order they're numbered; the halves are moved to where the player
// dragged the lines between panes (see cutX).
type SplitLayout = 1 | 2 | 3 | 4
const PANE_LAYOUTS: Record<SplitLayout, [number, number, number, number][]> = {
  1: [[0, 0, 1, 1]],
  2: [[0, 0, 0.5, 1], [0.5, 0, 1, 1]],
  3: [[0, 0, 0.5, 1], [0.5, 0, 1, 0.5], [0.5, 0.5, 1, 1]],
  4: [[0, 0, 0.5, 0.5], [0.5, 0, 1, 0.5], [0, 0.5, 0.5, 1], [0.5, 0.5, 1, 1]],
}
// A pane on the canvas, in CSS pixels and (dx, dy, dw, dh) device pixels.
interface PaneRect {
  x: number
  y: number
  w: number
  h: number
  dx: number
  dy: number
  dw: number
  dh: number
}
// Called with the camera and view size whenever the view changes, see addView().
type ViewFn = (cam: Cam, pane: PaneRect, index: number) => void
interface CamAnim {
  from: Cam
  to: Cam
  t0: number
  ms: number
  zoom?: boolean
  // Leaving for the jigsaws page (see zoomAway()): the camera isn't kept in bounds or saved after.
  away?: boolean
  // The pane whose camera moves, see split.
  pane: number
}
// The colours the engine draws with, from the page's theme.
interface EngineColors {
  bg: string
  card?: string
  edge?: string
  muted?: string
  dot: string
  shadow: string
  line?: string
  sel: string
}
// What undo and redo can do, see onHistory.
interface HistoryState {
  undo: boolean
  redo: boolean
}
// Pieces just joined, see onSnap.
interface SnapEvent {
  seams: number
  local: boolean
}
// What a context menu is opened on.
export type MenuKind = 'piece' | 'ref' | 'tray' | 'note'
// A context menu to open at (sx, sy) on the canvas: on piece i, or the image, tray or note id.
interface MenuOpen {
  kind: MenuKind
  id?: string
  i?: number
  sx: number
  sy: number
  rename?: boolean
}
// A piece turning in place on the table: around (cx, cy), or around itself (self), by a (radians)
// still to go.
export type Turn = { self: true; a: number } | { self?: false; cx: number; cy: number; a: number }

// Messages from other pages that the engine handles itself, see connect().
type RemoteMessage = ServerMessageOf<'grab' | 'live' | 'sway' | 'moves' | 'marks' | 'cursor' | 'ink' | 'gone'>

interface EngineOptions {
  room: EngineRoom
  image: HTMLImageElement
  pieces: PieceMove[]
  refs?: Ref[]
  trays?: TrayInput[]
  overlay?: HTMLCanvasElement | null
  user: string | null
  userName?: string | null
  nameOf?: (id: string) => string
  guard?: () => boolean
  tooltip?: HTMLElement | null
  onComplete?: (done: boolean) => void
  onSnap?: (e: SnapEvent) => void
  onMenu?: (sx: number, sy: number, kind: MenuKind, id: string | undefined, opts: { rename: boolean }) => void
  onHistory?: (h: HistoryState) => void
}

// Pieces this player is carrying, see startDrag().
export interface Drag {
  ids: number[]
  set: Set<number>
  pointer: number
  tray: boolean
  touch: boolean
  sx: number
  sy: number
  px: number
  py: number
  ox: number[]
  oy: number[]
  r0: number[]
  k: number
  angle: number
  cx: Float64Array
  cy: Float64Array
  sa: Float64Array
  tx: Float64Array
  ty: Float64Array
  spinning: boolean
  sx0: number
  sy0: number
  moved: boolean
  piece?: number
  // The middle of the carried pieces from the pointer, before any turn (world units), see swing().
  mx: number
  my: number
}
// How what another player holds swings (see remoteSway()): the angle shown, easing to the one they
// sent (ta), around their pointer as sent (px, py) and eased like their pieces and trays (ex, ey), and
// what swings: the pieces they carry, and images, notes and trays (see objKey()).
interface RemoteSway {
  a: number
  ta: number
  px: number
  py: number
  ex: number
  ey: number
  pieces: boolean
  objs: Set<string>
}
// What this player holds swinging from the pointer, see swing(): the pointer and whether it still
// holds them (after letting go, what's left of the swing settles), the angle (radians, around the
// pivot) and its speed, the pointer's smoothed speed (screen px/s) and where it was last frame, the
// pivot (the pointer, in world units), the middle of what's carried besides pieces from the pivot and
// its area (world units), and the images, notes and trays swinging (see objKey()).
interface Hand {
  pointer: number
  held: boolean
  a: number
  v: number
  vx: number
  vy: number
  ax: number
  ay: number
  lx: number
  ly: number
  px: number
  py: number
  mx: number
  my: number
  area: number
  objs: Set<string>
}
// Pieces lifted off the table (carried, or landing), see liftPoses().
interface Lift {
  ids: number[]
  set: Set<number>
  value: number
  target: number
  px: number
  py: number
  angle: number
  cx?: number
  cy?: number
  // The pieces ride in a moved tray, so the tray is lifted rather than them.
  tray?: boolean
}
// Another player's drag in progress.
interface RemoteDrag {
  ids: number[]
  ox: number[]
  oy: number[]
  r0: number[]
  k?: number
}
// Pieces another player carries, lifted with a shadow like ours.
interface RemoteLift {
  ids: number[]
  value: number
  target: number
  tray: boolean
}
// Another player's pointer, easing from (x, y) to (tx, ty), and the selection box they drag out.
interface Cursor {
  x: number
  y: number
  tx: number
  ty: number
  name: string
  color: string
  t: number
  // The selection box they're dragging out, as drawn ([x0, y0, x1, y1], world units), easing with the
  // pointer to the one they sent (tbox), so it grows as smoothly as the pointer moves.
  box: number[] | null
  tbox: number[] | null
}
// What another player has selected or hovers over.
interface Marks {
  sel: number[]
  hl: number[]
  refs: string[]
  notes: string[]
  tray: string | null
}
// Images, notes and trays riding along with a drag, see grabSelection() and startTrayDrag().
interface Carry {
  pointer: number
  wx: number
  wy: number
  sx0: number
  sy0: number
  moved: boolean
  note: string | null
  // A note carried on its own, which sticks to a tray it's dropped on.
  alone?: boolean
  refs: Spot[]
  notes: Spot[]
  trays: Spot[]
  lift?: { wx: number; wy: number; sx: number; sy: number } | null
  at?: Vec2
}
// A stroke drawn in draw mode, by this player or another: its points (x, y, x, y, ... in world units),
// colour, and when it was finished (ms, 0 while still being drawn), after which it fades away.
interface Stroke {
  pts: number[]
  color: string
  done: number
  // When it last grew, so one whose end never arrives (the player left) fades all the same.
  t: number
}
// This player's stroke being drawn: its key in strokes, the pointer, and the points not sent yet.
interface Inking {
  id: string
  pointer: number
  // Points not sent yet, and whether the stroke is finished.
  unsent: number[]
  end?: boolean
}

// The selection box being dragged out.
interface Marquee {
  pointer: number
  wx0: number
  wy0: number
  sx0: number
  sy0: number
  sx: number
  sy: number
  base: Set<number>
  baseRefs: Set<string>
  baseNotes: Set<string>
  // The tray it was started in, whose pieces are all it selects.
  tray: string | null
}
// Images, notes and trays carried with a finger, without pieces: they ride above it like held
// pieces (TOUCH_LIFT), easing up (value 0 to 1) once they start moving. Where the finger is (sx, sy).
interface FingerUp {
  pointer: number
  sx: number
  sy: number
  value: number
}
interface Pan {
  pointer: number
  sx: number
  sy: number
  menu?: MenuOpen | null
  // A touch press on something not selected: what a tap (no move) does, and where the press was.
  tap?: { run: () => void; sx: number; sy: number } | null
}
// An image under a point, see refHit(): its body (move) or a resize handle on corner (cx, cy).
interface RefHit {
  ref: Ref
  mode: 'move' | 'resize'
  cx?: number
  cy?: number
}
// A tray under a point, see trayPart(): its floor, which acts like the table, its border (edge), which
// moves it, or corner (cx, cy), which resizes it. out: just outside it, on the edge all the same.
interface TrayHit {
  tray: Tray
  part: 'floor' | 'edge' | 'corner'
  cx?: number
  cy?: number
  out?: boolean
}
// A tray being resized from corner (cx, cy), which is (dx, dy) from the pointer (world units).
interface TraySize {
  id: string
  pointer: number
  cx: number
  cy: number
  dx: number
  dy: number
  moved: boolean
}
// Focus mode: one tray fills a pane and the rest is dimmed (value 0 to 1), until it's left (on: false),
// when the camera goes back to where it was.
interface Focus {
  id: string
  pane: number
  back: Cam
  on: boolean
  value: number
}
interface RefDrag {
  ref: Ref
  pointer: number
  mode: 'move' | 'resize'
  dx: number
  dy: number
  ax: number
  ay: number
  sx: number
  sy: number
  moved?: boolean
  ox?: number
  oy?: number
}
interface RefShift {
  rh: RefHit
  pointer: number
  sx0: number
  sy0: number
}
interface RefFade {
  ref: Ref
  pointer: number
  sx0: number
  op0: number
  moved: boolean
}
// Trimming an image: its id, and the box being dragged over it.
export interface Trim {
  id: string
  box: { pointer: number; sx0: number; sy0: number; sx: number; sy: number } | null
}
// A highlighted (hovered) piece, with the name of who connected it.
interface Highlight {
  key: string
  ids: number[]
  text: string
}
export interface Tip {
  text: string
  sx: number
  sy: number
}
// A burst where pieces join, at (x, y) in world units.
interface Pop {
  x: number
  y: number
  t0: number
  a: number
}
// What a tray's or image's buttons look like while they fade in: opacity a, scale s.
interface ButtonLook {
  a: number
  s: number
}
// The trays that got pieces put in them (into) or taken out (left), see placeInTrays().
interface TrayChange {
  into?: Tray | null
  left?: Tray[]
}

// ---- undo history ---------------------------------------------------------------

// Undo restores the layout. First-connection credit stays with the piece.
interface Look {
  x: number
  y: number
  r: number
  g: number
  t: string | null
}
// A piece's change: before (b) and after (a).
interface PieceChange {
  i: number
  b: Look
  a: Look
}
type ObjKind = 'ref' | 'tray' | 'note'
// How images, notes and trays are told apart in one list: by kind and id, as 'tray:abc'.
const objKey = (kind: ObjKind, id: string) => `${kind}:${id}`
// An image, tray or note as undo remembers it.
type ObjSnap = Ref | Tray | TrayInput | NoteData
// An image's, tray's or note's change: before (b) and after (a), null when it isn't there.
interface ObjChange {
  kind: ObjKind
  id: string
  b: ObjSnap | null
  a: ObjSnap | null
}
// What is selected: pieces, images and notes.
interface SelSnap {
  p: Set<number>
  r: Set<string>
  n: Set<string>
}
// One step to undo: moves of pieces and changes to images, trays and notes, or a selection.
interface MoveStep {
  items: PieceChange[]
  objs: ObjChange[]
  t: number
  sel?: undefined
  press?: undefined
}
interface SelStep {
  sel: { b: SelSnap; a: SelSnap }
  press: number | null
}
type HistoryStep = MoveStep | SelStep
interface Pending {
  items: PieceChange[]
  objs: ObjChange[]
  press: number | null
}
// What every piece looked like at the last move, see Engine.sh.
interface PieceSnapshot {
  x: Float64Array
  y: Float64Array
  r: Int8Array
  g: Int32Array
}
// The engine's event handlers, see bind().
interface Handlers {
  down: (e: PointerEvent) => void
  move: (e: PointerEvent) => void
  up: (e: PointerEvent) => void
  wheel: (e: WheelEvent) => void
  key: (e: KeyboardEvent) => void
  keyup: (e: KeyboardEvent) => void
  stopPan: () => void
  leave: () => void
  track: (e: PointerEvent) => void
  gone: () => void
  menu: (e: MouseEvent) => void
  nodrag: (e: DragEvent) => void
  moved: () => void
  scrolled: (e: Event) => void
}
// What pointer events the engine reads; React's events have them too.
type PointerLike = { pointerId: number; clientX: number; clientY: number; pointerType?: string }
// Chrome and Safari still report this, see onWheel().
type LegacyWheelEvent = WheelEvent & { wheelDeltaY?: number }

const Q = Math.PI / 2
const ease = (dt: number, ms: number) => 1 - Math.exp(-dt / ms)
// Where the world point (x, y) shows in a view of vw by vh seen through cam, in its screen px.
const project = (cam: Cam, vw: number, vh: number, x: number, y: number): Vec2 => [(x - cam.x) * cam.z + vw / 2, (y - cam.y) * cam.z + vh / 2]
const r2 = (v: number) => Math.round(v * 100) / 100
const r3 = (v: number) => Math.round(v * 1000) / 1000
// Live drag updates are throttled to this interval (ms): every pointer move of a 60 Hz screen.
const LIVE_MS = 16
// The burst where two pieces join: how long it lasts, after waiting for the pieces to land.
const POP_MS = 520
const POP_DELAY = 80
const MAX_POPS = 12
// Pieces held with a finger ride this far (screen px) above it, so the finger doesn't hide them.
const TOUCH_LIFT = 72
// What's carried swings around the pointer like something pinned there (see swing()): pushed round
// by the pointer speeding up and slowing down (KICK, smoothed over ACC_MS ms so uneven pointer events
// don't make it jitter) and by the air it moves through (DRAG, 1/s), pulled straight again by a spring
// (K, 1/s²) and slowed nearly to a stop (DAMP, 1/s), so it settles without wobbling, and never pushed
// past MAX (radians).
const SWAY_KICK = 0.2
const SWAY_DRAG = 0.9
const SWAY_K = 70
const SWAY_DAMP = 18
const SWAY_MAX = 0.15
const SWAY_ACC_MS = 60
// The size of an empty tray, in piece sizes.
const TRAY_W = 8
const TRAY_H = 6
// How far from a tray's border (screen px) a press takes hold of it: inside, outside, and along it from
// a corner. With a finger, further.
const TRAY_GRIP = { mouse: { inner: 8, outer: 5, corner: 16 }, touch: { inner: 18, outer: 12, corner: 28 } }
// Two presses on a tray within this long (ms) are a double click.
const DOUBLE_MS = 400
// How long (ms) the rest of the table takes to dim around a tray in focus.
const DIM_MS = 220
// How long (ms) what was connected while the player was away glows, fading in and out over GLOW_FADE,
// and how long its colours take to go round.
const GLOW_MS = 12000
const GLOW_FADE = 600
const GLOW_TURN = 5000
// How far the table reaches from the middle of the pieces, in multiples of the jigsaw's size (see bounds).
const TABLE = 10
// How far a press may move and still count as a click.
const CLICK_PX = 5
// Groups are checked for pieces out of line (see repair()) this long (ms) after they change, and
// again as long as some of their pieces are still moving.
const CHECK_MS = 400
// How far a piece in a group may be from where the grid puts it and still count as in line, as a part
// of the piece size: well below what shows, well above the rounding (about 0.01) that older pages
// left in saved positions.
const LINE_TOL = 0.005
// How far (screen px) an alt drag on an image goes from faintest to solid.
const REF_FADE_PX = 300
// How long (ms) tray and image buttons take to fade in or out.
const BTN_MS = 140
// Screen-space size of reference image handles.
const HANDLE = 7
// How far a tray's or image's buttons stand out over its top edge, as a part of their size, like a note's.
const BTN_OUT = 0.44
// A button of size tag on the top right corner (x, y) of something, standing out over its edges.
const cornerButton = (x: number, y: number, tag: number): Rect4 => [x - tag * (1 - BTN_OUT), y - tag * BTN_OUT, x + tag * BTN_OUT, y + tag * (1 - BTN_OUT)]
// Strokes in draw mode stay this long once finished (ms), then fade out over INK_FADE; one that
// stops growing without being finished (its player left) counts as finished after INK_STALE.
const INK_HOLD = 1000
const INK_FADE = 300
const INK_STALE = 4000
// Points closer than this to the last one (screen pixels) are skipped.
const INK_STEP = 2

// Cursor updates are throttled to this interval (ms); idle cursors vanish after CURSOR_IDLE.
const CURSOR_MS = 33
// How many moves of each player can be undone.
const HISTORY = 100
// Images, trays and notes as undo remembers them: plain copies. Two are the same when every field matches
// (a tray's pieces are left out, they are tracked with the pieces).
const snapObj = <T extends { id: string; pieces?: number[] }>(o: T | null): T | null => (o ? { ...o, pieces: o.pieces ? o.pieces.slice() : undefined } : null)
const sameObj = (a: object | null, b: object | null) =>
  !a || !b
    ? !a && !b
    : Object.keys(b).every((k) => k === 'pieces' || (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]) &&
      Object.keys(a).every((k) => k === 'pieces' || (b as Record<string, unknown>)[k] === (a as Record<string, unknown>)[k])
const snapSel = (e: Pick<Engine, 'sel' | 'selRefs' | 'selNotes'>): SelSnap => ({ p: new Set(e.sel), r: new Set(e.selRefs), n: new Set(e.selNotes) })
const sameSet = <T>(a: Set<T>, b: Set<T>) => a.size === b.size && [...a].every((v) => b.has(v))
const sameSel = (a: SelSnap, b: SelSnap) => sameSet(a.p, b.p) && sameSet(a.r, b.r) && sameSet(a.n, b.n)
// As much of text as fits in width pixels in ctx's font, ending in "…" when cut short; '' if none does.
const fitText = (ctx: CanvasRenderingContext2D, text: string, width: number) => {
  if (ctx.measureText(text).width <= width) return text
  let lo = 0
  let hi = text.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (ctx.measureText(text.slice(0, mid).trimEnd() + '…').width <= width) lo = mid
    else hi = mid - 1
  }
  return lo ? text.slice(0, lo).trimEnd() + '…' : ''
}
const sameLook = (a: Look, b: Look) => a.x === b.x && a.y === b.y && a.r === b.r && a.g === b.g && a.t === b.t
const CURSOR_IDLE = 20000
// Our selection and hover go out at most this often (ms); the most outlines drawn for other players.
const MARKS_MS = 100
const MAX_OUTLINES = 8
// Canvases are never drawn finer than this many pixels per CSS pixel.
const MAX_DPR = 2
const makeCanvas = (w: number, h: number) => {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}
// A CSS colour as [r, g, b, a], each 0 to 1, read back from a canvas so any colour the browser
// knows works.
const colors = new Map<string, Rgba>()
let colorCtx: CanvasRenderingContext2D | null = null
const rgba = (css: string): Rgba => {
  let c = colors.get(css)
  if (!c) {
    colorCtx ??= makeCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
    colorCtx.clearRect(0, 0, 1, 1)
    colorCtx.fillStyle = '#000'
    colorCtx.fillStyle = css
    colorCtx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data
    colors.set(css, (c = [r / 255, g / 255, b / 255, a / 255]))
  }
  return c
}
// Arrow keys and WASD move the camera, at this many screen pixels per second, speeding up the
// longer they are held: up to PAN_BOOST times as fast after PAN_RAMP ms. Holding a piece, tray,
// image or note within EDGE_PX of the view's edge moves it the same way.
const PAN_SPEED = 900
const EDGE_PX = 40
const PAN_BOOST = 3.5
const PAN_RAMP = 1000
// How quickly (ms) the camera gets up to speed when a key is pressed, and coasts to a stop after.
const PAN_EASE = 90
const PAN_KEYS: Record<string, Vec2> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  a: [-1, 0],
  d: [1, 0],
  w: [0, -1],
  s: [0, 1],
}
export class Engine {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  gpuEl: HTMLCanvasElement
  gpuTop: HTMLCanvasElement
  // Set once the GPU is started, see startGpu().
  gpu: Gpu | null
  hitCtx: CanvasRenderingContext2D
  overlay: HTMLCanvasElement | null | undefined
  octx: CanvasRenderingContext2D | null | undefined
  room: EngineRoom
  image: HTMLImageElement
  user: string | null
  userName: string | null | undefined
  nameOf: (id: string) => string
  guard: (() => boolean) | undefined
  tooltip: HTMLElement | null | undefined
  // The room's socket, once connect() is given it.
  sock: RoomSocket | null
  onSnap: ((e: SnapEvent) => void) | undefined
  onMenu: EngineOptions['onMenu']
  onHistory: ((h: HistoryState) => void) | undefined
  onComplete: EngineOptions['onComplete']
  views: Set<ViewFn>
  viewsVer: number
  viewFn?: number
  geo: PuzzleGeometry
  n: number
  unit: Int32Array | null
  longs: Map<number, number[]>
  // Each piece's outline for hit(), made the first time it's needed.
  paths: (Path2D | undefined)[]
  x: Float64Array
  y: Float64Array
  r: Int8Array
  g: Int32Array
  by: (string | null)[]
  tray: (string | null)[]
  trayAt: Float64Array
  trayChanged: Set<number>
  turns: Map<number, Turn>
  hl: Highlight | null
  sel: Set<number>
  selRefs: Set<string>
  selNotes: Set<string>
  notes: NotesApi | null
  carry: Carry | null
  hand: Hand | null = null
  // Other players' swings, by client (see remoteSway()).
  rsway = new Map<string, RemoteSway>()
  // The angle last sent to the others (see sendSway()).
  swaySent = 0
  // The pivot (screen px) and angle the overlay is turned by for what's drawn now, see tiltFor().
  tilt: [number, number, number] | null = null
  marquee: Marquee | null
  remote: Map<string, RemoteDrag>
  cursors: Map<string, Cursor>
  marks: Map<string, Marks>
  players: Map<string, string>
  rlift: Map<string, RemoteLift>
  lifts: Map<string, ObjLift>
  glides: Map<string, ObjGlide>
  order: number[]
  radius: number
  sprite: SpriteFormat
  refs: Ref[]
  refSel: string | null
  refDrag: RefDrag | null
  refShift: RefShift | null
  refFade: RefFade | null
  hovered: string | null
  menuFor: string | null
  btnShow: Map<string, number>
  btnT: number
  trays: Tray[]
  traySel: string | null
  trayNames?: Map<string, { rect: Rect4; text: string }>
  // Where each tray's number and name are in the active pane, which move it like its border.
  trayTags?: Map<string, Rect4>
  traySize: TraySize | null = null
  // The last press on a tray, for noticing a double click.
  trayPress: { id: string; sx: number; sy: number; t: number } | null = null
  focus: Focus | null = null
  focusT = 0
  hist: { undo: HistoryStep[]; redo: HistoryStep[] }
  sh: PieceSnapshot
  shTray!: Map<number, string>
  objSh: { [K in ObjKind]: Map<string, ObjSnap> }
  pend: Pending | null
  inPress: boolean
  pressId: number
  replaying?: boolean
  noSelHistory?: boolean
  refAspect: number
  bounds: Box
  dpr: number
  vw: number
  vh: number
  cam: Cam
  // Split screen: the table shown two to four times (panes, see PANE_LAYOUTS), each with a camera of
  // its own, so pieces can be carried from one part of the table to another far away. The pane the
  // pointer is over is the active one: this.cam is its camera, this.vw and this.vh its size and
  // (this.ox, this.oy) its top left corner on the canvas (CSS pixels), and screen positions (sx, sy)
  // are within it. cams holds every pane's camera (the active one's as of the last switch, see
  // usePane()). A carried piece follows the pointer across. kept: the other panes' cameras by pane
  // number as they were when last shown, so they come back when split screen is turned on again or
  // the layout changes.
  layout: SplitLayout
  // Where the panes meet, as fractions of the canvas: the line down at cutX, the line across at
  // cutY (see setCut()). PANE_LAYOUTS' halves are cut there.
  cutX = 0.5
  cutY = 0.5
  panes: PaneRect[]
  pane: number
  cams: Cam[]
  kept: Cam[]
  ox: number
  oy: number
  // The active pane's size in device pixels.
  pw: number
  ph: number
  camAnim: CamAnim | null
  drag: Drag | null
  lift: Lift | null
  fingerUp: FingerUp | null
  pan: Pan | null
  pinch?: { d: number; m: number[] } | null
  trim?: Trim | null
  pointers: Map<number, Vec2>
  touches: Set<number>
  panKeys: Set<string>
  panSince: number
  panV?: number[]
  // Draw mode: the left button (and a finger) draws strokes that fade away, seen by everyone.
  drawMode: boolean
  strokes: Map<string, Stroke>
  ink: Inking | null
  // The stroke being sent: this one, or the last one until its end is sent.
  inkOut: Inking | null = null
  // What goes to the others while something goes on, each at most so often (see Throttle).
  out = {
    carry: new Throttle(LIVE_MS, () => this.sendCarry()),
    marks: new Throttle(MARKS_MS, () => this.sendMarks()),
    cursor: new Throttle(CURSOR_MS, () => this.sendCursor()),
    live: new Throttle(LIVE_MS, () => this.sendLive()),
    ref: new Throttle(LIVE_MS, () => this.sendRefLive()),
    tray: new Throttle(LIVE_MS, () => this.sendTrayLive()),
    ink: new Throttle(LIVE_MS, () => this.sendInk()),
    sway: new Throttle(LIVE_MS, () => this.sendSway()),
  }
  held: Map<number, number>
  moving: Map<number, Vec2>
  toCheck: Set<number>
  checkTimer: number
  pops: Pop[]
  // Patches connected since the last visit, glowing for a while: how long is left (ms), and how long
  // they've shown. See showConnections().
  recentJoins?: { patches: { cells: number[]; path: Path2D; cx: number; cy: number }[]; left: number; age: number }
  colors: EngineColors
  last: number
  done: boolean
  ready: Promise<void>
  // Per frame: the pieces' instances (in trays, lifted, then the outlined ones again), trays and images.
  gPieces = new PieceInstances()
  // The pieces lying still on the table, in world units, made again only when they change (see
  // prepFrame()), and a count of the times they were.
  gStill = new PieceInstances()
  stillVer = 0
  // What the next frame draws afresh (see invalidate()): the table on the GPU, and where the pieces
  // lying still are. Otherwise only the 2D layers on top are drawn again.
  sceneDirty = true
  posesDirty = true
  // Each pane's camera and place as last drawn (see viewsMoved()).
  drawnViews: number[] = []
  // Each group's pieces, by group id (see regroup()).
  gm = new Map<number, Set<number>>()
  // A frame's work shared by its panes, see prepFrame().
  fr = {
    x: new Float64Array(0),
    y: new Float64Array(0),
    a: new Float64Array(0),
    lifted: new Uint8Array(0),
    trayed: new Int32Array(0),
    up: new Int32Array(0),
    nTrayed: 0,
    nUp: 0,
    markedTrays: new Map<string, string>(),
    markedRefs: new Map<string, string>(),
    // Where each carried piece was drawn this frame (see drawGpu()): x, y, angle and scale, for the
    // pieces whose stamp is this frame's.
    dx: new Float64Array(0),
    dy: new Float64Array(0),
    da: new Float64Array(0),
    ds: new Float64Array(0),
    dstamp: new Float64Array(0),
    // Marks pieces as in a list being made (see prepFrame() and drawGpu()), by stamp.
    tag: new Float64Array(0),
    stamp: 0,
  }
  gTrays = new TrayInstances()
  gRefs = new RefInstances()
  // Where poseInto() put the last piece.
  qx!: number
  qy!: number
  qa!: number
  raf!: number
  h!: Handlers
  host!: HTMLElement | null
  ro!: ResizeObserver
  // The canvas's place in the window, see rect.
  rectAt!: DOMRect
  rectStale = false
  dirty?: boolean
  pointerAt!: Vec2 | null
  shift?: boolean
  alt?: boolean
  away?: boolean
  trackpadUntil?: number
  cursorsDrawn?: boolean
  camTimer?: number
  idleTimer?: number
  fitTimer?: number

  constructor(canvas: HTMLCanvasElement, { room, image, pieces, refs, trays, overlay, user, userName, nameOf, guard, tooltip, onComplete, onSnap, onMenu, onHistory }: EngineOptions) {
    this.canvas = canvas
    // The table is drawn with WebGPU on a canvas stacked under the board (see startGpu() and
    // drawGpu()), the whole of it every frame. The board canvas only holds the small things on
    // top, drawn in 2D: image handles, the bursts where pieces join and the selection box.
    this.ctx = canvas.getContext('2d')!
    this.gpuEl = document.createElement('canvas')
    this.gpuEl.className = 'gpu'
    // Under the notes: the trays and what lies in them, the pieces being carried and the outlines.
    this.gpuTop = document.createElement('canvas')
    this.gpuTop.className = 'gpu top'
    this.gpu = null
    // The camera the board was last drawn for.
    this.hitCtx = makeCanvas(1, 1).getContext('2d')!
    // Other players' cursors go on a separate canvas stacked above the notes.
    this.overlay = overlay
    this.octx = overlay?.getContext('2d')
    this.room = room
    this.image = image
    // This player's id (stored on what they do) and name (shown on their cursor).
    this.user = user
    this.userName = userName
    // Looks up a player's name by id, for the tooltips.
    this.nameOf = nameOf || ((id) => id)
    // Called before any action that needs a player name; returns false to block it.
    this.guard = guard
    this.tooltip = tooltip
    this.sock = null
    // Pieces just connected, by this player (local) or another: onSnap({ seams, local }).
    this.onSnap = onSnap
    // A right click on a piece, image, tray or note, without dragging: onMenu(sx, sy, kind, id, { rename }).
    // It is selected. rename: R on a tray, to start in its name field.
    this.onMenu = onMenu
    // Undo and redo, for this player's own moves: onHistory({ undo, redo }) says what is available.
    this.onHistory = onHistory
    this.onComplete = onComplete
    // Called for every pane whenever the view changes, see addView().
    this.views = new Set()
    this.viewsVer = 0

    this.geo = buildPuzzle(room)
    const n = (this.n = room.cols * room.rows)
    // Long pieces: per cell, the cell its piece starts at (null if every cell is its own piece), and
    // the cells of each long piece by that first cell. The cells of a long piece are joined from the
    // start and act as one piece.
    this.unit = this.geo.unit
    this.longs = unitCells(this.unit)
    this.paths = new Array(n)
    this.x = new Float64Array(n)
    this.y = new Float64Array(n)
    this.r = new Int8Array(n)
    this.g = new Int32Array(n)
    this.by = new Array(n).fill(null)
    // The tray each piece is in (its id, null: none), saved with its moves, and when it went in (ms),
    // the order a tray sorts in. A tray's pieces list is made from these, see syncTrays(). An id no
    // tray has (deleted, or not heard of yet) counts as none.
    this.tray = new Array(n).fill(null)
    this.trayAt = new Float64Array(n)
    // Pieces whose tray this player changed, sent with the next commit().
    this.trayChanged = new Set()
    // Pieces turned in place on the table, still animating: i -> { cx, cy, a } (a in radians, decays to
    // 0), one object shared by all the pieces of a module.
    this.turns = new Map()
    this.hl = null
    // Selected pieces (always whole groups), reference images and notes, by id.
    this.sel = new Set()
    this.selRefs = new Set()
    this.selNotes = new Set()
    // Set by the notes layer, see NotesApi.
    this.notes = null
    // Images, notes and trays riding along with a drag: { pointer, wx, wy, sx0, sy0, moved, note, refs,
    // notes, trays }. A moved tray also has lift: the pieces in it, picked up once the pointer moves.
    this.carry = null
    this.marquee = null
    // Other players' drags in progress: client -> { ids, ox, oy, r0 }.
    this.remote = new Map()
    // Other players' pointers: client -> { x, y, tx, ty, name, color, t }.
    this.cursors = new Map()
    // What other players have selected or hover over: client -> { sel, hl } (piece ids), outlined in
    // their cursor colour. Ours go out the same way, throttled, see sendMarks().
    this.marks = new Map()
    // The player on each other client, as their cursor and marks say, so a player keeps one colour.
    this.players = new Map()
    // Pieces other players carry are lifted with a shadow like ours: client -> { ids, value, target }.
    this.rlift = new Map()
    for (const p of pieces) {
      this.x[p.i] = p.x
      this.y[p.i] = p.y
      this.r[p.i] = p.r
      this.g[p.i] = p.g
      this.by[p.i] = p.by || null
      this.tray[p.i] = p.t || null
      this.trayAt[p.i] = p.ta || 0
    }
    this.indexGroups()
    this.order = Array.from({ length: n }, (_, i) => i)
    if (this.gm.size > 1 && this.gm.size < n) {
      this.order.sort((a, b) => this.gm.get(this.g[b])!.size - this.gm.get(this.g[a])!.size)
    }

    this.sprite = spriteFormat(this.geo, n)
    const { w, h } = this.geo
    this.radius = Math.hypot(w / 2 + this.sprite.margin, h / 2 + this.sprite.margin)
    // Reference images, shared by the room: { id, x, y, w, author } in world units (centre and width).
    this.refs = (refs || []).filter((r) => isFinite(r.x) && isFinite(r.y) && r.w > 0)
    this.refSel = null
    this.refDrag = null
    // A shift press on an image, until it turns out to be a click or a resize: { rh, pointer, sx0, sy0 }.
    this.refShift = null
    // An alt drag on an image, changing its opacity: { ref, pointer, sx0, op0, moved }.
    this.refFade = null
    // Tray and image buttons show only while the pointer is over their tray or image: hovered is that
    // one ('tray:<id>' or 'ref:<id>'), btnShow how far each one's buttons have faded in (0 to 1).
    this.hovered = null
    // The tray or image whose right click menu is open, the same way: its buttons stay shown.
    this.menuFor = null
    this.btnShow = new Map()
    this.btnT = 0

    // Trays, shared by the room: { id, x, y, w, h, color, pieces, author } in world units, x and y
    // being the top left corner. pieces lists the pieces in it (from this.tray). It keeps the size it's
    // given, growing when pieces stick out of it. The last one is on top. One can be selected: space and G then work on its pieces,
    // Delete removes it.
    this.trays = (trays || [])
      .filter((t) => isFinite(t.x) && isFinite(t.y) && t.w > 0 && t.h > 0)
      .map((t) => ({ ...t, color: t.color || '', auto: !!t.auto, pieces: [] }))
    this.syncTrays()
    this.traySel = null
    this.hist = { undo: [], redo: [] }
    // What every piece looked like at the last move, by anyone, so each move knows what it changed.
    this.sh = { x: this.x.slice(), y: this.y.slice(), r: this.r.slice(), g: this.g.slice() }
    this.shTray = new Map()
    this.trackTrays()
    // Images, notes and trays lifted while they're moved, by this player or another, and those another
    // player moved easing into place, by objKey() (see raise() and glideTo()).
    this.lifts = new Map()
    this.glides = new Map()
    // Images, trays and notes as they were at the last change, by anyone, by id.
    this.objSh = { ref: new Map(), tray: new Map(), note: new Map() }
    this.resetSeen('ref', this.refs)
    this.resetSeen('tray', this.trays)
    this.pend = null
    this.inPress = false
    this.pressId = 0
    this.refAspect = image.naturalHeight / image.naturalWidth

    const b = this.bbox(this.order)
    const ext = Math.max(b.x1 - b.x0, b.y1 - b.y0, room.width, room.height) * TABLE
    const mx = (b.x0 + b.x1) / 2
    const my = (b.y0 + b.y1) / 2
    this.bounds = { x0: mx - ext, y0: my - ext, x1: mx + ext, y1: my + ext }

    this.dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1)
    this.vw = 1
    this.vh = 1
    this.cam = { x: mx, y: my, z: 1 }
    this.layout = 1
    this.panes = [{ x: 0, y: 0, w: 1, h: 1, dx: 0, dy: 0, dw: 1, dh: 1 }]
    this.pane = 0
    this.cams = [this.cam]
    this.kept = []
    this.ox = 0
    this.oy = 0
    this.pw = 1
    this.ph = 1
    this.camAnim = null
    this.drag = null
    this.lift = null
    this.fingerUp = null
    this.pan = null
    this.pointers = new Map()
    this.touches = new Set()
    this.panKeys = new Set()
    // When the pan keys were first pressed, for speeding up while held.
    this.panSince = 0
    this.drawMode = false
    // Strokes by '<client>:<id>' ('me:<id>' for this player's).
    this.strokes = new Map()
    this.ink = null
    this.held = new Map()
    this.moving = new Map()
    // Groups waiting to be checked for pieces out of line, see checkGroups().
    this.toCheck = new Set()
    this.checkTimer = 0
    // Bursts where pieces just joined: { x, y, t0, a } in world units.
    this.pops = []
    this.colors = { bg: '#f4f4f4', card: '#fafafa', edge: 'rgba(0,0,0,.1)', dot: 'rgba(0,0,0,.12)', shadow: 'rgba(0,0,0,.35)', sel: '#2f6fed' }
    this.last = performance.now()

    // Whether the jigsaw is finished, so finishing it is only noticed once.
    this.done = this.isComplete()

    this.bind()
    this.resize()
    const saved = this.loadCam()
    if (saved) this.cam = this.cams[0] = saved
    else this.fit(false)
    // Resolves once the table can be drawn; rejects if WebGPU can't be started.
    this.ready = this.startGpu()
  }

  // Upload the picture and build the shape atlas before the first frame, so all pieces appear together.
  async startGpu(): Promise<void> {
    const { size: [spw, sph], levels, sc } = this.sprite
    const gpu = await createGpu(this.gpuEl, this.gpuTop, { room: this.room, image: this.image, spw, sph, levels })
    if (this.raf === -1) return gpu.destroy()
    this.gpu = gpu
    // A jigsaw opened after this starts WebGPU afresh, see warmGpu().
    gpu.onLost = (why) => console.error('WebGPU device lost:', why)
    gpu.setCorners(spriteCorners(this.geo, this.sprite))
    gpu.drawShapes(this.geo, sc)
    this.canvas.before(this.gpuEl)
    this.canvas.after(this.gpuTop)
    this.resize()
  }

  // ---- lifecycle ----------------------------------------------------------

  bind() {
    const c = this.canvas
    this.h = {
      down: (e) => this.onDown(e),
      move: (e) => this.onMove(e),
      up: (e) => this.onUp(e),
      wheel: (e) => this.onWheel(e),
      key: (e) => {
        this.setShift(e)
        this.onKey(e)
      },
      keyup: (e) => {
        this.setShift(e)
        if (this.panKeys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key)) this.invalidate()
      },
      stopPan: () => this.panKeys.clear(),
      leave: () => {
        this.showTip(null)
        this.setHighlight(null)
        this.setHovered(null)
      },
      // The pointer is tracked over the whole window, so notes and panels above the canvas don't hide it.
      track: (e) => {
        if (!e.isPrimary) return
        this.followPane(e)
        const [sx, sy] = this.pos(e)
        if (sx < 0 || sy < 0 || sx > this.vw || sy > this.vh) return
        this.pointerAt = [sx, sy]
        this.out.cursor.call()
      },
      gone: () => {
        if (this.drag) return
        this.out.cursor.cancel()
        this.pointerAt = null
        this.send({ type: 'cursor', hide: true })
      },
      // No context menu on the table, nor anywhere while something is being dragged (a right or
      // shift + right click mid drag lands on whatever is under the pointer, not always the table).
      menu: (e) => {
        if (e.target === c || this.drag || this.pan || this.marquee || this.refDrag) e.preventDefault()
      },
      // The browser's own drag and drop (of a page selection, say) never starts from the table.
      nodrag: (e) => e.preventDefault(),
      // The canvas position is cached (see pos()); scrolling or resizing the window can move it.
      moved: () => {
        this.rect = this.canvas.getBoundingClientRect()
      },
      // A scroll only moves it when what scrolled holds it, and then it's read when next needed.
      scrolled: (e) => {
        const t = e.target
        if (t === document || t === window || (t instanceof Node && t.contains(this.canvas))) this.rectStale = true
      },
    }
    c.addEventListener('pointerdown', this.h.down)
    c.addEventListener('pointermove', this.h.move)
    c.addEventListener('pointerup', this.h.up)
    c.addEventListener('pointercancel', this.h.up)
    c.addEventListener('pointerleave', this.h.leave)
    c.addEventListener('wheel', this.h.wheel, { passive: false })
    window.addEventListener('contextmenu', this.h.menu, true)
    this.host = c.parentElement
    this.host?.addEventListener('dragstart', this.h.nodrag)
    window.addEventListener('keydown', this.h.key)
    window.addEventListener('keyup', this.h.keyup)
    window.addEventListener('blur', this.h.stopPan)
    window.addEventListener('pointermove', this.h.track, true)
    document.documentElement.addEventListener('pointerleave', this.h.gone)
    window.addEventListener('blur', this.h.gone)
    window.addEventListener('scroll', this.h.scrolled, { capture: true, passive: true })
    window.addEventListener('resize', this.h.moved)
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(c)
  }

  destroy() {
    const c = this.canvas
    c.removeEventListener('pointerdown', this.h.down)
    c.removeEventListener('pointermove', this.h.move)
    c.removeEventListener('pointerup', this.h.up)
    c.removeEventListener('pointercancel', this.h.up)
    c.removeEventListener('pointerleave', this.h.leave)
    c.removeEventListener('wheel', this.h.wheel)
    window.removeEventListener('contextmenu', this.h.menu, true)
    this.host?.removeEventListener('dragstart', this.h.nodrag)
    window.removeEventListener('keydown', this.h.key)
    window.removeEventListener('keyup', this.h.keyup)
    window.removeEventListener('blur', this.h.stopPan)
    window.removeEventListener('pointermove', this.h.track, true)
    document.documentElement.removeEventListener('pointerleave', this.h.gone)
    window.removeEventListener('blur', this.h.gone)
    window.removeEventListener('scroll', this.h.scrolled, { capture: true })
    window.removeEventListener('resize', this.h.moved)
    this.ro.disconnect()
    // A camera move not saved yet is saved now, so the jigsaw opens where it was left.
    if (this.camTimer) this.writeCam()
    for (const t of [this.checkTimer, this.camTimer, this.idleTimer, this.fitTimer]) clearTimeout(t)
    for (const t of Object.values(this.out)) t.cancel()
    cancelAnimationFrame(this.raf)
    this.raf = -1
    this.gpu?.destroy()
    this.gpu = null
    this.gpuEl.remove()
    this.gpuTop.remove()
  }

  resize() {
    const rect = (this.rect = this.canvas.getBoundingClientRect())
    this.dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1)
    const cw = Math.round(Math.max(1, rect.width) * this.dpr)
    const ch = Math.round(Math.max(1, rect.height) * this.dpr)
    for (const c of [this.canvas, this.gpuEl, this.gpuTop, this.overlay]) {
      if (!c) continue
      c.width = cw
      c.height = ch
    }
    // The panes, cut on whole device pixels.
    const mx = Math.min(cw - 1, Math.max(1, Math.round(cw * this.cutX)))
    const my = Math.min(ch - 1, Math.max(1, Math.round(ch * this.cutY)))
    const d = this.dpr
    this.panes = PANE_LAYOUTS[this.layout].map(([x0, y0, x1, y1]) => {
      const dx = x0 ? mx : 0
      const dy = y0 ? my : 0
      const dw = Math.max(1, (x1 < 1 ? mx : cw) - dx)
      const dh = Math.max(1, (y1 < 1 ? my : ch) - dy)
      return { x: dx / d, y: dy / d, w: dw / d, h: dh / d, dx, dy, dw, dh }
    })
    this.placePane()
    this.dirty = true
    this.invalidate()
  }

  // ---- the room ---------------------------------------------------------------

  // Sends to the others in the room, and handles what they send that's about the table. Returns a
  // function that stops handling it.
  connect(sock: RoomSocket) {
    this.sock = sock
    const remote = (msg: RemoteMessage) => this.remoteMessage(msg)
    const offs = [
      ...(['grab', 'live', 'sway', 'moves', 'marks', 'cursor', 'ink', 'gone'] as const).map((t) => sock.on(t, remote)),
      sock.on('ref', (msg) => this.remoteRef(msg.ref, msg.live, msg.client)),
      sock.on('ref-delete', (msg) => this.removeRef(msg.id, true)),
      sock.on('tray', (msg) => this.remoteTray(msg.tray, msg.live, msg.client)),
      sock.on('tray-delete', (msg) => this.removeTray(msg.id, true)),
      // A player's name changed: their cursor shows the new one.
      sock.on('player', () => this.invalidate()),
    ]
    return () => {
      for (const off of offs) off()
      this.sock = null
    }
  }

  send(msg: ClientMessage) {
    this.sock?.send(msg)
  }

  // An image this player changed: relayed while live, saved (and undoable) once done.
  saveRef(ref: Ref, live: boolean) {
    this.send({ type: 'ref', live, ref })
    if (!live) this.trackObj('ref', ref.id, ref)
  }

  // The same for a tray. What's in it goes with the pieces' moves, so it's sent without its list.
  saveTray(tray: Tray, live: boolean) {
    this.send({ type: 'tray', live, tray: { ...tray, pieces: undefined } })
    if (!live) this.trackObj('tray', tray.id, tray)
  }

  setColors(colors: EngineColors) {
    this.colors = colors
    this.invalidate()
  }

  // Something changed: the next frame draws everything again.
  invalidate() {
    this.sceneDirty = true
    this.posesDirty = true
    this.invalidateOverlay()
  }

  // The camera, outlines or carried objects changed. Draw again using the cached
  // positions of the pieces lying on the table.
  invalidateView() {
    this.sceneDirty = true
    this.invalidateOverlay()
  }

  // Only what's drawn in 2D over the table changed (other players' pointers, ink, bursts, buttons):
  // the next frame leaves the GPU's canvases as they are.
  invalidateOverlay() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.render())
  }

  // The canvas's place in the window, read again after a scroll the first time it's needed.
  get rect(): DOMRect {
    if (this.rectStale) {
      this.rectStale = false
      this.rectAt = this.canvas.getBoundingClientRect()
    }
    return this.rectAt
  }
  set rect(r: DOMRect) {
    this.rectAt = r
    this.rectStale = false
  }

  // ---- camera -------------------------------------------------------------

  get split() {
    return this.layout > 1
  }

  // Sets how the screen is cut into panes (1: not at all, see PANE_LAYOUTS). The first pane then
  // shows what was at its top left corner before, at the same zoom. The others show where they were
  // when last shown (see kept, also from the last visit), centred there; failing that, like the first.
  setLayout(layout: SplitLayout) {
    if (layout === this.layout) return
    this.camAnim = null
    if (this.focus) this.focus.on = false
    this.usePane(0)
    this.cams[0] = this.cam
    for (let k = 1; k < this.panes.length; k++) {
      this.kept[k] = this.cams[k]
      store.setJson(this.camKey(k), this.cams[k])
    }
    const old = this.panes.map((p, k) => ({ ...p, cam: this.cams[k] }))
    this.layout = layout
    this.resize()
    this.cams = this.panes.map((p, k) => {
      const saved = k > 0 && (this.kept[k] || this.loadCam(k))
      if (saved) return saved
      const o = old.find((q) => p.x >= q.x - 0.5 && p.x < q.x + q.w && p.y >= q.y - 0.5 && p.y < q.y + q.h) || old[0]
      const { z } = o.cam
      const wx = (p.x - o.x - o.w / 2) / z + o.cam.x
      const wy = (p.y - o.y - o.h / 2) / z + o.cam.y
      return { x: wx + p.w / 2 / z, y: wy + p.h / 2 / z, z }
    })
    this.pane = -1
    for (let k = this.panes.length - 1; k >= 0; k--) {
      this.usePane(k)
      this.clampCam()
    }
    this.showTip(null)
    this.setHighlight(null)
    this.viewsVer++
    this.invalidate()
  }

  // Moves the lines between the panes (see cutX). The table stays still on the screen in every pane,
  // so a moving line only uncovers or covers the table beside it.
  setCut(cutX: number, cutY: number) {
    if (cutX === this.cutX && cutY === this.cutY) return
    this.cutX = cutX
    this.cutY = cutY
    if (!this.split) return
    this.camAnim = null
    this.usePane(0)
    this.cams[0] = this.cam
    const old = this.panes
    this.resize()
    this.cams = this.panes.map((p, k) => {
      const o = old[k]
      const cam = this.cams[k]
      if (!o) return cam
      // The camera looks at the pane's centre, so it follows the centre's move.
      return {
        ...cam,
        x: cam.x + (p.x + p.w / 2 - (o.x + o.w / 2)) / cam.z,
        y: cam.y + (p.y + p.h / 2 - (o.y + o.h / 2)) / cam.z,
      }
    })
    this.pane = -1
    for (let k = this.panes.length - 1; k >= 0; k--) {
      this.usePane(k)
      this.clampCam()
    }
    this.saveCam()
    this.viewsVer++
    this.invalidate()
  }

  // Makes pane k the active one, see split.
  usePane(k: number) {
    if (k >= this.panes.length) k = 0
    if (k === this.pane) return
    if (this.pane >= 0) this.cams[this.pane] = this.cam
    this.pane = k
    this.cam = this.cams[k]
    this.placePane()
  }

  // The active pane's place and size, see split.
  placePane() {
    const p = this.panes[this.pane] || this.panes[0]
    this.ox = p.x
    this.oy = p.y
    this.vw = p.w
    this.vh = p.h
    this.pw = p.dw
    this.ph = p.dh
  }

  // The pane at (x, y) on the canvas (CSS pixels).
  paneAt(x: number, y: number) {
    for (let k = this.panes.length - 1; k > 0; k--) {
      const p = this.panes[k]
      if (x >= p.x && y >= p.y) return k
    }
    return 0
  }

  // The pane under the pointer becomes the active one, unless it's busy elsewhere: moving the table,
  // drawing a selection box, and the like stay in the pane they started in, while what's carried
  // follows the pointer into the other.
  followPane(e: { clientX: number; clientY: number; pointerId?: number }) {
    if (!this.split) return
    const held = this.drag || this.carry || this.refDrag || this.ink
    const own = held && e.pointerId === held.pointer
    if (this.pointers.size && !(own && this.pointers.size === 1)) return
    this.usePane(this.paneAt(...this.canvasPoint(e.clientX, e.clientY)))
  }

  // Where the window point (clientX, clientY) is on the canvas (CSS pixels).
  canvasPoint(clientX: number, clientY: number): Vec2 {
    return [clientX - this.rect.left, clientY - this.rect.top]
  }

  // The world point under the window point (clientX, clientY), in whichever pane that is.
  clientToWorld(clientX: number, clientY: number): Vec2 {
    return this.worldAt(...this.canvasPoint(clientX, clientY))
  }

  // Where the pointer is in the window, while it's over the table.
  pointerClient(): Vec2 | null {
    const p = this.pointerAt
    return p && [p[0] + this.ox + this.rect.left, p[1] + this.oy + this.rect.top]
  }

  // The world point at (x, y) on the canvas (CSS pixels), in whichever pane that is.
  worldAt(x: number, y: number): Vec2 {
    const k = this.paneAt(x, y)
    const p = this.panes[k]
    const cam = k === this.pane ? this.cam : this.cams[k]
    return [(x - p.x - p.w / 2) / cam.z + cam.x, (y - p.y - p.h / 2) / cam.z + cam.y]
  }

  // Where the world point (wx, wy) shows on the canvas (CSS pixels): once per pane it's in.
  spotsOf(wx: number, wy: number): Vec2[] {
    const out: Vec2[] = []
    this.panes.forEach((p, k) => {
      const cam = k === this.pane ? this.cam : this.cams[k]
      const [x, y] = project(cam, p.w, p.h, wx, wy)
      if (x >= 0 && x <= p.w && y >= 0 && y <= p.h) out.push([x + p.x, y + p.y])
    })
    return out
  }

  get zmin() {
    return Math.min(4 / this.geo.S, (this.vw / (this.bounds.x1 - this.bounds.x0)) * 2)
  }
  get zmax() {
    return 900 / this.geo.S
  }

  // Calls fn once per pane on the next draw and whenever the view changes.
  addView(fn: ViewFn) {
    this.views.add(fn)
    this.viewsVer++
    this.invalidate()
    return () => {
      this.views.delete(fn)
      this.viewsVer++
    }
  }

  toWorld(sx: number, sy: number): Vec2 {
    return [(sx - this.vw / 2) / this.cam.z + this.cam.x, (sy - this.vh / 2) / this.cam.z + this.cam.y]
  }

  toScreen(wx: number, wy: number): Vec2 {
    return project(this.cam, this.vw, this.vh, wx, wy)
  }

  clampCam() {
    const { x0, y0, x1, y1 } = this.bounds
    this.cam.z = Math.min(this.zmax, Math.max(this.zmin, this.cam.z))
    this.cam.x = Math.min(x1, Math.max(x0, this.cam.x))
    this.cam.y = Math.min(y1, Math.max(y0, this.cam.y))
    this.saveCam()
  }

  zoomAt(sx: number, sy: number, f: number) {
    const [wx, wy] = this.toWorld(sx, sy)
    this.cam.z = Math.min(this.zmax, Math.max(this.zmin, this.cam.z * f))
    this.cam.x = wx - (sx - this.vw / 2) / this.cam.z
    this.cam.y = wy - (sy - this.vh / 2) / this.cam.z
    this.clampCam()
    this.invalidateView()
  }

  // Eases the zoom around the middle of the view. Presses during the animation add up.
  zoomBy(f: number) {
    const a = this.camAnim
    const from = a?.zoom && a.pane === this.pane ? a.to : this.cam
    const z = Math.min(this.zmax, Math.max(this.zmin, from.z * f))
    this.camAnim = { from: { ...this.cam }, to: { x: from.x, y: from.y, z }, t0: performance.now(), ms: 260, zoom: true, pane: this.pane }
    this.invalidate()
  }

  // Zooms far out, around the middle of the view, as the table goes away for the jigsaws page. The
  // camera isn't saved, so the jigsaw opens where it was the next time.
  zoomAway(f = 0.15, ms = 700) {
    this.camAnim = { from: { ...this.cam }, to: { ...this.cam, z: this.cam.z * f }, t0: performance.now(), ms, pane: this.pane, away: true }
    this.invalidate()
  }

  bbox(ids: Iterable<number>, e = Math.max(this.geo.w, this.geo.h) / 2 + this.geo.pad) {
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const i of ids) {
      x0 = Math.min(x0, this.x[i] - e)
      y0 = Math.min(y0, this.y[i] - e)
      x1 = Math.max(x1, this.x[i] + e)
      y1 = Math.max(y1, this.y[i] + e)
    }
    return { x0, y0, x1, y1 }
  }

  // The camera that shows box b in the middle of the view, filling fill of it.
  framed(b: Box, fill = 0.85): Cam {
    const z = Math.min(
      this.zmax,
      Math.max(this.zmin, Math.min((this.vw * fill) / (b.x1 - b.x0), (this.vh * fill) / (b.y1 - b.y0))),
    )
    return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2, z }
  }

  frame(b: Box, fill = 0.85, animate = true) {
    const to = this.framed(b, fill)
    if (animate) this.camAnim = { from: { ...this.cam }, to, t0: performance.now(), ms: 550, pane: this.pane }
    else this.cam = to
    this.invalidate()
  }

  // Keep the text being edited visible without moving the note itself or
  // disturbing the other panes. The caret box is in world coordinates.
  revealCaret(pane: number, b: Box) {
    if (!this.panes[pane] || this.drag || this.carry || this.pan) return
    const active = this.pane
    this.usePane(pane)
    const [left, top] = this.toScreen(b.x0, b.y0)
    const [right, bottom] = this.toScreen(b.x1, b.y1)
    const dx = Math.min(0, left - 12) || Math.max(0, right - this.vw + 12)
    const dy = Math.min(0, top - (this.oy ? 12 : 70)) || Math.max(0, bottom - this.vh + 12)
    if (dx || dy) {
      if (this.camAnim?.pane === pane) this.camAnim = null
      this.cam.x += dx / this.cam.z
      this.cam.y += dy / this.cam.z
      this.clampCam()
      this.invalidate()
    }
    this.usePane(active)
  }

  // Frames box b in the first pane (the only one without split screen).
  flyTo(b: Box, fill = 0.85) {
    this.usePane(0)
    // Going elsewhere on the table leaves focus mode, without going back first.
    if (this.focusHere()) this.focus!.on = false
    this.frame(b, fill)
  }

  // C: frames everything on the table: pieces, trays, images and notes. In focus mode, the tray.
  fit(animate = true) {
    const f = this.focusHere()
    const t = f && !this.done && this.trays.find((x) => x.id === f.id)
    if (t) return this.showTray(t)
    this.frame(this.everything(), 0.82, animate)
  }

  // The camera that shows a tray as large as fits, clear of the toolbars.
  trayCam(t: Tray): Cam {
    const top = this.oy ? 24 : 80
    const bottom = this.vw <= 640 ? 84 : 28
    const z = Math.min(this.zmax, Math.max(this.zmin, Math.min((this.vw - 56) / t.w, (this.vh - top - bottom) / t.h)))
    return { x: t.x + t.w / 2, y: t.y + t.h / 2 - (top - bottom) / 2 / z, z }
  }

  // Moves the active pane to a tray.
  showTray(t: Tray) {
    this.camAnim = { from: { ...this.cam }, to: this.trayCam(t), t0: performance.now(), ms: 450, pane: this.pane }
    this.invalidate()
  }

  // A number key with nothing selected: goes to the tray with that number, if there is one. In focus
  // mode, the focus moves to it.
  goToTray(num: number) {
    const t = this.trays.find((x) => x.num === num)
    if (!t) return false
    if (this.focusHere()) this.focusTray(t.id)
    else this.showTray(t)
    return true
  }

  // Focus mode, if it's on in the active pane.
  focusHere() {
    const f = this.focus
    return f?.on && f.pane === this.pane ? f : null
  }

  // Focus mode, just for this player: the tray (its id) fills the active pane and everything else in it
  // is dimmed and left alone. Null leaves it, going back to where the camera was before.
  focusTray(id: string | null) {
    const f = this.focus?.on ? this.focus : null
    const t = id === null ? undefined : this.trays.find((x) => x.id === id)
    if (!t) {
      if (!f) return
      f.on = false
      const from = f.pane === this.pane ? this.cam : this.cams[f.pane]
      if (from) this.camAnim = { from: { ...from }, to: f.back, t0: performance.now(), ms: 450, pane: f.pane }
      return this.invalidate()
    }
    // Only one pane at a time.
    if (f && f.pane !== this.pane) this.cams[f.pane] = f.back
    const same = f?.pane === this.pane
    const cam = this.camAnim?.pane === this.pane ? this.camAnim.to : this.cam
    this.focus = { id: t.id, pane: this.pane, back: same ? f!.back : { ...cam }, on: true, value: same ? f!.value : 0 }
    // Only what's in it stays selected.
    this.selectRef(null)
    this.selectTray(null)
    const inside = new Set(t.pieces)
    const keep = new Set([...this.sel].filter((i) => inside.has(i)))
    if (this.selCount !== keep.size) this.setSelection(keep)
    // Over any other tray in the way.
    this.trays = this.trays.filter((x) => x !== t).concat(t)
    this.showTray(t)
  }

  toggleFocus(id: string) {
    this.focusTray(this.focusHere()?.id === id ? null : id)
  }

  // Arriving from the jigsaws page: zooms in a little, to everything on the table, centred.
  arrive(f = 0.75, ms = 450) {
    const to = this.framed(this.everything(), 0.82)
    this.camAnim = { from: { ...to, z: to.z * f }, to, t0: performance.now(), ms, pane: this.pane }
    this.invalidate()
  }

  // The box round everything on the table: pieces, trays, images and notes.
  everything() {
    const b = this.bbox(this.order)
    const add = (x0: number, y0: number, x1: number, y1: number) => {
      b.x0 = Math.min(b.x0, x0)
      b.y0 = Math.min(b.y0, y0)
      b.x1 = Math.max(b.x1, x1)
      b.y1 = Math.max(b.y1, y1)
    }
    for (const t of this.trays) add(t.x, t.y, t.x + t.w, t.y + t.h)
    for (const r of this.refs) {
      const [w, h] = this.refSize(r)
      add(r.x - w / 2, r.y - h / 2, r.x + w / 2, r.y + h / 2)
    }
    for (const n of this.notes?.get() || []) add(n.x, n.y, n.x + n.w, n.y + n.h)
    return b
  }

  // Each pane's camera is saved, the right one's under a key of its own.
  saveCam() {
    clearTimeout(this.camTimer)
    this.camTimer = setTimeout(() => this.writeCam(), 300)
  }

  writeCam() {
    this.camTimer = undefined
    for (let k = 0; k < this.panes.length; k++) store.setJson(this.camKey(k), k === this.pane ? this.cam : this.cams[k])
  }

  camKey(k: number) {
    return `${k ? `cam${k + 1}` : 'cam'}:${this.room.id}`
  }

  loadCam(k = 0): Cam | null {
    const c = store.json<Cam>(this.camKey(k))
    return c && isFinite(c.x) && isFinite(c.y) && c.z > 0 ? c : null
  }

  // ---- pieces -------------------------------------------------------------

  isComplete() {
    return this.gm.size <= 1
  }

  // Puts piece i in group gid, keeping each group's list of pieces (gm) up to date. Every change to
  // this.g goes through here, or is followed by indexGroups().
  regroup(i: number, gid: number) {
    // As this.g would take it: whole pieces only, and the id as a 32 bit integer.
    if (!Number.isInteger(i) || i < 0 || i >= this.n) return
    gid |= 0
    const was = this.g[i]
    if (was === gid) return
    const old = this.gm.get(was)
    if (old) {
      old.delete(i)
      if (!old.size) this.gm.delete(was)
    }
    this.g[i] = gid
    let s = this.gm.get(gid)
    if (!s) this.gm.set(gid, (s = new Set()))
    s.add(i)
  }

  // Lists every group's pieces afresh from this.g.
  indexGroups() {
    this.gm.clear()
    for (let i = 0; i < this.n; i++) {
      let s = this.gm.get(this.g[i])
      if (!s) this.gm.set(this.g[i], (s = new Set()))
      s.add(i)
    }
  }

  // The cells of the piece cell i is part of: just i, or all of a long piece.
  cellsOf(i: number) {
    return (this.unit && this.longs.get(this.unit[i])) || [i]
  }

  // Whether these cells are one piece: a single cell, or the cells of one long piece.
  onePiece(list: number[]) {
    if (list.length === 1) return true
    const u = this.unit
    return !!u && list.length === this.cellsOf(list[0]).length && list.every((i) => u[i] === u[list[0]])
  }

  // A group's pieces, lowest first.
  members(gid: number) {
    const s = this.gm.get(gid)
    if (!s) return []
    // A big group is quicker found in one pass over every piece than sorted.
    if (s.size * 8 <= this.n) return [...s].sort((a, b) => a - b)
    const out: number[] = []
    for (let i = 0; i < this.n; i++) if (this.g[i] === gid) out.push(i)
    return out
  }

  // Puts these pieces on top of the others, in place.
  toTop(set: Set<number>) {
    if (!set.size) return
    const o = this.order
    let k = 0
    for (let j = 0; j < o.length; j++) if (!set.has(o[j])) o[k++] = o[j]
    o.length = k
    for (const i of set) o.push(i)
  }

  // These pieces and every piece in a group with them, lowest first.
  withGroups(ids: Iterable<number>) {
    const gids = new Set<number>()
    for (const i of ids) gids.add(this.g[i])
    let total = 0
    for (const gid of gids) total += this.gm.get(gid)?.size || 0
    if (total * 8 <= this.n) {
      const list: number[] = []
      for (const gid of gids) for (const i of this.gm.get(gid) || []) list.push(i)
      return new Set(list.sort((a, b) => a - b))
    }
    const out = new Set<number>()
    for (let i = 0; i < this.n; i++) if (gids.has(this.g[i])) out.add(i)
    return out
  }

  // Splits a list of pieces into one list per group.
  modules(ids: Iterable<number>) {
    const m = new Map<number, number[]>()
    for (const i of ids) {
      if (!m.has(this.g[i])) m.set(this.g[i], [])
      m.get(this.g[i])!.push(i)
    }
    return [...m.values()]
  }

  // The selected pieces that nobody else is holding right now. A selected tray counts as selecting
  // its pieces (without outlining them), so space and G work on them too. With loose, groups that
  // are in a tray are left out, so sorting a selection leaves the trays as they are, unless all of it is
  // in one tray that doesn't sort itself.
  freeSelection(loose = false): number[] {
    if (this.done) return []
    const now = performance.now()
    if (!this.sel.size && this.traySel) {
      const t = this.trays.find((x) => x.id === this.traySel)
      return t ? this.trayPieces(t) : []
    }
    const ids = [...this.withGroups(this.sel)].filter((i) => !(this.held.get(i)! > now))
    if (!loose || !this.trays.some((t) => t.pieces.length)) return ids
    const t = this.trayWithAll(ids)
    if (t && !t.auto) return ids
    const inTray = new Set(this.trays.flatMap((t) => t.pieces))
    const skip = new Set(ids.filter((i) => inTray.has(i)).map((i) => this.g[i]))
    return ids.filter((i) => !skip.has(this.g[i]))
  }

  // The tray all of these pieces are in, if they're all in the same one.
  trayWithAll(ids: Iterable<number>) {
    const at = new Set<string | null>()
    for (const i of ids) at.add(this.tray[i])
    return at.size === 1 ? this.trays.find((t) => at.has(t.id)) : undefined
  }

  // Ends any movement animation on these pieces, so they sit where they are headed.
  settle(ids: Iterable<number>) {
    for (const i of ids) {
      const to = this.moving.get(i)
      if (to) [this.x[i], this.y[i]] = to
      this.moving.delete(i)
    }
  }

  // Where piece i is drawn on the table, including a turn in progress: sets this.qx, this.qy and
  // this.qa (the angle). Kept in fields so drawing thousands of pieces allocates nothing.
  poseInto(i: number) {
    const t = this.turns.size ? this.turns.get(i) : undefined
    // A self turn only eases the piece's angle, around wherever it is (pieces carried by others).
    if (!t || t.self) {
      this.qx = this.x[i]
      this.qy = this.y[i]
      this.qa = this.r[i] * Q + (t ? t.a : 0)
      return
    }
    const dx = this.x[i] - t.cx
    const dy = this.y[i] - t.cy
    const c = Math.cos(t.a)
    const s = Math.sin(t.a)
    this.qx = t.cx + dx * c - dy * s
    this.qy = t.cy + dx * s + dy * c
    this.qa = this.r[i] * Q + t.a
  }

  setSelection(set: Set<number>, refs = new Set<string>(), notes = new Set<string>()) {
    const before = this.noSelHistory ? null : snapSel(this)
    if (this.done && set.size) set = new Set()
    this.sel = set
    this.selRefs = refs
    if (!sameSet(notes, this.selNotes)) this.notes?.select(notes)
    this.selNotes = notes
    if (before) this.recordSel(before)
    this.out.marks.call()
    this.invalidateView()
  }

  get selCount() {
    return this.sel.size + this.selRefs.size + this.selNotes.size
  }

  // The tray being worked in, for Ctrl+A: the one in focus or selected, the one the selection is in, or
  // the one under the pointer.
  trayHere(): Tray | undefined {
    const f = this.focusHere()
    if (f) return this.trays.find((t) => t.id === f.id)
    if (this.traySel) return this.trays.find((t) => t.id === this.traySel)
    if (this.sel.size) return this.trayWithAll(this.sel)
    return this.pointerAt ? this.trayHit(...this.pointerAt)?.tray : undefined
  }

  // Everything in the tray being worked in, or on the table, except the pieces lying in trays.
  selectAll() {
    const t = this.trayHere()
    if (t && (t.pieces.length || this.focusHere())) {
      this.selectRef(null)
      this.selectTray(null)
      return this.setSelection(new Set(t.pieces))
    }
    const inTray = new Set(this.trays.flatMap((t) => t.pieces))
    const pieces = new Set(Array.from({ length: this.n }, (_, i) => i).filter((i) => !inTray.has(i)))
    const refs = new Set(this.refs.map((r) => r.id))
    const notes = new Set((this.notes?.get() || []).map((n) => n.id))
    this.selectRef(null)
    this.setSelection(pieces, refs, notes)
  }

  toggleRef(id: string) {
    const refs = new Set(this.selRefs)
    refs.has(id) ? refs.delete(id) : refs.add(id)
    this.setSelection(this.sel, refs, this.selNotes)
  }

  toggleNote(id: string) {
    const notes = new Set(this.selNotes)
    notes.has(id) ? notes.delete(id) : notes.add(id)
    this.setSelection(this.sel, this.selRefs, notes)
  }

  // Picks up the whole selection: its pieces as a normal drag, with images and notes riding along.
  // Also called by the notes layer when a selected note is dragged, hence the pointer capture.
  grabSelection(e: PointerLike, from: { piece?: boolean; note?: string } = {}) {
    if (e.pointerType === 'touch') this.touches.add(e.pointerId)
    const [sx, sy] = this.pos(e)
    const [wx, wy] = this.toWorld(sx, sy)
    if (!this.pointers.has(e.pointerId)) {
      this.canvas.setPointerCapture(e.pointerId)
      this.pointers.set(e.pointerId, [sx, sy])
    }
    const now = performance.now()
    const ids = [...this.withGroups(this.sel)].filter((j) => !(this.held.get(j)! > now))
    if (ids.length) {
      this.startDrag(ids, wx, wy, e.pointerId, sx, sy)
      // Only a press on a piece can be a click that selects it.
      if (!from.piece) this.drag!.moved = true
    }
    const notes = this.notes?.get().filter((n) => this.selNotes.has(n.id)) || []
    this.carry = {
      pointer: e.pointerId,
      wx: this.drag ? this.drag.px : wx,
      wy: this.drag ? this.drag.py : wy,
      sx0: sx,
      sy0: sy,
      moved: false,
      note: from.note || null,
      refs: this.refs.filter((r) => this.selRefs.has(r.id)).map((r) => ({ id: r.id, x: r.x, y: r.y })),
      notes: notes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
      trays: [],
    }
    this.hold()
    // Carried images go on top, like a lifted piece.
    this.refs = this.refs.filter((r) => !this.selRefs.has(r.id)).concat(this.refs.filter((r) => this.selRefs.has(r.id)))
    this.invalidate()
  }

  // A press on a note on its own: it moves alone, and a click without moving selects it.
  grabNote(e: PointerLike, id: string) {
    const n = this.notes?.get().find((x) => x.id === id)
    if (!n) return
    if (e.pointerType === 'touch') this.touches.add(e.pointerId)
    const [sx, sy] = this.pos(e)
    const [wx, wy] = this.toWorld(sx, sy)
    this.canvas.setPointerCapture(e.pointerId)
    this.pointers.set(e.pointerId, [sx, sy])
    this.carry = { pointer: e.pointerId, wx, wy, sx0: sx, sy0: sy, moved: false, note: id, alone: true, refs: [], notes: [{ id, x: n.x, y: n.y }], trays: [] }
    this.hold()
  }

  carryAt(wx: number, wy: number, c = this.carry!): { refs: Spot[]; notes: Spot[]; trays: Spot[] } {
    const dx = wx - c.wx
    const dy = wy - c.wy
    return {
      refs: c.refs.map((r) => ({ id: r.id, x: r.x + dx, y: r.y + dy })),
      notes: c.notes.map((n) => ({ id: n.id, x: n.x + dx, y: n.y + dy })),
      trays: c.trays.map((t) => ({ id: t.id, x: t.x + dx, y: t.y + dy })),
    }
  }

  // Each carried tray, where it is now.
  carriedTrays(list: Spot[]) {
    return list.map((p) => this.trays.find((t) => t.id === p.id)).filter(Boolean) as Tray[]
  }

  moveCarry(wx: number, wy: number) {
    const c = this.carry
    if (!c) return
    c.at = [wx, wy]
    const { refs, notes, trays } = this.carryAt(wx, wy)
    for (const p of refs) {
      const ref = this.refs.find((r) => r.id === p.id)
      if (ref) Object.assign(ref, p)
    }
    for (const p of trays) {
      const t = this.trays.find((x) => x.id === p.id)
      if (t) Object.assign(t, p)
    }
    if (notes.length) this.notes?.move(notes, null)
    this.out.carry.call()
    this.invalidateView()
  }

  // Where the images, notes and trays being carried are now, for the others while it goes on.
  sendCarry() {
    const c = this.carry
    if (!c?.at) return
    const { refs, notes, trays } = this.carryAt(...c.at)
    for (const p of refs) {
      const ref = this.refs.find((r) => r.id === p.id)
      if (ref) this.saveRef(ref, true)
    }
    for (const t of this.carriedTrays(trays)) this.saveTray(t, true)
    if (notes.length) this.notes?.move(notes, 'live')
  }

  endCarry() {
    const c = this.carry
    this.carry = null
    this.out.carry.cancel()
    if (!c) return
    this.invalidate()
    // A click on a selected note without moving selects just that note.
    if (!c.moved && c.note) return this.notes?.click(c.note)
    if (!c.at) return
    const { refs, notes, trays } = this.carryAt(...c.at, c)
    for (const p of refs) {
      const ref = this.refs.find((r) => r.id === p.id)
      if (ref) this.saveRef(ref, false)
    }
    for (const t of this.carriedTrays(trays)) this.saveTray(t, false)
    // A note dropped on its own onto a tray sticks to the tray's bottom right corner.
    if (c.alone) {
      const [wx, wy] = c.at
      notes[0].tray = this.trays.findLast((t) => wx >= t.x && wx <= t.x + t.w && wy >= t.y && wy <= t.y + t.h)?.id || null
    }
    if (notes.length) this.notes?.move(notes, 'save')
  }

  // What a point on the screen is over: an image (rh, or its resize handle), a tray (th) or a piece (i).
  // From the top: pieces in a tray, trays, the pieces lying on the table, images.
  pick(sx: number, sy: number, touch = false): { rh: RefHit | null; th: TrayHit | null; i: number } {
    const th = this.trayHit(sx, sy, touch)
    // In focus mode, there is only the tray.
    if (!th && this.focusHere()) return { rh: null, th: null, i: -1 }
    let rh = this.refHit(sx, sy)
    if (rh && rh.mode === 'move' && th) rh = null
    if (rh && rh.mode !== 'move') return { rh, th: null, i: -1 }
    // A tray lies over the pieces on the table, so inside one, only the pieces in it count. Just outside
    // it, a piece on the table comes before its border.
    const i = this.hit(...this.toWorld(sx, sy), th && !th.out ? th.tray.id : null)
    return { rh, th: rh || (th?.out && i >= 0) ? null : th, i }
  }

  // The topmost piece at a point on the table, of those in tray if given.
  hit(wx: number, wy: number, tray: string | null = null) {
    const R = this.radius
    for (let k = this.order.length - 1; k >= 0; k--) {
      const i = this.order[k]
      const dx = wx - this.x[i]
      const dy = wy - this.y[i]
      if (dx > R || dx < -R || dy > R || dy < -R) continue
      if (tray !== null && this.tray[i] !== tray) continue
      const [rx, ly] = rot(dx, dy, -this.r[i])
      const path = (this.paths[i] ??= outlinePath(this.geo.pieces[i].outline))
      if (this.hitCtx.isPointInPath(path, rx, ly)) return i
    }
    return -1
  }

  // ---- input --------------------------------------------------------------

  // Reading the canvas position on every pointer event would force a layout whenever the page
  // changed in between (the tooltip, the notes), so it is cached, see resize() and h.moved.
  // Within the active pane (see split).
  pos(e: { clientX: number; clientY: number }): Vec2 {
    const r = this.rect
    return [e.clientX - r.left - this.ox, e.clientY - r.top - this.oy]
  }

  onDown(e: PointerEvent) {
    // A page selection (from Cmd+A in the browser, say) has no business on the table.
    if (!window.getSelection()?.isCollapsed) window.getSelection()!.removeAllRanges()
    this.followPane(e)
    const [sx, sy] = this.pos(e)
    this.canvas.setPointerCapture(e.pointerId)
    this.pointers.set(e.pointerId, [sx, sy])
    this.inPress = true
    if (e.pointerType === 'touch') this.touches.add(e.pointerId)
    else this.touches.delete(e.pointerId)
    this.camAnim = null

    if (this.drag) {
      if (e.pointerType === 'touch' && e.pointerId !== this.drag.pointer) this.spin(1)
      return
    }
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()]
      this.pan = null
      this.marquee = null
      this.refDrag = null
      this.refShift = null
      this.refFade = null
      this.endTraySize()
      this.endTrim()
      this.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }
      this.invalidate()
      return
    }
    // Trimming an image: a drag over it picks the part to keep, a press anywhere else stops.
    if (this.trim) {
      const ref = this.refs.find((r) => r.id === this.trim!.id)
      const [x0, y0, x1, y1] = ref ? this.refRect(ref) : [0, 0, -1, -1]
      if (e.button === 0 && sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1) {
        this.trim.box = { pointer: e.pointerId, sx0: sx, sy0: sy, sx, sy }
        return
      }
      this.endTrim()
    }
    // Draw mode: the left button draws.
    if (e.button === 0 && this.drawMode) return this.startInk(e.pointerId, sx, sy)
    // A tray's buttons: its auto sort switch, and its menu, opened below the button.
    if (e.button === 0) {
      const b = this.trayButtonAt(sx, sy)
      if (b?.kind === 'auto') return this.setTrayAuto(b.tray.id, !b.tray.auto)
      if (b) {
        const [x0, , , y1] = this.trayButtons(b.tray).menu
        return this.openMenu({ kind: 'tray', id: b.tray.id, sx: x0, sy: y1 + 4 })
      }
      // An image's menu button, the same way.
      const ref = this.refButtonAt(sx, sy)
      if (ref) {
        const [x0, , , y1] = this.refButton(ref)!
        return this.openMenu({ kind: 'ref', id: ref.id, sx: x0, sy: y1 + 4 })
      }
    }
    // Right (or middle) button drags the table.
    if (e.button === 1 || e.button === 2) {
      let menu: Omit<MenuOpen, 'sx' | 'sy'> | null = null
      if (e.button === 2) {
        const { rh, th, i: at } = this.pick(sx, sy)
        // A finished jigsaw is left alone: no lifting, moving or turning it.
        const i = this.done ? -1 : at
        if (i >= 0) {
          if (!(this.held.get(i)! > performance.now())) menu = { kind: 'piece', i }
        } else if (rh) menu = { kind: 'ref', id: rh.ref.id }
        else if (th) menu = { kind: 'tray', id: th.tray.id }
        if (menu) Object.assign(menu, { sx, sy })
      }
      this.startPan(e.pointerId, sx, sy)
      this.pan!.menu = menu as MenuOpen | null
      return
    }
    if (e.button !== 0) return

    const [wx, wy] = this.toWorld(sx, sy)
    const picked = this.pick(sx, sy, e.pointerType === 'touch')
    // Without a hover (touch), pressing a tray or image shows its buttons.
    this.setHovered(this.hoverKey(picked))
    const { rh, th } = picked
    const i = this.done ? -1 : picked.i
    // In focus mode, a press outside the tray moves the view, and a click leaves.
    if (!th && this.focusHere()) {
      this.startPan(e.pointerId, sx, sy)
      this.pan!.tap = { run: () => this.focusTray(null), sx, sy }
      return
    }
    // A double click on a tray, though not on a piece in it, goes into focus mode, or out of it.
    if (th && i < 0 && !e.shiftKey && !e.altKey && this.doublePress(th.tray.id, sx, sy)) return this.toggleFocus(th.tray.id)
    // Alt drag anywhere in a tray, also on a piece in it, moves the tray.
    if (th && e.altKey) {
      e.preventDefault()
      return this.startTrayDrag(th.tray, e.pointerId, sx, sy, wx, wy)
    }
    // On touch, only what is selected moves: a press on anything else pans the table, and a tap
    // selects it, so panning over a busy table never drags things about by mistake.
    if (e.pointerType === 'touch' && !e.shiftKey) {
      const tap = this.touchTap(i, rh, th)
      if (tap) return this.touchPan(e, tap)
    }
    if (i >= 0) {
      if (this.held.get(i)! > performance.now()) return
      if (this.guard && !this.guard()) return
      this.selectRef(null)
      this.selectTray(null)
      if (e.shiftKey) return this.toggleGroup(i)
      if (this.sel.has(i)) this.grabSelection(e, { piece: true })
      else {
        if (this.selCount) this.setSelection(new Set())
        this.startDrag(this.members(this.g[i]), wx, wy, e.pointerId, sx, sy)
      }
      // Remembered so a click (no drag) can select what was clicked.
      if (this.drag) (this.drag as Drag).piece = i
      return
    }
    // Alt drag on an image: sideways changes its opacity, fainter to the left.
    if (rh?.mode === 'move' && e.altKey) {
      e.preventDefault()
      if (this.guard && !this.guard()) return
      this.selectRef(rh.ref.id)
      this.refFade = { ref: rh.ref, pointer: e.pointerId, sx0: sx, op0: rh.ref.opacity ?? 1, moved: false }
      this.canvas.style.cursor = 'ew-resize'
      return
    }
    // Shift on an image: a click adds it to the selection or takes it out, a drag resizes it from the
    // corner nearest the pointer.
    if (rh?.mode === 'move' && e.shiftKey) {
      if (this.guard && !this.guard()) return
      const [x0, y0, x1, y1] = this.refRect(rh.ref)
      const cx = sx > (x0 + x1) / 2 ? 1 : 0
      const cy = sy > (y0 + y1) / 2 ? 1 : 0
      this.refShift = { rh: { ref: rh.ref, mode: 'resize', cx, cy }, pointer: e.pointerId, sx0: sx, sy0: sy }
      return
    }
    if (rh?.mode === 'move' && this.selRefs.has(rh.ref.id) && this.selCount > 1) {
      if (this.guard && !this.guard()) return
      this.selectRef(null)
      return this.grabSelection(e)
    }
    if (rh) return this.startRefDrag(rh, e.pointerId, wx, wy)
    if (th?.part === 'corner') return this.startTraySize(th, e.pointerId, wx, wy)
    if (th?.part === 'edge') return this.startTrayDrag(th.tray, e.pointerId, sx, sy, wx, wy)
    this.selectTray(null)
    if (e.pointerType === 'touch') return this.startPan(e.pointerId, sx, sy)

    // Left drag on the empty table, or a tray's floor, draws a selection box; shift adds to the selection.
    this.selectRef(null)
    const keep = e.shiftKey
    this.marquee = {
      pointer: e.pointerId,
      // The corner it started from stays on that spot of the table when the camera moves.
      wx0: wx,
      wy0: wy,
      sx0: sx,
      sy0: sy,
      sx,
      sy,
      base: keep ? new Set(this.sel) : new Set(),
      baseRefs: keep ? new Set(this.selRefs) : new Set(),
      baseNotes: keep ? new Set(this.selNotes) : new Set(),
      tray: th?.tray.id ?? null,
    }
    if (!keep && this.selCount) this.setSelection(new Set())
  }

  // What a touch tap on a piece (i), image (rh) or tray's border (th) that isn't selected does: selects
  // it, and only it. On the empty table, or a tray's floor, it clears the selection. Null when it is selected, so it moves.
  touchTap(i: number, rh: RefHit | null, th: TrayHit | null): (() => void) | null {
    const guarded = (f: () => void) => () => (!this.guard || this.guard()) && f()
    if (i >= 0) {
      if (this.sel.has(i) && !(this.held.get(i)! > performance.now())) return null
      return guarded(() => {
        if (this.held.get(i)! > performance.now()) return
        this.selectRef(null)
        this.selectTray(null)
        this.setSelection(new Set(this.members(this.g[i])))
      })
    }
    if (rh) {
      if (this.refSel === rh.ref.id || this.selRefs.has(rh.ref.id)) return null
      return guarded(() => {
        this.selectTray(null)
        if (this.selCount) this.setSelection(new Set())
        if (this.refs.includes(rh.ref)) this.selectRef(rh.ref.id)
      })
    }
    if (th && th.part !== 'floor') {
      if (this.traySel === th.tray.id) return null
      return guarded(() => this.trays.includes(th.tray) && this.selectOnly('tray', th.tray.id))
    }
    return () => {
      this.selectRef(null)
      this.selectTray(null)
      if (this.selCount) this.setSelection(new Set())
    }
  }

  // Pans the table from a touch press, and runs tap if it is let go without moving. Also called by
  // the notes layer for a press on a note that isn't selected, hence the pointer capture.
  touchPan(e: PointerLike, tap: () => void) {
    const [sx, sy] = this.pos(e)
    if (!this.pointers.has(e.pointerId)) {
      this.canvas.setPointerCapture(e.pointerId)
      this.pointers.set(e.pointerId, [sx, sy])
    }
    this.startPan(e.pointerId, sx, sy)
    this.pan!.tap = { run: tap, sx, sy }
  }

  // Shift-click on a piece: its group goes in or out of the selection.
  toggleGroup(i: number) {
    this.selectRef(null)
    this.selectTray(null)
    const next = new Set(this.sel)
    const on = !next.has(i)
    for (const j of this.members(this.g[i])) on ? next.add(j) : next.delete(j)
    this.setSelection(next, this.selRefs, this.selNotes)
  }

  startPan(pointer: number, sx: number, sy: number) {
    this.pan = { pointer, sx, sy }
    this.canvas.style.cursor = 'grabbing'
    this.showTip(null)
    this.setHighlight(null)
  }

  // Opens a tray's menu below its menu button, with its name field ready to type in.
  renameTray(id: string) {
    const t = this.trays.find((x) => x.id === id)
    if (!t) return
    const [x0, , , y1] = this.trayButtons(t).menu
    this.openMenu({ kind: 'tray', id, sx: x0, sy: y1 + 4, rename: true })
  }

  // A right click on a piece, image or tray (m.kind): selects it, as a click would, and asks for the
  // menu. m.rename asks a tray's menu to start in its name field.
  openMenu(m: MenuOpen) {
    if (!this.onMenu) return
    this.selectRef(null)
    this.selectTray(null)
    if (m.kind === 'piece') {
      if (!this.sel.has(m.i!)) this.setSelection(new Set(this.members(this.g[m.i!])))
    } else {
      this.setSelection(new Set(), new Set(), new Set(m.kind === 'note' ? [m.id!] : []))
      if (m.kind === 'ref') this.selectRef(m.id!)
      if (m.kind === 'tray') this.selectTray(m.id!)
    }
    this.onMenu(m.sx + this.ox, m.sy + this.oy, m.kind, m.id, { rename: !!m.rename })
  }

  // The same for a note, which is not part of the canvas: at a window position.
  openNoteMenu(id: string, x: number, y: number) {
    const r = this.canvas.getBoundingClientRect()
    this.openMenu({ kind: 'note', id, sx: x - r.left - this.ox, sy: y - r.top - this.oy })
  }

  onMove(e: PointerEvent) {
    this.followPane(e)
    const [sx, sy] = this.pos(e)
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, [sx, sy])
    // Pressing the right button while holding pieces turns them, like space. A second button on a
    // pointer that is already down arrives as a move with e.button set, not as a pointerdown.
    if (this.drag && e.pointerId === this.drag.pointer && e.button === 2 && e.buttons & 2) this.spin(1, e.shiftKey)

    const c = this.carry
    if (c && e.pointerId === c.pointer) {
      if (!c.moved && Math.hypot(sx - c.sx0, sy - c.sy0) > CLICK_PX) {
        c.moved = true
        // A note picked up on its own is selected as it starts moving, outlined like an image or tray
        // being moved (and in this player's colour for the others).
        if (c.alone && c.note && !this.selNotes.has(c.note)) {
          this.selectRef(null)
          this.selectTray(null)
          this.setSelection(new Set(), new Set(), new Set([c.note]))
        }
      }
      // A tray starts moving: pick up its pieces, from where the press was, so they keep their place.
      if (c.moved && c.lift) {
        const l = c.lift
        c.lift = null
        // What's in it now, which may have changed since the press.
        const t = this.trays.find((x) => x.id === c.trays[0]?.id)
        const ids = t ? this.trayPieces(t) : []
        if (ids.length) {
          this.startDrag(ids, l.wx, l.wy, c.pointer, l.sx, l.sy, true)
          // Not a click, so no piece gets turned over or selected.
          this.drag!.moved = true
          // Lifted as if from the tray's middle: growing around the pointer would push the pieces
          // far from it out over the tray's edge.
          this.lift!.cx = c.trays[0].x + t!.w / 2 - l.wx
          this.lift!.cy = c.trays[0].y + t!.h / 2 - l.wy
        }
      }
      if (!this.drag) {
        if (c.moved) this.moveCarry(...this.fingerAt(e.pointerId, sx, sy))
        return
      }
    }
    if (this.ink && e.pointerId === this.ink.pointer) return this.moveInk(sx, sy)
    if (this.drag && e.pointerId === this.drag.pointer) {
      const d = this.drag
      d.sx = sx
      d.sy = sy
      if (Math.hypot(sx - d.sx0, sy - d.sy0) > CLICK_PX) d.moved = true
      this.updatePivot()
      this.out.live.call()
      this.invalidateView()
      return
    }
    if (this.pinch && this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()]
      const d = Math.hypot(a[0] - b[0], a[1] - b[1])
      const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      this.cam.x -= (m[0] - this.pinch.m[0]) / this.cam.z
      this.cam.y -= (m[1] - this.pinch.m[1]) / this.cam.z
      this.zoomAt(m[0], m[1], d / this.pinch.d)
      this.pinch = { d, m }
      return
    }
    if (this.pan && e.pointerId === this.pan.pointer) {
      this.cam.x -= (sx - this.pan.sx) / this.cam.z
      this.cam.y -= (sy - this.pan.sy) / this.cam.z
      this.pan.sx = sx
      this.pan.sy = sy
      const m = this.pan.menu
      if (m && Math.hypot(sx - m.sx, sy - m.sy) > CLICK_PX) this.pan.menu = null
      const t = this.pan.tap
      if (t && Math.hypot(sx - t.sx, sy - t.sy) > CLICK_PX) this.pan.tap = null
      this.clampCam()
      if (this.marquee) this.updateMarquee()
      this.invalidateView()
      return
    }
    const tb = this.trim?.box
    if (tb && e.pointerId === tb.pointer) {
      tb.sx = sx
      tb.sy = sy
      this.invalidateOverlay()
      return
    }
    if (this.marquee && e.pointerId === this.marquee.pointer) {
      this.marquee.sx = sx
      this.marquee.sy = sy
      this.updateMarquee()
      return
    }
    const rf = this.refFade
    if (rf && e.pointerId === rf.pointer) {
      rf.moved = true
      this.setRefOpacity(rf.ref.id, rf.op0 + (sx - rf.sx0) / REF_FADE_PX, true)
      return
    }
    const rs = this.refShift
    if (rs && e.pointerId === rs.pointer) {
      if (Math.hypot(sx - rs.sx0, sy - rs.sy0) <= CLICK_PX) return
      this.refShift = null
      this.startRefDrag(rs.rh, rs.pointer, ...this.toWorld(sx, sy))
      // The corner keeps its distance from the pointer, rather than jumping to it.
      const d = this.refDrag
      if (d) {
        const [w, h] = this.refSize(d.ref)
        const [px, py] = this.toWorld(rs.sx0, rs.sy0)
        d.ox = d.ref.x + (d.sx * w) / 2 - px
        d.oy = d.ref.y + (d.sy * h) / 2 - py
      }
    }
    if (this.traySize && e.pointerId === this.traySize.pointer) return this.moveTraySize(...this.toWorld(sx, sy))
    if (this.refDrag && e.pointerId === this.refDrag.pointer) {
      this.moveRef(...(this.refDrag.mode === 'move' ? this.fingerAt(e.pointerId, sx, sy) : this.toWorld(sx, sy)))
      return
    }
    if (e.pointerType === 'mouse' && !e.buttons) {
      this.shift = e.shiftKey
      this.alt = e.altKey
      this.hover(sx, sy)
    }
  }

  onUp(e: PointerEvent) {
    this.pointers.delete(e.pointerId)
    this.touches.delete(e.pointerId)
    if (this.ink && e.pointerId === this.ink.pointer) this.endInk()
    if (this.drag && e.pointerId === this.drag.pointer) {
      const d = this.drag
      this.drop()
      // Clicking a piece without dragging selects it (its whole module), and only it. Dragging or
      // turning a piece that wasn't selected (nothing is, then) leaves it selected where it lands.
      if (d.piece !== undefined && (!d.moved || !this.sel.size)) this.setSelection(new Set(this.members(this.g[d.piece])))
    }
    if (this.carry && e.pointerId === this.carry.pointer) this.endCarry()
    if (this.traySize && e.pointerId === this.traySize.pointer) this.endTraySize()
    if (this.pan && e.pointerId === this.pan.pointer) {
      const { menu: m, tap } = this.pan
      this.pan = null
      this.modeCursor()
      if (m && !this.drag) this.openMenu(m)
      if (tap && !this.drag) tap.run()
    }
    if (this.marquee && e.pointerId === this.marquee.pointer) {
      this.marquee = null
      this.out.cursor.call(true)
      this.invalidate()
    }
    if (this.trim?.box && e.pointerId === this.trim.box.pointer) this.applyTrim()
    if (this.refFade && e.pointerId === this.refFade.pointer) {
      const { ref, moved } = this.refFade
      this.refFade = null
      if (moved) this.setRefOpacity(ref.id, ref.opacity!)
    }
    if (this.refShift && e.pointerId === this.refShift.pointer) {
      const { ref } = this.refShift.rh
      this.refShift = null
      if (this.refs.includes(ref)) this.toggleRef(ref.id)
    }
    if (this.refDrag && e.pointerId === this.refDrag.pointer) {
      const { ref } = this.refDrag
      this.refDrag = null
      this.out.ref.cancel()
      this.saveRef(ref, false)
    }
    if (this.fingerUp?.pointer === e.pointerId) this.fingerUp = null
    if (this.pointers.size < 2) this.pinch = null
    // Letting go: the cursor shows what is under it again.
    if (!this.pointers.size && e.pointerType === 'mouse') this.hover(...this.pos(e))
    // The next press is a new gesture, for undo.
    if (!this.pointers.size) {
      this.inPress = false
      this.pressId++
    }
  }

  // The world point a pointer carrying images, notes or trays (without pieces) holds them at: with a
  // finger, above it, like held pieces (see updatePivot()), easing up as they start to move.
  fingerAt(pointer: number, sx: number, sy: number): Vec2 {
    if (!this.touches.has(pointer)) return this.toWorld(sx, sy)
    let f = this.fingerUp
    if (f?.pointer !== pointer) f = this.fingerUp = { pointer, sx, sy, value: 0 }
    f.sx = sx
    f.sy = sy
    if (f.value < 1) this.invalidateView()
    return this.toWorld(sx, sy - TOUCH_LIFT * f.value)
  }

  // The selection box on the screen, [x0, y0, x1, y1]. Started in a tray, it stays inside it.
  marqueeBox(m: Marquee): Rect4 {
    const box: Rect4 = [Math.min(m.sx0, m.sx), Math.min(m.sy0, m.sy), Math.max(m.sx0, m.sx), Math.max(m.sy0, m.sy)]
    const t = m.tray && this.trays.find((x) => x.id === m.tray)
    if (!t) return box
    const [x0, y0] = this.toScreen(t.x, t.y)
    const [x1, y1] = this.toScreen(t.x + t.w, t.y + t.h)
    const cx = (v: number) => Math.min(x1, Math.max(x0, v))
    const cy = (v: number) => Math.min(y1, Math.max(y0, v))
    return [cx(box[0]), cy(box[1]), cx(box[2]), cy(box[3])]
  }

  // Selects every group with a piece centre inside the box: started in a tray, of the pieces in it, and
  // otherwise of those in no tray. Also called when the camera moves.
  updateMarquee() {
    const m = this.marquee!
    ;[m.sx0, m.sy0] = this.toScreen(m.wx0, m.wy0)
    const [bx0, by0, bx1, by1] = this.marqueeBox(m)
    const [ax, ay] = this.toWorld(bx0, by0)
    const [bx, by] = this.toWorld(bx1, by1)
    const trays = new Set(this.trays.map((t) => t.id))
    const hit: number[] = []
    for (let i = 0; i < this.n; i++) {
      const x = this.x[i]
      const y = this.y[i]
      if (x < ax || x > bx || y < ay || y > by) continue
      const t = this.tray[i]
      if ((t !== null && trays.has(t) ? t : null) === m.tray) hit.push(i)
    }
    const next = this.withGroups(hit)
    for (const i of m.base) next.add(i)
    // Images and notes count when their centre is inside the box, like pieces.
    const inside = (x: number, y: number) => x >= ax && x <= bx && y >= ay && y <= by
    const refs = new Set(m.baseRefs)
    // Trays cover the images.
    if (!m.tray) for (const r of this.refs) if (inside(r.x, r.y)) refs.add(r.id)
    const notes = new Set(m.baseNotes)
    for (const n of this.notes?.get() || []) if (inside(n.x + n.w / 2, n.y + n.h / 2)) notes.add(n.id)
    // Most moves change nothing but the box itself, which is cheap to draw.
    if (sameSet(next, this.sel) && sameSet(refs, this.selRefs) && sameSet(notes, this.selNotes)) return this.invalidateOverlay()
    this.setSelection(next, refs, notes)
  }

  onWheel(e: LegacyWheelEvent) {
    e.preventDefault()
    this.followPane(e)
    this.camAnim = null
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
    // Two fingers on a trackpad move the table; a pinch (which arrives with ctrlKey) or a mouse
    // wheel zooms. A trackpad scrolls in pixels and, in Chrome and Safari, reports wheelDeltaY as
    // exactly -3 times deltaY; a sideways scroll is a trackpad too. Once seen, the rest of that
    // gesture's events count as trackpad as well.
    const now = performance.now()
    if (!e.ctrlKey && e.deltaMode === 0 && (e.deltaX || (e.wheelDeltaY ? e.wheelDeltaY === -3 * e.deltaY : true)))
      this.trackpadUntil = now + 300
    if (!e.ctrlKey && now < this.trackpadUntil!) {
      if (e.deltaMode === 0) this.trackpadUntil = now + 300
      this.cam.x += (e.deltaX * unit) / this.cam.z
      this.cam.y += (e.deltaY * unit) / this.cam.z
      this.clampCam()
      this.follow()
      return this.invalidateView()
    }
    const [sx, sy] = this.pos(e)
    const dy = Math.max(-200, Math.min(200, e.deltaY * unit))
    this.zoomAt(sx, sy, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)))
    if (this.marquee) this.updateMarquee()
    if (this.drag) {
      // Zooming while holding pieces carries them along: that's a drag, not a click.
      this.drag.moved = true
      this.updatePivot()
    }
  }

  // Escape, with nothing open over the table: stops trimming, clears the selection or leaves focus mode. Returns
  // whether it was for the table (it is while pieces are held, though it does nothing then).
  escape() {
    if (this.trim) {
      this.endTrim()
      return true
    }
    if (this.drag) return true
    if (!this.selCount && !this.refSel && !this.traySel && !this.selRefs.size && !this.selNotes.size) {
      if (!this.focus?.on) return false
      this.focusTray(null)
      return true
    }
    if (this.selCount) this.setSelection(new Set())
    this.selectRef(null)
    this.selectTray(null)
    return true
  }

  // Whether R renames the selected tray, rather than doing what it does elsewhere.
  renamesOnR() {
    return !!this.traySel && !this.sel.size
  }

  onKey(e: KeyboardEvent) {
    // Windows over the board keep the keyboard.
    if (e.defaultPrevented || isTyping(e) || overlays.modalOpen() || this.host?.inert) return
    const target = e.target as Element | null
    if (e.key === ' ' && target?.closest?.('button, [role="menuitem"]')) return
    if (target?.closest?.('[role="menu"]') && e.key.startsWith('Arrow')) return
    if ((e.key === 'Delete' || e.key === 'Backspace') && !this.refDrag && !this.drag && !this.carry && !this.traySize) {
      if (!this.refSel && !this.traySel && !this.selRefs.size && !this.selNotes.size) return
      e.preventDefault()
      return this.removeSelected()
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
    // Cmd/Ctrl+A selects everything on the table or in the tray, rather than the page's text.
    if ((e.metaKey || e.ctrlKey) && !e.altKey && key === 'a' && !this.drag) {
      e.preventDefault()
      return this.selectAll()
    }
    // Cmd/Ctrl+Z undoes, with shift (or Ctrl+Y) redoes.
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === 'z' || key === 'y') && !this.drag) {
      e.preventDefault()
      return key === 'y' || e.shiftKey ? this.redo() : this.undo()
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    // Arrow keys and WASD move around the table while held, also while carrying pieces.
    if (PAN_KEYS[key]) {
      e.preventDefault()
      this.camAnim = null
      this.panKeys.add(key)
      this.invalidate()
      return
    }
    // While holding pieces: space turns them, G gathers the carried groups.
    if (this.drag) {
      if (key !== ' ' && key !== 'g') return
      e.preventDefault()
      if (e.repeat) return
      return key === ' ' ? this.spin(1, e.shiftKey) : this.gather(e.shiftKey)
    }
    // A number with pieces selected sends them to the tray with that number; otherwise it goes there.
    if (/^[1-9]$/.test(key)) {
      if (this.sel.size) {
        e.preventDefault()
        if (!e.repeat) this.sendToTray(+key)
      } else if (!e.repeat && this.goToTray(+key)) e.preventDefault()
      return
    }
    // R with a tray selected opens its menu with the name ready to type over.
    if (key === 'r' && this.renamesOnR()) {
      e.preventDefault()
      if (!e.repeat) this.renameTray(this.traySel!)
      return
    }
    // With a selection on the table (or a tray selected), space turns the pieces where they lie
    // (shift: all as one) and G sorts them into a grid (shift: in random order).
    if ((key === ' ' || key === 'g') && (this.sel.size || this.traySel)) {
      e.preventDefault()
      if (!e.repeat) key === 'g' ? this.sortSelection(e.shiftKey) : this.rotateSelection(1, e.shiftKey)
    }
  }

  // Groups only form through grid neighbours, so a piece is connected iff a neighbour shares its
  // group. The other cells of a long piece don't count: they came that way.
  connected(i: number) {
    const g = this.g[i]
    const u = this.unit
    return neighbours(i, this.room.cols, this.room.rows).some((q) => this.g[q] === g && (!u || u[q] !== u[i]))
  }

  // Hovering a connected piece shows who connected it.
  hover(sx: number, sy: number) {
    if (this.trim) {
      this.canvas.style.cursor = 'crosshair'
      this.setHighlight(null)
      return this.showTip(this.trim.box ? null : { text: 'Drag over the image to pick the part to keep', sx, sy })
    }
    if (this.drawMode) {
      this.canvas.style.cursor = 'crosshair'
      this.setHighlight(null)
      this.setHovered(null)
      return this.showTip(null)
    }
    let { rh, th, i } = this.pick(sx, sy)
    // With alt, a press in a tray takes the tray.
    if (this.alt && th) {
      th = { tray: th.tray, part: 'edge' }
      i = -1
    }
    // The buttons stand out over the edge, so a tray or image stays hovered while over them.
    const b = this.trayButtonAt(sx, sy)
    const rb = !b && this.refButtonAt(sx, sy)
    if (!b && !rb) this.setHovered(this.hoverKey({ rh, th }))
    if (b) {
      this.canvas.style.cursor = 'pointer'
      this.setHighlight(null)
      if (b.kind === 'menu') return this.showTip(null)
      const text = b.tray.auto ? 'Auto sort is on: pieces put in this workspace sort themselves' : 'Auto sort: sort the pieces put in this workspace'
      return this.showTip({ text, sx, sy })
    }
    if (rb) {
      this.canvas.style.cursor = 'pointer'
      this.setHighlight(null)
      return this.showTip(null)
    }
    // A tray name that was cut short shows in full.
    const nm = [...(this.trayNames?.values() || [])].find((n) => sx >= n.rect[0] && sx <= n.rect[2] && sy >= n.rect[1] && sy <= n.rect[3])
    if (nm && (!th || i < 0)) {
      this.canvas.style.cursor = this.cursorFor(-1, null, th)
      this.setHighlight(null)
      return this.showTip({ text: nm.text, sx, sy })
    }
    // Shift over an image: a drag resizes it from the nearest corner, so the cursor says so.
    if (this.shift && i < 0 && rh?.mode === 'move') {
      const [x0, y0, x1, y1] = this.refRect(rh.ref)
      rh = { ref: rh.ref, mode: 'resize', cx: sx > (x0 + x1) / 2 ? 1 : 0, cy: sy > (y0 + y1) / 2 ? 1 : 0 }
    }
    this.canvas.style.cursor = this.cursorFor(this.done ? -1 : i, rh, th)
    let hl: Highlight | null = null
    if (i >= 0 && this.by[i] && this.connected(i)) {
      const ids = this.cellsOf(i)
      hl = { key: `p:${ids[0]}`, ids, text: this.nameOf(this.by[i]!) }
    }
    this.setHighlight(hl)
    // Hovering a reference image (not covered by a piece) shows who put it there.
    const text = hl ? hl.text : i < 0 && rh?.ref.author ? this.nameOf(rh.ref.author) : null
    this.showTip(text ? { text, sx, sy } : null)
  }

  // Shift pressed or let go: the cursor over an image changes with it, if nothing is being held.
  setShift(e: KeyboardEvent) {
    if (e.key !== 'Shift' || this.shift === e.shiftKey) return
    this.shift = e.shiftKey
    if (!this.pointers.size && this.pointerAt && this.canvas.matches(':hover')) this.hover(...this.pointerAt)
  }

  // An open hand over anything that can be dragged, like on notes; it closes while dragging.
  cursorFor(i: number, rh: RefHit | null | undefined, th: TrayHit | null | undefined) {
    if (rh?.mode === 'resize') return rh.cx === rh.cy ? 'nwse-resize' : 'nesw-resize'
    if (i < 0 && th?.part === 'corner') return th.cx === th.cy ? 'nwse-resize' : 'nesw-resize'
    return i >= 0 || rh || (th && th.part !== 'floor') ? 'grab' : ''
  }

  setHighlight(hl: Highlight | null) {
    if (hl?.key === this.hl?.key) return
    this.hl = hl
    this.out.marks.call()
    this.invalidateView()
  }

  showTip(t: Tip | null) {
    const el = this.tooltip
    if (!el) return
    if (!t) {
      el.style.opacity = '0'
      return
    }
    if (el.textContent !== t.text) el.textContent = t.text
    const x = t.sx + this.ox
    const y = t.sy + this.oy
    const left = x + 14 + el.offsetWidth < this.rect.width ? x + 14 : Math.max(4, x - el.offsetWidth - 14)
    const top = y + 16 + el.offsetHeight < this.rect.height ? y + 16 : Math.max(4, y - el.offsetHeight - 8)
    el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
    el.style.opacity = '1'
  }

  // ---- dragging -----------------------------------------------------------

  // tray: the pieces are riding along with a moved tray, so they aren't outlined as carried.
  startDrag(ids: number[], wx: number, wy: number, pointer: number, sx: number, sy: number, tray = false) {
    if (!ids.length) return
    const set = new Set(ids)
    this.toTop(set)
    this.drag = {
      ids,
      set,
      pointer,
      tray,
      touch: this.touches.has(pointer),
      sx,
      sy,
      px: wx,
      py: wy,
      // From where each piece is going: a group picked up while some of its pieces are still easing
      // into place (just snapped, here or by someone else) is carried as it will be, not bent.
      ox: ids.map((j) => this.target(j)[0] - wx),
      oy: ids.map((j) => this.target(j)[1] - wy),
      r0: ids.map((j) => this.r[j]),
      k: 0,
      angle: 0,
      // Per piece: the centre of its module and the part of a spin still animating (radians).
      cx: new Float64Array(ids.length),
      cy: new Float64Array(ids.length),
      sa: new Float64Array(ids.length),
      // Per piece: the part of a gather (G) still animating, as an offset in world units.
      tx: new Float64Array(ids.length),
      ty: new Float64Array(ids.length),
      spinning: false,
      // A press that neither moves nor turns anything is a click.
      sx0: sx,
      sy0: sy,
      moved: false,
      mx: 0,
      my: 0,
    }
    const d0 = this.drag
    for (let j = 0; j < ids.length; j++) {
      d0.mx += d0.ox[j] / ids.length
      d0.my += d0.oy[j] / ids.length
    }
    ids.forEach((i, j) => {
      // A piece picked up while still turning on the table finishes the turn in the hand.
      const t = this.turns.get(i)
      if (t) {
        d0.cx[j] = t.self ? d0.ox[j] : t.cx - wx
        d0.cy[j] = t.self ? d0.oy[j] : t.cy - wy
        d0.sa[j] = t.a
        d0.spinning = true
      }
      this.turns.delete(i)
      this.moving.delete(i)
    })
    const keep =this.lift && this.lift.ids.length === ids.length && set.has(this.lift.ids[0])
    // Pieces riding in a moved tray aren't lifted themselves: the tray is (see raise()).
    this.lift = { ids, set, value: keep ? this.lift!.value : 0, target: 1, px: wx, py: wy, angle: 0, tray }
    this.hold()
    const d = this.drag
    this.send({ type: 'grab', ids, ox: d.ox.map(r2), oy: d.oy.map(r2), r0: d.r0, px: r2(wx), py: r2(wy), tray: tray || undefined })
    this.out.live.ran()
    this.invalidate()
  }

  updatePivot() {
    const d = this.drag!
    // A finger holds the pieces above itself, easing up as they lift.
    const up = d.touch && this.lift ? (TOUCH_LIFT * this.lift.value) : 0
    const [wx, wy] = this.toWorld(d.sx, d.sy - up)
    const { x0, y0, x1, y1 } = this.bounds
    d.px = Math.min(x1, Math.max(x0, wx))
    d.py = Math.min(y1, Math.max(y0, wy))
    this.lift!.px = d.px
    this.lift!.py = d.py
    this.moveCarry(d.px, d.py)
  }

  // Turns each carried module a quarter around its own centre, leaving the modules where they are.
  // With whole, everything carried turns together around its common centre instead.
  spin(dir: number, whole = false) {
    const d = this.drag
    if (!d) return
    const at = new Map(d.ids.map((i, j) => [i, j]))
    const sets = whole ? [d.ids.map((_, j) => j)] : this.modules(d.ids).map((m) => m.map((i) => at.get(i)!))
    for (const js of sets) {
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const j of js) {
        x0 = Math.min(x0, d.ox[j])
        y0 = Math.min(y0, d.oy[j])
        x1 = Math.max(x1, d.ox[j])
        y1 = Math.max(y1, d.oy[j])
      }
      const cx = (x0 + x1) / 2
      const cy = (y0 + y1) / 2
      for (const j of js) {
        const [rx, ry] = rot(d.ox[j] - cx, d.oy[j] - cy, dir)
        d.ox[j] = cx + rx
        d.oy[j] = cy + ry
        ;[d.tx[j], d.ty[j]] = rot(d.tx[j], d.ty[j], dir)
        d.r0[j] = mod4(d.r0[j] + dir)
        d.cx[j] = cx
        d.cy[j] = cy
        d.sa[j] -= dir * Q
      }
    }
    d.spinning = true
    d.moved = true
    // Other players get the new offsets as a fresh grab that keeps the current turn.
    this.send({ type: 'grab', ids: d.ids, ox: d.ox.map(r2), oy: d.oy.map(r2), r0: d.r0, px: r2(d.px), py: r2(d.py), k: d.k })
    this.invalidateView()
  }

  // G while holding several groups: pulls them together in a grid around the pointer, none overlapping.
  // With shuffle (shift), the groups go in random order.
  gather(shuffle = false) {
    const d = this.drag
    if (!d) return
    const at = new Map(d.ids.map((i, j) => [i, j]))
    const mods = this.modules(d.ids).map((m) => m.map((i) => at.get(i)!))
    if (mods.length < 2) return
    const e = packExtent(this.geo)
    const boxes = mods.map((js) => {
      const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
      for (const j of js) {
        b.x0 = Math.min(b.x0, d.ox[j] - e)
        b.y0 = Math.min(b.y0, d.oy[j] - e)
        b.x1 = Math.max(b.x1, d.ox[j] + e)
        b.y1 = Math.max(b.y1, d.oy[j] + e)
      }
      return b
    })
    const spots = pack(boxes, this.geo.S, shuffle)
    mods.forEach((js, m) => {
      const b = boxes[m]
      const dx = spots[m][0] - (b.x0 + b.x1) / 2
      const dy = spots[m][1] - (b.y0 + b.y1) / 2
      for (const j of js) {
        d.ox[j] += dx
        d.oy[j] += dy
        d.cx[j] += dx
        d.cy[j] += dy
        d.tx[j] -= dx
        d.ty[j] -= dy
      }
    })
    d.spinning = true
    d.moved = true
    this.send({ type: 'grab', ids: d.ids, ox: d.ox.map(r2), oy: d.oy.map(r2), r0: d.r0, px: r2(d.px), py: r2(d.py), k: d.k })
    this.invalidateView()
  }

  // Snaps each module on its own, then eases every piece the snap moved from where it was.
  snapModules(mods: number[][]) {
    const x0 = this.x.slice()
    const y0 = this.y.slice()
    const g0 = this.g.slice()
    const changed = new Set<number>()
    const held = this.heldGroups()
    for (const m of mods) for (const j of this.snap(m, undefined, held)) changed.add(j)
    for (const i of changed) {
      if (this.x[i] === x0[i] && this.y[i] === y0[i]) continue
      this.moving.set(i, [this.x[i], this.y[i]])
      this.x[i] = x0[i]
      this.y[i] = y0[i]
    }
    this.joined(g0, changed, true)
    return changed
  }

  // After pieces moved (ids) and the groups were g0 before: finds every new seam, where two
  // neighbours that were apart are now in one group, and marks it with a burst and a sound.
  joined(g0: Int32Array, ids: Iterable<number>, local: boolean) {
    const set: Set<number> = ids instanceof Set ? ids : new Set(ids)
    const seams: Vec2[] = []
    for (const i of set) {
      for (const q of neighbours(i, this.room.cols, this.room.rows)) {
        if (this.g[q] !== this.g[i] || g0[q] === g0[i]) continue
        // Both moved: count the seam once.
        if (q < i && set.has(q)) continue
        const [x1, y1] = this.target(i)
        const [x2, y2] = this.target(q)
        seams.push([(x1 + x2) / 2, (y1 + y2) / 2])
      }
    }
    if (!seams.length) return
    this.onSnap?.({ seams: seams.length, local })
    if (calmMotion()) return
    // A long edge joining at once gets a few bursts spread along it, not one per seam.
    const step = Math.max(1, seams.length / MAX_POPS)
    const t0 = performance.now() + POP_DELAY
    for (let k = 0; k < seams.length; k += step) {
      const [x, y] = seams[Math.floor(k)]
      this.pops.push({ x, y, t0: t0 + (k / step) * 25, a: Math.random() * Math.PI })
    }
    this.invalidate()
  }

  // Space with a selection: turns each selected module a quarter around its centre, on the table.
  // With whole (shift), the selection turns as one around its common centre.
  rotateSelection(dir: number, whole = false) {
    if (this.guard && !this.guard()) return
    const ids = this.freeSelection()
    if (!ids.length) return
    this.settle(ids)
    const mods = this.modules(ids)
    const turned: Spin[] = []
    for (const m of whole ? [ids] : mods) {
      const b = this.bbox(m, 0)
      const cx = (b.x0 + b.x1) / 2
      const cy = (b.y0 + b.y1) / 2
      const t: Turn = { cx, cy, a: (this.turns.get(m[0])?.a || 0) - dir * Q }
      for (const i of m) {
        const [rx, ry] = rot(this.x[i] - cx, this.y[i] - cy, dir)
        this.x[i] = cx + rx
        this.y[i] = cy + ry
        this.r[i] = mod4(this.r[i] + dir)
        this.turns.set(i, t)
      }
      turned.push({ ids: m, cx: r2(cx), cy: r2(cy), d: dir })
    }
    // Pieces in a tray that sorts itself, or turned with their tray, turn where they lie and don't snap
    // to anything.
    const inTray = new Set(this.trays.flatMap((t) => (t.auto || !this.sel.size ? t.pieces : [])))
    const changed = this.snapModules(mods.filter((m) => !m.some((i) => inTray.has(i))))
    for (const i of ids) changed.add(i)
    this.fitTraysOf(ids)
    this.commit(changed, turned)
  }

  // Lays the selected modules out in a square grid, centred where the selection lies now, each near
  // where it lies (see pack). With shuffle (shift), in random order instead. With a tray given, or one
  // selected on its own, everything in it, in its middle.
  sortSelection(shuffle = false, tray: Tray | null = null) {
    if (this.guard && !this.guard()) return
    const whole = tray || (!this.sel.size && this.trays.find((t) => t.id === this.traySel)) || null
    const ids = whole ? this.trayPieces(whole) : this.freeSelection(true)
    if (!ids.length) return
    this.settle(ids)
    const mods = this.modules(ids)
    if (whole) this.landTray(whole)
    const all = whole ? { x0: whole.x, y0: whole.y, x1: whole.x + whole.w, y1: whole.y + whole.h } : this.bbox(ids, 0)
    const cx = (all.x0 + all.x1) / 2
    const cy = (all.y0 + all.y1) / 2
    const boxes = mods.map((m) => this.bbox(m, packExtent(this.geo)))
    const spots = pack(boxes, this.geo.S, shuffle)
    const x0 = this.x.slice()
    const y0 = this.y.slice()
    mods.forEach((m, k) => {
      const b = boxes[k]
      const dx = cx + spots[k][0] - (b.x0 + b.x1) / 2
      const dy = cy + spots[k][1] - (b.y0 + b.y1) / 2
      for (const i of m) {
        this.x[i] += dx
        this.y[i] += dy
      }
    })
    const changed = this.snapModules(mods)
    // Ease everything from where it was, not just what the snap moved.
    for (const i of ids) {
      if (!this.moving.has(i)) this.moving.set(i, [this.x[i], this.y[i]])
      this.x[i] = x0[i]
      this.y[i] = y0[i]
    }
    this.toTop(new Set(ids))
    this.fitTraysOf(ids)
    this.commit(changed)
  }

  // Tells everyone where these pieces ended up (after a drop, turn or sort) and updates the rest.
  // turns: the spins around a point that got them there ({ ids, cx, cy, d }), so others can show them.
  commit(changed: Iterable<number>, turns?: Spin[], record = true, undo = false) {
    // Pieces that only changed tray go too.
    if (this.trayChanged.size) {
      changed = new Set([...changed, ...this.trayChanged])
      this.trayChanged.clear()
    }
    this.growSelection()
    const items = this.track(changed)
    if (record && items.length) this.queue({ items })
    this.notifyHistory()
    this.send({
      type: 'moves',
      undo: undo || undefined,
      turns,
      pieces: [...changed].map((i) => {
        const [x, y] = this.moving.get(i) || [this.x[i], this.y[i]]
        return { i, x, y, r: this.r[i], g: this.g[i], by: this.by[i], t: this.trayOf(i) }
      }),
    })
    this.checkGroups(new Set([...changed].map((i) => this.g[i])))
    this.invalidate()
    this.checkComplete(true)
  }

  // Lists each tray's pieces from this.tray, in the order they went in.
  syncTrays() {
    const lists = new Map(this.trays.map((t): [string, number[]] => [t.id, []]))
    for (let i = 0; i < this.n; i++) if (this.tray[i] !== null) lists.get(this.tray[i]!)?.push(i)
    for (const t of this.trays) t.pieces = lists.get(t.id)!.sort((a, b) => this.trayAt[a] - this.trayAt[b] || a - b)
  }

  // The tray a piece is in, if that tray is here.
  trayOf(i: number) {
    const id = this.tray[i]
    return id !== null && this.trays.some((t) => t.id === id) ? id : null
  }

  // This player puts pieces in a tray (its id, null: none), after any already in it. Sent with the
  // next commit(). Returns the trays that gained or lost pieces.
  setTray(ids: Iterable<number>, id: string | null) {
    const touched = new Set<Tray>()
    const into = id === null ? null : this.trays.find((t) => t.id === id)
    let at = Date.now()
    for (const i of into?.pieces || []) at = Math.max(at, this.trayAt[i] + 1)
    let n = 0
    for (const i of ids) {
      if (this.tray[i] === id) continue
      const from = this.trays.find((t) => t.id === this.tray[i])
      if (from) touched.add(from)
      this.tray[i] = id
      this.trayAt[i] = at
      this.trayChanged.add(i)
      n++
    }
    if (!n) return touched
    if (into) touched.add(into)
    this.syncTrays()
    return touched
  }

  // Which tray each piece lies in now.
  trayMap() {
    const m = new Map<number, string>()
    for (const t of this.trays) for (const i of t.pieces) m.set(i, t.id)
    return m
  }

  trackTrays() {
    this.shTray = this.trayMap()
  }

  // Compares the pieces with the snapshot and returns what changed, as { i, b, a } (before and after).
  // The snapshot catches up.
  track(changed: Iterable<number>) {
    const sh = this.sh
    const now = this.trayMap()
    const items: PieceChange[] = []
    for (const i of changed) {
      const [x, y] = this.moving.get(i) || [this.x[i], this.y[i]]
      const a: Look = { x, y, r: this.r[i], g: this.g[i], t: now.get(i) || null }
      const b: Look = { x: sh.x[i], y: sh.y[i], r: sh.r[i], g: sh.g[i], t: this.shTray.get(i) || null }
      sh.x[i] = x
      sh.y[i] = y
      sh.r[i] = a.r
      sh.g[i] = a.g
      if (a.t) this.shTray.set(i, a.t)
      else this.shTray.delete(i)
      if (!sameLook(a, b)) items.push({ i, a, b })
    }
    return items
  }

  notifyHistory() {
    this.onHistory?.({ undo: this.hist.undo.length > 0, redo: this.hist.redo.length > 0 })
  }

  // ---- history of images, trays, notes and the selection ----------------------

  // Remembers what an image, tray or note looked like (obj, or null once it is gone) as a change
  // of this player's, which undo can reverse. extra is merged into what it was before.
  trackObj(kind: ObjKind, id: string, obj: ObjSnap | null, extra?: object) {
    const sh = this.objSh[kind]
    const b = sh.get(id) || null
    const a = snapObj(obj)
    if (a) sh.set(id, a)
    else sh.delete(id)
    if (this.replaying || sameObj(a, b)) return
    this.queue({ objs: [{ kind, id, b: b && extra ? { ...b, ...extra } : b, a }] })
  }

  // The same, for a change someone else made: nothing to undo here, just keeps up.
  seen(kind: ObjKind, id: string, obj: ObjSnap | null) {
    if (obj) this.objSh[kind].set(id, snapObj(obj)!)
    else this.objSh[kind].delete(id)
  }

  resetSeen(kind: ObjKind, list: ObjSnap[]) {
    this.objSh[kind] = new Map(list.map((o): [string, ObjSnap] => [o.id, snapObj(o)!]))
  }

  // Everything changed in one go (the same moment) is one step to undo.
  queue(part: { items?: PieceChange[]; objs?: ObjChange[] }) {
    if (!this.pend) {
      this.pend = { items: [], objs: [], press: this.inPress ? this.pressId : null }
      queueMicrotask(() => this.flush())
    }
    if (part.items) this.pend.items.push(...part.items)
    if (part.objs) this.pend.objs.push(...part.objs)
  }

  flush() {
    const q = this.pend
    this.pend = null
    if (!q) return
    // A drop can also sort a tray or turn the finished puzzle upright. Undo
    // needs the original state and redo the final one, never a step between.
    const pieces = new Map<number, PieceChange>()
    for (const item of q.items) {
      const first = pieces.get(item.i)
      if (first) first.a = item.a
      else pieces.set(item.i, item)
    }
    const objects = new Map<string, ObjChange>()
    for (const obj of q.objs) {
      const key = objKey(obj.kind, obj.id)
      const first = objects.get(key)
      if (first) first.a = obj.a
      else objects.set(key, obj)
    }
    q.items = [...pieces.values()].filter(({ a, b }) => !sameLook(a, b))
    q.objs = [...objects.values()].filter(({ a, b }) => !sameObj(a, b))
    if (!q.items.length && !q.objs.length) return
    const h = this.hist
    const now = performance.now()
    const top = h.undo[h.undo.length - 1]
    // Selecting what is then moved, in the same press, is part of that move.
    if (top?.sel && q.press !== null && top.press === q.press) h.undo.pop()
    else if (top && !top.sel && !q.items.length && q.objs.length === 1 && top.objs.length === 1 && !top.items.length && now - top.t < 10000) {
      // Typing in a note is one step, not one per pause.
      const o = q.objs[0]
      const t = top.objs[0]
      if (o.kind === 'note' && t.kind === 'note' && o.id === t.id && o.b && o.a && t.b && t.a &&
          sameObj(t.a, o.b) && sameObj({ ...o.a, text: '' }, { ...o.b, text: '' }) &&
          sameObj({ ...t.a, text: '' }, { ...t.b, text: '' })) {
        t.a = o.a
        top.t = now
        h.redo.length = 0
        return this.notifyHistory()
      }
    }
    h.undo.push({ items: q.items, objs: q.objs, t: now })
    if (h.undo.length > HISTORY) h.undo.shift()
    h.redo.length = 0
    this.notifyHistory()
  }

  // Called from setSelection with what was selected before.
  recordSel(before: SelSnap) {
    const after = snapSel(this)
    if (sameSel(before, after)) return
    const h = this.hist
    const press = this.inPress ? this.pressId : null
    const top = h.undo[h.undo.length - 1]
    // Dragging out a box is one selection, not one per move.
    if (press !== null && top?.sel && top.press === press) {
      top.sel.a = after
      if (sameSel(top.sel.a, top.sel.b)) h.undo.pop()
    } else h.undo.push({ sel: { b: before, a: after }, press })
    if (h.undo.length > HISTORY) h.undo.shift()
    this.notifyHistory()
  }

  undo() {
    this.stepHistory(this.hist.undo, this.hist.redo, 'a', 'b')
  }

  redo() {
    this.stepHistory(this.hist.redo, this.hist.undo, 'b', 'a')
  }

  // Puts an image, tray or note into the state v (null: gone).
  applyObj(kind: ObjKind, id: string, v: ObjSnap | null) {
    if (kind === 'note') {
      if (!this.notes) return
      if (v) this.notes.put(v)
      else this.notes.remove([id])
      this.seen('note', id, v)
      return
    }
    const list = kind === 'ref' ? this.refs : this.trays
    const cur = list.find((o) => o.id === id)
    if (!v) return cur && (kind === 'ref' ? this.removeRef(id) : this.removeTray(id))
    if (kind === 'ref') {
      if (cur) Object.assign(cur, v)
      else this.refs.push({ ...(v as Ref) })
      this.saveRef((cur as Ref) || this.refs[this.refs.length - 1], false)
      return
    }
    const { pieces, ...rest } = v as Tray
    if (cur) {
      Object.assign(cur, rest)
      this.saveTray(cur as Tray, false)
      return
    }
    // A tray that was removed comes back with its number if that is still free. Its pieces come back
    // with the rest of the step (those nobody moved since), see stepHistory().
    const t: Tray = { ...rest, pieces: [] }
    if (t.num && this.trays.some((x) => x.num === t.num)) t.num = this.freeTrayNum()
    this.trays.push(t)
    this.syncTrays()
    this.growTray(t)
    this.saveTray(t, false)
  }

  // Takes the latest entry off one stack and puts it back, onto the other. Pieces, images, trays
  // and notes someone else has changed since, or pieces they are holding now, stay as they are. An
  // entry with nothing left to restore is dropped, and the next one is tried.
  stepHistory(from: HistoryStep[], to: HistoryStep[], expect: 'a' | 'b', set: 'a' | 'b') {
    if (this.drag || this.carry || this.refDrag || this.traySize || !from.length) return
    if (this.guard && !this.guard()) return
    const sh = this.sh
    const now = performance.now()
    while (from.length) {
      const e = from.pop()!
      if (e.sel) {
        // Skip a selection that is the one we have anyway, so a press always does something.
        const v = e.sel[set]
        if (sameSel(v, snapSel(this))) continue
        this.noSelHistory = true
        this.selectRef(null)
        this.selectTray(null)
        this.setSelection(new Set(v.p), new Set([...v.r].filter((id) => this.refs.some((r) => r.id === id))), new Set(v.n))
        this.noSelHistory = false
        to.push(e)
        return this.notifyHistory()
      }
      const objs = e.objs.filter((o) => sameObj(this.objSh[o.kind].get(o.id) || null, o[expect]))
      const items = e.items.filter((it) => {
        const w = it[expect]
        return (
          !(this.held.get(it.i)! > now) &&
          sameLook({ x: sh.x[it.i], y: sh.y[it.i], r: sh.r[it.i], g: sh.g[it.i], t: this.shTray.get(it.i) || null }, w)
        )
      })
      if (!items.length && !objs.length) continue
      this.replaying = true
      for (const o of objs) this.applyObj(o.kind, o.id, o[set])
      const ids = items.map((it) => it.i)
      this.settle(ids)
      // Pieces by the tray they go back into.
      const into = new Map<string | null, number[]>()
      for (const { i, [set]: v } of items) {
        if (Math.hypot(v.x - this.x[i], v.y - this.y[i]) > 1e-6) this.moving.set(i, [v.x, v.y])
        const d = ((v.r - this.r[i] + 5) % 4) - 1
        if (d) this.turns.set(i, { self: true, a: -d * Q })
        this.r[i] = v.r
        this.regroup(i, v.g)
        const t = v.t && this.trays.some((x) => x.id === v.t) ? v.t : null
        if (this.trayOf(i) !== t) {
          if (!into.has(t)) into.set(t, [])
          into.get(t)!.push(i)
        }
      }
      const touched = new Set<Tray>()
      for (const [t, list] of into) for (const tray of this.setTray(list, t)) touched.add(tray)
      if (ids.length) this.toTop(new Set(ids))
      this.refitTrays(touched)
      this.trackTrays()
      this.replaying = false
      to.push({ items, objs, t: now })
      if (ids.length) {
        this.noSelHistory = true
        this.setSelection(new Set(ids))
        this.noSelHistory = false
        this.commit(new Set(ids), undefined, false, set === 'b')
      } else if (this.trayChanged.size) {
        // A tray that went again took its pieces out of it.
        this.commit(new Set(), undefined, false)
      } else {
        this.invalidate()
        this.notifyHistory()
      }
      return
    }
    this.notifyHistory()
  }

  // The moment the last piece goes in, by anyone: tell the page and bring the whole jigsaw into view.
  // local: this player's own move finished it, so this player tidies up (see finish()).
  checkComplete(local = false) {
    const done = this.isComplete()
    const was = this.done
    this.done = done
    if (done === was) return
    clearTimeout(this.fitTimer)
    this.onComplete?.(done)
    if (done) {
      if (local) this.finish()
      // Once the last pieces have eased into place.
      this.fitTimer = setTimeout(() => this.fit(), 900)
    }
  }

  // The jigsaw is done: it turns the right way up, and the trays and images are cleared away. Notes stay.
  finish() {
    if (this.drag) return
    const ids = Array.from({ length: this.n }, (_, i) => i)
    this.settle(ids)
    const k = (4 - this.r[0]) % 4
    if (k) {
      const b = this.bbox(ids, 0)
      const cx = (b.x0 + b.x1) / 2
      const cy = (b.y0 + b.y1) / 2
      // A quarter turn either way, or half a turn.
      const dir = k === 3 ? -1 : k
      const t = { cx, cy, a: -dir * Q }
      for (const i of ids) {
        const [rx, ry] = rot(this.x[i] - cx, this.y[i] - cy, k)
        this.x[i] = cx + rx
        this.y[i] = cy + ry
        this.r[i] = 0
        this.turns.set(i, t)
      }
      this.commit(ids, [{ ids, cx: r2(cx), cy: r2(cy), d: dir }])
    }
    for (const t of [...this.trays]) this.removeTray(t.id)
    for (const r of [...this.refs]) this.removeRef(r.id)
    // Tidying up after the final join isn't a separate selection to undo.
    this.noSelHistory = true
    this.setSelection(new Set())
    this.noSelHistory = false
    this.selectRef(null)
    this.selectTray(null)
  }

  dragState() {
    const d = this.drag!
    return d.ids.map((i, j) => {
      const [ox, oy] = rot(d.ox[j], d.oy[j], d.k)
      return { i, x: d.px + ox, y: d.py + oy, r: mod4(d.r0[j] + d.k), g: this.g[i] }
    })
  }

  // The colour each image, tray or note is outlined in because another player has it selected.
  markedBy(key: 'tray' | 'refs' | 'notes') {
    const out = new Map<string, string>()
    for (const [c, m] of this.marks) {
      const color = this.colorOf(c)
      const ids = key === 'tray' ? [m.tray] : m[key]
      for (const id of ids) if (id && !out.has(id)) out.set(id, color)
    }
    return out
  }

  markNotes() {
    this.notes?.mark(this.markedBy('notes'))
  }

  // Pulls whole groups into the selection after pieces joined, telling others if it grew.
  growSelection() {
    if (!this.sel.size) return
    const n = this.sel.size
    this.sel = this.withGroups(this.sel)
    if (this.sel.size !== n) this.out.marks.call()
  }

  // Tells the others what we have selected and hover over, so they can outline it in our colour.
  sendMarks() {
    const hl = this.hl && !this.drag ? this.hl.ids : []
    const refs = new Set(this.selRefs)
    if (this.refSel) refs.add(this.refSel)
    this.send({ type: 'marks', sel: [...this.sel], hl, refs: [...refs], notes: [...this.selNotes], tray: this.traySel, player: this.user || '' })
  }

  // Not playing (a dialog is open): others see no cursor from us until we're back.
  setAway(away: boolean) {
    if (this.away === away) return
    this.away = away
    if (away) {
      this.out.cursor.cancel()
      this.send({ type: 'cursor', hide: true })
    } else this.out.cursor.call(true)
  }

  sendCursor() {
    if (!this.pointerAt || this.away) return
    const [x, y] = this.toWorld(...this.pointerAt)
    // While dragging out a selection box, its corners go along (in world units).
    const m = this.marquee
    const b = m && Math.abs(m.sx - m.sx0) + Math.abs(m.sy - m.sy0) > 2 && this.marqueeBox(m)
    const box = b ? [...this.toWorld(b[0], b[1]), ...this.toWorld(b[2], b[3])].map(r2) : undefined
    this.send({ type: 'cursor', x: r2(x), y: r2(y), name: this.userName || '', player: this.user || '', box })
  }

  // While dragging only the pivot and rotation go over the wire; the offsets were sent with "grab".
  sendLive() {
    const d = this.drag
    if (d) this.send({ type: 'live', px: r2(d.px), py: r2(d.py), k: d.k })
  }

  drop() {
    this.out.live.cancel()
    const d = this.drag!
    const state = this.dragState()
    for (const p of state) {
      this.x[p.i] = p.x
      this.y[p.i] = p.y
      this.r[p.i] = p.r
    }
    this.drag = null

    // Each carried group snaps on its own, so unrelated groups in a selection never merge by accident.
    const g0 = this.g.slice()
    const changed = new Set<number>()
    const trayOf = this.trayMap()
    const carried = d.set
    const held = this.heldGroups()
    const onto: number[] = []
    for (const grp of this.modules(d.ids)) {
      const out: { onto?: number } = {}
      for (const j of this.snap(grp, out, held)) changed.add(j)
      if (out.onto !== undefined && !carried.has(out.onto)) onto.push(out.onto)
    }
    this.joined(g0, changed, true)

    // The landing shrinks the pieces back around the pointer, moved along with them if everything
    // moved by the same snap offset.
    const l = this.lift!
    const sdx = this.x[state[0].i] - state[0].x
    const sdy = this.y[state[0].i] - state[0].y
    const rigid = state.every((p) => Math.abs(this.x[p.i] - p.x - sdx) + Math.abs(this.y[p.i] - p.y - sdy) < 1e-6)
    if (rigid) {
      l.px = d.px + sdx
      l.py = d.py + sdy
      l.angle = d.k * Q
    }
    l.target = 0

    this.canvas.style.cursor = ''
    // Pieces carried along with their tray stay in it, wherever it's let go.
    const tray = this.carry?.trays[0] && this.trays.find((t) => t.id === this.carry!.trays[0].id)
    if (tray) {
      this.placeInTrays(d.ids, d.px, d.py, tray)
      this.keepSpin(d)
      this.keepSway(d)
      this.commit(changed)
      // Moving a whole tray doesn't sort it again.
      return
    }
    // Each group the carried pieces are in now goes in the tray its pieces that weren't carried were
    // in (those it snapped onto first), or in none. All carried, it goes by the tray under the pointer.
    const anchor = new Map<number, number>()
    for (const q of onto) if (!anchor.has(this.g[q])) anchor.set(this.g[q], q)
    for (const i of changed) if (!carried.has(i) && !anchor.has(this.g[i])) anchor.set(this.g[i], i)
    const loose: number[] = []
    const changes: (TrayChange | undefined)[] = []
    for (const grp of this.modules(d.ids)) {
      const a = anchor.get(this.g[grp[0]])
      if (a === undefined) loose.push(...grp)
      else changes.push(this.placeInTrays(grp, d.px, d.py, this.trays.find((t) => t.id === trayOf.get(a)) || null))
    }
    if (loose.length) changes.push(this.placeInTrays(loose, d.px, d.py))
    this.keepSpin(d)
    this.keepSway(d)
    this.commit(changed)
    for (const c of changes) this.autoSort(c)
  }

  // What's left of a spin when the carried pieces are let go (a quick press, turn and release, still
  // lifting) carries on as a turn on the table around each module's middle, where it lands.
  keepSpin(d: Drag) {
    if (!d.spinning) return
    const turns = new Map<string, Turn>()
    d.ids.forEach((i, j) => {
      if (Math.abs(d.sa[j]) < 0.001) return
      // The pieces of one module share their middle and what's left of their spin.
      const key = `${d.cx[j]},${d.cy[j]},${d.sa[j]}`
      let t = turns.get(key)
      if (!t) {
        const [x, y] = this.target(i)
        const [dx, dy] = rot(d.cx[j] - d.ox[j], d.cy[j] - d.oy[j], d.k)
        t = { cx: x + dx, cy: y + dy, a: d.sa[j] }
        turns.set(key, t)
      }
      this.turns.set(i, t)
    })
  }

  // What this player is moving by hand, if anything: the pointer, where it is on screen, and the
  // pivot things swing around (the pointer on the table, in world units).
  holding(): { pointer: number; sx: number; sy: number; px: number; py: number } | null {
    const d = this.drag
    if (d) return { pointer: d.pointer, sx: d.sx, sy: d.sy, px: d.px, py: d.py }
    const c = this.carry
    const cp = c?.at && this.pointers.get(c.pointer)
    if (c?.at && cp) return { pointer: c.pointer, sx: cp[0], sy: cp[1], px: c.at[0], py: c.at[1] }
    const r = this.refDrag
    const rp = r?.mode === 'move' && r.moved && this.pointers.get(r.pointer)
    if (r && rp) return { pointer: r.pointer, sx: rp[0], sy: rp[1], px: r.ref.x - r.dx, py: r.ref.y - r.dy }
    return null
  }

  // A new hand for what's just been picked up, with the middle and area of what's carried besides
  // pieces (those are counted from the drag each frame, as they can be turned).
  grip(g: { pointer: number; sx: number; sy: number; px: number; py: number }): Hand {
    const c = this.carry
    const r = this.refDrag
    const refs = new Set(c ? c.refs.map((p) => p.id) : r ? [r.ref.id] : [])
    const notes = new Set(c ? c.notes.map((p) => p.id) : [])
    const trays = new Set(c ? c.trays.map((p) => p.id) : [])
    const objs = new Set([...[...refs].map((id) => objKey('ref', id)), ...[...notes].map((id) => objKey('note', id)), ...[...trays].map((id) => objKey('tray', id))])
    const boxes: [number, number, number, number][] = []
    for (const ref of this.refs) {
      if (!refs.has(ref.id)) continue
      const [w, h] = this.refSize(ref)
      boxes.push([ref.x, ref.y, w, h])
    }
    for (const t of this.trays) if (trays.has(t.id)) boxes.push([t.x + t.w / 2, t.y + t.h / 2, t.w, t.h])
    if (notes.size) for (const n of this.notes?.get() || []) if (notes.has(n.id)) boxes.push([n.x + n.w / 2, n.y + n.h / 2, n.w, n.h])
    let mx = 0
    let my = 0
    let area = 0
    for (const [x, y, w, h] of boxes) {
      mx += (x - g.px) * w * h
      my += (y - g.py) * w * h
      area += w * h
    }
    if (area) {
      mx /= area
      my /= area
    }
    return { pointer: g.pointer, held: true, a: 0, v: 0, vx: 0, vy: 0, ax: 0, ay: 0, lx: g.sx, ly: g.sy, px: g.px, py: g.py, mx, my, area, objs }
  }

  // Swings what this player moves by hand (pieces, images, notes and trays) with the pointer's
  // movement, as if it hung from it: it trails behind the way the pointer goes, more the faster it
  // goes, and grabbed by an end it swings round behind it. When the pointer stops it swings back and
  // wobbles a little before settling; let go, it settles quickly. Returns whether still moving.
  swing(dt: number) {
    const on = this.swingHand(dt)
    // The others hear of it as it changes, and at once when it's straight again.
    const a = this.hand ? r3(this.hand.a) : 0
    if (a !== this.swaySent) this.out.sway.call(!a)
    return on
  }

  swingHand(dt: number) {
    const g = this.holding()
    let h = this.hand
    if (g && (!h || !h.held || h.pointer !== g.pointer)) h = this.hand = this.grip(g)
    if (!h) return false
    const f = dt / 1000
    const calm = calmMotion()
    if (!g || calm) {
      // Let go: what's left of the swing eases away around where it was let go, as the pieces' turn
      // does (see keepSway()).
      h.held = false
      h.a -= h.a * (calm ? 1 : ease(dt, 45))
      if (Math.abs(h.a) > 0.001) return true
      this.hand = null
      return false
    }
    // The pointer's speed, smoothed, and how fast it changes, smoothed again (screen px/s and px/s²).
    if (f > 0) {
      const k = ease(dt, 40)
      const vx = h.vx
      const vy = h.vy
      h.vx += ((g.sx - h.lx) / f - h.vx) * k
      h.vy += ((g.sy - h.ly) / f - h.vy) * k
      const ka = ease(dt, SWAY_ACC_MS)
      h.ax += ((h.vx - vx) / f - h.ax) * ka
      h.ay += ((h.vy - vy) / f - h.ay) * ka
    }
    h.lx = g.sx
    h.ly = g.sy
    h.px = g.px
    h.py = g.py
    // The lever from the pointer to the middle of what's carried, weighed by area, on screen. Pieces
    // riding in a tray count as the tray.
    const d = this.drag
    let mx = h.mx * h.area
    let my = h.my * h.area
    let area = h.area
    if (d && !d.tray) {
      const pa = d.ids.length * this.geo.w * this.geo.h
      const ca = Math.cos(d.angle)
      const sa = Math.sin(d.angle)
      mx += (d.mx * ca - d.my * sa) * pa
      my += (d.mx * sa + d.my * ca) * pa
      area += pa
    }
    const z = this.cam.z
    const lx = area ? (mx / area) * z : 0
    const ly = area ? (my / area) * z : 0
    // Held by its middle it turns hardly at all; held off it, it swings round behind the way it's
    // pulled, whichever way that is. The load's own size (its spread around its middle, rho²) makes it
    // harder to turn, so bigger loads swing less.
    const rho2 = (area * z * z) / 6
    const inertia = lx * lx + ly * ly + rho2 || 1
    const fx = -(SWAY_KICK * h.ax + SWAY_DRAG * h.vx)
    const fy = -(SWAY_KICK * h.ay + SWAY_DRAG * h.vy)
    // The push is limited, rather than the angle stopped hard, so it never bounces off a limit.
    const lim = SWAY_K * SWAY_MAX
    // Stepped finely enough to stay steady on a slow frame. The lever turns as it swings, so it comes
    // to rest trailing behind, not spinning on.
    const steps = Math.ceil(f / 0.008)
    const st = f / Math.max(1, steps)
    for (let i = 0; i < steps; i++) {
      const c = Math.cos(h.a)
      const s = Math.sin(h.a)
      const rx = lx * c - ly * s
      const ry = lx * s + ly * c
      const turn = lim * Math.tanh((rx * fy - ry * fx) / inertia / lim)
      h.v += (turn - SWAY_K * h.a - SWAY_DAMP * h.v) * st
      h.a = Math.max(-SWAY_MAX, Math.min(SWAY_MAX, h.a + h.v * st))
    }
    const still = Math.abs(h.a) < 0.0005 && Math.abs(h.v) < 0.005 && Math.hypot(h.vx, h.vy) < 2
    if (still) h.a = h.v = h.vx = h.vy = h.ax = h.ay = 0
    return !still
  }

  // Tells the others how what this player holds swings, so they see it too.
  sendSway() {
    const h = this.hand
    const a = h ? r3(h.a) : 0
    this.swaySent = a
    if (!h || !a) return this.send({ type: 'sway', a: 0 })
    this.send({
      type: 'sway',
      a,
      px: r2(h.px),
      py: r2(h.py),
      pieces: h.held && this.drag ? true : undefined,
      objs: h.objs.size ? [...h.objs] : undefined,
    })
  }

  remoteSway(msg: Extract<RemoteMessage, { type: 'sway' }>) {
    const a = typeof msg.a === 'number' && isFinite(msg.a) ? Math.max(-0.5, Math.min(0.5, msg.a)) : 0
    let r = this.rsway.get(msg.client)
    if (!a) {
      if (r) r.ta = 0
      this.invalidateView()
      return
    }
    if (typeof msg.px !== 'number' || typeof msg.py !== 'number' || !isFinite(msg.px) || !isFinite(msg.py)) return
    const ids = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 500) : [])
    if (!r) {
      r = { a: 0, ta: a, px: msg.px, py: msg.py, ex: msg.px, ey: msg.py, pieces: false, objs: new Set() }
      this.rsway.set(msg.client, r)
    }
    r.ta = a
    r.px = msg.px
    r.py = msg.py
    r.pieces = !!msg.pieces
    r.objs = ids(msg.objs)
    this.invalidateView()
  }

  // Eases other players' swings toward what they sent. Returns whether any is still moving.
  stepRemoteSways(dt: number) {
    const f = ease(dt, 40)
    const calm = calmMotion()
    for (const [id, r] of this.rsway) {
      r.a = calm ? 0 : r.a + (r.ta - r.a) * f
      r.ex += (r.px - r.ex) * f
      r.ey += (r.py - r.ey) * f
      if (!r.ta && Math.abs(r.a) < 0.001) this.rsway.delete(id)
    }
    return this.rsway.size > 0
  }

  // Another player let go of their pieces: what's left of their swing settles as a turn on the
  // table, as ours does (see keepSway()).
  dropRemoteSway(client: string, ids: number[]) {
    const r = this.rsway.get(client)
    if (!r?.pieces) return
    r.pieces = false
    if (Math.abs(r.a) < 0.001) return
    const t: Turn = { cx: r.ex, cy: r.ey, a: r.a }
    for (const i of ids) if (!this.turns.has(i)) this.turns.set(i, t)
  }

  // The pivot and angle an image, note or tray swings by, ours or another player's. Theirs turn
  // around their pointer eased, as what they move eases after it (see glideTo()).
  swayFor(kind: ObjKind, id: string): [number, number, number] | null {
    const k = objKey(kind, id)
    const h = this.hand
    if (h?.a && h.objs.has(k)) return [h.px, h.py, h.a]
    for (const r of this.rsway.values()) if (r.a && r.objs.has(k)) return [r.ex, r.ey, r.a]
    return null
  }

  // A note's swing: its own, or its tray's when it's stuck to one.
  noteSway(id: string, tray: string | null | undefined) {
    return this.swayFor('note', id) || (tray ? this.swayFor('tray', tray) : null)
  }

  // When the pieces are let go, what's left of their swing settles as a turn on the table around the
  // pointer, where they land, so they don't jump straight. The rest of the hand (see swing()) settles
  // around the same spot at the same pace.
  keepSway(d: Drag) {
    const h = this.hand
    if (!h || Math.abs(h.a) < 0.001) return
    const l = this.lift
    const t: Turn = { cx: l ? l.px : d.px, cy: l ? l.py : d.py, a: h.a }
    h.held = false
    h.px = t.cx
    h.py = t.cy
    for (const i of d.ids) if (!this.turns.has(i)) this.turns.set(i, t)
  }

  // Where something carried with its middle at (x, y) is drawn while the hand swings: its middle
  // turned around the pivot, and the angle.
  swayed(kind: ObjKind, id: string, x: number, y: number): [number, number, number] {
    const w = this.swayFor(kind, id)
    if (!w) return [x, y, 0]
    const [px, py, a] = w
    const c = Math.cos(a)
    const s = Math.sin(a)
    const dx = x - px
    const dy = y - py
    return [px + dx * c - dy * s, py + dx * s + dy * c, a]
  }

  // The same for the 2D drawing over an image or tray (its buttons, tags and outline): sets this.tilt
  // for it, and tiltCtx() then turns the overlay with it.
  tiltFor(kind: ObjKind, id: string) {
    const w = this.swayFor(kind, id)
    this.tilt = w ? [...project(this.cam, this.vw, this.vh, w[0], w[1]), w[2]] : null
  }

  tiltCtx(ctx: CanvasRenderingContext2D) {
    const t = this.tilt
    if (!t) return
    ctx.translate(t[0], t[1])
    ctx.rotate(t[2])
    ctx.translate(-t[0], -t[1])
  }

  // A whole selection lands at once. Check who is holding pieces once per
  // drop, even when thousands of loose groups need to snap independently.
  heldGroups() {
    const now = performance.now()
    const held = new Set<number>()
    for (const [i, t] of this.held) if (t > now) held.add(this.g[i])
    return held
  }

  // With out given, out.onto is set to the piece the group snapped onto, if any.
  snap(ids: number[], out?: { onto?: number }, held = this.heldGroups()) {
    const { cols, rows } = this.room
    const { w, h, S } = this.geo
    const thr = S * 0.22
    const group = new Set(ids)
    const changed = new Set(ids)
    // Measured between where the pieces are going, so a group still easing into place (moved by
    // someone else a moment ago) is snapped onto where it ends up, not where it is passing through.
    const gap = (p: number, q: number) => {
      if (this.r[p] !== this.r[q]) return null
      const [ex, ey] = gridOffset(cols, w, h, p, q, this.r[p])
      const [px, py] = this.target(p)
      const [qx, qy] = this.target(q)
      const dx = qx - (px + ex)
      const dy = qy - (py + ey)
      return { dx, dy, d: Math.hypot(dx, dy) }
    }
    // A single piece (one cell, or a long piece) that gets connected is credited to this player
    // (kept forever); pieces already in a module keep their names.
    const credit = (list: number[]) => {
      if (!this.onePiece(list)) return
      for (const i of list) {
        if (this.by[i]) continue
        this.by[i] = this.user
        changed.add(i)
      }
    }
    // A piece still easing somewhere eases to the shifted spot instead.
    const shift = (list: Iterable<number>, dx: number, dy: number) => {
      for (const i of list) {
        this.x[i] += dx
        this.y[i] += dy
        const to = this.moving.get(i)
        if (to) this.moving.set(i, [to[0] + dx, to[1] + dy])
        changed.add(i)
      }
    }

    // Snap the dropped group onto the closest matching neighbour.
    let best: { p: number; q: number; dx: number; dy: number; d: number } | null = null
    for (const p of ids) {
      for (const q of neighbours(p, cols, rows)) {
        if (group.has(q) || held.has(this.g[q])) continue
        const m = gap(p, q)
        if (m && m.d < thr && (!best || m.d < best.d)) best = { p, q, ...m }
      }
    }
    if (!best) return changed
    if (out) out.onto = best.q
    shift(ids, best.dx, best.dy)
    credit(ids)
    // The group snapped onto only counts as changed where it actually changes (credit, group id, or
    // moved below), so a snap onto a big group doesn't send all of it, as this player last saw it, to
    // everyone: that would undo whatever someone else did to it a moment ago.
    const target = this.members(this.g[best.q])
    credit(target)
    for (const i of target) group.add(i)
    // How far each group that joins was moved: the one snapped onto first, so it wins a tie.
    const parts = [
      { n: target.length, dx: 0, dy: 0 },
      { n: ids.length, dx: best.dx, dy: best.dy },
    ]

    // Set iteration visits newly added pieces in insertion order. Each group
    // moves only as it joins, so previously checked edges need no second pass.
    for (const p of group) {
      for (const q of neighbours(p, cols, rows)) {
        if (group.has(q) || held.has(this.g[q])) continue
        const m = gap(p, q)
        if (!m || m.d >= thr) continue
        const other = this.members(this.g[q])
        shift(other, -m.dx, -m.dy)
        for (const i of other) group.add(i)
        credit(other)
        parts.push({ n: other.length, dx: -m.dx, dy: -m.dy })
      }
    }

    // The largest group stays where it was and everything else lines up with it, so adding a piece
    // never nudges a big group away from the loose pieces placed around it.
    const anchor = parts.reduce((a, b) => (b.n > a.n ? b : a))
    if (anchor.dx || anchor.dy) shift(group, -anchor.dx, -anchor.dy)

    let gid = Infinity
    for (const i of group) gid = Math.min(gid, i)
    for (const i of group) {
      if (this.g[i] !== gid) {
        this.regroup(i, gid)
        changed.add(i)
      }
    }
    return changed
  }

  // ---- dev tools (npm run dev only, see DevMenu.tsx) -----------------------

  // Puts pieces where they belong next to piece a, turned like it. Returns where they
  // were, so they can ease over from there.
  devPlace(ids: number[], a: number) {
    const { cols } = this.room
    const { w, h } = this.geo
    const from = ids.map((i): Vec2 => [this.x[i], this.y[i]])
    for (const i of ids) {
      const [ex, ey] = gridOffset(cols, w, h, a, i, this.r[a])
      this.x[i] = this.x[a] + ex
      this.y[i] = this.y[a] + ey
      this.r[i] = this.r[a]
      this.turns.delete(i)
    }
    return from
  }

  // Eases pieces from where they were (from, as devPlace returned) to where they are now.
  devEase(ids: number[], from: Vec2[]) {
    ids.forEach((i, k) => {
      this.moving.set(i, [this.x[i], this.y[i]])
      ;[this.x[i], this.y[i]] = from[k]
    })
  }

  // Joins two random neighbours that are apart: the smaller group moves onto the other.
  devConnect() {
    if (this.drag) return
    const { cols } = this.room
    const now = performance.now()
    const free = (i: number) => !(this.held.get(i)! > now)
    const pairs: Vec2[] = []
    for (let i = 0; i < this.n; i++) {
      if (!free(i)) continue
      if (i % cols < cols - 1 && this.g[i + 1] !== this.g[i] && free(i + 1)) pairs.push([i, i + 1])
      if (i + cols < this.n && this.g[i + cols] !== this.g[i] && free(i + cols)) pairs.push([i, i + cols])
    }
    if (!pairs.length) return
    let [p, q] = pairs[Math.floor(Math.random() * pairs.length)]
    if (this.members(this.g[p]).length > this.members(this.g[q]).length) [p, q] = [q, p]
    const ids = this.members(this.g[p])
    this.settle([...ids, ...this.members(this.g[q])])
    const from = this.devPlace(ids, q)
    const changed = this.snapModules([ids])
    this.devEase(ids, from)
    this.toTop(new Set(ids))
    this.placeInTrays(ids, this.x[q], this.y[q], this.trays.find((t) => t.pieces.includes(q)) || null)
    this.commit(changed, undefined, false)
  }

  // Puts every piece in place around the biggest group, finishing the jigsaw.
  devSolve() {
    if (this.drag || this.isComplete()) return
    const sizes = new Map<number, number>()
    for (let i = 0; i < this.n; i++) sizes.set(this.g[i], (sizes.get(this.g[i]) || 0) + 1)
    const big = [...sizes].reduce((a, b) => (b[1] > a[1] ? b : a))[0]
    const ids: number[] = []
    for (let i = 0; i < this.n; i++) if (this.g[i] !== big) ids.push(i)
    const all = Array.from({ length: this.n }, (_, i) => i)
    this.settle(all)
    const from = this.devPlace(ids, big)
    const g0 = this.g.slice()
    this.g.fill(0)
    this.indexGroups()
    this.joined(g0, ids, true)
    this.devEase(ids, from)
    this.toTop(new Set(ids))
    this.commit(all, undefined, false)
  }

  // Starts the jigsaw over: every piece apart and laid out afresh, as a new jigsaw would be, nobody
  // credited for anything and the trays emptied.
  devRestart() {
    if (this.drag) return
    const layout = scatter(this.room, (Math.random() * 2 ** 31) | 0)
    this.turns.clear()
    this.held.clear()
    this.remote.clear()
    for (const p of layout) {
      this.moving.set(p.i, [p.x, p.y])
      this.r[p.i] = p.r
      this.regroup(p.i, p.g)
      this.by[p.i] = null
    }
    this.setSelection(new Set())
    this.refitTrays(this.setTray(layout.map((p) => p.i), null))
    this.commit(layout.map((p) => p.i), undefined, false)
    this.fitTimer = setTimeout(() => this.fit(), 250)
  }

  // ---- draw mode ----------------------------------------------------------

  // The cursor over the table for the mode it's in.
  modeCursor() {
    this.canvas.style.cursor = this.drawMode ? 'crosshair' : ''
  }

  setDrawMode(on: boolean) {
    if (on === this.drawMode) return
    this.drawMode = on
    if (!on && this.ink) this.endInk()
    this.modeCursor()
    this.setHighlight(null)
    this.setHovered(null)
    this.showTip(null)
  }

  startInk(pointer: number, sx: number, sy: number) {
    const id = newId()
    const [x, y] = this.toWorld(sx, sy)
    this.strokes.set(`me:${id}`, { pts: [x, y], color: cursorColor(this.user || clientId), done: 0, t: performance.now() })
    this.ink = this.inkOut = { id, pointer, unsent: [r2(x), r2(y)] }
    this.out.ink.call()
    this.invalidateOverlay()
  }

  moveInk(sx: number, sy: number) {
    const k = this.ink!
    const s = this.strokes.get(`me:${k.id}`)
    if (!s) return
    const [x, y] = this.toWorld(sx, sy)
    const n = s.pts.length
    if (Math.hypot(x - s.pts[n - 2], y - s.pts[n - 1]) * this.cam.z < INK_STEP) return
    s.pts.push(x, y)
    s.t = performance.now()
    k.unsent.push(r2(x), r2(y))
    this.out.ink.call()
    this.invalidateOverlay()
  }

  endInk() {
    const k = this.ink!
    this.ink = null
    const s = this.strokes.get(`me:${k.id}`)
    if (s) s.done = performance.now()
    k.end = true
    this.out.ink.call(true)
    this.invalidateOverlay()
  }

  // Sends the new points of this player's stroke (see out.ink), and the end of it once it's done.
  sendInk() {
    const k = this.inkOut
    if (!k || (!k.unsent.length && !k.end)) return
    this.send({ type: 'ink', id: k.id, pts: k.unsent, end: k.end || undefined })
    k.unsent = []
  }

  // Another player's stroke grew or was finished.
  remoteInk(msg: Extract<RemoteMessage, { type: 'ink' }>, now: number) {
    if (typeof msg.id !== 'string' || !msg.id) return
    const key = `${msg.client}:${msg.id.slice(0, LIMITS.inkId)}`
    const pts = Array.isArray(msg.pts) ? msg.pts.filter((v): v is number => typeof v === 'number' && isFinite(v)) : []
    let s = this.strokes.get(key)
    if (!s) {
      if (!pts.length) return
      s = { pts: [], color: this.colorOf(msg.client), done: 0, t: now }
      this.strokes.set(key, s)
    }
    for (let k = 0; k + 1 < pts.length && s.pts.length < LIMITS.strokePoints; k += 2) s.pts.push(pts[k], pts[k + 1])
    s.t = now
    if (msg.end) s.done = now
    this.invalidateOverlay()
  }

  // How strongly a stroke shows now, 1 down to 0 as it fades.
  inkAlpha(s: Stroke, now: number) {
    const done = s.done || (now - s.t > INK_STALE ? s.t + INK_STALE - INK_HOLD : 0)
    if (!done) return 1
    return Math.max(0, Math.min(1, 1 - (now - done - INK_HOLD) / INK_FADE))
  }

  // Draws the strokes on ctx for a view of vw by vh with camera cam, as wide at any zoom.
  paintInk(ctx: CanvasRenderingContext2D, cam: Cam, vw: number, vh: number) {
    const now = performance.now()
    ctx.setTransform(this.dpr, 0, 0, this.dpr, this.ox * this.dpr, this.oy * this.dpr)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 4
    for (const s of this.strokes.values()) {
      const a = this.inkAlpha(s, now)
      if (a <= 0) continue
      ctx.globalAlpha = a
      ctx.strokeStyle = s.color
      ctx.beginPath()
      for (let k = 0; k < s.pts.length; k += 2) {
        const [x, y] = project(cam, vw, vh, s.pts[k], s.pts[k + 1])
        if (k) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      }
      // A single point shows as a dot.
      if (s.pts.length === 2) {
        const [x, y] = project(cam, vw, vh, s.pts[0], s.pts[1])
        ctx.lineTo(x + 0.01, y)
      }
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  remoteMessage(msg: RemoteMessage) {
    const now = performance.now()
    if (msg.type === 'ink') return this.remoteInk(msg, now)
    if (msg.type === 'grab') {
      const n = msg.ids?.length
      if (!n || msg.ox?.length !== n || msg.oy?.length !== n || msg.r0?.length !== n) return
      if (!msg.ids!.every((i) => Number.isInteger(i) && i >= 0 && i < this.n)) return
      const d: RemoteDrag = { ids: msg.ids!, ox: msg.ox, oy: msg.oy, r0: msg.r0 }
      // A fresh grab for the pieces they already hold means they turned some: ease each one round.
      const prev = this.remote.get(msg.client)
      if (prev && prev.ids.length === n && prev.ids.every((id, j) => id === msg.ids![j])) {
        d.k = prev.k
        for (let j = 0; j < n; j++) {
          const dr = mod4(msg.r0[j] - prev.r0[j])
          if (dr) this.turns.set(msg.ids![j], { self: true, a: (this.turns.get(msg.ids![j])?.a || 0) - (dr === 3 ? -1 : dr) * Q })
        }
      }
      this.remote.set(msg.client, d)
      this.rlift.set(msg.client, { ids: d.ids, value: this.rlift.get(msg.client)?.value || 0, target: 1, tray: !!msg.tray })
      this.toTop(new Set(d.ids))
      this.posesDirty = true
      this.remoteLive(d, msg.px, msg.py, (msg.k ?? 0) | 0, now)
    } else if (msg.type === 'live') {
      const d = this.remote.get(msg.client)
      if (d) this.remoteLive(d, msg.px, msg.py, (msg.k ?? 0) | 0, now)
    } else if (msg.type === 'sway') {
      this.remoteSway(msg)
    } else if (msg.type === 'moves') {
      // A fix to pieces someone left behind (see applyRemote) isn't a drop: whatever they hold stays held.
      if (!msg.fix) {
        // They let go of everything they held.
        const d = this.remote.get(msg.client)
        if (d) for (const i of d.ids) this.held.delete(i)
        if (d) this.dropRemoteSway(msg.client, d.ids)
        this.remote.delete(msg.client)
        const rl = this.rlift.get(msg.client)
        if (rl) rl.target = 0
      }
      this.applyRemote(msg.pieces || [], msg.turns)
    } else if (msg.type === 'marks') {
      this.learnPlayer(msg)
      const ok = (a: unknown): number[] => (Array.isArray(a) ? a.filter((i) => Number.isInteger(i) && i >= 0 && i < this.n) : [])
      const names = (a: unknown): string[] => (Array.isArray(a) ? a.filter((x) => typeof x === 'string').slice(0, 500) : [])
      const m = { sel: ok(msg.sel), hl: ok(msg.hl), refs: names(msg.refs), notes: names(msg.notes), tray: typeof msg.tray === 'string' ? msg.tray : null }
      if (m.sel.length || m.hl.length || m.refs.length || m.notes.length || m.tray) this.marks.set(msg.client, m)
      else this.marks.delete(msg.client)
      this.markNotes()
      this.invalidateView()
    } else if (msg.type === 'cursor') {
      // A player's colour, learned here, is also the colour of their outlines on the table.
      const player = this.players.get(msg.client)
      this.learnPlayer(msg)
      if (this.players.get(msg.client) !== player) this.invalidateView()
      if (msg.hide) this.cursors.delete(msg.client)
      else if (isFinite(msg.x!) && isFinite(msg.y!)) {
        const c = this.cursors.get(msg.client)
        const name = String(msg.name || '').slice(0, LIMITS.name) || 'Guest'
        const box = Array.isArray(msg.box) && msg.box.length === 4 && msg.box.every(isFinite) ? msg.box : null
        if (c) Object.assign(c, { tx: msg.x!, ty: msg.y!, name, t: now, tbox: box, box: box && (c.box || box.slice()) })
        else {
          const color = this.colorOf(msg.client)
          this.cursors.set(msg.client, { x: msg.x!, y: msg.y!, tx: msg.x!, ty: msg.y!, name, color, t: now, box: box && box.slice(), tbox: box })
        }
      }
      // Pointers are drawn over the table, which stays as it is.
      this.invalidateOverlay()
    } else if (msg.type === 'gone') {
      this.cursors.delete(msg.client)
      this.marks.delete(msg.client)
      this.players.delete(msg.client)
      this.rlift.delete(msg.client)
      this.rsway.delete(msg.client)
      for (const u of this.lifts.values()) if (u.client === msg.client) u.target = 0
      this.markNotes()
      const d = this.remote.get(msg.client)
      this.remote.delete(msg.client)
      // No drop will arrive. Return abandoned pieces to their last committed
      // positions unless somebody else has already picked them up.
      if (d) {
        const busy = new Set([...this.remote.values()].flatMap((drag) => drag.ids))
        for (const i of d.ids) {
          if (busy.has(i) || this.drag?.set.has(i) || !this.held.delete(i)) continue
          this.turns.delete(i)
          this.r[i] = this.sh.r[i]
          this.moving.set(i, [this.sh.x[i], this.sh.y[i]])
        }
      }
      this.invalidate()
    }
  }

  // Remembers which player is on a client (msg.player), and gives their cursor that player's colour.
  learnPlayer(msg: { client: string; player?: unknown }) {
    if (typeof msg.player !== 'string' || !msg.player || this.players.get(msg.client) === msg.player) return
    this.players.set(msg.client, msg.player.slice(0, 64))
    const c = this.cursors.get(msg.client)
    if (c) c.color = this.colorOf(msg.client)
  }

  // A client's colour: its player's, so it stays the same across tabs and reloads, or its own for a guest.
  colorOf(client: string) {
    return cursorColor(this.players.get(client) || client)
  }

  remoteLive(d: RemoteDrag, px: number, py: number, k: number, now: number) {
    for (let j = 0; j < d.ids.length; j++) {
      const i = d.ids[j]
      if (this.drag?.set.has(i)) continue
      const [ox, oy] = rot(d.ox[j], d.oy[j], k)
      this.held.set(i, now + 2500)
      this.moving.set(i, [px + ox, py + oy])
      this.r[i] = mod4(d.r0[j] + k)
      // They turned the pieces they hold: ease each one's angle round.
      if (d.k !== undefined && k !== d.k) this.turns.set(i, { self: true, a: (this.turns.get(i)?.a || 0) - (k - d.k) * Q })
    }
    d.k = k
    this.invalidateView()
  }

  applyRemote(list: PieceMove[], turns?: unknown) {
    const g0 = this.g.slice()
    const touched = new Set<number>()
    let trays = false
    for (const p of list) {
      if (this.drag?.set.has(p.i)) continue
      this.held.delete(p.i)
      this.moving.set(p.i, [p.x, p.y])
      this.r[p.i] = p.r
      this.regroup(p.i, p.g)
      if (p.by !== undefined) this.by[p.i] = p.by
      // Left out by pages from before trays were kept on the pieces: the tray stays as it was.
      if (p.t !== undefined && ((p.t || null) !== this.tray[p.i] || (p.t && p.ta && p.ta !== this.trayAt[p.i]))) {
        this.tray[p.i] = p.t || null
        this.trayAt[p.i] = p.ta || Date.now()
        trays = true
      }
      const sh = this.sh
      sh.x[p.i] = p.x
      sh.y[p.i] = p.y
      sh.r[p.i] = p.r
      sh.g[p.i] = p.g
      touched.add(p.i)
    }
    // Pieces someone turned spin into place from where they lay, as they do on that player's screen.
    for (const t of Array.isArray(turns) ? turns : []) {
      if (!Array.isArray(t?.ids) || !isFinite(t.cx) || !isFinite(t.cy) || (t.d !== 1 && t.d !== -1 && t.d !== 2)) continue
      const turn = { cx: t.cx, cy: t.cy, a: (this.turns.get(t.ids[0])?.a || 0) - t.d * Q }
      for (const i of t.ids) {
        if (!touched.has(i)) continue
        const to = this.moving.get(i)
        if (to) {
          ;[this.x[i], this.y[i]] = to
          this.moving.delete(i)
        }
        this.turns.set(i, turn)
      }
    }
    if (trays) {
      this.syncTrays()
      const now = this.trayMap()
      for (const i of touched) {
        if (now.has(i)) this.shTray.set(i, now.get(i)!)
        else this.shTray.delete(i)
      }
      this.pickUp()
    }
    if (touched.size) this.toTop(touched)
    this.checkGroups(new Set([...touched].map((i) => this.g[i])))
    this.growSelection()
    this.joined(g0, touched, false)
    this.checkComplete()
    this.invalidate()
  }

  // After a reconnect: catch up on whatever changed while the socket was down.
  resync(pieces: PieceMove[]) {
    // A disconnect may have swallowed a release or a player's departure.
    this.remote.clear()
    this.rlift.clear()
    this.rsway.clear()
    this.held.clear()
    this.cursors.clear()
    this.players.clear()
    this.marks.clear()
    for (const lift of this.lifts.values()) if (lift.client) lift.target = 0
    this.markNotes()
    const list = pieces.filter((p) => {
      const i = p.i
      const target = this.moving.get(i)
      return p.x !== (target?.[0] ?? this.x[i]) || p.y !== (target?.[1] ?? this.y[i]) ||
        p.r !== this.r[i] || p.g !== this.g[i] || p.by !== this.by[i] ||
        (p.t || null) !== this.tray[i] || (p.t && p.ta !== this.trayAt[i])
    })
    if (list.length) this.applyRemote(list)
    this.invalidate()
  }

  // ---- repair -------------------------------------------------------------

  // Checks these groups (all of them, without gids) for pieces out of line, a moment from now.
  checkGroups(gids?: Iterable<number>) {
    if (gids) for (const g of gids) this.toCheck.add(g)
    else for (let i = 0; i < this.n; i++) this.toCheck.add(this.g[i])
    if (this.checkTimer || !this.toCheck.size) return
    this.checkTimer = setTimeout(() => {
      this.checkTimer = 0
      this.repair()
    }, CHECK_MS)
  }

  // A piece can end up in a group but not where the grid puts it next to the others: two players
  // acting at the same moment, or an open page still running code from before a fix. Left alone,
  // every piece later snapped onto it lines up with it too. So in each group, the most pieces that
  // agree with each other stay, and the rest move into line with them; a tie goes to the side with
  // the lowest piece, so every page picks the same. Everyone is told, so it's saved. Groups with
  // pieces still easing, carried or turning are checked again once they settle.
  repair() {
    const { cols } = this.room
    const { w, h, S } = this.geo
    const tol = S * LINE_TOL
    const now = performance.now()
    const busy = (i: number) => this.moving.has(i) || this.turns.has(i) || this.drag?.set.has(i) || this.held.get(i)! > now
    const groups = [...this.toCheck]
    this.toCheck.clear()
    const later: number[] = []
    const fixed: number[] = []
    const grid = (i: number, a: number) => gridOffset(cols, w, h, a, i, this.r[a])
    // Pieces moved to the tray most of their group is in, and the trays that changed.
    const moved: number[] = []
    const trays = new Set<string | null>()
    for (const gid of groups) {
      if ((this.gm.get(gid)?.size ?? 0) < 2) continue
      const list = this.members(gid)
      if (list.some(busy)) {
        later.push(gid)
        continue
      }
      // A group is in one tray (or none). Split, it goes where most of it is; a tie goes to the side
      // with the lowest piece.
      const count = new Map<string | null, number>()
      for (const i of list) count.set(this.trayOf(i), (count.get(this.trayOf(i)) || 0) + 1)
      if (count.size > 1) {
        const win = [...count].reduce((a, b) => (b[1] > a[1] ? b : a))[0]
        for (const i of list) {
          if (this.trayOf(i) === win) continue
          trays.add(this.trayOf(i)).add(win)
          this.tray[i] = win
          this.trayAt[i] = Date.now()
          moved.push(i)
        }
      }
      // Pieces by how far they are from where the grid puts them next to the first. Pieces are in
      // index order, so each side's first piece is its lowest.
      const a = list[0]
      const sides: { r: number; dx: number; dy: number; ids: number[] }[] = []
      for (const i of list) {
        const r = this.r[i]
        const [ex, ey] = gridOffset(cols, w, h, a, i, r)
        const dx = this.x[i] - this.x[a] - ex
        const dy = this.y[i] - this.y[a] - ey
        let side = sides.find((s) => s.r === r && Math.hypot(s.dx - dx, s.dy - dy) < tol)
        if (!side) sides.push((side = { r, dx, dy, ids: [] }))
        side.ids.push(i)
      }
      if (sides.length < 2) continue
      sides.sort((p, q) => q.ids.length - p.ids.length || p.ids[0] - q.ids[0])
      const b = sides[0].ids[0]
      for (const side of sides.slice(1)) {
        for (const i of side.ids) {
          const [ex, ey] = grid(i, b)
          this.r[i] = this.r[b]
          this.moving.set(i, [this.x[b] + ex, this.y[b] + ey])
          fixed.push(i)
        }
      }
    }
    if (later.length) this.checkGroups(later)
    if (!fixed.length && !moved.length) return
    if (fixed.length) {
      const what = fixed.length === 1 ? 'a piece back into line with its group' : `${fixed.length} pieces back into line with their groups`
      console.warn(`Moved ${what}:`, fixed)
    }
    if (moved.length) {
      console.warn(`Moved ${moved.length === 1 ? 'a piece' : `${moved.length} pieces`} into the tray the rest of the group is in:`, moved)
      this.syncTrays()
      const now = this.trayMap()
      for (const i of moved) {
        if (now.has(i)) this.shTray.set(i, now.get(i)!)
        else this.shTray.delete(i)
      }
      // Not this player's change, so nothing to undo.
      this.replaying = true
      this.refitTrays(this.trays.filter((t) => trays.has(t.id)))
      this.replaying = false
    }
    const pieces = [...new Set([...fixed, ...moved])].map((i) => {
      const [x, y] = this.target(i)
      this.sh.x[i] = x
      this.sh.y[i] = y
      this.sh.r[i] = this.r[i]
      return { i, x, y, r: this.r[i], g: this.g[i], by: this.by[i], t: this.trayOf(i) }
    })
    this.send({ type: 'moves', fix: true, pieces })
    this.invalidate()
  }

  // ---- reference images ---------------------------------------------------

  // The part of the picture an image shows, as fractions of it: [left, top, width, height].
  refTrim(ref: Ref): Rect4 {
    return [ref.trimX ?? 0, ref.trimY ?? 0, ref.trimW ?? 1, ref.trimH ?? 1]
  }

  // Whether only part of the picture shows.
  isTrimmed(ref: Ref) {
    return this.refTrim(ref).some((v, k) => v !== (k < 2 ? 0 : 1))
  }

  // An image's size on the table, of the part that shows: w is its width.
  refSize(ref: Ref): Vec2 {
    const [, , tw, th] = this.refTrim(ref)
    return [ref.w, (ref.w * this.refAspect * th) / tw]
  }

  // Puts the picture on the table at the world point at, or in the middle of the view.
  addRef([x, y] = this.toWorld(this.vw / 2, this.vh / 2)) {
    if (this.guard && !this.guard()) return
    // Fit comfortably in the current view.
    const w = Math.min(this.room.width, ((Math.min(this.vw, this.vh / this.refAspect) * 0.6) / this.cam.z))
    const ref: Ref = { id: newId(), x, y, w, opacity: 1, trimX: 0, trimY: 0, trimW: 1, trimH: 1, author: this.user || '' }
    this.refs.push(ref)
    this.selectRef(ref.id)
    this.saveRef(ref, false)
  }

  // Delete or Backspace: removes the selected images, notes and tray (pieces stay).
  removeSelected() {
    if (this.guard && !this.guard()) return
    const refs = new Set(this.selRefs)
    if (this.refSel) refs.add(this.refSel)
    const notes = [...this.selNotes]
    if (this.traySel) this.removeTray(this.traySel)
    for (const id of refs) this.removeRef(id)
    if (notes.length) {
      this.notes?.remove(notes)
      for (const id of notes) this.trackObj('note', id, null)
    }
    this.setSelection(this.sel)
  }

  removeRef(id: string, remote = false) {
    if (!remote && this.guard && !this.guard()) return
    if (remote) this.seen('ref', id, null)
    else this.trackObj('ref', id, null)
    this.refs = this.refs.filter((r) => r.id !== id)
    if (this.refSel === id) this.refSel = null
    if (this.trim?.id === id) this.endTrim()
    this.selRefs.delete(id)
    if (this.refDrag?.ref.id === id) this.refDrag = null
    this.forget('ref', id)
    if (!remote) this.send({ type: 'ref-delete', id })
    this.invalidate()
  }

  // Another player added, moved or resized an image. live: they're still moving it, so it's lifted until they
  // put it down, and it eases to each new place, as trays and pieces do.
  remoteRef(ref: Ref, live = false, client: string | null = null) {
    if (this.holds('ref', ref.id)) return
    this.raise('ref', ref.id, live, client)
    const cur = this.refs.find((r) => r.id === ref.id)
    if (cur) {
      const { x, y, w, ...look } = ref
      Object.assign(cur, look)
      if ([x, y, w].every(isFinite)) this.glideTo('ref', cur.id, [x, y, w])
      else Object.assign(cur, { x, y, w })
    } else this.refs.push(ref)
    this.seen('ref', ref.id, cur ? { ...cur, ...ref } : ref)
    this.invalidateView()
  }

  setRefs(refs: Ref[]) {
    const dragging = this.refDrag?.ref
    this.refs = refs.map((r) => (dragging && r.id === dragging.id ? dragging : r))
    this.forgetAll('ref')
    if (this.refSel && !this.refs.some((r) => r.id === this.refSel)) this.refSel = null
    for (const id of this.selRefs) if (!this.refs.some((r) => r.id === id)) this.selRefs.delete(id)
    this.resetSeen('ref', this.refs)
    this.invalidate()
  }

  sendRefLive() {
    if (this.refDrag) this.saveRef(this.refDrag.ref, true)
  }

  selectOnly(kind: 'note' | 'tray', id: string) {
    this.selectRef(null)
    this.selectTray(kind === 'tray' ? id : null)
    this.setSelection(new Set(), new Set(), kind === 'note' ? new Set([id]) : new Set())
  }

  selectRef(id: string | null) {
    if (this.refSel === id) return
    this.refSel = id
    this.out.marks.call()
    this.invalidate()
  }

  // The size of the buttons and number on trays and images, in screen px: they grow with the zoom,
  // but never get too small to use.
  trayTag() {
    return Math.max(14, this.geo.S * 0.4 * this.cam.z)
  }

  // The screen rectangle, [x0, y0, x1, y1], of an image's menu button on its top right corner,
  // standing out over the edges a little, like a note's. That corner has no resize handle. Null when
  // the image is too small on the screen to hold it.
  refButton(ref: Ref) {
    const tag = this.trayTag()
    const [x0, y0, x1, y1] = this.refRect(ref)
    if (x1 - x0 < tag * 2 || y1 - y0 < tag * 2) return null
    return cornerButton(x1, y0, tag)
  }

  // The image whose menu button is at a screen point, if any.
  refButtonAt(sx: number, sy: number) {
    for (let k = this.refs.length - 1; k >= 0; k--) {
      if (this.hovered !== `ref:${this.refs[k].id}`) continue
      const b = this.refButton(this.refs[k])
      if (b && sx >= b[0] && sx <= b[2] && sy >= b[1] && sy <= b[3]) return this.refs[k]
    }
    return null
  }

  // Sets how see-through an image is (0.1 to 1), for everyone. live while the slider is dragged: shown
  // and passed on, but only saved, and remembered for undo, once it is let go.
  setRefOpacity(id: string, opacity: number, live = false) {
    const ref = this.refs.find((r) => r.id === id)
    if (!ref) return
    if (this.guard && !this.guard()) return
    ref.opacity = Math.min(1, Math.max(LIMITS.minOpacity, opacity))
    this.saveRef(ref, live)
    this.invalidateView()
  }

  // Trim: the next drag over the image picks the part of it that stays showing; Escape, or pressing
  // anywhere else, leaves it as it is.
  startTrim(id: string) {
    if (this.guard && !this.guard()) return
    if (!this.refs.some((r) => r.id === id)) return
    this.trim = { id, box: null }
    this.selectRef(id)
    if (this.selCount) this.setSelection(new Set())
    this.canvas.style.cursor = 'crosshair'
    this.invalidate()
  }

  endTrim() {
    if (!this.trim) return
    this.trim = null
    this.canvas.style.cursor = ''
    this.showTip(null)
    this.invalidate()
  }

  // The trim box, in screen space, kept inside its image: [x0, y0, x1, y1].
  trimRect(): Rect4 | null {
    const t = this.trim
    const ref = t && this.refs.find((r) => r.id === t.id)
    if (!ref || !t.box) return null
    const [x0, y0, x1, y1] = this.refRect(ref)
    const cx = (v: number) => Math.min(x1, Math.max(x0, v))
    const cy = (v: number) => Math.min(y1, Math.max(y0, v))
    const b = t.box
    return [cx(Math.min(b.sx0, b.sx)), cy(Math.min(b.sy0, b.sy)), cx(Math.max(b.sx0, b.sx)), cy(Math.max(b.sy0, b.sy))]
  }

  // Shows only the part of the image inside the trim box, left where it was on the table.
  applyTrim() {
    const ref = this.refs.find((r) => r.id === this.trim?.id)
    const box = this.trimRect()
    this.endTrim()
    if (!ref || !box || box[2] - box[0] < 4 || box[3] - box[1] < 4) return
    if (this.guard && !this.guard()) return
    const [x0, y0, x1, y1] = this.refRect(ref)
    const [tx, ty, tw, th] = this.refTrim(ref)
    const [a, b] = [(box[0] - x0) / (x1 - x0), (box[2] - x0) / (x1 - x0)]
    const [c, d] = [(box[1] - y0) / (y1 - y0), (box[3] - y0) / (y1 - y0)]
    const [wx0, wy0] = this.toWorld(box[0], box[1])
    const [wx1, wy1] = this.toWorld(box[2], box[3])
    Object.assign(ref, {
      trimX: tx + a * tw,
      trimY: ty + c * th,
      trimW: Math.max(LIMITS.minTrim, (b - a) * tw),
      trimH: Math.max(LIMITS.minTrim, (d - c) * th),
      x: (wx0 + wx1) / 2,
      y: (wy0 + wy1) / 2,
      w: wx1 - wx0,
    })
    this.saveRef(ref, false)
    this.invalidate()
  }

  // Shows the whole picture again, at the same scale, with the part that showed staying where it was.
  untrim(id: string) {
    const ref = this.refs.find((r) => r.id === id)
    if (!ref) return
    if (this.guard && !this.guard()) return
    const [tx, ty, tw, th] = this.refTrim(ref)
    const [w, h] = this.refSize(ref)
    const fw = w / tw
    const fh = h / th
    Object.assign(ref, {
      x: ref.x - w / 2 - tx * fw + fw / 2,
      y: ref.y - h / 2 - ty * fh + fh / 2,
      w: fw,
      trimX: 0,
      trimY: 0,
      trimW: 1,
      trimH: 1,
    })
    this.saveRef(ref, false)
    this.invalidate()
  }

  // Screen-space corners of a reference image: [x0, y0, x1, y1].
  refRect(ref: Ref): Rect4 {
    const [w, h] = this.refSize(ref)
    return [
      ...this.toScreen(ref.x - w / 2, ref.y - h / 2),
      ...this.toScreen(ref.x + w / 2, ref.y + h / 2),
    ]
  }

  // The selected image's handles win over everything; otherwise the topmost image under the point.
  refHit(sx: number, sy: number): RefHit | null {
    const sel = this.refs.find((r) => r.id === this.refSel)
    if (sel) {
      const [x0, y0, x1, y1] = this.refRect(sel)
      for (const cx of [0, 1]) {
        for (const cy of [0, 1]) {
          // The top right corner holds the menu button instead.
          if (cx && !cy) continue
          const hx = cx ? x1 : x0
          const hy = cy ? y1 : y0
          if (Math.abs(sx - hx) <= HANDLE + 3 && Math.abs(sy - hy) <= HANDLE + 3) return { ref: sel, mode: 'resize', cx, cy }
        }
      }
    }
    for (let k = this.refs.length - 1; k >= 0; k--) {
      const [x0, y0, x1, y1] = this.refRect(this.refs[k])
      if (sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1) return { ref: this.refs[k], mode: 'move' }
    }
    return null
  }

  startRefDrag(rh: RefHit, pointer: number, wx: number, wy: number) {
    const ref = rh.ref
    if (this.guard && !this.guard()) return
    this.selectRef(ref.id)
    if (this.selCount) this.setSelection(new Set())
    this.refs = this.refs.filter((r) => r !== ref).concat(ref)
    const [w, h] = this.refSize(ref)
    this.refDrag = {
      ref,
      pointer,
      mode: rh.mode,
      dx: ref.x - wx,
      dy: ref.y - wy,
      // Resizing keeps the opposite corner in place.
      ax: ref.x + (rh.cx ? -w / 2 : w / 2),
      ay: ref.y + (rh.cy ? -h / 2 : h / 2),
      sx: rh.cx ? 1 : -1,
      sy: rh.cy ? 1 : -1,
    }
    // Moving or resizing, its name tag and buttons go as they do for anything picked up.
    const cursor = this.canvas.style.cursor
    this.hold()
    if (rh.mode !== 'move') this.canvas.style.cursor = cursor
    this.invalidate()
  }

  moveRef(wx: number, wy: number) {
    const d = this.refDrag!
    const ref = d.ref
    d.moved = true
    if (d.mode === 'move') {
      ref.x = wx + d.dx
      ref.y = wy + d.dy
    } else {
      const [w0, h0] = this.refSize(ref)
      const a = h0 / w0
      const min = this.geo.S
      const w = Math.max(min, Math.max(d.sx * (wx + (d.ox || 0) - d.ax), (d.sy * (wy + (d.oy || 0) - d.ay)) / a))
      ref.w = w
      ref.x = d.ax + (d.sx * w) / 2
      ref.y = d.ay + (d.sy * w * a) / 2
    }
    this.out.ref.call()
    this.invalidateView()
  }

  // ---- trays ----------------------------------------------------------------

  // Adds a tray in a random colour (one no other tray has, while there are some left). With pieces
  // selected, it's made around them, taking them out of any tray they were in. Otherwise it's empty,
  // centred on the world point at or the middle of the view.
  addTray([x, y] = this.toWorld(this.vw / 2, this.vh / 2), auto = false) {
    if (this.guard && !this.guard()) return
    const ids = this.sel.size ? this.freeSelection() : []
    // Keep an empty tray manageable even in a zoomed-in pane. Trays
    // created from a selection are fitted to their pieces below.
    const unit = Math.min(this.geo.S, (0.75 * Math.min(this.vw / TRAY_W, this.vh / TRAY_H)) / this.cam.z)
    const w = unit * TRAY_W
    const h = unit * TRAY_H
    const keys = Object.keys(TRAY_COLORS)
    const used = new Set(this.trays.map((t) => t.color))
    const free = keys.filter((k) => !used.has(k))
    const pick = free.length ? free : keys
    const color = pick[Math.floor(Math.random() * pick.length)]
    const num = this.freeTrayNum()
    const tray: Tray = {
      id: newId(),
      x: x - w / 2,
      y: y - h / 2,
      w,
      h,
      name: '',
      color,
      num,
      auto,
      pieces: [],
      author: this.user || '',
    }
    this.trays.push(tray)
    const left = this.setTray(ids, tray.id)
    left.delete(tray)
    if (ids.length) {
      this.fitTray(tray)
      // With some room around them to work in.
      const room = auto ? 0 : this.geo.S * 1.5
      tray.x -= room
      tray.y -= room
      tray.w += room * 2
      tray.h += room * 2
    }
    this.refitTrays(left)
    if (this.selCount) this.setSelection(new Set())
    this.selectRef(null)
    this.selectTray(tray.id)
    this.saveTray(tray, false)
    // The pieces say which tray they're in now, after the tray itself.
    if (this.trayChanged.size) this.commit(new Set())
    // Without auto sort, the selection stays exactly as it lies.
    this.autoSort({ into: tray })
  }

  selectTray(id: string | null) {
    if (this.traySel === id) return
    this.traySel = id
    this.out.marks.call()
    this.invalidate()
  }

  // The pieces in a tray that goes stay where they are, in no tray: this player's removal says so
  // with their moves (so undo puts them back), the server does for everyone else's.
  removeTray(id: string, remote = false) {
    if (!remote && this.guard && !this.guard()) return
    const gone = this.trays.find((t) => t.id === id)
    if (remote) this.seen('tray', id, null)
    else this.trackObj('tray', id, null)
    const ids = gone ? gone.pieces.slice() : []
    if (this.focus?.on && this.focus.id === id) this.focusTray(null)
    if (this.traySize?.id === id) this.traySize = null
    this.notes?.trayGone(id, !remote)
    if (remote) for (const i of ids) this.tray[i] = null
    else this.setTray(ids, null)
    this.trays = this.trays.filter((t) => t.id !== id)
    this.forget('tray', id)
    if (this.traySel === id) this.traySel = null
    if (this.carry) this.carry.trays = this.carry.trays.filter((t) => t.id !== id)
    if (!remote) this.send({ type: 'tray-delete', id })
    // Undo replays the pieces itself, see stepHistory().
    if (remote || this.replaying) this.trackTrays()
    else if (this.trayChanged.size) this.commit(new Set())
    this.invalidate()
  }

  // ---- images, notes and trays: one way to move them -----------------------------------------
  // Pieces are kept in their own arrays, for speed; images, notes and trays share what's here. Picked
  // up by hand they lift (see liftHeld()), moved by another player they lift and ease after them (see
  // remoteRef(), remoteTray() and the notes layer), and they swing as they're carried (see swing()).

  // Something is picked up by hand: the pointer closes, and hover cards (who put something there),
  // highlights and buttons go until it's put down.
  hold() {
    this.canvas.style.cursor = 'grabbing'
    this.showTip(null)
    this.setHighlight(null)
    this.setHovered(null)
  }

  // Whether this player has this image, note or tray in hand.
  holds(kind: ObjKind, id: string) {
    const c = this.carry
    if (kind === 'tray' && this.traySize?.id === id) return true
    if (c && (kind === 'ref' ? c.refs : kind === 'note' ? c.notes : c.trays).some((p) => p.id === id)) return true
    return kind === 'ref' && this.refDrag?.ref.id === id
  }

  // Lifts an image, note or tray off the table while it's moved (on), or puts it down. It eases up and
  // its shadow deepens; a tray also turns solid, hiding what's under it, with its pieces lying flat in
  // it (see drawGpu()). client: the other player moving it, if it isn't this one.
  raise(kind: ObjKind, id: string, on: boolean, client: string | null = null) {
    const k = objKey(kind, id)
    const u = this.lifts.get(k)
    if (u) Object.assign(u, { target: on ? 1 : 0, client })
    else if (on) this.lifts.set(k, { value: 0, target: 1, client })
    this.invalidateView()
  }

  // How far it's lifted, 0 to 1.
  upOf(kind: ObjKind, id: string) {
    return this.lifts.get(objKey(kind, id))?.value || 0
  }

  // Lifts what this player moves by hand, once it's moving, and puts down what they've let go of.
  liftHeld() {
    const held = new Set<string>()
    const c = this.carry
    if (c?.at && c.moved) {
      for (const p of c.refs) held.add(objKey('ref', p.id))
      for (const p of c.notes) held.add(objKey('note', p.id))
      for (const p of c.trays) held.add(objKey('tray', p.id))
    }
    const r = this.refDrag
    if (r?.mode === 'move' && r.moved) held.add(objKey('ref', r.ref.id))
    for (const k of held) {
      const u = this.lifts.get(k)
      if (!u) this.lifts.set(k, { value: 0, target: 1, client: null })
      else if (u.target !== 1 || u.client) Object.assign(u, { target: 1, client: null })
    }
    for (const [k, u] of this.lifts) if (!u.client && u.target && !held.has(k)) u.target = 0
  }

  // Where an image or tray is: x, y, then its width (and a tray's height).
  objBox(kind: ObjKind, id: string): number[] | null {
    if (kind === 'ref') {
      const r = this.refs.find((x) => x.id === id)
      return r ? [r.x, r.y, r.w] : null
    }
    if (kind === 'tray') {
      const t = this.trays.find((x) => x.id === id)
      return t ? [t.x, t.y, t.w, t.h] : null
    }
    return null
  }

  // An image, note or tray another player moved eases to its new place (to: as objBox(), a note's
  // just x, y), the way their pieces do, rather than jumping each time word comes. from: where it's
  // drawn now, for a note (they're drawn by the notes layer, which follows glidePos()).
  glideTo(kind: ObjKind, id: string, to: number[], from?: number[]) {
    const k = objKey(kind, id)
    const g = this.glides.get(k)
    if (g && g.v.length === to.length) g.to = to
    else {
      const v = from || this.objBox(kind, id)
      if (!v || v.length !== to.length) return
      this.glides.set(k, { kind, id, v: v.slice(), to })
    }
    this.invalidateView()
  }

  // Where a note easing into place is drawn now, if it is.
  glidePos(kind: ObjKind, id: string) {
    return this.glides.get(objKey(kind, id))?.v || null
  }

  // Stops easing and lifting something that's gone.
  forget(kind: ObjKind, id: string) {
    this.glides.delete(objKey(kind, id))
    this.lifts.delete(objKey(kind, id))
  }

  // Everything of a kind came afresh (after a reconnect): nothing of it is easing anywhere.
  forgetAll(kind: ObjKind) {
    for (const [k, g] of this.glides) if (g.kind === kind) this.glides.delete(k)
  }

  // A frame of images, notes and trays easing to where others moved them, and being lifted or put
  // down. Returns whether any are still moving.
  stepObjs(dt: number) {
    let again = false
    const f = ease(dt, 40)
    for (const [k, g] of this.glides) {
      // Picked up here since, it goes where this player takes it.
      if (this.holds(g.kind, g.id)) {
        this.glides.delete(k)
        continue
      }
      let far = 0
      for (let j = 0; j < g.v.length; j++) {
        g.v[j] += (g.to[j] - g.v[j]) * f
        far += Math.abs(g.to[j] - g.v[j])
      }
      const done = far < 0.05
      if (done) g.v = g.to.slice()
      if (g.kind === 'ref') {
        const r = this.refs.find((x) => x.id === g.id)
        if (r) [r.x, r.y, r.w] = g.v
        else this.glides.delete(k)
      } else if (g.kind === 'tray') {
        const t = this.trays.find((x) => x.id === g.id)
        if (t) [t.x, t.y, t.w, t.h] = g.v
        else this.glides.delete(k)
      }
      if (done) this.glides.delete(k)
      else again = true
    }
    for (const [k, u] of this.lifts) {
      const wasUp = !!u.value
      u.value += (u.target - u.value) * ease(dt, u.target ? 55 : 70)
      if (Math.abs(u.target - u.value) < 0.005) {
        u.value = u.target
        if (!u.target) this.lifts.delete(k)
      } else again = true
      // Crossing the table changes which layer contains the tray's pieces.
      if (wasUp !== !!u.value && k.startsWith('tray:')) this.posesDirty = true
    }
    return again
  }

  // Another player added, moved, renamed or recoloured a tray. What's in it comes with the pieces'
  // moves, so a list sent along is left out.
  // live: they're still moving it, so it's lifted until they put it down.
  remoteTray(tray: TrayInput, live = false, client: string | null = null) {
    if (this.holds('tray', tray.id)) return
    this.raise('tray', tray.id, live, client)
    const { pieces, ...rest } = tray
    const cur = this.trays.find((t) => t.id === tray.id)
    if (cur) {
      // Its box eases to the new place, as the pieces carried in it do.
      const { x, y, w, h, ...look } = rest
      Object.assign(cur, look)
      if ([x, y, w, h].every(isFinite)) this.glideTo('tray', cur.id, [x, y, w, h])
      else Object.assign(cur, { x, y, w, h })
    } else {
      this.trays.push({ ...rest, color: rest.color || '', pieces: [] })
      this.syncTrays()
    }
    this.seen('tray', tray.id, cur ? { ...cur, ...rest } : rest)
    this.trackTrays()
    this.invalidate()
  }

  setTrays(trays: TrayInput[]) {
    this.trays = trays.map(({ pieces, ...t }) => ({ ...t, color: t.color || '', auto: !!t.auto, pieces: [] }))
    this.syncTrays()
    this.forgetAll('tray')
    const has = (id: string) => this.trays.some((t) => t.id === id)
    if (this.traySel && !has(this.traySel)) this.traySel = null
    if (this.traySize && !has(this.traySize.id)) this.traySize = null
    if (this.focus?.on && !has(this.focus.id)) this.focusTray(null)
    this.resetSeen('tray', this.trays)
    this.trackTrays()
    this.invalidate()
  }

  // The topmost tray under a canvas point, and what part of it (pieces on it come first, see onDown). In
  // focus mode, only the tray in focus.
  trayHit(sx: number, sy: number, touch = false): TrayHit | null {
    const f = this.focusHere()
    for (let k = this.trays.length - 1; k >= 0; k--) {
      const t = this.trays[k]
      const hit = f && f.id !== t.id ? null : this.trayPart(t, sx, sy, touch)
      if (hit) return hit
    }
    return null
  }

  // What part of tray t a canvas point is on, if any. Its number and name count as its border, and so
  // does the whole of one that's too small on the screen to work in.
  trayPart(t: Tray, sx: number, sy: number, touch = false): TrayHit | null {
    const grip = touch ? TRAY_GRIP.touch : TRAY_GRIP.mouse
    const [x0, y0] = this.toScreen(t.x, t.y)
    const [x1, y1] = this.toScreen(t.x + t.w, t.y + t.h)
    const out = sx < x0 || sx > x1 || sy < y0 || sy > y1
    const tag = this.trayTags?.get(t.id)
    if (tag && sx >= tag[0] && sx <= tag[2] && sy >= tag[1] && sy <= tag[3]) return { tray: t, part: 'edge', out }
    const o = grip.outer
    if (sx < x0 - o || sx > x1 + o || sy < y0 - o || sy > y1 + o) return null
    const size = Math.min(x1 - x0, y1 - y0)
    if (size < 48) return { tray: t, part: 'edge', out }
    const reach = Math.min(grip.corner, size / 3)
    const side = (v: number, a: number, b: number) => (v < a + reach ? 0 : v > b - reach ? 1 : -1)
    const cx = side(sx, x0, x1)
    const cy = side(sy, y0, y1)
    // The top right corner holds the menu button instead, like an image's.
    if (cx >= 0 && cy >= 0 && !(cx && !cy)) return { tray: t, part: 'corner', cx, cy, out }
    const inner = Math.min(grip.inner, size / 6)
    const edge = sx < x0 + inner || sx > x1 - inner || sy < y0 + inner || sy > y1 - inner
    return { tray: t, part: edge ? 'edge' : 'floor', out }
  }

  // Whether a press on a tray is the second of a double click.
  doublePress(id: string, sx: number, sy: number) {
    const p = this.trayPress
    const t = performance.now()
    const second = p?.id === id && t - p.t < DOUBLE_MS && Math.hypot(sx - p.sx, sy - p.sy) < CLICK_PX * 2
    this.trayPress = second ? null : { id, sx, sy, t }
    return second
  }

  // The pieces to carry with a tray: its own, with the rest of their groups, less any that someone
  // else is holding.
  trayPieces(t: Tray) {
    const now = performance.now()
    return [...this.withGroups(t.pieces)].filter((i) => !(this.held.get(i)! > now))
  }

  // Where a piece is going, if it's still easing there.
  target(i: number): Vec2 {
    return this.moving.get(i) || [this.x[i], this.y[i]]
  }

  // The lowest tray number no tray has, or 0 (none) once all are taken.
  freeTrayNum() {
    const taken = new Set(this.trays.map((t) => t.num))
    for (let n = 1; n <= LIMITS.trayNum; n++) if (!taken.has(n)) return n
    return 0
  }

  // The margin between a tray's edge and the middles of its outermost pieces.
  get trayPad() {
    return this.radius + this.geo.S * 0.25
  }

  // The least margin: a piece this close to a tray's edge doesn't stick out of it.
  get trayEdge() {
    return Math.max(this.geo.w, this.geo.h) / 2 + this.geo.pad + this.geo.S * 0.08
  }

  // The box around a tray's pieces, with a margin, or null without any. Pieces someone is carrying, here
  // or elsewhere, are left out: they stay in the tray until let go, but wherever they are held over isn't
  // part of it.
  trayContent(t: Tray, pad: number): Box | null {
    const carried = new Set(this.drag?.ids)
    for (const d of this.remote.values()) for (const i of d.ids) carried.add(i)
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const i of t.pieces) {
      if (carried.has(i)) continue
      const [x, y] = this.target(i)
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x)
      y1 = Math.max(y1, y)
    }
    return x0 === Infinity ? null : { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad }
  }

  // A tray another player moved, still easing to its new place, is there at once.
  landTray(t: Tray) {
    const key = objKey('tray', t.id)
    const g = this.glides.get(key)
    if (!g) return
    ;[t.x, t.y, t.w, t.h] = g.to
    this.glides.delete(key)
  }

  // Fits a tray around its pieces. An empty tray keeps its top left corner and goes back to the size of
  // a new one.
  fitTray(t: Tray) {
    this.landTray(t)
    const b = this.trayContent(t, this.trayPad)
    if (b) Object.assign(t, { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 })
    else if (!t.pieces.length) {
      t.w = this.geo.S * TRAY_W
      t.h = this.geo.S * TRAY_H
    }
  }

  // Makes a tray big enough for the pieces in it; it never gets smaller. Returns whether it grew.
  growTray(t: Tray) {
    const b = this.trayContent(t, this.trayEdge)
    if (!b) return false
    this.landTray(t)
    const x0 = Math.min(t.x, b.x0)
    const y0 = Math.min(t.y, b.y0)
    const x1 = Math.max(t.x + t.w, b.x1)
    const y1 = Math.max(t.y + t.h, b.y1)
    if (x1 - x0 - t.w < 0.01 && y1 - y0 - t.h < 0.01) return false
    Object.assign(t, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
    return true
  }

  // Fit to pieces, in a tray's menu.
  shrinkTray(id: string) {
    const t = this.trays.find((x) => x.id === id)
    if (!t || (this.guard && !this.guard())) return
    this.fitTray(t)
    this.saveTray(t, false)
    this.invalidate()
  }

  // After this player dropped pieces (ids) with the pointer at (wx, wy): everything carried goes in
  // the tray given (null: none), or else the tray under the pointer, and comes out of its tray when
  // let go of anywhere else. Every tray that gained pieces, or had them moved, grows if they stick out.
  placeInTrays(ids: Iterable<number>, wx: number, wy: number, into?: Tray | null): TrayChange | undefined {
    if (!this.trays.length) return
    for (let k = this.trays.length - 1; k >= 0 && into === undefined; k--) {
      const t = this.trays[k]
      if (wx >= t.x && wx <= t.x + t.w && wy >= t.y && wy <= t.y + t.h) into = t
    }
    const touched = this.setTray(this.withGroups(ids), into ? into.id : null)
    const left = [...touched].filter((t) => t !== into)
    if (into) touched.add(into)
    this.refitTrays(touched)
    return { into, left }
  }

  // Trays set to sort by themselves lay everything in them out in a grid, after pieces were put in
  // them or taken out (what placeInTrays returned).
  autoSort(change?: TrayChange) {
    if (!change) return
    const list = change.into || change.left ? [change.into, ...(change.left || [])] : [change as Tray]
    for (const t of list) if (t?.auto && t.pieces.length) this.sortSelection(false, t)
  }

  // Turns a tray's own sorting on or off, for everyone. Turning it on sorts what is in it now.
  setTrayAuto(id: string, on: boolean) {
    const t = this.trays.find((x) => x.id === id)
    if (!t || !!t.auto === on) return
    if (this.guard && !this.guard()) return
    t.auto = on
    this.saveTray(t, false)
    this.invalidate()
    this.autoSort({ into: t })
  }

  // The screen rectangles, [x0, y0, x1, y1], of a tray's buttons along its top edge, standing out over
  // it a little like a note's: its menu on the top right corner and its auto sort switch beside it. While
  // that corner is out of view, they stay in view over the tray.
  trayButtons(t: Tray): { menu: Rect4; auto: Rect4; tag: number } {
    const tag = this.trayTag()
    const step = tag * 1.18
    const [x0, y0] = this.toScreen(t.x, t.y)
    const [x1, y1] = this.toScreen(t.x + t.w, t.y + t.h)
    const x = Math.max(Math.min(x1, this.vw - 12 - tag * BTN_OUT), Math.min(x1, x0 + tag + step))
    const y = Math.min(Math.max(y0, (this.oy ? 12 : 70) + tag * BTN_OUT), Math.max(y0, y1 - tag))
    const menu = cornerButton(x, y, tag)
    return { menu, auto: [menu[0] - step, menu[1], menu[2] - step, menu[3]], tag }
  }

  // Whether a tray is big enough on the screen to hold its number and buttons along its top edge.
  // Zoomed far out it isn't, and they are left out.
  trayTagsFit(t: Tray) {
    const tag = this.trayTag()
    const gap = tag * 0.3
    const w = (t.num ? tag + gap : 0) + tag * 2 + gap
    return t.w * this.cam.z >= w && t.h * this.cam.z >= tag * 1.5
  }

  // The tray button at a screen point, if any: { tray, kind }, kind being 'menu' or 'auto'.
  trayButtonAt(sx: number, sy: number) {
    for (let k = this.trays.length - 1; k >= 0; k--) {
      const t = this.trays[k]
      if (this.hovered !== `tray:${t.id}` || !this.trayTagsFit(t)) continue
      const b = this.trayButtons(t)
      for (const kind of ['menu', 'auto'] as const) {
        const [x0, y0, x1, y1] = b[kind]
        if (sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1) return { tray: t, kind }
      }
    }
    return null
  }

  // Renames or recolours a tray (look: { name } or { color }), for everyone.
  setTrayLook(id: string, look: TrayLook) {
    const t = this.trays.find((x) => x.id === id)
    if (!t || (Object.keys(look) as (keyof TrayLook)[]).every((k) => t[k] === look[k])) return
    if (this.guard && !this.guard()) return
    Object.assign(t, look)
    this.saveTray(t, false)
    this.invalidate()
  }

  // A number key with pieces selected, or Send to in their menu: puts them in the tray with that
  // number (or id) and takes them out of any other tray. In an empty tray they're laid out in a grid in
  // its middle; otherwise they go last, after what's in it already (see appendSpots).
  sendToTray(which: number | string) {
    const t = this.trays.find((x) => (typeof which === 'number' ? x.num === which : x.id === which))
    if (!t) return
    if (this.guard && !this.guard()) return
    const ids = this.freeSelection()
    if (!ids.length) return
    this.settle(ids)
    const mods = this.modules(ids)
    const boxes = mods.map((m) => this.bbox(m, packExtent(this.geo)))
    const moved = this.withGroups(ids)
    const rest = t.pieces.filter((i) => !moved.has(i))
    let spots: Vec2[]
    this.landTray(t)
    if (rest.length) spots = this.appendSpots(rest, boxes, t)
    else {
      // The grid's extent around its middle, put in the middle of the tray.
      spots = pack(boxes, this.geo.S)
      let gx0 = Infinity
      let gx1 = -Infinity
      let gy0 = Infinity
      let gy1 = -Infinity
      boxes.forEach((b, k) => {
        gx0 = Math.min(gx0, spots[k][0] - (b.x1 - b.x0) / 2)
        gx1 = Math.max(gx1, spots[k][0] + (b.x1 - b.x0) / 2)
        gy0 = Math.min(gy0, spots[k][1] - (b.y1 - b.y0) / 2)
        gy1 = Math.max(gy1, spots[k][1] + (b.y1 - b.y0) / 2)
      })
      const dx = t.x + t.w / 2 - (gx0 + gx1) / 2
      const dy = t.y + t.h / 2 - (gy0 + gy1) / 2
      spots = spots.map(([x, y]) => [x + dx, y + dy])
    }
    const x0 = this.x.slice()
    const y0 = this.y.slice()
    mods.forEach((m, k) => {
      const b = boxes[k]
      const dx = spots[k][0] - (b.x0 + b.x1) / 2
      const dy = spots[k][1] - (b.y0 + b.y1) / 2
      for (const i of m) {
        this.x[i] += dx
        this.y[i] += dy
      }
    })
    const changed = this.snapModules(mods)
    // Ease everything from where it was, not just what the snap moved.
    for (const i of ids) {
      if (!this.moving.has(i)) this.moving.set(i, [this.x[i], this.y[i]])
      this.x[i] = x0[i]
      this.y[i] = y0[i]
    }
    this.toTop(new Set(ids))
    const change = this.placeInTrays(ids, 0, 0, t)
    this.commit(changed)
    this.autoSort(change)
  }

  // Where boxes (of modules, in the order they lie) go when put after the pieces in rest: on along
  // the bottom row of rest, left to right, then in new rows under it, like lines of text. The rows
  // are as wide as the tray, or as a square grid of everything if that's wider. Returns each box's centre.
  appendSpots(rest: number[], boxes: Box[], tray: Tray) {
    const S = this.geo.S
    const gap = S * 0.12
    const have = this.modules(rest).map((m) => this.bbox(m, packExtent(this.geo)))
    const all = have.concat(boxes)
    const left = Math.min(...have.map((b) => b.x0))
    const avg = all.reduce((a, b) => a + b.x1 - b.x0 + gap, 0) / all.length
    const right = Math.max(...have.map((b) => b.x1), tray.x + tray.w - gap * 2, left + Math.ceil(Math.sqrt(all.length)) * avg - gap)
    // The bottom row: what lies within half a piece of the lowest middle.
    const mid = (b: Box) => (b.y0 + b.y1) / 2
    const low = Math.max(...have.map(mid))
    const row = have.filter((b) => mid(b) > low - S / 2)
    let x = Math.max(...row.map((b) => b.x1)) + gap
    const cy = row.reduce((a, b) => a + mid(b), 0) / row.length
    let bottom = Math.max(...have.map((b) => b.y1))
    // The top of the new row being filled, once the bottom row is full; boxes line up along it.
    let top: number | null = null
    // In reading order of where they lie now.
    const order = boxes.map((_, k) => k).sort((a, b) => {
      const p = boxes[a]
      const q = boxes[b]
      return Math.round((mid(p) - mid(q)) / S) || p.x0 - q.x0
    })
    const out: Vec2[] = new Array(boxes.length)
    for (const k of order) {
      const b = boxes[k]
      const w = b.x1 - b.x0
      const h = b.y1 - b.y0
      if (x + w > right + gap && x > left) {
        x = left
        top = bottom + gap
      }
      const y = top === null ? cy : top + h / 2
      out[k] = [x + w / 2, y]
      bottom = Math.max(bottom, y + h / 2)
      x += w + gap
    }
    return out
  }

  // After pieces were turned or sorted: the trays they're in grow if they stick out.
  fitTraysOf(ids: Iterable<number>) {
    const set: Set<number> = ids instanceof Set ? ids : new Set(ids)
    this.refitTrays(this.trays.filter((t) => t.pieces.some((i) => set.has(i))))
  }

  refitTrays(trays: Iterable<Tray> & { size?: number; length?: number }) {
    for (const t of trays) if (this.growTray(t)) this.saveTray(t, false)
    if (trays.size || trays.length) this.invalidate()
  }

  // A press on a tray's corner: resizes it, keeping the opposite corner in place.
  startTraySize(th: TrayHit, pointer: number, wx: number, wy: number) {
    const t = th.tray
    if (this.guard && !this.guard()) return
    if (this.selCount) this.setSelection(new Set())
    this.selectRef(null)
    this.selectTray(t.id)
    this.landTray(t)
    this.trays = this.trays.filter((x) => x !== t).concat(t)
    const cx = th.cx || 0
    const cy = th.cy || 0
    this.traySize = { id: t.id, pointer, cx, cy, dx: t.x + t.w * cx - wx, dy: t.y + t.h * cy - wy, moved: false }
    const cursor = this.cursorFor(-1, null, th)
    this.hold()
    this.canvas.style.cursor = cursor
    this.invalidate()
  }

  // Never smaller than what's in it, or than a couple of pieces.
  moveTraySize(wx: number, wy: number) {
    const d = this.traySize!
    const t = this.trays.find((x) => x.id === d.id)
    if (!t) return
    d.moved = true
    const min = this.geo.S * 2
    const b = this.trayContent(t, this.trayEdge)
    // One side of it, from a to b, with the pieces in it from lo to hi: the end being dragged goes to v.
    const size = (a: number, b: number, end: number, v: number, lo = Infinity, hi = -Infinity): Vec2 =>
      end ? [a, Math.max(v, a + min, hi)] : [Math.min(v, b - min, lo), b]
    const [x0, x1] = size(t.x, t.x + t.w, d.cx, wx + d.dx, b?.x0, b?.x1)
    const [y0, y1] = size(t.y, t.y + t.h, d.cy, wy + d.dy, b?.y0, b?.y1)
    Object.assign(t, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
    this.out.tray.call()
    this.invalidateView()
  }

  sendTrayLive() {
    const t = this.trays.find((x) => x.id === this.traySize?.id)
    if (t) this.saveTray(t, true)
  }

  endTraySize() {
    const d = this.traySize
    if (!d) return
    this.traySize = null
    this.out.tray.cancel()
    const t = this.trays.find((x) => x.id === d.id)
    if (t && d.moved) this.saveTray(t, false)
    this.invalidate()
  }

  // A press on a tray's border, or with alt anywhere in it: moves it, carrying the pieces in it along.
  // The pieces are only picked up once the pointer moves, so a click just selects the tray.
  startTrayDrag(t: Tray, pointer: number, sx: number, sy: number, wx: number, wy: number) {
    if (this.guard && !this.guard()) return
    if (this.selCount) this.setSelection(new Set())
    this.selectRef(null)
    this.selectTray(t.id)
    this.trays = this.trays.filter((x) => x !== t).concat(t)
    this.carry = {
      pointer,
      wx,
      wy,
      sx0: sx,
      sy0: sy,
      moved: false,
      note: null,
      refs: [],
      notes: [],
      trays: [{ id: t.id, x: t.x, y: t.y }],
      lift: { wx, wy, sx, sy },
    }
    this.hold()
    this.invalidate()
  }

  // Pieces someone else put in the tray this player is carrying join what's carried, easing over
  // from where they landed, so they move with it rather than being left behind.
  pickUp() {
    const c = this.carry
    const t = c?.trays[0] && !c.lift && this.trays.find((x) => x.id === c.trays[0].id)
    if (!t || (this.drag && !this.drag.tray)) return
    // An empty tray on the move: these are the first pieces it carries.
    if (!this.drag) {
      const p = this.pointers.get(c.pointer)
      const ids = this.trayPieces(t)
      if (!c.moved || !p || !ids.length) return
      const [wx, wy] = c.at || this.toWorld(...p)
      this.startDrag(ids, wx, wy, c.pointer, p[0], p[1], true)
      this.drag!.moved = true
      return
    }
    const d = this.drag
    const add = this.trayPieces(t).filter((i) => !d.set.has(i))
    if (!add.length) return
    const grow = (a: Float64Array) => {
      const b = new Float64Array(a.length + add.length)
      b.set(a)
      return b
    }
    for (const k of ['cx', 'cy', 'sa', 'tx', 'ty'] as const) d[k] = grow(d[k])
    for (const i of add) {
      const j = d.ids.length
      const [x, y] = this.target(i)
      const [ox, oy] = rot(x - d.px, y - d.py, -d.k)
      const [nx, ny] = rot(this.x[i] - d.px, this.y[i] - d.py, -d.k)
      d.ids.push(i)
      d.set.add(i)
      d.ox.push(ox)
      d.oy.push(oy)
      d.r0.push(mod4(this.r[i] - d.k))
      d.cx[j] = ox
      d.cy[j] = oy
      d.tx[j] = nx - ox
      d.ty[j] = ny - oy
      this.moving.delete(i)
      this.turns.delete(i)
    }
    d.spinning = true
    if (this.lift) {
      this.lift.ids = d.ids
      this.lift.set = d.set
    }
    this.toTop(new Set(add))
    this.send({ type: 'grab', ids: d.ids, ox: d.ox.map(r2), oy: d.oy.map(r2), r0: d.r0, px: r2(d.px), py: r2(d.py), k: d.k, tray: true })
    this.invalidate()
  }

  // Which way the table moves while something is held near the edge of the view: -1, 0 or 1 on each
  // axis. Only once it has been moved, so pressing on something near the edge doesn't move the table.
  edgeDir() {
    const held = this.drag || this.carry || this.refDrag || this.traySize
    if (!held?.moved) return [0, 0]
    const p = this.drag ? [this.drag.sx, this.drag.sy] : this.pointers.get(held.pointer)
    if (!p) return [0, 0]
    const [sx, sy] = p
    const dir = (v: number, size: number) => (v < EDGE_PX ? -1 : v > size - EDGE_PX ? 1 : 0)
    const x = dir(sx, this.vw)
    const y = dir(sy, this.vh)
    // Not at the lines between the panes, where carried pieces cross into another one.
    const inner = (v: number, o: number, size: number, full: number) => (v < 0 ? o > 0.5 : v > 0 && o + size < full - 0.5)
    const { width, height } = this.rect
    return [inner(x, this.ox, this.vw, width) ? 0 : x, inner(y, this.oy, this.vh, height) ? 0 : y]
  }

  // After the table moves under the pointer, what it holds keeps up with it.
  follow() {
    if (this.drag) {
      this.drag.moved = true
      this.updatePivot()
      this.out.live.call()
    } else if (this.carry?.moved) {
      const p = this.pointers.get(this.carry.pointer)
      if (p) this.moveCarry(...this.toWorld(...p))
    }
    const d = this.refDrag
    const p = d?.moved && this.pointers.get(d.pointer)
    if (p) this.moveRef(...this.toWorld(...p))
    const ts = this.traySize
    const tp = ts?.moved && this.pointers.get(ts.pointer)
    if (tp) this.moveTraySize(...this.toWorld(...tp))
    if (this.marquee) this.updateMarquee()
  }

  // ---- rendering ----------------------------------------------------------

  render() {
    if (this.raf === -1) return
    this.raf = 0
    const now = performance.now()
    const dt = Math.min(64, now - this.last)
    this.last = now
    // Whether to draw again next frame: everything, the table for the camera (view), or only the
    // 2D layers on top (over).
    let again = false
    let view = false
    let over = false

    if (this.camAnim) {
      const a = this.camAnim
      const was = this.pane
      this.usePane(a.pane)
      const t = Math.min(1, (now - a.t0) / a.ms)
      const e = 1 - Math.pow(1 - t, 3)
      const lz = Math.log(a.from.z) + (Math.log(a.to.z) - Math.log(a.from.z)) * e
      this.cam = {
        x: a.from.x + (a.to.x - a.from.x) * e,
        y: a.from.y + (a.to.y - a.from.y) * e,
        z: Math.exp(lz),
      }
      if (t >= 1) {
        this.camAnim = null
        if (!a.away) this.clampCam()
      } else view = true
      this.usePane(was)
      if (this.marquee) this.updateMarquee()
    }

    let [vx, vy] = this.edgeDir()
    for (const k of this.panKeys) {
      vx += PAN_KEYS[k][0]
      vy += PAN_KEYS[k][1]
    }
    vx = Math.sign(vx)
    vy = Math.sign(vy)
    // The camera's velocity, in screen pixels per second, eases toward the held direction and
    // back to rest, so starting and stopping glide rather than jump.
    const pv = (this.panV ||= [0, 0])
    if (vx || vy) {
      this.panSince ||= now
      const boost = 1 + (PAN_BOOST - 1) * Math.min(1, (now - this.panSince) / PAN_RAMP)
      const s = (PAN_SPEED * boost) / Math.hypot(vx, vy)
      vx *= s
      vy *= s
    } else this.panSince = 0
    if (vx || vy || pv[0] || pv[1]) {
      // Coming from rest the last frame may be long ago; step as if it were the one before.
      const pdt = pv[0] || pv[1] ? dt : Math.min(dt, 17)
      const k = ease(pdt, PAN_EASE)
      pv[0] += (vx - pv[0]) * k
      pv[1] += (vy - pv[1]) * k
      if (!vx && !vy && Math.hypot(pv[0], pv[1]) < 5) pv[0] = pv[1] = 0
      this.cam.x += (pv[0] * pdt) / 1000 / this.cam.z
      this.cam.y += (pv[1] * pdt) / 1000 / this.cam.z
      this.clampCam()
      this.follow()
      view = true
    }

    if (this.drag) {
      const d = this.drag
      const target = d.k * Q
      d.angle += (target - d.angle) * ease(dt, 45)
      if (Math.abs(target - d.angle) > 0.001) again = true
      else d.angle = target
      if (d.spinning) {
        const f = ease(dt, 45)
        const fm = ease(dt, 60)
        let left = 0
        let far = 0
        for (let j = 0; j < d.sa.length; j++) {
          d.sa[j] -= d.sa[j] * f
          d.tx[j] -= d.tx[j] * fm
          d.ty[j] -= d.ty[j] * fm
          left = Math.max(left, Math.abs(d.sa[j]))
          far = Math.max(far, Math.abs(d.tx[j]) + Math.abs(d.ty[j]))
        }
        if (left > 0.001 || far > 0.05) again = true
        else {
          d.sa.fill(0)
          d.tx.fill(0)
          d.ty.fill(0)
          d.spinning = false
        }
      }
    }
    if (this.swing(dt)) again = true
    if (this.rsway.size && this.stepRemoteSways(dt)) again = true

    if (this.lift) {
      const l = this.lift
      l.value += (l.target - l.value) * ease(dt, l.target ? 55 : 70)
      if (Math.abs(l.target - l.value) < 0.005) {
        l.value = l.target
        if (!l.target) {
          this.lift = null
          this.posesDirty = true
        }
      } else again = true
      if (this.drag?.touch && this.lift === l) {
        this.updatePivot()
        this.out.live.call()
      }
    }

    const fu = this.fingerUp
    if (fu && fu.value < 1) {
      fu.value += (1 - fu.value) * ease(dt, 55)
      if (1 - fu.value < 0.005) fu.value = 1
      else again = true
      // What the finger carries follows it up.
      const c = this.carry
      if (c?.pointer === fu.pointer && c.moved && !this.drag) this.moveCarry(...this.fingerAt(fu.pointer, fu.sx, fu.sy))
      const rd = this.refDrag
      if (rd?.pointer === fu.pointer && rd.mode === 'move') this.moveRef(...this.fingerAt(fu.pointer, fu.sx, fu.sy))
    }

    for (const [id, rl] of this.rlift) {
      rl.value += (rl.target - rl.value) * ease(dt, rl.target ? 55 : 70)
      if (Math.abs(rl.target - rl.value) < 0.005) {
        rl.value = rl.target
        if (!rl.target) {
          this.rlift.delete(id)
          this.posesDirty = true
        }
      } else again = true
    }

    for (const [id, c] of this.cursors) {
      if (now - c.t > CURSOR_IDLE) {
        this.cursors.delete(id)
        continue
      }
      const f = ease(dt, 45)
      c.x += (c.tx - c.x) * f
      c.y += (c.ty - c.y) * f
      if (Math.abs(c.tx - c.x) + Math.abs(c.ty - c.y) > 0.05) over = true
      else {
        c.x = c.tx
        c.y = c.ty
      }
      if (c.box && c.tbox) {
        let far = 0
        for (let k = 0; k < 4; k++) {
          c.box[k] += (c.tbox[k] - c.box[k]) * f
          far += Math.abs(c.tbox[k] - c.box[k])
        }
        if (far > 0.05) over = true
        else c.box = c.tbox.slice()
      }
    }
    if (this.cursors.size) {
      clearTimeout(this.idleTimer)
      this.idleTimer = setTimeout(() => this.invalidateOverlay(), CURSOR_IDLE + 100)
    }

    if (this.turns.size) {
      const f = ease(dt, 45)
      // A module's pieces share one turn; ease each turn once.
      const eased = new Set()
      for (const [i, t] of this.turns) {
        if (!this.fr.lifted[i]) this.posesDirty = true
        if (!eased.has(t)) {
          eased.add(t)
          t.a -= t.a * f
        }
        if (Math.abs(t.a) < 0.001) this.turns.delete(i)
      }
      again = true
    }

    const moveEase = ease(dt, 40)
    for (const [i, [tx, ty]] of this.moving) {
      if (!this.fr.lifted[i]) this.posesDirty = true
      this.x[i] += (tx - this.x[i]) * moveEase
      this.y[i] += (ty - this.y[i]) * moveEase
      if (Math.abs(tx - this.x[i]) + Math.abs(ty - this.y[i]) < 0.05) {
        this.x[i] = tx
        this.y[i] = ty
        this.moving.delete(i)
      } else again = true
    }

    this.liftHeld()
    if (this.stepObjs(dt)) again = true

    // Frames stop while the page is hidden, and so does this.
    const rj = this.recentJoins
    if (rj) {
      rj.age += dt
      rj.left -= dt
      if (rj.left <= 0) this.recentJoins = undefined
    }
    if (this.pops.length || this.recentJoins) over = true
    for (const [key, s] of this.strokes) {
      if (this.inkAlpha(s, now) <= 0) this.strokes.delete(key)
      else over = true
    }

    this.draw()
    if (again || view) this.invalidateView()
    else if (over) this.invalidateOverlay()
  }

  // Whether any pane's camera or place changed since the last frame, which then draws the table
  // again even if nothing said so.
  viewsMoved() {
    const dc = this.drawnViews
    let moved = dc.length !== this.panes.length * 7
    dc.length = this.panes.length * 7
    for (let k = 0; k < this.panes.length; k++) {
      const c = (k === this.pane ? this.cam : this.cams[k]) || this.cam
      const p = this.panes[k]
      const at = k * 7
      const now = [c.x, c.y, c.z, p.dx, p.dy, p.dw, p.dh]
      for (let j = 0; j < 7; j++) {
        if (dc[at + j] === now[j]) continue
        dc[at + j] = now[j]
        moved = true
      }
    }
    return moved
  }

  // Whether the scene includes moving objects.
  inMotion() {
    const fu = this.fingerUp
    return (
      !!(this.drag || this.lift || this.carry || this.refDrag || (fu && fu.value < 1)) ||
      this.rlift.size > 0 ||
      this.rsway.size > 0 ||
      this.moving.size > 0 ||
      this.turns.size > 0 ||
      this.lifts.size > 0 ||
      this.glides.size > 0
    )
  }

  // Draws each pane in turn (see split), the left one first.
  draw() {
    const { ctx } = this
    const active = this.pane
    this.notes?.follow()
    if (this.dirty) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
      this.dirty = false
    }
    this.clearOverlay()
    // The GPU draws only when something it shows changed: its canvases keep the last frame
    // otherwise, under the 2D layers drawn every frame.
    const pv = this.panV
    const moved = this.viewsMoved()
    const scene = !!this.gpu && (moved || this.sceneDirty || this.posesDirty || !!this.camAnim || !!(pv && (pv[0] || pv[1])) || this.inMotion())
    // The lower canvas holds only the background, references and stationary
    // pieces. All panes must agree on whether to clear and repaint it.
    const redrawTable = moved || this.posesDirty || this.refs.length > 0
    if (scene) {
      this.sceneDirty = false
      this.prepFrame()
    }
    const updateViews = moved || this.viewsVer !== this.viewFn
    this.viewFn = this.viewsVer
    for (let k = 0; k < this.panes.length; k++) {
      this.usePane(k)
      const { cam, vw, vh } = this
      if (updateViews) for (const fn of this.views) fn(cam, this.panes[k], k)
      if (scene) this.drawGpu({ ...cam, w: vw, h: vh }, k, redrawTable)
      if (!this.split) {
        this.drawChrome(true)
        continue
      }
      // Each pane's 2D drawing stays in it.
      const p = this.panes[k]
      for (const c of [ctx, this.octx]) {
        if (!c) continue
        c.save()
        c.setTransform(1, 0, 0, 1, 0, 0)
        c.beginPath()
        c.rect(p.dx, p.dy, p.dw, p.dh)
        c.clip()
      }
      this.drawChrome(k === active)
      ctx.restore()
      this.octx?.restore()
    }
    this.usePane(active)
  }

  // What every pane's frame shares, worked out once a frame rather than once a pane: the pieces
  // lying still on the table as instances in world units (gStill, see gpu.ts), where each piece
  // lying in a tray is drawn (see poseInto()), in table order in two lists (in a tray, in a lifted
  // tray), and what other players have marked. drawGpu() picks from these what its view shows.
  // Lifted pieces are drawn separately. Only picking up or landing changes their
  // membership here, so moving them doesn't rebuild or upload the whole table.
  prepFrame() {
    const fr = this.fr
    const n = this.n
    if (fr.x.length < n) {
      fr.x = new Float64Array(n)
      fr.y = new Float64Array(n)
      fr.a = new Float64Array(n)
      fr.lifted = new Uint8Array(n)
      fr.trayed = new Int32Array(n)
      fr.up = new Int32Array(n)
      fr.dx = new Float64Array(n)
      fr.dy = new Float64Array(n)
      fr.da = new Float64Array(n)
      fr.ds = new Float64Array(n)
      fr.dstamp = new Float64Array(n)
      fr.tag = new Float64Array(n)
    }
    fr.markedTrays = this.markedBy('tray')
    fr.markedRefs = this.markedBy('refs')
    if (!this.posesDirty) return
    this.posesDirty = false
    fr.lifted.fill(0)
    if (this.lift) for (const i of this.lift.ids) fr.lifted[i] = 1
    for (const rl of this.rlift.values()) for (const i of rl.ids) fr.lifted[i] = 1
    // The pieces in a tray are tagged base, those in a lifted one base + 1.
    const base = (fr.stamp += 2)
    const tag = fr.tag
    for (const t of this.trays) {
      const v = this.upOf('tray', t.id) ? base + 1 : base
      for (const i of t.pieces) tag[i] = v
    }
    const gs = this.gStill
    gs.reset(n)
    let trayed = 0
    let up = 0
    for (const i of this.order) {
      if (fr.lifted[i]) continue
      this.poseInto(i)
      fr.x[i] = this.qx
      fr.y[i] = this.qy
      fr.a[i] = this.qa
      const w = tag[i]
      if (w === base + 1) fr.up[up++] = i
      else if (w === base) fr.trayed[trayed++] = i
      else gs.put(i, this.qa, 1, this.qx, this.qy)
    }
    fr.nTrayed = trayed
    fr.nUp = up
    this.stillVer++
  }

  // Builds a frame for the GPU (see gpu.ts) for view v, in device pixels: the trays and reference
  // images in view, the pieces lying on the table in table order (made in prepFrame()), those in
  // trays, the lifted pieces, and the selected and hovered pieces once more for their outlines.
  drawGpu(v: View, pane: number, redrawTable: boolean) {
    const { dpr } = this
    const z = v.z * dpr
    const sx = (wx: number) => ((wx - v.x) * v.z + v.w / 2) * dpr
    const sy = (wy: number) => ((wy - v.y) * v.z + v.h / 2) * dpr
    // The part of the table in view, in world units.
    const wx0 = v.x - v.w / 2 / v.z
    const wx1 = v.x + v.w / 2 / v.z
    const wy0 = v.y - v.h / 2 / v.z
    const wy1 = v.y + v.h / 2 / v.z

    const gTrays = this.gTrays
    gTrays.reset(this.trays.length)
    const fr = this.fr
    const { markedTrays, markedRefs } = fr
    const radius = Math.min(this.geo.S * 0.25, 10 / v.z) * z
    const bg = rgba(this.colors.bg)
    // Trays lying on the table first, then lifted ones (see raise()), which go over them.
    const trayInto = (t: Tray, up: number) => {
      if (t.x + t.w < wx0 || t.x > wx1 || t.y + t.h < wy0 || t.y > wy1) return
      const color = rgba(trayColor(t.color))
      const on = t.id === this.traySel
      const mark = !on && markedTrays.get(t.id)
      // Turned around the pointer while it swings in the hand (see swing()).
      const [tx, ty, ta] = this.swayed('tray', t.id, t.x + t.w / 2, t.y + t.h / 2)
      const rect = [sx(tx - t.w / 2), sy(ty - t.h / 2), sx(tx + t.w / 2), sy(ty + t.h / 2)]
      const r = Math.min(radius, (rect[2] - rect[0]) / 2, (rect[3] - rect[1]) / 2)
      // Lifting, its see-through fill turns solid, the same colour over the table, so it hides its own
      // shadow and what it's carried over.
      const fill = premul(color, 0.16)
      const solid = [0, 1, 2].map((k) => fill[k] + bg[k] * 0.84).concat(1)
      const f = fill.map((c, k) => c + (solid[k] - c) * up)
      const stroke = premul(on ? rgba(this.colors.sel) : mark ? rgba(mark) : color, on || mark ? 1 : 0.7)
      gTrays.put(rect, f, stroke, r, (on || mark ? 2.5 : 1.25) * dpr, up, ta)
    }
    const trayUp = (t: Tray) => this.upOf('tray', t.id)
    for (const t of this.trays) if (!trayUp(t)) trayInto(t, 0)
    const traysDown = gTrays.count
    for (const t of this.trays) if (trayUp(t)) trayInto(t, trayUp(t))

    const gRefs = this.gRefs
    gRefs.reset(this.refs.length)
    for (const ref of this.refs) {
      const [w, h] = this.refSize(ref)
      if (ref.x + w / 2 < wx0 || ref.x - w / 2 > wx1 || ref.y + h / 2 < wy0 || ref.y - h / 2 > wy1) continue
      const on = this.selRefs.has(ref.id)
      const mark = !on && markedRefs.get(ref.id)
      // Turned around the pointer while it swings in the hand (see swing()).
      const [rx, ry, ra] = this.swayed('ref', ref.id, ref.x, ref.y)
      const rect = [sx(rx - w / 2), sy(ry - h / 2), sx(rx + w / 2), sy(ry + h / 2)]
      gRefs.put(rect, premul(rgba(on ? this.colors.sel : mark || this.colors.dot)), (on || mark ? 3 : 1) * dpr, ref.opacity ?? 1, this.refTrim(ref), ra, this.upOf('ref', ref.id))
    }

    const R = this.radius
    const seen = (x: number, y: number, e: number) => x + e >= wx0 && x - e <= wx1 && y + e >= wy0 && y - e <= wy1
    const gp = this.gPieces
    gp.reset(2 * this.n + 8)
    const lifted = this.lift?.set
    // The pieces lying still in trays, where prepFrame() found them: those this view shows, from a list.
    const lying = (list: Int32Array, count: number) => {
      for (let k = 0; k < count; k++) {
        const i = list[k]
        if (seen(fr.x[i], fr.y[i], R)) this.gpuPiece(i, fr.x[i], fr.y[i], fr.a[i], 1, v)
      }
    }
    // Trays lie above the pieces on the table (drawn from gStill), and the pieces in them above the
    // trays. Pieces in a lifted tray go over it, after the trays lying down.
    lying(fr.trayed, fr.nTrayed)
    // No lifted tray in this view: what little shows of the pieces in one goes with the others.
    const upShown = traysDown < gTrays.count
    if (!upShown) lying(fr.up, fr.nUp)
    const trayed = [0, gp.count]
    const trayedUp = [gp.count, 0]
    if (upShown) lying(fr.up, fr.nUp)
    // Carried pieces (ours and others'), as they're drawn: x, y, angle and scale in fr.dx, dy, da and
    // ds, for the pieces stamped with this frame's stamp. Outlines use these, so they fit the pieces
    // while they're lifted, carried and put down again. Those riding in a moved tray come first,
    // lying flat in it; then those lifted themselves, which cast a shadow.
    const stamp = ++fr.stamp
    const drawn = (i: number, x: number, y: number, a: number, s: number) => {
      fr.dx[i] = x
      fr.dy[i] = y
      fr.da[i] = a
      fr.ds[i] = s
      fr.dstamp[i] = stamp
    }
    const ours = (tray: boolean) => {
      if (!this.lift || !!this.lift.tray !== tray) return
      this.liftPoses((i, x, y, a, s) => {
        drawn(i, x, y, a, s)
        if (seen(x, y, R * s)) this.gpuPiece(i, x, y, a, s, v)
      })
    }
    // Pieces other players carry, grown a little as ours are.
    let rvalue = 0
    const theirs = (tray: boolean) => {
      for (const [client, rl] of this.rlift) {
        if (!!rl.tray !== tray) continue
        const s = tray ? 1 : 1 + 0.045 * rl.value
        if (!tray) rvalue = Math.max(rvalue, rl.value)
        // Swinging as they carry them, around their pointer.
        const w = this.rsway.get(client)
        const sa = w?.pieces && w.a ? w.a : 0
        const sc = Math.cos(sa)
        const ss = Math.sin(sa)
        for (const i of rl.ids) {
          if (lifted?.has(i)) continue
          this.poseInto(i)
          if (sa) {
            const dx = this.qx - w!.ex
            const dy = this.qy - w!.ey
            this.qx = w!.ex + dx * sc - dy * ss
            this.qy = w!.ey + dx * ss + dy * sc
            this.qa += sa
          }
          drawn(i, this.qx, this.qy, this.qa, s)
          if (seen(this.qx, this.qy, R * s)) this.gpuPiece(i, this.qx, this.qy, this.qa, s, v)
        }
      }
    }
    ours(true)
    theirs(true)
    trayedUp[1] = gp.count - trayedUp[0]
    const lift = [gp.count, 0]
    ours(false)
    theirs(false)
    lift[1] = gp.count - lift[0]
    // The outlined pieces exactly as they're drawn, and the box around them on the screen. Those
    // in skip are left out.
    const outlined = (ids: Iterable<number>, box: number[], skip?: Set<number> | null) => {
      const first = gp.count
      for (const i of ids) {
        if (skip?.has(i)) continue
        let x: number
        let y: number
        let a: number
        let s: number
        if (fr.dstamp[i] === stamp) {
          x = fr.dx[i]
          y = fr.dy[i]
          a = fr.da[i]
          s = fr.ds[i]
        } else {
          this.poseInto(i)
          x = this.qx
          y = this.qy
          a = this.qa
          s = 1
        }
        const e = R * s * z
        if (!seen(x, y, R * s)) continue
        this.gpuPiece(i, x, y, a, s, v)
        const X = sx(x)
        const Y = sy(y)
        box[0] = Math.min(box[0], X - e)
        box[1] = Math.min(box[1], Y - e)
        box[2] = Math.max(box[2], X + e)
        box[3] = Math.max(box[3], Y + e)
      }
      return [first, gp.count - first]
    }
    // While carrying pieces, the selection outline goes under them, and leaves them out.
    const selBox = [Infinity, Infinity, -Infinity, -Infinity]
    const carried = this.drag && lifted
    const sel = this.sel.size ? outlined(this.sel, selBox, carried) : [0, 0]
    const hlBox = [Infinity, Infinity, -Infinity, -Infinity]
    // The hover outline leaves out selected pieces, which have the selection's.
    const hover = this.hl && !this.drag ? this.hl.ids : null
    // The pieces we carry are outlined too, over everything. There is no hover while carrying, so
    // they take its place. Pieces riding along in a moved tray are not.
    const hl = this.drag && this.lift ? (this.drag.tray ? [0, 0] : outlined(this.lift.ids, hlBox)) : hover?.length ? outlined(hover, hlBox, this.sel) : [0, 0]
    // What other players hold, select or hover over, each in their cursor colour. What they carry is
    // outlined as it's drawn, lifted, over everything, like ours.
    const extra: GpuOutline[] = []
    const tag = fr.tag
    const upList: number[] = []
    const idList: number[] = []
    const clients = (function* (e: Engine) {
      yield* e.marks.keys()
      for (const c of e.remote.keys()) if (!e.marks.has(c)) yield c
    })(this)
    for (const c of clients) {
      if (extra.length >= MAX_OUTLINES) break
      const m = this.marks.get(c)
      const rl = this.rlift.get(c)
      // Pieces riding along in a tray they move aren't outlined, as with ours. Those they carry
      // themselves are tagged upT, the rest as they're listed idT, so each is listed once.
      const tray = rl?.target && rl.tray
      const upT = (fr.stamp += 2)
      const idT = upT + 1
      upList.length = 0
      idList.length = 0
      if (rl?.target && !tray) {
        for (const i of rl.ids) {
          if (lifted?.has(i) || tag[i] === upT) continue
          tag[i] = upT
          upList.push(i)
        }
      }
      // Pieces we carry are left out: they're outlined in our colour, where we hold them.
      const held = tray ? null : this.remote.get(c)?.ids
      for (const list of [m?.sel, m?.hl, held]) {
        for (const i of list || []) {
          if (tag[i] === upT || tag[i] === idT || lifted?.has(i)) continue
          tag[i] = idT
          idList.push(i)
        }
      }
      const color = rgba(this.colorOf(c))
      if (idList.length) {
        const box = [Infinity, Infinity, -Infinity, -Infinity]
        extra.push({ range: outlined(idList, box), box, color })
      }
      if (upList.length) {
        const box = [Infinity, Infinity, -Infinity, -Infinity]
        extra.push({ range: outlined(upList, box), box, color, over: true })
      }
    }

    // One shadow for everything lifted: pieces, and trays being moved.
    let lv = Math.max(this.lift && !this.lift.tray ? this.lift.value : 0, rvalue)
    for (const t of this.trays) lv = Math.max(lv, this.upOf('tray', t.id))
    this.gpu!.frame({
      dpr,
      redrawTable,
      W: this.pw,
      H: this.ph,
      pane: this.split ? { x: this.panes[pane].dx, y: this.panes[pane].dy, clear: !pane } : undefined,
      cam: [v.x, v.y, z],
      sprite: this.sprite.world,
      bg,
      trays: { data: gTrays.data, count: gTrays.count, down: traysDown },
      refs: gRefs,
      still: { data: this.gStill.data, count: this.gStill.count, ver: this.stillVer },
      pieces: gp,
      seg: { trayed, trayedUp, lift, sel, hl },
      selBox,
      hlBox,
      extra,
      selColor: rgba(this.colors.sel),
      hlColor: rgba(this.drag ? this.colors.sel : this.colors.line || '#000'),
      hlOver: !!this.drag,
      outline: [2.5 * dpr, 0.5 * dpr],
      selUnder: !!this.drag,
      shadow: { color: rgba(this.colors.shadow), lift: lv },
    })
  }

  // Adds piece i at (x, y), turned a and scaled s, to the frame's instances for view v, like a 2D
  // drawImage with the transform (a b c d e f).
  gpuPiece(i: number, x: number, y: number, a: number, s: number, v: View) {
    const [px, py] = project(v, v.w, v.h, x, y)
    this.gPieces.put(i, a, v.z * this.dpr * s, px * this.dpr, py * this.dpr)
  }

  // Where each lifted piece is drawn: fn(i, x, y, angle, scale). Lifted pieces grow a little,
  // spreading out from the pointer as they do, or from (cx, cy) off it when set (a tray's middle, in
  // the carried pieces' own frame, before any turn). Carried, each sits at its offset from the
  // pointer, turned with the carry and with what's left of a spin around its module's middle, and
  // of a gather (G). Landing after a drop, they shrink back to where they lie.
  liftPoses(fn: (i: number, x: number, y: number, a: number, s: number) => void) {
    const l = this.lift!
    const s = l.tray ? 1 : 1 + 0.045 * l.value
    const d = this.drag && this.drag.set === l.set ? this.drag : null
    const a = d ? d.angle + (this.hand?.held ? this.hand.a : 0) : l.angle
    // Growing around (cx, cy) moves the pointer's own spot by (1 - s) of the way to it, turned with
    // the pieces: (px, py) is where the carried pieces' origin is drawn, in world units.
    const gx = (l.cx || 0) * (1 - s)
    const gy = (l.cy || 0) * (1 - s)
    const px = l.px + gx * Math.cos(a) - gy * Math.sin(a)
    const py = l.py + gx * Math.sin(a) + gy * Math.cos(a)
    if (!d) {
      // Landing, with what's left of a turn.
      for (const i of l.ids) {
        this.poseInto(i)
        fn(i, px + (this.qx - l.px) * s, py + (this.qy - l.py) * s, this.qa, s)
      }
      return
    }
    const ca = Math.cos(a)
    const sa = Math.sin(a)
    for (let j = 0; j < d.ids.length; j++) {
      const t = d.sa[j]
      const dx = d.ox[j] - d.cx[j]
      const dy = d.oy[j] - d.cy[j]
      const ox = d.spinning ? d.cx[j] + dx * Math.cos(t) - dy * Math.sin(t) + d.tx[j] : d.ox[j]
      const oy = d.spinning ? d.cy[j] + dx * Math.sin(t) + dy * Math.cos(t) + d.ty[j] : d.oy[j]
      fn(d.ids[j], px + (ox * ca - oy * sa) * s, py + (ox * sa + oy * ca) * s, d.r0[j] * Q + (d.spinning ? t : 0) + a, s)
    }
  }

  // Screen-space overlays: the selection box and the selected reference image's handles. mine: this
  // is the active pane, which shows what's only on the screen: the selection box and trimming.
  drawChrome(mine: boolean) {
    const { ctx, dpr } = this
    const sel = this.refSel && this.refs.find((r) => r.id === this.refSel)
    if (sel) {
      this.dirty = true
      const [x0, y0, x1, y1] = this.refRect(sel)
      ctx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
      this.tiltFor('ref', sel.id)
      this.tiltCtx(ctx)
      this.tilt = null
      ctx.lineWidth = 1.5
      ctx.strokeStyle = this.colors.sel
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0)
      ctx.fillStyle = this.colors.bg
      // No handle in the top right corner, which holds the menu button, and none while trimming.
      for (const [hx, hy] of this.trim
        ? []
        : [
            [x0, y0],
            [x0, y1],
            [x1, y1],
          ]) {
        ctx.beginPath()
        ctx.roundRect(hx - HANDLE / 2 - 1, hy - HANDLE / 2 - 1, HANDLE + 2, HANDLE + 2, 3)
        ctx.fill()
        ctx.stroke()
      }
    }
    // Trimming: what would be cut away is shaded, the part kept is outlined.
    const tb = mine && sel && this.trim?.id === sel.id && this.trimRect()
    if (tb) {
      const [x0, y0, x1, y1] = this.refRect(sel)
      ctx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
      ctx.beginPath()
      ctx.rect(x0, y0, x1 - x0, y1 - y0)
      ctx.rect(tb[0], tb[1], tb[2] - tb[0], tb[3] - tb[1])
      ctx.fillStyle = 'rgba(0, 0, 0, 0.5)'
      ctx.fill('evenodd')
      ctx.lineWidth = 1.5
      ctx.setLineDash([5, 4])
      ctx.strokeStyle = this.colors.sel
      ctx.strokeRect(tb[0], tb[1], tb[2] - tb[0], tb[3] - tb[1])
      ctx.setLineDash([])
    }
    this.drawPops()
    this.drawCursors(mine)
    const m = mine && this.marquee
    if (m && Math.abs(m.sx - m.sx0) + Math.abs(m.sy - m.sy0) > 2) {
      // Above the trays, which it can be in.
      const ctx = this.octx || this.ctx
      const [x, y, x1, y1] = this.marqueeBox(m)
      const w = x1 - x
      const h = y1 - y
      this.dirty = true
      ctx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
      ctx.globalAlpha = 0.1
      ctx.fillStyle = this.colors.sel
      ctx.fillRect(x, y, w, h)
      ctx.globalAlpha = 1
      ctx.lineWidth = 1
      ctx.strokeStyle = this.colors.sel
      ctx.strokeRect(x + 0.5, y + 0.5, w, h)
    }
  }

  // What was connected since the last visit (as RoomDetails has it) gets a rainbow border for a while:
  // around each piece, or each module of them.
  showConnections(pieces: [number, string][]) {
    const patches = newPatches(pieces, this.g, this.room.cols, this.room.rows, this.geo).map(({ cells, edges, cx, cy }) => {
      const path = new Path2D()
      for (const line of edges) for (let k = 0; k < line.length; k += 2) k ? path.lineTo(line[k], line[k + 1]) : path.moveTo(line[k], line[k + 1])
      return { cells, path, cx, cy }
    })
    this.recentJoins = patches.length ? { patches, left: GLOW_MS, age: 0 } : undefined
    this.invalidateOverlay()
  }

  // Over the trays, so what's in one shows too.
  paintConnections() {
    const { dpr, cam } = this
    const ctx = this.octx!
    const { patches, left, age } = this.recentJoins!
    const alpha = Math.min(1, left / GLOW_FADE, age / GLOW_FADE)
    const turn = calmMotion() ? 0 : (age / GLOW_TURN) * Math.PI * 2
    ctx.save()
    ctx.lineCap = ctx.lineJoin = 'round'
    for (const { cells, path, cx, cy } of patches) {
      const a = cells[0]
      // Picked up, or taken apart since.
      if (this.fr.lifted[a] || cells.some((i) => this.g[i] !== this.g[a])) continue
      this.poseInto(a)
      const [x, y] = this.toScreen(this.qx, this.qy)
      const z = dpr * cam.z
      ctx.setTransform(z, 0, 0, z, (this.ox + x) * dpr, (this.oy + y) * dpr)
      ctx.rotate(this.qa)
      const rainbow = ctx.createConicGradient(turn, cx, cy)
      for (let k = 0; k <= 12; k++) rainbow.addColorStop(k / 12, `hsl(${k * 30} 95% 58%)`)
      ctx.strokeStyle = rainbow
      // A soft glow, then the border itself.
      for (const [width, strength] of [[9, 0.3], [3.5, 1]]) {
        ctx.globalAlpha = alpha * strength
        ctx.lineWidth = width / cam.z
        ctx.stroke(path)
      }
    }
    ctx.restore()
  }

  // A ring and a few sparks growing out of each new seam, fading as they go. White with a soft
  // shadow, so they show on any picture.
  drawPops() {
    if (!this.livePops().length) return
    this.dirty = true
    this.paintPops(this.ctx, this.cam, this.vw, this.vh, this.pops, this.dpr)
  }

  livePops() {
    const now = performance.now()
    return (this.pops = this.pops.filter((p) => now - p.t0 < POP_MS))
  }

  // Paints bursts on ctx for a view of vw by vh with camera cam.
  paintPops(ctx: CanvasRenderingContext2D, cam: Cam, vw: number, vh: number, pops: Pop[], dpr = this.dpr, scale = 1) {
    const now = performance.now()
    ctx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
    ctx.shadowBlur = 4
    ctx.strokeStyle = '#fff'
    ctx.fillStyle = '#fff'
    const size = Math.max(8, Math.min(44, this.geo.S * cam.z * 0.4)) * scale
    for (const p of pops) {
      const t = (now - p.t0) / POP_MS
      if (t < 0) continue
      const e = 1 - (1 - t) ** 3
      const [sx, sy] = project(cam, vw, vh, p.x, p.y)
      ctx.globalAlpha = (1 - t) ** 1.5
      ctx.lineWidth = 2.5 * (1 - t) + 0.5
      ctx.beginPath()
      ctx.arc(sx, sy, size * (0.25 + 0.75 * e), 0, Math.PI * 2)
      ctx.stroke()
      const d = size * (0.35 + 1.05 * e)
      const r = 2.2 * (1 - t) + 0.4
      for (let k = 0; k < 6; k++) {
        const a = p.a + (k * Math.PI) / 3
        ctx.beginPath()
        ctx.arc(sx + Math.cos(a) * d, sy + Math.sin(a) * d, r, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    ctx.globalAlpha = 1
    ctx.shadowBlur = 0
    ctx.shadowColor = 'transparent'
  }

  // What the pointer is over, for showing buttons: 'ref:<id>', 'tray:<id>' or null.
  hoverKey({ rh, th }: { rh?: RefHit | null; th?: TrayHit | null }) {
    return rh ? objKey('ref', rh.ref.id) : th ? objKey('tray', th.tray.id) : null
  }

  setHovered(key: string | null) {
    if (this.hovered === key) return
    this.hovered = key
    this.invalidateOverlay()
  }

  // The context menu opened (kind, id) or closed (null) on a tray or image.
  setMenuFor(kind: string | null, id?: string | null) {
    this.menuFor = kind === 'tray' || kind === 'ref' ? `${kind}:${id}` : null
    this.invalidateOverlay()
  }

  // Moves each tray's and image's buttons a frame's worth towards shown (hovered) or hidden.
  stepButtons() {
    const now = performance.now()
    const dt = Math.min(64, now - (this.btnT || now))
    this.btnT = now
    for (const key of [this.hovered, this.menuFor]) if (key && !this.btnShow.has(key)) this.btnShow.set(key, 0)
    let moving = false
    for (const [key, v] of this.btnShow) {
      const to = key === this.hovered || key === this.menuFor ? 1 : 0
      const next = to ? Math.min(1, v + dt / BTN_MS) : Math.max(0, v - dt / BTN_MS)
      if (!next && !to) this.btnShow.delete(key)
      else this.btnShow.set(key, next)
      if (next !== to) moving = true
    }
    if (moving) this.invalidateOverlay()
    else this.btnT = 0
  }

  // How shown a tray's or image's buttons are: { a, s }, the opacity and scale to draw them at, eased.
  // Null when hidden.
  buttonLook(key: string): ButtonLook | null {
    const v = this.btnShow.get(key)
    if (!v) return null
    const e = 1 - (1 - v) ** 3
    return { a: e, s: 0.75 + 0.25 * e }
  }

  // Sets octx to draw at scale s around the screen point (cx, cy).
  scaleAbout(octx: CanvasRenderingContext2D, s: number, cx: number, cy: number) {
    const d = this.dpr
    octx.setTransform(d, 0, 0, d, d * this.ox, d * this.oy)
    this.tiltCtx(octx)
    octx.translate(cx * (1 - s), cy * (1 - s))
    octx.scale(s, s)
  }

  // Each image's menu button: three dots on a chip in the table's colour, so it reads on any image.
  drawRefButtons() {
    const octx = this.octx!
    const { vw, vh } = this
    for (const ref of this.refs) {
      const look = this.buttonLook(`ref:${ref.id}`)
      const b = look && this.refButton(ref)
      if (!b) continue
      if (b[0] > vw || b[1] > vh || b[2] < 0 || b[3] < 0) continue
      this.tiltFor('ref', ref.id)
      this.drawMenuButton(b, look)
    }
    this.tilt = null
    octx.globalAlpha = 1
    octx.setTransform(this.dpr, 0, 0, this.dpr, this.ox * this.dpr, this.oy * this.dpr)
  }

  // A menu button, the same on trays and images as on notes (.note-menu): three dots on a card.
  drawMenuButton([x0, y0, x1, y1]: Rect4, look: ButtonLook) {
    const octx = this.octx!
    const tag = x1 - x0
    this.scaleAbout(octx, look.s, (x0 + x1) / 2, (y0 + y1) / 2)
    octx.globalAlpha = look.a
    octx.beginPath()
    octx.roundRect(x0, y0, tag, y1 - y0, tag * 0.28)
    octx.shadowColor = 'rgba(0, 0, 0, 0.15)'
    octx.shadowBlur = tag * 0.28 * this.dpr
    octx.shadowOffsetY = tag * 0.08 * this.dpr
    octx.fillStyle = this.colors.card || this.colors.bg
    octx.fill()
    octx.shadowColor = 'transparent'
    octx.lineWidth = Math.max(1, tag * 0.056)
    octx.strokeStyle = this.colors.edge || 'rgba(0, 0, 0, 0.1)'
    octx.stroke()
    octx.fillStyle = this.colors.muted || '#888'
    for (const k of [-1, 0, 1]) {
      octx.beginPath()
      octx.arc((x0 + x1) / 2 + k * tag * 0.236, (y0 + y1) / 2, tag * 0.0625, 0, Math.PI * 2)
      octx.fill()
    }
  }

  // In focus mode, everything around the tray is dimmed: less so while something is being taken out of
  // it, to see where it goes.
  drawFocus() {
    const f = this.focus
    if (!f || f.pane !== this.pane || !f.value) return
    const t = this.trays.find((x) => x.id === f.id)
    const octx = this.octx!
    octx.setTransform(this.dpr, 0, 0, this.dpr, this.ox * this.dpr, this.oy * this.dpr)
    octx.beginPath()
    octx.rect(0, 0, this.vw, this.vh)
    if (t) {
      const [x, y] = this.toScreen(t.x, t.y)
      const z = this.cam.z
      octx.roundRect(x, y, t.w * z, t.h * z, Math.min(this.geo.S * 0.25 * z, 10))
    }
    octx.fillStyle = `rgba(0, 0, 0, ${0.55 * (1 - (1 - f.value) ** 2)})`
    octx.fill('evenodd')
  }

  // Eases the dimming in, or out once focus mode is left.
  stepFocus() {
    const f = this.focus
    const now = performance.now()
    const dt = Math.min(64, now - (this.focusT || now))
    this.focusT = now
    if (!f) return void (this.focusT = 0)
    const d = this.drag
    const t = d && !d.tray && this.trays.find((x) => x.id === f.id)
    const leaving = !!t && (d.px < t.x || d.px > t.x + t.w || d.py < t.y || d.py > t.y + t.h)
    const to = !f.on ? 0 : leaving ? 0.25 : 1
    const step = dt / DIM_MS
    f.value = f.value < to ? Math.min(to, f.value + step) : Math.max(to, f.value - step)
    if (f.value !== to) this.invalidateOverlay()
    else {
      this.focusT = 0
      if (!f.on) this.focus = null
    }
  }

  // A tray's number, name and buttons along its top edge, above the notes and trays. They scale with
  // the zoom like everything on the table, but never get too small to read.
  // mine: the active pane, whose tray names are hovered (see trayNames).
  drawTrayTags(mine: boolean) {
    const octx = this.octx!
    const { dpr, cam, vw, vh } = this
    const tag = this.trayTag()
    const gap = tag * 0.3
    // Names cut short to fit, by tray id: { rect, text }, so hovering one shows it in full.
    const names = new Map<string, { rect: Rect4; text: string }>()
    const tags = new Map<string, Rect4>()
    if (mine) {
      this.trayNames = names
      this.trayTags = tags
    }
    const shown = this.trays.filter((t) => this.trayTagsFit(t))
    for (const t of shown) {
      const [x, y] = project(cam, vw, vh, t.x, t.y)
      if (x > vw || y > vh || x + t.w * cam.z < 0 || y + t.h * cam.z < 0) continue
      const color = trayColor(t.color)
      octx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
      this.tiltFor('tray', t.id)
      this.tiltCtx(octx)
      octx.textBaseline = 'middle'
      // The number and the name, each in a tag in the tray's colour on its top left corner, standing
      // out over the edges a little like the buttons on the right.
      const y0 = y - tag * BTN_OUT
      const mid = y0 + tag / 2 + tag * 0.03
      let x0 = x - tag * BTN_OUT
      if (t.num) {
        octx.beginPath()
        octx.roundRect(x0, y0, tag, tag, tag * 0.3)
        octx.fillStyle = color
        octx.fill()
        octx.fillStyle = '#fff'
        octx.font = `700 ${Math.round(tag * 0.6)}px system-ui, -apple-system, sans-serif`
        octx.textAlign = 'center'
        octx.fillText(String(t.num), x0 + tag / 2, mid)
        octx.textAlign = 'start'
        tags.set(t.id, [x0, y0, x0 + tag, y0 + tag])
        x0 += tag + gap * 0.6
      }
      const name = t.name?.trim()
      if (!name) continue
      const pad = tag * 0.3
      const x1 = this.trayButtons(t).auto[0] - gap * 0.6
      octx.font = `600 ${Math.round(tag * 0.55)}px system-ui, -apple-system, sans-serif`
      const text = fitText(octx, name, x1 - x0 - pad * 2)
      if (!text) continue
      const w = octx.measureText(text).width + pad * 2
      octx.beginPath()
      octx.roundRect(x0, y0, w, tag, tag * 0.3)
      octx.fillStyle = color
      octx.fill()
      octx.fillStyle = '#fff'
      octx.fillText(text, x0 + pad, mid)
      tags.set(t.id, [tags.get(t.id)?.[0] ?? x0, y0, x0 + w, y0 + tag])
      if (text !== name) names.set(t.id, { rect: [x0, y0, x0 + w, y0 + tag], text: name })
    }
    // Handles on the corners a tray is resized from, while it's selected or pointed at.
    for (const t of shown) {
      const alpha = t.id === this.traySel ? 1 : this.buttonLook(`tray:${t.id}`)?.a || 0
      if (!alpha || this.holds('tray', t.id)) continue
      const [x0, y0] = this.toScreen(t.x, t.y)
      const [x1, y1] = this.toScreen(t.x + t.w, t.y + t.h)
      octx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
      octx.globalAlpha = alpha
      octx.lineWidth = 1.5
      octx.strokeStyle = t.id === this.traySel ? this.colors.sel : trayColor(t.color)
      octx.fillStyle = this.colors.bg
      for (const [hx, hy] of tags.has(t.id) ? [[x0, y1], [x1, y1]] : [[x0, y0], [x0, y1], [x1, y1]]) {
        octx.beginPath()
        octx.roundRect(hx - HANDLE / 2 - 1, hy - HANDLE / 2 - 1, HANDLE + 2, HANDLE + 2, 3)
        octx.fill()
        octx.stroke()
      }
    }
    octx.globalAlpha = 1
    for (const t of shown) {
      const look = this.buttonLook(`tray:${t.id}`)
      if (!look) continue
      const b = this.trayButtons(t)
      const [x0, y0, x1, y1] = b.auto
      const right = b.menu[2]
      if (x0 > vw || y0 > vh || right < 0 || y1 < 0) continue
      const color = trayColor(t.color)
      this.tiltFor('tray', t.id)
      // Both buttons grow and fade in together: the switch from the middle of the two, the menu button
      // from its own.
      this.scaleAbout(octx, look.s, (x0 + right) / 2, (y0 + y1) / 2)
      // The auto sort switch beside it, on a solid background as it sits on the tray's border:
      // filled when on, an outline when off.
      octx.globalAlpha = look.a
      octx.fillStyle = this.colors.card || this.colors.bg
      octx.beginPath()
      octx.roundRect(x0, y0, x1 - x0, y1 - y0, tag * 0.3)
      octx.fill()
      octx.beginPath()
      octx.roundRect(x0, y0, x1 - x0, y1 - y0, tag * 0.3)
      if (t.auto) {
        octx.fillStyle = color
        octx.fill()
      } else {
        octx.globalAlpha = 0.7 * look.a
        octx.lineWidth = 1.25
        octx.strokeStyle = color
        octx.stroke()
        octx.globalAlpha = look.a
      }
      // A little grid of four squares: the pieces laid out.
      octx.fillStyle = t.auto ? '#fff' : color
      const pad = tag * 0.24
      const gap = tag * 0.1
      const cell = (tag - 2 * pad - gap) / 2
      for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        octx.beginPath()
        octx.roundRect(x0 + pad + cx * (cell + gap), y0 + pad + cy * (cell + gap), cell, cell, cell * 0.25)
        octx.fill()
      }
      // The menu button in the corner, like every menu button.
      this.drawMenuButton(b.menu, look)
    }
    this.tilt = null
    octx.globalAlpha = 1
    octx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
  }

  // Once a frame, before the panes are drawn: clears the overlay, and moves the buttons along.
  clearOverlay() {
    const ctx = this.octx
    if (!ctx) return
    if (this.cursorsDrawn) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, this.overlay!.width, this.overlay!.height)
    }
    this.cursorsDrawn = this.cursors.size > 0 || this.trays.length > 0 || this.refs.length > 0 || this.strokes.size > 0 || !!this.focus || !!this.marquee || !!this.recentJoins
    this.stepButtons()
    this.stepFocus()
  }

  drawCursors(mine: boolean) {
    const ctx = this.octx
    if (!ctx) return
    this.drawFocus()
    if (this.strokes.size) this.paintInk(ctx, this.cam, this.vw, this.vh)
    this.drawRefButtons()
    this.drawTrayTags(mine)
    if (this.recentJoins) this.paintConnections()
    if (!this.cursors.size) return
    this.paintCursors(ctx, this.cam, this.vw, this.vh)
  }

  // Paints other players' pointers and selection boxes on ctx for a view of vw by vh with camera cam.
  paintCursors(ctx: CanvasRenderingContext2D, cam: Cam, vw: number, vh: number, dpr = this.dpr) {
    ctx.setTransform(dpr, 0, 0, dpr, this.ox * dpr, this.oy * dpr)
    ctx.font = '600 11px system-ui, -apple-system, sans-serif'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    // Selection boxes other players are dragging out, in their colours.
    for (const c of this.cursors.values()) {
      if (!c.box) continue
      const [ax, ay, bx, by] = c.box
      const [x, y] = project(cam, vw, vh, Math.min(ax, bx), Math.min(ay, by))
      const w = Math.abs(bx - ax) * cam.z
      const h = Math.abs(by - ay) * cam.z
      ctx.globalAlpha = 0.1
      ctx.fillStyle = c.color
      ctx.fillRect(x, y, w, h)
      ctx.globalAlpha = 1
      ctx.lineWidth = 1
      ctx.strokeStyle = c.color
      ctx.strokeRect(x + 0.5, y + 0.5, w, h)
    }
    for (const c of this.cursors.values()) {
      const [x, y] = project(cam, vw, vh, c.x, c.y)
      if (x < -150 || y < -40 || x > vw + 10 || y > vh + 10) continue
      ctx.beginPath()
      ctx.moveTo(x, y)
      ctx.lineTo(x, y + 16)
      ctx.lineTo(x + 4.2, y + 12.2)
      ctx.lineTo(x + 7.2, y + 18.6)
      ctx.lineTo(x + 9.6, y + 17.5)
      ctx.lineTo(x + 6.7, y + 11.2)
      ctx.lineTo(x + 12, y + 11.2)
      ctx.closePath()
      ctx.fillStyle = c.color
      ctx.fill()
      ctx.lineWidth = 1.5
      ctx.strokeStyle = '#fff'
      ctx.stroke()
      const tw = ctx.measureText(c.name).width
      const lx = x + 12
      const ly = y + 18
      ctx.beginPath()
      ctx.roundRect(lx, ly, tw + 12, 18, 5)
      ctx.fill()
      ctx.fillStyle = '#fff'
      ctx.fillText(c.name, lx + 6, ly + 9.5)
    }
  }
}
