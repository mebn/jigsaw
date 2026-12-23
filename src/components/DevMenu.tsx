import { useEffect, useRef } from 'react'
import { previewChords } from '../lib/sound.ts'
import { useApp } from '../lib/app.ts'
import type { RoomDetails } from '../../shared/protocol.ts'

// Two local sample joins, including on an empty or finished table.
export function previewRecap(room: RoomDetails): RoomDetails {
  const { cols, rows } = room
  const newPieces: [number, string][] = []
  const pieces = room.pieces.slice()
  for (const [k, f] of [0.25, 0.75].entries()) {
    const x = Math.floor(cols * f)
    const y = Math.floor(rows * f)
    for (let r = Math.max(0, y - 1); r <= Math.min(y + k, rows - 1); r++) {
      for (let c = Math.max(0, x - 1); c <= Math.min(x + 1, cols - 1); c++) {
        const i = r * cols + c
        pieces[i] = { ...pieces[i], g: k }
        newPieces.push([i, `preview-${k}`])
      }
    }
  }
  return { ...room, pieces, newPieces }
}

// Shortcuts for testing, under the top middle toolbar. Only in development (npm run dev), and only
// while turned on with Dev menu in the settings.
interface DevMenuProps {
  onConnect: () => void
  onRestart: () => void
  onSolve: () => void
  onCelebrate: () => void
  onRecap: () => void
}

export default function DevMenu({ onConnect, onRestart, onSolve, onCelebrate, onRecap }: DevMenuProps) {
  const { sound, awayRecap } = useApp()
  const cancel = useRef<(() => void) | null>(null)
  useEffect(() => () => cancel.current?.(), [sound])
  return (
    <div className="float dev-menu" aria-label="Dev menu">
      <span className="dev-label">Dev</span>
      <button className="dev-btn" onClick={onConnect} title="Join two random neighbouring pieces">
        Connect two
      </button>
      <button className="dev-btn" onClick={onRestart} title="Break every piece apart and lay them out again">
        Restart
      </button>
      <button className="dev-btn" onClick={onSolve} title="Put every piece in place">
        Solve
      </button>
      <button className="dev-btn" onClick={onCelebrate} title="Play the finished jigsaw celebration again">
        Celebrate
      </button>
      <button className="dev-btn" disabled={!sound} title={sound ? 'Play the connection combo' : 'Enable Sounds in Settings'}
        onClick={() => {
          cancel.current?.()
          cancel.current = previewChords()
        }}>
        Preview chords
      </button>
      <button className="dev-btn" onClick={onRecap} disabled={!awayRecap}
        title={awayRecap ? 'Preview While you were away' : 'Enable While you were away in Settings'}>
        Preview recap
      </button>
    </div>
  )
}
