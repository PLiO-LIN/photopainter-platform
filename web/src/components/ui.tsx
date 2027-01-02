import {
  type ButtonHTMLAttributes,
  type ComponentProps,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Copy,
  Info,
  LoaderCircle,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cx } from '../lib/format'
import { useBodyScrollLock, useCopy } from '../lib/hooks'
import { buttonClass, type ButtonSize, type ButtonVariant, inputClass, selectClass, textareaClass } from '../lib/style'
import type { QuotaState } from '../lib/types'
import { useToast } from '../context/ToastContext'

/* ------------------------------------------------------------------ Buttons */

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  'data-autofocus'?: boolean
}

export function Button({ variant = 'secondary', size = 'md', loading, className, children, disabled, type, ...rest }: ButtonProps) {
  return (
    <button
      type={type || 'button'}
      className={buttonClass({ variant, size, className })}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
      {children}
    </button>
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string
  variant?: ButtonVariant
  size?: ButtonSize
  children: ReactNode
}

export function IconButton({ label, variant = 'ghost', size = 'icon', className, children, type, ...rest }: IconButtonProps) {
  const iconSize: ButtonSize = size === 'sm' ? 'icon-sm' : size === 'icon-sm' ? 'icon-sm' : 'icon'
  return (
    <button
      type={type || 'button'}
      aria-label={label}
      title={label}
      className={buttonClass({ variant, size: iconSize, className })}
      {...rest}
    >
      {children}
    </button>
  )
}

/* -------------------------------------------------------------------- Cards */

export function Card({ className, children, ...rest }: ComponentProps<'div'>) {
  return (
    <div className={cx('rounded-card squircle bg-surface shadow-soft', className)} {...rest}>
      {children}
    </div>
  )
}

export function Badge({
  tone = 'neutral',
  children,
  dot,
  pulse,
  className,
}: {
  tone?: 'neutral' | 'sky' | 'success' | 'warn' | 'danger' | 'info' | 'ink'
  children: ReactNode
  dot?: boolean
  pulse?: boolean
  className?: string
}) {
  const tones: Record<string, string> = {
    neutral: 'bg-chip text-muted',
    sky: 'bg-[#ebf4fd] text-ink',
    success: 'bg-success-soft text-success',
    warn: 'bg-warn-soft text-warn',
    danger: 'bg-danger-soft text-danger',
    info: 'bg-info-soft text-info',
    ink: 'bg-ink text-white',
  }
  const dots: Record<string, string> = {
    neutral: 'bg-quiet',
    sky: 'bg-[#2f92d6]',
    success: 'bg-success',
    warn: 'bg-[#b57a00]',
    danger: 'bg-danger',
    info: 'bg-info',
    ink: 'bg-white',
  }
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] leading-4 font-medium whitespace-nowrap',
        tones[tone],
        className,
      )}
    >
      {dot ? (
        <span className="relative flex size-1.5 shrink-0 items-center justify-center" aria-hidden="true">
          {pulse ? <span className={cx('presence-ring absolute inset-0 rounded-full', dots[tone])} /> : null}
          <span className={cx('relative size-1.5 rounded-full', dots[tone])} />
        </span>
      ) : null}
      {children}
    </span>
  )
}

/* ------------------------------------------------------------------- Inputs */

export function Field({
  label,
  htmlFor,
  hint,
  error,
  required,
  children,
  className,
}: {
  label?: ReactNode
  htmlFor?: string
  hint?: ReactNode
  error?: ReactNode
  required?: boolean
  children: ReactNode
  className?: string
}) {
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      {label ? (
        <label htmlFor={htmlFor} className="px-1 text-[13px] font-medium text-muted">
          {label}
          {required ? <span className="ml-0.5 text-danger">*</span> : null}
        </label>
      ) : null}
      {children}
      {error ? <p className="px-1 text-[12px] text-danger">{error}</p> : null}
      {hint && !error ? <p className="px-1 text-[12px] leading-4 text-quiet">{hint}</p> : null}
    </div>
  )
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cx(inputClass, className)} {...rest} />
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx(textareaClass, className)} {...rest} />
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  wrapperClassName?: string
}

export function Select({ className, wrapperClassName, children, ...rest }: SelectProps) {
  return (
    <span className={cx('relative block', wrapperClassName || 'w-full')}>
      <select className={cx(selectClass, className)} {...rest}>
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-icon"
        aria-hidden="true"
      />
    </span>
  )
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
  id,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  label: string
  id?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'group relative inline-flex h-7 w-12 shrink-0 items-center rounded-full p-0.5 shadow-[inset_0_1px_2px_rgba(23,42,58,0.1)] transition-colors duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:opacity-45',
        checked ? 'bg-primary' : 'bg-chip-strong',
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'h-6 w-6 rounded-full bg-white shadow-[0_1px_4px_rgba(23,42,58,0.28),0_0_0_0.5px_rgba(23,42,58,0.04)] transition-[transform,width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] group-active:w-[27px]',
          checked ? 'translate-x-5 group-active:translate-x-[17px]' : 'translate-x-0',
        )}
      />
    </button>
  )
}

export function ToggleRow({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: ReactNode
  description?: ReactNode
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0">
        <label htmlFor={id} className="block cursor-pointer text-[15px] font-medium text-ink">
          {label}
        </label>
        {description ? <p className="mt-0.5 text-[13px] leading-[18px] text-quiet">{description}</p> : null}
      </div>
      <Switch id={id} label={typeof label === 'string' ? label : '开关'} checked={checked} onChange={onChange} disabled={disabled} />
    </div>
  )
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  className,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label?: ReactNode
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx('group inline-flex items-center gap-2.5 rounded-full text-left text-[14px] text-ink disabled:opacity-50', className)}
    >
      <span
        aria-hidden="true"
        className={cx(
          'flex size-[22px] shrink-0 items-center justify-center rounded-full transition-colors duration-150',
          checked ? 'bg-primary text-black' : 'bg-chip-strong text-transparent group-hover:bg-[#e0dcdc]',
        )}
      >
        <Check className="size-3.5" strokeWidth={2.6} />
      </span>
      {label ? <span className="min-w-0">{label}</span> : null}
    </button>
  )
}

/* --------------------------------------------------------------------- Tabs */

export interface TabItem<T extends string> {
  id: T
  label: string
  icon?: LucideIcon
  count?: number
}

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className,
  stretch = false,
  hideIconOnMobile = false,
}: {
  items: Array<TabItem<T>>
  value: T
  onChange: (id: T) => void
  ariaLabel?: string
  className?: string
  /** Let every segment share the row (used for the few primary segmented controls). */
  stretch?: boolean
  /** Keep the labels but drop the icons below md so four-way tab rows still fit narrow phones. */
  hideIconOnMobile?: boolean
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef(new Map<string, HTMLButtonElement>())
  const [thumb, setThumb] = useState<{ left: number; width: number; animated: boolean } | null>(null)
  const measuredOnceRef = useRef(false)

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const update = (animate: boolean) => {
      const btn = btnRefs.current.get(value)
      if (!btn) return
      const left = btn.offsetLeft
      const width = btn.offsetWidth
      if (width <= 0) return
      setThumb((prev) => {
        if (prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.width - width) < 0.5) {
          return prev
        }
        return { left, width, animated: animate }
      })
      measuredOnceRef.current = true
    }
    update(measuredOnceRef.current)
    const ro = new ResizeObserver(() => update(false))
    ro.observe(list)
    return () => ro.disconnect()
  }, [value, items.length, stretch])

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cx(
        'no-scrollbar relative inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[15px] squircle bg-chip p-1',
        stretch && 'flex w-full md:inline-flex md:w-auto md:self-start',
        className,
      )}
    >
      {thumb ? (
        <span
          aria-hidden="true"
          className={cx(
            'pointer-events-none absolute top-1 bottom-1 left-0 rounded-[11px] squircle bg-surface shadow-[0_1px_4px_rgba(23,42,58,0.12),0_0_0_0.5px_rgba(23,42,58,0.04)]',
            thumb.animated && 'transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
          )}
          style={{ width: `${thumb.width}px`, transform: `translate3d(${thumb.left}px, 0, 0)` }}
        />
      ) : null}
      {items.map((item) => {
        const active = item.id === value
        const Icon = item.icon
        return (
          <button
            key={item.id}
            ref={(el) => {
              if (el) btnRefs.current.set(item.id, el)
              else btnRefs.current.delete(item.id)
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={cx(
              'relative z-10 inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[11px] squircle px-3.5 text-[13px] transition-colors duration-200 max-md:h-10',
              stretch && 'min-w-0 flex-1 justify-center md:flex-none',
              active
                ? cx('font-medium text-ink', !thumb && 'bg-surface shadow-[0_1px_4px_rgba(23,42,58,0.12)]')
                : 'text-muted hover:text-ink',
            )}
          >
            {Icon ? <Icon className={cx('size-4 transition-transform duration-200', active && 'scale-[1.04]', hideIconOnMobile && 'max-md:hidden')} aria-hidden="true" /> : null}
            {item.label}
            {typeof item.count === 'number' ? (
              <span className={cx('tabular text-[12px]', active ? 'text-muted' : 'text-quiet')}>{item.count}</span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------ Headers */

export function PageHeader({
  eyebrow,
  title,
  subtitle,
  actions,
  icon: Icon,
  className,
}: {
  eyebrow?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  icon?: LucideIcon
  className?: string
}) {
  return (
    <div className={cx('flex flex-col gap-4 md:flex-row md:items-end md:justify-between', className)}>
      <div className="min-w-0">
        {eyebrow ? <p className="mb-1.5 text-[13px] font-normal text-quiet">{eyebrow}</p> : null}
        <h1 className="flex items-center gap-3 text-[28px] leading-[36px] font-[350] tracking-[-0.01em] text-ink md:text-[34px] md:leading-[42px]">
          {Icon ? (
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-surface shadow-soft">
              <Icon className="size-5 text-ink" aria-hidden="true" />
            </span>
          ) : null}
          <span className="min-w-0">{title}</span>
        </h1>
        {subtitle ? <p className="mt-2 max-w-[62ch] text-[15px] leading-6 text-muted text-pretty">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  )
}

export function SectionHeader({
  title,
  subtitle,
  action,
  className,
}: {
  title: ReactNode
  subtitle?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    // On small screens the action row moves below the title/subtitle so long descriptions keep
    // the full card width instead of being squeezed into a narrow column next to the buttons.
    <div className={cx('flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4', className)}>
      <div className="min-w-0">
        <h2 className="text-[19px] leading-7 font-[450] text-ink">{title}</h2>
        {subtitle ? <p className="mt-0.5 text-[13px] leading-5 text-quiet">{subtitle}</p> : null}
      </div>
      {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
    </div>
  )
}

/* ---------------------------------------------------------- Feedback states */

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cx('size-5 animate-spin text-icon', className)} aria-hidden="true" />
}

export function PageLoader({ label = '正在加载…' }: { label?: string }) {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-quiet" role="status" aria-live="polite">
      <span className="flex size-12 items-center justify-center rounded-full bg-surface shadow-soft">
        <Spinner className="size-5 text-ink" />
      </span>
      <span className="text-[13px]">{label}</span>
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  compact,
  className,
}: {
  icon: LucideIcon
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  compact?: boolean
  className?: string
}) {
  return (
    <div
      className={cx(
        'relative flex flex-col items-center justify-center overflow-hidden rounded-card-lg squircle bg-surface text-center shadow-soft',
        compact ? 'px-5 py-8' : 'px-6 py-12 md:py-14',
        className,
      )}
    >
      <div className="glow-soft pointer-events-none absolute -top-16 left-1/2 h-56 w-[380px] -translate-x-1/2 opacity-70" aria-hidden="true" />
      <span className="relative mb-4 flex size-14 items-center justify-center rounded-full bg-chip">
        <Icon className="size-6 text-muted" aria-hidden="true" />
      </span>
      <h3 className="relative text-[18px] leading-7 font-[420] text-ink">{title}</h3>
      {description ? <p className="relative mt-1.5 max-w-[42ch] text-[14px] leading-6 text-quiet text-pretty">{description}</p> : null}
      {action ? <div className="relative mt-5 flex flex-wrap items-center justify-center gap-2">{action}</div> : null}
    </div>
  )
}

export function ErrorState({
  error,
  onRetry,
  title = '这一段没有加载出来',
  compact,
}: {
  error: unknown
  onRetry?: () => void
  title?: string
  compact?: boolean
}) {
  const message = typeof error === 'string' ? error : error && typeof error === 'object' && 'message' in error ? String((error as { message: unknown }).message) : '发生未知错误'
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
  return (
    <div
      role="alert"
      className={cx(
        'flex flex-col items-start gap-3 rounded-card squircle bg-surface shadow-soft sm:flex-row sm:items-center',
        compact ? 'px-4 py-3' : 'p-5',
      )}
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-danger-soft text-danger">
        <AlertTriangle className="size-5" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-[13px] leading-5 text-muted">{message}</p>
        {code ? <p className="mt-1 font-mono text-[11px] text-quiet">{code}</p> : null}
      </div>
      {onRetry ? (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  )
}

export function InlineNotice({
  tone = 'info',
  title,
  children,
  action,
  className,
}: {
  tone?: 'info' | 'warn' | 'danger' | 'success' | 'neutral'
  title?: ReactNode
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  const toneMap = {
    info: { wrap: 'bg-info-soft text-info', icon: Info },
    warn: { wrap: 'bg-warn-soft text-warn', icon: AlertTriangle },
    danger: { wrap: 'bg-danger-soft text-danger', icon: CircleAlert },
    success: { wrap: 'bg-success-soft text-success', icon: CheckCircle2 },
    neutral: { wrap: 'bg-chip text-muted', icon: Info },
  }[tone]
  const Icon = toneMap.icon
  return (
    <div className={cx('flex items-start gap-3 rounded-[18px] squircle px-4 py-3 text-[13px] leading-5', toneMap.wrap, className)} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-medium">{title}</p> : null}
        {children ? <div className={cx(title ? 'mt-0.5' : '', 'opacity-90')}>{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

/* ------------------------------------------------------------------- Quota */

export function quotaTone(level: string): { bar: string; text: string; label: string } {
  if (level === 'full') return { bar: 'bg-danger', text: 'text-danger', label: '空间已满' }
  if (level === 'critical') return { bar: 'bg-danger', text: 'text-danger', label: '即将用尽' }
  if (level === 'warning') return { bar: 'bg-[#d9a327]', text: 'text-warn', label: '空间偏紧' }
  return { bar: 'bg-primary', text: 'text-muted', label: '正常' }
}

export function QuotaMeter({ quota, detailed, className }: { quota: QuotaState | null | undefined; detailed?: boolean; className?: string }) {
  if (!quota) {
    return <div className={cx('skeleton h-3 w-full rounded-full', className)} aria-hidden="true" />
  }
  const isUnlimited = quota.unlimited || quota.limit_bytes < 0
  const percent = isUnlimited ? 0 : Math.max(0, Math.min(100, quota.percent ?? 0))
  const tone = quotaTone(quota.level)
  return (
    <div className={cx('w-full', className)}>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="text-muted">
          {isUnlimited ? '无限空间' : `${tone.label}`}
          {quota.reserved_bytes > 0 ? <span className="text-quiet"> · 处理中 {Math.round(quota.reserved_bytes / 1024 / 1024)} MB</span> : null}
        </span>
        <span className="tabular text-quiet">
          {isUnlimited ? `已用 ${quota.used_bytes ? formatStorageShort(quota.used_bytes) : '0 MB'}` : `${percent.toFixed(percent < 10 ? 1 : 0)}%`}
        </span>
      </div>
      <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-chip" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} aria-label="存储配额使用情况">
        <div className={cx('h-full rounded-full transition-[width] duration-500', tone.bar)} style={{ width: `${isUnlimited ? 4 : Math.max(percent, 1.5)}%` }} />
      </div>
      {detailed ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-quiet">
          <span>已用 {formatStorageShort(quota.used_bytes)}</span>
          {!isUnlimited ? <span>剩余 {quota.remaining_bytes === null ? '—' : formatStorageShort(quota.remaining_bytes)}</span> : null}
          {!isUnlimited ? <span>总额 {formatStorageShort(quota.limit_bytes)}</span> : null}
        </div>
      ) : null}
    </div>
  )
}

function formatStorageShort(bytes: number): string {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/* ------------------------------------------------------------------- Modal */

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  dismissible = true,
  className,
}: {
  open: boolean
  onClose: () => void
  title: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg' | 'xl'
  dismissible?: boolean
  className?: string
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const onCloseRef = useRef(onClose)
  const [prevOpen, setPrevOpen] = useState(open)
  const [mounted, setMounted] = useState(open)
  const [closing, setClosing] = useState(false)

  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setMounted(true)
      setClosing(false)
    } else if (mounted) {
      setClosing(true)
    }
  }

  useEffect(() => {
    onCloseRef.current = onClose
  })
  useBodyScrollLock(open)

  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(() => {
      setMounted(false)
      setClosing(false)
    }, 175)
    return () => window.clearTimeout(timer)
  }, [closing])

  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    const panel = panelRef.current
    const timer = window.setTimeout(() => {
      if (!panel) return
      const auto = panel.querySelector<HTMLElement>('[data-autofocus]')
      if (auto) auto.focus()
      else panel.focus()
    }, 30)

    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (dismissible) {
          e.preventDefault()
          onCloseRef.current()
        }
        return
      }
      if (e.key !== 'Tab' || !panelRef.current) return
      const focusables = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (focusables.length === 0) {
        e.preventDefault()
        panelRef.current.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (e.shiftKey && (active === first || active === panelRef.current)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKey)
      if (prev && typeof prev.focus === 'function') prev.focus()
    }
  }, [open, dismissible])

  if (!mounted) return null

  const maxW = { sm: 'md:max-w-[440px]', md: 'md:max-w-[580px]', lg: 'md:max-w-[780px]', xl: 'md:max-w-[1000px]' }[size]

  return createPortal(
    <div
      className={cx(
        'dialog-backdrop fixed inset-0 z-[80] flex items-end justify-center p-0 md:items-center md:p-6',
        closing ? 'pointer-events-none animate-backdrop-out' : 'animate-backdrop-in',
      )}
      onMouseDown={(e) => {
        if (!closing && dismissible && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cx(
          'relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[28px] squircle bg-surface shadow-lift outline-none md:rounded-[28px]',
          closing ? 'animate-slide-down md:animate-pop-out' : 'animate-slide-up md:animate-pop',
          maxW,
          className,
        )}
      >
        <div className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-chip-strong md:hidden" aria-hidden="true" />
        <div className="flex items-start justify-between gap-4 px-5 pt-4 pb-3 md:px-7 md:pt-6 md:pb-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[20px] leading-7 font-[460] tracking-[-0.01em] text-ink md:text-[22px] md:leading-7">
              {title}
            </h2>
            {description ? <p className="mt-1 text-[13px] leading-5 text-quiet text-pretty">{description}</p> : null}
          </div>
          {dismissible ? (
            <IconButton label="关闭" onClick={onClose} className="-mt-1 -mr-2 shrink-0">
              <X className="size-5" aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:px-7 md:pb-7">{children}</div>
        {footer ? (
          <div className="flex flex-wrap items-center justify-end gap-2 bg-canvas/70 px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] md:px-7 md:py-4">{footer}</div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------------ Utility */

export function CopyButton({ value, label = '复制', size = 'sm', variant = 'secondary' }: { value: string; label?: string; size?: ButtonSize; variant?: ButtonVariant }) {
  const { copied, copy } = useCopy()
  const toast = useToast()
  return (
    <Button
      variant={variant}
      size={size}
      onClick={async () => {
        const ok = await copy(value)
        toast.push({ tone: ok ? 'success' : 'error', title: ok ? '已复制到剪贴板' : '复制失败，请手动选择文本复制' })
      }}
      aria-label={label}
    >
      {copied ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
      {copied ? '已复制' : label}
    </Button>
  )
}

export function CopyField({ value, label, mono = true, breakAll = true }: { value: string; label?: string; mono?: boolean; breakAll?: boolean }) {
  return (
    <div className="flex flex-col gap-1.5">
      {label ? <span className="px-1 text-[12px] text-quiet">{label}</span> : null}
      <div className="flex items-center gap-2 rounded-[14px] squircle bg-chip py-1.5 pr-1.5 pl-3.5">
        <code className={cx('min-w-0 flex-1 text-[12px] leading-5 text-ink', mono ? 'font-mono' : '', breakAll ? 'break-all' : 'truncate')}>{value}</code>
        <CopyButton value={value} variant="ghost" size="sm" />
      </div>
    </div>
  )
}

export function Avatar({ name, size = 'md', className }: { name: string | null | undefined; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const dims = { sm: 'size-8 text-[11px]', md: 'size-10 text-[12px]', lg: 'size-14 text-[15px]' }[size]
  return (
    <span
      className={cx('flex shrink-0 items-center justify-center rounded-full bg-chip font-medium text-ink select-none', dims, className)}
      aria-hidden="true"
    >
      {initialsOf(name)}
    </span>
  )
}

function initialsOf(name: string | null | undefined): string {
  const s = (name || '').trim()
  if (!s) return 'P'
  if (/^[\u4e00-\u9fff]/.test(s)) return s.length <= 2 ? s.slice(0, 1) : s.slice(-2)
  return s
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('')
}

export function StatTile({
  label,
  value,
  sub,
  icon: Icon,
  className,
}: {
  label: ReactNode
  value: ReactNode
  sub?: ReactNode
  icon?: LucideIcon
  className?: string
}) {
  return (
    <div className={cx('rounded-[18px] squircle bg-canvas px-4 py-3.5', className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] leading-4 text-quiet">{label}</span>
        {Icon ? <Icon className="size-4 text-icon" aria-hidden="true" /> : null}
      </div>
      <div className="tabular mt-1 text-[20px] leading-7 font-[450] text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-[12px] leading-4 text-quiet">{sub}</div> : null}
    </div>
  )
}

/** Small labeled bar used for telemetry / stats. */
export function Meter({ value, max = 100, tone = 'sky', label }: { value: number; max?: number; tone?: 'sky' | 'warn' | 'danger' | 'success'; label?: string }) {
  const pctVal = Math.max(0, Math.min(100, (value / max) * 100))
  const bg = { sky: 'bg-primary', warn: 'bg-[#d9a327]', danger: 'bg-danger', success: 'bg-success' }[tone]
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-chip" role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-label={label || '进度'}>
      <div className={cx('h-full rounded-full transition-[width] duration-500', bg)} style={{ width: `${pctVal}%` }} />
    </div>
  )
}
