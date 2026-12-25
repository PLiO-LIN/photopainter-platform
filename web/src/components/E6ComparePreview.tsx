import { useEffect, useRef, useState } from 'react'
import { Columns2, Eye, LoaderCircle, MoveHorizontal } from 'lucide-react'
import { cx } from '../lib/format'

export type FrameFinish = 'none' | 'walnut' | 'oak' | 'white' | 'charcoal'

const FINISHES: Array<{ id: FrameFinish; label: string; dot: string; bezel: string }> = [
  { id: 'none', label: '无框', dot: '#d8d5d0', bezel: 'bg-[#ede9e4] p-0' },
  { id: 'walnut', label: '胡桃', dot: '#4d3224', bezel: 'frame-bezel-walnut p-3 sm:p-4' },
  { id: 'oak', label: '白橡', dot: '#c8a37a', bezel: 'frame-bezel-oak p-3 sm:p-4' },
  { id: 'white', label: '哑白', dot: '#f3f1ed', bezel: 'frame-bezel-white p-3 sm:p-4' },
  { id: 'charcoal', label: '炭黑', dot: '#232426', bezel: 'frame-bezel-charcoal p-3 sm:p-4' },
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
  showBezelToggle = true,
  defaultMode = 'compare',
  className,
}: {
  previewDataUrl: string | null | undefined
  originalDataUrl?: string | null
  portrait?: boolean
  loading?: boolean
  colorHistogram?: Record<string, number> | null
  showBezelToggle?: boolean
  defaultMode?: 'compare' | 'e6' | 'original'
  className?: string
}) {
  const canCompare = !!previewDataUrl && !!originalDataUrl
  const [mode, setMode] = useState<'compare' | 'e6' | 'original'>(defaultMode)
  const [holdingOriginal, setHoldingOriginal] = useState(false)
  const [split, setSplit] = useState(50)
  const [finish, setFinish] = useState<FrameFinish>('none')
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

      {/* Stage */}
      <div
        className={cx(
          'relative mx-auto w-full overflow-hidden rounded-[20px] squircle transition-all duration-300',
          portrait ? 'max-w-[300px]' : 'max-w-full',
          finishObj.bezel,
        )}
      >
        <div
          ref={stageRef}
          className={cx(
            'relative w-full select-none overflow-hidden bg-[#ede9e4]',
            finish === 'none' ? 'rounded-[20px] squircle' : 'rounded-[10px] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.08)]',
            portrait ? 'frame-ratio-portrait' : 'frame-ratio',
            activeMode === 'compare' && canCompare && 'cursor-ew-resize touch-none',
          )}
          onPointerDown={(e) => {
            if (activeMode !== 'compare' || !canCompare) return
            draggingRef.current = true
            ;(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId)
            updateSplitFromClientX(e.clientX)
          }}
          onPointerMove={(e) => {
            if (!draggingRef.current) return
            updateSplitFromClientX(e.clientX)
          }}
          onPointerUp={() => {
            draggingRef.current = false
          }}
          onPointerCancel={() => {
            draggingRef.current = false
          }}
        >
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
                    className="pointer-events-none absolute inset-0 h-full w-full object-cover"
                    style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
                  />
                  {/* Divider line & knob */}
                  <div
                    className="pointer-events-none absolute inset-y-0 w-[2px] -translate-x-1/2 bg-white/95 shadow-[0_0_10px_rgba(0,0,0,0.45)]"
                    style={{ left: `${split}%` }}
                  >
                    <span className="absolute top-1/2 left-1/2 flex size-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white text-ink shadow-[0_2px_10px_rgba(0,0,0,0.28)]">
                      <MoveHorizontal className="size-4" aria-hidden="true" />
                    </span>
                  </div>
                  <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-full bg-black/50 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md">
                    原图
                  </span>
                  <span className="pointer-events-none absolute top-2.5 right-2.5 rounded-full bg-black/50 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md">
                    E6 六色
                  </span>
                </>
              ) : null}
              {showingOriginal && holdingOriginal ? (
                <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md">
                  原图 · 松开返回
                </span>
              ) : null}
            </>
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[13px] text-quiet">
              {loading ? '正在渲染…' : '暂无预览'}
            </div>
          )}

          {loading ? (
            <div className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white backdrop-blur-md">
              <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
              渲染中
            </div>
          ) : null}
        </div>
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
          <span className="text-[11px] leading-4 text-quiet">松开回到六色模拟</span>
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

      {previewDataUrl ? (
        <p className="text-[11px] leading-4 text-quiet">
          六色墨水在此设备上的屏幕模拟，不等于实体相框的纸张显色或实拍效果；原图对照使用压缩预览。
        </p>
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
              <span key={c.key} className="inline-flex items-center gap-1">
                <span
                  className={cx('size-2 rounded-full', c.border && 'ring-1 ring-black/15')}
                  style={{ backgroundColor: c.hex }}
                  aria-hidden="true"
                />
                <span className="tabular">{c.pct.toFixed(0)}%</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
