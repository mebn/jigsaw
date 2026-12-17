// Build every piece's signed distance field on the GPU. Each outline segment is one
// instance, reused at every mip level. Each level measures distance in its own pixels
// so the line and antialiasing stay sharp when the whole table fits on screen.
import type { PuzzleGeometry } from './geometry.ts'
import { SDF_R, shapeOutline } from './sprites.ts'

const SHAPE = /* wgsl */ `
const R = ${SDF_R}.0;
struct Level {
  page: vec2f,
  sprite: vec2f,
  cell: vec2f,
  perRow: u32,
  sc: f32,
}
@group(0) @binding(0) var<uniform> u: Level;
struct Edge {
  @location(0) ends: vec4f,
  @location(1) cell: u32,
  @location(2) cut: f32,
}
fn origin(e: Edge) -> vec2f {
  return vec2f(f32(e.cell % u.perRow), f32(e.cell / u.perRow)) * u.cell;
}
fn clip(p: vec2f) -> vec4f {
  return vec4f(p / u.page * vec2f(2, -2) + vec2f(-1, 1), 0, 1);
}

// A triangle from the centre to each segment. Oppositely wound triangles cancel
// in the stencil, including in the recesses under a tab.
@vertex fn fan(e: Edge, @builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let mid = origin(e) + u.sprite * 0.5;
  let p = select(e.ends.xy, e.ends.zw, v == 2u);
  return clip(mid + select(p * u.sc, vec2f(0), v == 0u));
}

struct Band {
  @builtin(position) p: vec4f,
  @location(0) @interpolate(flat) a: vec2f,
  @location(1) @interpolate(flat) delta: vec2f,
  @location(2) @interpolate(flat) cut: f32,
}
// Only shade a strip around the edge, clipped to this sprite even at the smallest level.
@vertex fn band(e: Edge, @builtin(vertex_index) v: u32) -> Band {
  let org = origin(e);
  let a = u.sprite * 0.5 + e.ends.xy * u.sc;
  let b = u.sprite * 0.5 + e.ends.zw * u.sc;
  let lo = max(min(a, b) - R, vec2f(0));
  let hi = min(max(a, b) + R, ceil(u.sprite));
  let p = select(lo, hi, vec2<bool>((v & 1u) != 0u, v >= 2u));
  return Band(clip(org + p), org + a, b - a, e.cut);
}
struct Distance {
  @location(0) colour: vec4f,
  @builtin(frag_depth) depth: f32,
}
// Depth keeps the nearest segment and its cut flag together. Red starts at zero
// far outside and reaches 0.5 on the edge. Green suppresses seams inside long pieces.
@fragment fn nearest(i: Band) -> Distance {
  let q = i.p.xy - i.a;
  let t = clamp(dot(q, i.delta) / max(dot(i.delta, i.delta), 1e-12), 0.0, 1.0);
  let d = min(length(q - t * i.delta) / R, 1.0);
  return Distance(vec4f(0.5 * (1.0 - d), i.cut, 0, 1), d);
}

// Subtract red from one wherever winding is nonzero, giving positive distances inside.
@vertex fn full(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  return vec4f(select(-1.0, 3.0, v == 1u), select(-1.0, 3.0, v == 2u), 0, 1);
}
@fragment fn white() -> @location(0) vec4f { return vec4f(1); }
`

const STRIDE = 6
const DEPTH = 'depth24plus-stencil8'

export async function createShapePipelines(device: GPUDevice) {
  const module = device.createShaderModule({ code: SHAPE })
  const uniforms = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [uniforms] })
  const buffers: GPUVertexBufferLayout[] = [{
    arrayStride: STRIDE * 4, stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' },
      { shaderLocation: 1, offset: 16, format: 'uint32' },
      { shaderLocation: 2, offset: 20, format: 'float32' },
    ],
  }]
  const format = 'rg8unorm'
  const inside: GPUStencilFaceState = { compare: 'not-equal' }
  const [wind, distance, sign] = await Promise.all([
    device.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'fan', buffers },
      fragment: { module, entryPoint: 'white', targets: [{ format, writeMask: 0 }] },
      depthStencil: {
        format: DEPTH, depthWriteEnabled: false, depthCompare: 'always',
        stencilFront: { passOp: 'increment-wrap' }, stencilBack: { passOp: 'decrement-wrap' },
      },
    }),
    device.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'band', buffers },
      primitive: { topology: 'triangle-strip' },
      fragment: { module, entryPoint: 'nearest', targets: [{ format }] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less' },
    }),
    device.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'full' },
      fragment: { module, entryPoint: 'white', targets: [{
        format, writeMask: GPUColorWrite.RED,
        blend: { color: { operation: 'subtract', srcFactor: 'one', dstFactor: 'one' }, alpha: {} },
      }] },
      depthStencil: {
        format: DEPTH, depthWriteEnabled: false, depthCompare: 'always',
        stencilFront: inside, stencilBack: inside,
      },
    }),
  ])
  return { uniforms, wind, distance, sign }
}

export type ShapePipelines = Awaited<ReturnType<typeof createShapePipelines>>

export interface CellLayout {
  cw: number
  ch: number
  perRow: number
  perPage: number
  levels: number
}

export function drawShapes(
  device: GPUDevice, pipes: ShapePipelines, atlas: GPUTexture,
  { cw, ch, perRow, perPage, levels }: CellLayout, [w, h]: readonly number[], geo: PuzzleGeometry, sc: number,
) {
  const paths = geo.pieces.map((p) => shapeOutline(p, geo))
  const count = paths.reduce((n, path) => n + path.pts.length / 2 - 1, 0)
  const edges = device.createBuffer({ size: count * STRIDE * 4, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true })
  const data = new Float32Array(edges.getMappedRange())
  const cells = new Uint32Array(data.buffer)
  const starts: number[] = []
  let at = 0
  paths.forEach(({ pts, code }, i) => {
    const cell = i % perPage
    if (!cell) starts.push(at / STRIDE)
    for (let j = 0; j + 3 < pts.length; j += 2) {
      data[at++] = pts[j]
      data[at++] = pts[j + 1]
      data[at++] = pts[j + 2]
      data[at++] = pts[j + 3]
      cells[at++] = cell
      data[at++] = !code || (code[j / 2] & 4) ? 1 : 0
    }
  })
  starts.push(count)
  edges.unmap()

  // Discard depth and stencil after each pass. All pages reuse the same scratch texture.
  const scratch = device.createTexture({
    size: [atlas.width, atlas.height], mipLevelCount: levels, format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const stride = Math.max(32, device.limits.minUniformBufferOffsetAlignment)
  const params = device.createBuffer({ size: levels * stride, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true })
  const bytes = params.getMappedRange()
  const groups = Array.from({ length: levels }, (_, l) => {
    const offset = l * stride
    const f = 1 / (1 << l)
    new Float32Array(bytes, offset, 8).set([atlas.width * f, atlas.height * f, w * f, h * f, cw * f, ch * f, 0, sc * f])
    new Uint32Array(bytes, offset, 8)[6] = perRow
    return device.createBindGroup({
      layout: pipes.uniforms, entries: [{ binding: 0, resource: { buffer: params, offset, size: 32 } }],
    })
  })
  params.unmap()
  const enc = device.createCommandEncoder()
  for (let z = 0; z + 1 < starts.length; z++) {
    const first = starts[z]
    const n = starts[z + 1] - first
    groups.forEach((group, l) => {
      const view: GPUTextureViewDescriptor = { dimension: '2d', baseMipLevel: l, mipLevelCount: 1, arrayLayerCount: 1 }
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: atlas.createView({ ...view, baseArrayLayer: z }), loadOp: 'clear', storeOp: 'store', clearValue: [0, 1, 0, 0],
        }],
        depthStencilAttachment: {
          view: scratch.createView(view), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard',
          stencilClearValue: 0, stencilLoadOp: 'clear', stencilStoreOp: 'discard',
        },
      })
      pass.setBindGroup(0, group)
      pass.setVertexBuffer(0, edges)
      pass.setPipeline(pipes.wind)
      pass.draw(3, n, 0, first)
      pass.setPipeline(pipes.distance)
      pass.draw(4, n, 0, first)
      pass.setPipeline(pipes.sign)
      pass.draw(3)
      pass.end()
    })
  }
  device.queue.submit([enc.finish()])
  edges.destroy()
  params.destroy()
  scratch.destroy()
}
