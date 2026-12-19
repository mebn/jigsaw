// The cells next to cell i in a grid of cols by rows: left, right, above and below, those there are.
export function neighbours(i: number, cols: number, rows: number) {
  const c = i % cols
  const out: number[] = []
  if (c > 0) out.push(i - 1)
  if (c < cols - 1) out.push(i + 1)
  if (i >= cols) out.push(i - cols)
  if (i < (rows - 1) * cols) out.push(i + cols)
  return out
}
