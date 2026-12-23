import assert from 'node:assert/strict'
import test from 'node:test'

// The keyboard overlay registers on import. Exercise the table without a GPU.
globalThis.window = new EventTarget()
const { Engine } = await import('../src/lib/engine.ts')
const { packInto } = await import('../src/lib/geometry.ts')

test('a join and automatic rotation of the same piece undo together', () => {
  const engine = Object.create(Engine.prototype)
  engine.hist = { undo: [], redo: [] }
  const b = { x: 10, y: 20, r: 1, g: 2, t: null }
  const joined = { ...b, x: 30, g: 1 }
  const a = { ...joined, r: 0 }
  engine.queue({ items: [{ i: 2, b, a: joined }] })
  engine.queue({ items: [{ i: 2, b: joined, a }] })
  engine.flush()
  assert.equal(engine.hist.undo.length, 1)
  assert.deepEqual(engine.hist.undo[0].items, [{ i: 2, b, a }])
})

test('finishing after redo does not add a separate deselection step', () => {
  const engine = Object.assign(Object.create(Engine.prototype), {
    hist: { undo: [], redo: [] }, n: 1, r: [0], done: true,
    trays: [], refs: [], sel: new Set([0]), selNotes: new Set(), selRefs: new Set(),
    traySel: null, refSel: null, out: { marks: { call() {} } },
    settle() {}, invalidateOverlay() {},
  })
  engine.finish()
  assert.equal(engine.sel.size, 0)
  assert.equal(engine.hist.undo.length, 0)
})

test('abandoned drags return to the saved table except for pieces picked up locally', () => {
  const engine = Object.assign(Object.create(Engine.prototype), {
    remote: new Map([['other', { ids: [0, 1] }]]), held: new Map([[0, 1], [1, 1]]),
    lifts: new Map(), rlift: new Map(), rsway: new Map(), turns: new Map(),
    players: new Map(), marks: new Map(), cursors: new Map(), moving: new Map(),
    r: [1, 1], sh: { x: [5, 6], y: [10, 11], r: [0, 0] },
    drag: { set: new Set([1]) }, invalidate() {},
  })
  engine.remoteMessage({ type: 'gone', client: 'other' })
  assert.deepEqual(engine.moving.get(0), [5, 10])
  assert.equal(engine.moving.has(1), false)
  assert.deepEqual(engine.r, [0, 1])
})

test('chain snaps keep the largest group in place and skip held pieces', () => {
  const engine = Object.assign(Object.create(Engine.prototype), {
    room: { cols: 6, rows: 1 }, geo: { w: 10, h: 10, S: 10 },
    n: 6, g: Int32Array.of(0, 1, 2, 3, 3, 5), gm: new Map(),
    x: [1, 10, 21, 32, 42, 52], y: Array(6).fill(0), r: Array(6).fill(0),
    held: new Map([[5, Infinity]]), moving: new Map(), by: [], user: 'a',
  })
  engine.indexGroups()
  engine.snap([0])
  assert.deepEqual(engine.members(0), [0, 1, 2, 3, 4])
  assert.deepEqual(engine.x, [2, 12, 22, 32, 42, 52])
  assert.deepEqual(engine.by, ['a', 'a', 'a'])
})

test('drag frames reuse stationary instances until landing or a separate piece moves', async () => {
  const { PieceInstances } = await import('../src/lib/gpu.ts')
  const engine = Object.assign(Object.create(Engine.prototype), {
    n: 3, order: [0, 1, 2], x: [5, 6, 7], y: [10, 11, 12], r: [0, 0, 0],
    gStill: new PieceInstances(), stillVer: 0, posesDirty: true, fr: { x: [], lifted: [], stamp: 0 },
    trays: [], remote: new Map(), held: new Map(), marks: new Map(), cursors: new Map(),
    rlift: new Map(), rsway: new Map(), moving: new Map(), turns: new Map(), lifts: new Map(),
    glides: new Map(), panKeys: new Set(), strokes: new Map(), pops: [],
    edgeDir: () => [0, 0], swing() {}, invalidateOverlay() {}, draw() { this.prepFrame() },
  })
  const frame = () => {
    engine.last = performance.now() - 64
    engine.render()
  }
  engine.remoteMessage({ type: 'grab', client: 'a', ids: [1], ox: [0], oy: [0], r0: [0], px: 6, py: 11 })
  frame()
  assert.equal(engine.gStill.count, 2)
  engine.remoteMessage({ type: 'live', client: 'a', px: 100, py: 110, k: 1 })
  frame()
  assert.equal(engine.stillVer, 1)
  assert.ok(engine.x[1] > 6)
  engine.moving.set(2, [7.01, 12])
  frame()
  assert.equal(engine.fr.x[2], 7.01)
  assert.equal(engine.stillVer, 2)
  engine.rlift.get('a').target = 0
  for (let i = 0; i < 10; i++) frame()
  assert.equal(engine.gStill.count, 3)
  assert.equal(engine.fr.x[1], 100)
  assert.equal(engine.fr.y[1], 110)
  assert.equal(engine.fr.a[1], Math.PI / 2)
})

test('shadow blur bounds cover rotated pieces and trays without exceeding the mask', async () => {
  const { PieceInstances, TrayInstances, shadowBounds } = await import('../src/lib/gpu.ts')
  const pieces = new PieceInstances()
  const trays = new TrayInstances()
  trays.down = 0
  const frame = { sprite: [60, 30], pieces, trays }
  pieces.put(0, Math.PI / 2, 1, 150, 90)
  assert.deepEqual(shadowBounds(frame, [0, 1], 3, 100, 100), [41, 16, 18, 28])
  trays.put([240, 240, 300, 300], [0, 0, 0, 1], [0, 0, 0, 1], 2, 1, 1, Math.PI / 4)
  assert.deepEqual(shadowBounds(frame, [0, 1], 3, 100, 100), [41, 16, 59, 84])
})

// An engine with pieces at the given points, in tray 'w' where given, seen one to one with the world
// point (0, 0) at the top left.
function table(points, trays, extra = {}) {
  const n = points.length
  return Object.assign(Object.create(Engine.prototype), {
    n,
    x: Float64Array.from(points, (p) => p[0]),
    y: Float64Array.from(points, (p) => p[1]),
    r: new Int8Array(n),
    g: Int32Array.from(points, (_, i) => i),
    tray: points.map((p) => p[2] ?? null),
    trays: trays.map((t) => ({ ...t, pieces: points.flatMap((p, i) => (p[2] === t.id ? [i] : [])) })),
    moving: new Map(), remote: new Map(), glides: new Map(), held: new Map(),
    sel: new Set(), selRefs: new Set(), selNotes: new Set(), refs: [], traySel: null,
    geo: { w: 100, h: 100, S: 100, pad: 20 }, radius: 80,
    cam: { x: 500, y: 500, z: 1 }, vw: 1000, vh: 1000, ox: 0, oy: 0, pane: 0,
    withGroups: (ids) => new Set(ids),
    invalidateOverlay() {},
    ...extra,
  })
}

test('a workspace grows around pieces that stick out and never shrinks', () => {
  const e = table([[200, 200, 'w'], [650, 300, 'w']], [{ id: 'w', x: 100, y: 100, w: 500, h: 500 }])
  const [t] = e.trays
  assert.equal(e.growTray(t), true)
  assert.deepEqual([t.x, t.y, t.h], [100, 100, 500])
  assert.equal(t.w, 650 + e.trayEdge - 100)
  e.x[1] = 300
  const { w } = t
  assert.equal(e.growTray(t), false)
  assert.equal(t.w, w)
})

test('a workspace is held by its border and corners, and its floor is the table', () => {
  const e = table([], [{ id: 'w', x: 100, y: 100, w: 500, h: 400 }])
  const part = (x, y, touch) => e.trayHit(x, y, touch)?.part
  assert.equal(part(350, 300), 'floor')
  assert.equal(part(350, 103), 'edge')
  assert.equal(part(350, 97), 'edge')
  assert.equal(part(350, 90), undefined)
  assert.equal(part(350, 90, true), 'edge')
  assert.equal(part(598, 498), 'corner')
  // The menu button is there.
  assert.equal(part(598, 102), 'edge')
  // Too small on the screen to work in.
  e.trays[0].w = 40
  assert.equal(part(120, 300), 'edge')
})

test('a selection box keeps to the workspace it was started in, or to the table', () => {
  let picked
  const e = table([[200, 200, 'w'], [300, 200, 'w'], [350, 250], [800, 200]], [{ id: 'w', x: 100, y: 100, w: 400, h: 400 }], {
    setSelection: (pieces) => { picked = [...pieces] },
  })
  const drag = (tray) => {
    e.marquee = { wx0: 150, wy0: 150, sx: 900, sy: 900, base: new Set(), baseRefs: new Set(), baseNotes: new Set(), tray }
    e.updateMarquee()
  }
  drag('w')
  assert.deepEqual(picked, [0, 1])
  assert.deepEqual(e.marqueeBox(e.marquee), [150, 150, 500, 500])
  drag(null)
  assert.deepEqual(picked, [2, 3])
})

test('resizing a workspace stops at the pieces in it', () => {
  const e = table([[300, 300, 'w']], [{ id: 'w', x: 100, y: 100, w: 500, h: 500 }], {
    traySize: { id: 'w', cx: 1, cy: 1, dx: 0, dy: 0 }, out: { tray: { call() {} } }, invalidateView() {},
  })
  e.moveTraySize(700, 650)
  assert.deepEqual([e.trays[0].x, e.trays[0].y, e.trays[0].w, e.trays[0].h], [100, 100, 600, 550])
  e.moveTraySize(0, 0)
  assert.equal(e.trays[0].x + e.trays[0].w, 300 + e.trayEdge)
})

test('pieces sent to a workspace land clear of everything in it', () => {
  let seed = 7
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const box = (x, y, w, h) => ({ x0: x, y0: y, x1: x + w, y1: y + h })
  const overlap = (a, b) => a.x0 < b.x1 - 1e-6 && b.x0 < a.x1 - 1e-6 && a.y0 < b.y1 - 1e-6 && b.y0 < a.y1 - 1e-6
  for (let round = 0; round < 200; round++) {
    const area = box(0, 0, 100 + rnd() * 900, 100 + rnd() * 600)
    const some = (n, w, h) => Array.from({ length: Math.floor(rnd() * n) + 1 }, () => box(rnd() * w - 50, rnd() * h - 50, 60 + rnd() * 150, 60 + rnd() * 150))
    const taken = some(12, area.x1, area.y1)
    const boxes = some(12, 3000, 3000)
    const put = packInto(boxes, taken, area, 50).map(([x, y], k) => {
      const w = boxes[k].x1 - boxes[k].x0
      const h = boxes[k].y1 - boxes[k].y0
      return box(x - w / 2, y - h / 2, w, h)
    })
    put.forEach((b, k) => {
      for (const o of [...taken, ...put.slice(k + 1)]) assert.ok(!overlap(b, o))
      assert.ok(b.x0 >= area.x0 && b.y0 >= area.y0)
    })
  }
  // Free room inside is used before anything goes below.
  const [at] = packInto([box(900, 900, 50, 50)], [box(0, 0, 100, 200), box(150, 150, 50, 50)], box(0, 0, 200, 200), 50)
  assert.deepEqual(at, [131, 25])
})

test('what a workspace holds is measured where its pieces are headed', () => {
  const engine = Object.assign(Object.create(Engine.prototype), {
    geo: { w: 10, h: 10, pad: 0, S: 10 }, n: 3, g: [0, 1, 2],
    x: [900, 50, 60], y: [900, 50, 60], moving: new Map([[0, [20, 20]]]), refs: [], notes: null,
  })
  const taken = engine.trayTaken({ x: 0, y: 0, w: 100, h: 100, pieces: [0, 1] }, new Set([2]))
  assert.deepEqual(taken, [{ x0: 15, y0: 15, x1: 25, y1: 25 }, { x0: 45, y0: 45, x1: 55, y1: 55 }])
})
