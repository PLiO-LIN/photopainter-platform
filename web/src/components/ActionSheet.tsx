import { ChevronRight, LoaderCircle, type LucideIcon } from 'lucide-react'
import { cx } from '../lib/format'

/**
 * Large, touch-friendly action row for the small overflow sheets used on phones.
 * Secondary actions live here so the page itself can keep one clear primary path.
 */
export function ActionSheetRow({
  icon: Icon,
  label,
  description,
  onClick,
  tone = 'default',
  loading = false,
  disabled = false,
}: {
  icon: LucideIcon
  label: string
  description?: string
  onClick: () => void
  tone?: 'default' | 'danger'
  loading?: boolean
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      className={cx(
        'flex min-h-14 w-full items-center gap-3 rounded-[16px] px-2 py-2 text-left transition-colors active:bg-chip disabled:opacity-45 disabled:active:bg-transparent',
        tone === 'danger' ? 'text-danger' : 'text-ink',
        !disabled && !loading && 'hover:bg-canvas',
      )}
    >
      <span
        className={cx(
          'flex size-10 shrink-0 items-center justify-center rounded-full',
          tone === 'danger' ? 'bg-danger-soft text-danger' : 'bg-canvas text-ink',
        )}
      >
        <Icon className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] leading-5 font-medium">{label}</span>
        {description ? <span className="mt-0.5 block text-[12px] leading-4 font-normal text-quiet">{description}</span> : null}
      </span>
      {loading ? (
        <LoaderCircle className="size-4 shrink-0 animate-spin text-icon" aria-hidden="true" />
      ) : (
        <ChevronRight className="size-4 shrink-0 text-icon" strokeWidth={1.8} aria-hidden="true" />
      )}
    </button>
  )
}
