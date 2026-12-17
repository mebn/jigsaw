import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useDialog } from '../lib/overlays.ts'
import { PODIUM_ORDER } from '../lib/share.ts'
import { calmMotion } from '../lib/motion.ts'
import { formatTime } from '../lib/format.ts'
import { Clock, Piece, Share } from './icons.tsx'
import type { RankedPlayer } from './Players.tsx'

// How far the podium turns towards the pointer at most, in degrees.
const TILT = 16

// The top three players of a finished jigsaw, as a sticker: no dialog box, no dimmed background.
// Clicking anywhere or Escape puts it away; the button under it opens sharing (onShare). It turns a
// little towards the pointer.
interface PodiumProps {
  ranked: RankedPlayer[]
  closing: boolean
  onClose: () => void
  onShare?: () => void
}

export default function Podium({ ranked, closing, onClose, onShare }: PodiumProps) {
  const box = useRef<HTMLDivElement>(null)
  const stands = useRef<HTMLDivElement>(null)

  const { ref } = useDialog(!closing, onClose)

  useEffect(() => {
    if (calmMotion()) return
    const move = (e: PointerEvent) => {
      const el = stands.current
      if (!el || !box.current) return
      // Measured on the box around it, which doesn't turn: the stands' own box changes as they
      // turn, which would change how far they turn, and they would shake.
      const b = box.current.getBoundingClientRect()
      // Where the pointer is from the podium's centre, as a share of a third of the window: -1 to 1,
      // so it turns all the way well before the pointer reaches the edge.
      const dx = Math.max(-1, Math.min(1, (e.clientX - (b.left + b.width / 2)) / (window.innerWidth / 3)))
      const dy = Math.max(-1, Math.min(1, (e.clientY - (b.top + b.height / 2)) / (window.innerHeight / 3)))
      el.style.transform = `perspective(700px) rotateX(${(-dy * TILT).toFixed(2)}deg) rotateY(${(dx * TILT).toFixed(2)}deg)`
    }
    window.addEventListener('pointermove', move)
    return () => window.removeEventListener('pointermove', move)
  }, [])

  const top = ranked.slice(0, 3)
  return createPortal(
    <div ref={ref} tabIndex={-1} inert={closing} className={`modal-bg podium-bg${closing ? ' closing' : ''}`} onPointerDown={onClose}>
      <div className="podium" role="dialog" aria-modal="true" aria-label="Podium" ref={box}>
        <div className="podium-stands" ref={stands}>
          {PODIUM_ORDER.filter((place) => top[place]).map((place) => {
            const p = top[place]
            return (
              <div key={p.id} className={`stand place-${place + 1}`}>
                <span className="stand-name" title={p.name}>
                  {p.name}
                </span>
                <div className="stand-block">
                  <span className="stand-rank">{place + 1}</span>
                  <span className="stand-stat" title="Connections made">
                    <Piece />
                    {p.connections}
                  </span>
                  <span className="stand-stat" title="Time spent">
                    <Clock />
                    {formatTime(p.seconds)}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
        {onShare && (
          <button className="podium-share" onPointerDown={(e) => e.stopPropagation()} onClick={onShare}>
            <Share />
            Share
          </button>
        )}
      </div>
    </div>,
    document.body,
  )
}
