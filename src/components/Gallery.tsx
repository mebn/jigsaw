import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import type { RoomSummary } from '../../shared/protocol.ts'
import { infoLines } from './Card.tsx'

// Fetches the jigsaw page's code ahead (App.tsx loads it lazily), so a jigsaw opened from here
// doesn't wait for it: once the page is idle, or as soon as the pointer is over a jigsaw.
let roomCode: Promise<unknown> | null = null
export const preloadRoom = () => {
  roomCode ??= import('../pages/Room.tsx').catch(() => {
    roomCode = null
  })
}

// Caption measurements in CSS pixels, matching .gallery .art-info.
const CAPTION_TOP = 12
const CAPTION_LINE = 17
const HEADING = 38

// Plain clicks open in place; modified clicks still open the jigsaw in a new tab or window.
export const plainClick = (e: MouseEvent) => !(e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)

export interface Placed {
  r: RoomSummary
  x: number
  y: number
  w: number
  h: number
  // The caption measured for this column.
  lines: ReturnType<typeof infoLines>
}

// How tall a jigsaw's picture is in a column col wide: as its shape, within reason.
const tallness = (r: RoomSummary, col: number) => col * Math.min(1.5, Math.max(0.55, r.height / (r.width || 1)))

// A section of the gallery: its heading, how many jigsaws it has in all (n), and the ones shown.
export interface Section {
  title: string
  n: number
  rooms: RoomSummary[]
}

// A section's heading on the canvas: where it starts, and what it says.
interface Label {
  x: number
  y: number
  title: string
  n: number
}

// Start level, then stagger alternate columns in the next section. New tiles
// go in the shortest column, so the layout stays put as more pages arrive.
// Smaller collections stay centred without stretching a single picture across the page.
function layout(sections: Section[], width: number) {
  if (!width) return { placed: [], labels: [], height: 0 }
  const small = width < 600
  const gap = small ? 20 : Math.round(Math.max(32, Math.min(48, width * 0.04)))
  const fit = small ? (width < 310 ? 1 : 2) : Math.floor((width + gap) / (272 + gap))
  const rowGap = gap + 6
  const labels: Label[] = []
  const placed: Placed[] = []
  // Where the next section starts.
  let bottom = 0
  sections.forEach((s, k) => {
    const n = s.rooms.length
    const top = k ? bottom + (small ? 40 : 60) : 0
    const cols = Math.min(fit, n)
    const col = Math.min(336, Math.floor((width - (cols - 1) * gap) / cols))
    const step = col + gap
    const left = Math.floor((width - cols * step + gap) / 2)
    labels.push({ x: left, y: top, title: s.title, n: s.n })
    const stagger = Math.round(step * (small ? 0.22 : 0.32))
    const heights = Array.from({ length: cols }, (_, c) => top + HEADING + (k && c % 2 ? stagger : 0))
    s.rooms.forEach((r, j) => {
      const c = j < heights.length ? j : heights.indexOf(Math.min(...heights))
      const h = tallness(r, col)
      const lines = infoLines(r, col)
      const cap = CAPTION_TOP + lines.length * CAPTION_LINE
      placed.push({ r, x: left + c * step, y: heights[c], w: col, h, lines })
      heights[c] += h + cap + rowGap
    })
    bottom = Math.max(top + HEADING, ...heights) - rowGap
  })
  return { placed, labels, height: bottom }
}

// Remember the last gallery position while a jigsaw is open. Changing tabs or
// sort order starts at the top. No scroll or pointer events are intercepted.
let lastScroll = { key: '', top: 0 }

export const Canvas = memo(function Canvas({
  sections,
  start,
  render,
  onNearEnd,
}: {
  sections: Section[]
  start: string
  render: (p: Placed) => ReactNode
  onNearEnd?: () => void
}) {
  const field = useRef<HTMLDivElement>(null)
  const end = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const { placed, labels, height } = useMemo(() => layout(sections, width), [sections, width])

  useLayoutEffect(() => {
    const el = field.current!
    const measure = () => setWidth(el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Let the browser handle all scrolling. Only mouse movement shifts the
  // pictures, with a different depth for each and a soft return on exit.
  useEffect(() => {
    const fieldEl = field.current!
    const gallery = fieldEl.parentElement!
    let frame = 0
    const drift = (x: number, y: number) => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        fieldEl.style.setProperty('--drift-x', `${x}px`)
        fieldEl.style.setProperty('--drift-y', `${y}px`)
      })
    }
    const move = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') drift(5 - 10 * e.clientX / window.innerWidth, 5 - 10 * e.clientY / window.innerHeight)
    }
    const reset = () => drift(0, 0)
    gallery.addEventListener('pointermove', move)
    gallery.addEventListener('pointerleave', reset)
    return () => {
      cancelAnimationFrame(frame)
      gallery.removeEventListener('pointermove', move)
      gallery.removeEventListener('pointerleave', reset)
    }
  }, [])

  const restore = useRef(0)
  useLayoutEffect(() => {
    const gallery = field.current!.parentElement!
    restore.current = lastScroll.key === start ? lastScroll.top : 0
    gallery.scrollTop = 0
    return () => {
      lastScroll = { key: start, top: restore.current || gallery.scrollTop }
    }
  }, [start])

  useLayoutEffect(() => {
    if (!width || !restore.current) return
    const gallery = field.current!.parentElement!
    gallery.scrollTop = restore.current
    if (gallery.scrollTop >= restore.current - 1) restore.current = 0
  }, [height, width, start])

  // Ask for another page a screen ahead, including when a short first list
  // leaves space for the next section without scrolling at all.
  useEffect(() => {
    if (!width || !onNearEnd) return
    const root = field.current!.parentElement!
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) onNearEnd()
    }, { root, rootMargin: '100% 0px' })
    observer.observe(end.current!)
    return () => observer.disconnect()
  }, [width, onNearEnd])

  return (
    <div ref={field} className="canvas" style={{ height }} onPointerOver={preloadRoom} onPointerDown={preloadRoom}>
      {placed.map((p, i) => (
        <div
          key={p.r.id}
          className="cell gallery-piece"
          style={{ left: p.x, top: p.y, width: p.w, '--depth': 0.35 + ((i * 7) % 10) / 10 } as CSSProperties}
        >
          {render(p)}
        </div>
      ))}
      {labels.map((hd) => (
        <div key={hd.title} className="cell canvas-heading" style={{ left: hd.x, top: hd.y }}>
          {hd.title}
          <span className="n">{hd.n}</span>
        </div>
      ))}
      <div ref={end} className="gallery-end" />
    </div>
  )
})
