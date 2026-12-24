import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Check,
  Columns2,
  Crop,
  Download,
  FlipHorizontal2,
  FlipVertical2,
  Frame as FrameIcon,
  Image as ImageIcon,
  Layers,
  Maximize2,
  Palette,
  PenLine,
  QrCode,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  SendHorizontal,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Upload,
  Wand2,
  X,
} from 'lucide-react'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorState,
  Field,
  InlineNotice,
  Input,
  PageHeader,
  SectionHeader,
  Select,
  Spinner,
  Tabs,
  Textarea,
  ToggleRow,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { TemplateMiniPreview } from '../components/studio/TemplateMiniPreview'
import { DeliveryProgress } from '../components/device/DeliveryProgress'
import { CropDialog } from '../components/CropDialog'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtBytes, timeAgo } from '../lib/format'
import { FULL_CROP, isFullCrop, normalizeCropRect } from '../lib/crop'
import { useAsync, useDebounced, useDocumentTitle } from '../lib/hooks'
import type {
  DeviceSummary,
  Frame,
  MediaAsset,
  PaletteInfo,
  QuotaState,
  StudioPreset,
  StudioRenderResult,
  TemplateDef,
} from '../lib/types'

/* ------------------------------------------------------------------ constants */

type StudioTab = 'templates' | 'text' | 'tune' | 'photo'
type CaptionAlign = 'left' | 'center' | 'right'
type Orientation = 0 | 90 | 180 | 270
type Dither = 'stucki' | 'floyd_steinberg' | 'atkinson' | 'burkes' | 'blue_noise'
type PaletteId = 'e6_default' | 'e6_vivid' | 'e6_paper'
type AccentKey = 'red' | 'blue' | 'yellow' | 'green' | 'ink'
type FontKey = 'serif' | 'kai' | 'sans' | 'mono'
type MockupStyle = 'none' | 'walnut' | 'oak' | 'white' | 'charcoal'
type CropAspect = 'orig' | '5:3' | '3:5' | '16:9' | '1:1'

interface CropSpec {
  x: number
  y: number
  w: number
  h: number
}

interface EditState {
  brightness: number
  contrast: number
  saturation: number
  sharpness: number
  rotate: Orientation
  flip_h: boolean
  flip_v: boolean
}

interface TemplateParamsState {
  show_caption: boolean
  caption_align: CaptionAlign
  accent_color: AccentKey
  font_style: FontKey
  fit_mode: 'cover' | 'contain' | 'smart' | 'blur'
  matte_color: 'paper' | 'ink' | 'auto'
  theme_mode: 'light' | 'dark'
  show_qr: boolean
  qr_url: string
  texts: Record<string, string>
}

const EDIT_DEFAULTS: EditState = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  sharpness: 0,
  rotate: 0,
  flip_h: false,
  flip_v: false,
}

const PARAMS_DEFAULTS: TemplateParamsState = {
  show_caption: true,
  caption_align: 'left',
  accent_color: 'red',
  font_style: 'serif',
  fit_mode: 'cover',
  matte_color: 'paper',
  theme_mode: 'light',
  show_qr: false,
  qr_url: '',
  texts: {},
}

const ORIENTATIONS: Array<{ value: Orientation; label: string; hint: string }> = [
  { value: 0, label: '0° 横屏', hint: '800×480' },
  { value: 90, label: '90° 竖屏', hint: '480×800' },
  { value: 180, label: '180° 倒置', hint: '800×480' },
  { value: 270, label: '270° 竖屏', hint: '480×800' },
]

const DITHER_OPTIONS: Array<{ value: Dither; label: string; hint: string }> = [
  { value: 'stucki', label: 'Stucki · 柔和画廊（推荐）', hint: 'OKLab 感知色彩 + 宽核误差扩散，肤色与天空过渡最自然' },
  { value: 'floyd_steinberg', label: 'Floyd–Steinberg · 均衡细腻', hint: '经典高细节扩散，兼顾清晰度与层次' },
  { value: 'atkinson', label: 'Atkinson · 清透高对比', hint: '保留高光洁净度，呈现经典复古版画锐感' },
  { value: 'burkes', label: 'Burkes · 锐利层次', hint: '介于 Stucki 与 Floyd 之间，适合建筑与风景' },
  { value: 'blue_noise', label: '蓝噪有序 · 极速均匀', hint: '无方向性条纹，均匀细腻的点画质感' },
]

const DITHER_NAMES: Record<string, string> = {
  stucki: 'Stucki',
  floyd_steinberg: 'Floyd–Steinberg',
  atkinson: 'Atkinson',
  burkes: 'Burkes',
  blue_noise: '蓝噪有序',
}

const PALETTE_OPTIONS: Array<{ value: PaletteId; label: string; hint: string }> = [
  { value: 'e6_default', label: '反射标准', hint: '默认实测反射校准，贴近自然光纸面' },
  { value: 'e6_vivid', label: '鲜明画廊', hint: '明亮日光展厅下色彩更通透饱满' },
  { value: 'e6_paper', label: '暖调纸感', hint: '暖光家居墙面下人像与胶片更温和' },
]

const ACCENT_SWATCHES: Array<{ key: AccentKey; label: string; hex: string }> = [
  { key: 'red', label: '朱红', hex: '#ae392d' },
  { key: 'blue', label: '雾蓝', hex: '#2e5a8d' },
  { key: 'yellow', label: '明黄', hex: '#e8c53a' },
  { key: 'green', label: '松绿', hex: '#387753' },
  { key: 'ink', label: '墨黑', hex: '#1d1d1b' },
]

const FONT_OPTIONS: Array<{ key: FontKey; label: string }> = [
  { key: 'serif', label: '衬线宋体' },
  { key: 'kai', label: '诗意楷体' },
  { key: 'sans', label: '现代黑体' },
  { key: 'mono', label: '等宽编号' },
]

const MOCKUP_OPTIONS: Array<{ key: MockupStyle; label: string; swatch: string }> = [
  { key: 'none', label: '无框', swatch: '#f2f0f0' },
  { key: 'walnut', label: '胡桃木', swatch: '#4b3123' },
  { key: 'oak', label: '原木', swatch: '#c7a278' },
  { key: 'white', label: '哑光白', swatch: '#ffffff' },
  { key: 'charcoal', label: '炭黑', swatch: '#222326' },
]

const CROP_ASPECTS: Array<{ key: CropAspect; label: string; ratio: number | null }> = [
  { key: 'orig', label: '原图', ratio: null },
  { key: '5:3', label: '5:3 横屏', ratio: 5 / 3 },
  { key: '3:5', label: '3:5 竖屏', ratio: 3 / 5 },
  { key: '16:9', label: '16:9 宽银幕', ratio: 16 / 9 },
  { key: '1:1', label: '1:1 方形', ratio: 1 },
]

const STYLE_SLIDERS: Array<{ key: 'brightness' | 'contrast' | 'saturation' | 'sharpness'; label: string; hint: string }> = [
  { key: 'brightness', label: '亮度', hint: '提亮或压暗整体画面' },
  { key: 'contrast', label: '对比度', hint: '增强明暗边界，让六色分层更立体' },
  { key: 'saturation', label: '饱和度', hint: '调节色彩浓淡；电子纸共有六种颜料' },
  { key: 'sharpness', label: '锐度', hint: '强化边缘细节，适合风景与建筑' },
]

const TEMPLATE_CATEGORIES: Array<{ key: string; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'gallery', label: '画廊' },
  { key: 'editorial', label: '刊物' },
  { key: 'cinema', label: '电影' },
  { key: 'utility', label: '日常' },
  { key: 'story', label: '故事' },
  { key: 'handmade', label: '手作' },
  { key: 'collage', label: '拼贴' },
  { key: 'text', label: '便签' },
]

const INK_META: Array<{ key: string; label: string; hex: string }> = [
  { key: 'white', label: '纸白', hex: '#f2eee4' },
  { key: 'black', label: '墨黑', hex: '#1d1d1b' },
  { key: 'yellow', label: '明黄', hex: '#e8c53a' },
  { key: 'red', label: '朱红', hex: '#ae392d' },
  { key: 'blue', label: '雾蓝', hex: '#2e5a8d' },
  { key: 'green', label: '松绿', hex: '#387753' },
]

const FALLBACK_TEMPLATES: TemplateDef[] = [
  {
    id: 'museum_v1',
    name: '展厅版画',
    subtitle_en: 'Gallery Print',
    description: '宽阔暖白卡纸与 1px 细框，下方配美术馆展签与编号。',
    category: 'gallery',
    accent: '#ae392d',
    layout_icon: 'gallery',
    params_schema: { type: 'object', properties: { show_caption: { type: 'boolean', default: true }, caption_align: { type: 'string', default: 'left' } } },
    slots: [
      { key: 'title', label: '作品标题', placeholder: '例如：冬日海边', max_length: 60 },
      { key: 'subtitle', label: '展签短句 / 故事', placeholder: '写一句关于这张照片的话…', multiline: true, max_length: 160 },
      { key: 'meta_left', label: '拍摄参数 / 地点', placeholder: '例如：上海 · 35mm f/2.0', max_length: 60 },
      { key: 'meta_right', label: '日期落款', placeholder: '2026.12.22', max_length: 40 },
      { key: 'badge_no', label: '展品编号', placeholder: 'NO. 01', max_length: 16 },
    ],
    supports_gallery: false,
    supports_no_photo: false,
  },
  {
    id: 'note_card_v1',
    name: '今日便签',
    subtitle_en: 'Typographic Note',
    description: '无需照片也能精美上屏，适合家人留言、每日书摘与日程提醒。',
    category: 'text',
    accent: '#ae392d',
    layout_icon: 'note',
    params_schema: { type: 'object', properties: { show_caption: { type: 'boolean', default: true } } },
    slots: [
      { key: 'eyebrow', label: '卡片分类眉题', placeholder: 'DAILY NOTE · 今日便签', max_length: 32 },
      { key: 'title', label: '标题（可选）', placeholder: '给客厅留一句话', max_length: 60 },
      { key: 'body', label: '正文内容', placeholder: '写下一句想在相框上看到的话…', multiline: true, max_length: 320 },
      { key: 'author', label: '署名 / 出处（可选）', placeholder: '例如：小林', max_length: 36 },
      { key: 'footer_note', label: '底栏日期', placeholder: '2026.12.22', max_length: 40 },
    ],
    supports_gallery: false,
    supports_no_photo: true,
  },
]

/* -------------------------------------------------------------------- helpers */

function computeCropSpec(
  imgW: number | null | undefined,
  imgH: number | null | undefined,
  aspect: CropAspect,
  zoom: number,
  focusX: number,
  focusY: number,
): CropSpec | undefined {
  if (aspect === 'orig' && zoom <= 1.01) return undefined
  const srcRatio = imgW && imgH && imgH > 0 ? imgW / imgH : 4 / 3
  const targetRatio = CROP_ASPECTS.find((a) => a.key === aspect)?.ratio ?? srcRatio
  let baseW = 1
  let baseH = 1
  if (targetRatio > srcRatio) {
    baseH = Math.max(0.15, Math.min(1, srcRatio / targetRatio))
  } else if (targetRatio < srcRatio) {
    baseW = Math.max(0.15, Math.min(1, targetRatio / srcRatio))
  }
  const w = Math.max(0.15, Math.min(1, baseW / Math.max(1, zoom)))
  const h = Math.max(0.15, Math.min(1, baseH / Math.max(1, zoom)))
  const fx = Math.max(0, Math.min(1, focusX / 100))
  const fy = Math.max(0, Math.min(1, focusY / 100))
  const x = Math.max(0, Math.min(1 - w, fx * (1 - w)))
  const y = Math.max(0, Math.min(1 - h, fy * (1 - h)))
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  }
}

interface CropControlsState {
  aspect: CropAspect
  zoom: number
  focusX: number
  focusY: number
}

/** Invert computeCropSpec so loading a saved frame can restore its exact crop. */
function inferCropControls(spec: CropSpec, imgW?: number | null, imgH?: number | null): CropControlsState | null {
  if (!(spec.w > 0 && spec.h > 0 && spec.w <= 1 && spec.h <= 1 && spec.x >= 0 && spec.y >= 0)) return null
  if (spec.x + spec.w > 1.001 || spec.y + spec.h > 1.001) return null
  const srcRatio = imgW && imgH && imgH > 0 ? imgW / imgH : 4 / 3
  for (const a of CROP_ASPECTS) {
    const targetRatio = a.ratio ?? srcRatio
    let baseW = 1
    let baseH = 1
    if (targetRatio > srcRatio) baseH = Math.max(0.15, Math.min(1, srcRatio / targetRatio))
    else if (targetRatio < srcRatio) baseW = Math.max(0.15, Math.min(1, targetRatio / srcRatio))
    // computeCropSpec clamps either dimension at 0.15; the larger derived zoom is
    // the real one (both values are equal whenever no clamp is in effect).
    const zoom = Math.max(baseW / spec.w, baseH / spec.h)
    if (!Number.isFinite(zoom) || zoom < 0.999 || zoom > 2.401) continue
    const z = Math.max(1, Math.min(2.4, zoom))
    const w = Math.max(0.15, Math.min(1, baseW / z))
    const h = Math.max(0.15, Math.min(1, baseH / z))
    if (Math.abs(w - spec.w) > 0.006 || Math.abs(h - spec.h) > 0.006) continue
    const fx = w < 0.999 ? spec.x / (1 - w) : 0.5
    const fy = h < 0.999 ? spec.y / (1 - h) : 0.5
    return {
      aspect: a.key,
      zoom: Number(z.toFixed(3)),
      focusX: Math.round(Math.max(0, Math.min(1, fx)) * 1000) / 10,
      focusY: Math.round(Math.max(0, Math.min(1, fy)) * 1000) / 10,
    }
  }
  return null
}

function signed(v: number): string {
  return v > 0 ? `+${v}` : String(v)
}

function isValidDither(v: unknown): v is Dither {
  return v === 'stucki' || v === 'floyd_steinberg' || v === 'atkinson' || v === 'burkes' || v === 'blue_noise'
}

function isValidPalette(v: unknown): v is PaletteId {
  return v === 'e6_default' || v === 'e6_vivid' || v === 'e6_paper'
}

interface PushInfo {
  frameId: string
  deviceId: string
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
  const palettesQ = useAsync((signal) => api.get<{ default: string; items: PaletteInfo[] }>('/palettes', { signal }), 'studio-palettes')
  const mediaQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[]; next_cursor: string | null }>('/media', { signal, query: { status: 'active', media_type: 'image', limit: 100 } }),
    'studio-media',
  )
  const framesQ = useAsync((signal) => api.get<{ items: Frame[] }>('/frames', { signal, query: { limit: 18 } }), 'studio-frames')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'studio-devices')

  const templates = useMemo(() => (templatesQ.data?.items?.length ? templatesQ.data.items : FALLBACK_TEMPLATES), [templatesQ.data])
  const presets = useMemo(() => presetsQ.data?.items ?? [], [presetsQ.data])
  const paletteList = useMemo(() => palettesQ.data?.items ?? [], [palettesQ.data])
  const photos = useMemo(() => mediaQ.data?.items ?? [], [mediaQ.data])
  const frames = useMemo(() => framesQ.data?.items ?? [], [framesQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  /* ------------------------------------------------------------- selection */
  const [activeTab, setActiveTab] = useState<StudioTab>('templates')
  const [tplCat, setTplCat] = useState<string>('all')
  const [assetId, setAssetId] = useState<string | null>(() => searchParams.get('asset'))
  const [noPhotoMode, setNoPhotoMode] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const debouncedPicker = useDebounced(pickerQuery.trim().toLowerCase(), 200)

  const effectiveAssetId = useMemo(() => {
    if (noPhotoMode) return ''
    if (assetId && photos.some((p) => p.id === assetId)) return assetId
    return photos[0]?.id ?? ''
  }, [assetId, photos, noPhotoMode])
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
  const [params, setParams] = useState<TemplateParamsState>(PARAMS_DEFAULTS)
  const [presetId, setPresetId] = useState<string>('gallery')
  const [edit, setEdit] = useState<EditState>({ ...EDIT_DEFAULTS, contrast: 4, sharpness: 6 })
  const [dither, setDither] = useState<Dither>('stucki')
  const [strength, setStrength] = useState(1.0)
  const [paletteId, setPaletteId] = useState<PaletteId>('e6_default')
  const [autoEnhance, setAutoEnhance] = useState(true)
  const [orientation, setOrientation] = useState<Orientation>(0)
  const [extras, setExtras] = useState<string[]>([])
  const [saveCaptionToAsset, setSaveCaptionToAsset] = useState(false)

  /* crop state */
  const [cropAspect, setCropAspect] = useState<CropAspect>('orig')
  const [cropZoom, setCropZoom] = useState(1.0)
  const [focusX, setFocusX] = useState(50)
  const [focusY, setFocusY] = useState(50)
  const [customCrop, setCustomCrop] = useState<CropSpec | null>(null)
  const [cropDialogOpen, setCropDialogOpen] = useState(false)

  /* preview stage presentation */
  const [mockup, setMockup] = useState<MockupStyle>('walnut')
  const [compareOn, setCompareOn] = useState(false)
  const [splitPct, setSplitPct] = useState(50)
  const [zoom1to1, setZoom1to1] = useState(false)

  const currentTemplate = templates.find((t) => t.id === template) ?? templates[0]
  const isGallery = !!currentTemplate?.supports_gallery
  const supportsNoPhoto = !!currentTemplate?.supports_no_photo
  const schemaProps = currentTemplate?.params_schema?.properties ?? {}
  const supportsAlign = 'caption_align' in schemaProps
  const supportsFit = 'fit_mode' in schemaProps
  const supportsTheme = 'theme_mode' in schemaProps
  const canRender = !!effectiveAssetId || supportsNoPhoto

  const filteredTemplates = useMemo(() => {
    if (tplCat === 'all') return templates
    return templates.filter((t) => t.category === tplCat)
  }, [templates, tplCat])

  const cropSpec = useMemo(
    () => customCrop ?? computeCropSpec(selectedAsset?.width, selectedAsset?.height, cropAspect, cropZoom, focusX, focusY),
    [customCrop, selectedAsset?.width, selectedAsset?.height, cropAspect, cropZoom, focusX, focusY],
  )

  const apiEditPayload = useMemo(() => {
    const out: Record<string, unknown> = {
      brightness: edit.brightness,
      contrast: edit.contrast,
      saturation: edit.saturation,
      sharpness: edit.sharpness,
      rotate: edit.rotate,
      flip_h: edit.flip_h,
      flip_v: edit.flip_v,
    }
    if (cropSpec) out.crop = cropSpec
    return out
  }, [edit, cropSpec])

  /* ------------------------------------------------------------- devices */
  const [deviceId, setDeviceId] = useState('')
  const effectiveDeviceId = deviceId || devices.find((d) => d.online)?.id || devices.find((d) => d.recently_synced)?.id || devices[0]?.id || ''
  const effectiveDevice = devices.find((d) => d.id === effectiveDeviceId) || null

  /* -------------------------------------------------------------- render */
  const settingsKey = useMemo(
    () =>
      JSON.stringify({
        asset: supportsNoPhoto && noPhotoMode ? null : effectiveAssetId || null,
        template,
        params,
        edit: apiEditPayload,
        dither,
        strength,
        paletteId,
        autoEnhance,
        orientation,
        extras: isGallery ? extras : [],
        deviceId: effectiveDeviceId || null,
      }),
    [effectiveAssetId, noPhotoMode, supportsNoPhoto, template, params, apiEditPayload, dither, strength, paletteId, autoEnhance, orientation, extras, isGallery, effectiveDeviceId],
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
  const previewBusy = preview.loading || (previewStale && canRender)
  const liveResult = !previewStale ? preview.result : null
  const displayResult = liveResult || preview.result

  useEffect(() => {
    if (!canRender) return
    let alive = true
    const ac = new AbortController()
    setPreview((prev) => ({ key: renderKey, loading: true, result: prev.result, error: null }))
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.post<StudioRenderResult>(
          '/studio/render',
          {
            asset_id: noPhotoMode && supportsNoPhoto ? null : effectiveAssetId || null,
            template,
            template_params: params,
            edit: apiEditPayload,
            dither,
            strength,
            palette_id: paletteId,
            auto_enhance: autoEnhance,
            orientation_deg: orientation,
            extra_asset_ids: isGallery ? extras : [],
            device_id: effectiveDeviceId || null,
            include_original: true,
            save: false,
          },
          { signal: ac.signal },
        )
        if (alive) setPreview({ key: renderKey, loading: false, result: res, error: null })
      } catch (err) {
        if (!alive) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setPreview((prev) => ({ key: renderKey, loading: false, result: prev.result, error: errorMessage(err) }))
      }
    }, 340)
    return () => {
      alive = false
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [renderKey, canRender, effectiveAssetId, noPhotoMode, supportsNoPhoto, template, params, apiEditPayload, dither, strength, paletteId, autoEnhance, orientation, extras, isGallery, effectiveDeviceId])

  /* ---------------------------------------------------------- save / push / delete */
  const [saving, setSaving] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [pushingFrameId, setPushingFrameId] = useState<string | null>(null)
  const [deletingFrameId, setDeletingFrameId] = useState<string | null>(null)
  const [settingDefault, setSettingDefault] = useState(false)
  const [aiWriting, setAiWriting] = useState(false)
  const [saved, setSaved] = useState<{ settingsKey: string; frameId: string; frame: Frame; at: number } | null>(null)
  const [pushInfo, setPushInfo] = useState<PushInfo | null>(null)
  const hasUnsavedChanges = !saved || saved.settingsKey !== settingsKey

  async function saveFrame(): Promise<Frame | null> {
    const keyAtRequest = settingsKey
    const res = await api.post<StudioRenderResult>('/studio/render', {
      asset_id: noPhotoMode && supportsNoPhoto ? null : effectiveAssetId || null,
      template,
      template_params: params,
      edit: apiEditPayload,
      dither,
      strength,
      palette_id: paletteId,
      auto_enhance: autoEnhance,
      orientation_deg: orientation,
      extra_asset_ids: isGallery ? extras : [],
      device_id: effectiveDeviceId || null,
      save_caption_to_asset: saveCaptionToAsset,
      include_original: false,
      save: true,
    })
    if (res.quota) setQuota(res.quota)
    if (saveCaptionToAsset) mediaQ.reload()
    framesQ.reload()
    const frame = res.frame ?? null
    if (frame) setSaved({ settingsKey: keyAtRequest, frameId: frame.id, frame, at: Date.now() })
    return frame
  }

  async function saveOnly() {
    if (saving || pushing || !canRender) return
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
      deviceId: targetDeviceId,
      deviceName: targetDevice?.name || '相框',
      deliveredHint: !!res.delivered_hint,
      online: !!res.online,
      message: res.message || '',
      planId: res.plan_id || null,
      at: Date.now(),
    })
    devicesQ.reload()
    return res
  }

  async function pushCurrent() {
    if (pushing || saving || !canRender) return
    if (!effectiveDeviceId) {
      toast.info('还没有配对相框', '先去「配对新相框」绑定一台设备，或先点击「保存画面」。')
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
        res.delivered_hint ? '等待屏幕刷新回执后才会标记为已显示。' : (res.message || '尚未连接实时通道；会在下次同步/唤醒时取走这张画面。'),
      )
    } catch (err) {
      toast.error('推送失败', errorMessage(err))
    } finally {
      setPushing(false)
    }
  }

  async function pushExisting(frame: Frame) {
    if (!effectiveDeviceId) {
      toast.info('还没有选择相框', '请先在预览区下方选择目标相框。')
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

  async function deleteSavedFrame(frame: Frame) {
    if (deletingFrameId) return
    if (!window.confirm('确定删除这张已保存的画面吗？删除后会释放相关配额，且无法恢复。')) return
    setDeletingFrameId(frame.id)
    try {
      const res = await api.delete<{ ok: boolean; quota?: QuotaState }>(`/frames/${frame.id}`)
      if (res.quota) setQuota(res.quota)
      if (saved?.frameId === frame.id) setSaved(null)
      framesQ.reload()
      toast.success('已删除画面', '已释放对应的 E6R1 存储配额。')
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    } finally {
      setDeletingFrameId(null)
    }
  }

  async function applyAsDeviceDefault() {
    if (!effectiveDeviceId || settingDefault) return
    setSettingDefault(true)
    try {
      await api.patch(`/devices/${effectiveDeviceId}/config`, {
        settings: {
          display: {
            template,
            template_params: params,
            dither,
            dither_params: { strength },
            palette_id: paletteId,
            auto_enhance: autoEnhance,
            orientation_deg: orientation,
          },
        },
      })
      toast.success('已设为相框默认样式', `${effectiveDevice?.name || '目标相框'} 下次轮播将使用「${currentTemplate?.name || template}」与当前六色配置。`)
    } catch (err) {
      toast.error('保存默认样式失败', errorMessage(err))
    } finally {
      setSettingDefault(false)
    }
  }

  async function generateAiCaption() {
    if (aiWriting) return
    setAiWriting(true)
    try {
      const res = await api.post<{ title: string; subtitle: string; seal_text: string }>('/studio/ai-caption', {
        asset_id: effectiveAssetId || null,
        template,
        current_title: params.texts.title || selectedAsset?.title || '',
        current_story: params.texts.subtitle || params.texts.story || selectedAsset?.story_text || '',
        location: selectedAsset?.location_name || '',
      })
      const nextTexts = { ...params.texts }
      const slots = currentTemplate?.slots || []
      const keys = new Set(slots.map((s) => s.key))
      const titleKeys = ['title', 'headline', 'subtitle_zh', 'vertical_quote', 'event_title', 'motto', 'corner_sign', 'photo_caption', 'advice']
      const subtitleKeys = ['subtitle', 'story', 'message', 'body', 'subnote', 'caption', 'advice', 'voice_text', 'note', 'photo_caption']
      let changed = false
      if (res.title) {
        const key = titleKeys.find((k) => keys.has(k))
        if (key) { nextTexts[key] = res.title; changed = true }
      }
      if (res.subtitle) {
        const key = subtitleKeys.find((k) => keys.has(k) && k !== titleKeys.find((tk) => keys.has(tk)))
        if (key) { nextTexts[key] = res.subtitle; changed = true }
      }
      if (res.seal_text && keys.has('seal_text')) {
        nextTexts.seal_text = res.seal_text
        changed = true
      }
      if (!changed) {
        toast.info('这个模板没有可自动填入的展签文字', '可以在下方直接手动编辑现有文字槽位。')
        return
      }
      setParams((p) => ({ ...p, texts: nextTexts }))
      toast.success('已生成展签建议', '你可以在下方继续微调任意文字。')
    } catch (err) {
      toast.info('AI 帮写暂不可用', errorMessage(err))
    } finally {
      setAiWriting(false)
    }
  }

  /* -------------------------------------------------------------- actions */
  function selectAsset(id: string) {
    setNoPhotoMode(false)
    setAssetId(id)
    setExtras((prev) => prev.filter((x) => x !== id))
    const next = new URLSearchParams(searchParams)
    next.set('asset', id)
    setSearchParams(next, { replace: true })
  }

  function selectTemplate(def: TemplateDef) {
    setTemplate(def.id)
    const defAccent = def.params_schema?.properties?.accent_color?.default
    const defFont = def.params_schema?.properties?.font_style?.default
    setParams((prev) => ({
      ...prev,
      accent_color: (typeof defAccent === 'string' ? defAccent : prev.accent_color) as AccentKey,
      font_style: (typeof defFont === 'string' ? defFont : prev.font_style) as FontKey,
    }))
    if (def.supports_no_photo && !effectiveAssetId) {
      setNoPhotoMode(true)
    } else if (!def.supports_no_photo && noPhotoMode) {
      setNoPhotoMode(false)
    }
  }

  function loadSavedFrame(frame: Frame) {
    if (frame.media_id) {
      setNoPhotoMode(false)
      setAssetId(frame.media_id)
    } else {
      setNoPhotoMode(true)
    }
    setTemplate(frame.template || 'museum_v1')
    const tp = (frame.template_params || {}) as Partial<TemplateParamsState>
    setParams({
      ...PARAMS_DEFAULTS,
      ...tp,
      texts: typeof tp.texts === 'object' && tp.texts ? { ...tp.texts } : {},
    })
    const ed = frame.edit || {}
    setEdit({
      brightness: Number(ed.brightness) || 0,
      contrast: Number(ed.contrast) || 0,
      saturation: Number(ed.saturation) || 0,
      sharpness: Number(ed.sharpness) || 0,
      rotate: ([0, 90, 180, 270].includes(Number(ed.rotate)) ? Number(ed.rotate) : 0) as Orientation,
      flip_h: Boolean(ed.flip_h),
      flip_v: Boolean(ed.flip_v),
    })
    setDither(isValidDither(frame.dither) ? frame.dither : 'stucki')
    setPaletteId(isValidPalette(ed.palette_id) ? ed.palette_id : 'e6_default')
    setAutoEnhance(Boolean(ed.auto_enhance))
    setStrength(typeof ed.strength === 'number' && Number.isFinite(ed.strength) ? Math.max(0, Math.min(2, ed.strength)) : 1.0)
    setOrientation(([0, 90, 180, 270].includes(frame.orientation_deg) ? frame.orientation_deg : 0) as Orientation)
    const frameAsset = frame.media_id ? photos.find((p) => p.id === frame.media_id) : null
    const savedCrop = normalizeCropRect(ed.crop)
    const cropControls = savedCrop && !isFullCrop(savedCrop)
      ? inferCropControls(savedCrop, frameAsset?.width, frameAsset?.height)
      : null
    if (cropControls) {
      setCustomCrop(null)
      setCropAspect(cropControls.aspect)
      setCropZoom(cropControls.zoom)
      setFocusX(cropControls.focusX)
      setFocusY(cropControls.focusY)
    } else if (savedCrop && !isFullCrop(savedCrop)) {
      // Arbitrary saved crop rectangles cannot always be represented by the
      // fixed aspect + zoom controls. Preserve them exactly as custom crops.
      setCustomCrop(savedCrop)
      setCropAspect('orig')
      setCropZoom(1.0)
      setFocusX(50)
      setFocusY(50)
    } else {
      setCustomCrop(null)
      setCropAspect('orig')
      setCropZoom(1.0)
      setFocusX(50)
      setFocusY(50)
    }
    setExtras(Array.isArray(ed.extra_asset_ids)
      ? ed.extra_asset_ids.filter((x): x is string => typeof x === 'string' && x !== frame.media_id && photos.some((p) => p.id === x)).slice(0, 3)
      : [])
    setPresetId('')
    toast.success('已载入历史配方', '可继续修改文字、模板或六色参数并重新保存。')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function setSlotText(key: string, value: string) {
    setParams((prev) => ({ ...prev, texts: { ...prev.texts, [key]: value } }))
  }

  function resetSlotText(key: string) {
    setParams((prev) => {
      const next = { ...prev.texts }
      delete next[key]
      return { ...prev, texts: next }
    })
  }

  function toggleExtra(id: string) {
    if (id === effectiveAssetId) return
    setExtras((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      if (prev.length >= 3) {
        toast.info('最多再选 3 张补充照片', '画册拼贴支持 1 张主图 + 最多 3 张补充图。')
        return prev
      }
      return [...prev, id]
    })
  }

  function applyPreset(preset: StudioPreset) {
    setPresetId(preset.id)
    const e = preset.edit || {}
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-100, Math.min(100, Math.round(v))) : 0)
    setEdit((prev) => ({
      ...prev,
      brightness: num(e.brightness),
      contrast: num(e.contrast),
      saturation: num(e.saturation),
      sharpness: num(e.sharpness),
    }))
    setDither(isValidDither(preset.dither) ? preset.dither : 'stucki')
    setStrength(Math.max(0, Math.min(2, Number(preset.strength) || 1)))
    if (isValidPalette(preset.palette_id)) setPaletteId(preset.palette_id)
    if (typeof preset.auto_enhance === 'boolean') setAutoEnhance(preset.auto_enhance)
  }

  function resetAllAdjustments() {
    setEdit({ ...EDIT_DEFAULTS, contrast: 4, sharpness: 6 })
    setCustomCrop(null)
    setCropDialogOpen(false)
    setCropAspect('orig')
    setCropZoom(1.0)
    setFocusX(50)
    setFocusY(50)
    setDither('stucki')
    setStrength(1.0)
    setPaletteId('e6_default')
    setAutoEnhance(true)
    setPresetId('gallery')
  }

  function applyCustomCrop(next: CropSpec) {
    const normalized = normalizeCropRect(next)
    if (!normalized) return
    setCustomCrop(normalized)
    setCropAspect('orig')
    setCropZoom(1.0)
    setFocusX(50)
    setFocusY(50)
    setCropDialogOpen(false)
  }

  const isPortrait = orientation === 90 || orientation === 270
  const histogram = displayResult?.color_histogram
  const totalPixels = histogram ? Object.values(histogram).reduce((a, b) => a + b, 0) : 0
  const resolvedTexts = displayResult?.resolved_texts || {}

  const mockupWrapClass = {
    none: 'bg-canvas p-2 rounded-[26px]',
    walnut: 'frame-bezel-walnut p-3.5 sm:p-5 rounded-[26px]',
    oak: 'frame-bezel-oak p-3.5 sm:p-5 rounded-[26px]',
    white: 'frame-bezel-white p-3.5 sm:p-5 rounded-[26px]',
    charcoal: 'frame-bezel-charcoal p-3.5 sm:p-5 rounded-[26px]',
  }[mockup]

  const hasInitialLoading = mediaQ.loading && !photos.length && !noPhotoMode

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="六色电子纸创作台"
        title="创作台"
        subtitle="挑选画廊与刊物模板、直接编辑每一行展签文字，所见即所得预览 Spectra 6 六色真机效果。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={noPhotoMode ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => {
                if (noPhotoMode) {
                  setNoPhotoMode(false)
                  if (template === 'note_card_v1' && photos.length) setTemplate('museum_v1')
                } else {
                  setNoPhotoMode(true)
                  setTemplate('note_card_v1')
                  setActiveTab('text')
                }
              }}
            >
              <PenLine className="size-4" aria-hidden="true" />
              {noPhotoMode ? '返回照片创作' : '写一张纯文字便签'}
            </Button>
            <Link to="/gallery?upload=1">
              <Button variant="secondary" size="sm">
                <Upload className="size-4" aria-hidden="true" />
                上传新照片
              </Button>
            </Link>
          </div>
        }
      />

      {mediaQ.error ? <ErrorState error={mediaQ.error} onRetry={mediaQ.reload} /> : null}

      {hasInitialLoading ? (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1.25fr)_420px]">
          <div className="skeleton h-[460px] rounded-[28px]" />
          <div className="skeleton h-[460px] rounded-[28px]" />
        </div>
      ) : !canRender ? (
        <EmptyState
          icon={ImageIcon}
          title="图库里还没有照片"
          description="先上传一张喜欢的照片，或者直接切换到「今日便签」创作一张无图文字卡片推送给相框。"
          action={
            <>
              <Link to="/gallery?upload=1">
                <Button variant="primary">
                  <Upload className="size-4" aria-hidden="true" />
                  上传第一张照片
                </Button>
              </Link>
              <Button
                variant="secondary"
                onClick={() => {
                  setNoPhotoMode(true)
                  setTemplate('note_card_v1')
                  setActiveTab('text')
                }}
              >
                <PenLine className="size-4" aria-hidden="true" />
                直接写今日便签
              </Button>
            </>
          }
        />
      ) : (
        <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1.25fr)_430px]">
          {/* ======================== LEFT: PREVIEW STAGE ======================== */}
          <div className="space-y-4 xl:sticky xl:top-20">
            <section className="rounded-[28px] bg-surface p-4 shadow-soft sm:p-6">
              {/* Top stage meta bar — cleanly OUTSIDE the artwork */}
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-[15px] font-medium text-ink">
                    {currentTemplate?.name || template}
                  </span>
                  {currentTemplate?.subtitle_en ? (
                    <span className="text-[12px] text-quiet">{currentTemplate.subtitle_en}</span>
                  ) : null}
                  <Badge tone="neutral" className="tabular">
                    {isPortrait ? '480×800 竖屏' : '800×480 横屏'}
                  </Badge>
                  <Badge tone="neutral">{DITHER_NAMES[dither] || dither}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  {previewBusy ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-chip px-3 py-1 text-[12px] text-muted">
                      <Spinner className="size-3.5" />
                      实时渲染中…
                    </span>
                  ) : null}
                  {displayResult?.original_preview_data_url ? (
                    <button
                      type="button"
                      onClick={() => setCompareOn((v) => !v)}
                      className={cx(
                        'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors',
                        compareOn ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                      )}
                    >
                      <Columns2 className="size-3.5" aria-hidden="true" />
                      原图对比
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setZoom1to1((v) => !v)}
                    className={cx(
                      'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors',
                      zoom1to1 ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                    )}
                  >
                    <Maximize2 className="size-3.5" aria-hidden="true" />
                    1:1 像素
                  </button>
                </div>
              </div>

              {/* Canvas stage with optional virtual frame bezel */}
              <div className="flex justify-center">
                <div className={cx('w-full transition-all duration-300', isPortrait ? 'max-w-[360px]' : 'max-w-full', mockupWrapClass)}>
                  <div
                    className={cx(
                      'relative w-full overflow-hidden rounded-[12px] bg-[#ede9e0]',
                      zoom1to1 ? 'scroll-slim max-h-[540px] overflow-auto' : isPortrait ? 'frame-ratio-portrait' : 'frame-ratio',
                    )}
                  >
                    {displayResult?.preview_data_url ? (
                      zoom1to1 ? (
                        <img
                          src={displayResult.preview_data_url}
                          alt="E6 六色 1:1 像素预览"
                          width={displayResult.preview_width || (isPortrait ? 480 : 800)}
                          height={displayResult.preview_height || (isPortrait ? 800 : 480)}
                          className="max-w-none"
                          style={{ imageRendering: 'pixelated' }}
                        />
                      ) : (
                        <>
                          <img
                            src={displayResult.preview_data_url}
                            alt="E6 六色渲染预览"
                            className="h-full w-full object-contain"
                          />
                          {compareOn && displayResult.original_preview_data_url ? (
                            <>
                              <img
                                src={displayResult.original_preview_data_url}
                                alt="未抖动排版原图"
                                className="pointer-events-none absolute inset-0 h-full w-full object-contain"
                                style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                              />
                              <div
                                className="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.45)]"
                                style={{ left: `${splitPct}%` }}
                              />
                              <span className="pointer-events-none absolute bottom-2.5 left-3 rounded-full bg-black/65 px-2.5 py-0.5 text-[11px] text-white backdrop-blur-sm">
                                彩色排版原图
                              </span>
                              <span className="pointer-events-none absolute right-3 bottom-2.5 rounded-full bg-black/65 px-2.5 py-0.5 text-[11px] text-white backdrop-blur-sm">
                                E6 六色模拟
                              </span>
                            </>
                          ) : null}
                        </>
                      )
                    ) : (
                      <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 text-quiet">
                        <Spinner />
                        <span className="text-[13px]">正在生成六色真机预览…</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Before/After slider control */}
              {compareOn && !zoom1to1 && displayResult?.original_preview_data_url ? (
                <div className="mt-3 flex items-center gap-3 rounded-full bg-canvas px-4 py-1.5">
                  <span className="text-[11px] text-quiet">彩色原图</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={splitPct}
                    onChange={(e) => setSplitPct(Number(e.target.value))}
                    aria-label="原图与六色模拟对比滑块"
                    className="range-sky flex-1"
                    style={{ '--range-fill': `${splitPct}%` } as CSSProperties}
                  />
                  <span className="text-[11px] text-quiet">六色模拟</span>
                </div>
              ) : null}

              {/* Mockup selector + 6-color ink distribution bar */}
              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-[12px] text-quiet">虚拟画框</span>
                  {MOCKUP_OPTIONS.map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => setMockup(m.key)}
                      className={cx(
                        'inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12px] transition-colors',
                        mockup === m.key ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                      )}
                    >
                      <span
                        className="size-3 rounded-full ring-1 ring-black/15"
                        style={{ backgroundColor: m.swatch }}
                        aria-hidden="true"
                      />
                      {m.label}
                    </button>
                  ))}
                </div>
                {preview.error ? (
                  <Button variant="secondary" size="sm" onClick={() => setRetryTick((t) => t + 1)}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    重试渲染
                  </Button>
                ) : null}
              </div>

              {preview.error ? (
                <InlineNotice tone="danger" title="预览生成失败" className="mt-3">
                  {preview.error}
                </InlineNotice>
              ) : null}

              {/* 6-Color Ink Usage Bar */}
              {histogram && totalPixels > 0 ? (
                <div className="mt-4 rounded-[20px] bg-canvas p-3">
                  <div className="mb-2 flex items-center justify-between text-[12px]">
                    <span className="font-medium text-ink">六色墨水分布</span>
                    <span className="tabular text-quiet">
                      {fmtBytes(displayResult?.byte_size || 192032)} · E6R1 4bpp
                    </span>
                  </div>
                  <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-chip">
                    {INK_META.map((c) => {
                      const pct = ((histogram[c.key] || 0) / totalPixels) * 100
                      if (pct < 0.3) return null
                      return (
                        <div
                          key={c.key}
                          title={`${c.label} ${pct.toFixed(1)}%`}
                          style={{ width: `${pct}%`, backgroundColor: c.hex }}
                        />
                      )
                    })}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-quiet">
                    {INK_META.map((c) => {
                      const pct = ((histogram[c.key] || 0) / totalPixels) * 100
                      return (
                        <span key={c.key} className="inline-flex items-center gap-1 tabular">
                          <span
                            className="size-2.5 rounded-full ring-1 ring-black/15"
                            style={{ backgroundColor: c.hex }}
                            aria-hidden="true"
                          />
                          {c.label} {pct.toFixed(0)}%
                        </span>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              {/* Action bar: Device select + Secondary actions + ONE Primary CTA */}
              <div className="mt-5 flex flex-col gap-3 rounded-[24px] bg-canvas p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <Select
                      aria-label="选择目标相框"
                      value={effectiveDeviceId}
                      onChange={(e) => setDeviceId(e.target.value)}
                      disabled={!devices.length}
                    >
                      {!devices.length ? (
                        <option value="">暂无已配对相框</option>
                      ) : (
                        devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name} · {d.online ? '在线' : d.recently_synced ? '最近同步' : '离线 / 休眠'}
                          </option>
                        ))
                      )}
                    </Select>
                  </div>
                  <Button
                    variant="primary"
                    size="md"
                    loading={pushing}
                    disabled={!canRender || saving || !effectiveDeviceId}
                    onClick={() => void pushCurrent()}
                    className="sm:shrink-0"
                  >
                    <SendHorizontal className="size-4" aria-hidden="true" />
                    {hasUnsavedChanges ? '保存并推送到相框' : '推送到相框'}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" loading={saving} disabled={!canRender || pushing || !hasUnsavedChanges} onClick={() => void saveOnly()}>
                    <Save className="size-3.5" aria-hidden="true" />
                    {hasUnsavedChanges ? '仅保存画面' : '已保存'}
                  </Button>
                  {effectiveDeviceId ? (
                    <Button variant="ghost" size="sm" loading={settingDefault} onClick={() => void applyAsDeviceDefault()}>
                      <FrameIcon className="size-3.5" aria-hidden="true" />
                      设为相框默认模板
                    </Button>
                  ) : null}
                  {saved?.frame?.frame_url ? (
                    <a href={appUrl(saved.frame.frame_url)} download={`${saved.frame.id}.e6r1`}>
                      <Button variant="ghost" size="sm">
                        <Download className="size-3.5" aria-hidden="true" />
                        下载 .e6r1
                      </Button>
                    </a>
                  ) : null}
                </div>

                {pushInfo ? (
                  pushInfo.planId ? (
                    <DeliveryProgress deviceId={pushInfo.deviceId} planId={pushInfo.planId} deviceName={pushInfo.deviceName} />
                  ) : (
                    <InlineNotice tone="info" title={`${pushInfo.deviceName} · 已入队`}>
                      {pushInfo.message}
                    </InlineNotice>
                  )
                ) : null}
              </div>
            </section>
          </div>

          {/* ======================== RIGHT: CONTROL PANEL ======================== */}
          <aside className="rounded-[28px] bg-surface p-4 shadow-soft sm:p-5">
            <Tabs<StudioTab>
              ariaLabel="创作台控制面板"
              value={activeTab}
              onChange={setActiveTab}
              className="w-full justify-between"
              items={[
                { id: 'templates', label: '模板', icon: Layers },
                { id: 'text', label: '文字', icon: Type },
                { id: 'tune', label: '构图六色', icon: SlidersHorizontal },
                { id: 'photo', label: '照片', icon: ImageIcon, count: photos.length },
              ]}
            />

            {/* ---------------- TAB 1: TEMPLATES ---------------- */}
            {activeTab === 'templates' ? (
              <div className="mt-5 space-y-4">
                <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-1">
                  {TEMPLATE_CATEGORIES.map((cat) => (
                    <button
                      key={cat.key}
                      type="button"
                      onClick={() => setTplCat(cat.key)}
                      className={cx(
                        'h-8 shrink-0 rounded-full px-3.5 text-[12px] font-medium transition-colors',
                        tplCat === cat.key ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                      )}
                    >
                      {cat.label}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  {filteredTemplates.map((tpl) => {
                    const active = tpl.id === template
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => selectTemplate(tpl)}
                        className={cx(
                          'group flex flex-col rounded-[22px] p-2.5 text-left transition-all duration-200',
                          active ? 'bg-chip shadow-soft' : 'bg-canvas hover:bg-chip/70',
                        )}
                      >
                        <TemplateMiniPreview layoutIcon={tpl.layout_icon} accent={tpl.accent} selected={active} />
                        <div className="mt-2.5 flex items-center justify-between gap-1 px-0.5">
                          <span className="truncate text-[13px] font-medium text-ink">{tpl.name}</span>
                          {active ? (
                            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-ink text-white">
                              <Check className="size-3" strokeWidth={2.5} aria-hidden="true" />
                            </span>
                          ) : tpl.supports_no_photo ? (
                            <span className="rounded-full bg-surface px-1.5 py-0.5 text-[10px] text-quiet">无图可用</span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 line-clamp-2 px-0.5 text-[11px] leading-4 text-quiet">{tpl.description}</p>
                      </button>
                    )
                  })}
                </div>

                {/* Quick jump to edit text of selected template */}
                <div className="flex items-center justify-between gap-3 rounded-[22px] bg-canvas px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-ink">想修改「{currentTemplate?.name}」里的文字？</p>
                    <p className="text-[12px] text-quiet">支持自定义标题、副标题、日期、印章或隐藏任意字段。</p>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => setActiveTab('text')}>
                    <PenLine className="size-3.5" aria-hidden="true" />
                    去编辑
                  </Button>
                </div>

                {/* Collage extra photos */}
                {isGallery && photos.length > 1 ? (
                  <div className="rounded-[22px] bg-canvas p-3.5">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-medium text-ink">补充照片（{extras.length}/3）</span>
                      {extras.length ? (
                        <button type="button" onClick={() => setExtras([])} className="text-[12px] text-link hover:underline">
                          清空
                        </button>
                      ) : null}
                    </div>
                    <div className="grid grid-cols-4 gap-2">
                      {photos
                        .filter((p) => p.id !== effectiveAssetId)
                        .slice(0, 12)
                        .map((p) => {
                          const idx = extras.indexOf(p.id)
                          const picked = idx >= 0
                          return (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => toggleExtra(p.id)}
                              className={cx(
                                'relative overflow-hidden rounded-[14px] transition-transform active:scale-95',
                                picked && 'ring-2 ring-ink',
                              )}
                              style={{ aspectRatio: '4 / 3' }}
                            >
                              <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '补充照片'} className="h-full w-full" />
                              {picked ? (
                                <span className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-ink text-[11px] font-medium text-white">
                                  {idx + 2}
                                </span>
                              ) : null}
                            </button>
                          )
                        })}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* ---------------- TAB 2: EDITABLE TEMPLATE TEXT & STYLE ---------------- */}
            {activeTab === 'text' ? (
              <div className="mt-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[22px] bg-canvas px-4 py-2.5">
                  <ToggleRow
                    label="显示模板文字"
                    checked={params.show_caption}
                    onChange={(v) => setParams((p) => ({ ...p, show_caption: v }))}
                  />
                  <div className="flex items-center gap-2 pb-1">
                    <Button variant="secondary" size="sm" loading={aiWriting} onClick={() => void generateAiCaption()}>
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      AI 帮写展签
                    </Button>
                    {Object.keys(params.texts).length > 0 ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setParams((p) => ({ ...p, texts: {} }))}
                      >
                        <RotateCcw className="size-3.5" aria-hidden="true" />
                        恢复默认
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Dynamic editable text slots from currentTemplate.slots */}
                <div className="space-y-4">
                  {(currentTemplate?.slots || []).map((slot) => {
                    const hasCustom = slot.key in params.texts
                    const value = hasCustom ? params.texts[slot.key] : resolvedTexts[slot.key] ?? ''
                    const maxLen = slot.max_length || 120
                    const isHidden = hasCustom && params.texts[slot.key] === ''
                    return (
                      <div key={slot.key} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 px-1">
                          <label htmlFor={`slot-${slot.key}`} className="text-[13px] font-medium text-ink">
                            {slot.label}
                          </label>
                          <div className="flex items-center gap-2 text-[11px]">
                            {isHidden ? (
                              <span className="text-quiet">已隐藏</span>
                            ) : (
                              <span className="tabular text-quiet">
                                {value.length}/{maxLen}
                              </span>
                            )}
                            {!isHidden ? (
                              <button
                                type="button"
                                onClick={() => setSlotText(slot.key, '')}
                                className="text-quiet transition-colors hover:text-ink"
                              >
                                清空隐藏
                              </button>
                            ) : null}
                            {hasCustom ? (
                              <button
                                type="button"
                                onClick={() => resetSlotText(slot.key)}
                                className="text-link hover:underline"
                              >
                                恢复默认
                              </button>
                            ) : null}
                          </div>
                        </div>
                        {slot.multiline ? (
                          <Textarea
                            id={`slot-${slot.key}`}
                            rows={3}
                            maxLength={maxLen}
                            value={value}
                            placeholder={slot.placeholder}
                            onChange={(e) => setSlotText(slot.key, e.target.value)}
                          />
                        ) : (
                          <Input
                            id={`slot-${slot.key}`}
                            maxLength={maxLen}
                            value={value}
                            placeholder={slot.placeholder}
                            onChange={(e) => setSlotText(slot.key, e.target.value)}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>

                {selectedAsset ? (
                  <Checkbox
                    checked={saveCaptionToAsset}
                    onChange={setSaveCaptionToAsset}
                    label="保存画面时同步更新照片库里的标题与故事"
                  />
                ) : null}

                {/* Typography, Ink Accent & Layout Options */}
                <div className="space-y-4 rounded-[24px] bg-canvas p-4">
                  <div>
                    <p className="mb-2 text-[12px] font-medium text-muted">点缀墨水色</p>
                    <div className="flex flex-wrap gap-2">
                      {ACCENT_SWATCHES.map((s) => (
                        <button
                          key={s.key}
                          type="button"
                          onClick={() => setParams((p) => ({ ...p, accent_color: s.key }))}
                          className={cx(
                            'inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors',
                            params.accent_color === s.key ? 'bg-ink text-white' : 'bg-surface text-ink shadow-soft hover:bg-chip',
                          )}
                        >
                          <span className="size-3 rounded-full ring-1 ring-black/15" style={{ backgroundColor: s.hex }} aria-hidden="true" />
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <p className="mb-2 text-[12px] font-medium text-muted">字体气质</p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {FONT_OPTIONS.map((f) => (
                        <button
                          key={f.key}
                          type="button"
                          onClick={() => setParams((p) => ({ ...p, font_style: f.key }))}
                          className={cx(
                            'h-9 rounded-full px-3 text-[12px] font-medium transition-colors',
                            params.font_style === f.key ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                          )}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {supportsAlign ? (
                    <div>
                      <p className="mb-2 text-[12px] font-medium text-muted">展签对齐</p>
                      <div className="grid grid-cols-3 gap-1.5">
                        {(['left', 'center', 'right'] as CaptionAlign[]).map((a) => (
                          <button
                            key={a}
                            type="button"
                            onClick={() => setParams((p) => ({ ...p, caption_align: a }))}
                            className={cx(
                              'h-9 rounded-full text-[12px] font-medium transition-colors',
                              params.caption_align === a ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                            )}
                          >
                            {a === 'left' ? '左对齐' : a === 'center' ? '居中' : '右对齐'}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {supportsTheme ? (
                    <div>
                      <p className="mb-2 text-[12px] font-medium text-muted">刊面底色</p>
                      <div className="grid grid-cols-2 gap-1.5">
                        {(['light', 'dark'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setParams((p) => ({ ...p, theme_mode: m }))}
                            className={cx(
                              'h-9 rounded-full text-[12px] font-medium transition-colors',
                              params.theme_mode === m ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                            )}
                          >
                            {m === 'light' ? '纸白亮版' : '墨黑夜版'}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {supportsFit ? (
                    <div>
                      <p className="mb-2 text-[12px] font-medium text-muted">照片适配方式</p>
                      <div className="grid grid-cols-2 gap-1.5">
                        {([
                          ['cover', '铺满裁切'],
                          ['contain', '完整留边'],
                          ['smart', '智能适配'],
                          ['blur', '柔焦延展'],
                        ] as const).map(([m, label]) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setParams((p) => ({ ...p, fit_mode: m }))}
                            className={cx(
                              'h-9 rounded-full text-[12px] font-medium transition-colors',
                              params.fit_mode === m ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                            )}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="mt-2 px-1 text-[11px] leading-4 text-quiet">
                        {params.fit_mode === 'cover'
                          ? '用照片铺满画框；比例不同时居中裁去溢出部分，不拉伸。'
                          : params.fit_mode === 'contain'
                            ? '保留照片全貌，在画框内留边；窄屏/竖图也不会切掉主体。'
                            : params.fit_mode === 'smart'
                              ? '只裁一点就能铺满时铺满，否则保留全貌，并按画面明暗自动配纸白或墨黑边。'
                              : '完整照片叠在柔焦延展的背景上，适合竖画、细长卷轴与比例差异大的作品。'}
                      </p>
                      {params.fit_mode === 'contain' ? (
                        <div className="mt-3">
                          <p className="mb-1.5 text-[12px] font-medium text-muted">留边颜色</p>
                          <div className="grid grid-cols-3 gap-1.5">
                            {([
                              ['paper', '纸白边'],
                              ['ink', '墨黑边'],
                              ['auto', '自动反差'],
                            ] as const).map(([m, label]) => (
                              <button
                                key={m}
                                type="button"
                                aria-pressed={params.matte_color === m}
                                onClick={() => setParams((p) => ({ ...p, matte_color: m }))}
                                className={cx(
                                  'h-9 rounded-full text-[12px] font-medium transition-colors',
                                  params.matte_color === m ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                                )}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          <p className="mt-1.5 px-1 text-[11px] leading-4 text-quiet">
                            自动反差：画面边缘偏亮且素净时选墨黑边，其余选纸白边。
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="pt-1">
                    <ToggleRow
                      label={
                        <span className="inline-flex items-center gap-1.5">
                          <QrCode className="size-4 text-icon" aria-hidden="true" />
                          角落添加可扫二维码
                        </span>
                      }
                      description="可将相框展示页、游记或音乐链接印在画面角落。"
                      checked={params.show_qr}
                      onChange={(v) => setParams((p) => ({ ...p, show_qr: v }))}
                    />
                    {params.show_qr ? (
                      <Input
                        className="mt-2 bg-surface"
                        value={params.qr_url}
                        placeholder="输入完整链接，例如 https://..."
                        onChange={(e) => setParams((p) => ({ ...p, qr_url: e.target.value }))}
                      />
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            {/* ---------------- TAB 3: CROP, ROTATE & E6 DITHER ---------------- */}
            {activeTab === 'tune' ? (
              <div className="mt-5 space-y-5">
                {/* Orientation */}
                <div>
                  <p className="mb-2 text-[13px] font-medium text-ink">相框摆放方向</p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {ORIENTATIONS.map((o) => (
                      <button
                        key={o.value}
                        type="button"
                        onClick={() => setOrientation(o.value)}
                        className={cx(
                          'flex items-center justify-between rounded-full px-3.5 py-2 text-[12px] font-medium transition-colors',
                          orientation === o.value ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                        )}
                      >
                        <span>{o.label}</span>
                        <span className={cx('tabular text-[11px]', orientation === o.value ? 'text-white/75' : 'text-quiet')}>{o.hint}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Crop & Rotate/Flip (only when a photo is active) */}
                {selectedAsset ? (
                  <div className="space-y-3 rounded-[24px] bg-canvas p-4">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                        <Crop className="size-4 text-icon" aria-hidden="true" />
                        裁切与旋转
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          title="顺时针旋转 90°"
                          onClick={() => setEdit((e) => ({ ...e, rotate: (((e.rotate + 90) % 360) as Orientation) }))}
                          className="inline-flex h-8 items-center gap-1 rounded-full bg-surface px-2.5 text-[12px] text-ink shadow-soft hover:bg-chip"
                        >
                          <RotateCw className="size-3.5" aria-hidden="true" />
                          {edit.rotate}°
                        </button>
                        <button
                          type="button"
                          title="水平翻转"
                          onClick={() => setEdit((e) => ({ ...e, flip_h: !e.flip_h }))}
                          className={cx(
                            'flex size-8 items-center justify-center rounded-full shadow-soft transition-colors',
                            edit.flip_h ? 'bg-ink text-white' : 'bg-surface text-ink hover:bg-chip',
                          )}
                        >
                          <FlipHorizontal2 className="size-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          title="垂直翻转"
                          onClick={() => setEdit((e) => ({ ...e, flip_v: !e.flip_v }))}
                          className={cx(
                            'flex size-8 items-center justify-center rounded-full shadow-soft transition-colors',
                            edit.flip_v ? 'bg-ink text-white' : 'bg-surface text-ink hover:bg-chip',
                          )}
                        >
                          <FlipVertical2 className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {CROP_ASPECTS.map((a) => (
                        <button
                          key={a.key}
                          type="button"
                          aria-pressed={!customCrop && cropAspect === a.key}
                          onClick={() => {
                            setCustomCrop(null)
                            setCropAspect(a.key)
                          }}
                          className={cx(
                            'h-8 rounded-full px-3 text-[12px] font-medium transition-colors',
                            !customCrop && cropAspect === a.key ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                          )}
                        >
                          {a.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        aria-pressed={!!customCrop}
                        onClick={() => setCropDialogOpen(true)}
                        className={cx(
                          'inline-flex h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium transition-colors',
                          customCrop ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                        )}
                      >
                        <Crop className="size-3.5" aria-hidden="true" />
                        自定义裁切…
                      </button>
                    </div>
                    {customCrop ? (
                      <div className="flex flex-wrap items-center gap-2 text-[11px] leading-4 text-quiet">
                        <span>已应用自定义裁切；使用缩放、焦点或比例按钮会切回按比例裁切。</span>
                        <button type="button" onClick={() => setCustomCrop(null)} className="font-medium text-link hover:underline">
                          清除
                        </button>
                      </div>
                    ) : null}

                    <EditSlider
                      id="crop-zoom"
                      label="裁切缩放"
                      value={cropZoom}
                      min={1}
                      max={2.4}
                      step={0.05}
                      onChange={(value) => {
                        setCustomCrop(null)
                        setCropZoom(value)
                      }}
                      format={(v) => `${v.toFixed(2)}×`}
                    />

                    {cropSpec && !customCrop ? (
                      <div className="grid grid-cols-2 gap-3">
                        <EditSlider
                          id="crop-fx"
                          label="水平焦点"
                          value={focusX}
                          min={0}
                          max={100}
                          step={2}
                          onChange={(value) => {
                            setCustomCrop(null)
                            setFocusX(value)
                          }}
                          format={(v) => `${v}%`}
                        />
                        <EditSlider
                          id="crop-fy"
                          label="垂直焦点"
                          value={focusY}
                          min={0}
                          max={100}
                          step={2}
                          onChange={(value) => {
                            setCustomCrop(null)
                            setFocusY(value)
                          }}
                          format={(v) => `${v}%`}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Presets */}
                {presets.length ? (
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                        <Wand2 className="size-4 text-icon" aria-hidden="true" />
                        六色风格预设
                      </span>
                      <button type="button" onClick={resetAllAdjustments} className="text-[12px] text-link hover:underline">
                        全部重置
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {presets.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => applyPreset(p)}
                          className={cx(
                            'h-9 rounded-full px-3.5 text-[12px] font-medium transition-colors',
                            presetId === p.id ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                          )}
                        >
                          {p.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* 5 Dithering Algorithms & 3 Palettes */}
                <div className="space-y-3 rounded-[24px] bg-canvas p-4">
                  <Field
                    label="六色抖动算法（OKLab + 线性光学扩散）"
                    hint={DITHER_OPTIONS.find((d) => d.value === dither)?.hint}
                  >
                    <Select value={dither} onChange={(e) => { setDither(e.target.value as Dither); setPresetId('') }}>
                      {DITHER_OPTIONS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </Select>
                  </Field>

                  <Field
                    label="屏幕反射色彩校准"
                    hint={
                      paletteList.find((p) => p.id === paletteId)?.note ||
                      PALETTE_OPTIONS.find((p) => p.value === paletteId)?.hint
                    }
                  >
                    <div className="grid grid-cols-3 gap-1.5">
                      {PALETTE_OPTIONS.map((p) => (
                        <button
                          key={p.value}
                          type="button"
                          onClick={() => { setPaletteId(p.value); setPresetId('') }}
                          className={cx(
                            'h-9 rounded-full text-[12px] font-medium transition-colors',
                            paletteId === p.value ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                          )}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </Field>

                  <ToggleRow
                    label="E6 智能色域增强"
                    description="针对电子纸对比度自动轻度拉伸动态范围并提振饱和度。"
                    checked={autoEnhance}
                    onChange={(v) => { setAutoEnhance(v); setPresetId('') }}
                  />

                  <EditSlider
                    id="dither-strength"
                    label="抖动强度"
                    value={strength}
                    min={0}
                    max={1.5}
                    step={0.05}
                    onChange={(v) => { setStrength(v); setPresetId('') }}
                    format={(v) => `${Math.round(v * 100)}%`}
                  />
                </div>

                {/* Fine tone sliders */}
                <div className="space-y-3 rounded-[24px] bg-canvas p-4">
                  <p className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                    <Palette className="size-4 text-icon" aria-hidden="true" />
                    精细调色
                  </p>
                  {STYLE_SLIDERS.map((s) => (
                    <EditSlider
                      key={s.key}
                      id={`tone-${s.key}`}
                      label={s.label}
                      hint={s.hint}
                      value={edit[s.key]}
                      min={-60}
                      max={60}
                      step={2}
                      onChange={(v) => {
                        setEdit((prev) => ({ ...prev, [s.key]: v }))
                        setPresetId('')
                      }}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            {/* ---------------- TAB 4: PHOTO PICKER ---------------- */}
            {activeTab === 'photo' ? (
              <div className="mt-5 space-y-4">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
                  <Input
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    placeholder="按标题、地点或标签筛选照片…"
                    className="pr-10 pl-10"
                  />
                  {pickerQuery ? (
                    <button
                      type="button"
                      onClick={() => setPickerQuery('')}
                      aria-label="清空搜索"
                      className="absolute top-1/2 right-3 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-quiet hover:bg-chip-strong hover:text-ink"
                    >
                      <X className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>

                <div className="scroll-slim grid max-h-[540px] grid-cols-2 gap-2.5 overflow-y-auto pr-1">
                  {filteredPhotos.map((p) => {
                    const selected = !noPhotoMode && p.id === effectiveAssetId
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => selectAsset(p.id)}
                        className={cx(
                          'group relative overflow-hidden rounded-[20px] bg-canvas text-left transition-all',
                          selected ? 'ring-2 ring-ink shadow-soft' : 'hover:opacity-95',
                        )}
                      >
                        <div className="w-full overflow-hidden" style={{ aspectRatio: '4 / 3' }}>
                          <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} className="h-full w-full" />
                        </div>
                        <div className="px-2.5 py-2">
                          <p className="truncate text-[12px] font-medium text-ink">{p.title || p.original_filename || '未命名照片'}</p>
                          <p className="truncate text-[11px] text-quiet">{p.location_name || timeAgo(p.created_at)}</p>
                        </div>
                        {selected ? (
                          <span className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-full bg-ink text-white shadow-float">
                            <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </aside>
        </div>
      )}

      {/* ======================== SAVED FRAMES GALLERY ======================== */}
      <section className="space-y-4">
        <SectionHeader
          title="已保存的画面"
          subtitle="可随时载入重新编辑、一键推送给任意相框、下载 .e6r1 硬件帧，或删除释放配额。"
          action={
            <span className="tabular text-[13px] text-quiet">
              共 {frames.length} 张
            </span>
          }
        />

        {!frames.length ? (
          <div className="rounded-[28px] bg-surface px-6 py-10 text-center text-[14px] text-quiet shadow-soft">
            还没有保存过的画面。调整好模板与文字后，点击「仅保存画面」或「保存并推送到相框」即可留存。
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {frames.map((frame) => {
              const tpl = templates.find((t) => t.id === frame.template)
              const portrait = frame.orientation_deg === 90 || frame.orientation_deg === 270
              return (
                <article key={frame.id} className="flex flex-col overflow-hidden rounded-[26px] bg-surface p-3.5 shadow-soft">
                  <div className="flex items-center justify-center overflow-hidden rounded-[20px] bg-canvas p-2">
                    <img
                      src={appUrl(frame.preview_url)}
                      alt={tpl?.name || frame.template}
                      loading="lazy"
                      className={cx('rounded-[10px] object-contain', portrait ? 'h-[190px] w-auto' : 'aspect-[5/3] w-full')}
                    />
                  </div>
                  <div className="mt-3 flex items-start justify-between gap-2 px-1">
                    <div className="min-w-0">
                      <p className="truncate text-[14px] font-medium text-ink">{tpl?.name || frame.template}</p>
                      <p className="mt-0.5 text-[12px] text-quiet">
                        {DITHER_NAMES[frame.dither] || frame.dither} · {frame.orientation_deg}° · {timeAgo(frame.created_at)}
                      </p>
                    </div>
                    <span className="tabular shrink-0 text-[11px] text-quiet">{fmtBytes(frame.byte_size)}</span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 pt-1">
                    <Button variant="secondary" size="sm" onClick={() => loadSavedFrame(frame)}>
                      <PenLine className="size-3.5" aria-hidden="true" />
                      载入编辑
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={pushingFrameId === frame.id}
                      disabled={!effectiveDeviceId}
                      onClick={() => void pushExisting(frame)}
                    >
                      <SendHorizontal className="size-3.5" aria-hidden="true" />
                      推送
                    </Button>
                    <a href={appUrl(frame.frame_url)} download={`${frame.id}.e6r1`}>
                      <Button variant="ghost" size="sm" aria-label="下载硬件帧文件">
                        <Download className="size-3.5" aria-hidden="true" />
                      </Button>
                    </a>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ml-auto text-quiet hover:bg-danger-soft hover:text-danger"
                      loading={deletingFrameId === frame.id}
                      onClick={() => void deleteSavedFrame(frame)}
                      aria-label="删除画面"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>
      {cropDialogOpen && selectedAsset ? (
        <CropDialog
          src={appUrl(selectedAsset.preview_url || selectedAsset.original_url)}
          width={selectedAsset.width || 800}
          height={selectedAsset.height || 480}
          rotate={edit.rotate}
          flipH={edit.flip_h}
          flipV={edit.flip_v}
          initialCrop={cropSpec ?? FULL_CROP}
          onCancel={() => setCropDialogOpen(false)}
          onApply={applyCustomCrop}
        />
      ) : null}
    </div>
  )
}
