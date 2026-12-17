import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDialog } from '../lib/overlays.ts'

// The app's own confirmation dialog, used instead of the browser's confirm().
interface ConfirmProps {
  title: string
  text?: ReactNode
  children?: ReactNode
  action: ReactNode
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export default function Confirm({ title, text, children, action, danger = false, onConfirm, onCancel }: ConfirmProps) {
  const { ref } = useDialog(true, onCancel)

  return createPortal(
    <div ref={ref} tabIndex={-1} className="modal-bg" onPointerDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-label={title}>
        <h1>{title}</h1>
        {text && <p className="modal-text">{text}</p>}
        {children}
        <div className="row modal-actions">
          <button className="secondary" autoFocus={danger} onClick={onCancel}>
            Cancel
          </button>
          <button className={`primary${danger ? ' danger' : ''}`} autoFocus={!danger} onClick={onConfirm}>
            {action}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
