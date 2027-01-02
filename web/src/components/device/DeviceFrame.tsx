import { useState, type CSSProperties, type ReactNode } from 'react'
import { Frame as FrameIcon } from 'lucide-react'
import { appUrl } from '../../lib/api'
import { cx } from '../../lib/format'
import { frameMatInsets, frameOuterAspect, screenInsetsInMat } from '../../lib/frameGeometry'

type FrameShape = 'landscape' | 'portrait' | 'auto'

interface DeviceFrameProps {
  src?: string | null
  /** Fallback image URL (e.g. original asset preview) if the rendered frame URL fails. */
  fallbackSrc?: string | null
  /** True when src is already an upright 800x480 / 480x800 rendered E6 frame. */
  rendered?: boolean
  /** True while the physical frame is actively refreshing its E-Ink screen. */
  refreshing?: boolean
  alt?: string
  /** 90 / 270 means the frame is mounted upright in portrait. */
  orientation?: number | string | null
  className?: string
  children?: ReactNode
  fallback?: ReactNode
}

function shapeOf(orientation: DeviceFrameProps['orientation']): 'landscape' | 'portrait' {
  if (orientation === 90 || orientation === 270 || orientation === 'portrait') return 'portrait'
  return 'landscape'
}

/**
 * Physical PhotoPainter wooden gift frame (measured 214 x 154 x 31 mm):
 * - Sharp rectangular 4-piece 45-degree mitered warm honey-cherry wood rails (20 mm)
 * - Crisp pure-white recessed paper mat (174 x 114 mm)
 * - Flush bezel-less 7.3" E-Ink canvas (160 x 96 mm, 5:3 / 3:5)
 */
export function DeviceFrame({
  src,
  fallbackSrc,
  rendered = false,
  refreshing = false,
  alt = '相框当前画面',
  orientation = 0,
  className,
  children,
  fallback,
}: DeviceFrameProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const shape = shapeOf(orientation)
  const portrait = shape === 'portrait'
  const mat = frameMatInsets(portrait)
  const screen = screenInsetsInMat(portrait)

  const primaryUrl = src ? appUrl(src) : ''
  const backupUrl = fallbackSrc ? appUrl(fallbackSrc) : ''
  const useBackup = !!primaryUrl && failedUrl === primaryUrl && !!backupUrl
  const activeUrl = useBackup ? backupUrl : primaryUrl || backupUrl
  const isRenderedFrame = rendered && !useBackup && !!primaryUrl

  const mx = mat.left
  const my = mat.top
  const rx = `calc(100% - ${mx})`
  const by = `calc(100% - ${my})`

  const outer: CSSProperties = {
    aspectRatio: frameOuterAspect(portrait),
    background: '#d58a55',
    boxShadow:
      '0 18px 34px -18px rgba(58,31,12,0.48), 0 4px 10px -4px rgba(58,31,12,0.22), 0 0 0 1px rgba(138,79,39,0.28)',
  }

  const hGrain =
    'repeating-linear-gradient(180deg, rgba(255,244,230,0.08) 0 1.5px, transparent 1.5px 5px, rgba(110,56,22,0.06) 5px 6.5px, transparent 6.5px 12px)'
  const vGrain =
    'repeating-linear-gradient(90deg, rgba(255,244,230,0.08) 0 1.5px, transparent 1.5px 5px, rgba(110,56,22,0.06) 5px 6.5px, transparent 6.5px 12px)'

  const topRail: CSSProperties = {
    clipPath: `polygon(0 0, 100% 0, ${rx} ${my}, ${mx} ${my})`,
    backgroundImage: `${hGrain}, linear-gradient(180deg, #e7a471 0%, #da8e59 42%, #cd7f4a 85%, #bc6e3b 100%)`,
  }
  const bottomRail: CSSProperties = {
    clipPath: `polygon(${mx} ${by}, ${rx} ${by}, 100% 100%, 0 100%)`,
    backgroundImage: `${hGrain}, linear-gradient(0deg, #bf713e 0%, #d48651 45%, #df9460 88%, #c97b47 100%)`,
  }
  const leftRail: CSSProperties = {
    clipPath: `polygon(0 0, ${mx} ${my}, ${mx} ${by}, 0 100%)`,
    backgroundImage: `${vGrain}, linear-gradient(90deg, #df9662 0%, #d48753 50%, #c67744 90%, #b56837 100%)`,
  }
  const rightRail: CSSProperties = {
    clipPath: `polygon(100% 0, 100% 100%, ${rx} ${by}, ${rx} ${my})`,
    backgroundImage: `${vGrain}, linear-gradient(270deg, #c77946 0%, #d88b56 50%, #e19966 90%, #cb7d4a 100%)`,
  }

  return (
    <div className={cx('relative w-full select-none', className)}>
      <div className="relative overflow-hidden rounded-[2px]" style={outer} role="img" aria-label={alt}>
        {/* 4-piece 45° mitered natural wood rails */}
        <div className="pointer-events-none absolute inset-0" style={topRail} aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0" style={bottomRail} aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0" style={leftRail} aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0" style={rightRail} aria-hidden="true" />

        {/* Subtle 45° miter seam hairlines & outer wood highlight */}
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <line x1="0" y1="0" x2={portrait ? '12.987' : '9.346'} y2={portrait ? '9.346' : '12.987'} stroke="rgba(105,53,20,0.28)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
          <line x1="100" y1="0" x2={portrait ? '87.013' : '90.654'} y2={portrait ? '9.346' : '12.987'} stroke="rgba(105,53,20,0.28)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
          <line x1="0" y1="100" x2={portrait ? '12.987' : '9.346'} y2={portrait ? '90.654' : '87.013'} stroke="rgba(105,53,20,0.34)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
          <line x1="100" y1="100" x2={portrait ? '87.013' : '90.654'} y2={portrait ? '90.654' : '87.013'} stroke="rgba(105,53,20,0.34)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
        </svg>
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            boxShadow: 'inset 0 1px 0 rgba(255,240,224,0.45), inset 0 -1px 0 rgba(95,48,18,0.35), inset 1px 0 0 rgba(255,235,215,0.22), inset -1px 0 0 rgba(95,48,18,0.25)',
          }}
          aria-hidden="true"
        />

        {/* Crisp pure-white recessed paper mat (174 x 114 mm) */}
        <div
          className="absolute flex items-center justify-center overflow-hidden bg-[#ffffff]"
          style={{
            ...mat,
            boxShadow:
              'inset 0 2.5px 6px rgba(68,36,14,0.28), inset 2px 0 5px rgba(68,36,14,0.16), inset -1.5px -1.5px 4px rgba(68,36,14,0.12), 0 0 0 0.5px rgba(105,54,22,0.32)',
          }}
        >
          {/* Flush matte E-Ink active canvas (160 x 96 mm, zero black TV bezel) */}
          <div
            className="absolute overflow-hidden bg-[#eae9e6]"
            style={{
              ...screen,
              boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.08), inset 0 1px 2px rgba(0,0,0,0.07)',
            }}
          >
            {children ?? (activeUrl ? (
              <img
                key={activeUrl}
                src={activeUrl}
                alt={alt}
                onLoad={() => setLoadedUrl(activeUrl)}
                onError={() => {
                  if (activeUrl === primaryUrl && backupUrl && failedUrl !== primaryUrl) {
                    setFailedUrl(primaryUrl)
                  }
                }}
                className={cx(
                  'h-full w-full',
                  isRenderedFrame ? 'object-cover' : 'object-contain',
                  loadedUrl === activeUrl ? 'animate-eink-settle' : 'opacity-0',
                )}
                draggable={false}
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center bg-[#e5e5e4] text-[#8d8a84]">
                {fallback ?? <FrameIcon className="size-8" strokeWidth={1.3} aria-hidden="true" />}
              </span>
            ))}
            {/* Subtle ambient museum light across matte electronic paper */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{
                background: 'linear-gradient(168deg, rgba(255,254,250,0.12) 0%, rgba(255,255,255,0) 36%, rgba(30,22,14,0.04) 100%)',
              }}
            />
            {refreshing ? (
              <span
                aria-hidden="true"
                className="eink-refresh-band pointer-events-none absolute inset-x-0 top-0 h-[44%]"
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function orientationLabel(value: number | string | null | undefined): string {
  if (value === 'auto') return '自动'
  if (value === 90) return '竖屏'
  if (value === 180) return '横屏倒置'
  if (value === 270) return '竖屏反向'
  return '横屏'
}

export function photoOrientation(width: number | null | undefined, height: number | null | undefined): number {
  return Number(width) > 0 && Number(height) > Number(width) ? 90 : 0
}

export type { FrameShape }
