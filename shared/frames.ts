import type { Snapshot } from './protocol.ts'

// Keep the same evenly spaced frames, including both endpoints, before
// encoding the bitsets on the server or expanding them into lists on the page.
const MAX_FRAMES = 140
export function sampleSnapshots<T>(list: T[]): T[] {
  if (list.length <= MAX_FRAMES) return list
  return Array.from({ length: MAX_FRAMES }, (_, k) => list[Math.round((k * (list.length - 1)) / (MAX_FRAMES - 1))])
}

function decodeCells({ pieces }: Pick<Snapshot, 'pieces'>) {
  const bytes = atob(pieces)
  const cells: number[] = []
  for (let i = 0; i < bytes.length; i++) {
    const bits = bytes.charCodeAt(i)
    for (let j = 0; j < 8; j++) if (bits & (1 << j)) cells.push(i * 8 + j)
  }
  return cells
}

// Older rooms can start with one long piece spanning several cells. Find the
// first actual connection before sampling, even on a server that sends all frames.
export function framesFor(snapshots: Pick<Snapshot, 'pieces'>[], unit: Int32Array | null): number[][] {
  for (let i = 0; i < snapshots.length; i++) {
    const first = decodeCells(snapshots[i])
    if (first.length < 2 || (unit && first.every((j) => unit[j] === unit[first[0]]))) continue
    const frames = sampleSnapshots(i ? snapshots.slice(i) : snapshots)
    return frames.map((frame, k) => k === 0 ? first : decodeCells(frame))
  }
  return []
}
