import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import {
  Bot,
  CalendarClock,
  Check,
  ChevronRight,
  Clock3,
  History,
  Palette,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unplug,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, Modal, Select, Switch, Tabs, ToggleRow } from '../ui'
import { E6ComparePreview } from '../E6ComparePreview'
import { useToast } from '../../context/ToastContext'
import { api, ApiError, errorMessage } from '../../lib/api'
import { cx, fmtBytes, fmtDateTime } from '../../lib/format'
import { DEFAULT_DITHER, ditherLabel } from '../../lib/dither'
import { useAsync } from '../../lib/hooks'
import type {
  ConfigPreviewResult,
  ConfigRevision,
  DeviceConfigResponse,
  DeviceDetail,
  DeviceRole,
  DeviceSettings,
  DeviceState,
  MediaAsset,
} from '../../lib/types'

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

const FIT_OPTIONS = [
  { value: 'cover', label: '铺满 · 居中裁切', hint: '居中裁切铺满画框，保留现有构图。' },
  { value: 'contain', label: '完整保留 · 留边', hint: '完整保留画面，用选定衬边补齐空余。' },
  { value: 'smart', label: '智能适配', hint: '比例接近时铺满；差异较大时不裁切，并自动选择衬边。' },
  { value: 'blur', label: '柔焦延展', hint: '完整保留前景，用同图柔焦铺底，营造电影感。' },
] as const

const MATTE_OPTIONS = [
  { value: 'paper', label: '纸白边 · 暖纸留白', hint: '暖纸白衬边，清爽而克制。' },
  { value: 'ink', label: '墨黑边 · 高对比', hint: '墨黑衬边，像装裱在黑卡纸上。' },
  { value: 'auto', label: '自动衬边 · 随明暗选择', hint: '浅色画面配墨黑，深色或浓郁画面配纸白。' },
] as const

const BUTTON_ACTION_LABEL: Record<string, string> = {
  next: '下一张',
  previous: '上一张',
  play_voice: '播语音',
  sync_now: '同步',
  show_battery: '看电量',
  start_provisioning: '配网',
  nothing: '无动作',
}

const INTERVAL_PRESETS = [15, 30, 60, 180, 360, 720]

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

function parseTimes(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function RangeRow({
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

/* ==========================================================================
   1. Device Display & Template Configuration Modal (with live E6 Comparison)
   ========================================================================== */

export function DeviceDisplayModal({
  open,
  deviceId,
  config,
  canManage,
  onClose,
  onSaved,
}: {
  open: boolean
  deviceId: string
  config: DeviceConfigResponse | null
  canManage: boolean
  onClose: () => void
  onSaved: (next: DeviceConfigResponse) => void
}) {
  const toast = useToast()
  const [tab, setTab] = useState<'picture' | 'tune'>('picture')
  const [draft, setDraft] = useState<DeviceSettings | null>(null)
  const [sampleAssetId, setSampleAssetId] = useState<string>('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const photosQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[] }>('/media', { signal, query: { media_type: 'image', status: 'active', limit: 12 } }),
    `device-preview-photos-${deviceId}`,
    { enabled: open },
  )
  const photos = useMemo(() => photosQ.data?.items ?? [], [photosQ.data])

  useEffect(() => {
    if (!open || !config) return
    const next = clone(config.settings)
    // Photo playback is clean canvas only. Drop legacy template text and
    // widget choices from the draft so preview and save both show the same
    // photo the frame will show.
    const params = next.display.template_params || {}
    next.display.template = 'pure_canvas_v1'
    next.display.template_params = {
      ...(params.fit_mode ? { fit_mode: params.fit_mode } : {}),
      ...(params.matte_color ? { matte_color: params.matte_color } : {}),
    }
    next.display.widgets = {
      date: { enabled: false, show_weekday: false },
      lunar: { enabled: false },
      weather: { enabled: false, city: '', dress_advice: false },
      indoor: { enabled: false },
      anniversary: { enabled: false },
      battery: { mode: 'hidden' },
      caption: { enabled: false },
      voice_badge: false,
      airdrop_badge: false,
    }
    setDraft(next)
    setError(null)
    setTab('picture')
  }, [open, config])

  const templateParams = draft?.display.template_params || {}
  const fitMode = String(templateParams.fit_mode ?? 'cover')
  const matteColor = String(templateParams.matte_color ?? 'paper')

  const previewKey = useMemo(
    () => (draft ? JSON.stringify({ display: draft.display, asset: sampleAssetId || null }) : ''),
    [draft, sampleAssetId],
  )
  const [preview, setPreview] = useState<{ loading: boolean; result: ConfigPreviewResult | null; error: string | null }>({
    loading: false,
    result: null,
    error: null,
  })
  const previewSeqRef = useRef(0)
  const finalSeqRef = useRef(0)
  const lastDraftAtRef = useRef(0)
  const draftTimerRef = useRef<number | null>(null)
  const finalTimerRef = useRef<number | null>(null)
  const draftAcRef = useRef<AbortController | null>(null)
  const finalAcRef = useRef<AbortController | null>(null)

  // Event-driven leading/throttled half-resolution draft + debounced full render.
  // Aborts stale requests cleanly on every edit and when the modal closes.
  useEffect(() => {
    if (!open || !draft) return
    const seq = ++previewSeqRef.current
    const display = draft.display
    const asset = sampleAssetId
    setPreview((prev) => ({ loading: true, result: prev.result, error: null }))

    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (finalTimerRef.current !== null) {
      window.clearTimeout(finalTimerRef.current)
      finalTimerRef.current = null
    }
    draftAcRef.current?.abort()
    finalAcRef.current?.abort()

    const draftDelay = Math.max(0, 80 - (performance.now() - lastDraftAtRef.current))
    draftTimerRef.current = window.setTimeout(async () => {
      draftTimerRef.current = null
      const ac = new AbortController()
      draftAcRef.current = ac
      lastDraftAtRef.current = performance.now()
      try {
        const res = await api.post<ConfigPreviewResult>(
          `/devices/${deviceId}/config/preview`,
          {
            settings: { display },
            asset_id: asset || undefined,
            include_original: false,
            draft: true,
          },
          { signal: ac.signal },
        )
        if (!ac.signal.aborted && seq === previewSeqRef.current && finalSeqRef.current !== seq) {
          setPreview((prev) => ({ loading: true, result: res, error: prev.error }))
        }
      } catch {
        // The final request owns error reporting; keep the last good image.
      }
    }, draftDelay)

    finalTimerRef.current = window.setTimeout(async () => {
      finalTimerRef.current = null
      draftAcRef.current?.abort()
      const ac = new AbortController()
      finalAcRef.current = ac
      try {
        const res = await api.post<ConfigPreviewResult>(
          `/devices/${deviceId}/config/preview`,
          {
            settings: { display },
            asset_id: asset || undefined,
            include_original: true,
            draft: false,
          },
          { signal: ac.signal },
        )
        if (ac.signal.aborted || seq !== previewSeqRef.current) return
        finalSeqRef.current = seq
        setPreview({ loading: false, result: res, error: null })
      } catch (err) {
        if (ac.signal.aborted || seq !== previewSeqRef.current) return
        setPreview((prev) => ({ loading: false, result: prev.result, error: errorMessage(err) }))
      }
    }, 380)

    return () => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
      }
      if (finalTimerRef.current !== null) {
        window.clearTimeout(finalTimerRef.current)
        finalTimerRef.current = null
      }
      draftAcRef.current?.abort()
      finalAcRef.current?.abort()
    }
  }, [open, deviceId, previewKey, draft, sampleAssetId])

  if (!draft || !config) return null

  const previewIsPortrait =
    preview.result?.preview_width && preview.result?.preview_height
      ? preview.result.preview_height > preview.result.preview_width
      : draft.display.orientation_deg === 90 || draft.display.orientation_deg === 270

  function patchDisplay(patch: Partial<DeviceSettings['display']>) {
    setDraft((prev) => (prev ? { ...prev, display: { ...prev.display, ...patch } } : prev))
  }

  function setTemplateParam(key: string, val: string) {
    setDraft((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        display: {
          ...prev.display,
          template_params: { ...(prev.display.template_params || {}), [key]: val },
        },
      }
    })
  }

  async function save() {
    if (!canManage || saving || !draft || !config) return
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: config.version,
        settings: { display: draft.display },
      })
      const refresh = res.refresh
      if (refresh?.queued) {
        toast.success('已保存，正在更新当前画面')
      } else if (refresh?.reason === 'no_current_frame' || refresh?.reason === 'multi_photo_waits_for_refresh') {
        toast.success('设置已保存，将在下一张画面生效')
      } else if (refresh?.reason === 'render_failed' || refresh?.reason === 'asset_unavailable') {
        toast.error('设置已保存，但当前画面更新失败', '可以稍后重新保存，或等待下一次刷新。')
      } else {
        toast.success('画面设置已保存')
      }
      onSaved(res)
      onClose()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFIG_VERSION_CONFLICT') {
        setError('配置已更新，请关闭后重新打开。')
      } else {
        setError(errorMessage(err))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="画面与显示"
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          {canManage ? (
            <Button variant="primary" onClick={() => void save()} loading={saving}>
              <Save className="size-4" aria-hidden="true" />
              保存
            </Button>
          ) : null}
        </>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-3 lg:sticky lg:top-0">
          {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
          {preview.error ? <InlineNotice tone="warn">{preview.error}</InlineNotice> : null}
          <E6ComparePreview
            previewDataUrl={preview.result?.preview_data_url}
            originalDataUrl={preview.result?.original_preview_data_url}
            portrait={previewIsPortrait}
            loading={preview.loading}
            colorHistogram={preview.result?.color_histogram}
            showBezelToggle
            defaultFinish="oak"
          />
          {photos.length > 0 ? (
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[12px] text-quiet">预览照片</span>
              <Select
                aria-label="选择预览照片"
                value={sampleAssetId}
                onChange={(e) => setSampleAssetId(e.target.value)}
                className="h-9 text-[13px]"
              >
                <option value="">当前画面 / 最新照片</option>
                {photos.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title || '未命名照片'}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}
        </div>

        <fieldset disabled={!canManage || saving} className="flex min-w-0 flex-col gap-4">
          <Tabs<'picture' | 'tune'>
            ariaLabel="画面设置"
            value={tab}
            onChange={setTab}
            items={[
              { id: 'picture', label: '画面', icon: SlidersHorizontal },
              { id: 'tune', label: '调色', icon: Palette },
            ]}
          />

          {tab === 'picture' ? (
            <div className="flex flex-col gap-4">
              <Field label="屏幕方向" htmlFor="dev-disp-orient">
                <Select
                  id="dev-disp-orient"
                  value={String(draft.display.orientation_deg)}
                  onChange={(e) =>
                    patchDisplay({ orientation_deg: e.target.value === 'auto' ? 'auto' : Number(e.target.value) })
                  }
                >
                  {(config.options.orientations || ['auto', 0, 90, 180, 270]).map((o) => (
                    <option key={String(o)} value={String(o)}>
                      {o === 'auto'
                        ? '自动（跟随相框摆放）'
                        : o === 0
                          ? '横屏 0°'
                          : o === 90
                            ? '竖屏 90°'
                            : o === 180
                              ? '横屏倒置 180°'
                              : '竖屏反向 270°'}
                    </option>
                  ))}
                </Select>
              </Field>

              {draft.display.orientation_deg === 'auto' ? (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="相框摆放" htmlFor="dev-disp-mount">
                      <Select
                        id="dev-disp-mount"
                        value={draft.display.mount_orientation || 'landscape'}
                        onChange={(e) => patchDisplay({ mount_orientation: e.target.value as 'landscape' | 'portrait' })}
                      >
                        <option value="landscape">横放</option>
                        <option value="portrait">竖放</option>
                      </Select>
                    </Field>
                    <Field label="异方向照片" htmlFor="dev-disp-mixed">
                      <Select
                        id="dev-disp-mixed"
                        value={draft.display.mixed_orientation || 'filter'}
                        onChange={(e) => {
                          const mixed = e.target.value as 'filter' | 'crop'
                          if (mixed === 'crop') {
                            patchDisplay({
                              mixed_orientation: mixed,
                              template_params: { ...(draft.display.template_params || {}), fit_mode: 'cover' },
                            })
                          } else {
                            patchDisplay({ mixed_orientation: mixed })
                          }
                        }}
                      >
                        <option value="filter">只播同方向照片</option>
                        <option value="crop">居中裁切铺满</option>
                      </Select>
                    </Field>
                  </div>
                </>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="照片适配" htmlFor="dev-fit">
                  <Select
                    id="dev-fit"
                    value={fitMode}
                    onChange={(e) => setTemplateParam('fit_mode', e.target.value)}
                    className="bg-surface"
                  >
                    {FIT_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                {fitMode === 'contain' || fitMode === 'smart' ? (
                  <Field label="留边颜色" htmlFor="dev-matte">
                    <Select
                      id="dev-matte"
                      value={matteColor}
                      onChange={(e) => setTemplateParam('matte_color', e.target.value)}
                      className="bg-surface"
                    >
                      {MATTE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
              </div>
            </div>
          ) : null}

          {tab === 'tune' ? (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-3">
                <Field label="抖动算法" htmlFor="dev-dither">
                  <Select id="dev-dither" value={draft.display.dither} onChange={(e) => patchDisplay({ dither: e.target.value })}>
                    {config.options.dithers.map((d) => (
                      <option key={d} value={d}>
                        {ditherLabel(d)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="色域校准" htmlFor="dev-palette">
                  <Select id="dev-palette" value={draft.display.palette_id || 'e6_default'} onChange={(e) => patchDisplay({ palette_id: e.target.value })}>
                    {(config.options.palettes || [{ id: 'e6_default', name: '标准' }]).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div className="flex items-center justify-between rounded-[16px] squircle bg-canvas px-3.5 py-2.5">
                <span className="text-[14px] font-medium text-ink">E6 色域增强</span>
                <Switch label="E6 色域增强" checked={!!draft.display.auto_enhance} onChange={(v) => patchDisplay({ auto_enhance: v })} />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <RangeRow id="dev-bright" label="亮度" value={draft.display.brightness} min={-100} max={100} onChange={(v) => patchDisplay({ brightness: v })} />
                <RangeRow id="dev-contrast" label="对比度" value={draft.display.contrast} min={-100} max={100} onChange={(v) => patchDisplay({ contrast: v })} />
                <RangeRow id="dev-sat" label="饱和度" value={draft.display.saturation} min={-100} max={100} onChange={(v) => patchDisplay({ saturation: v })} />
                <RangeRow id="dev-sharp" label="锐度" value={draft.display.sharpness} min={-100} max={100} onChange={(v) => patchDisplay({ sharpness: v })} />
                <RangeRow
                  id="dev-strength"
                  label="抖动强度"
                  value={draft.display.dither_params?.strength ?? 1}
                  min={0}
                  max={2}
                  step={0.05}
                  onChange={(v) => patchDisplay({ dither_params: { ...draft.display.dither_params, strength: v } })}
                  format={(v) => v.toFixed(2)}
                />
              </div>

              <Button
                variant="ghost"
                size="sm"
                className="self-start"
                onClick={() =>
                  patchDisplay({
                    brightness: 0,
                    contrast: 0,
                    saturation: 0,
                    sharpness: 0,
                    dither: DEFAULT_DITHER,
                    dither_params: { strength: 1 },
                    palette_id: 'e6_default',
                    auto_enhance: false,
                  })
                }
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                恢复默认调色
              </Button>
            </div>
          ) : null}
        </fieldset>
      </div>
    </Modal>
  )
}

/* ==========================================================================
   2. Device Schedule, Interval & Playback Modal
   ========================================================================== */

export function DeviceScheduleModal({
  open,
  deviceId,
  config,
  canManage,
  onClose,
  onSaved,
}: {
  open: boolean
  deviceId: string
  config: DeviceConfigResponse | null
  canManage: boolean
  onClose: () => void
  onSaved: (next: DeviceConfigResponse) => void
}) {
  const toast = useToast()
  const [draft, setDraft] = useState<DeviceSettings | null>(null)
  const [usbTimes, setUsbTimes] = useState('')
  const [batTimes, setBatTimes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'interval' | 'playback' | 'dnd'>('interval')

  useEffect(() => {
    if (!open || !config) return
    setDraft(clone(config.settings))
    setUsbTimes((config.settings.refresh?.usb?.daily_times || []).join(', '))
    setBatTimes((config.settings.refresh?.battery?.daily_times || []).join(', '))
    setError(null)
    setTab('interval')
  }, [open, config])

  if (!draft || !config) return null

  const minMin = config.options.min_refresh_minutes

  async function save() {
    if (!canManage || saving || !draft || !config) return
    const nextRefresh = clone(draft.refresh)
    nextRefresh.usb.daily_times = parseTimes(usbTimes)
    nextRefresh.battery.daily_times = parseTimes(batTimes)

    for (const [label, ch] of [
      ['电池', nextRefresh.battery],
      ['USB', nextRefresh.usb],
    ] as const) {
      if (ch.interval_minutes < minMin) {
        setError(`${label}切图间隔不能小于 ${minMin} 分钟`)
        return
      }
      if (ch.daily_times.some((t) => !TIME_RE.test(t))) {
        setError(`${label}定时格式需为 HH:MM`)
        return
      }
      if (ch.mode === 'daily' && ch.daily_times.length === 0) {
        setError(`${label}每日定时至少填一个时间点`)
        return
      }
    }
    if (draft.dnd.enabled && draft.dnd.start === draft.dnd.end) {
      setError('免打扰开始与结束时间不能相同')
      return
    }

    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: config.version,
        settings: {
          refresh: nextRefresh,
          playback: draft.playback,
          delivery: draft.delivery,
          dnd: draft.dnd,
        },
      })
      toast.success('切图与轮播已保存')
      onSaved(res)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="切图间隔与高级规则"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          {canManage ? (
            <Button variant="primary" onClick={() => void save()} loading={saving}>
              <Save className="size-4" aria-hidden="true" />
              保存
            </Button>
          ) : null}
        </>
      }
    >
      <fieldset disabled={!canManage || saving} className="flex flex-col gap-4">
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
        <Tabs<'interval' | 'playback' | 'dnd'>
          ariaLabel="轮播与定时"
          value={tab}
          onChange={setTab}
          items={[
            { id: 'interval', label: '切图间隔', icon: Clock3 },
            { id: 'playback', label: '高级规则', icon: Sparkles },
            { id: 'dnd', label: '免打扰', icon: CalendarClock },
          ]}
        />

        {tab === 'interval' ? (
          <div className="flex flex-col gap-4">
            {(['battery', 'usb'] as const).map((channel) => {
              const isUsb = channel === 'usb'
              const ch = draft.refresh[channel]
              const patchCh = (patch: Partial<typeof ch>) =>
                setDraft((p) => (p ? { ...p, refresh: { ...p.refresh, [channel]: { ...p.refresh[channel], ...patch } } } : p))
              return (
                <div key={channel} className="rounded-[20px] squircle bg-canvas p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-[14px] font-medium text-ink">{isUsb ? 'USB 供电' : '电池供电'}</span>
                    <div className="inline-flex rounded-[10px] squircle bg-surface p-0.5">
                      {(
                        [
                          ['interval', '间隔'],
                          ['daily', '定时'],
                          ['manual', '手动'],
                        ] as const
                      ).map(([m, label]) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => patchCh({ mode: m })}
                          className={cx(
                            'h-7 rounded-[8px] squircle px-2.5 text-[12px] transition-colors',
                            ch.mode === m ? 'bg-ink font-medium text-white' : 'text-muted hover:text-ink',
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {ch.mode === 'interval' ? (
                    <div className="flex flex-col gap-3">
                      <div className="flex flex-wrap gap-1.5">
                        {INTERVAL_PRESETS.filter((m) => m >= minMin).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => patchCh({ interval_minutes: m })}
                            className={cx(
                              'h-8 rounded-full px-3 text-[12px] font-medium transition-colors',
                              ch.interval_minutes === m ? 'bg-primary text-black' : 'bg-surface text-muted hover:text-ink',
                            )}
                          >
                            {m >= 60 ? `${m / 60} 小时` : `${m} 分钟`}
                          </button>
                        ))}
                      </div>
                      <Field label="自定义间隔（分钟）" htmlFor={`sch-${channel}-min`}>
                        <Input
                          id={`sch-${channel}-min`}
                          type="number"
                          min={minMin}
                          value={ch.interval_minutes}
                          onChange={(e) => patchCh({ interval_minutes: Number(e.target.value) })}
                          className="bg-surface"
                        />
                      </Field>
                    </div>
                  ) : null}

                  {ch.mode === 'daily' ? (
                    <Field label="每日切图时间（HH:MM，逗号分隔）" htmlFor={`sch-${channel}-times`}>
                      <Input
                        id={`sch-${channel}-times`}
                        value={isUsb ? usbTimes : batTimes}
                        onChange={(e) => {
                          if (isUsb) setUsbTimes(e.target.value)
                          else setBatTimes(e.target.value)
                        }}
                        placeholder="07:30, 12:30, 19:30"
                        className="bg-surface"
                      />
                    </Field>
                  ) : null}

                  {ch.mode === 'manual' ? <p className="text-[12px] text-quiet">仅在手动切图或投送时刷新。</p> : null}
                </div>
              )
            })}

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="时区" htmlFor="sch-tz">
                <Input id="sch-tz" value={draft.refresh.timezone} onChange={(e) => setDraft({ ...draft, refresh: { ...draft.refresh, timezone: e.target.value } })} />
              </Field>
              <Field label="休眠心跳" htmlFor="sch-poll">
                <Select
                  id="sch-poll"
                  value={String(draft.delivery.sleep_poll_minutes)}
                  onChange={(e) => setDraft({ ...draft, delivery: { ...draft.delivery, sleep_poll_minutes: Number(e.target.value) } })}
                >
                  {config.options.sleep_poll_options.map((m) => (
                    <option key={m} value={m}>
                      {m === 0 ? '关闭额外轮询（仅按换图周期唤醒）' : `每 ${m} 分钟`}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </div>
        ) : null}

        {tab === 'playback' ? (
          <div className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="收藏权重" htmlFor="sch-fav">
                <Input
                  id="sch-fav"
                  type="number"
                  min={0}
                  max={10}
                  value={draft.playback.favorites_boost}
                  onChange={(e) => setDraft({ ...draft, playback: { ...draft.playback, favorites_boost: Number(e.target.value) } })}
                />
              </Field>
              <Field label="去重窗口" htmlFor="sch-norep">
                <Input
                  id="sch-norep"
                  type="number"
                  min={0}
                  max={20}
                  value={draft.playback.no_repeat_last}
                  onChange={(e) => setDraft({ ...draft, playback: { ...draft.playback, no_repeat_last: Number(e.target.value) } })}
                />
              </Field>
            </div>

            <div className="rounded-[18px] squircle bg-canvas px-4 py-1.5">
              <ToggleRow
                label="历史今天优先"
                checked={draft.playback.history_today_first}
                onChange={(v) => setDraft({ ...draft, playback: { ...draft.playback, history_today_first: v } })}
              />
            </div>
          </div>
        ) : null}

        {tab === 'dnd' ? (
          <div className="flex flex-col gap-3">
            <div className="rounded-[18px] squircle bg-canvas p-4">
              <ToggleRow label="免打扰时段" checked={draft.dnd.enabled} onChange={(v) => setDraft({ ...draft, dnd: { ...draft.dnd, enabled: v } })} />
              <div className="mt-2 grid grid-cols-2 gap-3">
                <Field label="开始" htmlFor="sch-dnd-s">
                  <Input id="sch-dnd-s" type="time" value={draft.dnd.start} onChange={(e) => setDraft({ ...draft, dnd: { ...draft.dnd, start: e.target.value } })} disabled={!draft.dnd.enabled} className="bg-surface" />
                </Field>
                <Field label="结束" htmlFor="sch-dnd-e">
                  <Input id="sch-dnd-e" type="time" value={draft.dnd.end} onChange={(e) => setDraft({ ...draft, dnd: { ...draft.dnd, end: e.target.value } })} disabled={!draft.dnd.enabled} className="bg-surface" />
                </Field>
              </div>
              <div className="mt-2">
                <ToggleRow label="允许紧急提醒" checked={draft.dnd.allow_critical} onChange={(v) => setDraft({ ...draft, dnd: { ...draft.dnd, allow_critical: v } })} />
              </div>
            </div>
            <div className="rounded-[18px] squircle bg-canvas px-4 py-2">
              <ToggleRow label="USB 实时投送" checked={draft.delivery.usb_realtime} onChange={(v) => setDraft({ ...draft, delivery: { ...draft.delivery, usb_realtime: v } })} />
              <ToggleRow label="允许投送" checked={draft.delivery.airdrop_enabled} onChange={(v) => setDraft({ ...draft, delivery: { ...draft.delivery, airdrop_enabled: v } })} />
              <ToggleRow label="为提醒唤醒" checked={draft.delivery.wake_for_reminders} onChange={(v) => setDraft({ ...draft, delivery: { ...draft.delivery, wake_for_reminders: v } })} />
            </div>
          </div>
        ) : null}
      </fieldset>
    </Modal>
  )
}

/* ==========================================================================
   3. Device Voice & Audio Modal
   ========================================================================== */

export function DeviceAudioModal({
  open,
  deviceId,
  config,
  canManage,
  onClose,
  onSaved,
}: {
  open: boolean
  deviceId: string
  config: DeviceConfigResponse | null
  canManage: boolean
  onClose: () => void
  onSaved: (next: DeviceConfigResponse) => void
}) {
  const toast = useToast()
  const [draft, setDraft] = useState<DeviceSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !config) return
    setDraft(clone(config.settings))
    setError(null)
  }, [open, config])

  if (!draft || !config) return null

  async function save() {
    if (!canManage || saving || !draft || !config) return
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: config.version,
        settings: { audio: draft.audio },
      })
      toast.success('语音设置已保存')
      onSaved(res)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="语音与声音"
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          {canManage ? (
            <Button variant="primary" onClick={() => void save()} loading={saving}>
              <Save className="size-4" aria-hidden="true" />
              保存
            </Button>
          ) : null}
        </>
      }
    >
      <fieldset disabled={!canManage || saving} className="flex flex-col gap-4">
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}

        <div className="flex items-center justify-between rounded-[20px] squircle bg-canvas px-4 py-3.5">
          <div className="flex items-center gap-3">
            <span className={cx('flex size-10 items-center justify-center rounded-full', draft.audio.speaker_enabled ? 'bg-primary text-black' : 'bg-chip text-quiet')}>
              {draft.audio.speaker_enabled ? <Volume2 className="size-5" aria-hidden="true" /> : <VolumeX className="size-5" aria-hidden="true" />}
            </span>
            <span className="text-[15px] font-medium text-ink">{draft.audio.speaker_enabled ? '语音已开启' : '语音已关闭'}</span>
          </div>
          <Switch
            label="扬声器开关"
            checked={draft.audio.speaker_enabled}
            onChange={(v) => setDraft({ ...draft, audio: { ...draft.audio, speaker_enabled: v } })}
          />
        </div>

        <div className="rounded-[18px] squircle bg-canvas px-4 py-3">
          <RangeRow
            id="aud-vol"
            label="音量"
            value={draft.audio.volume}
            min={0}
            max={100}
            onChange={(v) => setDraft({ ...draft, audio: { ...draft.audio, volume: Math.round(v) } })}
            format={(v) => `${v}%`}
          />
        </div>

        <div className="rounded-[18px] squircle bg-canvas px-4 py-1.5">
          <ToggleRow
            label="麦克风"
            checked={draft.audio.mic_enabled}
            onChange={(v) => setDraft({ ...draft, audio: { ...draft.audio, mic_enabled: v } })}
          />
          <ToggleRow
            label="操作提示音"
            checked={draft.audio.prompt_tone}
            onChange={(v) => setDraft({ ...draft, audio: { ...draft.audio, prompt_tone: v } })}
          />
          <ToggleRow
            label="自动播放照片语音"
            checked={draft.audio.auto_play_photo_voice}
            onChange={(v) => setDraft({ ...draft, audio: { ...draft.audio, auto_play_photo_voice: v } })}
          />
        </div>

        <Link
          to={`/ai?device=${encodeURIComponent(deviceId)}`}
          onClick={onClose}
          className="flex items-center justify-between rounded-[18px] squircle bg-canvas px-4 py-3 transition-colors hover:bg-chip"
        >
          <span className="flex items-center gap-2.5 text-[14px] font-medium text-ink">
            <Bot className="size-4 text-icon" aria-hidden="true" />
            小智语音配置
          </span>
          <span className="flex items-center gap-1.5 text-[12px] text-quiet">
            {draft.ai?.enabled ? <Badge tone="success" dot>已开启</Badge> : '未开启'}
            <ChevronRight className="size-4" aria-hidden="true" />
          </span>
        </Link>
      </fieldset>
    </Modal>
  )
}

/* ==========================================================================
   4. Device Hardware, Buttons, Maintenance & Revisions Modal
   ========================================================================== */

export function DeviceHardwareModal({
  open,
  deviceId,
  detail,
  state,
  config,
  role,
  onClose,
  onSaved,
  onRunCommand,
  onUnbind,
  commandBusy,
  unbindBusy,
}: {
  open: boolean
  deviceId: string
  detail: DeviceDetail
  state: DeviceState | null
  config: DeviceConfigResponse | null
  role: DeviceRole
  onClose: () => void
  onSaved: (next: DeviceConfigResponse) => void
  onRunCommand: (type: 'display.refresh' | 'display.test_pattern' | 'cache.clear' | 'device.reboot') => Promise<void>
  onUnbind: () => Promise<void>
  commandBusy: string | null
  unbindBusy: boolean
}) {
  const toast = useToast()
  const isOwner = role === 'owner'
  const canManage = role === 'owner' || role === 'manager'
  const canSend = canManage || role === 'sender'

  const [tab, setTab] = useState<'buttons' | 'maintain' | 'info'>('buttons')
  const [draft, setDraft] = useState<DeviceSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const revQ = useAsync(
    (signal) => api.get<{ items: ConfigRevision[] }>(`/devices/${deviceId}/config/revisions`, { signal, query: { limit: 15 } }),
    `hw-revisions-${deviceId}`,
    { enabled: open && tab === 'info' },
  )
  const revisions = revQ.data?.items ?? []

  useEffect(() => {
    if (!open || !config) return
    setDraft(clone(config.settings))
    setError(null)
  }, [open, config])

  async function saveHardware() {
    if (!canManage || saving || !draft || !config) return
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: config.version,
        settings: { buttons: draft.buttons, offline: draft.offline },
      })
      toast.success('硬件配置已保存')
      onSaved(res)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function restoreRevision(rev: ConfigRevision) {
    if (!canManage || saving || !config) return
    setSaving(true)
    try {
      const res = await api.put<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: config.version,
        settings: rev.settings,
      })
      toast.success(`已恢复为 v${rev.version}`)
      onSaved(res)
      revQ.reload()
    } catch (err) {
      toast.error('恢复失败', errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const buttonActions = config?.options.button_actions || []

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="硬件与维护"
      size="lg"
      footer={
        tab === 'buttons' && canManage ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void saveHardware()} loading={saving}>
              <Save className="size-4" aria-hidden="true" />
              保存
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={onClose}>
            完成
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
        <Tabs<'buttons' | 'maintain' | 'info'>
          ariaLabel="硬件与维护"
          value={tab}
          onChange={setTab}
          items={[
            { id: 'buttons', label: '按键与缓存' },
            { id: 'maintain', label: '维护命令' },
            { id: 'info', label: '设备与版本', icon: History },
          ]}
        />

        {tab === 'buttons' && draft && config ? (
          <fieldset disabled={!canManage || saving} className="flex flex-col gap-3">
            {(['KEY', 'BOOT'] as const).map((btn) => {
              const mapping = draft.buttons?.[btn] || { short: 'nothing', double: 'nothing', long: 'nothing' }
              return (
                <div key={btn} className="rounded-[18px] squircle bg-canvas p-3.5">
                  <p className="mb-2.5 text-[13px] font-medium text-ink">{btn} 键</p>
                  <div className="grid grid-cols-3 gap-2">
                    {(['short', 'double', 'long'] as const).map((g) => {
                      const locked = btn === 'KEY' && g === 'long'
                      const opts = btn === 'BOOT' && g === 'long' ? buttonActions.filter((a) => a !== 'start_provisioning') : buttonActions
                      const finalOpts = locked ? Array.from(new Set([...opts, 'start_provisioning'])) : opts
                      return (
                        <Field key={g} label={g === 'short' ? '短按' : g === 'double' ? '双击' : '长按'} htmlFor={`hw-${btn}-${g}`}>
                          <Select
                            id={`hw-${btn}-${g}`}
                            value={mapping[g]}
                            disabled={locked}
                            onChange={(e) => setDraft({ ...draft, buttons: { ...draft.buttons, [btn]: { ...mapping, [g]: e.target.value } } })}
                            className="h-9 bg-surface text-[12px]"
                          >
                            {finalOpts.map((a) => (
                              <option key={a} value={a}>
                                {BUTTON_ACTION_LABEL[a] || a}
                              </option>
                            ))}
                          </Select>
                        </Field>
                      )
                    })}
                  </div>
                </div>
              )
            })}
            <div className="rounded-[18px] squircle bg-canvas p-3.5">
              <ToggleRow label="离线缓存" checked={draft.offline.enabled} onChange={(v) => setDraft({ ...draft, offline: { ...draft.offline, enabled: v } })} />
              <div className="mt-2">
                <Field label="缓存张数" htmlFor="hw-cache">
                  <Input
                    id="hw-cache"
                    type="number"
                    min={1}
                    max={config.options.cache_max}
                    value={draft.offline.cache_count}
                    onChange={(e) => setDraft({ ...draft, offline: { ...draft.offline, cache_count: Number(e.target.value) } })}
                    disabled={!draft.offline.enabled}
                    className="bg-surface"
                  />
                </Field>
              </div>
              <p className="mt-2 text-[11px] leading-4 text-quiet">
                离线缓存只用于断网轮播，不等同于「储存卡」照片库的持久存档，两者分开管理。
              </p>
            </div>
          </fieldset>
        ) : null}

        {tab === 'maintain' ? (
          <div className="flex flex-col gap-4">
            {canSend ? (
              <div className="grid grid-cols-2 gap-2.5">
                <Button variant="secondary" onClick={() => void onRunCommand('display.refresh')} loading={commandBusy === 'display.refresh'} disabled={commandBusy !== null}>
                  <RefreshCw className="size-4" aria-hidden="true" />
                  刷新屏幕
                </Button>
                <Button variant="secondary" onClick={() => void onRunCommand('display.test_pattern')} loading={commandBusy === 'display.test_pattern'} disabled={commandBusy !== null}>
                  <Palette className="size-4" aria-hidden="true" />
                  测试画面
                </Button>
                <Button variant="secondary" onClick={() => void onRunCommand('cache.clear')} loading={commandBusy === 'cache.clear'} disabled={commandBusy !== null}>
                  <Trash2 className="size-4" aria-hidden="true" />
                  清除缓存
                </Button>
                {canManage ? (
                  <Button variant="secondary" onClick={() => void onRunCommand('device.reboot')} loading={commandBusy === 'device.reboot'} disabled={commandBusy !== null}>
                    <Power className="size-4" aria-hidden="true" />
                    重启设备
                  </Button>
                ) : null}
              </div>
            ) : null}
            {isOwner ? (
              <div className="flex items-center justify-between rounded-[18px] squircle bg-danger-soft/70 px-4 py-3">
                <span className="text-[14px] font-medium text-danger">解绑此相框</span>
                <Button variant="danger" size="sm" onClick={() => void onUnbind()} loading={unbindBusy}>
                  <Unplug className="size-3.5" aria-hidden="true" />
                  解绑
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'info' ? (
          <div className="flex flex-col gap-4">
            <dl className="space-y-1 text-[12px]">
              {[
                ['型号', detail.model || '—'],
                ['固件', state?.firmware_version || detail.firmware_version || '—'],
                ['分区', state?.running_partition || '—'],
                ['可用内存', state?.free_heap_bytes ? fmtBytes(state.free_heap_bytes) : '—'],
                ['配置版本', config ? `v${config.version}（已应用 v${config.applied_version}）` : '—'],
                ['硬件 ID', detail.hardware_id || '—'],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-4 rounded-[12px] squircle px-3 py-2 odd:bg-canvas">
                  <dt className="text-quiet">{k}</dt>
                  <dd className="font-mono text-ink">{v}</dd>
                </div>
              ))}
            </dl>

            <div>
              <p className="mb-2 text-[13px] font-medium text-ink">配置版本</p>
              {revQ.error ? (
                <ErrorState compact error={revQ.error} onRetry={revQ.reload} />
              ) : (
                <div className="flex max-h-[220px] flex-col gap-1.5 overflow-y-auto scroll-slim">
                  {revisions.map((r) => {
                    const isCur = r.version === config?.version
                    return (
                      <div key={r.id} className="flex items-center justify-between gap-2 rounded-[14px] squircle bg-canvas px-3 py-2">
                        <div className="min-w-0">
                          <span className="text-[13px] font-medium text-ink">v{r.version}</span>
                          <span className="ml-2 text-[11px] text-quiet">{fmtDateTime(r.created_at)}</span>
                        </div>
                        {isCur ? (
                          <Badge tone="sky">
                            <Check className="size-3" aria-hidden="true" />
                            当前
                          </Badge>
                        ) : canManage ? (
                          <Button variant="secondary" size="sm" onClick={() => void restoreRevision(r)} disabled={saving}>
                            恢复
                          </Button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
