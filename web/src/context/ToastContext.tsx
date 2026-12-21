import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const idRef = useRef(0)
  const timers = useRef(new Map<number, number>())

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer) {
      window.clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const push = useCallback(
    (input: ToastInput) => {
      const id = ++idRef.current
      const tone = input.tone || 'info'
      const item: ToastItem = { ...input, tone, id }
      setToasts((list) => [...list.slice(-3), item])
      const duration = input.duration ?? (tone === 'error' ? 6500 : 4200)
      const timer = window.setTimeout(() => dismiss(id), duration)
      timers.current.set(id, timer)
    },
    [dismiss],
  )

  useEffect(() => {
    const map = timers.current
    return () => {
      for (const t of map.values()) window.clearTimeout(t)
      map.clear()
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
    success: 'text-success',
    error: 'text-danger',
    info: 'text-info',
    warn: 'text-warn',
  }

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed inset-x-3 top-3 z-[120] flex flex-col items-center gap-2 md:inset-x-auto md:top-5 md:right-6 md:items-end" aria-live="polite" aria-atomic="false">
          {toasts.map((t) => {
            const Icon = icons[t.tone || 'info']
            return (
              <div
                key={t.id}
                role={t.tone === 'error' ? 'alert' : 'status'}
                className="floating-bar pointer-events-auto flex w-full max-w-[390px] items-start gap-2.5 rounded-[24px] px-4 py-3 animate-pop"
              >
                <Icon className={cx('mt-0.5 size-[18px] shrink-0', tones[t.tone || 'info'])} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] leading-5 font-medium text-ink">{t.title}</p>
                  {t.description ? <p className="mt-0.5 text-[12px] leading-[18px] text-muted break-words">{t.description}</p> : null}
                </div>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => dismiss(t.id)}
                  className="-mt-1 -mr-1.5 flex size-8 shrink-0 items-center justify-center rounded-full text-icon transition-colors hover:bg-chip max-md:size-9"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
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
