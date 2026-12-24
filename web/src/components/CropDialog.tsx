import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Crop as CropIcon, X } from 'lucide-react'
import { Button } from './ui'
import { cx } from '../lib/format'
import { displayRectToSourceCrop, FULL_CROP, normalizeCropRect, quantizeCropRect, sourceCropToDisplayRect, displaySizeForRotation, type CropRotation } from '../lib/crop'
import { useBodyScrollLock } from '../lib/hooks'
import type { PhotoPresetCrop } from '../lib/types'

export type AspectKey = 'free' | 'orig' | '5:3' | '3:5' | '1:1' | '16:9'
type Handle = 'move' | 'nw' | 'ne' | 'sw' | 'se'

const ASPECTS: Array<{ id: AspectKey; label: string; ratio?: number }> = [
  { id: 'free', label: '自由' },
  { id: 'orig', label: '原图' },
  { id: '5:3', label: '5:3 横' },
  { id: '3:5', label: '3:5 竖' },
  { id: '1:1', label: '1:1 方' },
  { id: '16:9', label: '16:9 宽' },
]

// Keep a little safety margin above the backend's 16px minimum so six-decimal
// rounding down can never turn a valid selection into a rejected crop.
const MIN_CROP_PX = 17

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

function aspectRatioFor(key: AspectKey, dw: number, dh: number): number | null {
  if (key === 'free') return null
  if (key === 'orig') return dw / Math.max(1, dh)
  if (key === '5:3') return 5 / 3
  if (key === '3:5') return 3 / 5
  if (key === '1:1') return 1
  return 16 / 9
}

/**
 * Resize a display-normalized crop from a corner handle. Pointer deltas are
 * normalized to the displayed frame; pixel dimensions give a stable aspect
 * ratio independent of CSS size. The opposite corner remains anchored.
 */
function resizeRect(
  start: PhotoPresetCrop,
  handle: Handle,
  dxNorm: number,
  dyNorm: number,
  ratio: number | null,
  dw: number,
  dh: number,
): PhotoPresetCrop {
  if (handle === 'move') {
    return {
      x: clamp(start.x + dxNorm, 0, 1 - start.w),
      y: clamp(start.y + dyNorm, 0, 1 - start.h),
      w: start.w,
      h: start.h,
    }
  }
  const left = start.x * dw
  const top = start.y * dh
  const right = (start.x + start.w) * dw
  const bottom = (start.y + start.h) * dh
  const dx = dxNorm * dw
  const dy = dyNorm * dh
  const movingW = handle === 'nw' || handle === 'sw'
  const movingN = handle === 'nw' || handle === 'ne'
  const minW = Math.min(dw, MIN_CROP_PX)
  const minH = Math.min(dh, MIN_CROP_PX)

  if (ratio === null) {
    let l = left
    let r = right
    let t = top
    let b = bottom
    if (movingW) l = clamp(left + dx, 0, right - minW)
    else r = clamp(right + dx, left + minW, dw)
    if (movingN) t = clamp(top + dy, 0, bottom - minH)
    else b = clamp(bottom + dy, top + minH, dh)
    return {
      x: l / dw,
      y: t / dh,
      w: (r - l) / dw,
      h: (b - t) / dh,
    }
  }

  // For a fixed ratio, both pointer axes can drive the size. Take the larger
  // requested span so dragging either right or down expands the selection.
  const desiredW = movingW ? right - (left + dx) : right + dx - left
  const desiredH = movingN ? bottom - (top + dy) : bottom + dy - top
  const minRatioW = Math.max(minW, ratio * minH)
  const maxW = movingW ? right : dw - left
  const maxH = movingN ? bottom : dh - top
  let w = Math.max(desiredW, desiredH * ratio, minRatioW)
  let h = w / ratio
  if (w > maxW) {
    w = maxW
    h = w / ratio
  }
  if (h > maxH) {
    h = maxH
    w = h * ratio
  }
  const x = movingW ? right - w : left
  const y = movingN ? bottom - h : top
  return { x: x / dw, y: y / dh, w: w / dw, h: h / dh }
}

export function CropDialog({
  src,
  width,
  height,
  rotate = 0,
  flipH = false,
  flipV = false,
  initialCrop,
  onCancel,
  onApply,
}: {
  src: string
  width: number
  height: number
  rotate?: CropRotation
  flipH?: boolean
  flipV?: boolean
  initialCrop: PhotoPresetCrop | null
  onCancel: () => void
  onApply: (crop: PhotoPresetCrop, aspect: AspectKey) => void
}) {
  const titleId = useId()
  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const cleanupDragRef = useRef<(() => void) | null>(null)
  const onCancelRef = useRef(onCancel)
  const srcWidth = Math.max(1, width || 800)
  const srcHeight = Math.max(1, height || 480)
  const display = useMemo(() => displaySizeForRotation(srcWidth, srcHeight, rotate), [srcWidth, srcHeight, rotate])
  const dw = display.width
  const dh = display.height
  const [rect, setRect] = useState<PhotoPresetCrop>(() =>
    sourceCropToDisplayRect(normalizeCropRect(initialCrop) ?? FULL_CROP, rotate, flipH, flipV),
  )
  const [aspect, setAspect] = useState<AspectKey>('free')
  const [dragging, setDragging] = useState<Handle | null>(null)
  const dragRef = useRef<{ pointerId: number; handle: Handle; startX: number; startY: number; startRect: PhotoPresetCrop; ratio: number | null } | null>(null)
  const [imageState, setImageState] = useState<'loading' | 'ready' | 'error'>('loading')

  useBodyScrollLock(true)
  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])

  // Keep focus inside the crop dialog while it is layered above the editor.
  // Capture-phase Escape handling also prevents the parent modal from closing.
  useEffect(() => {
    const dialog = dialogRef.current
    const previous = document.activeElement as HTMLElement | null
    const timer = window.setTimeout(() => dialog?.focus(), 30)
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        onCancelRef.current()
        return
      }
      if (event.key !== 'Tab' || !dialog) return
      event.stopImmediatePropagation()
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => el.offsetParent !== null)
      if (focusables.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === dialog || !dialog.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKeyDown, true)
      if (previous && previous.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => () => cleanupDragRef.current?.(), [])

  // Render the oriented source into a canvas. Drawing after rotation/flip makes
  // the selection overlay match exactly what the editor will send to the server.
  useEffect(() => {
    let alive = true
    setImageState('loading')
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => {
      if (!alive) return
      const canvas = canvasRef.current
      if (!canvas) {
        setImageState('error')
        return
      }
      const ctx = canvas.getContext('2d')
      const naturalW = image.naturalWidth || srcWidth
      const naturalH = image.naturalHeight || srcHeight
      const scale = Math.min(1, 1400 / Math.max(naturalW, naturalH))
      const sw = naturalW * scale
      const sh = naturalH * scale
      const orientedW = rotate === 90 || rotate === 270 ? sh : sw
      const orientedH = rotate === 90 || rotate === 270 ? sw : sh
      canvas.width = Math.max(1, Math.round(orientedW))
      canvas.height = Math.max(1, Math.round(orientedH))
      if (!ctx) {
        setImageState('error')
        return
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.save()
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1)
      ctx.rotate((rotate * Math.PI) / 180)
      ctx.drawImage(image, -sw / 2, -sh / 2, sw, sh)
      ctx.restore()
      setImageState('ready')
    }
    image.onerror = () => {
      if (alive) setImageState('error')
    }
    image.src = src
    return () => {
      alive = false
      image.onload = null
      image.onerror = null
    }
  }, [src, rotate, flipH, flipV, srcWidth, srcHeight])

  const ratio = aspectRatioFor(aspect, dw, dh)
  const sourceCrop = useMemo(() => quantizeCropRect(displayRectToSourceCrop(rect, rotate, flipH, flipV)), [rect, rotate, flipH, flipV])
  const validSourceCrop = normalizeCropRect(sourceCrop)
  const validCrop = !!validSourceCrop && validSourceCrop.w * srcWidth >= 16 && validSourceCrop.h * srcHeight >= 16
  const selectionPx = { w: Math.round(rect.w * dw), h: Math.round(rect.h * dh) }

  function stopDragging() {
    dragRef.current = null
    setDragging(null)
    cleanupDragRef.current?.()
    cleanupDragRef.current = null
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, handle: Handle) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const stage = stageRef.current
    if (!stage) return
    cleanupDragRef.current?.()
    const bounds = stage.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return
    dragRef.current = {
      pointerId: event.pointerId,
      handle,
      startX: clamp((event.clientX - bounds.left) / bounds.width, 0, 1),
      startY: clamp((event.clientY - bounds.top) / bounds.height, 0, 1),
      startRect: rect,
      ratio,
    }
    setDragging(handle)
    const move = (ev: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || ev.pointerId !== drag.pointerId) return
      const area = stageRef.current?.getBoundingClientRect()
      if (!area || area.width <= 0 || area.height <= 0) return
      ev.preventDefault()
      const x = clamp((ev.clientX - area.left) / area.width, 0, 1)
      const y = clamp((ev.clientY - area.top) / area.height, 0, 1)
      setRect(resizeRect(drag.startRect, drag.handle, x - drag.startX, y - drag.startY, drag.ratio, dw, dh))
    }
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== dragRef.current?.pointerId) return
      stopDragging()
    }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    cleanupDragRef.current = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }

  function chooseAspect(next: AspectKey) {
    setAspect(next)
    const nextRatio = aspectRatioFor(next, dw, dh)
    if (nextRatio === null) return
    let w = dw
    let h = w / nextRatio
    if (h > dh) {
      h = dh
      w = h * nextRatio
    }
    setRect({ x: (dw - w) / 2 / dw, y: (dh - h) / 2 / dh, w: w / dw, h: h / dh })
  }

  function handleSelectionKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 20 : 2
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
    setRect((current) => resizeRect(current, 'move', dx / dw, dy / dh, null, dw, dh))
  }

  function handleCornerKey(event: ReactKeyboardEvent<HTMLButtonElement>, handle: Handle) {
    const step = event.shiftKey ? 20 : 2
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
    setRect((current) => resizeRect(current, handle, dx / dw, dy / dh, ratio, dw, dh))
  }

  const handleLabels: Record<Exclude<Handle, 'move'>, string> = {
    nw: '左上角缩放裁切',
    ne: '右上角缩放裁切',
    sw: '左下角缩放裁切',
    se: '右下角缩放裁切',
  }
  const handleClasses: Record<Exclude<Handle, 'move'>, string> = {
    nw: 'left-0 top-0',
    ne: 'right-0 top-0',
    sw: 'left-0 bottom-0',
    se: 'right-0 bottom-0',
  }
  const handleCursors: Record<Exclude<Handle, 'move'>, string> = {
    nw: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    se: 'nwse-resize',
  }
  const stageStyle: CSSProperties = {
    aspectRatio: `${dw} / ${dh}`,
    maxWidth: `min(100%, ${(58 * dw / dh).toFixed(3)}vh)`,
    touchAction: 'none',
  }
  const buttonStyle: CSSProperties = { touchAction: 'none' }

  return createPortal(
    <div
      className="dialog-backdrop fixed inset-0 z-[100] flex items-end justify-center p-0 md:items-center md:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative flex max-h-[94dvh] w-full flex-col overflow-hidden rounded-t-[28px] squircle bg-surface shadow-lift outline-none md:max-w-[980px] md:rounded-[28px]"
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-4 pb-3 md:px-7 md:pt-5 md:pb-4">
          <div className="min-w-0">
            <h2 id={titleId} className="flex items-center gap-2 text-[20px] leading-7 font-[460] tracking-[-0.01em] text-ink md:text-[22px]">
              <CropIcon className="size-5" aria-hidden="true" />
              自定义裁切
            </h2>
            <p className="mt-1 text-[13px] leading-5 text-quiet text-pretty">
              拖动选框或四角手柄调整取景；旋转和翻转会同步显示，只影响成片，不会改动原图。
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="关闭自定义裁切"
            className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-chip hover:text-ink"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>

        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-5 pb-4 md:px-7">
          <div className="flex min-h-[160px] items-center justify-center rounded-[20px] bg-canvas p-2 md:p-4">
            <div
              ref={stageRef}
              className="relative w-full select-none overflow-hidden rounded-[14px] bg-[#15171a] shadow-soft"
              style={stageStyle}
            >
              <canvas ref={canvasRef} className="block h-full w-full" aria-hidden="true" />
              {imageState !== 'ready' ? (
                <div className="absolute inset-0 flex items-center justify-center px-5 text-center text-[13px] text-white/85">
                  {imageState === 'error' ? '图片加载失败，请关闭后重试。' : '正在准备裁切预览…'}
                </div>
              ) : null}
              <div className="pointer-events-none absolute inset-0">
                <div
                  role="group"
                  tabIndex={0}
                  aria-label={`裁切选区，当前宽 ${selectionPx.w} 像素、高 ${selectionPx.h} 像素。方向键移动选区，按住 Shift 加速。`}
                  onPointerDown={(event) => beginDrag(event, 'move')}
                  onKeyDown={handleSelectionKey}
                  className={cx(
                    'pointer-events-auto absolute cursor-move border-2 border-white shadow-[0_0_0_9999px_rgba(8,10,12,0.68)] outline-none focus-visible:ring-2 focus-visible:ring-[#8bc8ff]',
                    dragging === 'move' && 'border-[#8bc8ff]',
                  )}
                  style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
                >
                  <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                    <span className="absolute top-0 bottom-0 left-1/3 w-px bg-white/45" />
                    <span className="absolute top-0 right-1/3 bottom-0 w-px bg-white/45" />
                    <span className="absolute top-1/3 right-0 left-0 h-px bg-white/45" />
                    <span className="absolute right-0 bottom-1/3 left-0 h-px bg-white/45" />
                  </div>
                  {(Object.keys(handleLabels) as Array<Exclude<Handle, 'move'>>).map((handle) => (
                    <button
                      key={handle}
                      type="button"
                      aria-label={handleLabels[handle]}
                      onPointerDown={(event) => beginDrag(event, handle)}
                      onKeyDown={(event) => handleCornerKey(event, handle)}
                      className={cx(
                        'absolute flex size-8 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[#8bc8ff]',
                        handleClasses[handle],
                        dragging === handle && 'bg-white/10',
                      )}
                      style={{ ...buttonStyle, cursor: handleCursors[handle] }}
                    >
                      <span className="size-2.5 rounded-full border border-white/70 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.5)]" aria-hidden="true" />
                    </button>
                  ))}
                  <span className="pointer-events-none absolute top-1.5 left-1.5 rounded-full bg-black/55 px-1.5 py-0.5 text-[10px] text-white/85 tabular">
                    {selectionPx.w}×{selectionPx.h}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="裁切比例">
              {ASPECTS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={aspect === option.id}
                  onClick={() => chooseAspect(option.id)}
                  className={cx(
                    'h-8 rounded-full px-3 text-[12px] font-medium transition-colors',
                    aspect === option.id ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <span className="text-[11px] text-quiet tabular">
              左 {Math.round(rect.x * 100)}% · 上 {Math.round(rect.y * 100)}% · 宽 {Math.round(rect.w * 100)}% · 高 {Math.round(rect.h * 100)}%
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-4 text-quiet">
            可选固定比例，或保持「自由」任意框选。方向键每次微调 2px，按住 Shift 为 20px；最小裁切为 16px。
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 bg-canvas/70 px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] md:px-7 md:py-4">
          <span className="text-[12px] text-quiet tabular">
            裁切尺寸 <span className="font-medium text-ink">{selectionPx.w} × {selectionPx.h}</span> px
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onCancel}>
              取消
            </Button>
            <Button type="button" variant="primary" size="sm" disabled={!validCrop || imageState !== 'ready'} onClick={() => validSourceCrop && validCrop && onApply(validSourceCrop, aspect)}>
              应用裁切
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
