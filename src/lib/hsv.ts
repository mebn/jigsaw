// A colour as hue (0 to 360), saturation and value (0 to 1), as the colour picker works with it.
export interface Hsv {
  h: number
  s: number
  v: number
}

// From #rrggbb.
export function toHsv(color: string): Hsv {
  const [r, g, b] = [1, 3, 5].map((k) => parseInt(color.slice(k, k + 2), 16) / 255)
  const v = Math.max(r, g, b)
  const d = v - Math.min(r, g, b)
  if (!d) return { h: 0, s: 0, v }
  const h = v === r ? ((g - b) / d + 6) % 6 : v === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: h * 60, s: d / v, v }
}

export function fromHsv({ h, s, v }: Hsv): string {
  const at = (n: number) => {
    const k = (n + h / 60) % 6
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, '0')
  }
  return `#${at(5)}${at(3)}${at(1)}`
}
