import { useId } from 'react'
import { Link } from 'react-router-dom'
import { cx } from '../lib/format'

/**
 * PhotoPainter platform mark: Nordic monoline gallery photo frame with a
 * minimalist West Highland White Terrier portrait, pale sky-blue inner mat
 * (#9dd2ff), and a single Spectra-6 vermilion red collar dot (#ae392d).
 */
export function LogoMark({ className = 'size-10' }: { className?: string }) {
  const clipId = useId()
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      className={cx('shrink-0', className)}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x="9.8" y="9.8" width="44.4" height="44.6" rx="5.8" />
        </clipPath>
      </defs>
      {/* Outer rounded gallery frame */}
      <rect x="4" y="4" width="56" height="56" rx="11.5" fill="#ffffff" stroke="#1f1f1f" strokeWidth="2.2" />
      {/* Calm pale sky-blue inner mat border */}
      <rect x="8.4" y="8.4" width="47.2" height="47.2" rx="7.2" fill="none" stroke="#9dd2ff" strokeWidth="2.4" />
      {/* Nordic monoline Westie portrait */}
      <g clipPath={`url(#${clipId})`} stroke="#1f1f1f" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round">
        {/* Shoulders meeting frame bottom cleanly */}
        <path d="M 22.8 42.6 C 21.6 46.6 20.0 50.6 19.2 55.4" />
        <path d="M 41.2 42.6 C 42.4 46.6 44.0 50.6 44.8 55.4" />
        {/* Curved collar & vermilion red dot */}
        <path d="M 21.5 46.6 Q 32 50.6 42.5 46.6" />
        <circle cx="32" cy="51.2" r="2.6" fill="#ae392d" stroke="none" />
        {/* Scalloped chrysanthemum Westie head & upright terrier ears */}
        <path
          fill="#ffffff"
          d="M 32.0 19.8 C 33.8 19.2 35.6 19.4 37.0 20.0 C 39.2 16.4 42.2 13.8 45.2 12.6 C 47.0 16.6 47.4 20.8 46.6 25.0 C 49.6 27.2 50.0 31.0 47.0 33.2 C 48.8 36.0 47.6 40.0 43.6 40.4 C 42.6 43.4 39.2 44.2 36.4 42.8 C 34.4 44.6 29.6 44.6 27.6 42.8 C 24.8 44.2 21.4 43.4 20.4 40.4 C 16.4 40.0 15.2 36.0 17.0 33.2 C 14.0 31.0 14.4 27.2 17.4 25.0 C 16.6 20.8 17.0 16.6 18.8 12.6 C 21.8 13.8 24.8 16.4 27.0 20.0 C 28.4 19.4 30.2 19.2 32.0 19.8 Z"
        />
        {/* Inner ear monoline contours */}
        <path d="M 20.5 22.8 C 20.1 20.2 20.4 18.0 21.2 16.6 C 22.8 17.7 24.1 19.2 25.0 20.8 C 23.4 21.3 21.8 22.0 20.5 22.8 Z" />
        <path d="M 43.5 22.8 C 43.9 20.2 43.6 18.0 42.8 16.6 C 41.2 17.7 39.9 19.2 39.0 20.8 C 40.6 21.3 42.2 22.0 43.5 22.8 Z" />
        {/* Dot eyes & rounded triangular button nose */}
        <circle cx="26.0" cy="29.8" r="1.95" fill="#1f1f1f" stroke="none" />
        <circle cx="38.0" cy="29.8" r="1.95" fill="#1f1f1f" stroke="none" />
        <path
          d="M 28.8 34.4 C 28.8 33.2 35.2 33.2 35.2 34.4 C 35.2 36.0 33.4 37.8 32.0 37.8 C 30.6 37.8 28.8 36.0 28.8 34.4 Z"
          fill="#1f1f1f"
          stroke="none"
        />
      </g>
    </svg>
  )
}

/** PhotoPainter wordmark: Nordic monoline Westie frame mark + crisp wordmark. */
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
      <span className="flex size-10 shrink-0 items-center justify-center transition-transform duration-300 group-hover:scale-[1.04]">
        <LogoMark className="size-10 drop-shadow-[0_2px_6px_rgba(23,42,58,0.10)]" />
      </span>
      {!compact ? (
        <span className="flex flex-col leading-none">
          <span className="text-[18px] leading-6 font-[500] tracking-[-0.02em] text-ink">PhotoPainter</span>
          <span className="mt-0.5 text-[10.5px] leading-3 font-normal text-quiet">六色水墨相框</span>
        </span>
      ) : null}
    </Link>
  )
}
