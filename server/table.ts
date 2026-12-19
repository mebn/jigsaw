// What lies on a room's table (pieces, notes and their reactions and replies, reference images and
// trays), how pages change it over the room socket, and the timelapse of the biggest group.
import { neighbours } from '../shared/grid.ts'
import { sampleSnapshots } from '../shared/frames.ts'
import { LIMITS, isNoteReaction } from '../shared/protocol.ts'
import type { NoteReaction, NoteReply, NoteRow, PieceMove, PieceRow, RefRow, ScoreRow, ServerMessage, TrayRow } from '../shared/protocol.ts'
import type { Db } from './db.ts'
import type { Hub, RoomSocket } from './hub.ts'
import type { Players } from './players.ts'

// What a page sent, unchecked.
type Loose = Record<string, unknown>
const loose = (v: unknown): Loose => (v && typeof v === 'object' ? (v as Loose) : {})
const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const str = (v: unknown, max: number) => String(v || '').slice(0, max)
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

const cleanNote = (b: Loose) => ({
  id: str(b.id, LIMITS.id),
  x: num(b.x),
  y: num(b.y),
  text: str(b.text, LIMITS.text),
  tray: b.tray ? str(b.tray, LIMITS.id) : null,
  author: str(b.author, LIMITS.name),
  created: num(b.created),
})

// The part of an image that shows, as fractions of the picture: the whole of it when not given.
function cleanTrim(b: Loose) {
  const f = (v: unknown, d: number, lo: number, hi: number) => clamp(v == null || !Number.isFinite(Number(v)) ? d : Number(v), lo, hi)
  const max = 1 - LIMITS.minTrim
  const trimX = f(b.trimX, 0, 0, max)
  const trimY = f(b.trimY, 0, 0, max)
  return { trimX, trimY, trimW: f(b.trimW, 1, LIMITS.minTrim, 1 - trimX), trimH: f(b.trimH, 1, LIMITS.minTrim, 1 - trimY) }
}
const cleanRef = (b: Loose) => ({
  id: str(b.id, LIMITS.id),
  x: num(b.x),
  y: num(b.y),
  w: Math.max(1, num(b.w)),
  opacity: clamp(num(b.opacity) || 1, LIMITS.minOpacity, 1),
  ...cleanTrim(b),
  author: str(b.author, LIMITS.name),
  created: num(b.created),
})
// What's in a tray is saved on the pieces, with their moves, so a tray is cleaned without them.
const cleanTray = (b: Loose) => ({
  id: str(b.id, LIMITS.id),
  x: num(b.x),
  y: num(b.y),
  w: Math.max(1, num(b.w)),
  h: Math.max(1, num(b.h)),
  name: str(b.name, LIMITS.trayName),
  color: str(b.color, LIMITS.trayColor),
  num: clamp(Math.trunc(num(b.num)), 0, LIMITS.trayNum),
  auto: !!b.auto,
  author: str(b.author, LIMITS.name),
  created: num(b.created),
})

// The messages that change what's on the table, or show it changing.
const CHANGES = new Set(['moves', 'grab', 'live', 'sway', 'note', 'ref', 'tray', 'note-delete', 'ref-delete', 'tray-delete'])

type StoredTray = Omit<TrayRow, 'auto' | 'pieces'> & { auto: number }

export function createTable({ prepare, tx }: Db, hub: Hub, players: Players) {
  const q = {
    pieces: prepare<PieceRow>('SELECT idx AS i, x, y, r, g, by, tray AS t, tray_at AS ta FROM pieces WHERE room_id = ? ORDER BY idx'),
    // Save position and tray together. Older clients omit the tray (?6 = 0),
    // while an explicit null removes the piece from its tray.
    updatePiece: prepare<{ by: string | null; tray_at: number }>(`
      UPDATE pieces SET x = ?1, y = ?2, r = ?3, g = ?4, by = COALESCE(by, ?5),
        tray = CASE WHEN ?6 THEN ?7 ELSE tray END,
        tray_at = CASE WHEN ?6 AND tray IS NOT ?7 THEN ?8 ELSE tray_at END
      WHERE room_id = ?9 AND idx = ?10 RETURNING by, tray_at`),
    // Fetch just the affected cells using the (room_id, idx) primary key.
    previous: prepare<{ i: number; g: number }>(`
      SELECT idx AS i, g FROM pieces WHERE room_id = ? AND idx IN (SELECT value FROM json_each(?))`),
    grid: prepare<{ cols: number; rows: number }>('SELECT cols, rows FROM rooms WHERE id = ?'),
    groupAt: prepare<{ g: number }>('SELECT g FROM pieces WHERE room_id = ? AND idx = ?'),
    connect: prepare('INSERT OR REPLACE INTO piece_connections (room_id, a, b, t, player) VALUES (?, ?, ?, ?, ?)'),
    separate: prepare('DELETE FROM piece_connections WHERE room_id = ? AND a = ? AND b = ?'),
    connections: prepare<{ a: number; b: number; player: string }>(`
      SELECT a, b, player FROM piece_connections WHERE room_id = ? AND t > ? AND player != ? ORDER BY t`),
    // For counting the connections a move makes, see saveMoves().
    groupCount: prepare<{ n: number }>('SELECT group_count AS n FROM rooms WHERE id = ?'),
    undoScore: prepare<{ n: number }>('UPDATE scores SET n = MAX(0, n + ?) WHERE room_id = ? AND player_id = ? RETURNING n'),
    scores: prepare<ScoreRow>('SELECT player_id AS player, n FROM scores WHERE room_id = ? AND n > 0'),
    addScore: prepare<{ n: number }>(`
      INSERT INTO scores (room_id, player_id, n) VALUES (?, ?, ?)
      ON CONFLICT (room_id, player_id) DO UPDATE SET n = n + excluded.n
      RETURNING n`),
    trayPieces: prepare<{ idx: number }>('SELECT idx FROM pieces WHERE room_id = ? AND tray = ? ORDER BY tray_at, idx'),
    clearTray: prepare('UPDATE pieces SET tray = NULL WHERE room_id = ? AND tray = ?'),
    clearNoteTray: prepare('UPDATE notes SET tray = NULL WHERE room_id = ? AND tray = ?'),
    notes: prepare<NoteRow>('SELECT id, x, y, text, tray, author, created FROM notes WHERE room_id = ? AND (?2 IS NULL OR id = ?2) ORDER BY created'),
    upsertNote: prepare(`
      INSERT INTO notes (id, room_id, x, y, text, tray, author, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, id) DO UPDATE SET x = excluded.x, y = excluded.y, text = excluded.text, tray = excluded.tray`),
    deleteNote: prepare('DELETE FROM notes WHERE room_id = ? AND id = ?'),
    noteReactions: prepare<NoteReaction>(
      'SELECT note_id AS note, player_id AS player, kind FROM note_reactions WHERE room_id = ? ORDER BY created',
    ),
    react: prepare('INSERT OR IGNORE INTO note_reactions (room_id, note_id, player_id, kind, created) VALUES (?, ?, ?, ?, ?)'),
    unreact: prepare('DELETE FROM note_reactions WHERE room_id = ? AND note_id = ? AND player_id = ? AND kind = ?'),
    noteReplies: prepare<NoteReply>('SELECT id, note_id AS note, author, text, created FROM note_replies WHERE room_id = ? ORDER BY created'),
    reply: prepare('INSERT OR IGNORE INTO note_replies (room_id, id, note_id, author, text, created) VALUES (?, ?, ?, ?, ?, ?)'),
    deleteReply: prepare('DELETE FROM note_replies WHERE room_id = ? AND id = ? AND author = ?'),
    refs: prepare<RefRow>(
      'SELECT id, x, y, w, opacity, trim_x AS trimX, trim_y AS trimY, trim_w AS trimW, trim_h AS trimH, author, created FROM refs WHERE room_id = ? AND (?2 IS NULL OR id = ?2) ORDER BY created',
    ),
    upsertRef: prepare(`
      INSERT INTO refs (id, room_id, x, y, w, opacity, trim_x, trim_y, trim_w, trim_h, author, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, id) DO UPDATE SET x = excluded.x, y = excluded.y, w = excluded.w, opacity = excluded.opacity,
        trim_x = excluded.trim_x, trim_y = excluded.trim_y, trim_w = excluded.trim_w, trim_h = excluded.trim_h`),
    deleteRef: prepare('DELETE FROM refs WHERE room_id = ? AND id = ?'),
    trays: prepare<StoredTray>(
      'SELECT id, x, y, w, h, name, color, num, auto, author, created FROM trays WHERE room_id = ? AND (?2 IS NULL OR id = ?2) ORDER BY created',
    ),
    upsertTray: prepare(`
      INSERT INTO trays (id, room_id, x, y, w, h, name, color, num, auto, author, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, id) DO UPDATE SET
        x = excluded.x, y = excluded.y, w = excluded.w, h = excluded.h, name = excluded.name, color = excluded.color,
        num = excluded.num, auto = excluded.auto`),
    deleteTray: prepare('DELETE FROM trays WHERE room_id = ? AND id = ?'),
    // How many pieces a group has, for the timelapse (see snapshot()).
    biggest: prepare<{ g: number; size: number }>('SELECT g, COUNT(*) AS size FROM pieces WHERE room_id = ? GROUP BY g ORDER BY size DESC, g LIMIT 1'),
    groupSize: prepare<{ size: number }>('SELECT COUNT(*) AS size FROM pieces WHERE room_id = ? AND g = ?'),
    groupCells: prepare<{ idx: number }>('SELECT idx FROM pieces WHERE room_id = ? AND g = ?'),
    lastSnapshot: prepare<{ size: number }>('SELECT size FROM snapshots WHERE room_id = ? ORDER BY t DESC, rowid DESC LIMIT 1'),
    insertSnapshot: prepare('INSERT INTO snapshots (room_id, t, size, pieces) VALUES (?, ?, ?, ?)'),
    snapshots: prepare<{ t: number; size: number; pieces: Uint8Array }>('SELECT t, size, pieces FROM snapshots WHERE room_id = ? ORDER BY t, rowid'),
  }

  // A stored tray, with the pieces in it (see migration 019), in the order they went in. inTrays: the
  // pieces of every tray of the room, when they've been read already (see read()).
  const trayOut = (row: StoredTray, roomId: string, inTrays?: Map<string, number[]>): TrayRow => ({
    ...row,
    auto: !!row.auto,
    pieces: inTrays ? (inTrays.get(row.id) ?? []) : q.trayPieces.all(roomId, row.id).map((p) => p.idx),
  })

  // The pieces in each tray, from all of a room's pieces, in the order trayPieces gives them: when
  // they went in, then by number.
  function trayLists(pieces: PieceRow[]) {
    const lists = new Map<string, PieceRow[]>()
    for (const p of pieces) {
      if (p.t === null) continue
      const list = lists.get(p.t)
      if (list) list.push(p)
      else lists.set(p.t, [p])
    }
    const out = new Map<string, number[]>()
    for (const [t, list] of lists) out.set(t, list.sort((a, b) => a.ta - b.ta || a.i - b.i).map((p) => p.i))
    return out
  }

  // The size of each room's last snapshot, so most moves don't have to read it back.
  const snapped = new Map<string, number>()

  // Usually only the groups touched by this move can have grown. When every
  // group moved (e.g. sorting the whole table), count them in one query.
  // Rooms that predate snapshots also need a first look at the whole table.
  function snapshot(roomId: string, now: number, groups: Set<number>, count: number | undefined) {
    let all = groups.size > 1 && groups.size === count
    if (!snapped.has(roomId)) {
      const last = q.lastSnapshot.get(roomId)?.size ?? 0
      snapped.set(roomId, last)
      if (!last) all = true
    }
    let big = all ? q.biggest.get(roomId) : undefined
    if (!all) {
      for (const g of groups) {
        const size = q.groupSize.get(roomId, g)?.size ?? 0
        if (!big || size > big.size || (size === big.size && g < big.g)) big = { g, size }
      }
    }
    if (!big || big.size < 2 || big.size <= snapped.get(roomId)!) return
    const cells = q.groupCells.all(roomId, big.g)
    let last = 0
    for (const { idx } of cells) if (idx > last) last = idx
    const bits = Buffer.alloc(Math.ceil((last + 1) / 8))
    for (const { idx } of cells) bits[idx >> 3] |= 1 << (idx & 7)
    q.insertSnapshot.run(roomId, now, big.size, bits)
    snapped.set(roomId, big.size)
  }

  // Check only changed groups and their edges. Renaming a group preserves
  // its internal seams, while undoing a join removes it from future recaps.
  function recordSeams(roomId: string, changes: Map<number, number>, moved: Map<number, PieceMove>, now: number, player: string) {
    const grid = q.grid.get(roomId)
    if (!grid) return
    for (const [i, old] of changes) {
      const current = moved.get(i)!.g
      for (const j of neighbours(i, grid.cols, grid.rows)) {
        if (j < i && changes.has(j)) continue
        const adjacent = moved.get(j)?.g ?? q.groupAt.get(roomId, j)?.g
        if (adjacent === undefined) continue
        const was = old === (changes.get(j) ?? adjacent)
        const joined = current === adjacent
        if (was === joined) continue
        const a = Math.min(i, j)
        const b = Math.max(i, j)
        if (!joined) q.separate.run(roomId, a, b)
        else if (player) q.connect.run(roomId, a, b, now, player)
      }
    }
  }

  // Saves pieces where a page put them, and returns them as everyone is told: with when each went
  // into its tray (ta), so a tray sorts in the same order for all. me: the player moving them. A
  // page says who connected each piece (by), but is only taken at its word for its own player:
  // otherwise the piece stays whose it was.
  // Every connection the moves make scores one for the player, whether single pieces or whole groups
  // were joined: counted here as how many fewer groups the jigsaw has afterwards, so a page can't
  // just claim them. score: whether they count (a fix to pieces left behind doesn't). Returns the
  // player's new score with the pieces when they made any.
  function saveMoves(roomId: string, list: unknown[], me: string, score: boolean, undo: boolean) {
    const now = Date.now()
    const out: PieceMove[] = []
    const groups = new Set<number>()
    let total: number | undefined
    tx(() => {
      // Migration 033 tracks the group count as each piece moves. Compare the
      // endpoints of the transaction, ignoring any intermediate groups.
      const before = score ? q.groupCount.get(roomId)?.n : undefined
      const ids = list.map((item) => loose(item).i).filter(Number.isInteger)
      const previous = q.previous.all(roomId, JSON.stringify(ids))
      const seen = new Set<number>()
      for (const raw of list) {
        const b = loose(raw)
        const { i, x, y, r, g } = b
        if (typeof i !== 'number' || !Number.isInteger(i) || seen.has(i) ||
            typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) ||
            typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r > 3 ||
            typeof g !== 'number' || !Number.isInteger(g) || g < 0 || g >= LIMITS.pieces) continue
        seen.add(i)
        const p: PieceMove = { i, x, y, r, g }
        const hasTray = b.t !== undefined
        const tray = typeof b.t === 'string' && b.t ? b.t.slice(0, LIMITS.id) : null
        // A piece the jigsaw doesn't have is no move at all.
        const saved = q.updatePiece.get(x, y, r, g, b.by === me ? me : null, +hasTray, tray, now, roomId, i)
        if (!saved) continue
        p.by = saved.by
        if (hasTray) {
          p.t = tray
          p.ta = saved.tray_at
        }
        out.push(p)
        groups.add(p.g)
      }
      if (!out.length) return
      const after = before === undefined ? undefined : q.groupCount.get(roomId)?.n
      snapshot(roomId, now, groups, after)
      const made = before === undefined || after === undefined ? 0 : before - after
      const moved = new Map(out.map((p) => [p.i, p]))
      const changes = new Map<number, number>()
      for (const { i, g } of previous) {
        const p = moved.get(i)
        if (p && p.g !== g) changes.set(i, g)
      }
      if (changes.size) recordSeams(roomId, changes, moved, now, made > 0 ? me : '')
      if (before === undefined || after === undefined || !me) return
      if (made > 0) total = q.addScore.get(roomId, me, made)?.n
      else if (undo && made < 0) total = q.undoScore.get(made, roomId, me)?.n
    })
    return { pieces: out, total }
  }

  // Notes, reference images and trays: live only relays (while dragging), otherwise it's saved.
  function putNote(roomId: string, b: Loose, live: boolean, author: string): NoteRow | undefined {
    const n = cleanNote(b)
    if (!n.id) return
    if (live) return n
    q.upsertNote.run(n.id, roomId, n.x, n.y, n.text, n.tray, author, Date.now())
    return q.notes.get(roomId, n.id)
  }
  function putRef(roomId: string, b: Loose, live: boolean, author: string): RefRow | undefined {
    const r = cleanRef(b)
    if (!r.id) return
    if (live) return r
    q.upsertRef.run(r.id, roomId, r.x, r.y, r.w, r.opacity, r.trimX, r.trimY, r.trimW, r.trimH, author, Date.now())
    return q.refs.get(roomId, r.id)
  }
  function putTray(roomId: string, b: Loose, live: boolean, author: string): TrayRow | Omit<TrayRow, 'pieces'> | undefined {
    const t = cleanTray(b)
    if (!t.id) return
    if (live) return t
    q.upsertTray.run(t.id, roomId, t.x, t.y, t.w, t.h, t.name, t.color, t.num, t.auto ? 1 : 0, author, Date.now())
    const row = q.trays.get(roomId, t.id)
    return row && trayOut(row, roomId)
  }

  // A message from a page on the room's socket.
  function handle(roomId: string, ws: RoomSocket, m: Loose) {
    const client = ws.client
    const relay = (msg: ServerMessage) => hub.broadcast(roomId, msg, ws)
    const id = str(m.id, LIMITS.id)
    // What a player makes is theirs, whoever the page says it's by. (A change to something already
    // there keeps its author.)
    const author = ws.player?.id || ''
    if (m.type === 'hello') return hub.setPlayer(roomId, ws, players.whoIs(m.passphrase, ws.ip))
    // Guests only watch: changing what's on the table takes a logged in player, as the pages ask
    // for before anything can be touched.
    if (!ws.player && CHANGES.has(String(m.type))) return
    switch (m.type) {
      case 'moves': {
        if (!Array.isArray(m.pieces)) return
        const { pieces, total } = saveMoves(roomId, m.pieces.slice(0, LIMITS.pieces), author, !m.fix, !!m.undo)
        if (!pieces.length) return
        relay({
          type: 'moves',
          client,
          pieces,
          turns: Array.isArray(m.turns) ? m.turns.slice(0, 2000) : undefined,
          fix: m.fix ? true : undefined,
        })
        // The score goes to everyone, the player who made it too.
        if (total !== undefined) hub.broadcast(roomId, { type: 'score', player: author, n: total })
        return
      }
      // Drags, pointers and what players have selected are only relayed, as they are.
      case 'grab':
      case 'live':
      case 'sway':
        return relay({ ...m, client } as ServerMessage)
      // Whose they are is the socket's player, whoever the page says.
      case 'marks':
        return relay({ ...m, client, player: author } as ServerMessage)
      case 'cursor':
        if (m.hide) return relay({ type: 'cursor', client, hide: true })
        return relay({ ...m, client, player: author, name: ws.player?.name ?? str(m.name, LIMITS.name) } as ServerMessage)
      // A stroke in draw mode, growing or finished. Not stored: it fades away on every screen.
      case 'ink': {
        const pts = Array.isArray(m.pts) ? m.pts.slice(0, LIMITS.inkPoints).filter((v): v is number => typeof v === 'number' && isFinite(v)) : []
        return relay({ type: 'ink', client, id: str(m.id, LIMITS.inkId), pts, end: m.end ? true : undefined })
      }
      // A player's clock (see useTimes): only relayed, the time itself is saved through the api.
      case 'clock': {
        const seconds = Number(m.seconds)
        if (ws.player && isFinite(seconds) && seconds >= 0) relay({ type: 'clock', client, player: author, seconds, on: !!m.on })
        return
      }
      case 'react': {
        const x = Number(m.x)
        const y = Number(m.y)
        if (isFinite(x) && isFinite(y)) relay({ type: 'react', client, x, y })
        return
      }
      case 'note': {
        const note = putNote(roomId, loose(m.note), !!m.live, author)
        if (note) relay({ type: 'note', client, live: !!m.live, note })
        return
      }
      case 'ref': {
        const ref = putRef(roomId, loose(m.ref), !!m.live, author)
        if (ref) relay({ type: 'ref', client, live: !!m.live, ref })
        return
      }
      case 'tray': {
        const tray = putTray(roomId, loose(m.tray), !!m.live, author)
        if (tray) relay({ type: 'tray', client, live: !!m.live, tray })
        return
      }
      case 'note-delete':
        q.deleteNote.run(roomId, id)
        return relay({ type: 'note-delete', client, id })
      case 'ref-delete':
        q.deleteRef.run(roomId, id)
        return relay({ type: 'ref-delete', client, id })
      // The pieces and notes in a tray that goes stay where they are, in no tray.
      case 'tray-delete':
        tx(() => {
          q.deleteTray.run(roomId, id)
          q.clearTray.run(roomId, id)
          q.clearNoteTray.run(roomId, id)
        })
        return relay({ type: 'tray-delete', client, id })
      // Reactions and replies are the logged in player's own.
      case 'note-react': {
        if (!ws.player || !isNoteReaction(m.kind)) return
        const note = str(m.id, LIMITS.id)
        if (m.on) q.react.run(roomId, note, ws.player.id, m.kind, Date.now())
        else q.unreact.run(roomId, note, ws.player.id, m.kind)
        return relay({ type: 'note-react', client, id: note, kind: m.kind, player: ws.player.id, on: !!m.on })
      }
      case 'note-reply': {
        if (!ws.player) return
        const reply = {
          id: str(m.id, LIMITS.id),
          note: str(m.note, LIMITS.id),
          author: ws.player.id,
          text: String(m.text || '').trim().slice(0, LIMITS.text),
          created: Date.now(),
        }
        if (!reply.id || !reply.note || !reply.text) return
        if (q.reply.run(roomId, reply.id, reply.note, reply.author, reply.text, reply.created).changes) relay({ type: 'note-reply', client, reply })
        return
      }
      // Players can only take back their own replies.
      case 'note-reply-delete': {
        if (!ws.player) return
        const reply = String(m.id || '')
        if (q.deleteReply.run(roomId, reply, ws.player.id).changes) relay({ type: 'note-reply-delete', client, id: reply })
        return
      }
    }
  }

  return {
    handle,
    // Everything on a room's table, as a page loads it.
    read: (roomId: string) => {
      const pieces = q.pieces.all(roomId)
      const inTrays = trayLists(pieces)
      return {
        pieces,
        notes: q.notes.all(roomId, null),
        noteReactions: q.noteReactions.all(roomId),
        noteReplies: q.noteReplies.all(roomId),
        refs: q.refs.all(roomId, null),
        trays: q.trays.all(roomId, null).map((t) => trayOut(t, roomId, inTrays)),
        scores: q.scores.all(roomId),
      }
    },
    newPieces: (roomId: string, since: number, me: string) => {
      const pieces = new Map<number, string>()
      for (const { a, b, player } of q.connections.all(roomId, since, me)) {
        pieces.set(a, player)
        pieces.set(b, player)
      }
      return [...pieces]
    },
    // The timelapse: the biggest group each time it grew, its cells a base64 bitset.
    snapshots: (roomId: string, gif = false) => {
      const all = q.snapshots.all(roomId)
      const frames = gif ? sampleSnapshots(all) : all
      return frames.map(({ t, size, pieces }) => ({ t, size, pieces: Buffer.from(pieces.buffer, pieces.byteOffset, pieces.byteLength).toString('base64') }))
    },
    forget: (roomId: string) => snapped.delete(roomId),
  }
}
