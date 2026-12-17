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
    settle() {}, invalidate() {},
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
