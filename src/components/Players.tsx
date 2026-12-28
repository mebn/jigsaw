import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useAvatar } from '../lib/avatars.ts'
import type { CSSProperties, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../lib/app.ts'
import { cursorColor } from '../lib/colors.ts'
import { formatTime, plural, timeAgo } from '../lib/format.ts'
import { useLinger } from '../lib/linger.ts'
import { Clock, Crown, Piece, User } from './icons.tsx'
import PlayerDialog from './PlayerDialog.tsx'
import Settings from './Settings.tsx'
import type { OpenSettings } from './Settings.tsx'
import type { LiveTimes, Times } from '../lib/times.ts'

// At most this many circles in the header, besides your own; everyone is in the menu under it.
const SHOWN = 4
// How long the pointer rests on a circle before its card shows (ms).
const HOVER_MS = 250
const NONE: Record<string, number> = {}

// A player with what they've done in this jigsaw.
export interface RankedPlayer {
  id: string
  name: string
  connections: number
  seconds: number
}

// How many connections a player made (one for every join of two pieces or groups), by player id.
export type Stats = Map<string, number>

export type NameOf = (id: string | null | undefined) => string

interface RankInput {
  stats: Stats
  times: Times
  nameOf: NameOf
}

// Everyone who has done something in this jigsaw, most connections first, then most time.
// Players are kept apart by id, since two of them can share a name.
export function rankPlayers({ stats, times, nameOf }: RankInput) {
  const map = new Map<string, RankedPlayer>()
  const get = (id: string) => {
    if (!map.has(id)) map.set(id, { id, name: nameOf(id), connections: 0, seconds: 0 })
    return map.get(id)!
  }
  for (const [id, n] of stats) if (n > 0) get(id).connections = n
  for (const [id, seconds] of Object.entries(times)) if (seconds > 0) get(id).seconds = seconds

  return [...map.values()].sort(
    (a, b) =>
      b.connections - a.connections ||
      b.seconds - a.seconds ||
      a.name.localeCompare(b.name),
  )
}


// A player's circle: their profile picture, or the first two letters of their name on their cursor colour, ringed while
// they're here. With you, it carries a You tag.
interface DotProps {
  p: { id: string; name: string }
  here: boolean
  big?: boolean
  you?: boolean
}

export function Dot({ p, here, big = false, you = false }: DotProps) {
  const avatar = useAvatar(p.id)
  return (
    <span
      className={`player-dot${here ? ' online' : ''}${big ? ' big' : ''}${you ? ' you' : ''}${avatar ? ' pic' : ''}`}
      style={{ '--c': cursorColor(p.id) } as CSSProperties}
      aria-hidden="true"
    >
      {avatar ? <img src={avatar} alt="" draggable={false} /> : [...p.name].slice(0, 2).join('')}
    </span>
  )
}

// The time the players ids spent together, counting up each second while they play (see useTimes).
export function LiveTime({ live, ids }: { live: LiveTimes; ids: string[] }) {
  return formatTime(useSyncExternalStore(live.subscribe, () => ids.reduce((t, id) => t + live.get(id), 0)))
}

// The time a player spent: counting up while they play, with live.
export function Spent({ p, live }: { p: RankedPlayer; live?: LiveTimes }) {
  return live ? <LiveTime live={live} ids={[p.id]} /> : formatTime(p.seconds)
}

// Where someone is: here now, or when they were last online (seen, ms), if known, as "20 minutes ago".
export function presence(here: boolean, seen: number | null | undefined) {
  if (here) return 'Here now'
  if (!seen) return 'Away'
  const t = timeAgo(seen)
  return t[0].toUpperCase() + t.slice(1)
}

// What shows while the pointer rests on a player: who they are and what they've done here. seen is
// when they were last here. With at ({ top, left }), it's placed there in the window, beside a row
// of the players list.
interface HoverCardProps {
  p: RankedPlayer
  here: boolean
  seen: number | undefined
  owner: string | null | undefined
  me: string | null | undefined
  live?: LiveTimes
  at?: { top: number; right: number }
}

function HoverCard({ p, here, seen, owner, me, live, at }: HoverCardProps) {
  const card = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = card.current
    if (!at || !el) return
    el.style.top = `${Math.max(8, Math.min(at.top, window.innerHeight - el.offsetHeight - 8))}px`
  }, [at, owner, p])
  return (
    <div ref={card} className={`player-card${at ? ' side' : ''}`} role="tooltip" style={at}>
      <div className="player-card-head">
        <Dot p={p} here={here} />
        <div>
          <div className="player-card-name">
            {p.name}
            {p.id === me && <span className="you-label"> (you)</span>}
          </div>
          <div className="player-card-sub">
            <span className={`presence${here ? ' here' : ''}`} />
            {presence(here, seen)}
          </div>
        </div>
      </div>
      {p.id === owner && (
        <div className="player-card-row owner">
          <Crown />
          Made this jigsaw
        </div>
      )}
      <div className="player-card-row">
        <Piece />
        {plural(p.connections, 'connection')} made
      </div>
      <div className="player-card-row">
        <Clock />
        <Spent p={p} live={live} /> spent
      </div>
    </div>
  )
}

// Everyone in the jigsaw, here now and away, under the time they spent together. Resting on a row shows
// that player's card beside the list, and a click opens their window.
interface PlayersListProps {
  here: RankedPlayer[]
  away: RankedPlayer[]
  live?: LiveTimes
  me: string | null | undefined
  owner: string | null | undefined
  seen: Record<string, number>
  onPick: (p: RankedPlayer) => void
}

function PlayersList({ here, away, live, me, owner, seen, onPick }: PlayersListProps) {
  const list = [...here, ...away]
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  // The card is placed in the window, since the list scrolls: to the left of it, level with the row.
  const [hover, setHover] = useState<{ id: string; at: { top: number; right: number } } | null>(null)
  const show = (p: RankedPlayer, row: HTMLElement) => {
    clearTimeout(timer.current)
    const r = row.getBoundingClientRect()
    const menu = row.closest('.players-menu')!.getBoundingClientRect()
    const at = { top: Math.max(8, r.top - 6), right: window.innerWidth - menu.left + 12 }
    if (hover) setHover({ id: p.id, at })
    else timer.current = setTimeout(() => setHover({ id: p.id, at }), HOVER_MS)
  }
  const hide = () => {
    clearTimeout(timer.current)
    setHover(null)
  }
  const hovered = hover && list.find((p) => p.id === hover.id)

  return (
    <>
      <p className="players-total" title="Time spent by all players together">
        <Clock />
        Total time{' '}
        {live ? <LiveTime live={live} ids={list.map((p) => p.id)} /> : formatTime(list.reduce((t, p) => t + p.seconds, 0))}
      </p>
      <div className="players-list" onScroll={hide}>
        {(
          [
            ['Here now', here, true],
            ['Away', away, false],
          ] as const
        ).map(
          ([title, group, isHere]) =>
            group.length > 0 && (
              <section key={title}>
                <h2 className="label">
                  {title}
                  <span className="n">{group.length}</span>
                </h2>
                {group.map((p) => (
                  <button
                    key={p.id}
                    className={`players-row${p.id === me ? ' me' : ''}`}
                    onClick={() => {
                      hide()
                      onPick(p)
                    }}
                    onPointerEnter={(e) => e.pointerType === 'mouse' && show(p, e.currentTarget)}
                    onPointerLeave={hide}
                    onFocus={(e) => e.target.matches(':focus-visible') && show(p, e.currentTarget)}
                    onBlur={hide}
                  >
                    <Dot p={p} here={isHere} />
                    <span className="pname">
                      {p.name}
                      {p.id === me && <span className="you-label"> you</span>}
                      {p.id === owner && (
                        <span className="powner">
                          <Crown />
                        </span>
                      )}
                    </span>
                    <span className="pstat">
                      <Piece />
                      {p.connections}
                    </span>
                    <span className="pstat ptime">
                      <Clock />
                      <Spent p={p} live={live} />
                    </span>
                  </button>
                ))}
              </section>
            ),
        )}
      </div>
      {hover &&
        hovered &&
        // On the page itself, since the menu would cut it off.
        createPortal(
          <HoverCard p={hovered} here={here.includes(hovered)} seen={seen[hovered.id]} owner={owner} me={me} live={live} at={hover.at} />,
          document.body,
        )}
    </>
  )
}

// The players in the header: the others here now as circles, by rank, then your own circle. It opens a menu
// with your account, the settings and everyone in the jigsaw (see Settings). A circle or a name opens that
// player's window.
// owner is the id of the player who made the jigsaw, online a Set of the player ids here now.
// seen is when each player was last here (ms by id). Until the jigsaw is ready, only your own circle shows.
interface PlayersProps {
  ready: boolean
  stats: Stats
  times: Times
  // Everyone's time, counting up while they play (see useTimes): times only has it as last saved.
  live?: LiveTimes
  owner: string | null | undefined
  nameOf: NameOf
  online: Set<string>
  seen?: Record<string, number>
  privateRoom: boolean
  openSettings: RefObject<OpenSettings | null>
}

// Kept as it is while the room draws again for something else.
export default memo(function Players({ ready, stats, times, live, owner, nameOf, online, seen = NONE, privateRoom, openSettings }: PlayersProps) {
  const { player } = useApp()
  const me = player?.id
  const [hover, setHover] = useState<string | null>(null)
  const [profile, setProfile] = useState<RankedPlayer | null>(null)
  const [profileShown, profileClosing] = useLinger(profile)
  const closeProfile = useCallback(() => setProfile(null), [])
  // Your own window has a button to your account.
  const openAccount = useCallback(() => {
    setProfile(null)
    openSettings.current?.('account')
  }, [openSettings])
  const timer = useRef(0)
  const ranked = ready ? rankPlayers({ stats, times, nameOf }) : []
  if (ready) {
    for (const id of online) {
      if (!ranked.some((p) => p.id === id)) ranked.push({ id, name: nameOf(id), connections: 0, seconds: 0 })
    }
  }
  // You come first among those here.
  const here = ranked.filter((p) => online.has(p.id)).sort((a, b) => Number(b.id === me) - Number(a.id === me))
  const away = ranked.filter((p) => !online.has(p.id))
  const shown = here.filter((p) => p.id !== me).slice(0, SHOWN)

  useEffect(() => () => clearTimeout(timer.current), [])

  const show = (id: string, now = false) => {
    clearTimeout(timer.current)
    if (now) setHover(id)
    else timer.current = setTimeout(() => setHover(id), HOVER_MS)
  }
  const hide = () => {
    clearTimeout(timer.current)
    setHover(null)
  }
  const openProfile = (p: RankedPlayer) => {
    hide()
    setProfile(p)
  }
  // The window keeps up with the player's numbers here while it's open.
  const current = profileShown && (ranked.find((p) => p.id === profileShown.id) || profileShown)

  return (
    <>
      {shown.length > 0 && (
        <ul className="player-dots" aria-label="Other players here now">
          {shown.map((p) => (
            <li key={p.id}>
              <button
                className="player-btn"
                onClick={() => openProfile(p)}
                onPointerEnter={(e) => e.pointerType === 'mouse' && show(p.id)}
                onPointerLeave={hide}
                onFocus={(e) => e.target.matches(':focus-visible') && show(p.id, true)}
                onBlur={hide}
                aria-label={p.name}
              >
                <Dot p={p} here />
              </button>
              {hover === p.id && <HoverCard p={p} here seen={seen[p.id]} owner={owner} me={me} live={live} />}
            </li>
          ))}
        </ul>
      )}
      <Settings
        privateRoom={privateRoom}
        help
        icon={player ? <Dot p={player} here={online.has(player.id)} /> : <User />}
        buttonClass={player ? 'player-btn' : 'icon-btn more-btn'}
        label="Players and settings"
        openRef={openSettings}
      >
        {(close) =>
          ranked.length > 0 && (
            <PlayersList
              here={here}
              away={away}
              live={live}
              me={me}
              owner={owner}
              seen={seen}
              onPick={(p) => {
                close()
                openProfile(p)
              }}
            />
          )
        }
      </Settings>
      {current && (
        <PlayerDialog
          p={current}
          here={online.has(current.id)}
          owner={owner}
          me={me}
          live={live}
          seen={seen[current.id]}
          onAccount={openAccount}
          onClose={closeProfile}
          closing={profileClosing}
        />
      )}
    </>
  )
})
