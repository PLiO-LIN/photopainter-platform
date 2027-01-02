import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { cx } from '../lib/format'

export type ToastTone = 'success' | 'error' | 'info' | 'warn'

export interface ToastInput {
  tone?: ToastTone
  title: string
  description?: string
  duration?: number
}

interface ToastItem extends ToastInput {
  id: number
  tone: ToastTone
  duration: number
  exiting?: boolean
}

interface ToastApi {
  push: (toast: ToastInput) => void
  success: (title: string, description?: string) => void
  error: (title: string, description?: string) => void
  info: (title: string, description?: string) => void
}

const ToastContext = createContext<ToastApi>({
  push: () => undefined,
  success: () => undefined,
  error: () => undefined,
  info: () => undefined,
})

interface TimerEntry {
  timer: number | null
  remaining: number
  startedAt: number
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const idRef = useRef(0)
  const timers = useRef(new Map<number, TimerEntry>())
  const exitTimers = useRef(new Map<number, number>())

  const removeNow = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id))
    const entry = timers.current.get(id)
    if (entry?.timer) window.clearTimeout(entry.timer)
    timers.current.delete(id)
    const et = exitTimers.current.get(id)
    if (et) window.clearTimeout(et)
    exitTimers.current.delete(id)
  }, [])

  const dismiss = useCallback(
    (id: number) => {
      const entry = timers.current.get(id)
      if (entry?.timer) {
        window.clearTimeout(entry.timer)
        entry.timer = null
      }
      if (exitTimers.current.has(id)) return
      setToasts((list) => list.map((t) => (t.id === id ? { ...t, exiting: true } : t)))
      const et = window.setTimeout(() => removeNow(id), 185)
      exitTimers.current.set(id, et)
    },
    [removeNow],
  )

  const pauseTimer = useCallback((id: number) => {
    const entry = timers.current.get(id)
    if (!entry || entry.timer === null) return
    window.clearTimeout(entry.timer)
    entry.timer = null
    const elapsed = Date.now() - entry.startedAt
    entry.remaining = Math.max(400, entry.remaining - elapsed)
  }, [])

  const resumeTimer = useCallback(
    (id: number) => {
      const entry = timers.current.get(id)
      if (!entry || entry.timer !== null || exitTimers.current.has(id)) return
      entry.startedAt = Date.now()
      entry.timer = window.setTimeout(() => dismiss(id), entry.remaining)
    },
    [dismiss],
  )

  const push = useCallback(
    (input: ToastInput) => {
      const id = ++idRef.current
      const tone = input.tone || 'info'
      const duration = input.duration ?? (tone === 'error' ? 6500 : 4200)
      const item: ToastItem = { ...input, tone, duration, id }
      setToasts((list) => [...list.slice(-3), item])
      const timer = window.setTimeout(() => dismiss(id), duration)
      timers.current.set(id, { timer, remaining: duration, startedAt: Date.now() })
    },
    [dismiss],
  )

  useEffect(() => {
    const map = timers.current
    const exits = exitTimers.current
    return () => {
      for (const e of map.values()) {
        if (e.timer) window.clearTimeout(e.timer)
      }
      map.clear()
      for (const t of exits.values()) window.clearTimeout(t)
      exits.clear()
    }
  }, [])

  const api = useMemo<ToastApi>(
    () => ({
      push,
      success: (title, description) => push({ tone: 'success', title, description }),
      error: (title, description) => push({ tone: 'error', title, description }),
      info: (title, description) => push({ tone: 'info', title, description }),
    }),
    [push],
  )

  const icons = {
    success: CheckCircle2,
    error: XCircle,
    info: Info,
    warn: AlertTriangle,
  }
  const tones = {
    success: { badge: 'bg-success-soft text-success', bar: 'bg-success/55' },
    error: { badge: 'bg-danger-soft text-danger', bar: 'bg-danger/60' },
    info: { badge: 'bg-info-soft text-info', bar: 'bg-primary-deep' },
    warn: { badge: 'bg-warn-soft text-warn', bar: 'bg-[#d9a327]/70' },
  }

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed inset-x-3 top-3 z-[120] flex flex-col items-center gap-2 md:inset-x-auto md:top-5 md:right-6 md:items-end" aria-live="polite" aria-atomic="false">
          {toasts.map((t) => {
            const Icon = icons[t.tone]
            const toneStyle = tones[t.tone]
            return (
              <div
                key={t.id}
                role={t.tone === 'error' ? 'alert' : 'status'}
                onMouseEnter={() => pauseTimer(t.id)}
                onMouseLeave={() => resumeTimer(t.id)}
                onFocus={() => pauseTimer(t.id)}
                onBlur={() => resumeTimer(t.id)}
                className={cx(
                  'toast-card floating-bar pointer-events-auto relative flex w-full max-w-[396px] items-start gap-3 overflow-hidden rounded-[22px] squircle px-3.5 py-3',
                  t.exiting ? 'toast-exiting' : 'animate-pop',
                )}
                style={{ ['--toast-duration' as string]: `${t.duration}ms` } as CSSProperties}
              >
                <span className={cx('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full', toneStyle.badge)}>
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1 pt-0.5">
                  <p className="text-[14px] leading-5 font-medium text-ink">{t.title}</p>
                  {t.description ? <p className="mt-0.5 text-[12px] leading-[18px] text-muted break-words">{t.description}</p> : null}
                </div>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => dismiss(t.id)}
                  className="-mt-0.5 -mr-1 flex size-8 shrink-0 items-center justify-center rounded-full text-icon transition-colors hover:bg-chip hover:text-ink max-md:size-9"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
                {!t.exiting ? (
                  <span
                    aria-hidden="true"
                    className={cx('toast-progress pointer-events-none absolute right-4 bottom-0 left-4 h-[2px] rounded-full', toneStyle.bar)}
                  />
                ) : null}
              </div>
            )
          })}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  )
}

export function useToast(): ToastApi {
  return useContext(ToastContext)
}
