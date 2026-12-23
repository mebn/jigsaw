import { useLayoutEffect, useMemo, useRef } from 'react'
import type { RoomDetails } from '../../shared/protocol.ts'
import type { Engine } from '../lib/engine.ts'
import { longPaths, outlinePath } from '../lib/geometry.ts'
import { cursorColor } from '../lib/colors.ts'
import { layoutSections } from '../lib/sections.ts'
import PictureMap from './PictureMap.tsx'

interface Props {
  room: RoomDetails
  engine: Engine
  preview: boolean
  onClose: () => void
}

export default function AwaySections({ room, engine, preview, onClose }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const { geo, image } = engine
  const { positions, highlights, count, size } = useMemo(() => layoutSections(room, geo, window.innerHeight > window.innerWidth), [room, geo])
  useLayoutEffect(() => {
    const canvas = ref.current!
    const scale = Math.min(4096 / Math.max(size.w, size.h), 512 / geo.S)
    canvas.width = Math.ceil(size.w * scale)
    canvas.height = Math.ceil(size.h * scale)
    const ctx = canvas.getContext('2d')!
    ctx.lineJoin = 'round'
    ctx.lineWidth = geo.S * 0.022
    for (const { i, x, y } of positions) {
      const piece = geo.pieces[i]
      ctx.setTransform(scale, 0, 0, scale, x * scale, y * scale)
      const long = longPaths(piece, 1 / scale)
      ctx.save()
      ctx.clip(outlinePath(long?.pts ?? piece.outline))
      ctx.drawImage(image, -piece.cx, -piece.cy, room.width, room.height)
      ctx.restore()
      ctx.strokeStyle = cursorColor(highlights.get(i)!)
      const { sides, outline, inner } = piece
      ctx.beginPath()
      for (let side = 0; side < 4; side++) {
        if (inner?.[side]) continue
        const start = sides[side] * 2
        ctx.moveTo(outline[start], outline[start + 1])
        for (let j = start + 2; j <= sides[side + 1] * 2; j += 2) ctx.lineTo(outline[j], outline[j + 1])
      }
      ctx.stroke()
    }
  }, [geo, image, room, positions, highlights, size])
  const close = () => {
    if (!preview) engine.showConnections(highlights)
    onClose()
  }
  const content = <canvas ref={ref} className="away-sections" aria-label="Newly connected sections" />
  return <PictureMap roomId={room.id} recap={{ size, content, count }} onClose={close} />
}
