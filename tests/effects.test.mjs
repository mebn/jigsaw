import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPuzzle } from '../src/lib/geometry.ts'
import { newPatches } from '../src/lib/sections.ts'
import { openDb } from '../server/db.ts'
import { createHub } from '../server/hub.ts'
import { createPlayers } from '../server/players.ts'
import { createTable } from '../server/table.ts'
import { createRooms } from '../server/rooms.ts'
import { Readable } from 'node:stream'

test('new connections are outlined per module, with a long piece whole and inner seams left out', () => {
  const spec = { cols: 8, rows: 4, width: 800, height: 400, shape: 'classic', seed: 1 }
  const geo = buildPuzzle(spec)
  // 0 and 1 are joined, and 2 and 3; 1 and 2 are only neighbours in the picture.
  const groups = geo.pieces.map(({ i }) => (i < 2 ? 0 : i < 4 ? 2 : i))
  const patches = newPatches([0, 1, 2, 3].map((i) => [i, 'alice']), groups, 8, 4, geo)
  assert.deepEqual(patches.map((p) => p.cells), [[0, 1], [2, 3]])
  // Two cells have eight sides, less the seam between them on both.
  assert.deepEqual(patches.map((p) => p.edges.length), [6, 6])
  assert.equal(patches[0].cx, geo.w / 2)
  const long = buildPuzzle({ ...spec, longPieces: true })
  const cell = long.unit.findIndex((id, i) => id !== i)
  assert.ok(cell >= 0)
  const [patch, ...rest] = newPatches([[cell, 'bob']], long.unit, 8, 4, long)
  assert.equal(rest.length, 0)
  assert.equal(patch.cells.length, long.unit.filter((id) => id === long.unit[cell]).length)
})

test('only returning players see still-connected pieces joined since their last visit', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.db.close())
  const hub = createHub(db)
  const players = createPlayers(db, hub)
  const table = createTable(db, hub, players)
  const rooms = createRooms(db, hub, players, table)
  const socket = { remoteAddress: '127.0.0.1' }
  const signup = async (name) => (await players.route(Object.assign(Readable.from([Buffer.from(JSON.stringify({ name }))]), {
    method: 'POST', headers: {}, socket,
  })))[1]
  const alice = await signup('Alice')
  const bob = await signup('Bob')
  const room = async (player) => (await rooms.room({ method: 'GET', headers: { 'x-passphrase': player?.passphrase }, socket }, 'test'))[1]
  db.db.exec(`
    INSERT INTO rooms (id,name,created,cols,rows,shape,seed,width,height,image,image_type,thumb,piece_count,group_count)
    VALUES ('test','Test',1,2,1,'classic',1,100,50,x'','image/jpeg','',2,2);
    INSERT INTO pieces (room_id,idx,x,y,r,g) VALUES ('test',0,0,0,0,0), ('test',1,80,40,1,1);
  `)
  const move = (x, g) => table.handle('test', { client: 'a', player: alice }, { type: 'moves', pieces: [{ i: 1, x, y: 0, r: 0, g }] })
  t.mock.method(Date, 'now', () => 10)
  move(90, 1)
  db.prepare("INSERT INTO times (room_id,user,seen) VALUES ('test',?,11)").run(bob.id)
  Date.now.mock.mockImplementation(() => 12)
  move(50, 0)
  move(50, 0)
  assert.equal((await room()).newPieces, undefined)
  assert.equal((await room(alice)).newPieces, undefined)
  const highlights = [[0, alice.id], [1, alice.id]]
  assert.deepEqual((await room(bob)).newPieces, highlights)
  for (let i = 0; i < 515; i++) move(51 + i, 0)
  assert.deepEqual((await room(bob)).newPieces, highlights)
  move(90, 1)
  assert.equal((await room(bob)).newPieces, undefined)
  move(50, 0)
  db.deleteRoom('test')
  assert.deepEqual(table.newPieces('test', 0, bob.id), [])
})
