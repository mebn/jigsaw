import { newBuild } from './update.ts'
import { decode, encode } from '../../shared/wire.ts'
import type {
  ClientMessage,
  DeviceInfo,
  NewRoom,
  PlayerLogin,
  PlayerProfile,
  PlayerRef,
  RoomDetails,
  PlayerStats,
  RoomListKind,
  RoomPage,
  RoomSort,
  ServerMessage,
  ServerMessageOf,
  Snapshot,
} from '../../shared/protocol.ts'

// This page's id on room sockets: the server stamps it on what this page sends, so the page can tell
// its own messages from others'.
export const clientId = Math.random().toString(36).slice(2)

// An id for a new note, reply, image, tray or stroke: random enough that pages making them at the
// same time don't clash.
export const newId = () => Math.random().toString(36).slice(2, 10)

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE'
  body?: unknown
  // Asks as this player (their passphrase), for what only they may see.
  as?: string | null
}

// A body that's a picture (Blob) or a form with pictures in it (FormData) goes as it is, with the
// type the browser gives it; anything else as JSON.
async function request<T>(url: string, { method = 'GET', body, as }: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {}
  const raw = body instanceof Blob || body instanceof FormData
  if (body !== undefined && !raw) headers['Content-Type'] = 'application/json'
  if (as) headers['X-Passphrase'] = as
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) })
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText)
  return res.json()
}
const post = <T>(url: string, body: unknown) => request<T>(url, { method: 'POST', body })

// A picture given as a base64 data URL, as a Blob of its type, to send as the picture itself.
export function dataUrlBlob(url: string) {
  const type = /^data:([^;,]+)/.exec(url)?.[1] || 'application/octet-stream'
  const text = atob(url.slice(url.indexOf(',') + 1))
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return new Blob([bytes], { type })
}

// A new jigsaw's pictures: the picture itself, its thumbnail and its link preview picture.
export interface NewRoomPictures {
  image: Blob
  thumb: Blob
  preview?: Blob
}

// This browser, sent along when signing up or logging in.
async function device(): Promise<DeviceInfo> {
  let storage: DeviceInfo['storage'] = 'ok'
  try {
    localStorage.setItem('storageCheck', '1')
    localStorage.removeItem('storageCheck')
    if (await navigator.storage?.persisted?.()) storage = 'persisted'
  } catch {
    storage = 'blocked'
  }
  return { storage, screen: `${screen.width}x${screen.height}@${+devicePixelRatio.toFixed(2)}`, webgpu: 'gpu' in navigator }
}
const postWithDevice = async <T>(url: string, body: object) => post<T>(url, { ...body, device: await device() })

export const api = {
  signUp: (name: string) => postWithDevice<PlayerLogin>('/api/players', { name }),
  claim: (name: string) => postWithDevice<PlayerLogin>('/api/players/claim', { name }),
  login: (passphrase: string) => postWithDevice<PlayerLogin>('/api/players/login', { passphrase }),
  loginEmail: (email: string, password: string) => postWithDevice<PlayerLogin>('/api/players/email-login', { email, password }),
  useEmail: (passphrase: string, email: string, password: string) =>
    postWithDevice<PlayerLogin>('/api/players/email', { passphrase, email, password }),
  rename: (passphrase: string, name: string) => post<PlayerRef>('/api/players/rename', { passphrase, name }),
  // image: a data URL from avatarFromFile (see src/lib/avatars.ts), or null to take it away. Sent as
  // the picture itself (nothing, to take it away).
  setAvatar: (passphrase: string, image: string | null) =>
    request<PlayerRef>('/api/players/avatar', { method: 'POST', body: image ? dataUrlBlob(image) : undefined, as: passphrase }),
  feedback: (text: string, passphrase?: string | null, room?: string | null) => post<{ ok: true }>('/api/feedback', { text, passphrase, room }),
  lan: () => request<{ address: string | null }>('/api/lan'),
  // A page of one of the lists the jigsaws page shows, from start.
  list: (kind: RoomListKind, o: { sort?: RoomSort; start?: number }, passphrase?: string | null) => {
    const params = new URLSearchParams({ kind, start: String(o.start || 0) })
    if (o.sort) params.set('sort', o.sort)
    return request<RoomPage>(`/api/rooms/list?${params}`, { as: passphrase })
  },
  stats: (id: string) => request<PlayerStats>(`/api/players/${encodeURIComponent(id)}/stats`),
  room: (id: string, as?: string | null) => request<RoomDetails>(`/api/rooms/${id}`, { as }),
  player: (id: string, passphrase?: string | null) => request<PlayerProfile>(`/api/players/${encodeURIComponent(id)}`, { as: passphrase }),
  join: (id: string, passphrase: string) => post<{ ok: true }>(`/api/rooms/${id}/join`, { passphrase }),
  imageUrl: (id: string) => `/api/rooms/${id}/image`,
  snapshots: (id: string) => request<Snapshot[]>(`/api/rooms/${id}/snapshots?gif=1`),
  // The pictures go as files, the rest as JSON beside them, so a big picture isn't made into text.
  create: (room: NewRoom, pictures: NewRoomPictures) => {
    const form = new FormData()
    form.append('room', JSON.stringify(room))
    form.append('image', pictures.image)
    form.append('thumb', pictures.thumb)
    if (pictures.preview) form.append('preview', pictures.preview)
    return post<{ id: string }>('/api/rooms', form)
  },
  // A link preview picture for a jigsaw that has none yet (see src/lib/preview.ts); image: a JPEG data URL,
  // sent as the picture itself. Only taken from the jigsaw's maker (anyone logged in, for a jigsaw without one).
  preview: (id: string, passphrase: string, image: string) =>
    request<{ ok: true }>(`/api/rooms/${id}/preview`, { method: 'POST', body: dataUrlBlob(image), as: passphrase }),
  remove: (id: string, passphrase: string | undefined) => request<{ ok: true }>(`/api/rooms/${id}`, { method: 'DELETE', body: { passphrase } }),
  // Adds seconds to the time this player spent on a jigsaw. beacon: the page is going away, so it's
  // sent in a way that outlives it.
  time: (id: string, passphrase: string, seconds: number, beacon = false) => {
    const body = JSON.stringify({ client: clientId, passphrase, seconds })
    if (beacon && navigator.sendBeacon?.(`/api/rooms/${id}/time`, body)) return true
    return fetch(`/api/rooms/${id}/time`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(
      () => {},
    )
  },
}

type Listener<T extends ServerMessage['type']> = (msg: ServerMessageOf<T>) => void

// A room's live channel, from openRoomSocket(). Reconnects on its own; changes sent while it's
// disconnected are queued and sent once it's back, except those that only matter while fresh.
export interface RoomSocket {
  send: (msg: ClientMessage) => void
  // Calls fn with every message of this type from another page; returns a function that stops it.
  on: <T extends ServerMessage['type']>(type: T, fn: Listener<T>) => () => void
  // Tells the room who is logged in now, after a login or logout (each connect does it anyway).
  hello: () => void
  // Resume queued changes once the table, notes and clocks have loaded this snapshot.
  resume: (room: RoomDetails) => void
  close: () => void
}

const transient = (msg: ClientMessage) =>
  ('live' in msg && msg.live) || ['live', 'grab', 'sway', 'cursor', 'clock', 'marks', 'ink', 'react'].includes(msg.type)

// Subscribe before fetching the table. Changes arriving while the HTTP response, picture
// or renderer is loading are replayed after all listeners have mounted.
export function openRoomSocket(id: string, passphrase: () => string | null, onRoom: (room: RoomDetails) => void, includeRecap: boolean): RoomSocket {
  let ws: WebSocket | null = null
  let dead = false
  let retry = 0
  let timer = 0
  let refreshTimer = 0
  let generation = 0
  let writes = 0
  let waiting: RoomDetails | null = null
  let paused = true
  const incoming: ServerMessage[] = []
  const queue: { msg: ClientMessage; as: string | null }[] = []
  const listeners = new Map<string, Set<(msg: ServerMessage) => void>>()
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const dispatch = (msg: ServerMessage) => {
    for (const fn of listeners.get(msg.type) || []) fn(msg)
  }
  const put = (msg: ClientMessage) => {
    try {
      ws!.send(encode(msg))
    } catch (e) {
      console.error(e)
    }
  }
  let loggedIn: string | null | undefined
  const hello = (as = passphrase()) => {
    if (ws?.readyState === WebSocket.OPEN && loggedIn !== as) {
      put({ type: 'hello', passphrase: as })
      loggedIn = as
    }
  }

  const refresh = async () => {
    const n = ++generation
    const before = writes
    // A retry gets a new snapshot including everything before this request.
    // Drop the older backlog so it cannot overwrite newer local changes.
    incoming.length = 0
    // Only the opening snapshot needs a personalised recap. Reconnecting
    // to the same table doesn't count as a new visit.
    const room = await api.room(id, includeRecap ? passphrase() : null).catch(() => null)
    if (dead || n !== generation) return
    if (!room) {
      // A deleted room is reported by the socket. Retry temporary HTTP failures.
      refreshTimer = setTimeout(refresh, 1500)
      return
    }
    // A local edit made while fetching isn't echoed to us. Don't roll it back.
    if (before !== writes) return void refresh()
    waiting = room
    includeRecap = false
    onRoom(room)
  }
  const open = () => {
    ws = new WebSocket(`${proto}//${location.host}/api/ws?room=${encodeURIComponent(id)}&client=${clientId}`)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      if (dead) return
      retry = 0
      clearTimeout(refreshTimer)
      loggedIn = undefined
      paused = true
      waiting = null
      incoming.length = 0
      for (const { msg, as } of queue.splice(0)) {
        hello(as)
        put(msg)
      }
      hello()
      void refresh()
    }
    ws.onmessage = (e: MessageEvent<ArrayBuffer | string>) => {
      if (dead || typeof e.data === 'string') return
      const msg = decode(new Uint8Array(e.data)) as ServerMessage | null
      if (!msg || msg.client === clientId) return
      if (msg.type === 'build') newBuild(msg.build)
      else if (msg.type === 'deleted') {
        dead = true
        clearTimeout(timer)
        clearTimeout(refreshTimer)
        dispatch(msg)
        ws?.close()
      } else if (paused) incoming.push(msg)
      else dispatch(msg)
    }
    ws.onclose = () => {
      if (dead) return
      clearTimeout(timer)
      timer = setTimeout(open, Math.min(5000, 300 * 2 ** retry++))
    }
  }
  // Still allow the table to load if the socket is slow or unavailable.
  refreshTimer = setTimeout(refresh, 1000)
  open()
  return {
    hello,
    resume: (room) => {
      if (dead || room !== waiting) return
      waiting = null
      paused = false
      for (const msg of incoming.splice(0)) dispatch(msg)
    },
    send: (msg) => {
      if (dead) return
      if (!transient(msg)) writes++
      if (ws?.readyState === WebSocket.OPEN) {
        hello()
        put(msg)
      } else if (!transient(msg)) queue.push({ msg: structuredClone(msg), as: passphrase() })
    },
    on: (type, fn) => {
      const set = listeners.get(type) || new Set()
      listeners.set(type, set)
      const f = fn as (msg: ServerMessage) => void
      set.add(f)
      return () => set.delete(f)
    },
    close: () => {
      dead = true
      clearTimeout(timer)
      clearTimeout(refreshTimer)
      ws?.close()
      listeners.clear()
      incoming.length = queue.length = 0
    },
  }
}
