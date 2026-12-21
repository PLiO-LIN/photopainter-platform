import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Check,
  Download,
  Frame as FrameIcon,
  Image as ImageIcon,
  Palette,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  SendHorizontal,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from 'lucide-react'
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  InlineNotice,
  Input,
  PageHeader,
  SectionHeader,
  Select,
  Spinner,
  ToggleRow,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtBytes, fmtDateTime, fmtTime, timeAgo } from '../lib/format'
import { useAsync, useDebounced, useDocumentTitle } from '../lib/hooks'
import type { DeviceSummary, Frame, MediaAsset, StudioPreset, StudioRenderResult, TemplateDef } from '../lib/types'

/* ------------------------------------------------------------------ constants */

type CaptionAlign = 'left' | 'center' | 'right'
type Orientation = 0 | 90 | 180 | 270
type Dither = 'floyd_steinberg' | 'atkinson'

interface EditState {
  brightness: number
  contrast: number
  saturation: number
  sharpness: number
}

const EDIT_DEFAULTS: EditState = { brightness: 0, contrast: 0, saturation: 0, sharpness: 0 }
const nowMs = (): number => Date.now()
const ORIENTATIONS: Array<{ value: Orientation; label: string; hint: string }> = [
  { value: 0, label: '0°', hint: '横屏正向' },
  { value: 90, label: '90°', hint: '竖屏' },
  { value: 180, label: '180°', hint: '倒置' },
  { value: 270, label: '270°', hint: '竖屏反向' },
]
const DITHER_OPTIONS: Array<{ value: Dither; label: string }> = [
  { value: 'floyd_steinberg', label: 'Floyd–Steinberg · 细腻渐变' },
  { value: 'atkinson', label: 'Atkinson · 更硬朗的对比' },
]
const DITHER_NAMES: Record<string, string> = {
  floyd_steinberg: 'Floyd–Steinberg',
  atkinson: 'Atkinson',
}
const STYLE_SLIDERS: Array<{ key: keyof EditState; label: string; hint: string }> = [
  { key: 'brightness', label: '亮度', hint: '提亮或压暗整体画面' },
  { key: 'contrast', label: '对比度', hint: '增强明暗边界，让六色分层更明显' },
  { key: 'saturation', label: '饱和度', hint: '调整色彩浓淡；E6 只有六种墨水' },
  { key: 'sharpness', label: '锐度', hint: '强化边缘细节，适合建筑与文字' },
]
const TEMPLATE_CATEGORY: Record<string, string> = {
  photo: '影像',
  editorial: '编辑',
  minimal: '极简',
  handmade: '手作',
  collage: '拼贴',
  utility: '实用',
  story: '故事',
}

/**
 * Mirror of backend/app/services/templates.py TEMPLATE_DEFS, used only when a deployed
 * server returns an error for GET /templates. Rendering itself always goes to the real API.
 */
const COMMON_PARAMS: TemplateDef['params_schema'] = {
  type: 'object',
  properties: {
    caption_align: { type: 'string', enum: ['left', 'center', 'right'], default: 'left', label: '标题对齐' },
    show_caption: { type: 'boolean', default: true, label: '显示标题与故事' },
  },
}
function fallbackDef(id: string, name: string, description: string, category: string, accent: string, supports_gallery = false): TemplateDef {
  return { id, name, description, category, accent, params_schema: COMMON_PARAMS, supports_gallery }
}
const FALLBACK_TEMPLATES: TemplateDef[] = [
  fallbackDef('full_bleed_v1', '满幅电影', '让照片铺满整块画布，底部以电影字幕式排版讲述这一刻。', 'photo', '#1d1d1b'),
  fallbackDef('museum_v1', '美术馆', '暖白卡纸与留白，像在美术馆里安静地看一张照片。', 'editorial', '#ae392d'),
  fallbackDef('minimal_v1', '留白', '照片与文字都克制地居中，适合最纯粹的一眼。', 'minimal', '#f2eee4'),
  fallbackDef('polaroid_v1', '拍立得', '白边相纸、黄色胶带与手写式注脚，把瞬间贴在冰箱上。', 'handmade', '#e8c53a'),
  fallbackDef('magazine_v1', '杂志封面', '黑白强对比封面，大标题与大留白，像一本只关于你的刊物。', 'editorial', '#1d1d1b'),
  fallbackDef('grid_4_v1', '四格故事', '四张照片拼成一组故事，适合一次投送多张喜欢的画面。', 'collage', '#e8c53a', true),
  fallbackDef('postcard_v1', '明信片', '一张从此时此刻寄出的明信片，保留邮票与落款。', 'handmade', '#ae392d'),
  fallbackDef('calendar_v1', '月历', '把照片做成当月月历，今天被醒目地圈出来。', 'utility', '#ae392d'),
  fallbackDef('info_panel_v1', '生活信息板', '日期、农历、天气、纪念日与照片并排呈现的日常面板。', 'utility', '#2e5a8d'),
  fallbackDef('anniversary_v1', '纪念日', '把重要日子的倒计时写在蓝色画布上，旁边留给最想记住的照片。', 'story', '#2e5a8d'),
  fallbackDef('weather_dress_v1', '天气与穿搭', '根据实时天气给出穿衣提示，配一张今天的照片。', 'utility', '#2e5a8d'),
  fallbackDef('voice_badge_v1', '留声照片', '照片下方留出声音播放条与一句话，让画面可以被听见。', 'story', '#1d1d1b'),
]

/* -------------------------------------------------------------------- helpers */

function toEdit(preset: StudioPreset): EditState {
  const e = preset.edit || {}
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-100, Math.min(100, Math.round(v))) : 0)
  return {
    brightness: num(e.brightness),
    contrast: num(e.contrast),
    saturation: num(e.saturation),
    sharpness: num(e.sharpness),
  }
}

function signed(v: number): string {
  return v > 0 ? `+${v}` : String(v)
}

function ctxText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  return ''
}

interface PushInfo {
  frameId: string
  deviceName: string
  deliveredHint: boolean
  online: boolean
  message: string
  planId: string | null
  at: number
}

interface PushFrameResult {
  accepted: boolean
  plan_id: string
  frame_id?: string
  delivered_hint: boolean
  online?: boolean
  message: string
}

/* ---------------------------------------------------------------- small pieces */

function EditSlider({
  id,
  label,
  hint,
  value,
  min,
  max,
  step,
  onChange,
  format,
}: {
  id: string
  label: string
  hint?: string
  value: number
  min: number
  max: number
  step: number
  onChange: (next: number) => void
  format?: (v: number) => string
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-[13px] font-medium text-ink">
          {label}
        </label>
        <span className="tabular text-[12px] text-muted">{format ? format(value) : signed(value)}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="range-sky mt-0.5 w-full"
        style={{ '--range-fill': `${pct}%` } as CSSProperties}
      />
      {hint ? <p className="mt-0.5 text-[11px] leading-4 text-quiet">{hint}</p> : null}
    </div>
  )
}

function ControlTitle({ step, title, aside }: { step: string; title: string; aside?: React.ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[15px] font-medium text-ink">
        <span className="tabular text-[11px] font-medium text-quiet">{step}</span>
        {title}
      </h2>
      {aside}
    </div>
  )
}

/* ========================================================================== */
/*                                   Page                                     */
/* ========================================================================== */

export default function StudioPage() {
  useDocumentTitle('创作台')
  const { setQuota } = useAuth()
  const toast = useToast()
  const [searchParams, setSearchParams] = useSearchParams()

  /* -------------------------------------------------------- remote data */
  const templatesQ = useAsync((signal) => api.get<{ items: TemplateDef[]; count: number }>('/templates', { signal }), 'studio-templates')
  const presetsQ = useAsync((signal) => api.get<{ items: StudioPreset[] }>('/studio/presets', { signal }), 'studio-presets')
  const mediaQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[]; next_cursor: string | null }>('/media', { signal, query: { status: 'active', media_type: 'image', limit: 100 } }),
    'studio-media',
  )
  const framesQ = useAsync((signal) => api.get<{ items: Frame[] }>('/frames', { signal, query: { limit: 12 } }), 'studio-frames')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'studio-devices')

  const usingFallbackTemplates = !templatesQ.loading && !templatesQ.data && !!templatesQ.error
  const templates = useMemo(() => (templatesQ.data?.items?.length ? templatesQ.data.items : FALLBACK_TEMPLATES), [templatesQ.data])
  const presets = useMemo(() => presetsQ.data?.items ?? [], [presetsQ.data])
  const photos = useMemo(() => mediaQ.data?.items ?? [], [mediaQ.data])
  const frames = useMemo(() => framesQ.data?.items ?? [], [framesQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  /* ------------------------------------------------------------- selection */
  const [assetId, setAssetId] = useState<string | null>(() => searchParams.get('asset'))
  const [pickerQuery, setPickerQuery] = useState('')
  const debouncedPicker = useDebounced(pickerQuery.trim().toLowerCase(), 200)
  const effectiveAssetId = useMemo(() => {
    if (assetId && photos.some((p) => p.id === assetId)) return assetId
    return photos[0]?.id ?? ''
  }, [assetId, photos])
  const selectedAsset = photos.find((p) => p.id === effectiveAssetId) ?? null
  const filteredPhotos = useMemo(() => {
    if (!debouncedPicker) return photos
    return photos.filter((p) => {
      const hay = [p.title || '', p.story_text || '', p.location_name || '', ...(p.tags || [])].join(' ').toLowerCase()
      return hay.includes(debouncedPicker)
    })
  }, [photos, debouncedPicker])

  /* ------------------------------------------------------------- controls */
  const [template, setTemplate] = useState('museum_v1')
  const [params, setParams] = useState<{ caption_align: CaptionAlign; show_caption: boolean }>({ caption_align: 'left', show_caption: true })
  const [presetId, setPresetId] = useState<string>('original')
  const [edit, setEdit] = useState<EditState>(EDIT_DEFAULTS)
  const [dither, setDither] = useState<Dither>('floyd_steinberg')
  const [strength, setStrength] = useState(1)
  const [orientation, setOrientation] = useState<Orientation>(0)
  const [extras, setExtras] = useState<string[]>([])

  const currentTemplate = templates.find((t) => t.id === template) ?? templates[0]
  const isGallery = !!currentTemplate?.supports_gallery
  const schemaProps = currentTemplate?.params_schema?.properties ?? {}
  const supportsAlign = 'caption_align' in schemaProps
  const supportsCaptionToggle = 'show_caption' in schemaProps

  /* ------------------------------------------------------------- devices */
  const [deviceId, setDeviceId] = useState('')
  const effectiveDeviceId = deviceId || devices.find((d) => d.online)?.id || devices[0]?.id || ''
  const effectiveDevice = devices.find((d) => d.id === effectiveDeviceId) || null

  /* -------------------------------------------------------------- render */
  const settingsKey = useMemo(
    () =>
      JSON.stringify({
        asset: effectiveAssetId,
        template,
        params,
        edit,
        dither,
        strength,
        orientation,
        extras: isGallery ? extras : [],
      }),
    [effectiveAssetId, template, params, edit, dither, strength, orientation, extras, isGallery],
  )
  const [retryTick, setRetryTick] = useState(0)
  const renderKey = `${settingsKey}#${retryTick}`
  const [preview, setPreview] = useState<{ key: string; loading: boolean; result: StudioRenderResult | null; error: string | null }>({
    key: '',
    loading: false,
    result: null,
    error: null,
  })
  const previewStale = preview.key !== renderKey
  const previewBusy = preview.loading || (previewStale && !!effectiveAssetId)
  const liveResult = !previewStale ? preview.result : null

  useEffect(() => {
    if (!effectiveAssetId) return
    let alive = true
    const ac = new AbortController()
    setPreview((prev) => ({ key: renderKey, loading: true, result: prev.key === renderKey ? prev.result : null, error: null }))
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.post<StudioRenderResult>(
          '/studio/render',
          {
            asset_id: effectiveAssetId,
            template,
            template_params: params,
            edit,
            dither,
            strength,
            orientation_deg: orientation,
            extra_asset_ids: isGallery ? extras : [],
            save: false,
          },
          { signal: ac.signal },
        )
        if (alive) setPreview({ key: renderKey, loading: false, result: res, error: null })
      } catch (err) {
        if (!alive) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setPreview({ key: renderKey, loading: false, result: null, error: errorMessage(err) })
      }
    }, 420)
    return () => {
      alive = false
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [renderKey, effectiveAssetId, template, params, edit, dither, strength, orientation, extras, isGallery])

  /* ---------------------------------------------------------- save / push */
  const [saving, setSaving] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [pushingFrameId, setPushingFrameId] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ settingsKey: string; frameId: string; frame: Frame; at: number } | null>(null)
  const [pushInfo, setPushInfo] = useState<PushInfo | null>(null)
  const hasUnsavedChanges = !saved || saved.settingsKey !== settingsKey

  async function saveFrame(): Promise<Frame | null> {
    const keyAtRequest = settingsKey
    const res = await api.post<StudioRenderResult>('/studio/render', {
      asset_id: effectiveAssetId,
      template,
      template_params: params,
      edit,
      dither,
      strength,
      orientation_deg: orientation,
      extra_asset_ids: isGallery ? extras : [],
      save: true,
    })
    if (res.quota) setQuota(res.quota)
    framesQ.reload()
    const frame = res.frame ?? null
    if (frame) setSaved({ settingsKey: keyAtRequest, frameId: frame.id, frame, at: nowMs() })
    return frame
  }

  async function saveOnly() {
    if (saving || pushing || !effectiveAssetId) return
    setSaving(true)
    try {
      const frame = await saveFrame()
      if (frame) {
        toast.success('画面已保存', `已存入「已保存的画面」，占用 ${fmtBytes(frame.byte_size)} 配额。`)
      } else {
        toast.error('保存没有完成', '服务端没有返回保存后的画面信息，请重试。')
      }
    } catch (err) {
      toast.error('保存失败', errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function pushFrameById(frameId: string, targetDeviceId: string, targetDevice: DeviceSummary | null) {
    const res = await api.post<PushFrameResult>(`/devices/${targetDeviceId}/push-frame`, { frame_id: frameId })
    setPushInfo({
      frameId,
      deviceName: targetDevice?.name || '相框',
      deliveredHint: !!res.delivered_hint,
      online: !!res.online,
      message: res.message || '',
      planId: res.plan_id || null,
      at: nowMs(),
    })
    devicesQ.reload()
    return res
  }

  async function pushCurrent() {
    if (pushing || saving || !effectiveAssetId) return
    if (!effectiveDeviceId) {
      toast.info('还没有配对相框', '先在相册首页或「配对」页把一台相框带回家。')
      return
    }
    setPushing(true)
    try {
      let frameId = saved && saved.settingsKey === settingsKey ? saved.frameId : null
      if (!frameId) {
        const frame = await saveFrame()
        if (!frame) throw new Error('服务端没有返回保存后的画面，无法推送')
        frameId = frame.id
      }
      const res = await pushFrameById(frameId, effectiveDeviceId, effectiveDevice)
      toast.success(
        res.delivered_hint ? '已通知在线相框' : '已排入相框同步队列',
        res.delivered_hint ? '等待屏幕刷新回执后才会标记为已显示。' : '相框当前不在线；下次唤醒/同步时会取走这张画面。',
      )
    } catch (err) {
      toast.error('推送失败', errorMessage(err))
    } finally {
      setPushing(false)
    }
  }

  async function pushExisting(frame: Frame) {
    if (!effectiveDeviceId) {
      toast.info('还没有选择相框', '先在画面上方选择要推送的相框。')
      return
    }
    if (pushingFrameId) return
    setPushingFrameId(frame.id)
    try {
      const res = await pushFrameById(frame.id, effectiveDeviceId, effectiveDevice)
      toast.success(res.delivered_hint ? '已通知在线相框' : '已排入相框同步队列', res.message || '')
    } catch (err) {
      toast.error('推送失败', errorMessage(err))
    } finally {
      setPushingFrameId(null)
    }
  }

  /* -------------------------------------------------------------- actions */
  function selectAsset(id: string) {
    setAssetId(id)
    setExtras((prev) => prev.filter((x) => x !== id))
    const next = new URLSearchParams(searchParams)
    next.set('asset', id)
    setSearchParams(next, { replace: true })
  }

  function toggleExtra(id: string) {
    if (id === effectiveAssetId) return
    setExtras((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      if (prev.length >= 3) {
        toast.info('最多再选 3 张补充照片', '四格故事由 1 张主图 + 最多 3 张补充图组成；不足时用主图补齐。')
        return prev
      }
      return [...prev, id]
    })
  }

  function applyPreset(preset: StudioPreset) {
    setPresetId(preset.id)
    setEdit(toEdit(preset))
    setDither(preset.dither === 'atkinson' ? 'atkinson' : 'floyd_steinberg')
    setStrength(Math.max(0, Math.min(2, Number(preset.strength) || 1)))
  }

  function updateEdit(key: keyof EditState, value: number) {
    setEdit((prev) => ({ ...prev, [key]: value }))
    setPresetId('')
  }

  function resetEdits() {
    const original = presets.find((p) => p.id === 'original')
    if (original) applyPreset(original)
    else {
      setEdit(EDIT_DEFAULTS)
      setDither('floyd_steinberg')
      setStrength(1)
      setPresetId('original')
    }
  }

  const ctxChips = useMemo(() => {
    const ctx = liveResult?.ctx_summary || {}
    const out: string[] = []
    const date = ctxText(ctx.date)
    if (date) out.push(date)
    const weekday = ctxText(ctx.weekday)
    if (weekday) out.push(weekday)
    const lunar = ctxText(ctx.lunar)
    if (lunar) out.push(lunar)
    const sd = ctx.special_date
    if (sd && typeof sd === 'object') {
      const title = (sd as Record<string, unknown>).title
      if (typeof title === 'string' && title) out.push(`纪念日 · ${title}`)
    } else if (typeof sd === 'string' && sd) {
      out.push(`纪念日 · ${sd}`)
    }
    if (ctx.weather_available === true) out.push('含天气')
    return out
  }, [liveResult])

  const framesTargetLabel = effectiveDevice ? `${effectiveDevice.name}（${effectiveDevice.online ? '在线' : '离线'}）` : '尚未配对相框'
  const editedCount = (Object.keys(EDIT_DEFAULTS) as Array<keyof EditState>).filter((k) => edit[k] !== 0).length

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        eyebrow="E6 STUDIO"
        title="创作台"
        subtitle="把一张照片，做成 800 × 480 的 Spectra 6 六色画面：选择模板、调整光线与抖动，实时查看电子纸效果，再保存或推送到相框。"
        actions={
          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3.5 py-2 text-[12px] text-muted shadow-soft">
            <Palette className="size-3.5 text-ink" aria-hidden="true" />
            E6R1 · 6 色 · 800×480
          </span>
        }
      />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(340px,0.85fr)] xl:items-start">
        {/* -------------------------------------------------- preview column */}
        <div className="flex min-w-0 flex-col gap-5">
          <section className="rounded-card-lg bg-surface p-3 shadow-soft md:p-4" aria-label="E6 实时预览">
            <div className="relative overflow-hidden rounded-[26px] bg-[#d8d3cb]">
              <div className="relative aspect-[5/3] w-full">
                {liveResult ? (
                  <img
                    src={liveResult.preview_data_url}
                    alt={`${currentTemplate?.name || template} 预览`}
                    className="absolute inset-0 h-full w-full object-contain"
                    draggable={false}
                  />
                ) : preview.error && !previewBusy ? null : effectiveAssetId ? (
                  <div className="skeleton absolute inset-0 flex items-center justify-center" aria-hidden="true">
                    <span className="flex flex-col items-center gap-2 text-[13px] text-muted">
                      <Spinner className="size-5 text-ink" />
                      正在把照片转成六色…
                    </span>
                  </div>
                ) : (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_30%_20%,#e8f3ff,#c2e2fd_48%,#f5efe6)] px-6 text-center text-[#2c4c62]">
                    <span className="flex size-14 items-center justify-center rounded-full bg-white/70 shadow-soft">
                      <ImageIcon className="size-6" aria-hidden="true" />
                    </span>
                    {mediaQ.loading && !mediaQ.data ? (
                      <p className="text-[13px]">正在读取图库照片…</p>
                    ) : mediaQ.error && !mediaQ.data ? (
                      <p className="max-w-[34ch] text-[13px]">图库照片没有加载出来：{errorMessage(mediaQ.error)}</p>
                    ) : photos.length === 0 ? (
                      <>
                        <p className="text-[15px] font-medium">先上传一张照片，再开始创作</p>
                        <Link
                          to="/gallery?upload=1"
                          className="inline-flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep"
                        >
                          <Upload className="size-4" aria-hidden="true" />
                          去上传照片
                        </Link>
                      </>
                    ) : (
                      <p className="text-[13px]">从下方选择一张照片开始创作。</p>
                    )}
                  </div>
                )}

                {/* top status chips */}
                <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3">
                  <span className="rounded-full bg-black/45 px-3 py-1.5 text-[11px] text-white backdrop-blur-md">
                    E6 实时预览 · 800 × 480
                  </span>
                  <span className="max-w-[50%] truncate rounded-full bg-black/45 px-3 py-1.5 text-[11px] text-white backdrop-blur-md">
                    {currentTemplate?.name || template}
                  </span>
                </div>

                {effectiveAssetId && previewBusy ? (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-white/25 backdrop-blur-[1px]">
                    <span className="inline-flex items-center gap-2 rounded-full bg-surface/95 px-4 py-2 text-[12px] font-medium text-ink shadow-float">
                      <Spinner className="size-4 text-ink" />
                      正在重新渲染…
                    </span>
                  </div>
                ) : null}

                {!effectiveAssetId ? null : preview.error && !previewBusy ? (
                  <div className="absolute inset-0 flex items-center justify-center bg-[#f4f1ec]/95 p-4">
                    <div className="flex max-w-[420px] flex-col items-center gap-3 text-center">
                      <span className="flex size-11 items-center justify-center rounded-full bg-danger-soft text-danger">
                        <X className="size-5" aria-hidden="true" />
                      </span>
                      <div>
                        <p className="text-[15px] font-medium text-ink">这张画面没有渲染出来</p>
                        <p className="mt-1 text-[13px] leading-5 text-muted">{preview.error}</p>
                      </div>
                      <Button variant="secondary" size="sm" onClick={() => setRetryTick((t) => t + 1)}>
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        重试渲染
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="mt-3 flex flex-col gap-2 px-1.5 pb-1 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {selectedAsset ? (
                  <span className="max-w-full truncate rounded-full bg-chip px-2.5 py-1 text-[11px] text-muted">
                    主图 · {selectedAsset.title || '未命名照片'}
                  </span>
                ) : null}
                {ctxChips.map((c) => (
                  <span key={c} className="rounded-full bg-canvas px-2.5 py-1 text-[11px] text-muted">
                    {c}
                  </span>
                ))}
                {liveResult ? (
                  <span className="rounded-full bg-canvas px-2.5 py-1 text-[11px] text-quiet">
                    {fmtBytes(liveResult.byte_size)} · {DITHER_NAMES[liveResult.dither] || liveResult.dither} · {liveResult.strength.toFixed(2)}
                  </span>
                ) : null}
              </div>
              {liveResult ? (
                <span className="shrink-0 font-mono text-[10px] text-quiet" title={`SHA-256 ${liveResult.sha256}`}>
                  {liveResult.format} · {liveResult.sha256.slice(0, 10)}
                </span>
              ) : null}
            </div>
          </section>

          {/* action bar */}
          <section className="rounded-card bg-surface p-3.5 shadow-soft md:p-4" aria-label="保存与推送">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={() => void saveOnly()} loading={saving} disabled={!effectiveAssetId || pushing || previewBusy}>
                  <Save className="size-4" aria-hidden="true" />
                  {saving ? '正在保存…' : '仅保存画面'}
                </Button>
                <span className="text-[12px] text-quiet">
                  {hasUnsavedChanges
                    ? saved
                      ? '设置已修改，尚未保存为新画面'
                      : '尚未保存为画面'
                    : `已保存 · ${saved ? fmtTime(new Date(saved.at).toISOString()) : ''}`}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {devices.length > 0 ? (
                  <>
                    <div className="w-[170px] max-sm:flex-1">
                      <Select
                        aria-label="选择推送的相框"
                        value={effectiveDeviceId}
                        onChange={(e) => setDeviceId(e.target.value)}
                        className="h-10 text-[13px]"
                        disabled={pushing || pushingFrameId !== null}
                      >
                        {devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name} · {d.online ? '在线' : '离线'}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <Button variant="primary" onClick={() => void pushCurrent()} loading={pushing} disabled={!effectiveAssetId || saving || previewBusy || pushingFrameId !== null}>
                      <SendHorizontal className="size-4" aria-hidden="true" />
                      {pushing ? '正在推送…' : hasUnsavedChanges ? '保存并推送到相框' : '推送到相框'}
                    </Button>
                  </>
                ) : devicesQ.loading && !devicesQ.data ? (
                  <span className="text-[12px] text-quiet">正在读取相框…</span>
                ) : (
                  <Link to="/pair" className="inline-flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                    <FrameIcon className="size-4" aria-hidden="true" />
                    配一对相框来接收画面
                  </Link>
                )}
              </div>
            </div>
            {hasUnsavedChanges && effectiveAssetId ? (
              <p className="mt-2 px-1 text-[12px] leading-5 text-quiet">
                推送前会先以「保存」方式生成当前画面的 E6 帧（800×480，192 KB）；相框在线时立即收到通知，离线时会排入下次同步队列。
              </p>
            ) : null}
            {saved && !hasUnsavedChanges ? (
              <p className="mt-2 px-1 text-[12px] leading-5 text-quiet">
                当前画面已保存为帧 <span className="font-mono">{saved.frameId.slice(0, 8)}</span> · {fmtDateTime(saved.frame.created_at)} ·{' '}
                <a href={appUrl(saved.frame.frame_url)} className="font-medium text-link hover:underline" download>
                  下载 .e6r1
                </a>
              </p>
            ) : null}
            {pushInfo ? (
              <InlineNotice
                className="mt-3"
                tone={pushInfo.deliveredHint ? 'success' : 'info'}
                title={
                  pushInfo.deliveredHint
                    ? `已通知在线相框 · ${pushInfo.deviceName}`
                    : `已排入同步队列 · ${pushInfo.deviceName}`
                }
                action={
                  <button type="button" onClick={() => setPushInfo(null)} aria-label="关闭推送结果" className="rounded-full p-1 hover:bg-black/5">
                    <X className="size-4" aria-hidden="true" />
                  </button>
                }
              >
                <p>{pushInfo.message || (pushInfo.deliveredHint ? '等待屏幕刷新回执后才会标记为已显示。' : '相框当前不在线，将在下次唤醒或同步时取得这张画面。')}</p>
                <p className="mt-1 text-[11px] opacity-80">
                  {pushInfo.deliveredHint ? '实时通道已通知' : '实时通道未连接'} · 不表示屏幕已经显示 · 帧 {pushInfo.frameId.slice(0, 8)}
                  {pushInfo.planId ? ` · 计划 ${pushInfo.planId.slice(0, 8)}` : ''} · {fmtTime(new Date(pushInfo.at).toISOString())}
                </p>
              </InlineNotice>
            ) : null}
          </section>

          {/* photo picker */}
          <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5" aria-label="选择照片">
            <SectionHeader
              title="选择照片"
              subtitle={
                photos.length > 0
                  ? `图库中最近 ${photos.length} 张可用照片。${isGallery ? '当前模板支持四格拼图，可在下方选择补充照片。' : ''}`
                  : '选定一张照片作为画面的主图。'
              }
              action={
                photos.length > 3 ? (
                  <div className="relative w-[150px] sm:w-[190px]">
                    <Search className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-icon" aria-hidden="true" />
                    <Input
                      value={pickerQuery}
                      onChange={(e) => setPickerQuery(e.target.value)}
                      placeholder="筛选照片"
                      aria-label="筛选照片"
                      className="h-9 pr-8 pl-9 text-[13px]"
                    />
                    {pickerQuery ? (
                      <button type="button" onClick={() => setPickerQuery('')} aria-label="清除筛选" className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-icon hover:bg-chip-strong">
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                ) : undefined
              }
            />

            {mediaQ.loading && !mediaQ.data ? (
              <div className="mt-4 grid grid-cols-4 gap-2 sm:grid-cols-6 xl:grid-cols-5">
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className="skeleton aspect-square rounded-[16px]" />
                ))}
              </div>
            ) : mediaQ.error && !mediaQ.data ? (
              <ErrorState error={mediaQ.error} onRetry={mediaQ.reload} compact title="照片列表没有加载出来" />
            ) : photos.length === 0 ? (
              <div className="mt-4">
                <EmptyState
                  compact
                  icon={ImageIcon}
                  title="图库里还没有可用的照片"
                  description="上传一张照片之后，就可以在这里选择它并开始创作。"
                  action={
                    <Link to="/gallery?upload=1" className="inline-flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                      <Upload className="size-4" aria-hidden="true" />
                      去上传照片
                    </Link>
                  }
                />
              </div>
            ) : filteredPhotos.length === 0 ? (
              <div className="mt-4 rounded-card bg-canvas px-4 py-6 text-center text-[13px] text-muted">
                没有标题、故事或标签包含「{pickerQuery.trim()}」的照片。
                <button type="button" onClick={() => setPickerQuery('')} className="ml-1.5 font-medium text-link hover:underline">
                  清除筛选
                </button>
              </div>
            ) : (
              <div className="mt-4 grid grid-cols-4 gap-2 sm:grid-cols-6 xl:grid-cols-5">
                {filteredPhotos.map((p) => {
                  const active = p.id === effectiveAssetId
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => selectAsset(p.id)}
                      aria-pressed={active}
                      aria-label={`${active ? '当前主图' : '选择为创作主图'}：${p.title || '未命名照片'}`}
                      title={p.title || '未命名照片'}
                      className={cx(
                        'group relative aspect-square overflow-hidden rounded-[16px] bg-chip text-left transition-all duration-200',
                        active ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-white' : 'hover:-translate-y-0.5 hover:shadow-float',
                      )}
                    >
                      <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[16px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.05]" />
                      {active ? (
                        <span className="absolute top-1.5 left-1.5 inline-flex items-center gap-0.5 rounded-full bg-white/95 px-2 py-0.5 text-[10px] font-medium text-ink shadow-soft">
                          <Check className="size-3" aria-hidden="true" />
                          主图
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            )}

            {isGallery && photos.length > 0 ? (
              <div className="mt-4 rounded-[22px] bg-canvas p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[13px] font-medium text-ink">四格故事的补充照片</h3>
                    <p className="mt-0.5 text-[12px] leading-5 text-quiet">按选择顺序填入第 2–4 格；不足 4 张时用主图补齐。已选 {extras.length} / 3。</p>
                  </div>
                  {extras.length > 0 ? (
                    <button type="button" onClick={() => setExtras([])} className="text-[12px] font-medium text-link hover:underline">
                      清空补充照片
                    </button>
                  ) : null}
                </div>
                {filteredPhotos.filter((p) => p.id !== effectiveAssetId).length === 0 ? (
                  <p className="mt-2 text-[12px] text-quiet">图库里只有这一张照片，四格会用主图填满。</p>
                ) : (
                  <div className="scroll-slim mt-2.5 flex gap-2 overflow-x-auto pb-1.5">
                    {filteredPhotos
                      .filter((p) => p.id !== effectiveAssetId)
                      .map((p) => {
                        const on = extras.includes(p.id)
                        const order = extras.indexOf(p.id) + 2
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => toggleExtra(p.id)}
                            aria-pressed={on}
                            aria-label={`${on ? '取消补充照片' : '添加为补充照片'}：${p.title || '未命名照片'}`}
                            title={p.title || '未命名照片'}
                            className={cx(
                              'relative h-[64px] w-[84px] shrink-0 overflow-hidden rounded-[14px] transition-all duration-200',
                              on ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-canvas' : 'opacity-85 hover:opacity-100',
                            )}
                          >
                            <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[14px]" className="h-full w-full" />
                            {on ? (
                              <span className="absolute top-1 left-1 flex size-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-black shadow-soft">{order}</span>
                            ) : null}
                          </button>
                        )
                      })}
                  </div>
                )}
              </div>
            ) : null}
          </section>
        </div>

        {/* -------------------------------------------------- controls column */}
        <aside className="min-w-0 xl:sticky xl:top-6 xl:max-h-[calc(100vh-3rem)] xl:self-start xl:overflow-y-auto xl:pr-1 xl:pb-1 scroll-slim">
          <div className="flex flex-col gap-5 rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
            {/* template */}
            <section>
              <ControlTitle step="01" title="模板" />
              {usingFallbackTemplates ? (
                <InlineNotice tone="warn" className="mb-3" title="模板列表来自内置清单">
                  服务端 GET /templates 暂时出错（{errorMessage(templatesQ.error)}）。这里使用与仓库一致的 12 个模板定义，渲染仍由服务端真实完成。
                </InlineNotice>
              ) : templatesQ.error ? (
                <InlineNotice tone="warn" className="mb-3" title="刷新模板列表失败">
                  当前展示的是上次加载的模板。{errorMessage(templatesQ.error)}
                </InlineNotice>
              ) : null}
              <div className="grid grid-cols-2 gap-1.5">
                {templates.map((t) => {
                  const active = t.id === template
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTemplate(t.id)}
                      aria-pressed={active}
                      className={cx(
                        'flex items-center gap-2 rounded-[16px] px-3 py-2.5 text-left transition-all duration-200',
                        active ? 'bg-primary/55 text-ink shadow-[inset_0_0_0_1.5px_rgba(11,87,208,0.35)]' : 'bg-canvas text-muted hover:bg-chip hover:text-ink',
                      )}
                    >
                      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: t.accent }} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{t.name}</span>
                      {active ? <Check className="size-3.5 shrink-0 text-[#0b57d0]" aria-hidden="true" /> : null}
                    </button>
                  )
                })}
              </div>
              {currentTemplate ? (
                <div className="mt-3 rounded-[18px] bg-canvas px-3.5 py-3">
                  <div className="flex items-center gap-2">
                    <p className="text-[13px] font-medium text-ink">{currentTemplate.name}</p>
                    <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-quiet">{TEMPLATE_CATEGORY[currentTemplate.category] || currentTemplate.category}</span>
                    {isGallery ? <span className="rounded-full bg-primary/50 px-2 py-0.5 text-[10px] text-[#0c3c60]">四格拼图</span> : null}
                  </div>
                  <p className="mt-1 text-[12px] leading-5 text-muted">{currentTemplate.description}</p>
                </div>
              ) : null}

              {supportsAlign || supportsCaptionToggle ? (
                <div className="mt-4 flex flex-col gap-3">
                  {supportsAlign ? (
                    <div>
                      <p className="mb-1.5 px-0.5 text-[12px] text-muted">标题对齐</p>
                      <div className="grid grid-cols-3 gap-1.5 rounded-full bg-chip p-1">
                        {(['left', 'center', 'right'] as CaptionAlign[]).map((a) => (
                          <button
                            key={a}
                            type="button"
                            aria-pressed={params.caption_align === a}
                            onClick={() => setParams((p) => ({ ...p, caption_align: a }))}
                            className={cx(
                              'h-8 rounded-full text-[12px] transition-colors',
                              params.caption_align === a ? 'bg-surface font-medium text-ink shadow-soft' : 'text-muted hover:text-ink',
                            )}
                          >
                            {a === 'left' ? '左对齐' : a === 'center' ? '居中' : '右对齐'}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {supportsCaptionToggle ? (
                    <ToggleRow
                      label="显示标题与故事"
                      description="关闭后模板会尽量只保留画面，不绘制标题、故事与字幕。"
                      checked={params.show_caption}
                      onChange={(next) => setParams((p) => ({ ...p, show_caption: next }))}
                    />
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* presets + tone */}
            <section>
              <ControlTitle
                step="02"
                title="调色与质感"
                aside={
                  <button type="button" onClick={resetEdits} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[12px] font-medium text-link hover:bg-[#eaf2fd]">
                    <RefreshCw className="size-3" aria-hidden="true" />
                    重置
                  </button>
                }
              />
              <p className="mb-2 px-0.5 text-[12px] text-quiet">先选一个预设，再用下面的滑杆微调；改动任一滑杆后会记为「自定义」。</p>
              {presetsQ.loading && presets.length === 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div key={i} className="skeleton h-9 w-[68px] rounded-full" />
                  ))}
                </div>
              ) : presetsQ.error && presets.length === 0 ? (
                <div className="rounded-[18px] bg-canvas px-3 py-2.5 text-[12px] text-muted">
                  预设没有加载出来：{errorMessage(presetsQ.error)}。
                  <button type="button" onClick={presetsQ.reload} className="ml-1 font-medium text-link hover:underline">
                    重试
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((p) => {
                    const active = presetId === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => applyPreset(p)}
                        className={cx(
                          'inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[12px] transition-colors',
                          active ? 'bg-primary font-medium text-black' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                        )}
                      >
                        {active ? <Check className="size-3.5" aria-hidden="true" /> : null}
                        {p.name}
                      </button>
                    )
                  })}
                  {presetId === '' ? <span className="inline-flex h-9 items-center rounded-full bg-canvas px-3.5 text-[12px] text-quiet">自定义</span> : null}
                </div>
              )}

              <div className="mt-4 grid gap-3.5 rounded-[20px] bg-canvas p-3.5">
                {STYLE_SLIDERS.map((s) => (
                  <EditSlider
                    key={s.key}
                    id={`edit-${s.key}`}
                    label={s.label}
                    hint={s.hint}
                    value={edit[s.key]}
                    min={-100}
                    max={100}
                    step={1}
                    onChange={(v) => updateEdit(s.key, v)}
                  />
                ))}
                {editedCount > 0 ? <p className="-mt-1 text-[11px] text-quiet">已调整 {editedCount} 项明暗与色彩参数（−100 到 +100）。</p> : null}
              </div>

              <div className="mt-3.5 grid gap-3.5 sm:grid-cols-2">
                <Field label="抖动算法" htmlFor="studio-dither" hint={dither === 'atkinson' ? '颗粒更干净、对比更硬朗，适合文字与人像。' : '过渡更细腻，适合风景与渐变。'}>
                  <Select
                    id="studio-dither"
                    value={dither}
                    onChange={(e) => {
                      setDither(e.target.value === 'atkinson' ? 'atkinson' : 'floyd_steinberg')
                      setPresetId('')
                    }}
                  >
                    {DITHER_OPTIONS.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="flex flex-col justify-center pt-1">
                  <EditSlider
                    id="studio-strength"
                    label="抖动强度"
                    hint="0 更接近色块，2 更激进地打散像素。"
                    value={strength}
                    min={0}
                    max={2}
                    step={0.05}
                    format={(v) => v.toFixed(2)}
                    onChange={(v) => {
                      setStrength(v)
                      setPresetId('')
                    }}
                  />
                </div>
              </div>
            </section>

            {/* orientation */}
            <section>
              <ControlTitle step="03" title="画面方向" aside={<RotateCw className="size-4 text-icon" aria-hidden="true" />} />
              <p className="mb-2 px-0.5 text-[12px] text-quiet">相框默认横屏 800×480；竖拍照片建议旋转 90°，或让相框切到竖屏方向。</p>
              <div className="grid grid-cols-4 gap-1.5">
                {ORIENTATIONS.map((o) => {
                  const active = orientation === o.value
                  return (
                    <button
                      key={o.value}
                      type="button"
                      aria-pressed={active}
                      title={o.hint}
                      onClick={() => setOrientation(o.value)}
                      className={cx(
                        'flex flex-col items-center gap-0.5 rounded-[16px] px-2 py-2.5 transition-colors',
                        active ? 'bg-primary/55 text-ink shadow-[inset_0_0_0_1.5px_rgba(11,87,208,0.35)]' : 'bg-canvas text-muted hover:bg-chip',
                      )}
                    >
                      <span className="tabular text-[13px] font-medium">{o.label}</span>
                      <span className="text-[10px] text-quiet">{o.hint}</span>
                    </button>
                  )
                })}
              </div>
            </section>

            <div className="rounded-[18px] bg-canvas px-3.5 py-3 text-[12px] leading-5 text-quiet">
              <p className="flex items-start gap-1.5">
                <Sparkles className="mt-0.5 size-3.5 shrink-0 text-icon" aria-hidden="true" />
                <span>
                  {currentTemplate?.name || '当前模板'} 会使用照片的标题、故事与地点，以及日期、农历、天气、纪念日等上下文。渲染在服务端完成，预览是真实的 E6 六色结果。
                </span>
              </p>
            </div>
          </div>
        </aside>
      </div>

      {/* ------------------------------------------------------- saved frames */}
      <section id="frames" className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6" aria-label="已保存的画面">
        <SectionHeader
          title="已保存的画面"
          subtitle={`保存过的 E6 帧可以下载或再次推送 · 推送目标：${framesTargetLabel}`}
          action={
            <Button variant="ghost" size="sm" onClick={framesQ.reload} loading={framesQ.loading && !!framesQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        {framesQ.loading && !framesQ.data ? (
          <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="rounded-[24px] bg-canvas p-2.5">
                <div className="skeleton aspect-[5/3] rounded-[18px]" />
                <div className="skeleton mt-3 h-4 w-1/2 rounded-full" />
              </div>
            ))}
          </div>
        ) : framesQ.error && !framesQ.data ? (
          <div className="mt-4">
            <ErrorState error={framesQ.error} onRetry={framesQ.reload} compact title="已保存的画面没有加载出来" />
          </div>
        ) : frames.length === 0 ? (
          <div className="mt-4 flex flex-col items-center gap-2 rounded-card bg-canvas px-5 py-8 text-center">
            <span className="flex size-11 items-center justify-center rounded-full bg-surface text-muted shadow-soft">
              <SlidersHorizontal className="size-5" aria-hidden="true" />
            </span>
            <p className="text-[14px] font-medium text-ink">还没有保存的画面</p>
            <p className="max-w-[44ch] text-[12px] leading-5 text-quiet">调整好模板与色彩后，点「仅保存画面」或「保存并推送到相框」。每一帧都是一份 800×480 的 E6R1 画面（192 KB）。</p>
          </div>
        ) : (
          <>
            {framesQ.error ? <p className="mt-2 text-[12px] text-warn">刷新列表时出错：{errorMessage(framesQ.error)}</p> : null}
            <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
              {frames.map((f) => {
                const tplName = templates.find((t) => t.id === f.template)?.name || f.template
                return (
                  <article key={f.id} className="flex flex-col rounded-[24px] bg-canvas p-2.5">
                    <div className="relative aspect-[5/3] overflow-hidden rounded-[18px] bg-[#d8d3cb]">
                      <Thumb src={f.preview_url} alt={`${tplName} 画面`} rounded="rounded-[18px]" className="h-full w-full" imgClassName="object-contain" />
                    </div>
                    <div className="px-1.5 pt-2.5 pb-1">
                      <p className="truncate text-[13px] font-medium text-ink">{tplName}</p>
                      <p className="mt-0.5 truncate text-[11px] text-quiet" title={f.id}>
                        {DITHER_NAMES[f.dither] || f.dither} · {fmtBytes(f.byte_size)} · {timeAgo(f.created_at)}
                      </p>
                    </div>
                    <div className="mt-auto flex items-center gap-1.5 px-0.5 pt-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        className="flex-1 text-[12px]"
                        onClick={() => void pushExisting(f)}
                        loading={pushingFrameId === f.id}
                        disabled={!effectiveDeviceId || pushingFrameId !== null || pushing}
                        title={effectiveDeviceId ? `推送到 ${framesTargetLabel}` : '先选择一台相框'}
                      >
                        <SendHorizontal className="size-3.5" aria-hidden="true" />
                        推送到相框
                      </Button>
                      <a
                        href={appUrl(f.frame_url)}
                        download
                        aria-label={`下载 ${tplName} 的 E6R1 文件`}
                        title="下载 .e6r1"
                        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-muted shadow-soft transition-shadow hover:text-ink hover:shadow-float"
                      >
                        <Download className="size-4" aria-hidden="true" />
                      </a>
                    </div>
                  </article>
                )
              })}
            </div>
            <p className="mt-3 px-1 text-[12px] leading-5 text-quiet">这里显示最近 12 帧。保存的画面会占用存储配额；当前版本未提供删除已保存画面的接口，配额紧张时可在账户里查看分类用量。</p>
          </>
        )}
      </section>
    </div>
  )
}
