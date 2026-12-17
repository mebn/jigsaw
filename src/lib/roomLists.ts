import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from './api.ts'
import type { RoomListKind, RoomPage, RoomSort } from '../../shared/protocol.ts'
import type { Section } from '../components/Gallery.tsx'

export interface RoomListDef {
  kind: RoomListKind
  title: string
}

interface Shown {
  key: string
  lists: readonly RoomListDef[]
  pages: RoomPage[]
}

// At most the first page of each section for each tab and sort.
export type RoomListCache = Map<string, Shown>

// Lists of jigsaws shown one after another, each under its heading, all in the order sort (a list
// that can't be sorted that way keeps its own, see ORDERS in server/rooms.ts). They load a page at a
// time: the first page of the first list, then more() (as the canvas nears its end) loads the next
// page, and once a list has all loaded, the first page of the list after it. So what's on the screen
// never moves down as more comes. Switching to other lists or another order, what was shown stays
// until they come, or lists seen before show at once while they load again.
export function useRoomLists(lists: readonly RoomListDef[], sort: RoomSort, passphrase: string | null | undefined, cache: RoomListCache) {
  const key = `${lists.map((l) => l.kind).join()} ${sort}`
  // What's shown: which lists in which order (key), and the pages of each loaded so far (lists not
  // started yet aren't in it). null while the first loads, or 'failed'.
  const [got, setGot] = useState<Shown | 'failed' | null>(() => cache.get(key) ?? null)
  // The latest request, so an answer to an older one (another tab or order) is left out.
  const asked = useRef(0)
  const loading = useRef(true)
  const previousCache = useRef(cache)
  const [revision, setRevision] = useState(0)

  // What comes after pages: the next page of the list still loading, or the next list's first.
  // null when everything has loaded.
  const after = useCallback(
    async (pages: RoomPage[]): Promise<RoomPage[] | null> => {
      const k = pages.length - 1
      const append = k >= 0 && pages[k].next !== null
      const index = append ? k : pages.length
      if (index >= lists.length) return null
      const p = await api.list(lists[index].kind, { sort, start: append ? pages[k].next! : undefined }, passphrase)
      // A jigsaw can change rank or move to Finished between two page requests.
      const ids = new Set(pages.flatMap((page) => page.rooms.map((r) => r.id)))
      const rooms = p.rooms.filter((r) => !ids.has(r.id))
      if (append) return [...pages.slice(0, k), { ...p, rooms: [...pages[k].rooms, ...rooms] }]
      return [...pages, { ...p, rooms }]
    },
    [lists, sort, passphrase],
  )

  // From the start: lists that are empty are passed over, so there's something to show if any has it.
  const load = useCallback(() => {
    const n = ++asked.current
    loading.current = true
    const before = cache.get(key)
    if (before || previousCache.current !== cache) setGot(before ?? null)
    previousCache.current = cache
    ;(async () => {
      let pages: RoomPage[] = []
      for (;;) {
        const next = await after(pages)
        if (!next || n !== asked.current) break
        pages = next
        // If both sections were visible, refresh them together so the second doesn't blink out.
        if (pages[pages.length - 1].next !== null) break
        if (pages.length >= (before?.pages.length ?? 1) && pages.some((p) => p.rooms.length)) break
      }
      return pages
    })()
      .then((pages) => {
        if (n !== asked.current) return
        const shown = { key, lists, pages }
        cache.set(key, shown)
        setGot(shown)
      })
      .catch(() => n === asked.current && !before && setGot('failed'))
      .finally(() => {
        if (n === asked.current) loading.current = false
      })
  }, [after, cache, key, lists])
  useLayoutEffect(() => {
    load()
    return () => {
      asked.current++
    }
  }, [load, revision])

  const more = useCallback(() => {
    if (loading.current || !got || got === 'failed' || got.key !== key) return
    const n = asked.current
    loading.current = true
    after(got.pages)
      .then((pages) => {
        if (n !== asked.current || !pages) return
        const shown = { ...got, pages }
        // A short first section can leave space for the next one on the first screen.
        if (pages.length > got.pages.length && cache.get(key) === got) cache.set(key, shown)
        setGot(shown)
      })
      .catch(() => {})
      .finally(() => {
        if (n === asked.current) loading.current = false
      })
  }, [got, key, after, cache])

  // Remove a deleted jigsaw immediately. Repeat any pending request that could bring it back.
  const drop = useCallback((id: string) => {
    cache.clear()
    if (loading.current) setRevision((n) => n + 1)
    setGot((was) =>
      was && was !== 'failed'
        ? {
            ...was,
            pages: was.pages.map((p) => {
              const rooms = p.rooms.filter((r) => r.id !== id)
              return rooms.length < p.rooms.length ? { ...p, rooms, total: p.total - 1, next: p.next === null ? null : p.next - 1 } : p
            }),
          }
        : was,
    )
  }, [cache])

  // Removing the last visible tile unmounts the canvas that normally asks for more.
  useLayoutEffect(() => {
    if (!got || got === 'failed' || got.pages.some((p) => p.rooms.length)) return
    if (got.pages.length < lists.length || got.pages.at(-1)?.next != null) more()
  }, [got, lists, more])

  const sections = useMemo(
    (): Section[] =>
      got && got !== 'failed'
        ? got.pages.flatMap((p, k) => (p.rooms.length ? [{ title: got.lists[k].title, n: p.total, rooms: p.rooms }] : []))
        : [],
    [got],
  )

  // shown is the key of what's shown, which changes when other lists or another order come.
  return { loading: got === null, failed: got === 'failed', shown: got && got !== 'failed' ? got.key : '', sections, more, reload: load, drop }
}
