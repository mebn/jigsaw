import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPuzzle } from '../src/lib/geometry.ts'
import { layoutSections } from '../src/lib/sections.ts'
import { openDb } from '../server/db.ts'
import { createHub } from '../server/hub.ts'
import { createPlayers } from '../server/players.ts'
import { createTable } from '../server/table.ts'
import { createRooms } from '../server/rooms.ts'
import { Readable } from 'node:stream'

test('recaps isolate new patches, separating unjoined neighbours and including entire long pieces', () => {
  const spec = { cols: 8, rows: 4, width: 800, height: 400, shape: 'classic', seed: 1 }
  const geo = buildPuzzle(spec)
  const pieces = geo.pieces.map(({ i }) => ({ g: i < 2 ? 0 : 2 }))
  const newPieces = [0, 1, 2, 3].map((i) => [i, 'alice'])
  const { count, positions } = layoutSections({ ...spec, pieces, newPieces }, geo)
  assert.equal(count, 4)
  assert.deepEqual(positions.map((p) => p.i), [0, 1, 2, 3])
  assert.equal(positions[1].x - positions[0].x, geo.w)
  assert.ok(Math.hypot(positions[2].x - positions[1].x, positions[2].y - positions[1].y) > geo.w)
  const long = buildPuzzle({ ...spec, longPieces: true })
  const cell = long.unit.findIndex((id, i) => id !== i)
  assert.ok(cell >= 0)
  const section = layoutSections({ ...spec, pieces, newPieces: [[cell, 'bob']] }, long)
  assert.equal(section.count, 1)
  assert.equal(section.highlights.get(long.unit[cell]), 'bob')
  assert.equal(section.positions.length, long.unit.filter((id) => id === long.unit[cell]).length)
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
