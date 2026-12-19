import { useEffect, useState } from 'react'
import { Close } from './icons.tsx'
import { overlays } from '../lib/overlays.ts'

// Only count time the prompt is actually available to the player.
export default function AwayButton({ open, dismiss }: { open: () => void; dismiss: () => void }) {
  const [paused, setPaused] = useState(() => document.hidden || overlays.modalOpen())
  useEffect(() => {
    const check = () => setPaused(document.hidden || overlays.modalOpen())
    const unwatch = overlays.watch(check)
    document.addEventListener('visibilitychange', check)
    check()
    return () => {
      unwatch()
      document.removeEventListener('visibilitychange', check)
    }
  }, [])
  return (
    <div className="away-prompt">
      <span className="away-time" aria-hidden="true" data-paused={paused} onAnimationEnd={dismiss} />
      <button className="icon-btn away-open" onClick={open}>While you were away</button>
      <button className="icon-btn away-dismiss" aria-label="Dismiss recap" onClick={dismiss}>
        <Close />
      </button>
    </div>
  )
}
