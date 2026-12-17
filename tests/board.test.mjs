import assert from 'node:assert/strict'
import test from 'node:test'

// The keyboard overlay registers on import. Exercise the table without a GPU.
globalThis.window = new EventTarget()
const { Engine } = await import('../src/lib/engine.ts')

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
