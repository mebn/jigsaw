// WebGPU renderer for the table. The engine works out what goes where each frame (see drawGpu() in
// engine.ts); this draws it, the whole table every frame:
//
// - the table,
// - trays (rounded boxes) and reference images,
// - the pieces, one instance each. They and the references sample the same full-resolution picture.
//   An atlas of shapes cuts each piece out with a sharp edge at any zoom (see sprites.ts),
// - the selection and hover outlines: the pieces' silhouettes go into a mask, which is grown by the
//   outline's width and has the silhouettes, grown a little, cut back out,
// - one soft shadow per layer of resting pieces, from their combined silhouette,
// - the drop shadow of lifted pieces: their silhouettes at a third of the resolution, blurred.
//
// Positions reach the GPU in device pixels, worked out on the CPU, except for the pieces lying still on
// the table: those are in world units, in a buffer of their own that's only sent again when they
// change, and the shader puts them on the screen with the camera.

import { SDF_R } from './sprites.ts'
import type { PuzzleGeometry, PuzzleSpec } from './geometry.ts'
import { createShapePipelines, drawShapes } from './spriteBuilder.ts'
import type { CellLayout, ShapePipelines } from './spriteBuilder.ts'

interface GpuOptions {
  image: HTMLImageElement
  room: Pick<PuzzleSpec, 'width' | 'height' | 'cols' | 'rows'>
  // Shape sprite size in pixels and number of mip levels.
  spw: number
  sph: number
  levels: number
}
// A colour, [r, g, b, a], each 0 to 1, not premultiplied.
export type Rgba = readonly number[]
// A run of piece instances, [first, count].
type GpuRange = readonly number[]
// A box on the screen, [x0, y0, x1, y1] in device pixels.
type ScreenBox = readonly number[]
// Instances for one kind of thing: count of them, each PIECE_FLOATS, TRAY_FLOATS or REF_FLOATS
// floats in data.
interface GpuInstances {
  data: Float32Array
  count: number
}
// Another player's outline (see GpuFrame).
export interface GpuOutline {
  range: GpuRange
  box: ScreenBox
  color: Rgba
  over?: boolean
}
// What frame() draws (see there).
interface GpuFrame {
  dpr: number
  redrawTable: boolean
  W: number
  H: number
  cam: readonly number[]
  sprite: readonly number[]
  bg: Rgba
  // The first down trays lie on the table, the rest are lifted.
  trays: GpuInstances & { down: number }
  refs: GpuInstances
  // The pieces lying on the table, in world units, and a number that changes whenever they do.
  still: GpuInstances & { ver: number }
  pieces: GpuInstances
  seg: { trayed: GpuRange; trayedUp: GpuRange; lift: GpuRange; sel: GpuRange; hl: GpuRange }
  selBox: ScreenBox
  hlBox: ScreenBox
  selColor: Rgba
  hlColor: Rgba
  outline: readonly number[]
  extra?: GpuOutline[]
  selUnder?: boolean
  hlOver?: boolean
  shadow: { color: Rgba; lift: number }
  // Where on the canvas this frame goes, for split screen: its top left corner (device pixels), and
  // whether it clears the canvas first (the first pane does, the others draw beside it). W and H are
  // then the pane's size. Default: all of it.
  pane?: { x: number; y: number; clear: boolean }
}
type PostName = 'blurX' | 'blurY' | 'shadow' | 'sel' | 'hl'
type PipeName =
  | 'bg'
  | 'tray'
  | 'trayMask'
  | 'ref'
  | 'piece'
  | 'pieceWorld'
  | 'rest'
  | 'restWorld'
  | 'restShadow'
  | 'maskR'
  | 'maskG'
  | 'shadowMask'
  | 'blur'
  | 'shadow'
  | 'outline'
  | 'halveColor'
// Another player's outline's mask, settings and bind group (see extraMask()).
interface ExtraMask {
  tex: GPUTexture
  buf: GPUBuffer
  group: GPUBindGroup
}

// Floats per instance: pieces [m00 m01 m10 m11 x y cell], trays [rect fill stroke (radius width
// lift angle)], images [rect border (width opacity angle lift) part]. An angle (radians) turns the box
// around its middle. The instance classes below write them.
const PIECE_FLOATS = 7
const TRAY_FLOATS = 16
const REF_FLOATS = 16

// A colour premultiplied by its alpha, and by alpha on top.
export const premul = ([r, g, b, a]: Rgba, alpha = 1) => [r * a * alpha, g * a * alpha, b * a * alpha, a * alpha]

// The instances of one kind of thing for a frame, written one after another in the layout its
// shader reads. Colours given to them are premultiplied (see premul()).
class Instances implements GpuInstances {
  data = new Float32Array(0)
  u32 = new Uint32Array(0)
  count = 0
  private floats: number
  constructor(floats: number) {
    this.floats = floats
  }
  // Starts over, with room for n of them (more can still be added).
  reset(n: number) {
    this.count = 0
    this.room(n)
  }
  private room(n: number) {
    if (this.data.length >= n * this.floats) return
    const data = new Float32Array(Math.max(n * this.floats, this.data.length * 2))
    data.set(this.data)
    this.data = data
    this.u32 = new Uint32Array(data.buffer)
  }
  protected next() {
    this.room(this.count + 1)
    return this.count++ * this.floats
  }
}

export class PieceInstances extends Instances {
  constructor() {
    super(PIECE_FLOATS)
  }
  // The piece in atlas cell, turned a (radians) and scaled z (device px per sprite unit), its middle
  // at (x, y) in device px.
  put(cell: number, a: number, z: number, x: number, y: number) {
    const k = this.next()
    const c = Math.cos(a) * z
    const s = Math.sin(a) * z
    const d = this.data
    d[k] = c
    d[k + 1] = s
    d[k + 2] = -s
    d[k + 3] = c
    d[k + 4] = x
    d[k + 5] = y
    this.u32[k + 6] = cell
  }
}

export class TrayInstances extends Instances {
  constructor() {
    super(TRAY_FLOATS)
  }
  // A tray's box (device px) with rounded corners, its fill and its border, how far it's lifted (0 to
  // 1, how strong its shadow is), and how far it's turned around its middle (radians).
  put(rect: readonly number[], fill: readonly number[], stroke: readonly number[], radius: number, width: number, lift: number, angle = 0) {
    const k = this.next()
    const d = this.data
    for (let j = 0; j < 4; j++) {
      d[k + j] = rect[j]
      d[k + 4 + j] = fill[j]
      d[k + 8 + j] = stroke[j]
    }
    d[k + 12] = radius
    d[k + 13] = width
    d[k + 14] = lift
    d[k + 15] = angle
  }
}

export class RefInstances extends Instances {
  constructor() {
    super(REF_FLOATS)
  }
  // An image's box (device px), its border, how see-through it is, the part of the picture that
  // shows ([x, y, w, h] as fractions of it), and how far it's turned around its middle (radians).
  put(rect: readonly number[], border: readonly number[], width: number, opacity: number, part: readonly number[], angle = 0, lift = 0) {
    const k = this.next()
    const d = this.data
    for (let j = 0; j < 4; j++) {
      d[k + j] = rect[j]
      d[k + 4 + j] = border[j]
      d[k + 12 + j] = part[j]
    }
    d[k + 8] = width
    d[k + 9] = opacity
    d[k + 10] = angle
    d[k + 11] = lift
  }
}

// Device pixels per lifted shadow texel and CSS pixels per resting shadow texel.
const REST_K = 2
const SHADOW_K = 3

// Bound both blur passes by the lifted quads, expanded by the kernel radius
// and a texel for linear filtering. Coordinates are local to the pane.
export function shadowBounds(f: Pick<GpuFrame, 'sprite' | 'trays' | 'pieces'>, shade: GpuRange, reach: number, sw: number, sh: number) {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  const include = (x: number, y: number, w: number, h: number) => {
    x0 = Math.min(x0, x - w)
    y0 = Math.min(y0, y - h)
    x1 = Math.max(x1, x + w)
    y1 = Math.max(y1, y + h)
  }
  const p = f.pieces.data
  const [w, h] = f.sprite
  for (let i = shade[0]; i < shade[0] + shade[1]; i++) {
    const k = i * PIECE_FLOATS
    include(p[k + 4], p[k + 5], (Math.abs(p[k]) * w + Math.abs(p[k + 2]) * h) / 2, (Math.abs(p[k + 1]) * w + Math.abs(p[k + 3]) * h) / 2)
  }
  const t = f.trays.data
  for (let i = f.trays.down; i < f.trays.count; i++) {
    const k = i * TRAY_FLOATS
    const radius = Math.hypot(t[k + 2] - t[k], t[k + 3] - t[k + 1]) / 2 + 1
    include((t[k] + t[k + 2]) / 2, (t[k + 1] + t[k + 3]) / 2, radius, radius)
  }
  const left = Math.max(0, Math.floor(x0 / SHADOW_K) - reach - 1)
  const top = Math.max(0, Math.floor(y0 / SHADOW_K) - reach - 1)
  const right = Math.min(sw, Math.ceil(x1 / SHADOW_K) + reach + 1)
  const bottom = Math.min(sh, Math.ceil(y1 / SHADOW_K) + reach + 1)
  return right > left && bottom > top ? [left, top, right - left, bottom - top] as const : null
}

const COMMON = /* wgsl */ `
struct U {
  // Screen size (device pixels), sprite size (world units).
  s0: vec4f,
  // Atlas page size, cell size (pixels).
  s1: vec4f,
  // Sprite size (pixels), sprites per row, sprites per page.
  s2: vec4f,
  bg: vec4f,
  // The world point at the middle of the screen, device pixels per world unit and per CSS pixel.
  cam: vec4f,
  // The screen's top left corner on the canvas (device pixels; not 0 for most panes of a split
  // screen), and the size of the screen sized textures (the mask), which hold it from their corner.
  pane: vec4f,
  // Picture size in world units, columns and rows.
  picture: vec4f,
  shadow: vec4f,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var samp: sampler;

fn clip(d: vec2f) -> vec4f {
  return vec4f(d.x / u.s0.x * 2.0 - 1.0, 1.0 - d.y / u.s0.y * 2.0, 0.0, 1.0);
}

// The corners of a quad drawn as two triangles, in 0..1.
fn corner(vi: u32) -> vec2f {
  let k = vi % 6u;
  return vec2f(select(0.0, 1.0, k == 1u || k == 4u || k == 5u), select(0.0, 1.0, k == 2u || k == 3u || k == 5u));
}

// The point q off a box's middle c, with the box turned by a (radians).
fn turned(c: vec2f, q: vec2f, a: f32) -> vec2f {
  let k = vec2f(cos(a), sin(a));
  return c + vec2f(q.x * k.x - q.y * k.y, q.x * k.y + q.y * k.x);
}

// Signed distance from a box of half size hs, rounded by r, centred on the origin.
fn box(d: vec2f, hs: vec2f, r: f32) -> f32 {
  let q = abs(d) - hs + r;
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

// The outer shadow of a tray or reference image. Keep the offset in screen space as the
// object turns, and cut out the interior so translucent objects keep their colour.
fn boxShadow(q: vec2f, hs: vec2f, r: f32, edge: f32, lift: f32) -> vec4f {
  let offset = vec2f(1.0 + 7.0 * lift, 2.0 + 16.0 * lift) * u.cam.w;
  let blur = (4.0 + 26.0 * lift) * u.cam.w;
  let shifted = q - dpdx(q) * offset.x - dpdy(q) * offset.y;
  let opacity = smoothstep(-blur, blur, -box(shifted, hs, r));
  return u.shadow * (opacity * clamp(edge + 0.5, 0.0, 1.0));
}

// One triangle covering the screen.
@vertex fn vsFull(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  return vec4f(f32(vi & 1u) * 4.0 - 1.0, f32(vi >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
`

const BG = /* wgsl */ `
@fragment fn fsBg() -> @location(0) vec4f {
  return vec4f(u.bg.rgb, 1.0);
}
`

const TRAY = /* wgsl */ `
struct O {
  @builtin(position) p: vec4f,
  @location(0) d: vec2f,
  @location(1) @interpolate(flat) hs: vec2f,
  @location(2) @interpolate(flat) fill: vec4f,
  @location(3) @interpolate(flat) stroke: vec4f,
  @location(4) @interpolate(flat) prm: vec4f,
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) rect: vec4f, @location(1) fill: vec4f,
              @location(2) stroke: vec4f, @location(3) prm: vec4f) -> O {
  let e = prm.y * 0.5 + 7.0 * u.cam.w;
  let hs = (rect.zw - rect.xy) * 0.5;
  let q = mix(-hs - e, hs + e, corner(vi));
  var o: O;
  o.p = clip(turned((rect.xy + rect.zw) * 0.5, q, prm.w));
  o.d = q;
  o.hs = hs;
  o.fill = fill;
  o.stroke = stroke;
  o.prm = prm;
  return o;
}
@fragment fn fs(i: O) -> @location(0) vec4f {
  let s = box(i.d, i.hs, i.prm.x);
  let f = clamp(0.5 - s, 0.0, 1.0);
  let k = clamp(i.prm.y * 0.5 + 0.5 - abs(s), 0.0, 1.0);
  // As the tray lifts, its moving shadow takes over.
  let shadow = boxShadow(i.d, i.hs, i.prm.x, s, 0.0) * (1.0 - i.prm.z);
  return i.stroke * k + (i.fill * f + shadow) * (1.0 - i.stroke.a * k);
}
// A lifted tray's shape in the shadow mask, as strong as it's lifted (prm.z).
@fragment fn fsMask(i: O) -> @location(0) vec4f {
  return vec4f(clamp(0.5 - box(i.d, i.hs, i.prm.x), 0.0, 1.0) * i.prm.z);
}
`

const REF = /* wgsl */ `
@group(1) @binding(0) var tex: texture_2d<f32>;
struct O {
  @builtin(position) p: vec4f,
  @location(0) d: vec2f,
  @location(1) uv: vec2f,
  @location(2) @interpolate(flat) hs: vec2f,
  @location(3) @interpolate(flat) border: vec4f,
  @location(4) @interpolate(flat) bw: f32,
  @location(5) @interpolate(flat) op: f32,
  @location(6) @interpolate(flat) part: vec4f,
  @location(7) @interpolate(flat) lift: f32,
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) rect: vec4f, @location(1) border: vec4f,
              @location(2) prm: vec4f, @location(3) part: vec4f) -> O {
  let e = prm.x * 0.5 + (7.0 + 43.0 * prm.w) * u.cam.w;
  let hs = (rect.zw - rect.xy) * 0.5;
  let q = mix(-hs - e, hs + e, corner(vi));
  var o: O;
  o.p = clip(turned((rect.xy + rect.zw) * 0.5, q, prm.z));
  o.d = q;
  o.uv = part.xy + (q + hs) / (hs * 2.0) * part.zw;
  o.part = part;
  o.hs = hs;
  o.border = border;
  o.bw = prm.x;
  o.op = prm.y;
  o.lift = prm.w;
  return o;
}
@fragment fn fs(i: O) -> @location(0) vec4f {
  let s = box(i.d, i.hs, 0.0);
  let img = textureSample(tex, samp, clamp(i.uv, i.part.xy, i.part.xy + i.part.zw)) * clamp(0.5 - s, 0.0, 1.0) * i.op;
  let k = clamp(i.bw * 0.5 + 0.5 - abs(s), 0.0, 1.0);
  let shadow = boxShadow(i.d, i.hs, 0.0, s, i.lift) * i.op;
  return i.border * k + (img + shadow) * (1.0 - i.border.a * k);
}
`

const PIECE = /* wgsl */ `
// How far a piece's shape's distance reaches either side of its outline, in sprite pixels (see
// SDF_R in sprites.ts).
const SDF_R = ${SDF_R}.0;
override restShadow: bool = false;
@group(1) @binding(0) var picture: texture_2d<f32>;
@group(1) @binding(1) var shapes: texture_2d_array<f32>;
// Each piece's four corners, two vec4s each: the corner in sprite pixels and the outward normal of
// the side coming into it, then the outward normal of the side leaving it and 1 when the corner is
// to be kept sharp (0 next to a side inside a long piece).
@group(1) @binding(2) var<storage, read> corners: array<vec4f>;
struct O {
  @builtin(position) p: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) layer: u32,
  @location(2) sp: vec2f,
  @location(3) @interpolate(flat) cell: u32,
  @location(4) pictureUV: vec2f,
}
// A corner of the piece in atlas cell, its turn and scale m and middle pos in device pixels.
fn piece(vi: u32, m: vec4f, pos: vec2f, cell: u32) -> O {
  let c = corner(vi);
  let l = (c - 0.5) * u.s0.zw;
  var o: O;
  var center = pos;
  if (restShadow) {
    // The light stays above and to the left as pieces turn. Limit the offset for tiny pieces.
    let scale = min(u.cam.w, min(u.s0.z, u.s0.w) * length(m.xy) * 0.03);
    center += vec2f(1.0, 2.0) * scale;
  }
  o.p = clip(vec2f(m.x * l.x + m.z * l.y, m.y * l.x + m.w * l.y) + center);
  let perRow = u32(u.s2.z);
  let perPage = u32(u.s2.w);
  let k = cell % perPage;
  o.uv = (vec2f(f32(k % perRow), f32(k / perRow)) * u.s1.zw + c * u.s2.xy) / u.s1.xy;
  o.layer = cell / perPage;
  o.sp = c * u.s2.xy;
  o.cell = cell;
  // The unturned offset from the grid cell's centre also maps tabs into neighbouring cells.
  let cols = u32(u.picture.z);
  let grid = vec2f(f32(cell % cols), f32(cell / cols));
  o.pictureUV = (grid + 0.5) / u.picture.zw + l / u.picture.xy;
  return o;
}
// A piece placed in device pixels.
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) m: vec4f, @location(1) pos: vec2f,
              @location(2) cell: u32) -> O {
  return piece(vi, m, pos, cell);
}
// A piece placed in world units (m unscaled), put on the screen with the camera.
@vertex fn vsWorld(@builtin(vertex_index) vi: u32, @location(0) m: vec4f, @location(1) pos: vec2f,
                   @location(2) cell: u32) -> O {
  return piece(vi, m * u.cam.z, (pos - u.cam.xy) * u.cam.z + u.s0.xy * 0.5, cell);
}
// How far inside the piece this pixel is, in pixels of the mip level being read (negative outside;
// each level has its own distance, see sprites.ts). Blending the shape's distance between sprite
// pixels rounds the piece's corners off, by up to half a sprite pixel, which shows zoomed far in as
// a gap where corners meet. So near a corner the distance is worked out from the corner itself.
fn inside(i: O, r: f32) -> f32 {
  var d = (r - 0.5) * 2.0 * SDF_R;
  // Full size sprite pixels per pixel of the level being read, near enough.
  let px = max(length(dpdx(i.sp)), length(dpdy(i.sp)));
  let lod = clamp(log2(max(px, 1e-4)), 0.0, f32(textureNumLevels(shapes) - 1u));
  let unit = exp2(lod);
  for (var n = 0u; n < 4u; n++) {
    let a = corners[i.cell * 8u + n * 2u];
    let b = corners[i.cell * 8u + n * 2u + 1u];
    let q = i.sp - a.xy;
    let far = length(q);
    if (b.z > 0.5 && far < 2.5) {
      let h = vec2f(dot(q, a.zw), dot(q, b.xy));
      let out = length(max(h, vec2f(0.0))) + min(max(h.x, h.y), 0.0);
      d = mix(d, -out / unit, clamp(2.5 - far, 0.0, 1.0));
    }
  }
  return d;
}
// How much of this pixel is inside the piece, at a distance d inside it, grown by grow screen
// pixels. The distance changes linearly across the outline at any zoom, so measured in screen
// pixels (fwidth) it gives an edge a pixel wide.
fn cover(d: f32, grow: f32) -> f32 {
  return clamp(d / max(fwidth(d), 1e-4) + 0.5 + grow, 0.0, 1.0);
}
@fragment fn fs(i: O) -> @location(0) vec4f {
  let c = textureSample(picture, samp, i.pictureUV);
  let s = textureSample(shapes, samp, i.uv, i.layer);
  let d = inside(i, s.r);
  // A piece reaches a screen pixel past its outline, under the line, so pieces side by side
  // overlap a little instead of letting the table show between them. Past the picture's own edge
  // there is nothing, so it stops there.
  let edge = min(i.pictureUV, 1.0 - i.pictureUV) / max(fwidth(i.pictureUV), vec2f(1e-8));
  let k = cover(d, 1.0) * clamp(min(edge.x, edge.y) + 0.5, 0.0, 1.0);
  // A thin line on the cut sides' outline, a couple of screen pixels wide at any zoom, so joined
  // pieces still show.
  let line = clamp(1.25 - abs(d) / max(fwidth(d), 1e-4), 0.0, 1.0) * 0.3 * s.g;
  return vec4f(c.rgb * (1.0 - line), c.a) * k;
}
@fragment fn fsMask(i: O) -> @location(0) vec4f {
  return vec4f(cover(inside(i, textureSample(shapes, samp, i.uv, i.layer).r), 0.0));
}
`

const POST = /* wgsl */ `
@group(1) @binding(0) var src: texture_2d<f32>;
struct P { a: vec4f, b: vec4f, c: vec4f }
@group(1) @binding(1) var<uniform> pu: P;

// Blur the combined silhouette once. Four bilinear samples give a small tent filter.
@fragment fn fsRestShadow(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let texel = 1.0 / vec2f(textureDimensions(src));
  let uv = (p.xy - u.pane.xy) * texel / (${REST_K}.0 * u.cam.w);
  let d = texel * 0.65;
  let a = textureSampleLevel(src, samp, uv - d, 0.0).r
        + textureSampleLevel(src, samp, uv + d, 0.0).r
        + textureSampleLevel(src, samp, uv + vec2f(-d.x, d.y), 0.0).r
        + textureSampleLevel(src, samp, uv + vec2f(d.x, -d.y), 0.0).r;
  return u.shadow * (0.25 * a);
}

// a: direction (x, y), sigma and reach in texels; b: the texture's size.
@fragment fn fsBlur(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let size = pu.b.xy;
  let uv = p.xy / size;
  let sigma = max(pu.a.z, 0.001);
  let n = i32(pu.a.w);
  var sum = 0.0;
  var wsum = 0.0;
  for (var k = -n; k <= n; k++) {
    let x = f32(k);
    let w = exp(-x * x / (2.0 * sigma * sigma));
    sum += textureSampleLevel(src, samp, uv + pu.a.xy * x / size, 0.0).r * w;
    wsum += w;
  }
  return vec4f(sum / wsum);
}

// a: colour; b: offset (device pixels), and the screen size the texture covers.
@fragment fn fsShadow(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let uv = (p.xy - pu.b.xy) / pu.b.zw;
  let inside = all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0));
  let a = textureSampleLevel(src, samp, uv, 0.0).r;
  return pu.a * select(0.0, a, inside);
}

fn mask(p: vec2f) -> f32 {
  return dot(textureSampleLevel(src, samp, (p - u.pane.xy) / u.pane.zw, 0.0), pu.b);
}

// a: colour; b: which channel of the mask; c: outline width and the cut out's growth (device pixels).
// The mask is grown by the width: the most of it anywhere within a disc that wide, sampled in rings
// that fill the disc, so the outline is as thick everywhere and hugs corners. The mask's soft edge
// keeps the outline's edges smooth.
@fragment fn fsOutline(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let m0 = mask(p.xy);
  var grown = m0;
  for (var ring = 1; ring <= 4; ring++) {
    let rr = pu.c.x * f32(ring) / 4.0;
    let n = 6 * ring + 4;
    let turn = 0.5 * f32(ring % 2);
    for (var k = 0; k < n; k++) {
      let a = (f32(k) + turn) * 6.2831853 / f32(n);
      grown = max(grown, mask(p.xy + vec2f(cos(a), sin(a)) * rr));
    }
  }
  var cut = m0;
  for (var k = 0; k < 8; k++) {
    let a = f32(k) * 0.7853982;
    cut = max(cut, mask(p.xy + vec2f(cos(a), sin(a)) * pu.c.y));
  }
  return pu.a * (grown * (1.0 - cut));
}
`

// Sample at the centres of the smaller image's pixels, including when a side is odd.
const HALVE = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  return vec4f(f32(vi & 1u) * 4.0 - 1.0, f32(vi >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let size = max(textureDimensions(src) / 2u, vec2u(1u));
  return textureSampleLevel(src, samp, p.xy / vec2f(size), 0.0);
}
`

// What every jigsaw draws with: the device, its layouts and pipelines. Made once, the slow part of
// starting WebGPU, and kept for every jigsaw opened after; see warmGpu().
interface GpuCore {
  device: GPUDevice
  format: GPUTextureFormat
  sampler: GPUSampler
  l0: GPUBindGroupLayout
  lAtlas: GPUBindGroupLayout
  lTex: GPUBindGroupLayout
  lPost: GPUBindGroupLayout
  pipes: Record<PipeName, GPURenderPipeline>
  shapePipes: ShapePipelines
  // Called with why, if the device is lost.
  lost: Set<(why: string) => void>
}

let core: Promise<GpuCore> | null = null

// Starts WebGPU ahead of time, so it's ready by the time a jigsaw needs it. Made again after a
// failure or a lost device.
export function warmGpu(): Promise<GpuCore> {
  if (!core) {
    const made = makeCore()
    core = made
    made.then(
      (c) =>
        c.device.lost.then((info) => {
          if (core === made) core = null
          for (const fn of c.lost) fn(info.message || info.reason)
        }),
      () => core === made && (core = null),
    )
  }
  return core
}

async function makeCore(): Promise<GpuCore> {
  if (!navigator.gpu) throw new Error('WebGPU is not available')
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('No WebGPU adapter')
  const d = await adapter.requestDevice({
    requiredLimits: {
      maxTextureDimension2D: Math.min(8192, adapter.limits.maxTextureDimension2D),
      maxTextureArrayLayers: adapter.limits.maxTextureArrayLayers,
    },
  })
  d.addEventListener('uncapturederror', (e) => console.error('WebGPU:', e.error.message))
  const format = navigator.gpu.getPreferredCanvasFormat()
  const F = GPUShaderStage.FRAGMENT
  const V = GPUShaderStage.VERTEX
  const sampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
  const l0 = d.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: V | F, buffer: {} },
      { binding: 1, visibility: F, sampler: {} },
    ],
  })
  const lAtlas = d.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: F, texture: {} },
      { binding: 1, visibility: F, texture: { viewDimension: '2d-array' } },
      { binding: 2, visibility: F, buffer: { type: 'read-only-storage' } },
    ],
  })
  const lTex = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, texture: {} }] })
  const lPost = d.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: F, texture: {} },
      { binding: 1, visibility: F, buffer: {} },
    ],
  })

  const module = async (code: string) => {
    const m = d.createShaderModule({ code: COMMON + code })
    const info = await m.getCompilationInfo()
    const errors = info.messages.filter((x) => x.type === 'error')
    if (errors.length) throw new Error(errors.map((x) => `${x.lineNum}:${x.linePos} ${x.message}`).join('\n'))
    return m
  }
  const [mBg, mTray, mRef, mPiece, mPost] = await Promise.all([BG, TRAY, REF, PIECE, POST].map(module))
  const over: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
  const max: GPUBlendState = { color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' }, alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' } }
  const layout = (...groups: GPUBindGroupLayout[]) => d.createPipelineLayout({ bindGroupLayouts: [l0, ...groups] })
  const attrs = (...formats: GPUVertexFormat[]): GPUVertexAttribute[] => {
    let offset = 0
    const sizes: Record<string, number> = { float32x4: 16, float32x2: 8, uint32: 4, float32: 4 }
    const attributes = formats.map((format, shaderLocation) => {
      const a = { format, offset, shaderLocation }
      offset += sizes[format]
      return a
    })
    return attributes
  }
  const pieceBuffers: GPUVertexBufferLayout[] = [{ arrayStride: PIECE_FLOATS * 4, stepMode: 'instance', attributes: attrs('float32x4', 'float32x2', 'uint32') }]
  const pipe = (m: GPUShaderModule, vs: string, fs: string, buffers: GPUVertexBufferLayout[], target: GPUColorTargetState, layoutGroups: GPUBindGroupLayout[], constants?: Record<string, number>) =>
    d.createRenderPipelineAsync({
      layout: layout(...layoutGroups),
      vertex: { module: m, entryPoint: vs, buffers, constants },
      fragment: { module: m, entryPoint: fs, targets: [target] },
      primitive: { topology: 'triangle-list' },
    })
  // Add coverage before blurring. At a join the two partial pixels add up to a solid
  // silhouette, and the unorm target caps overlapping pieces at full coverage.
  const add: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one' }
  const silhouette: GPUColorTargetState = { format: 'r8unorm', blend: { color: add, alpha: add } }
  const screen: GPUColorTargetState = { format, blend: over }
  const trayBuffers: GPUVertexBufferLayout[] = [{ arrayStride: TRAY_FLOATS * 4, stepMode: 'instance', attributes: attrs('float32x4', 'float32x4', 'float32x4', 'float32x4') }]
  const mHalve = d.createShaderModule({ code: HALVE })
  const [bg, tray, trayMask, ref, piece, pieceWorld, rest, restWorld, restShadow, maskR, maskG, shadowMask, blur, shadow, outline, halveColor, shapePipes] = await Promise.all([
    pipe(mBg, 'vsFull', 'fsBg', [], { format }, []),
    pipe(mTray, 'vs', 'fs', trayBuffers, screen, []),
    pipe(mTray, 'vs', 'fsMask', trayBuffers, { format: 'r8unorm', blend: over }, []),
    pipe(mRef, 'vs', 'fs', [{ arrayStride: REF_FLOATS * 4, stepMode: 'instance', attributes: attrs('float32x4', 'float32x4', 'float32x4', 'float32x4') }], screen, [lTex]),
    pipe(mPiece, 'vs', 'fs', pieceBuffers, screen, [lAtlas]),
    pipe(mPiece, 'vsWorld', 'fs', pieceBuffers, screen, [lAtlas]),
    pipe(mPiece, 'vs', 'fsMask', pieceBuffers, silhouette, [lAtlas], { restShadow: 1 }),
    pipe(mPiece, 'vsWorld', 'fsMask', pieceBuffers, silhouette, [lAtlas], { restShadow: 1 }),
    pipe(mPost, 'vsFull', 'fsRestShadow', [], screen, [lTex]),
    pipe(mPiece, 'vs', 'fsMask', pieceBuffers, { format: 'rg8unorm', blend: max, writeMask: GPUColorWrite.RED }, [lAtlas]),
    pipe(mPiece, 'vs', 'fsMask', pieceBuffers, { format: 'rg8unorm', blend: max, writeMask: GPUColorWrite.GREEN }, [lAtlas]),
    pipe(mPiece, 'vs', 'fsMask', pieceBuffers, { format: 'r8unorm', blend: over }, [lAtlas]),
    pipe(mPost, 'vsFull', 'fsBlur', [], { format: 'r8unorm' }, [lPost]),
    pipe(mPost, 'vsFull', 'fsShadow', [], screen, [lPost]),
    pipe(mPost, 'vsFull', 'fsOutline', [], screen, [lPost]),
    d.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mHalve, entryPoint: 'vs' },
      fragment: { module: mHalve, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    }),
    createShapePipelines(d),
  ])
  const pipes: Record<PipeName, GPURenderPipeline> = { bg, tray, trayMask, ref, piece, pieceWorld, rest, restWorld, restShadow, maskR, maskG, shadowMask, blur, shadow, outline, halveColor }
  return { device: d, format, sampler, l0, lAtlas, lTex, lPost, pipes, shapePipes, lost: new Set() }
}

// canvas holds the table, top the trays and everything above the notes (see frame()).
export async function createGpu(canvas: HTMLCanvasElement, top: HTMLCanvasElement, options: GpuOptions): Promise<Gpu> {
  const c = await warmGpu()
  const ctx = canvas.getContext('webgpu')
  if (!ctx) throw new Error('No WebGPU canvas context')
  ctx.configure({ device: c.device, format: c.format, alphaMode: 'opaque' })
  const ctxTop = top.getContext('webgpu')
  if (!ctxTop) throw new Error('No WebGPU canvas context')
  ctxTop.configure({ device: c.device, format: c.format, alphaMode: 'premultiplied' })
  return new Gpu(c, ctx, ctxTop, options)
}

export type { Gpu }

class Gpu {
  declare device: GPUDevice
  declare ctx: GPUCanvasContext
  declare ctxTop: GPUCanvasContext
  declare format: GPUTextureFormat
  // Called with why, when the GPU device is lost.
  declare onLost: ((why: string) => void) | null
  declare cell: CellLayout
  declare atlasSize: [number, number]
  declare spritePx: [number, number]
  declare picture: GPUTexture
  declare shapes: GPUTexture
  declare corners: GPUBuffer
  declare uniform: Float32Array
  declare ubuf: GPUBuffer
  declare post: Record<PostName, GPUBuffer>
  declare buffers: Record<string, GPUBuffer>
  // The version of the pieces lying still that's in the 'still' buffer (see frame()).
  declare stillVer: number
  declare size: [number, number]
  declare xs: ExtraMask[]
  private resting: { tex: GPUTexture; group: GPUBindGroup }[] = []
  // Shared by every jigsaw, see GpuCore.
  declare lPost: GPUBindGroupLayout
  declare pipes: Record<PipeName, GPURenderPipeline>
  declare core: GpuCore
  declare lostFn: (why: string) => void
  declare g0: GPUBindGroup
  declare gAtlas: GPUBindGroup
  declare gRef: GPUBindGroup
  // Made in targets().
  declare mask: GPUTexture
  declare shA: GPUTexture
  declare shB: GPUTexture
  declare shSize: [number, number]
  declare gBlurX: GPUBindGroup
  declare gBlurY: GPUBindGroup
  declare gShadow: GPUBindGroup
  declare gSel: GPUBindGroup
  declare gHl: GPUBindGroup

  constructor(core: GpuCore, ctx: GPUCanvasContext, ctxTop: GPUCanvasContext, { room, image, spw, sph, levels }: GpuOptions) {
    const { width, height, cols, rows } = room
    const cells = cols * rows
    const device = core.device
    this.core = core
    this.device = device
    this.ctx = ctx
    this.ctxTop = ctxTop
    this.format = core.format
    this.lPost = core.lPost
    this.pipes = core.pipes
    this.onLost = null
    this.lostFn = (why) => this.onLost?.(why)
    core.lost.add(this.lostFn)

    // Every cell is a multiple of the coarsest mip level's step, with a clear gutter, so the
    // halved copies land exactly in their cell and never bleed into a neighbour's.
    const P = device.limits.maxTextureDimension2D
    const step = 1 << (levels - 1)
    const cw = Math.ceil((spw + step) / step) * step
    const ch = Math.ceil((sph + step) / step) * step
    const perRow = Math.max(1, Math.floor(P / cw))
    const atlasRows = Math.ceil(cells / perRow)
    // The shape pass needs depth and stencil for just one page at a time. Spread
    // the rows evenly over shorter pages to bound that temporary allocation.
    const maxRows = Math.max(1, Math.floor(Math.min(P, 1024) / ch), Math.ceil(atlasRows / device.limits.maxTextureArrayLayers))
    const rowsPerPage = Math.ceil(atlasRows / Math.ceil(atlasRows / maxRows))
    const layers = Math.ceil(atlasRows / rowsPerPage)
    if (cw > P || rowsPerPage * ch > P) throw new Error('Too many pieces for the GPU')
    const pw = atlasRows > 1 ? perRow * cw : cells * cw
    const ph = rowsPerPage * ch
    this.cell = { cw, ch, perRow, perPage: perRow * rowsPerPage, levels }
    this.atlasSize = [pw, ph]
    this.spritePx = [spw, sph]
    this.shapes = device.createTexture({
      size: [pw, ph, layers],
      format: 'rg8unorm',
      mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    // Each piece's corners (see PIECE above), set with setCorners().
    this.corners = device.createBuffer({ size: Math.max(1, cells) * 8 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

    this.uniform = new Float32Array(32)
    this.uniform.set([width, height, cols, rows], 24)
    this.ubuf = device.createBuffer({ size: this.uniform.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    // Blur (two passes), shadow and outline (selection, hover) settings.
    this.post = {} as Record<PostName, GPUBuffer>
    for (const k of ['blurX', 'blurY', 'shadow', 'sel', 'hl'] as const) {
      this.post[k] = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    }
    this.buffers = {}
    this.stillVer = NaN
    this.size = [0, 0]
    // Masks, settings and bind groups for other players' outlines, made as they're needed.
    this.xs = []
    const { l0, lAtlas } = core
    this.g0 = device.createBindGroup({
      layout: l0,
      entries: [
        { binding: 0, resource: { buffer: this.ubuf } },
        { binding: 1, resource: core.sampler },
      ],
    })
    this.picture = this.uploadPicture(image)
    const view = this.picture.createView()
    this.gRef = device.createBindGroup({ layout: core.lTex, entries: [{ binding: 0, resource: view }] })
    this.gAtlas = device.createBindGroup({
      layout: lAtlas,
      entries: [
        { binding: 0, resource: view },
        { binding: 1, resource: this.shapes.createView({ dimension: '2d-array' }) },
        { binding: 2, resource: { buffer: this.corners } },
      ],
    })
  }

  drawShapes(geo: PuzzleGeometry, sc: number) {
    drawShapes(this.device, this.core.shapePipes, this.shapes, this.cell, this.spritePx, geo, sc)
  }

  // Every piece's corners: 32 floats each, as the shader reads them (see PIECE above).
  setCorners(data: Float32Array) {
    this.device.queue.writeBuffer(this.corners, 0, data.buffer, data.byteOffset, data.byteLength)
  }

  // Keep the original pixels for zooming in and make smaller copies for zooming out.
  private uploadPicture(image: HTMLImageElement) {
    const d = this.device
    const { naturalWidth: width, naturalHeight: height } = image
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1
    const texture = d.createTexture({
      size: [width, height],
      format: 'rgba8unorm',
      mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    d.queue.copyExternalImageToTexture({ source: image }, { texture, premultipliedAlpha: true }, { width, height })
    const pipeline = this.pipes.halveColor
    const enc = d.createCommandEncoder()
    const level = (baseMipLevel: number) => texture.createView({ baseMipLevel, mipLevelCount: 1 })
    for (let l = 1; l < levels; l++) {
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: level(l), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, d.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: level(l - 1) }, { binding: 1, resource: this.core.sampler }],
      }))
      pass.draw(3)
      pass.end()
    }
    d.queue.submit([enc.finish()])
    return texture
  }

  // A vertex buffer at least size bytes big, holding data.
  fill(name: string, data: Float32Array, floats: number) {
    const bytes = Math.max(16, floats * 4)
    let b = this.buffers[name]
    if (!b || b.size < bytes) {
      b?.destroy()
      b = this.buffers[name] = this.device.createBuffer({ size: Math.max(bytes, (b?.size || 0) * 2), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    }
    if (floats) this.device.queue.writeBuffer(b, 0, data.buffer, data.byteOffset, floats * 4)
    return b
  }

  // The mask and shadow textures, sized to the canvas, so every pane of a split screen fits in them
  // (in their top left corner).
  targets(W: number, H: number) {
    if (this.size[0] === W && this.size[1] === H) return
    this.size = [W, H]
    for (const t of [this.mask, this.shA, this.shB]) t?.destroy()
    for (const x of this.resting) x?.tex.destroy()
    this.resting = []
    for (const x of this.xs) {
      x.tex.destroy()
      x.buf.destroy()
    }
    this.xs = []
    const d = this.device
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    this.mask = d.createTexture({ size: [W, H], format: 'rg8unorm', usage })
    const sw = Math.ceil(W / SHADOW_K)
    const sh = Math.ceil(H / SHADOW_K)
    this.shSize = [sw, sh]
    this.shA = d.createTexture({ size: [sw, sh], format: 'r8unorm', usage })
    this.shB = d.createTexture({ size: [sw, sh], format: 'r8unorm', usage })
    const group = (tex: GPUTexture, buf: GPUBuffer) =>
      d.createBindGroup({
        layout: this.lPost,
        entries: [
          { binding: 0, resource: tex.createView() },
          { binding: 1, resource: { buffer: buf } },
        ],
      })
    this.gBlurX = group(this.shA, this.post.blurX)
    this.gBlurY = group(this.shB, this.post.blurY)
    this.gShadow = group(this.shA, this.post.shadow)
    this.gSel = group(this.mask, this.post.sel)
    this.gHl = group(this.mask, this.post.hl)
  }

  // The k-th extra outline's mask, settings and bind group.
  extraMask(k: number): ExtraMask {
    let x = this.xs[k]
    if (!x) {
      const d = this.device
      const tex = d.createTexture({ size: this.size, format: 'rg8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const buf = d.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const group = d.createBindGroup({
        layout: this.lPost,
        entries: [
          { binding: 0, resource: tex.createView() },
          { binding: 1, resource: { buffer: buf } },
        ],
      })
      x = this.xs[k] = { tex, buf, group }
    }
    return x
  }

  // Draws a frame. f: {
  //   W, H: the screen in device pixels; dpr: device pixels per CSS pixel; cam: [x, y, device pixels per world unit]; sprite: [w, h]
  //   in world units; bg: colour [r, g, b, a];
  //   trays: { data, count, down }, the first down lying on the table, the rest lifted (prm.z: how
  //   far); refs: { data, count }; still: { data, count, ver }, the pieces lying on the table in
  //   world units (sent again when ver changes); pieces: { data, count }, with ranges [first, count]
  //   in seg: trayed, trayedUp (in lifted trays) and lift (drawn in that order), sel and hl (outlined); selBox, hlBox: the
  //   outlined pieces' box [x0, y0, x1, y1] in device pixels; selColor, hlColor; outline: [width,
  //   cut]; extra: more outlines, [{ range: [first, count], box, color, over }], over the lifted pieces when over; selUnder: the selection outline goes under the lifted pieces; hlOver: the hover outline (the
  //   carried pieces' then) goes over them; shadow:
  //   { color, lift } with lift from 0 to 1 }
  frame(f: GpuFrame) {
    const d = this.device
    const { W, H } = f
    if (!W || !H) return
    const cv = this.ctx.canvas
    const [TW, TH] = f.pane ? [Math.max(W, cv.width), Math.max(H, cv.height)] : [W, H]
    this.targets(TW, TH)
    const U = this.uniform
    U.set([W, H, f.sprite[0], f.sprite[1], this.atlasSize[0], this.atlasSize[1], this.cell.cw, this.cell.ch])
    U.set([this.spritePx[0], this.spritePx[1], this.cell.perRow, this.cell.perPage], 8)
    U.set(premul(f.bg), 12)
    const px = f.pane?.x || 0
    const py = f.pane?.y || 0
    const load: GPULoadOp = f.pane && !f.pane.clear ? 'load' : 'clear'
    U.set([f.cam[0], f.cam[1], f.cam[2], f.dpr], 16)
    U.set([px, py, TW, TH], 20)
    U.set(premul(f.shadow.color, 0.8), 28)
    d.queue.writeBuffer(this.ubuf, 0, U)

    const pieces = this.fill('pieces', f.pieces.data, f.pieces.count * PIECE_FLOATS)
    // Sent again only when they changed: the other panes, and frames where only the camera moved,
    // draw from what's there.
    let still = this.buffers.still
    if (!still || f.still.ver !== this.stillVer) {
      still = this.fill('still', f.still.data, f.still.count * PIECE_FLOATS)
      this.stillVer = f.still.ver
    }
    const trays = this.fill('trays', f.trays.data, f.trays.count * TRAY_FLOATS)
    const refs = this.fill('refs', f.refs.data, f.refs.count * REF_FLOATS)
    const { seg } = f
    const enc = d.createCommandEncoder()
    const draw = (pass: GPURenderPassEncoder, range: GpuRange) => {
      if (range[1]) pass.draw(6, range[1], 0, range[0])
    }
    // A pane is drawn into the top left corner of the textures sized to the canvas, k times smaller.
    const corner = (pass: GPURenderPassEncoder, k = 1) => {
      if (f.pane) pass.setViewport(0, 0, W / k, H / k, 0, 1)
    }

    // Silhouettes of the outlined pieces: the selection in red, the hovered piece in green.
    const sel = seg.sel[1] > 0
    const hl = seg.hl[1] > 0
    if (sel || hl) {
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: this.mask.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      corner(pass)
      pass.setBindGroup(0, this.g0)
      pass.setBindGroup(1, this.gAtlas)
      pass.setVertexBuffer(0, pieces)
      if (sel) {
        pass.setPipeline(this.pipes.maskR)
        draw(pass, seg.sel)
      }
      if (hl) {
        pass.setPipeline(this.pipes.maskG)
        draw(pass, seg.hl)
      }
      pass.end()
      const post = (buf: GPUBuffer, color: Rgba, ch: number[]) => {
        const [r, q] = f.outline
        d.queue.writeBuffer(buf, 0, new Float32Array([...premul(color), ...ch, r, q, 0, 0]))
      }
      if (sel) post(this.post.sel, f.selColor, [1, 0, 0, 0])
      if (hl) post(this.post.hl, f.hlColor, [0, 1, 0, 0])
    }

    // Other players' outlines, each with a mask of its own, drawn in red like the selection's.
    const extras = (f.extra || []).filter((e) => e.range[1] > 0)
    const masks = extras.map((e, k) => {
      const x = this.extraMask(k)
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: x.tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      corner(pass)
      pass.setPipeline(this.pipes.maskR)
      pass.setBindGroup(0, this.g0)
      pass.setBindGroup(1, this.gAtlas)
      pass.setVertexBuffer(0, pieces)
      draw(pass, e.range)
      pass.end()
      d.queue.writeBuffer(x.buf, 0, new Float32Array([...premul(e.color), 1, 0, 0, 0, f.outline[0], f.outline[1], 0, 0]))
      return x
    })

    // One silhouette for the table, one for trays and one for lifted trays. Allocate only
    // the layers in use. Each pane reuses the same textures from their top left corner.
    const restMask = (layer: number, buffer: GPUBuffer, range: GpuRange) => {
      if (!range[1]) return
      const k = REST_K * f.dpr
      const w = Math.ceil(TW / k)
      const h = Math.ceil(TH / k)
      let mask = this.resting[layer]
      if (!mask || mask.tex.width !== w || mask.tex.height !== h) {
        mask?.tex.destroy()
        const tex = d.createTexture({ size: [w, h], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
        const group = d.createBindGroup({ layout: this.core.lTex, entries: [{ binding: 0, resource: tex.createView() }] })
        mask = this.resting[layer] = { tex, group }
      }
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: mask.tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      pass.setViewport(0, 0, W / k, H / k, 0, 1)
      pass.setPipeline(layer === 0 ? this.pipes.restWorld : this.pipes.rest)
      pass.setBindGroup(0, this.g0)
      pass.setBindGroup(1, this.gAtlas)
      pass.setVertexBuffer(0, buffer)
      draw(pass, range)
      pass.end()
      return mask.group
    }
    const tableShadow = f.redrawTable ? restMask(0, still, [0, f.still.count]) : undefined
    const trayShadow = restMask(1, pieces, seg.trayed)
    const upShadow = restMask(2, pieces, seg.trayedUp)

    // The lifted pieces' silhouettes and lifted trays' shapes at a third of the resolution, blurred one
    // way, then the other.
    const traysUp = f.trays.count - f.trays.down
    const { lift, color } = f.shadow
    const sh = lift > 0 && (seg.lift[1] > 0 || traysUp > 0)
    if (sh) {
      const [sw, shh] = this.shSize
      const sigma = (4 + 26 * lift) * f.dpr / 2 / SHADOW_K
      const ox = (1 + 7 * lift) * f.dpr
      const oy = (2 + 16 * lift) * f.dpr
      const reach = Math.min(48, Math.ceil(sigma * 3))
      const bounds = shadowBounds(f, seg.lift, reach, sw, shh)
      d.queue.writeBuffer(this.post.blurX, 0, new Float32Array([1, 0, sigma, reach, sw, shh, 0, 0]))
      d.queue.writeBuffer(this.post.blurY, 0, new Float32Array([0, 1, sigma, reach, sw, shh, 0, 0]))
      d.queue.writeBuffer(this.post.shadow, 0, new Float32Array([...premul(color), ox + px, oy + py, sw * SHADOW_K, shh * SHADOW_K]))
      const target = (tex: GPUTexture): GPURenderPassDescriptor => ({ colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      let pass = enc.beginRenderPass(target(this.shA))
      corner(pass, SHADOW_K)
      pass.setBindGroup(0, this.g0)
      if (traysUp > 0) {
        pass.setPipeline(this.pipes.trayMask)
        pass.setVertexBuffer(0, trays)
        pass.draw(6, traysUp, 0, f.trays.down)
      }
      if (seg.lift[1]) {
        pass.setPipeline(this.pipes.shadowMask)
        pass.setBindGroup(1, this.gAtlas)
        pass.setVertexBuffer(0, pieces)
        draw(pass, seg.lift)
      }
      pass.end()
      for (const [tex, group] of [
        [this.shB, this.gBlurX],
        [this.shA, this.gBlurY],
      ] as const) {
        pass = enc.beginRenderPass(target(tex))
        if (bounds) pass.setScissorRect(...bounds)
        pass.setPipeline(this.pipes.blur)
        pass.setBindGroup(0, this.g0)
        pass.setBindGroup(1, group)
        pass.draw(3)
        pass.end()
      }
    }

    // Two layers, with the notes (page elements) over both: the table (background, images, the pieces
    // lying on it) under, and over them the trays, the pieces in them, the pieces being carried and
    // the outlines. Lifted trays go over the shadow, with the pieces in them.
    // Only this frame's part of the canvas.
    const clip = (pass: GPURenderPassEncoder) => {
      if (!f.pane) return
      pass.setViewport(px, py, W, H, 0, 1)
      pass.setScissorRect(px, py, W, H)
    }
    const restShadow = (pass: GPURenderPassEncoder, group: GPUBindGroup) => {
      pass.setPipeline(this.pipes.restShadow)
      pass.setBindGroup(1, group)
      pass.draw(3)
    }
    // Leave the previous canvas texture presented when only the top changes.
    if (f.redrawTable) {
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: load, storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      })
      clip(pass)
      pass.setBindGroup(0, this.g0)
      pass.setPipeline(this.pipes.bg)
      pass.draw(3)
      if (f.refs.count) {
        pass.setPipeline(this.pipes.ref)
        pass.setBindGroup(1, this.gRef)
        pass.setVertexBuffer(0, refs)
        pass.draw(6, f.refs.count)
      }
      if (tableShadow) {
        restShadow(pass, tableShadow)
        pass.setPipeline(this.pipes.pieceWorld)
        pass.setBindGroup(1, this.gAtlas)
        pass.setVertexBuffer(0, still)
        pass.draw(6, f.still.count)
      }
      pass.end()
    }
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.ctxTop.getCurrentTexture().createView(), loadOp: load, storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    })
    clip(pass)
    pass.setBindGroup(0, this.g0)
    const piecesOf = (range: GpuRange, shadow?: GPUBindGroup) => {
      if (!range[1]) return
      if (shadow) restShadow(pass, shadow)
      pass.setPipeline(this.pipes.piece)
      pass.setBindGroup(1, this.gAtlas)
      pass.setVertexBuffer(0, pieces)
      draw(pass, range)
    }
    // An outline, only where it can be: around the outlined pieces' box.
    const outline = (group: GPUBindGroup, box: ScreenBox) => {
      const [r] = f.outline
      const x0 = Math.max(0, Math.floor(box[0] - r - 2))
      const y0 = Math.max(0, Math.floor(box[1] - r - 2))
      const x1 = Math.min(W, Math.ceil(box[2] + r + 2))
      const y1 = Math.min(H, Math.ceil(box[3] + r + 2))
      if (x1 <= x0 || y1 <= y0) return
      pass.setScissorRect(px + x0, py + y0, x1 - x0, y1 - y0)
      pass.setPipeline(this.pipes.outline)
      pass.setBindGroup(1, group)
      pass.draw(3)
      pass.setScissorRect(px, py, W, H)
    }
    if (f.trays.down) {
      pass.setPipeline(this.pipes.tray)
      pass.setVertexBuffer(0, trays)
      pass.draw(6, f.trays.down)
    }
    piecesOf(seg.trayed, trayShadow)
    if (sel && f.selUnder) outline(this.gSel, f.selBox)
    if (hl && !f.hlOver) outline(this.gHl, f.hlBox)
    extras.forEach((e, k) => !e.over && outline(masks[k].group, e.box))
    if (sh) {
      pass.setPipeline(this.pipes.shadow)
      pass.setBindGroup(1, this.gShadow)
      pass.draw(3)
    }
    if (traysUp > 0) {
      pass.setPipeline(this.pipes.tray)
      pass.setVertexBuffer(0, trays)
      pass.draw(6, traysUp, 0, f.trays.down)
    }
    piecesOf(seg.trayedUp, upShadow)
    piecesOf(seg.lift)
    if (sel && !f.selUnder) outline(this.gSel, f.selBox)
    if (hl && f.hlOver) outline(this.gHl, f.hlBox)
    extras.forEach((e, k) => e.over && outline(masks[k].group, e.box))
    pass.end()
    d.queue.submit([enc.finish()])
  }

  // Frees what this jigsaw put on the GPU. The device and pipelines stay for the next one.
  destroy() {
    this.onLost = null
    this.core.lost.delete(this.lostFn)
    this.ctx.unconfigure()
    this.ctxTop.unconfigure()
    for (const t of [this.picture, this.shapes, this.mask, this.shA, this.shB]) t?.destroy()
    for (const b of [this.corners, this.ubuf, ...Object.values(this.post), ...Object.values(this.buffers)]) b.destroy()
    for (const x of this.resting) x?.tex.destroy()
    this.resting = []
    for (const x of this.xs) {
      x.tex.destroy()
      x.buf.destroy()
    }
    this.xs = []
  }
}
