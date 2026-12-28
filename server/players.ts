import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { ERRORS, LIMITS } from '../shared/protocol.ts'
import type { PlayerLogin, PlayerRef } from '../shared/protocol.ts'
import type { Db } from './db.ts'
import { fail, ipOf, isJson, ok, printable, rateLimit, readBody, readJson } from './http.ts'
import type { Reply } from './http.ts'
import type { Hub } from './hub.ts'
import { createDevices } from './devices.ts'

type PlayerRow = PlayerRef & { email: string | null }

// Login tokens are only letters. One from a browser that logged in with a passphrase, before those
// were removed, is its four words with a space between (see migration 036).
const normalize = (s: unknown) => String(s || '').toLowerCase().split(/[^a-z]+/).filter(Boolean).join(' ')
const hashToken = (s: unknown) => createHash('sha256').update(normalize(s)).digest('hex')
const wasPassphrase = (s: unknown) => normalize(s).includes(' ')

// Pages opened before passphrases were removed run their old code until they reload (see
// src/lib/update.ts), and call a login token a passphrase in what they send and read. Without these
// they would lose their login.
export const tokenIn = (b: { token?: unknown; passphrase?: unknown }) => b.token ?? b.passphrase
export const tokenOf = (req: IncomingMessage) => req.headers['x-login-token'] ?? req.headers['x-passphrase']
const loginReply = (p: PlayerLogin) => ok({ ...p, passphrase: p.token })
const cleanName = (s: unknown) => printable(String(s || '')).trim().slice(0, LIMITS.name)
const cleanEmail = (s: unknown) => String(s || '').trim().toLowerCase().slice(0, LIMITS.email)
const validEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)

// Passwords are stored as "salt:hash", both hex, hashed with scrypt.
function hashPassword(password: unknown) {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${scryptSync(String(password), salt, 32).toString('hex')}`
}
function checkPassword(password: unknown, stored: string | null) {
  const [salt, hash] = String(stored || '').split(':')
  if (!salt || !hash) return false
  const got = scryptSync(String(password), Buffer.from(salt, 'hex'), 32)
  const want = Buffer.from(hash, 'hex')
  return want.length === got.length && timingSafeEqual(got, want)
}

// A profile picture as the page sends it: a small square JPEG, PNG or WebP, its type and bytes.
const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const AVATAR_MAX = 256 * 1024
function avatarOf(type: string, bytes: Buffer): { type: string; bytes: Buffer } | null {
  type = type.trim().toLowerCase()
  return AVATAR_TYPES.has(type) && bytes.length > 0 && bytes.length <= AVATAR_MAX ? { type, bytes } : null
}
// One sent as a data URL, as pages did before pictures went as they are.
function avatarOfDataUrl(data: unknown) {
  const m = typeof data === 'string' ? /^data:([^;,]+);base64,(.*)$/s.exec(data) : null
  return m ? avatarOf(m[1], Buffer.from(m[2], 'base64')) : null
}

interface PlayerBody {
  name: string
  token: string
  passphrase: string
  email: string
  password: string
  image: string | null
  // What the page says about its browser (DeviceInfo), when signing up or logging in.
  device: unknown
}

export function createPlayers(db: Db, hub: Hub) {
  const { prepare, tx } = db
  const devices = createDevices(db)
  const q = {
    player: prepare<PlayerRef>('SELECT id, name, avatar_at AS avatar FROM players WHERE id = ?'),
    byToken: prepare<PlayerRow>(
      'SELECT p.id, p.name, p.email, p.avatar_at AS avatar FROM sessions s JOIN players p ON p.id = s.player_id WHERE s.token = ?',
    ),
    byEmail: prepare<PlayerRow & { password: string | null }>('SELECT id, name, email, password, avatar_at AS avatar FROM players WHERE email = ?'),
    named: prepare('SELECT 1 FROM players WHERE name = ? LIMIT 1'),
    insert: prepare('INSERT INTO players (id, name, created) VALUES (?, ?, ?)'),
    rename: prepare<PlayerRef>('UPDATE players SET name = ? WHERE id = ? RETURNING id, name, avatar_at AS avatar'),
    useEmail: prepare('UPDATE players SET email = ?, password = ? WHERE id = ?'),
    setAvatar: prepare<PlayerRef>(
      'UPDATE players SET avatar = ?, avatar_type = ?, avatar_at = ? WHERE id = ? RETURNING id, name, avatar_at AS avatar',
    ),
    avatar: prepare<{ avatar: Uint8Array | null; avatar_type: string | null }>('SELECT avatar, avatar_type FROM players WHERE id = ?'),
    insertSession: prepare('INSERT INTO sessions (token, player_id, created) VALUES (?, ?, ?)'),
  }
  // Wrong tokens and passwords per address, to keep them from being guessed: wherever
  // one is given, not just when logging in. An address over the limit is nobody until it's let in again.
  const guesses = rateLimit(30, 10 * 60 * 1000)
  // New players per address.
  const signups = rateLimit(30, 60 * 60 * 1000)

  // A new login token for one of a player's browsers, which keeps it. Only letters, so it survives
  // normalize(); only its hash is stored.
  function newSession(playerId: string) {
    const token = Array.from(randomBytes(32), (b) => String.fromCharCode(97 + (b % 26))).join('')
    q.insertSession.run(hashToken(token), playerId, Date.now())
    return token
  }

  function create(name: string) {
    const id = randomBytes(8).toString('hex')
    let token = ''
    tx(() => {
      q.insert.run(id, name, Date.now())
      token = newSession(id)
    })
    return { id, name, token }
  }

  // The player logged in with this token, if any. ip: the address that gave it.
  function whoIs(token: unknown, ip: string): PlayerRow | null {
    if (!normalize(token) || guesses.blocked(ip)) return null
    const p = q.byToken.get(hashToken(token)) || null
    if (!p) guesses.count(ip)
    return p
  }
  const asking = (req: IncomingMessage) => whoIs(tokenOf(req), ipOf(req))
  const byId = (id: unknown) => (id ? q.player.get(String(id)) || null : null)

  // POST /api/players[/claim|login|email-login|email|rename|avatar]
  async function route(req: IncomingMessage, action: string | undefined): Promise<Reply> {
    // A profile picture comes as the picture itself (see api.setAvatar in the page), with the
    // login token in X-Login-Token; pages from before that send JSON, a bigger body than the rest.
    const rawAvatar = action === 'avatar' && !isJson(req)
    const avatarBytes = rawAvatar ? await readBody(req, 512 * 1024) : null
    const b: Partial<PlayerBody> = rawAvatar
      ? { token: String(tokenOf(req) || '') }
      : await readJson<PlayerBody>(req, action === 'avatar' ? 512 * 1024 : undefined)
    const ip = ipOf(req)
    const tooMany = fail(429, 'too many tries, wait a few minutes')
    if ((action === undefined || action === 'claim') && signups.blocked(ip)) return fail(429, 'too many new players from here, try again later')
    if (action === undefined) {
      const name = cleanName(b.name)
      if (!name) return fail(400, 'name required')
      signups.count(ip)
      const p = create(name)
      devices.seen(p.id, req, 'signup', b.device)
      return loginReply(p)
    }
    // Browsers from before logins only know a name, which proves nothing: they get a new player
    // when the name is free, and are otherwise asked to log in or start fresh (409). A player from
    // back then is never handed over for knowing its name.
    if (action === 'claim') {
      const name = cleanName(b.name)
      if (!name) return fail(400, 'name required')
      if (q.named.get(name)) return fail(409, ERRORS.nameTaken)
      signups.count(ip)
      const p = create(name)
      devices.seen(p.id, req, 'claim', b.device)
      return loginReply(p)
    }
    if (action === 'login') {
      if (guesses.blocked(ip)) return tooMany
      const p = whoIs(tokenIn(b), ip)
      if (!p) return fail(404, ERRORS.unknownLogin)
      devices.seen(p.id, req, 'login', b.device)
      // A browser still holding a passphrase gets a random token in its place. The old one keeps
      // working, as the player's other devices may hold it too.
      const given = tokenIn(b)
      return loginReply({ ...p, token: wasPassphrase(given) ? newSession(p.id) : normalize(given) })
    }
    // Log in with an email and password: this device gets its own token.
    if (action === 'email-login') {
      if (guesses.blocked(ip)) return tooMany
      const p = q.byEmail.get(cleanEmail(b.email))
      if (!p || !checkPassword(b.password, p.password)) {
        guesses.count(ip)
        return fail(404, 'wrong email or password')
      }
      devices.seen(p.id, req, 'email-login', b.device)
      return loginReply({ id: p.id, name: p.name, email: p.email, avatar: p.avatar, token: newSession(p.id) })
    }
    // Add an email and password, to log in with anywhere else. Every device stays logged in.
    if (action === 'email') {
      if (guesses.blocked(ip)) return tooMany
      const who = whoIs(tokenIn(b), ip)
      if (!who) return fail(404, ERRORS.unknownLogin)
      if (who.email) return fail(400, 'already using an email')
      const email = cleanEmail(b.email)
      if (!validEmail(email)) return fail(400, 'enter a valid email')
      if (String(b.password || '').length < LIMITS.password) return fail(400, `use at least ${LIMITS.password} characters for the password`)
      if (q.byEmail.get(email)) return fail(409, 'that email is already in use')
      let token = ''
      tx(() => {
        q.useEmail.run(email, hashPassword(b.password), who.id)
        token = newSession(who.id)
      })
      devices.seen(who.id, req, 'email', b.device)
      return loginReply({ id: who.id, name: who.name, email, avatar: who.avatar, token })
    }
    if (action === 'rename') {
      const name = cleanName(b.name)
      if (!name) return fail(400, 'name required')
      if (guesses.blocked(ip)) return tooMany
      const who = whoIs(tokenIn(b), ip)
      if (!who) return fail(404, ERRORS.unknownLogin)
      const p = q.rename.get(name, who.id)!
      hub.renamed(p)
      return ok(p)
    }
    // A new profile picture (see src/lib/avatars.ts), or none when image is empty.
    if (action === 'avatar') {
      if (guesses.blocked(ip)) return tooMany
      const who = whoIs(tokenIn(b), ip)
      if (!who) return fail(404, ERRORS.unknownLogin)
      // None when the body (or image) is empty.
      const given = avatarBytes ? avatarBytes.length > 0 : !!b.image
      const picture = avatarBytes ? avatarOf(String(req.headers['content-type'] || ''), avatarBytes) : avatarOfDataUrl(b.image)
      if (given && !picture) return fail(400, 'that picture is not a JPEG, PNG or WebP of at most 256 KB')
      const p = q.setAvatar.get(picture?.bytes ?? null, picture?.type ?? null, picture ? Date.now() : 0, who.id)!
      hub.renamed(p)
      return ok(p)
    }
  }

  // GET /api/players/:id/avatar: their profile picture. Its address changes with it (?v=), so it's
  // cached for good.
  function avatar(id: string): Reply {
    const row = q.avatar.get(id)
    if (!row?.avatar || !row.avatar_type) return
    // The stored bytes as they are, not copied.
    return { file: Buffer.from(row.avatar.buffer, row.avatar.byteOffset, row.avatar.byteLength), type: row.avatar_type }
  }

  return { whoIs, asking, byId, route, avatar }
}

export type Players = ReturnType<typeof createPlayers>
