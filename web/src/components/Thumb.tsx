import { useState, type ReactNode } from 'react'
import { ImageOff } from 'lucide-react'
import { appUrl } from '../lib/api'
import { cx } from '../lib/format'

/** Image thumbnail with a soft placeholder when the URL is missing or fails to load. */
export function Thumb({
  src,
  alt,
  className,
  imgClassName,
  rounded = 'rounded-[20px]',
  children,
  eager,
  fadeIn,
  fetchPriority,
}: {
  src: string | null | undefined
  alt: string
  className?: string
  imgClassName?: string
  rounded?: string
  children?: ReactNode
  eager?: boolean
  /** Fade the image in after it decodes, with a loading wash behind it. */
  fadeIn?: boolean
  fetchPriority?: 'high' | 'low' | 'auto'
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null)
  const url = src ? appUrl(src) : ''
  const failed = !url || failedSrc === url
  const loaded = loadedSrc === url
  return (
    <div className={cx('photo-frame isolate', rounded, className)}>
      {failed ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-[#ece8e3] text-[#9a948c]" aria-hidden="true">
          <ImageOff className="size-6 opacity-70" />
          <span className="text-[11px]">暂无预览</span>
        </div>
      ) : (
        <img
          key={url}
          src={url}
          alt={alt}
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={fetchPriority}
          decoding="async"
          onLoad={() => {
            if (fadeIn) setLoadedSrc(url)
          }}
          onError={() => setFailedSrc(url)}
          className={cx(
            'h-full w-full object-cover',
            fadeIn && 'transition-[opacity,transform] duration-300 ease-out',
            fadeIn && !loaded && 'opacity-0',
            imgClassName,
          )}
        />
      )}
      {fadeIn && !failed ? (
        <div
          className={cx(
            'photo-loading pointer-events-none absolute inset-0 transition-opacity duration-300 ease-out',
            loaded ? 'opacity-0' : 'opacity-100',
          )}
          aria-hidden="true"
        />
      ) : null}
      {children}
    </div>
  )
}
