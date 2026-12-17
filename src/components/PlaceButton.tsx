import { useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { onTable } from '../lib/overlays.ts'

// A toolbar button that makes something on the table: drag it onto the board to put it there, or
// click to put it in the middle. onPlace(clientX, clientY) gets null for the middle. ghost is the
// class of what follows the pointer while dragging.
interface PlaceButtonProps {
  onPlace: (clientX: number | null, clientY: number | null) => void
  ghost: string
  label?: string
  shortcut?: string
  title?: string
  children?: ReactNode
}

export default function PlaceButton({ onPlace, ghost, label, shortcut, title, children }: PlaceButtonProps) {
  const [at, setAt] = useState<[number, number] | null>(null)

  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)
  const down = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || drag.current) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
  }
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) d.moved = true
    if (d.moved) setAt([e.clientX, e.clientY])
  }
  const end = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    drag.current = null
    setAt(null)
    if (e.type !== 'pointerup') return
    if (!d.moved) return onPlace(null, null)
    if (onTable(e.clientX, e.clientY)) onPlace(e.clientX, e.clientY)
  }

  return (
    <>
      <button
        className="icon-btn place-btn"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onClick={(e) => e.detail === 0 && onPlace(null, null)}
        aria-label={label}
        aria-keyshortcuts={shortcut}
        data-tip={title}
        data-key={shortcut}
      >
        {children}
      </button>
      {at &&
        createPortal(<div className={ghost} style={{ transform: `translate(${at[0]}px, ${at[1]}px)` }} />, document.body)}
    </>
  )
}
