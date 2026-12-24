import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  BookmarkCheck,
  Crop,
  Download,
  FlipHorizontal2,
  FlipVertical2,
  RotateCcw,
  RotateCw,
  Save,
  SendHorizontal,
  SlidersHorizontal,
  Sparkles,
  Type,
  LayoutGrid,
} from 'lucide-react'
import { Button, Checkbox, Field, InlineNotice, Input, Modal, Select, Switch, Tabs, Textarea } from '../ui'
import { E6ComparePreview } from '../E6ComparePreview'
import { DeliveryProgress } from '../device/DeliveryProgress'
import { TemplateMiniPreview } from '../studio/TemplateMiniPreview'
import { useAuth } from '../../context/AuthContext'
import { useToast } from '../../context/ToastContext'
import { api, appUrl, errorMessage } from '../../lib/api'
import { cx } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import { FULL_CROP, isFullCrop, normalizeCropRect } from '../../lib/crop'
import { CropDialog, type AspectKey } from '../CropDialog'
import type {
  DeviceSummary,
  Frame,
  MediaAsset,
  PaletteInfo,
  PhotoPreset,
  PhotoPresetCrop,
  PhotoPresetRecipe,
  PhotoPresetResponse,
  StudioPreset,
  StudioRenderResult,
  TemplateDef,
} from '../../lib/types'

type EditorTab = 'template' | 'text' | 'tune'
type AccentKey = 'red' | 'blue' | 'green' | 'yellow' | 'ink'
type FontKey = 'serif' | 'sans' | 'mono'
type CropAspect = 'free' | '5:3' | '3:5' | '1:1'
type FitMode = 'cover' | 'contain' | 'smart' | 'blur'
type MatteColor = 'paper' | 'ink' | 'auto'

// Keep these labels and hints in sync with DeviceConfigModals.tsx so casting
// and editing describe the same treatment for the same template parameters.
const FIT_OPTIONS: Array<{ value: FitMode; label: string; hint: string }> = [
  { value: 'cover', label: '铺满 · 居中裁切', hint: '居中裁切铺满画框，保留现有构图。' },
  { value: 'contain', label: '完整保留 · 留边', hint: '完整保留画面，用选定衬边补齐空余。' },
  { value: 'smart', label: '智能适配', hint: '比例接近时铺满；差异较大时不裁切，并自动选择衬边。' },
  { value: 'blur', label: '柔焦延展', hint: '完整保留前景，用同图柔焦铺底，营造电影感。' },
]

const MATTE_OPTIONS: Array<{ value: MatteColor; label: string; hint: string }> = [
  { value: 'paper', label: '纸白边 · 暖纸留白', hint: '暖纸白衬边，清爽而克制。' },
  { value: 'ink', label: '墨黑边 · 高对比', hint: '墨黑衬边，像装裱在黑卡纸上。' },
  { value: 'auto', label: '自动衬边 · 随明暗选择', hint: '浅色画面配墨黑，深色或浓郁画面配纸白。' },
]

const ACCENTS: Array<{ id: AccentKey; hex: string; label: string }> = [
  { id: 'red', hex: '#ae392d', label: '朱红' },
  { id: 'blue', hex: '#2e5a8d', label: '群青' },
  { id: 'green', hex: '#37734c', label: '松绿' },
  { id: 'yellow', hex: '#d4a61e', label: '明黄' },
  { id: 'ink', hex: '#1d1d1b', label: '墨黑' },
]

const DITHERS: Array<{ id: string; label: string }> = [
  { id: 'stucki', label: 'Stucki · 柔和' },
  { id: 'floyd_steinberg', label: 'Floyd–Steinberg' },
  { id: 'atkinson', label: 'Atkinson · 清透' },
  { id: 'burkes', label: 'Burkes · 锐利' },
  { id: 'blue_noise', label: '蓝噪有序' },
]

function isQuarterTurn(value: unknown): value is 0 | 90 | 180 | 270 {
  return value === 0 || value === 90 || value === 180 || value === 270
}

function isFitMode(value: unknown): value is FitMode {
  return value === 'cover' || value === 'contain' || value === 'smart' || value === 'blur'
}

function isMatteColor(value: unknown): value is MatteColor {
  return value === 'paper' || value === 'ink' || value === 'auto'
}

function presetTuneValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-100, Math.min(100, Math.round(value)))
}

function isAndroidWebView(): boolean {
  if (typeof navigator === 'undefined') return false
  return /\bwv\b|PhotoPainterAndroid/i.test(navigator.userAgent)
}

function triggerDataUrlDownload(dataUrl: string, filename: string) {
  const parts = dataUrl.split(',')
  const mime = parts[0]?.match(/:(.*?);/)?.[1] || 'image/png'
  const bin = atob(parts[1] || '')
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  const blob = new Blob([bytes], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function triggerServerDownload(url: string, filename: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function SliderRow({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
  format,
}: {
  id: string
  label: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (v: number) => void
  format?: (v: number) => string
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
  return (
    <div>
      <div className="flex items-center justify-between text-[13px]">
        <label htmlFor={id} className="text-ink">
          {label}
        </label>
        <span className="tabular text-[12px] text-muted">{format ? format(value) : value > 0 ? `+${value}` : String(value)}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="range-sky w-full"
        style={{ '--range-fill': `${pct}%` } as CSSProperties}
      />
    </div>
  )
}

export function PhotoEditorModal({
  open,
  asset,
  mode = 'photo',
  onClose,
  onSaved,
  allowCaptionWriteback = true,
}: {
  open: boolean
  asset: MediaAsset | null
  mode?: 'photo' | 'note'
  onClose: () => void
  onSaved?: () => void
  allowCaptionWriteback?: boolean
}) {
  const toast = useToast()
  const { setQuota } = useAuth()
  const isNoteMode = mode === 'note' || !asset

  const templatesQ = useAsync((signal) => api.get<{ items: TemplateDef[] }>('/templates', { signal }), 'editor-templates', { enabled: open })
  const palettesQ = useAsync((signal) => api.get<{ items: PaletteInfo[] }>('/palettes', { signal }), 'editor-palettes', { enabled: open })
  const presetsQ = useAsync((signal) => api.get<{ items: StudioPreset[] }>('/studio/presets', { signal }), 'editor-presets', { enabled: open })
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'editor-devices', { enabled: open })

  const templates = useMemo(() => templatesQ.data?.items ?? [], [templatesQ.data])
  const palettes = useMemo(() => palettesQ.data?.items ?? [], [palettesQ.data])
  const presets = useMemo(() => presetsQ.data?.items ?? [], [presetsQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  const [tab, setTab] = useState<EditorTab>(isNoteMode ? 'text' : 'template')
  const [template, setTemplate] = useState<string>(isNoteMode ? 'note_card_v1' : 'pure_canvas_v1')
  const [orientation, setOrientation] = useState<0 | 90 | 180 | 270>(0)
  const [dither, setDither] = useState('stucki')
  const [strength, setStrength] = useState(1.0)
  const [paletteId, setPaletteId] = useState('e6_default')
  const [autoEnhance, setAutoEnhance] = useState(false)

  // Image adjustments
  const [brightness, setBrightness] = useState(0)
  const [contrast, setContrast] = useState(0)
  const [saturation, setSaturation] = useState(0)
  const [sharpness, setSharpness] = useState(0)
  const [rotate, setRotate] = useState(0)
  const [flipH, setFlipH] = useState(false)
  const [flipV, setFlipV] = useState(false)
  const [cropAspect, setCropAspect] = useState<CropAspect>('free')
  const [zoom, setZoom] = useState(1)
  const [panX, setPanX] = useState(0)
  const [panY, setPanY] = useState(0)
  const [cropDialogOpen, setCropDialogOpen] = useState(false)

  // Curated per-photo preset loaded from the server.
  const [photoPreset, setPhotoPreset] = useState<PhotoPreset | null>(null)
  const [presetReadyFor, setPresetReadyFor] = useState<string | null>(null)
  const [presetCrop, setPresetCrop] = useState<PhotoPresetCrop | null>(null)
  const [cropOverridden, setCropOverridden] = useState(false)

  // Template parameters & editable slots
  const [accentColor, setAccentColor] = useState<AccentKey>('red')
  const [fontStyle, setFontStyle] = useState<FontKey>('serif')
  const [themeMode, setThemeMode] = useState<'light' | 'dark'>('light')
  const [fitMode, setFitMode] = useState<FitMode>('cover')
  const [matteColor, setMatteColor] = useState<MatteColor>('paper')
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [saveCaptionToAsset, setSaveCaptionToAsset] = useState(false)

  // Target device & action states
  const [deviceId, setDeviceId] = useState('')
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState<'png' | 'bin' | null>(null)
  const [pushing, setPushing] = useState(false)
  const [aiWriting, setAiWriting] = useState(false)
  const [savedFrame, setSavedFrame] = useState<{ key: string; frame: Frame } | null>(null)
  const [pushInfo, setPushInfo] = useState<{ planId: string | null; deviceId: string; deviceName: string; message: string } | null>(null)
  const [preview, setPreview] = useState<{ key: string; loading: boolean; result: StudioRenderResult | null; error: string | null }>({
    key: '',
    loading: false,
    result: null,
    error: null,
  })

  const effectiveDeviceId = deviceId || devices.find((d) => d.online)?.id || devices.find((d) => d.recently_synced)?.id || devices[0]?.id || ''
  const currentTemplate = templates.find((t) => t.id === template) || null
  const isPortrait = orientation === 90 || orientation === 270
  const schemaProps = currentTemplate?.params_schema?.properties ?? {}
  const slots = currentTemplate?.slots ?? []
  const allowedFitModes = schemaProps.fit_mode?.enum
  const fitOptions = allowedFitModes?.length ? FIT_OPTIONS.filter((o) => allowedFitModes.includes(o.value)) : FIT_OPTIONS
  const allowedMattes = schemaProps.matte_color?.enum
  const matteOptions = allowedMattes?.length ? MATTE_OPTIONS.filter((o) => allowedMattes.includes(o.value)) : MATTE_OPTIONS
  const fitHint = FIT_OPTIONS.find((o) => o.value === fitMode)?.hint ?? ''
  const matteHint = MATTE_OPTIONS.find((o) => o.value === matteColor)?.hint ?? ''
  const presetReady = isNoteMode || (!!asset?.id && presetReadyFor === asset.id)
  const activePhotoPreset = !isNoteMode && presetReady ? photoPreset : null
  const presetPending = !isNoteMode && !!asset?.id && !presetReady

  const applyPhotoPreset = useCallback((saved: PhotoPreset) => {
    const rawRecipe = saved.recipe
    const recipe: Partial<PhotoPresetRecipe> | null = rawRecipe && typeof rawRecipe === 'object' ? rawRecipe : null
    const edit: Partial<PhotoPresetRecipe['edit']> = recipe?.edit && typeof recipe.edit === 'object' ? recipe.edit : {}
    const templateParams: Partial<PhotoPresetRecipe['template_params']> =
      recipe?.template_params && typeof recipe.template_params === 'object' ? recipe.template_params : {}

    const nextOrientation = recipe?.orientation_deg
    setOrientation(isQuarterTurn(nextOrientation) ? nextOrientation : 0)

    const nextDither = recipe?.dither
    setDither(typeof nextDither === 'string' && DITHERS.some((item) => item.id === nextDither) ? nextDither : 'stucki')
    const nextStrength = recipe?.strength
    setStrength(typeof nextStrength === 'number' && Number.isFinite(nextStrength) ? Math.max(0, Math.min(2, nextStrength)) : 1)
    const nextPalette = recipe?.palette_id
    setPaletteId(typeof nextPalette === 'string' && nextPalette ? nextPalette : 'e6_default')
    setAutoEnhance(recipe?.auto_enhance === true)

    setBrightness(presetTuneValue(edit.brightness))
    setContrast(presetTuneValue(edit.contrast))
    setSaturation(presetTuneValue(edit.saturation))
    setSharpness(presetTuneValue(edit.sharpness))
    setRotate(isQuarterTurn(edit.rotate) ? edit.rotate : 0)
    setFlipH(edit.flip_h === true)
    setFlipV(edit.flip_v === true)
    setPresetCrop(normalizeCropRect(edit.crop))

    // The saved crop is the entire manual crop state; zoom/pan/aspect start neutral.
    setCropAspect('free')
    setZoom(1)
    setPanX(0)
    setPanY(0)
    setCropDialogOpen(false)
    setCropOverridden(false)

    setFitMode(isFitMode(templateParams.fit_mode) ? templateParams.fit_mode : 'cover')
    setMatteColor(isMatteColor(templateParams.matte_color) ? templateParams.matte_color : 'paper')
  }, [])

  // Reset editable state on open/close and when the asset changes. Resetting while
  // closed too avoids flashing the previous photo's values when the modal reopens.
  useLayoutEffect(() => {
    setTab(isNoteMode ? 'text' : 'template')
    setTemplate(isNoteMode ? 'note_card_v1' : 'pure_canvas_v1')
    setOrientation(0)
    setDither('stucki')
    setStrength(1.0)
    setPaletteId('e6_default')
    setAutoEnhance(false)
    setBrightness(0)
    setContrast(0)
    setSaturation(0)
    setSharpness(0)
    setRotate(0)
    setFlipH(false)
    setFlipV(false)
    setCropAspect('free')
    setZoom(1)
    setPanX(0)
    setPanY(0)
    setAccentColor('red')
    setFontStyle('serif')
    setThemeMode('light')
    setFitMode('cover')
    setMatteColor('paper')
    setTexts({})
    setSaveCaptionToAsset(false)
    setSavedFrame(null)
    setPushInfo(null)
    setPreview({ key: '', loading: false, result: null, error: null })
    setPhotoPreset(null)
    setPresetCrop(null)
    setCropOverridden(false)
    setPresetReadyFor(null)
  }, [open, asset?.id, isNoteMode])

  // Load the curated preset for this photo. Preview stays gated until the request
  // settles (preset, empty result, 404 or failure) so a baseline render can never
  // flash over or replace the saved recipe. Note mode never fetches or applies one.
  useEffect(() => {
    if (!open || isNoteMode || !asset?.id) return
    const assetId = asset.id
    let alive = true
    const ac = new AbortController()
    setPresetReadyFor(null)
    void (async () => {
      let loaded: PhotoPreset | null = null
      try {
        const res = await api.get<PhotoPresetResponse>(`/media/${encodeURIComponent(assetId)}/photo-preset`, { signal: ac.signal })
        if (!alive) return
        const candidate = res?.preset
        if (candidate && typeof candidate === 'object' && candidate.recipe && typeof candidate.recipe === 'object') {
          loaded = candidate
        }
      } catch (err) {
        if (!alive) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        // 404 (no preset / endpoint not available yet) and transient failures both
        // fall through to the editor defaults and unlock preview.
      }
      if (!alive) return
      if (loaded) {
        setPhotoPreset(loaded)
        applyPhotoPreset(loaded)
      }
      setPresetReadyFor(assetId)
    })()
    return () => {
      alive = false
      ac.abort()
    }
  }, [open, isNoteMode, asset?.id, applyPhotoPreset])

  const editPayload = useMemo(() => {
    let computedCrop: PhotoPresetCrop | undefined
    if (zoom > 1.001 || cropAspect !== 'free') {
      const targetRatio = cropAspect === '5:3' ? 5 / 3 : cropAspect === '3:5' ? 3 / 5 : cropAspect === '1:1' ? 1 : null
      const srcW = asset?.width || 800
      const srcH = asset?.height || 480
      const srcRatio = srcW / Math.max(1, srcH)
      let baseW = 1
      let baseH = 1
      if (targetRatio) {
        if (srcRatio > targetRatio) baseW = targetRatio / srcRatio
        else baseH = srcRatio / targetRatio
      }
      const w = Math.max(0.15, Math.min(1, baseW / zoom))
      const h = Math.max(0.15, Math.min(1, baseH / zoom))
      const x = Math.max(0, Math.min(1 - w, (1 - w) * (0.5 + panX * 0.5)))
      const y = Math.max(0, Math.min(1 - h, (1 - h) * (0.5 + panY * 0.5)))
      computedCrop = { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), w: Number(w.toFixed(4)), h: Number(h.toFixed(4)) }
    }
    // Presets may use an arbitrary normalized crop that zoom/aspect/pan cannot
    // represent, so keep it verbatim until those manual crop controls are used.
    // Always send `crop` (null clears it) to stop the backend reviving an old crop.
    const crop = !cropOverridden && presetCrop ? presetCrop : computedCrop ?? null
    return {
      brightness,
      contrast,
      saturation,
      sharpness,
      rotate,
      flip_h: flipH,
      flip_v: flipV,
      crop,
    }
  }, [
    asset?.width,
    asset?.height,
    brightness,
    contrast,
    saturation,
    sharpness,
    rotate,
    flipH,
    flipV,
    cropAspect,
    zoom,
    panX,
    panY,
    cropOverridden,
    presetCrop,
  ])
  const customCropActive = !cropOverridden && !!presetCrop && !isFullCrop(presetCrop)

  const templateParams = useMemo(
    () => ({
      accent_color: accentColor,
      font_style: fontStyle,
      theme_mode: themeMode,
      fit_mode: fitMode,
      matte_color: matteColor,
      show_caption: true,
      texts,
    }),
    [accentColor, fontStyle, themeMode, fitMode, matteColor, texts],
  )

  const renderKey = useMemo(
    () =>
      JSON.stringify({
        assetId: isNoteMode ? null : asset?.id || null,
        template,
        templateParams,
        editPayload,
        dither,
        strength,
        paletteId,
        autoEnhance,
        orientation,
        deviceId: effectiveDeviceId || null,
      }),
    [isNoteMode, asset?.id, template, templateParams, editPayload, dither, strength, paletteId, autoEnhance, orientation, effectiveDeviceId],
  )

  useEffect(() => {
    if (!open) return
    if (!isNoteMode && !asset?.id) return
    if (!presetReady) return
    let alive = true
    const ac = new AbortController()
    setPreview((prev) => ({ key: renderKey, loading: true, result: prev.result, error: null }))
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.post<StudioRenderResult>(
          '/studio/render',
          {
            asset_id: isNoteMode ? null : asset?.id || null,
            template,
            template_params: templateParams,
            edit: editPayload,
            dither,
            strength,
            palette_id: paletteId,
            auto_enhance: autoEnhance,
            orientation_deg: orientation,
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
    }, 320)
    return () => {
      alive = false
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [
    open,
    isNoteMode,
    asset?.id,
    presetReady,
    renderKey,
    template,
    templateParams,
    editPayload,
    dither,
    strength,
    paletteId,
    autoEnhance,
    orientation,
    effectiveDeviceId,
  ])

  async function ensureSavedFrame(): Promise<Frame> {
    if (savedFrame && savedFrame.key === renderKey) return savedFrame.frame
    const res = await api.post<StudioRenderResult>('/studio/render', {
      asset_id: isNoteMode ? null : asset?.id || null,
      template,
      template_params: templateParams,
      edit: editPayload,
      dither,
      strength,
      palette_id: paletteId,
      auto_enhance: autoEnhance,
      orientation_deg: orientation,
      device_id: effectiveDeviceId || null,
      save_caption_to_asset: allowCaptionWriteback && saveCaptionToAsset,
      include_original: false,
      save: true,
    })
    if (res.quota) setQuota(res.quota)
    const frame = res.frame
    if (!frame) throw new Error('保存失败')
    setSavedFrame({ key: renderKey, frame })
    onSaved?.()
    return frame
  }

  async function handleExportPng() {
    if (exporting) return
    const baseName = (asset?.title || 'photopainter-frame').replace(/[\\/:*?"<>|]/g, '-').slice(0, 48)
    setExporting('png')
    try {
      if (isAndroidWebView()) {
        const frame = await ensureSavedFrame()
        triggerServerDownload(appUrl(`/api/v1/frames/${frame.id}/preview.png?download=1`), `${baseName}-e6.png`)
      } else if (preview.result?.preview_data_url) {
        triggerDataUrlDownload(preview.result.preview_data_url, `${baseName}-e6.png`)
      } else {
        const frame = await ensureSavedFrame()
        triggerServerDownload(appUrl(`/api/v1/frames/${frame.id}/preview.png?download=1`), `${baseName}-e6.png`)
      }
      toast.success('已导出图片')
    } catch (err) {
      toast.error('导出失败', errorMessage(err))
    } finally {
      setExporting(null)
    }
  }

  async function handleExportBin() {
    if (exporting) return
    setExporting('bin')
    try {
      const frame = await ensureSavedFrame()
      triggerServerDownload(appUrl(`/api/v1/frames/${frame.id}/frame.bin`), `${frame.id.slice(0, 8)}.e6r1`)
      toast.success('已导出 E6R1 文件')
    } catch (err) {
      toast.error('导出失败', errorMessage(err))
    } finally {
      setExporting(null)
    }
  }

  async function handleSaveOnly() {
    if (saving) return
    setSaving(true)
    try {
      await ensureSavedFrame()
      toast.success('已保存画面')
    } catch (err) {
      toast.error('保存失败', errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handlePush() {
    if (pushing || !effectiveDeviceId) return
    setPushing(true)
    setPushInfo(null)
    try {
      const frame = await ensureSavedFrame()
      const res = await api.post<{ plan_id?: string; delivered_hint?: boolean; message?: string }>(`/devices/${effectiveDeviceId}/push-frame`, { frame_id: frame.id })
      const device = devices.find((d) => d.id === effectiveDeviceId)
      setPushInfo({
        planId: res.plan_id || null,
        deviceId: effectiveDeviceId,
        deviceName: device?.name || '相框',
        message: res.message || '',
      })
    } catch (err) {
      toast.error('推送失败', errorMessage(err))
    } finally {
      setPushing(false)
    }
  }

  async function handleAiCaption() {
    if (aiWriting) return
    setAiWriting(true)
    try {
      const res = await api.post<{ title: string; subtitle: string; seal_text: string }>('/studio/ai-caption', {
        asset_id: asset?.id || null,
        template,
        current_title: texts.title || asset?.title || '',
        current_story: texts.subtitle || texts.story || asset?.story_text || '',
        location: asset?.location_name || '',
      })
      const keys = new Set(slots.map((s) => s.key))
      const next = { ...texts }
      const tKey = ['title', 'headline', 'subtitle_zh', 'vertical_quote', 'event_title', 'motto', 'corner_sign'].find((k) => keys.has(k))
      const sKey = ['subtitle', 'story', 'message', 'body', 'subnote', 'caption', 'voice_text', 'note'].find((k) => keys.has(k) && k !== tKey)
      if (res.title && tKey) next[tKey] = res.title
      if (res.subtitle && sKey) next[sKey] = res.subtitle
      if (res.seal_text && keys.has('seal_text')) next.seal_text = res.seal_text
      setTexts(next)
    } catch (err) {
      toast.info('暂不可用', errorMessage(err))
    } finally {
      setAiWriting(false)
    }
  }

  function resetAdjustments() {
    setBrightness(0)
    setContrast(0)
    setSaturation(0)
    setSharpness(0)
    setRotate(0)
    setFlipH(false)
    setFlipV(false)
    setCropAspect('free')
    setZoom(1)
    setPanX(0)
    setPanY(0)
    setPresetCrop(null)
    setCropOverridden(true)
    setCropDialogOpen(false)
    setDither('stucki')
    setStrength(1)
    setPaletteId('e6_default')
    setAutoEnhance(false)
  }

  function updateZoom(next: number) {
    setCropOverridden(true)
    setZoom(next)
  }

  function updatePanX(next: number) {
    setCropOverridden(true)
    setPanX(next)
  }

  function updatePanY(next: number) {
    setCropOverridden(true)
    setPanY(next)
  }

  function updateCropAspect(next: CropAspect) {
    setCropOverridden(true)
    setCropAspect(next)
    // "5:3 横" and "3:5 竖" describe the finished frame direction, so keep the
    // live E6 preview in step with the selected crop ratio. Otherwise a 3:5
    // crop stays inside a landscape canvas and looks clipped/shrunk in preview.
    if (next === '3:5') setOrientation((previous) => (previous === 90 || previous === 270 ? previous : 90))
    if (next === '5:3') setOrientation((previous) => (previous === 0 || previous === 180 ? previous : 0))
  }

  function chooseOrientation(next: 0 | 90) {
    setOrientation(next)
    if (next === 90 && cropAspect === '5:3') setCropAspect('3:5')
    if (next === 0 && cropAspect === '3:5') setCropAspect('5:3')
  }

  function restorePhotoPreset() {
    if (!activePhotoPreset) return
    applyPhotoPreset(activePhotoPreset)
  }

  function applyCustomCrop(next: PhotoPresetCrop, aspect: AspectKey) {
    const normalized = normalizeCropRect(next)
    if (!normalized) return
    setPresetCrop(normalized)
    setCropOverridden(false)
    // A fixed portrait/landscape ratio chosen in the crop dialog should produce
    // a same-direction finished frame, not a portrait strip on a landscape canvas.
    if (aspect === '3:5') setOrientation((previous) => (previous === 90 || previous === 270 ? previous : 90))
    if (aspect === '5:3') setOrientation((previous) => (previous === 0 || previous === 180 ? previous : 0))
    setCropAspect('free')
    setZoom(1)
    setPanX(0)
    setPanY(0)
    setCropDialogOpen(false)
  }

  const visibleTemplates = useMemo(
    () => (isNoteMode ? templates.filter((t) => t.supports_no_photo) : templates),
    [templates, isNoteMode],
  )

  return (
    <>
    <Modal
      open={open}
      onClose={onClose}
      title={isNoteMode ? '便签卡' : asset?.title || '图片创作'}
      size="xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void handleExportPng()} loading={exporting === 'png'} disabled={!preview.result}>
              <Download className="size-4" aria-hidden="true" />
              导出图片
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleExportBin()} loading={exporting === 'bin'} disabled={!preview.result}>
              .e6r1
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleSaveOnly()} loading={saving} disabled={!preview.result}>
              <Save className="size-4" aria-hidden="true" />
              保存
            </Button>
          </div>
          <div className="flex flex-nowrap items-center gap-2 max-sm:w-full">
            {devices.length > 0 ? (
              <>
                {devices.length > 1 ? (
                  <Select
                    aria-label="目标设备"
                    value={effectiveDeviceId}
                    onChange={(e) => setDeviceId(e.target.value)}
                    className="h-9 text-[13px]"
                    wrapperClassName="w-[140px] max-sm:flex-1"
                  >
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </Select>
                ) : null}
                <Button variant="primary" size="sm" className="shrink-0" onClick={() => void handlePush()} loading={pushing} disabled={!preview.result}>
                  <SendHorizontal className="size-4" aria-hidden="true" />
                  推送到相框
                </Button>
              </>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:items-start">
        <p className="sr-only" role="status" aria-live="polite">
          {presetPending ? '正在读取本张照片预设…' : activePhotoPreset ? `正在使用本张照片预设：${activePhotoPreset.name}` : ''}
        </p>
        {activePhotoPreset ? (
          <section
            aria-label="本张照片预设"
            className="flex flex-col gap-3 rounded-[18px] squircle bg-canvas px-3.5 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4 lg:col-span-2"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                <BookmarkCheck className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-[13px] leading-5 text-muted">
                  本张照片预设
                  <span aria-hidden="true" className="mx-1.5 text-quiet">·</span>
                  <span className="font-medium break-words text-ink">{activePhotoPreset.name}</span>
                </p>
                {activePhotoPreset.note ? (
                  <p className="mt-0.5 text-[12px] leading-5 text-quiet text-pretty">{activePhotoPreset.note}</p>
                ) : null}
              </div>
            </div>
            <Button type="button" variant="secondary" size="sm" className="shrink-0 self-start max-sm:self-stretch" onClick={restorePhotoPreset}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              恢复本张预设
            </Button>
          </section>
        ) : null}
        {/* Left: Live E6 before/after comparison preview */}
        <div className="flex min-w-0 flex-col gap-3 lg:sticky lg:top-0">
          {preview.error ? <InlineNotice tone="danger">{preview.error}</InlineNotice> : null}
          <E6ComparePreview
            previewDataUrl={preview.result?.preview_data_url}
            originalDataUrl={preview.result?.original_preview_data_url}
            portrait={isPortrait}
            loading={preview.loading || presetPending}
            colorHistogram={preview.result?.color_histogram}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-[12px] squircle bg-chip p-0.5">
              {(
                [
                  [0, '横屏'],
                  [90, '竖屏'],
                ] as const
              ).map(([deg, label]) => (
                <button
                  key={deg}
                  type="button"
                  aria-pressed={deg === 0 ? !isPortrait : isPortrait}
                  onClick={() => chooseOrientation(deg)}
                  className={cx(
                    'h-7 rounded-[9px] squircle px-3 text-[12px] transition-all',
                    (deg === 0 ? !isPortrait : isPortrait) ? 'bg-surface font-medium text-ink shadow-soft' : 'text-muted hover:text-ink',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {!isNoteMode ? (
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => setRotate((r) => (r + 90) % 360)} aria-label="旋转 90 度">
                  <RotateCw className="size-3.5" aria-hidden="true" />
                </Button>
                <Button variant={flipH ? 'secondary' : 'ghost'} size="sm" onClick={() => setFlipH((v) => !v)} aria-label="水平翻转">
                  <FlipHorizontal2 className="size-3.5" aria-hidden="true" />
                </Button>
                <Button variant={flipV ? 'secondary' : 'ghost'} size="sm" onClick={() => setFlipV((v) => !v)} aria-label="垂直翻转">
                  <FlipVertical2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
        </div>

        {/* Right: Clean tabbed controls */}
        <div className="flex min-w-0 flex-col gap-4">
          <Tabs<EditorTab>
            ariaLabel="创作选项"
            value={tab}
            onChange={setTab}
            items={[
              { id: 'template', label: '模板', icon: LayoutGrid },
              { id: 'text', label: '文字', icon: Type },
              { id: 'tune', label: '调色', icon: SlidersHorizontal },
            ]}
          />

          {pushInfo ? (
            pushInfo.planId ? (
              <DeliveryProgress deviceId={pushInfo.deviceId} planId={pushInfo.planId} deviceName={pushInfo.deviceName} />
            ) : (
              <InlineNotice tone="info" title={`${pushInfo.deviceName} · 已排入同步队列`}>
                {pushInfo.message || '相框将在下次联网时同步并显示新画面。'}
              </InlineNotice>
            )
          ) : null}

          {tab === 'template' ? (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-3">
                {visibleTemplates.map((t) => {
                  const active = template === t.id
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTemplate(t.id)}
                      className={cx(
                        'flex flex-col gap-1.5 rounded-[16px] squircle p-1.5 text-left transition-all',
                        active ? 'bg-chip ring-2 ring-ink' : 'bg-canvas hover:bg-chip/70',
                      )}
                    >
                      <TemplateMiniPreview layoutIcon={t.layout_icon} accent={t.accent} selected={active} />
                      <span className="truncate px-1 text-[12px] font-medium text-ink">{t.name}</span>
                    </button>
                  )
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] squircle bg-canvas px-3.5 py-3">
                <div className="flex items-center gap-1.5">
                  {ACCENTS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setAccentColor(c.id)}
                      aria-label={c.label}
                      aria-pressed={accentColor === c.id}
                      className={cx(
                        'size-6 rounded-full transition-transform',
                        accentColor === c.id ? 'scale-110 ring-2 ring-ink ring-offset-2 ring-offset-canvas' : 'opacity-80 hover:opacity-100',
                      )}
                      style={{ backgroundColor: c.hex }}
                    />
                  ))}
                </div>
                <div className="inline-flex items-center gap-0.5 rounded-[11px] squircle bg-surface p-0.5">
                  {(
                    [
                      ['serif', '衬线'],
                      ['sans', '无衬线'],
                      ['mono', '等宽'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setFontStyle(id)}
                      className={cx(
                        'h-7 rounded-[8px] squircle px-2.5 text-[12px] transition-colors',
                        fontStyle === id ? 'bg-chip font-medium text-ink' : 'text-quiet hover:text-ink',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {'theme_mode' in schemaProps || 'fit_mode' in schemaProps ? (
                <div className="flex flex-col gap-3 rounded-[18px] squircle bg-canvas p-3.5">
                  {'theme_mode' in schemaProps ? (
                    <Field label="底色" htmlFor="ed-theme">
                      <Select id="ed-theme" value={themeMode} onChange={(e) => setThemeMode(e.target.value as 'light' | 'dark')}>
                        <option value="light">浅纸白</option>
                        <option value="dark">墨黑</option>
                      </Select>
                    </Field>
                  ) : null}
                  {'fit_mode' in schemaProps ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="照片适配" htmlFor="ed-fit" hint={fitHint}>
                        <Select id="ed-fit" value={fitMode} onChange={(e) => setFitMode(e.target.value as FitMode)}>
                          {fitOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      {fitMode === 'contain' && 'matte_color' in schemaProps ? (
                        <Field label="留边颜色" htmlFor="ed-matte" hint={matteHint}>
                          <Select id="ed-matte" value={matteColor} onChange={(e) => setMatteColor(e.target.value as MatteColor)}>
                            {matteOptions.map((option) => (
                              <option key={option.value} value={option.value}>
                                {option.label}
                              </option>
                            ))}
                          </Select>
                        </Field>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {tab === 'text' ? (
            <div className="flex flex-col gap-3">
              {slots.length === 0 ? (
                <p className="rounded-[16px] squircle bg-canvas px-4 py-6 text-center text-[13px] text-quiet">当前模板无可编辑文字</p>
              ) : (
                <>
                  {slots.map((s) => {
                    const val = texts[s.key] ?? ''
                    const resolved = preview.result?.resolved_texts?.[s.key] || s.placeholder
                    return (
                      <Field key={s.key} label={s.label} htmlFor={`slot-${s.key}`}>
                        {s.multiline ? (
                          <Textarea
                            id={`slot-${s.key}`}
                            rows={3}
                            maxLength={s.max_length || 240}
                            value={val}
                            placeholder={resolved}
                            onChange={(e) => setTexts((p) => ({ ...p, [s.key]: e.target.value }))}
                          />
                        ) : (
                          <Input
                            id={`slot-${s.key}`}
                            maxLength={s.max_length || 80}
                            value={val}
                            placeholder={resolved}
                            onChange={(e) => setTexts((p) => ({ ...p, [s.key]: e.target.value }))}
                          />
                        )}
                      </Field>
                    )
                  })}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    {!isNoteMode ? (
                      allowCaptionWriteback ? <Checkbox checked={saveCaptionToAsset} onChange={setSaveCaptionToAsset} label="同步更新照片标题" /> : <span className="text-[12px] text-quiet">公共相册只读，不会改动原标题</span>
                    ) : <span />}
                    <Button variant="secondary" size="sm" onClick={() => void handleAiCaption()} loading={aiWriting}>
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      AI 润色
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : null}

          {tab === 'tune' ? (
            <div className="flex flex-col gap-4">
              {presets.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((pr) => (
                    <button
                      key={pr.id}
                      type="button"
                      onClick={() => {
                        setBrightness(Number(pr.edit.brightness || 0))
                        setContrast(Number(pr.edit.contrast || 0))
                        setSaturation(Number(pr.edit.saturation || 0))
                        setSharpness(Number(pr.edit.sharpness || 0))
                        setDither(pr.dither || 'stucki')
                        setStrength(pr.strength ?? 1)
                        if (pr.palette_id) setPaletteId(pr.palette_id)
                        setAutoEnhance(!!pr.auto_enhance)
                      }}
                      className="h-8 rounded-full bg-chip px-3 text-[12px] font-medium text-ink transition-colors hover:bg-chip-strong"
                    >
                      {pr.name}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={resetAdjustments}
                    className="ml-auto inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12px] text-quiet hover:bg-chip hover:text-ink"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    重置
                  </button>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-3">
                <Field label="抖动" htmlFor="ed-dither">
                  <Select id="ed-dither" value={dither} onChange={(e) => setDither(e.target.value)}>
                    {DITHERS.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="色域" htmlFor="ed-palette">
                  <Select id="ed-palette" value={paletteId} onChange={(e) => setPaletteId(e.target.value)}>
                    {(palettes.length ? palettes : [{ id: 'e6_default', name: '标准' }]).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div className="flex items-center justify-between rounded-[16px] squircle bg-canvas px-3.5 py-2.5">
                <span className="text-[14px] font-medium text-ink">E6 色域增强</span>
                <Switch label="E6 色域增强" checked={autoEnhance} onChange={setAutoEnhance} />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <SliderRow id="ed-bright" label="亮度" value={brightness} min={-100} max={100} onChange={setBrightness} />
                <SliderRow id="ed-contrast" label="对比度" value={contrast} min={-100} max={100} onChange={setContrast} />
                <SliderRow id="ed-sat" label="饱和度" value={saturation} min={-100} max={100} onChange={setSaturation} />
                <SliderRow id="ed-sharp" label="锐度" value={sharpness} min={-100} max={100} onChange={setSharpness} />
                <SliderRow id="ed-str" label="抖动强度" value={strength} min={0} max={2} step={0.05} onChange={setStrength} format={(v) => v.toFixed(2)} />
                {!isNoteMode ? (
                  <SliderRow id="ed-zoom" label="缩放裁切" value={zoom} min={1} max={2.5} step={0.05} onChange={updateZoom} format={(v) => `${v.toFixed(2)}×`} />
                ) : null}
              </div>

              {!isNoteMode ? (
                <div className="flex flex-col gap-3 rounded-[18px] squircle bg-canvas p-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="text-[13px] font-medium text-ink">裁切范围</p>
                      <p className="mt-0.5 text-[11px] leading-4 text-quiet">选「5:3 横」或「3:5 竖」会自动切到对应预览方向；1:1 或自定义区域按当前画框适配。</p>
                    </div>
                    <Button
                      type="button"
                      variant={customCropActive ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => setCropDialogOpen(true)}
                      disabled={presetPending}
                    >
                      <Crop className="size-3.5" aria-hidden="true" />
                      {customCropActive ? '调整自定义裁切' : '自定义裁切…'}
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        ['free', '自由'],
                        ['5:3', '5:3 横'],
                        ['3:5', '3:5 竖'],
                        ['1:1', '1:1 方'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={!customCropActive && cropAspect === id}
                        onClick={() => updateCropAspect(id)}
                        className={cx(
                          'h-8 rounded-full px-3 text-[12px] transition-colors',
                          !customCropActive && cropAspect === id ? 'bg-ink font-medium text-white' : 'bg-chip text-muted hover:text-ink',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {customCropActive ? (
                    <p className="text-[11px] leading-4 text-quiet">已应用自定义裁切区域；上方缩放和偏移滑杆会切回按比例裁切。</p>
                  ) : null}
                </div>
              ) : null}

              {!isNoteMode && zoom > 1.01 ? (
                <div className="grid grid-cols-2 gap-3">
                  <SliderRow id="ed-panx" label="水平偏移" value={panX} min={-1} max={1} step={0.05} onChange={updatePanX} format={(v) => `${Math.round(v * 100)}%`} />
                  <SliderRow id="ed-pany" label="垂直偏移" value={panY} min={-1} max={1} step={0.05} onChange={updatePanY} format={(v) => `${Math.round(v * 100)}%`} />
                </div>
              ) : null}
            </div>
          ) : null}

        </div>
      </div>
    </Modal>
    {cropDialogOpen && !isNoteMode && asset ? (
      <CropDialog
        src={appUrl(asset.preview_url || asset.original_url)}
        width={asset.width || 800}
        height={asset.height || 480}
        rotate={isQuarterTurn(rotate) ? rotate : 0}
        flipH={flipH}
        flipV={flipV}
        initialCrop={editPayload.crop ?? FULL_CROP}
        onCancel={() => setCropDialogOpen(false)}
        onApply={applyCustomCrop}
      />
    ) : null}
    </>
  )
}
