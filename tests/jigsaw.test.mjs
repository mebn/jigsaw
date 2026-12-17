import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { openDb } from '../server/db.ts'
import { createHub } from '../server/hub.ts'
import { createPlayers } from '../server/players.ts'
import { createRooms } from '../server/rooms.ts'
import { createTable } from '../server/table.ts'
import { decode, encode } from '../shared/wire.ts'
import { gridFor, MAX_NEW_PIECES, scatter } from '../src/lib/geometry.ts'
import { progressPercent } from '../src/lib/format.ts'

test('only finished jigsaws show 100%', () => {
  assert.equal(progressPercent(0), 0)
  assert.equal(progressPercent(3998 / 3999), 99)
  assert.equal(progressPercent(1), 100)
})

test('grid size respects the piece limit, even on a panorama', () => {
  assert.deepEqual(gridFor(4, 1920, 1080), { cols: 2, rows: 2 })
  for (const n of [4, 25, 100, 3999, MAX_NEW_PIECES]) {
    for (const width of [1200, 1920, 40000]) {
      const { cols, rows } = gridFor(n, width, 1080)
      assert.ok(cols >= rows && rows >= 2 && cols * rows <= MAX_NEW_PIECES)
      assert.deepEqual(gridFor(n, 1080, width), { cols: rows, rows: cols })
    }
  }
})

const post = (body) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  socket: { remoteAddress: '127.0.0.1' },
})

test('room snapshots keep emails private and reflect joins, undo and redo', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.db.close())
  const hub = createHub(db)
  const players = createPlayers(db, hub)
  const table = createTable(db, hub, players)
  const rooms = createRooms(db, hub, players, table)
  const [, signup] = await players.route(post({ name: 'Test' }))
  const [, login] = await players.route(post({
    passphrase: signup.passphrase, email: 'player@example.org', password: 'testing1234',
  }), 'email')
  assert.ok(login.passphrase)
  const spec = { cols: 2, rows: 2, width: 1200, height: 900, shape: 'classic', seed: 1 }
  const pieces = scatter(spec)
  const body = { ...spec, pieces, passphrase: login.passphrase, image: 'data:image/jpeg;base64,/9j/2Q==' }
  assert.equal((await rooms.rooms(post({ ...body, pieces: pieces.map(() => pieces[0]) })))[0], 400)
  const [, { id }] = await rooms.rooms(post(body))
  assert.ok(id)
  const ws = { client: 'a', ip: '127.0.0.1', player: null, sendMessage() {} }
  hub.join(id, ws)
  table.handle(id, ws, { type: 'hello', passphrase: login.passphrase })
  const [, details] = await rooms.room({ method: 'GET', headers: {} }, id)
  const player = details.players.find((p) => p.id === login.id)
  assert.equal(player.name, login.name)
  assert.ok(!('email' in player) && !('passphrase' in player))

  const move = (g, undo = false) => table.handle(id, ws, decode(encode({
    type: 'moves', pieces: [{ ...pieces[1], g }], undo,
  })))
  const scores = () => table.read(id).scores.map((s) => s.n)
  move(pieces[0].g)
  assert.deepEqual(scores(), [1])
  move(pieces[1].g, true)
  assert.deepEqual(scores(), [])
  move(pieces[0].g)
  assert.deepEqual(scores(), [1])
  ws.onClose()
})
