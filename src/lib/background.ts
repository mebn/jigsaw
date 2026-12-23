import { store } from './storage.ts'
import type { Backgrounds, Theme } from './app.ts'

// The table's usual background in each theme: --canvas in styles.css.
export const BACKGROUNDS: Record<Theme, string> = { light: '#f0f0f0', dark: '#131313' }
// Some to start from in the picker, the usual one first.
export const PRESETS: Record<Theme, string[]> = {
  light: [BACKGROUNDS.light, '#ffffff', '#f3ece0', '#dfe9df', '#dce6f2', '#f1e0e4'],
  dark: [BACKGROUNDS.dark, '#000000', '#241d16', '#14231b', '#141d2e', '#261726'],
}

const key = (theme: Theme) => `background:${theme}`
const read = (theme: Theme) => {
  const v = store.get(key(theme))
  return v && /^#[0-9a-f]{6}$/i.test(v) ? v : null
}
export const readBackgrounds = (): Backgrounds => ({ light: read('light'), dark: read('dark') })
export const saveBackground = (theme: Theme, color: string | null) => store.set(key(theme), color)

// Whether a colour (#rrggbb) is dark enough for light things to show on it better than dark ones.
export function isDark(color: string) {
  const [r, g, b] = [1, 3, 5].map((k) => parseInt(color.slice(k, k + 2), 16))
  return r * 0.299 + g * 0.587 + b * 0.114 < 140
}

// Puts the player's background (null: the usual one) on the page. The dots on it stay visible on any
// colour, and one that goes against the theme gets solid toolbars (see data-table in styles.css).
export function applyBackground(theme: Theme, color: string | null) {
  const root = document.documentElement
  const put = (name: string, value: string | null) => (value ? root.style.setProperty(name, value) : root.style.removeProperty(name))
  put('--canvas', color)
  put('--dot', color && (isDark(color) ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.13)'))
  if (color && isDark(color) !== (theme === 'dark')) root.dataset.table = 'contrast'
  else delete root.dataset.table
}
