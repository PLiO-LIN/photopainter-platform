import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError } from './api'

export interface AsyncState<T> {
  data: T | null
  loading: boolean
  error: ApiError | null
}

/**
 * Data-loading hook. `key` identifies the request (any change re-fetches); `fn` reads the
 * latest closure. Keeps previous data while re-fetching so lists don't flash.
 */
export function useAsync<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  key: string,
  options: { enabled?: boolean } = {},
) {
  const enabled = options.enabled !== false
  const [state, setState] = useState<AsyncState<T>>({ data: null, loading: enabled, error: null })
  const [tick, setTick] = useState(0)
  const fnRef = useRef(fn)

  useEffect(() => {
    fnRef.current = fn
  })

  useEffect(() => {
    if (!enabled) {
      setState((s) => ({ ...s, loading: false }))
      return
    }
    const ac = new AbortController()
    let alive = true
    setState((s) => ({ ...s, loading: true, error: null }))
    fnRef.current(ac.signal).then(
      (data) => {
        if (alive) setState({ data, loading: false, error: null })
      },
      (err: unknown) => {
        if (!alive) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setState((s) => ({
          ...s,
          loading: false,
          error: err instanceof ApiError ? err : new ApiError(0, 'UNKNOWN', err instanceof Error ? err.message : '加载失败'),
        }))
      },
    )
    return () => {
      alive = false
      ac.abort()
    }
  }, [key, tick, enabled])

  const reload = useCallback(() => setTick((t) => t + 1), [])
  const setData = useCallback((updater: T | null | ((prev: T | null) => T | null)) => {
    setState((s) => ({
      ...s,
      data: typeof updater === 'function' ? (updater as (prev: T | null) => T | null)(s.data) : updater,
    }))
  }, [])

  return { ...state, reload, setData }
}

export function useDebounced<T>(value: T, delay = 350): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(id)
  }, [value, delay])
  return debounced
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mq = window.matchMedia(query)
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}

export function useIsMobile(): boolean {
  return useMediaQuery('(max-width: 767px)')
}

export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    const prev = document.title
    document.title = title ? `${title} · PhotoPainter` : 'PhotoPainter · 云端相框'
    return () => {
      document.title = prev
    }
  }, [title])
}

export function useCopy(timeout = 2200) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current)
    },
    [],
  )
  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      let ok = false
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text)
          ok = true
        }
      } catch {
        ok = false
      }
      if (!ok) {
        try {
          const ta = document.createElement('textarea')
          ta.value = text
          ta.setAttribute('readonly', '')
          ta.style.position = 'fixed'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          ok = document.execCommand('copy')
          document.body.removeChild(ta)
        } catch {
          ok = false
        }
      }
      if (ok) {
        setCopied(true)
        if (timer.current) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), timeout)
      }
      return ok
    },
    [timeout],
  )
  return { copied, copy }
}

/** Simple in-app polling: runs `fn` every `ms` while enabled. */
export function usePolling(fn: () => void, ms: number, enabled = true): void {
  const fnRef = useRef(fn)
  useEffect(() => {
    fnRef.current = fn
  })
  useEffect(() => {
    if (!enabled) return
    const id = window.setInterval(() => fnRef.current(), ms)
    return () => window.clearInterval(id)
  }, [ms, enabled])
}

/** Re-runs `reload` when the tab/WebView returns to foreground after `minIntervalMs`. */
export function useVisibilityReload(reload: () => void, minIntervalMs = 15000, enabled = true): void {
  const reloadRef = useRef(reload)
  const lastAtRef = useRef(0)
  useEffect(() => {
    reloadRef.current = reload
  })
  useEffect(() => {
    if (!enabled) return
    lastAtRef.current = Date.now()
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastAtRef.current < minIntervalMs) return
      lastAtRef.current = now
      reloadRef.current()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [minIntervalMs, enabled])
}

/** Locks body scroll while a modal / sheet is open. */
export function useBodyScrollLock(locked: boolean): void {
  useEffect(() => {
    if (!locked) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [locked])
}
