import { Check, Music2, Star } from 'lucide-react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Thumb } from '../Thumb'
import { cx, fmtDuration } from '../../lib/format'
import { useLongPress } from '../../lib/useLongPress'
import type { MediaAsset } from '../../lib/types'

interface MobilePhotoGridProps {
  items: MediaAsset[]
  selectedIds: ReadonlySet<string>
  selectionMode: boolean
  onOpen: (asset: MediaAsset) => void
  onToggleSelect: (asset: MediaAsset) => void
  onLongPressSelect?: (asset: MediaAsset) => void
  coverId?: string | null
  showTrash?: boolean
}

/**
 * Phone-gallery style square grid: three edge-to-edge columns, tiny gutters, no card
 * chrome. A long press starts multi-select; a normal tap opens the full detail dialog.
 */
export function MobilePhotoGrid({
  items,
  selectedIds,
  selectionMode,
  onOpen,
  onToggleSelect,
  onLongPressSelect,
  coverId = null,
  showTrash = false,
}: MobilePhotoGridProps) {
  return (
    <div className="-mx-4 grid grid-cols-3 gap-[2px] bg-canvas" aria-label="照片网格">
      {items.map((asset, index) => (
        <MobilePhotoCell
          key={asset.id}
          asset={asset}
          selected={selectionMode && selectedIds.has(asset.id)}
          selectionMode={selectionMode}
          isCover={coverId === asset.id}
          showTrash={showTrash}
          eager={index < 9}
          fetchPriority={index < 3 ? 'high' : 'auto'}
          onOpen={onOpen}
          onToggleSelect={onToggleSelect}
          onLongPressSelect={onLongPressSelect}
        />
      ))}
    </div>
  )
}

function MobilePhotoCell({
  asset,
  selected,
  selectionMode,
  isCover,
  showTrash,
  eager,
  fetchPriority,
  onOpen,
  onToggleSelect,
  onLongPressSelect,
}: {
  asset: MediaAsset
  selected: boolean
  selectionMode: boolean
  isCover: boolean
  showTrash: boolean
  eager: boolean
  fetchPriority: 'high' | 'auto'
  onOpen: (asset: MediaAsset) => void
  onToggleSelect: (asset: MediaAsset) => void
  onLongPressSelect?: (asset: MediaAsset) => void
}) {
  const title = asset.title?.trim() || (asset.media_type === 'audio' ? '未命名语音' : '未命名照片')
  const isAudio = asset.media_type === 'audio'
  const isTrashed = showTrash || asset.status === 'trashed'
  const longPress = useLongPress({
    onLongPress: onLongPressSelect ? () => onLongPressSelect(asset) : undefined,
    enabled: !selectionMode && !!onLongPressSelect,
  })

  function handleClick(event: ReactMouseEvent<HTMLButtonElement>) {
    if (longPress.consumeClick()) {
      event.preventDefault()
      return
    }
    if (selectionMode) onToggleSelect(asset)
    else onOpen(asset)
  }

  return (
    <button
      type="button"
      {...longPress.bind}
      onClick={handleClick}
      aria-label={
        selectionMode ? `${selected ? '取消选择' : '选择'} ${title}` : `查看 ${title} 详情`
      }
      aria-pressed={selectionMode ? selected : undefined}
      className="relative block aspect-square w-full touch-manipulation overflow-hidden bg-chip text-left outline-none select-none [-webkit-touch-callout:none] focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-link"
    >
      {isAudio ? (
        <span className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_55%,#f4efe8)] text-[#23445c]">
          <Music2 className="size-6" aria-hidden="true" />
          <span className="tabular text-[11px]">{fmtDuration(asset.duration_ms)}</span>
        </span>
      ) : (
        <Thumb
          src={asset.thumbnail_url || asset.preview_url || asset.gallery_url}
          alt={title}
          rounded=""
          eager={eager}
          fetchPriority={fetchPriority}
          fadeIn
          className={cx('h-full w-full', isTrashed && 'opacity-65 saturate-50')}
        />
      )}

      {isCover && !selectionMode ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-1.5 flex size-5 items-center justify-center rounded-full bg-white/92 text-ink shadow-soft backdrop-blur-md"
        >
          <Star className="size-3 fill-[#e8c53a] text-[#b8961f]" />
        </span>
      ) : null}

      {isTrashed ? (
        <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-2 py-0.5 text-[10px] leading-4 text-white backdrop-blur-sm">
          回收站
        </span>
      ) : null}

      {selectionMode ? (
        <span
          aria-hidden="true"
          className={cx(
            'pointer-events-none absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full border-2 border-white shadow-soft transition-colors',
            selected ? 'bg-primary text-black' : 'bg-black/20 text-transparent',
          )}
        >
          <Check className="size-3.5" strokeWidth={3} />
        </span>
      ) : null}
    </button>
  )
}
