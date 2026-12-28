import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { openDb } from '../server/db.ts'
import { createHub } from '../server/hub.ts'
import { createPlayers } from '../server/players.ts'
import { createRooms } from '../server/rooms.ts'
import { createTable } from '../server/table.ts'
import { decode, encode } from '../shared/wire.ts'
import { buildPuzzle, gridFor, MAX_NEW_PIECES, scatter, SHAPES } from '../src/lib/geometry.ts'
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
    token: signup.token, email: 'player@example.org', password: 'testing1234',
  }), 'email')
  assert.ok(login.token)
  const spec = { cols: 2, rows: 2, width: 1200, height: 900, shape: 'classic', seed: 1 }
  const pieces = scatter(spec)
  const body = { ...spec, pieces, token: login.token, image: 'data:image/jpeg;base64,/9j/2Q==' }
  assert.equal((await rooms.rooms(post({ ...body, pieces: pieces.map(() => pieces[0]) })))[0], 400)
  const [, { id }] = await rooms.rooms(post(body))
  assert.ok(id)
  const ws = { client: 'a', ip: '127.0.0.1', player: null, sendMessage() {} }
  hub.join(id, ws)
  table.handle(id, ws, { type: 'hello', token: login.token })
  const [, details] = await rooms.room({ method: 'GET', headers: {} }, id)
  const player = details.players.find((p) => p.id === login.id)
  assert.equal(player.name, login.name)
  assert.ok(!('email' in player) && !('token' in player))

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

test('a move preserves tray order and credit until the tray changes', (t) => {
  const db = openDb(':memory:')
  t.after(() => db.db.close())
  const hub = createHub(db)
  const table = createTable(db, hub, createPlayers(db, hub))
  db.db.exec("INSERT INTO pieces (room_id, idx, x, y, r, g, tray, tray_at) VALUES ('r', 0, 0, 0, 0, 0, 'old', 123)")
  const move = (fields) => {
    const ws = { client: 'a', player: { id: 'alice' } }
    const p = { i: 0, x: 2, y: 3, r: 1, g: 0, ...fields }
    table.handle('r', ws, decode(encode({ type: 'moves', pieces: [p] })))
    return { ...table.read('r').pieces[0] }
  }
  const stored = { i: 0, x: 2, y: 3, r: 1, g: 0, by: 'alice', t: 'old', ta: 123 }
  assert.deepEqual(move({ t: 'old', by: 'alice' }), stored)
  assert.deepEqual(move({ by: 'someone else' }), stored)
  const changed = move({ t: 'new' })
  assert.equal(changed.t, 'new')
  assert.ok(changed.ta > 123)
  assert.equal(move({ t: null }).t, null)
})

test('GIF sampling keeps the same frames after skipping initial long pieces', async () => {
  const { framesFor, sampleSnapshots } = await import('../shared/frames.ts')
  const snapshots = Array.from({ length: 302 }, (_, i) => {
    const bits = Buffer.alloc(38)
    for (let j = 0; j <= i; j++) bits[j >> 3] |= 1 << (j & 7)
    return { pieces: bits.toString('base64') }
  })
  const unit = Int32Array.from(snapshots, (_, i) => i < 2 ? 0 : i)
  assert.deepEqual(framesFor(snapshots.slice(0, 2), unit), [])
  const frames = framesFor(snapshots, unit)
  assert.equal(frames.length, 140)
  assert.deepEqual(frames[0], [0, 1, 2])
  assert.equal(frames.at(-1).length, 302)
  assert.deepEqual(frames, framesFor(sampleSnapshots(snapshots.slice(2)), null))
  for (let i = 0; i < frames.length; i++) assert.equal(frames[i].length, 3 + Math.round(i * 299 / 139))
})

test('neighbours share the same cut in reverse for every piece shape', () => {
  for (const shape of [...SHAPES, 'round', 'arrow', 'square', 'wobbly']) {
    const { pieces } = buildPuzzle({ shape, cols: 6, rows: 4, width: 800, height: 500, seed: 1, longPieces: true })
    const check = (a, b, side) => {
      const n = a.sides[side + 1] - a.sides[side]
      assert.equal(n, b.sides[side + 3] - b.sides[side + 2])
      for (let k = 0; k <= n; k++) {
        const i = (a.sides[side] + k) * 2
        const j = (b.sides[side + 3] - k) * 2
        assert.ok(Math.abs(a.cx + a.outline[i] - b.cx - b.outline[j]) < 0.0001)
        assert.ok(Math.abs(a.cy + a.outline[i + 1] - b.cy - b.outline[j + 1]) < 0.0001)
      }
    }
    for (const p of pieces) {
      if (p.row) check(p, pieces[p.i - 6], 0)
      if (p.col < 5) check(p, pieces[p.i + 1], 1)
    }
  }
})

test('GIF requests sample the history without changing the full snapshot API', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.db.close())
  const hub = createHub(db)
  const players = createPlayers(db, hub)
  const table = createTable(db, hub, players)
  const rooms = createRooms(db, hub, players, table)
  const [, signup] = await players.route(post({ name: 'Test' }))
  const spec = { cols: 16, rows: 10, width: 1600, height: 1000, shape: 'classic', seed: 1 }
  const pieces = scatter(spec)
  const [, { id }] = await rooms.rooms(post({ ...spec, pieces, token: signup.token, image: 'data:image/jpeg;base64,/9j/2Q==' }))
  const ws = { client: 'a', player: { id: signup.id } }
  for (const p of pieces.slice(1)) table.handle(id, ws, { type: 'moves', pieces: [{ ...p, g: 0 }] })
  const [, all] = await rooms.room({ method: 'GET' }, id, 'snapshots')
  const [, gif] = await rooms.room({ method: 'GET' }, id, 'snapshots', new URLSearchParams('gif=1'))
  assert.equal(all.length, 159)
  assert.equal(gif.length, 140)
  assert.deepEqual(gif[0], all[0])
  assert.deepEqual(gif.at(-1), all.at(-1))
  assert.equal(gif.at(-1).pieces, Buffer.alloc(20, 255).toString('base64'))
})

test('removing passphrases keeps every browser logged in', async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), 'jigsaw-')), 'test.db')
  t.after(() => rmSync(dirname(file), { recursive: true }))
  // A database from just before migration 036, with a player who has a passphrase and one with an email.
  const words = 'otter maple moon jolly'
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const old = openDb(file)
  old.db.exec('DELETE FROM sessions; PRAGMA user_version = 35')
  old.prepare('INSERT INTO players (id, name, secret, created) VALUES (?, ?, ?, 1)').run('p1', 'Words', hash(words))
  old.prepare('INSERT INTO players (id, name, email, created) VALUES (?, ?, ?, 1)').run('p2', 'Email', 'player@example.org')
  old.prepare('INSERT INTO sessions (token, player_id, created) VALUES (?, ?, 1)').run(hash('emailtoken'), 'p2')
  old.db.close()

  const db = openDb(file)
  t.after(() => db.db.close())
  assert.equal(db.prepare('SELECT COUNT(secret) AS n FROM players').get().n, 0)
  const players = createPlayers(db, createHub(db))
  const login = async (body) => (await players.route(post(body), 'login'))[1]

  // Each of the player's browsers swaps the passphrase for a token of its own.
  const first = await login({ token: words })
  const second = await login({ token: words })
  for (const p of [first, second]) {
    assert.equal(p.id, 'p1')
    assert.match(p.token, /^[a-z]{32}$/)
    assert.equal((await login({ token: p.token })).token, p.token)
  }
  assert.notEqual(first.token, second.token)
  assert.equal((await login({ token: 'emailtoken' })).id, 'p2')

  // A page still running the code from before sends and reads its login as a passphrase.
  const oldPage = await login({ passphrase: words })
  assert.equal(players.whoIs(oldPage.passphrase, '127.0.0.1').id, 'p1')
  assert.equal(players.asking({ headers: { 'x-passphrase': words }, socket: {} }).id, 'p1')

  // Adding an email logs no other browser out.
  const [, added] = await players.route(post({ token: first.token, email: 'words@example.org', password: 'testing1234' }), 'email')
  for (const token of [added.token, first.token, second.token, words]) assert.equal((await login({ token })).id, 'p1')
  assert.equal((await players.route(post({ token: 'wrong' }), 'login'))[0], 404)
})
