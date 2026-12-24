import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Check, LoaderCircle, MoreHorizontal, MousePointer2, Plus, Star, X } from 'lucide-react'
import { Thumb } from '../Thumb'
import { cx, fmtBytes } from '../../lib/format'
import { useIsMobile } from '../../lib/hooks'
import type { MediaAsset } from '../../lib/types'
import { MobilePhotoGrid } from './MobilePhotoGrid'

type BusyAction = { id: string; action: 'cover' | 'remove' } | null
const EMPTY_SELECTION: ReadonlySet<string> = new Set()

interface AlbumMasonryProps {
  items: MediaAsset[]
  coverId: string | null
  canEdit: boolean
  busy: BusyAction
  selectionMode?: boolean
  selectedIds?: ReadonlySet<string>
  onToggleSelect?: (asset: MediaAsset) => void
  onLongPressSelect?: (asset: MediaAsset) => void
  onOpen: (asset: MediaAsset) => void
  onSetCover: (asset: MediaAsset) => void
  onRemove: (asset: MediaAsset) => void
  onAdd?: () => void
}

function photoRatio(asset: MediaAsset) {
  const width = Number(asset.width)
  const height = Number(asset.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 4 / 3
  return width / height
}

function columnCount(width: number) {
  if (width >= 1160) return 5
  if (width >= 880) return 4
  if (width >= 600) return 3
  return 2
}

/**
 * Original-aspect photo wall.
 *
 * CSS columns send the first row of photos down one column before moving to the next.
 * This places every tile in DOM order into the shortest column instead, using a 1px
 * grid track to express the measured height. The DOM stays in album order for keyboard
 * and screen-reader navigation; only the grid placement is calculated.
 */
export function AlbumMasonry({
  items,
  coverId,
  canEdit,
  busy,
  selectionMode = false,
  selectedIds,
  onToggleSelect,
  onLongPressSelect,
  onOpen,
  onSetCover,
  onRemove,
  onAdd,
}: AlbumMasonryProps) {
  const isMobile = useIsMobile()
  const gridRef = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<{ width: number; gap: number } | null>(null)

  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const measure = () => {
      const width = grid.getBoundingClientRect().width
      const gap = Number.parseFloat(getComputedStyle(grid).columnGap)
      const next = { width, gap: Number.isFinite(gap) ? gap : 16 }
      setLayout((previous) =>
        previous && Math.abs(previous.width - next.width) < 0.1 && Math.abs(previous.gap - next.gap) < 0.1 ? previous : next,
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [isMobile])

  if (isMobile) {
    return (
      <section aria-label="相册照片">
        <MobilePhotoGrid
          items={items}
          selectedIds={selectedIds ?? EMPTY_SELECTION}
          selectionMode={selectionMode}
          onOpen={onOpen}
          onToggleSelect={(asset) => onToggleSelect?.(asset)}
          onLongPressSelect={onLongPressSelect}
          coverId={coverId}
        />
      </section>
    )
  }

  const columns = layout ? columnCount(layout.width) : 0
  const columnWidth = layout ? Math.max(1, (layout.width - (columns - 1) * layout.gap) / columns) : 0
  const cursors = Array.from({ length: columns }, () => 1)

  const placeNext = (rowSpan: number) => {
    let column = 0
    for (let index = 1; index < cursors.length; index += 1) {
      if (cursors[index] < cursors[column]) column = index
    }
    const rowStart = cursors[column]
    cursors[column] += rowSpan + (layout?.gap ?? 0)
    return { column, rowStart, rowSpan }
  }

  const tiles =
    layout && columnWidth > 0
      ? items.map((asset) => {
          // The small gallery image keeps the original ratio. The thumbnail endpoint
          // is a 4:3 centre crop and must not be used on this wall.
          const rowSpan = Math.max(1, Math.ceil(columnWidth / photoRatio(asset)))
          return { asset, ...placeNext(rowSpan) }
        })
      : []

  const addRowSpan =
    layout && columnWidth > 0 && onAdd ? Math.min(224, Math.max(148, Math.round(columnWidth * 0.82))) : 0
  const addPlacement = addRowSpan > 0 ? placeNext(addRowSpan) : null

  const gridStyle: CSSProperties | undefined = layout
    ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: '1px' }
    : undefined

  return (
    <section aria-label="相册照片">
      <div className="mb-3 flex items-center justify-between gap-3 px-1 text-[12px] leading-4 text-quiet">
        <span>{selectionMode ? '点按照片勾选或取消' : '按原始画幅排布'}</span>
        {!selectionMode ? (
          <>
            <span className="photo-hint-hover items-center gap-1.5">
              <MousePointer2 className="size-3.5" aria-hidden="true" />
              移到照片上看详情
            </span>
            <span className="photo-hint-tap items-center gap-1.5">
              <MousePointer2 className="size-3.5" aria-hidden="true" />
              点按照片看详情
            </span>
          </>
        ) : null}
      </div>

      <div
        ref={gridRef}
        className="photo-wall grid w-full gap-x-3 md:gap-x-4 xl:gap-x-5"
        style={gridStyle}
      >
        {layout
          ? tiles.map(({ asset, ...placement }, index) => (
              <article
                key={asset.id}
                className={cx(
                  'photo-tile group relative min-w-0 transition-[z-index] hover:z-20 focus-within:z-20',
                  selectionMode && selectedIds?.has(asset.id)
                    ? 'rounded-[20px] ring-2 ring-[#0b57d0] ring-offset-2 ring-offset-canvas'
                    : !selectionMode && coverId === asset.id && 'rounded-[20px] ring-2 ring-[#e8c53a]/90 ring-offset-2 ring-offset-canvas',
                )}
                style={{ gridColumn: placement.column + 1, gridRow: `${placement.rowStart} / span ${placement.rowSpan}` }}
              >
                <PhotoTile
                  asset={asset}
                  isCover={coverId === asset.id}
                  canEdit={canEdit}
                  busy={busy}
                  selectionMode={selectionMode}
                  selected={!!selectionMode && !!selectedIds?.has(asset.id)}
                  onToggleSelect={onToggleSelect}
                  onOpen={onOpen}
                  onSetCover={onSetCover}
                  onRemove={onRemove}
                  eager={index < 4}
                  fetchPriority={index < 2 ? 'high' : 'auto'}
                />
              </article>
            ))
          : null}

        {layout && addPlacement && onAdd && !selectionMode ? (
          <button
            type="button"
            onClick={onAdd}
            style={{ gridColumn: addPlacement.column + 1, gridRow: `${addPlacement.rowStart} / span ${addPlacement.rowSpan}` }}
            className="group/add flex h-full min-h-0 w-full flex-col items-center justify-center gap-2 rounded-[20px] border border-dashed border-ink/10 bg-surface/65 text-muted shadow-soft transition-colors hover:border-ink/20 hover:bg-surface hover:text-ink"
          >
            <span className="flex size-10 items-center justify-center rounded-full bg-chip text-ink transition-colors group-hover/add:bg-primary">
              <Plus className="size-[18px]" aria-hidden="true" />
            </span>
            <span className="px-3 text-center text-[13px] leading-[18px] font-medium">继续添加照片</span>
          </button>
        ) : null}
      </div>
    </section>
  )
}

function PhotoTile({
  asset,
  isCover,
  canEdit,
  busy,
  selectionMode,
  selected,
  onToggleSelect,
  onOpen,
  onSetCover,
  onRemove,
  eager,
  fetchPriority,
}: {
  asset: MediaAsset
  isCover: boolean
  canEdit: boolean
  busy: BusyAction
  selectionMode: boolean
  selected: boolean
  onToggleSelect?: (asset: MediaAsset) => void
  onOpen: (asset: MediaAsset) => void
  onSetCover: (asset: MediaAsset) => void
  onRemove: (asset: MediaAsset) => void
  eager: boolean
  fetchPriority: 'high' | 'auto'
}) {
  const title = asset.title?.trim() || '未命名照片'
  const story = asset.story_text?.replace(/\s+/g, ' ').trim()
  const tags = (asset.tags || []).filter(Boolean)
  const ratio = photoRatio(asset)
  const showStory = ratio <= 1.65
  const showTags = ratio <= 1.05
  const width = Number(asset.width) > 0 ? Number(asset.width) : 4
  const height = Number(asset.height) > 0 ? Number(asset.height) : 3
  const dimensions = asset.width && asset.height ? `${asset.width} × ${asset.height}` : null
  const detailsId = `photo-details-${asset.id}`
  const isBusy = busy?.id === asset.id
  const somethingBusy = busy !== null
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const closeOutside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMenuOpen(false)
      menuTriggerRef.current?.focus()
    }
    window.addEventListener('pointerdown', closeOutside, true)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOutside, true)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!canEdit) setMenuOpen(false)
  }, [canEdit])

  useEffect(() => {
    if (selectionMode) setMenuOpen(false)
  }, [selectionMode])

  return (
    <>
      <button
        type="button"
        onClick={() => (selectionMode ? onToggleSelect?.(asset) : onOpen(asset))}
        aria-label={selectionMode ? `${selected ? '取消选择' : '选择'}照片 ${title}` : `查看 ${title} 详情`}
        aria-describedby={selectionMode ? undefined : detailsId}
        aria-pressed={selectionMode ? selected : undefined}
        className="relative block w-full rounded-[20px] text-left outline-none focus-visible:ring-2 focus-visible:ring-link focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
        style={{ aspectRatio: `${width} / ${height}` }}
      >
        <Thumb
          src={asset.gallery_url || asset.preview_url || asset.thumbnail_url}
          alt={title}
          eager={eager}
          fetchPriority={fetchPriority}
          fadeIn
          rounded="rounded-[20px]"
          className="h-full w-full rounded-[20px] shadow-soft ring-1 ring-black/[0.05] transition-shadow duration-300 group-hover:shadow-lift"
          imgClassName="transition-[opacity,transform] duration-500 ease-out group-hover:scale-[1.012]"
        />

        {selectionMode ? (
          <span
            aria-hidden="true"
            className={cx(
              'pointer-events-none absolute top-2 right-2 z-30 flex size-7 items-center justify-center rounded-full border-2 border-white shadow-soft transition-colors',
              selected ? 'bg-primary text-black' : 'bg-black/25 text-transparent',
            )}
          >
            <Check className="size-4" strokeWidth={3} />
          </span>
        ) : null}

        {!selectionMode && isCover ? (
          <span className="pointer-events-none absolute top-2 left-2 z-20 inline-flex items-center gap-1 rounded-full bg-white/92 px-2.5 py-1 text-[11px] leading-4 font-medium text-ink shadow-soft backdrop-blur-md">
            <Star className="size-3 fill-[#e8c53a] text-[#b8961f]" aria-hidden="true" />
            相册封面
          </span>
        ) : null}

        {/* Phones and tablets have no hover: keep just the title legible and let a tap
            open the existing full-detail dialog. */}
        <span className="photo-tile-touch-caption pointer-events-none absolute inset-x-0 bottom-0 z-10 rounded-b-[20px] bg-gradient-to-t from-ink/92 via-ink/55 to-transparent px-3 pt-10 pb-3 text-surface">
          <span className="line-clamp-2 text-[13px] leading-[18px] font-medium">{title}</span>
          {dimensions ? <span className="mt-1 block text-[10px] leading-3 text-white/70 tabular-nums">{dimensions}</span> : null}
        </span>

        {/* Pointer and keyboard detail card. It can rise above a very wide image rather
            than being clipped by the photo's rounded frame. */}
        <span
          id={detailsId}
          role="tooltip"
          className="photo-tile-details pointer-events-none absolute inset-x-2 bottom-2 z-10 block translate-y-2 rounded-[15px] bg-ink/90 px-3.5 py-3 text-surface opacity-0 shadow-[0_20px_45px_-20px_rgba(0,0,0,0.6)] ring-1 ring-white/10 backdrop-blur-xl transition-[opacity,transform] duration-200 ease-out group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100"
        >
          <span className="line-clamp-2 text-[15px] leading-[21px] font-medium tracking-[-0.01em]">{title}</span>
          {showStory && story ? (
            <span className="mt-1.5 line-clamp-2 text-[12px] leading-[18px] text-white/72">{story}</span>
          ) : null}
          {showTags && tags.length > 0 ? (
            <span className="mt-2 flex flex-wrap gap-1.5">
              {tags.slice(0, 2).map((tag) => (
                <span key={tag} className="max-w-full truncate rounded-full bg-white/10 px-2 py-0.5 text-[10px] leading-[15px] text-white/80">
                  {tag}
                </span>
              ))}
            </span>
          ) : null}
          <span className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-white/65 tabular-nums">
            {dimensions ? <span>{dimensions}</span> : null}
            {asset.original_bytes != null ? (
              <>
                <span aria-hidden="true" className="text-white/30">·</span>
                <span>{fmtBytes(asset.original_bytes)}</span>
              </>
            ) : null}
            {!showTags && tags[0] ? (
              <>
                <span aria-hidden="true" className="text-white/30">·</span>
                <span className="min-w-0 truncate">{tags[0]}</span>
              </>
            ) : null}
          </span>
        </span>
      </button>

      {canEdit && !selectionMode ? (
        <>
          {/* Fine pointers get the two frequent actions directly after hover/focus. */}
          <div className="photo-tile-actions absolute top-2 right-2 z-30 flex items-center gap-1.5">
            {!isCover ? (
              <button
                type="button"
                onClick={() => onSetCover(asset)}
                disabled={somethingBusy}
                aria-label={`把 ${title} 设为封面`}
                aria-busy={isBusy && busy?.action === 'cover'}
                title="设为封面"
                className="flex size-8 items-center justify-center rounded-full bg-ink/60 text-white ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-ink/85 disabled:cursor-not-allowed disabled:opacity-55"
              >
                {isBusy && busy?.action === 'cover' ? (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Star className="size-4" aria-hidden="true" />
                )}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => onRemove(asset)}
              disabled={somethingBusy}
              aria-label={`把 ${title} 移出相册`}
              aria-busy={isBusy && busy?.action === 'remove'}
              title="移出相册"
              className="flex size-8 items-center justify-center rounded-full bg-ink/60 text-white ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-danger disabled:cursor-not-allowed disabled:opacity-55"
            >
              {isBusy && busy?.action === 'remove' ? (
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <X className="size-4" aria-hidden="true" />
              )}
            </button>
          </div>

          {/* Touch has no hover, so one quiet trigger opens a labelled action sheet. */}
          <div ref={menuRef} className="photo-tile-more absolute top-2 right-2 z-30">
            <button
              ref={menuTriggerRef}
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-label={`管理 ${title}`}
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? `photo-menu-${asset.id}` : undefined}
              className="flex size-11 items-center justify-center rounded-full bg-white/85 text-ink shadow-soft ring-1 ring-black/5 backdrop-blur-md transition-colors active:bg-white"
            >
              {isBusy ? (
                <LoaderCircle className="size-[18px] animate-spin" aria-hidden="true" />
              ) : (
                <MoreHorizontal className="size-[18px]" aria-hidden="true" />
              )}
            </button>
            {menuOpen ? (
              <div
                id={`photo-menu-${asset.id}`}
                className="absolute top-[calc(100%+6px)] right-0 w-36 rounded-2xl border border-black/5 bg-surface p-1.5 text-ink shadow-float"
              >
                {isCover ? (
                  <div className="flex min-h-10 items-center gap-2 rounded-xl px-2.5 text-[12px] text-quiet">
                    <Star className="size-4 fill-[#e8c53a] text-[#b8961f]" aria-hidden="true" />
                    当前封面
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={somethingBusy}
                    onClick={() => {
                      setMenuOpen(false)
                      menuTriggerRef.current?.focus()
                      onSetCover(asset)
                    }}
                    className="flex min-h-11 w-full items-center gap-2 rounded-xl px-2.5 text-left text-[13px] font-medium transition-colors hover:bg-chip disabled:opacity-55"
                  >
                    <Star className="size-4" aria-hidden="true" />
                    设为封面
                  </button>
                )}
                <button
                  type="button"
                  disabled={somethingBusy}
                  onClick={() => {
                    setMenuOpen(false)
                    menuTriggerRef.current?.focus()
                    onRemove(asset)
                  }}
                  className="flex min-h-11 w-full items-center gap-2 rounded-xl px-2.5 text-left text-[13px] font-medium text-danger transition-colors hover:bg-danger/5 disabled:opacity-55"
                >
                  <X className="size-4" aria-hidden="true" />
                  移出相册
                </button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </>
  )
}
