import { useEffect, useRef, useState } from 'react'
import { Columns2, Eye, LoaderCircle, MoveHorizontal } from 'lucide-react'
import { cx } from '../lib/format'
import { frameMatInsets, frameOuterAspect, screenAspect, screenInsetsInMat } from '../lib/frameGeometry'

export type FrameFinish = 'none' | 'walnut' | 'oak' | 'white' | 'charcoal'

const FINISHES: Array<{ id: FrameFinish; label: string; dot: string; bezel: string }> = [
  { id: 'none', label: '无框', dot: '#d8d5d0', bezel: '' },
  { id: 'oak', label: '原木', dot: '#d68954', bezel: 'frame-bezel-oak' },
  { id: 'walnut', label: '胡桃', dot: '#4d3224', bezel: 'frame-bezel-walnut' },
  { id: 'white', label: '哑白', dot: '#f3f1ed', bezel: 'frame-bezel-white' },
  { id: 'charcoal', label: '炭黑', dot: '#232426', bezel: 'frame-bezel-charcoal' },
]

const E6_SWATCH: Record<string, { label: string; hex: string; border?: boolean }> = {
  black: { label: '墨黑', hex: '#1d1d1b' },
  white: { label: '纸白', hex: '#f3efe6', border: true },
  yellow: { label: '明黄', hex: '#e8c53a' },
  red: { label: '朱红', hex: '#ae392d' },
  blue: { label: '群青', hex: '#2e5a8d' },
  green: { label: '松绿', hex: '#37734c' },
}

export function E6ComparePreview({
  previewDataUrl,
  originalDataUrl,
  portrait = false,
  loading = false,
  colorHistogram,
  showBezelToggle = false,
  defaultFinish = 'none',
  defaultMode = 'compare',
  className,
}: {
  previewDataUrl: string | null | undefined
  originalDataUrl?: string | null
  portrait?: boolean
  loading?: boolean
  colorHistogram?: Record<string, number> | null
  showBezelToggle?: boolean
  defaultFinish?: FrameFinish
  defaultMode?: 'compare' | 'e6' | 'original'
  className?: string
}) {
  const canCompare = !!previewDataUrl && !!originalDataUrl
  const [mode, setMode] = useState<'compare' | 'e6' | 'original'>(defaultMode)
  const [holdingOriginal, setHoldingOriginal] = useState(false)
  const [split, setSplit] = useState(50)
  const [dragging, setDragging] = useState(false)
  const [finish, setFinish] = useState<FrameFinish>(defaultFinish)
  const stageRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)

  const activeMode = !canCompare && mode !== 'e6' ? 'e6' : mode
  const showingOriginal = !!originalDataUrl && (activeMode === 'original' || holdingOriginal)
  const finishObj = FINISHES.find((f) => f.id === finish) || FINISHES[0]

  useEffect(() => {
    setHoldingOriginal(false)
  }, [activeMode, previewDataUrl, originalDataUrl, loading])

  function updateSplitFromClientX(clientX: number) {
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const pct = ((clientX - rect.left) / rect.width) * 100
    setSplit(Math.max(4, Math.min(96, Math.round(pct))))
  }

  const total = colorHistogram
    ? Object.values(colorHistogram).reduce((sum, v) => sum + (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0), 0)
    : 0
  const histEntries =
    colorHistogram && total > 0
      ? Object.entries(E6_SWATCH)
          .map(([k, meta]) => ({ key: k, pct: (Math.max(0, Number(colorHistogram[k] || 0)) / total) * 100, ...meta }))
          .filter((x) => x.pct > 0.2)
      : []
  const framed = finish !== 'none'

  const screenBody = (
    <>
      {previewDataUrl ? (
        <>
      {/* Base layer: E6 rendered image (or Original when original mode) */}
      <img
        src={showingOriginal && originalDataUrl ? originalDataUrl : previewDataUrl}
        alt={showingOriginal ? '原图预览' : 'E6 六色预览'}
        draggable={false}
        className="h-full w-full object-cover"
      />

      {/* Split overlay: Original clipped to left `split%` */}
      {activeMode === 'compare' && originalDataUrl && !holdingOriginal ? (
        <>
          <img
            src={originalDataUrl}
            alt="原图对比"
            draggable={false}
            className={cx(
              'pointer-events-none absolute inset-0 h-full w-full object-cover',
              !dragging && 'transition-[clip-path] duration-150 ease-out',
            )}
            style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
          />
          {/* Precision divider line & tactile loupe handle */}
          <div
            className={cx(
              'pointer-events-none absolute inset-y-0 w-[2px] -translate-x-1/2 bg-white/95 shadow-[0_0_12px_rgba(0,0,0,0.45)]',
              !dragging && 'transition-[left] duration-150 ease-out',
            )}
            style={{ left: `${split}%` }}
          >
            <span
              className={cx(
                'absolute top-1/2 left-1/2 flex size-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white text-ink ring-1 ring-black/8 transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                dragging
                  ? 'scale-110 shadow-[0_8px_22px_-4px_rgba(23,42,58,0.45)]'
                  : 'shadow-[0_3px_12px_rgba(23,42,58,0.28)] group-hover/stage:scale-105',
              )}
            >
              <MoveHorizontal className="size-4" strokeWidth={2.1} aria-hidden="true" />
            </span>
          </div>
          <span
            className={cx(
              'pointer-events-none absolute top-2.5 left-2.5 rounded-full bg-black/52 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md transition-opacity duration-200',
              split < 22 ? 'opacity-0' : 'opacity-100',
            )}
          >
            原图
          </span>
          <span
            className={cx(
              'pointer-events-none absolute top-2.5 right-2.5 rounded-full bg-black/52 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md transition-opacity duration-200',
              split > 78 ? 'opacity-0' : 'opacity-100',
            )}
          >
            E6 六色
          </span>
        </>
      ) : null}
      {showingOriginal && holdingOriginal ? (
        <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md">
          原图
        </span>
      ) : null}
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center text-[13px] text-muted">
          {loading ? '正在渲染…' : '暂无预览'}
        </div>
      )}
      {loading ? (
        <div className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white backdrop-blur-md">
          <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
          渲染中
        </div>
      ) : null}
    </>
  )

  return (
    <div className={cx('flex flex-col gap-3', className)}>
      {/* Top compact mode & frame toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {canCompare ? (
          <div className="inline-flex items-center gap-0.5 rounded-[12px] squircle bg-chip p-0.5" role="group" aria-label="预览模式">
            {(
              [
                ['compare', '对比'],
                ['e6', 'E6 效果'],
                ['original', '原图'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setMode(id)}
                className={cx(
                  'h-7 rounded-[9px] squircle px-2.5 text-[12px] transition-all',
                  activeMode === id ? 'bg-surface font-medium text-ink shadow-[0_1px_3px_rgba(23,42,58,0.12)]' : 'text-muted hover:text-ink',
                )}
              >
                {id === 'compare' ? <Columns2 className="mr-1 inline size-3.5 align-[-2px]" aria-hidden="true" /> : null}
                {label}
              </button>
            ))}
          </div>
        ) : (
          <span className="text-[12px] font-medium text-muted">E6 预览</span>
        )}

        {showBezelToggle ? (
          <div className="flex items-center gap-2" role="group" aria-label="画框边框">
            {FINISHES.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFinish(f.id)}
                title={f.label}
                aria-label={`画框：${f.label}`}
                aria-pressed={finish === f.id}
                className={cx(
                  'flex size-6 items-center justify-center rounded-full transition-transform',
                  finish === f.id ? 'scale-110 ring-2 ring-ink ring-offset-1 ring-offset-surface' : 'opacity-75 hover:opacity-100',
                )}
                style={{ backgroundColor: f.dot }}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Stage: measured 214×154 mm outer frame, 174×114 mm paper mat, 160×96 mm display. */}
      <div
        className={cx(
          'relative mx-auto w-full overflow-hidden transition-all duration-300',
          framed ? 'rounded-[2px]' : 'rounded-[16px] squircle',
          portrait ? 'max-w-[300px]' : 'max-w-full',
          finishObj.bezel,
        )}
        style={{ aspectRatio: framed ? frameOuterAspect(portrait) : screenAspect(portrait) }}
      >
        {framed ? (
          <>
            <svg
              className="pointer-events-none absolute inset-0 h-full w-full"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <line x1="0" y1="0" x2={portrait ? '12.987' : '9.346'} y2={portrait ? '9.346' : '12.987'} stroke="rgba(90,45,16,0.26)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
              <line x1="100" y1="0" x2={portrait ? '87.013' : '90.654'} y2={portrait ? '9.346' : '12.987'} stroke="rgba(90,45,16,0.26)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
              <line x1="0" y1="100" x2={portrait ? '12.987' : '9.346'} y2={portrait ? '90.654' : '87.013'} stroke="rgba(90,45,16,0.32)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
              <line x1="100" y1="100" x2={portrait ? '87.013' : '90.654'} y2={portrait ? '90.654' : '87.013'} stroke="rgba(90,45,16,0.32)" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
            </svg>
            <div
              className="absolute overflow-hidden bg-[#ffffff]"
              style={{
                ...frameMatInsets(portrait),
                boxShadow:
                  'inset 0 2.5px 6px rgba(68,36,14,0.26), inset 2px 0 5px rgba(68,36,14,0.14), inset -1px -1px 3px rgba(68,36,14,0.1)',
              }}
            >
              <div
                ref={stageRef}
                className={cx(
                  'group/stage absolute overflow-hidden bg-[#eae9e6] select-none',
                  activeMode === 'compare' && canCompare && 'cursor-ew-resize touch-none',
                )}
                style={{
                  ...screenInsetsInMat(portrait),
                  boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.08), inset 0 1px 2px rgba(0,0,0,0.07)',
                }}
                onPointerDown={(e) => {
                  if (activeMode !== 'compare' || !canCompare) return
                  draggingRef.current = true
                  setDragging(true)
                  ;(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId)
                  updateSplitFromClientX(e.clientX)
                }}
                onPointerMove={(e) => {
                  if (!draggingRef.current) return
                  updateSplitFromClientX(e.clientX)
                }}
                onPointerUp={() => {
                  draggingRef.current = false
                  setDragging(false)
                }}
                onPointerCancel={() => {
                  draggingRef.current = false
                  setDragging(false)
                }}
              >
                {screenBody}
              </div>
            </div>
          </>
        ) : (
          <div
            ref={stageRef}
            className={cx(
              'group/stage relative h-full w-full overflow-hidden rounded-[20px] squircle bg-[#ede9e4] select-none',
              activeMode === 'compare' && canCompare && 'cursor-ew-resize touch-none',
            )}
            onPointerDown={(e) => {
              if (activeMode !== 'compare' || !canCompare) return
              draggingRef.current = true
              setDragging(true)
              ;(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId)
              updateSplitFromClientX(e.clientX)
            }}
            onPointerMove={(e) => {
              if (!draggingRef.current) return
              updateSplitFromClientX(e.clientX)
            }}
            onPointerUp={() => {
              draggingRef.current = false
              setDragging(false)
            }}
            onPointerCancel={() => {
              draggingRef.current = false
              setDragging(false)
            }}
          >
            {screenBody}
          </div>
        )}

      </div>

      {canCompare && activeMode !== 'original' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-pressed={holdingOriginal}
            className={cx(
              'inline-flex h-9 select-none touch-none items-center gap-2 rounded-full px-3.5 text-[12px] font-medium transition-colors',
              holdingOriginal ? 'bg-ink text-white' : 'bg-chip text-ink hover:bg-chip-strong',
            )}
            onPointerDown={(e) => {
              e.preventDefault()
              e.currentTarget.setPointerCapture(e.pointerId)
              setHoldingOriginal(true)
            }}
            onPointerUp={() => setHoldingOriginal(false)}
            onPointerCancel={() => setHoldingOriginal(false)}
            onLostPointerCapture={() => setHoldingOriginal(false)}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault()
                setHoldingOriginal(true)
              }
            }}
            onKeyUp={(e) => {
              if (e.key === ' ' || e.key === 'Enter') setHoldingOriginal(false)
            }}
            onBlur={() => setHoldingOriginal(false)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Eye className="size-4" aria-hidden="true" />
            {holdingOriginal ? '正在看原图' : '按住看原图'}
          </button>
        </div>
      ) : null}

      {/* Keyboard accessible compare slider when comparing */}
      {activeMode === 'compare' && canCompare ? (
        <input
          type="range"
          min={4}
          max={96}
          value={split}
          onChange={(e) => setSplit(Number(e.target.value))}
          aria-label="原图与 E6 对比位置（左侧原图，右侧六色模拟）"
          className="range-sky -mt-1 w-full"
          style={{ ['--range-fill' as string]: `${split}%` }}
        />
      ) : null}

      {/* Six-color ink histogram bar */}
      {histEntries.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-chip">
            {histEntries.map((c) => (
              <div
                key={c.key}
                style={{ width: `${c.pct}%`, backgroundColor: c.hex }}
                title={`${c.label} ${c.pct.toFixed(1)}%`}
                className="h-full transition-[width] duration-500"
              />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-quiet">
            {histEntries.map((c) => (
              <span key={c.key} title={`${c.label} ${c.pct.toFixed(1)}%`} className="inline-flex items-center gap-1.5">
                <span
                  className={cx('size-2.5 rounded-full transition-transform duration-200 hover:scale-125', c.border && 'ring-1 ring-black/15')}
                  style={{ backgroundColor: c.hex }}
                  aria-hidden="true"
                />
                <span>{c.label}</span>
                <span className="tabular text-ink/80">{c.pct.toFixed(0)}%</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
