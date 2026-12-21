import { Aperture } from 'lucide-react'
import { Link } from 'react-router-dom'
import { cx } from '../lib/format'

/** PhotoPainter wordmark: a pale-sky aperture disc + light wordmark. Not affiliated with any third party. */
export function Logo({
  compact = false,
  className,
  to = '/',
}: {
  compact?: boolean
  className?: string
  to?: string
}) {
  return (
    <Link to={to} className={cx('group inline-flex items-center gap-2.5 rounded-full', className)} aria-label="PhotoPainter 首页">
      <span className="relative flex size-9 items-center justify-center overflow-hidden rounded-full bg-primary shadow-[0_2px_10px_-2px_rgba(57,147,214,0.55)] transition-transform duration-300 group-hover:rotate-12">
        <span className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,rgba(255,255,255,0.9),transparent_58%)]" aria-hidden="true" />
        <Aperture className="relative size-[18px] text-black" strokeWidth={1.9} aria-hidden="true" />
      </span>
      {!compact ? (
        <span className="flex flex-col leading-none">
          <span className="text-[18px] leading-6 font-[500] tracking-[-0.02em] text-ink">PhotoPainter</span>
          <span className="mt-0.5 text-[10.5px] leading-3 font-normal tracking-[0.08em] text-quiet">云端相框</span>
        </span>
      ) : null}
    </Link>
  )
}
