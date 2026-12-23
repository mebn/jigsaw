import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import TextField from './TextField.tsx'
import { fromHsv, toHsv } from '../lib/hsv.ts'
import type { Hsv } from '../lib/hsv.ts'

interface ColorPickerProps {
  // #rrggbb
  value: string
  onChange: (color: string) => void
  // What the colour is for, said before each control.
  label: string
  presets: string[]
}

const clamp = (v: number) => Math.min(1, Math.max(0, v))
const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i

// Picks a colour: a square of its shades (paler to the left, darker down), a slider for the hue, the
// colour's hex code and a few ready-made ones.
export default function ColorPicker({ value, onChange, label, presets }: ColorPickerProps) {
  // Kept as hue, saturation and value, as greys and black in hex have lost their hue.
  const [hsv, setHsv] = useState<Hsv>(() => toHsv(value))
  const [text, setText] = useState(value)
  const sent = useRef(value)
  useEffect(() => {
    // Changed from outside, such as by a reset.
    if (value === sent.current) return
    sent.current = value
    setHsv(toHsv(value))
    setText(value)
  }, [value])

  const send = (color: string) => {
    sent.current = color
    onChange(color)
  }
  const set = (next: Hsv) => {
    const color = fromHsv(next)
    setHsv(next)
    setText(color)
    send(color)
  }
  const type = (v: string) => {
    setText(v)
    const m = HEX.exec(v.trim())
    if (!m) return
    const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]
    const color = `#${hex.toLowerCase()}`
    setHsv(toHsv(color))
    send(color)
  }

  const pick = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    set({ ...hsv, s: clamp((e.clientX - r.left) / r.width), v: 1 - clamp((e.clientY - r.top) / r.height) })
  }
  const nudge = (e: ReactKeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.01
    const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key]
    if (!by) return
    e.preventDefault()
    set({ ...hsv, s: clamp(hsv.s + by[0]), v: clamp(hsv.v + by[1]) })
  }

  const style = { '--hue': hsv.h, '--color': value, '--x': `${hsv.s * 100}%`, '--y': `${(1 - hsv.v) * 100}%` } as CSSProperties
  return (
    <div className="color-picker" style={style}>
      <div
        className="color-shades"
        role="slider"
        tabIndex={0}
        aria-label={`${label}: shade`}
        aria-valuenow={Math.round(hsv.v * 100)}
        aria-valuetext={`${Math.round(hsv.s * 100)}% saturation, ${Math.round(hsv.v * 100)}% brightness`}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          pick(e)
        }}
        onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && pick(e)}
        onKeyDown={nudge}
      >
        <span className="color-spot" />
      </div>
      <input
        className="color-hue"
        type="range"
        min={0}
        max={359}
        value={Math.round(hsv.h)}
        aria-label={`${label}: hue`}
        onChange={(e) => set({ ...hsv, h: +e.target.value })}
      />
      <div className="color-row">
        <div className="color-presets">
          {presets.map((p) => (
            <button
              key={p}
              className={p === value ? 'on' : undefined}
              style={{ background: p }}
              aria-label={`${label}: ${p}`}
              aria-pressed={p === value}
              onClick={() => type(p)}
            />
          ))}
        </div>
        <TextField
          compact
          className="color-hex"
          value={text}
          bad={!HEX.test(text.trim())}
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          aria-label={`${label}: hex code`}
          onChange={(e) => type(e.target.value)}
          onBlur={() => setText(value)}
        />
      </div>
    </div>
  )
}
