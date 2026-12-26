import type { CSSProperties, ReactNode } from 'react'
import { Frame as FrameIcon } from 'lucide-react'
import { appUrl } from '../../lib/api'
import { cx } from '../../lib/format'
import { frameMatInsets, frameOuterAspect, screenInsetsInMat } from '../../lib/frameGeometry'

type FrameShape = 'landscape' | 'portrait' | 'auto'

interface DeviceFrameProps {
  src?: string | null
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
 * The physical gift: warm oak outer frame, a wide paper-white mat and the
 * recessed 800×480 six-colour display. It intentionally renders at the real
 * outer proportions so a portrait frame looks tall and a landscape frame wide,
 * instead of cropping every photo into one generic 5:3 card.
 */
export function DeviceFrame({ src, alt = '相框当前画面', orientation = 0, className, children, fallback }: DeviceFrameProps) {
  const shape = shapeOf(orientation)
  const portrait = shape === 'portrait'
  const outer: CSSProperties = {
    aspectRatio: frameOuterAspect(portrait),
    background: 'linear-gradient(135deg,#d8aa74 0%,#c28a52 18%,#e3b889 43%,#bd8350 68%,#d5a570 86%,#b97d48 100%)',
    boxShadow:
      '0 18px 32px -18px rgba(64,38,18,0.55), 0 3px 0 rgba(110,70,37,0.45), inset 0 2px 1px rgba(255,240,213,0.55), inset 0 -3px 2px rgba(96,58,28,0.5)',
  }
  const grain: CSSProperties = {
    backgroundImage:
      'repeating-linear-gradient(96deg, rgba(255,255,255,0.07) 0 2px, transparent 2px 7px, rgba(85,48,20,0.06) 7px 8px, transparent 8px 15px)',
  }
  return (
    <div className={cx('relative w-full select-none', className)}>
      <div className="relative rounded-[7%]" style={outer} role="img" aria-label={alt}>
        <div className="pointer-events-none absolute inset-0 rounded-[7%] opacity-80 mix-blend-soft-light" style={grain} aria-hidden="true" />
        <div
          className="absolute flex items-center justify-center overflow-hidden rounded-[2.4%] bg-[#f2eee5]"
          style={{
            ...frameMatInsets(portrait),
            boxShadow: 'inset 0 3px 7px rgba(70,45,22,0.35), inset 0 -2px 3px rgba(255,255,255,0.65), 0 1px 1px rgba(255,244,225,0.35)',
          }}
        >
          <div
            className="absolute overflow-hidden rounded-[2%] bg-[#222725]"
            style={{
              ...screenInsetsInMat(portrait),
              boxShadow: '0 0 0 1px rgba(25,22,18,0.9), 0 0 0 3px rgba(0,0,0,0.12), 0 3px 8px rgba(30,20,10,0.28)',
            }}
          >
            {children ?? (src ? (
              <img src={appUrl(src)} alt={alt} className="h-full w-full object-contain" draggable={false} />
            ) : (
              <span className="flex h-full w-full items-center justify-center bg-[#e9e4d9] text-[#81786a]">
                {fallback ?? <FrameIcon className="size-8" strokeWidth={1.3} aria-hidden="true" />}
              </span>
            ))}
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
