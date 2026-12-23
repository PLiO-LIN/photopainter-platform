import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Check,
  Clock3,
  Eye,
  History,
  Layers,
  Music2,
  Plus,
  RefreshCw,
  RotateCcw,
  Rss,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, Modal, Select, ToggleRow } from '../ui'
import { useToast } from '../../context/ToastContext'
import { api, ApiError, errorMessage } from '../../lib/api'
import { cx, fmtBytes, fmtDateTime } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type {
  Album,
  ConfigPreviewResult,
  ConfigRevision,
  DeviceConfigOptions,
  DeviceConfigResponse,
  DeviceRole,
  DeviceSettings,
  PlaybackScene,
  TemplateDef,
} from '../../lib/types'

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

const ORDER_LABEL: Record<string, string> = {
  weighted: '加权随机 · 各相册权重决定出现频率',
  shuffle: '随机播放 · 每张机会均等',
  sequential: '顺序播放 · 按相册列表及相册内顺序',
  recent: '最近优先 · 新照片更常出现',
}
const REFRESH_MODE_LABEL: Record<string, string> = {
  interval: '按间隔刷新',
  daily: '每日定时刷新',
  manual: '仅手动 / 投送触发',
}
const BUTTON_ACTION_LABEL: Record<string, string> = {
  next: '下一张照片',
  previous: '上一张照片',
  play_voice: '播放语音',
  sync_now: '立即同步',
  show_battery: '显示电量',
  start_provisioning: '进入配网',
  nothing: '无动作',
}
const DITHER_LABEL: Record<string, string> = {
  stucki: 'Stucki · 柔和画廊（推荐）',
  floyd_steinberg: 'Floyd–Steinberg · 均衡细腻',
  atkinson: 'Atkinson · 清透高对比',
  burkes: 'Burkes · 锐利层次',
  blue_noise: '蓝噪有序 · 极速均匀',
}
const PALETTE_LABEL: Record<string, string> = {
  e6_default: 'Spectra 6 · 反射标准',
  e6_vivid: 'Spectra 6 · 鲜明画廊',
  e6_paper: 'Spectra 6 · 暖调纸感',
}
const WEEKDAY_SHORT = ['一', '二', '三', '四', '五', '六', '日']
const BUTTONS: Array<{ id: 'KEY' | 'BOOT'; name: string; desc: string }> = [
  { id: 'KEY', name: 'KEY 键', desc: '机身正面快捷键' },
  { id: 'BOOT', name: 'BOOT 键', desc: '机身侧/背面按键' },
]
const GESTURES: Array<{ id: 'short' | 'double' | 'long'; label: string }> = [
  { id: 'short', label: '短按' },
  { id: 'double', label: '双击' },
  { id: 'long', label: '长按' },
]

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function parseTimes(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function validateDraft(d: DeviceSettings, options: DeviceConfigOptions): string | null {
  const tz = (d.refresh?.timezone || '').trim()
  if (!tz) return '请填写时区，例如 Asia/Shanghai。'
  const channels: Array<[string, DeviceSettings['refresh']['battery']]> = [
    ['电池供电', d.refresh.battery],
    ['USB 供电', d.refresh.usb],
  ]
  for (const [label, ch] of channels) {
    if (!ch) return `${label}的刷新设置缺失。`
    if (!['interval', 'daily', 'manual'].includes(ch.mode)) return `${label}的刷新模式无效。`
    if (!Number.isFinite(ch.interval_minutes) || ch.interval_minutes < options.min_refresh_minutes) {
      return `${label}的刷新间隔不能小于 ${options.min_refresh_minutes} 分钟。`
    }
    if (ch.daily_times.length > 12) return `${label}最多设置 12 个每日时间点。`
    const bad = ch.daily_times.find((t) => !TIME_RE.test(t))
    if (bad) return `${label}的时间点「${bad}」不是 HH:MM 格式（24 小时制）。`
    if (ch.mode === 'daily' && ch.daily_times.length === 0) return `${label}选择了「每日定时刷新」，至少需要一个时间点。`
  }
  if (!options.sleep_poll_options.includes(d.delivery.sleep_poll_minutes)) return '休眠心跳间隔不在允许的选项里。'
  if (!TIME_RE.test(d.dnd.start) || !TIME_RE.test(d.dnd.end)) return '免打扰的起止时间需为 HH:MM 格式。'
  if (d.dnd.enabled && d.dnd.start === d.dnd.end) return '免打扰开启时，开始与结束时间不能相同。'
  if (!Number.isInteger(d.offline.cache_count) || d.offline.cache_count < 1 || d.offline.cache_count > options.cache_max) {
    return `离线缓存数量需为 1 到 ${options.cache_max} 之间的整数。`
  }
  if (!Number.isInteger(d.audio.volume) || d.audio.volume < 0 || d.audio.volume > 100) return '音量需为 0–100 的整数。'
  if (d.buttons?.KEY?.long !== 'start_provisioning') return 'KEY 长按必须保留为「进入配网」。'
  if (d.buttons?.BOOT?.long === 'start_provisioning') return 'BOOT 长按不能映射为「进入配网」。'
  if (!options.dithers.includes(d.display.dither)) return '抖动算法不在服务端允许的列表里。'
  if (!options.orientations.includes(d.display.orientation_deg)) return '画面方向不在服务端允许的列表里。'
  return null
}

function RangeRow({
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
  onChange: (v: number) => void
  format?: (v: number) => string
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-[13px] text-ink">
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
      {hint ? <p className="-mt-0.5 text-[11px] leading-4 text-quiet">{hint}</p> : null}
    </div>
  )
}

interface ConfigSectionProps {
  icon: typeof Layers
  title: string
  subtitle?: string
  children: React.ReactNode
  className?: string
}

function ConfigSection({ icon: Icon, title, subtitle, children, className }: ConfigSectionProps) {
  return (
    <section className={cx('rounded-card-lg bg-surface p-4 shadow-soft md:p-5', className)}>
      <div className="mb-4 flex items-start gap-2.5">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-canvas text-ink">
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div>
          <h2 className="text-[16px] font-medium text-ink">{title}</h2>
          {subtitle ? <p className="mt-0.5 text-[12px] leading-5 text-quiet">{subtitle}</p> : null}
        </div>
      </div>
      {children}
    </section>
  )
}

function DailyTimesField({
  id,
  label,
  text,
  mode,
  onChange,
}: {
  id: string
  label: string
  text: string
  mode: string
  onChange: (text: string) => void
}) {
  const parsed = parseTimes(text)
  const bad = parsed.find((t) => !TIME_RE.test(t))
  const emptyDaily = mode === 'daily' && parsed.length === 0
  const error = bad ? `「${bad}」不是 HH:MM 格式，请用 24 小时制，如 07:30。` : emptyDaily ? '每日定时模式至少需要一个时间点。' : undefined
  return (
    <Field label={label} htmlFor={id} hint={mode === 'daily' ? '每天在这些时间点刷新，最多 12 个，例如 07:30, 12:30, 19:30。' : '保存时也会保留这些时间点；切回「每日定时」即可直接使用。'} error={error}>
      <Input id={id} value={text} onChange={(e) => onChange(e.target.value)} placeholder="07:30, 12:30, 19:30" inputMode="numeric" aria-invalid={error ? true : undefined} />
    </Field>
  )
}

export function DeviceConfigPanel({ deviceId, role, onChanged }: { deviceId: string; role: DeviceRole; onChanged: () => void }) {
  const toast = useToast()
  const canManage = role === 'owner' || role === 'manager'

  const cfgQ = useAsync((signal) => api.get<DeviceConfigResponse>(`/devices/${deviceId}/config`, { signal }), `device-config-${deviceId}`)
  const revQ = useAsync(
    (signal) => api.get<{ items: ConfigRevision[] }>(`/devices/${deviceId}/config/revisions`, { signal, query: { limit: 20 } }),
    `device-revisions-${deviceId}`,
  )
  const albumsQ = useAsync((signal) => api.get<{ items: Album[] }>('/albums', { signal }), `device-config-albums-${deviceId}`)
  const linkedQ = useAsync((signal) => api.get<{ items: Array<{ id: string; name: string; description?: string; item_count?: number }> }>(`/devices/${deviceId}/albums`, { signal }), `device-config-linked-${deviceId}`)
  const contentSourcesQ = useAsync((signal) => api.get<{ items: Array<{ id: string; name: string; kind: string; enabled: boolean }> }>('/content-sources', { signal }), `device-config-content-${deviceId}`)

  const [loaded, setLoaded] = useState<DeviceConfigResponse | null>(null)
  const [draft, setDraft] = useState<DeviceSettings | null>(null)
  const [usbTimes, setUsbTimes] = useState('')
  const [batteryTimes, setBatteryTimes] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{ message: string; currentVersion?: number } | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [preview, setPreview] = useState<ConfigPreviewResult | null>(null)

  useEffect(() => {
    const data = cfgQ.data
    if (!data) return
    setLoaded(data)
    setDraft(clone(data.settings))
    setUsbTimes((data.settings.refresh?.usb?.daily_times || []).join(', '))
    setBatteryTimes((data.settings.refresh?.battery?.daily_times || []).join(', '))
    setSaveError(null)
    setConflict(null)
    setPreviewError(null)
  }, [cfgQ.data])

  const templates = useMemo<TemplateDef[]>(() => loaded?.options.templates ?? [], [loaded])
  const linkedAlbums = useMemo(() => linkedQ.data?.items ?? [], [linkedQ.data])
  const revisions = useMemo(() => revQ.data?.items ?? [], [revQ.data])
  const allAlbums = useMemo(() => albumsQ.data?.items ?? [], [albumsQ.data])
  const contentSources = useMemo(() => (contentSourcesQ.data?.items ?? []).filter((s) => s.enabled), [contentSourcesQ.data])
  const dirty = !!draft && !!loaded && JSON.stringify(draft) !== JSON.stringify(loaded.settings)

  if (cfgQ.loading && !loaded) {
    return (
      <div className="flex flex-col gap-4">
        <div className="skeleton h-[76px] rounded-card-lg" />
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="skeleton h-[340px] rounded-card-lg lg:col-span-2" />
          <div className="skeleton h-[280px] rounded-card-lg" />
          <div className="skeleton h-[280px] rounded-card-lg" />
        </div>
      </div>
    )
  }

  if (cfgQ.error && !loaded) {
    return <ErrorState error={cfgQ.error} onRetry={cfgQ.reload} title="设备配置没有加载出来" />
  }

  if (!draft || !loaded) return null

  function update<K extends keyof DeviceSettings>(key: K, value: DeviceSettings[K]) {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  function setWidget(key: string, patch: Record<string, unknown>) {
    setDraft((prev) => {
      if (!prev) return prev
      const current = (prev.display.widgets?.[key] as Record<string, unknown> | undefined) || {}
      return { ...prev, display: { ...prev.display, widgets: { ...prev.display.widgets, [key]: { ...current, ...patch } } } }
    })
  }

  function setTemplateParams(patch: Record<string, unknown>) {
    setDraft((prev) => (prev ? { ...prev, display: { ...prev.display, template_params: { ...prev.display.template_params, ...patch } } } : prev))
  }

  function resetDraft() {
    if (!loaded) return
    setDraft(clone(loaded.settings))
    setUsbTimes((loaded.settings.refresh?.usb?.daily_times || []).join(', '))
    setBatteryTimes((loaded.settings.refresh?.battery?.daily_times || []).join(', '))
    setSaveError(null)
    setConflict(null)
    toast.info('已恢复为已保存的配置', `当前草稿已还原为设备配置 v${loaded.version}。`)
  }

  function buildSavePayload(): DeviceSettings | null {
    if (!draft) return null
    const out = clone(draft)
    out.refresh.usb.daily_times = parseTimes(usbTimes)
    out.refresh.battery.daily_times = parseTimes(batteryTimes)
    return out
  }

  async function save() {
    if (!loaded || !draft || !canManage || saving) return
    const payload = buildSavePayload()
    if (!payload) return
    const invalid = validateDraft(payload, loaded.options)
    if (invalid) {
      setSaveError(invalid)
      setConflict(null)
      return
    }
    setSaving(true)
    setSaveError(null)
    setConflict(null)
    try {
      const res = await api.put<DeviceConfigResponse>(`/devices/${deviceId}/config`, { expected_version: loaded.version, settings: payload })
      setLoaded(res)
      setDraft(clone(res.settings))
      setUsbTimes((res.settings.refresh?.usb?.daily_times || []).join(', '))
      setBatteryTimes((res.settings.refresh?.battery?.daily_times || []).join(', '))
      setPreview(null)
      setSaveError(null)
      setConflict(null)
      revQ.reload()
      onChanged()
      toast.success(
        '配置已保存',
        res.pending ? `已保存为 v${res.version}；设备当前应用的是 v${res.applied_version}，将在下次同步后生效。` : `设备已应用 v${res.version}。`,
      )
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFIG_VERSION_CONFLICT') {
        const details = (err.details || {}) as { current_version?: number }
        setConflict({ message: err.message, currentVersion: details.current_version })
        setSaveError(null)
      } else {
        setSaveError(errorMessage(err))
      }
    } finally {
      setSaving(false)
    }
  }

  async function runPreview() {
    if (!draft || previewing) return
    const payload = buildSavePayload()
    if (!payload) return
    const invalid = validateDraft(payload, loaded!.options)
    if (invalid) {
      setPreviewError(invalid)
      return
    }
    setPreviewing(true)
    setPreviewError(null)
    try {
      const res = await api.post<ConfigPreviewResult>(`/devices/${deviceId}/config/preview`, { settings: payload })
      setPreview(res)
    } catch (err) {
      setPreviewError(errorMessage(err))
    } finally {
      setPreviewing(false)
    }
  }

  function loadRevision(rev: ConfigRevision) {
    setDraft(clone(rev.settings))
    setUsbTimes((rev.settings.refresh?.usb?.daily_times || []).join(', '))
    setBatteryTimes((rev.settings.refresh?.battery?.daily_times || []).join(', '))
    setSaveError(null)
    setConflict(null)
    setPreview(null)
    toast.info(`已载入 v${rev.version} 为草稿`, '还没有保存；确认后点击「保存配置」才会写入设备。')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const currentTemplateDef = templates.find((t) => t.id === draft.display.template)
  const schemaProps = currentTemplateDef?.params_schema?.properties ?? {}
  const supportsAlign = 'caption_align' in schemaProps
  const supportsCaptionToggle = 'show_caption' in schemaProps
  const captionAlign = String(draft.display.template_params?.caption_align ?? 'left')
  const showCaption = draft.display.template_params?.show_caption !== false
  const linkedIds = new Set(linkedAlbums.map((a) => a.id))
  const sources = draft.playback.sources || []
  const availableSources = linkedAlbums.filter((a) => !sources.some((s) => s.album_id === a.id))
  const buttonActions = loaded.options.button_actions || []
  const widgets = draft.display.widgets || {}

  return (
    <div className="flex flex-col gap-4">
      {/* version + actions */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[18px] leading-7 font-[450] text-ink">设备配置</h2>
              <Badge tone={loaded.pending ? 'warn' : 'success'} dot>
                {loaded.pending ? `待设备应用 · 已保存 v${loaded.version}` : `已应用 v${loaded.applied_version || loaded.version}`}
              </Badge>
              {dirty ? <Badge tone="sky">草稿有未保存修改</Badge> : null}
            </div>
            <p className="mt-1 text-[12px] leading-5 text-quiet">
              保存版本 v{loaded.version} · 设备已应用 v{loaded.applied_version} · 更新于 {fmtDateTime(loaded.updated_at)}。保存后会生成新版本；设备下次同步获取并回执应用版本。
            </p>
            {!canManage ? (
              <p className="mt-2 text-[12px] leading-5 text-muted">你在此设备上是只读角色，只能查看配置与预览，不能修改或保存。</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => void runPreview()} loading={previewing}>
              <Eye className="size-4" aria-hidden="true" />
              预览草稿
            </Button>
            <Button variant="ghost" onClick={resetDraft} disabled={!dirty || saving || !canManage}>
              <RotateCcw className="size-4" aria-hidden="true" />
              放弃修改
            </Button>
            <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty || !canManage}>
              <Save className="size-4" aria-hidden="true" />
              {saving ? '正在保存…' : '保存配置'}
            </Button>
          </div>
        </div>

        {loaded.config_apply_error ? (
          <InlineNotice className="mt-4" tone="danger" title="设备报告配置应用失败">
            {loaded.config_apply_error}
            <p className="mt-1 text-[12px] opacity-80">设备当前仍在使用已应用的版本 v{loaded.applied_version}；请检查设置或查看「数据与记录」里的同步日志。</p>
          </InlineNotice>
        ) : loaded.pending ? (
          <InlineNotice className="mt-4" tone="info" title={`配置 v${loaded.version} 已保存，等待设备应用`}>
            设备当前已应用 v{loaded.applied_version}。相框连接实时通道时会立即收到配置更新通知；否则会在下次同步 / 唤醒时拉取并回执。
          </InlineNotice>
        ) : null}

        {conflict ? (
          <InlineNotice
            className="mt-4"
            tone="danger"
            title="配置版本冲突，未保存"
            action={
              <Button variant="secondary" size="sm" onClick={() => cfgQ.reload()} loading={cfgQ.loading}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                载入最新配置
              </Button>
            }
          >
            {conflict.message}
            {typeof conflict.currentVersion === 'number' ? ` 服务端当前为 v${conflict.currentVersion}，你基于 v${loaded.version} 编辑。` : ''} 你的草稿仍保留在编辑区；载入最新配置会覆盖草稿。
          </InlineNotice>
        ) : null}
        {saveError ? (
          <InlineNotice className="mt-4" tone="danger" title="配置没有保存成功">
            {saveError}
          </InlineNotice>
        ) : null}
        {previewError ? (
          <InlineNotice className="mt-4" tone="danger" title="草稿预览失败">
            {previewError}
          </InlineNotice>
        ) : null}
        {cfgQ.error && loaded ? <p className="mt-3 text-[12px] text-warn">刷新配置时出错：{errorMessage(cfgQ.error)}。当前展示上次加载的内容。</p> : null}
      </section>

      <fieldset disabled={!canManage || saving} className="contents">
        <div className="grid gap-4 lg:grid-cols-2">
          {/* ------------------------------------------------ display */}
          <ConfigSection icon={SlidersHorizontal} title="画面与显示" subtitle="模板、六色墨水调校与画面上的小组件。修改后可以先预览草稿再保存。" className="lg:col-span-2">
            <div className="grid gap-x-5 gap-y-4 md:grid-cols-2 xl:grid-cols-3">
              <Field label="默认模板" htmlFor="cfg-template" hint={currentTemplateDef?.description || '设备按计划刷新时使用的画面模板。'}>
                <Select id="cfg-template" value={draft.display.template} onChange={(e) => update('display', { ...draft.display, template: e.target.value })}>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="抖动算法" htmlFor="cfg-dither" hint={draft.display.dither === 'atkinson' ? '对比更硬朗，适合文字与人像。' : '过渡更细腻，适合风景与渐变。'}>
                <Select id="cfg-dither" value={draft.display.dither} onChange={(e) => update('display', { ...draft.display, dither: e.target.value })}>
                  {loaded.options.dithers.map((d) => (
                    <option key={d} value={d}>
                      {DITHER_LABEL[d] || d}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="画面方向" htmlFor="cfg-orientation" hint="相框横屏为 0°；竖屏安装时选择 90° 或 270°。">
                <Select id="cfg-orientation" value={String(draft.display.orientation_deg)} onChange={(e) => update('display', { ...draft.display, orientation_deg: Number(e.target.value) })}>
                  {loaded.options.orientations.map((o) => (
                    <option key={o} value={o}>
                      {o}° {o === 0 ? '横屏正向' : o === 90 ? '竖屏' : o === 180 ? '倒置' : '竖屏反向'}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="md:col-span-2 xl:col-span-3">
                <div className="grid gap-x-5 gap-y-4 md:grid-cols-2">
                  <RangeRow id="cfg-brightness" label="亮度" value={draft.display.brightness} min={-100} max={100} step={1} onChange={(v) => update('display', { ...draft.display, brightness: v })} hint="−100 压暗到几乎全黑，+100 提亮；0 为原始。" />
                  <RangeRow id="cfg-contrast" label="对比度" value={draft.display.contrast} min={-100} max={100} step={1} onChange={(v) => update('display', { ...draft.display, contrast: v })} hint="提高对比可让六色边界更分明。" />
                  <RangeRow id="cfg-saturation" label="饱和度" value={draft.display.saturation} min={-100} max={100} step={1} onChange={(v) => update('display', { ...draft.display, saturation: v })} hint="E6 只有六种墨水，过饱和会损失层次。" />
                  <RangeRow id="cfg-sharpness" label="锐度" value={draft.display.sharpness} min={-100} max={100} step={1} onChange={(v) => update('display', { ...draft.display, sharpness: v })} hint="适当提高让文字与建筑边缘更清晰。" />
                  <RangeRow
                    id="cfg-strength"
                    label="抖动强度"
                    value={draft.display.dither_params?.strength ?? 1}
                    min={0}
                    max={2}
                    step={0.05}
                    onChange={(v) => update('display', { ...draft.display, dither_params: { ...draft.display.dither_params, strength: v } })}
                    format={(v) => v.toFixed(2)}
                    hint="0 更接近整块色块，2 更激进地打散像素。"
                  />
                  <Field label="屏幕色彩校准" htmlFor="cfg-palette" hint="在不改变硬件 6 色代码的前提下微调目标反光曲线。">
                    <Select id="cfg-palette" value={draft.display.palette_id || 'e6_default'} onChange={(e) => update('display', { ...draft.display, palette_id: e.target.value })}>
                      {(loaded.options.palettes?.length ? loaded.options.palettes : Object.entries(PALETTE_LABEL).map(([id, name]) => ({ id, name }))).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <div className="mt-3 rounded-[20px] bg-canvas px-4 py-1.5">
                  <ToggleRow
                    label="E6 智能色域增强"
                    description="针对电子纸动态范围自动轻度拉伸对比并提振色彩饱满度。"
                    checked={!!draft.display.auto_enhance}
                    onChange={(v) => update('display', { ...draft.display, auto_enhance: v })}
                  />
                </div>
              </div>
              {supportsAlign || supportsCaptionToggle ? (
                <div className="grid gap-x-5 gap-y-4 md:col-span-2 xl:col-span-3 xl:grid-cols-2">
                  {supportsAlign ? (
                    <Field label="标题对齐" htmlFor="cfg-caption-align" hint="模板绘制标题、故事与字幕时的对齐方式。">
                      <Select
                        id="cfg-caption-align"
                        value={captionAlign}
                        onChange={(e) => setTemplateParams({ caption_align: e.target.value, show_caption: showCaption })}
                      >
                        <option value="left">左对齐</option>
                        <option value="center">居中</option>
                        <option value="right">右对齐</option>
                      </Select>
                    </Field>
                  ) : null}
                  {supportsCaptionToggle ? (
                    <div className="flex items-center">
                      <ToggleRow
                        label="显示标题与故事"
                        description="关闭后模板会尽量只保留画面，不绘制标题、故事与字幕。"
                        checked={showCaption}
                        onChange={(next) => setTemplateParams({ caption_align: captionAlign, show_caption: next })}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="mt-5 rounded-[22px] bg-canvas p-4">
              <h3 className="mb-3 text-[14px] font-medium text-ink">画面上的小组件</h3>
              <div className="grid gap-x-6 gap-y-1 md:grid-cols-2 xl:grid-cols-3">
                <ToggleRow label="显示日期" description="模板支持时绘制当天日期。" checked={!!widgets.date?.enabled} onChange={(v) => setWidget('date', { enabled: v })} />
                <ToggleRow label="日期显示星期" checked={!!widgets.date?.show_weekday} onChange={(v) => setWidget('date', { show_weekday: v })} disabled={!widgets.date?.enabled} />
                <ToggleRow label="显示农历" checked={!!widgets.lunar?.enabled} onChange={(v) => setWidget('lunar', { enabled: v })} />
                <ToggleRow label="显示天气" description="使用天气服务实时数据。" checked={!!widgets.weather?.enabled} onChange={(v) => setWidget('weather', { enabled: v })} />
                <ToggleRow label="天气穿衣建议" checked={!!widgets.weather?.dress_advice} onChange={(v) => setWidget('weather', { dress_advice: v })} disabled={!widgets.weather?.enabled} />
                <ToggleRow label="显示纪念日" checked={!!widgets.anniversary?.enabled} onChange={(v) => setWidget('anniversary', { enabled: v })} />
                <ToggleRow label="显示照片标题与故事" checked={!!widgets.caption?.enabled} onChange={(v) => setWidget('caption', { enabled: v })} />
                <ToggleRow label="显示室内温湿度" checked={!!widgets.indoor?.enabled} onChange={(v) => setWidget('indoor', { enabled: v })} />
                <ToggleRow label="显示语音标记" description="照片附带语音时显示小标记。" checked={!!widgets.voice_badge} onChange={(v) => setWidget('voice_badge', { enabled: v })} />
                <ToggleRow label="显示投送标记" checked={!!widgets.airdrop_badge} onChange={(v) => setWidget('airdrop_badge', { enabled: v })} />
              </div>
              <div className="mt-3 grid gap-4 md:grid-cols-2">
                <Field label="天气城市" htmlFor="cfg-weather-city" hint="仅影响天气小组件；留空则使用服务端默认城市。">
                  <Input id="cfg-weather-city" value={String(widgets.weather?.city ?? '')} onChange={(e) => setWidget('weather', { city: e.target.value })} maxLength={60} placeholder="例如：深圳" />
                </Field>
                <Field label="电量小组件" htmlFor="cfg-battery-widget" hint="always 始终显示电量；low_only 仅在电量低时显示；hidden 不显示。">
                  <Select id="cfg-battery-widget" value={String(widgets.battery?.mode || 'low_only')} onChange={(e) => setWidget('battery', { mode: e.target.value })}>
                    <option value="always">始终显示</option>
                    <option value="low_only">低电量时显示</option>
                    <option value="hidden">不显示</option>
                  </Select>
                </Field>
              </div>
            </div>
          </ConfigSection>

          {/* ------------------------------------------------ refresh */}
          <ConfigSection icon={Clock3} title="刷新计划" subtitle={`按电池 / USB 两种供电状态分别设置。最小刷新间隔 ${loaded.options.min_refresh_minutes} 分钟；时区使用 IANA 名称。`}>
            <div className="flex flex-col gap-4">
              <Field label="时区" htmlFor="cfg-timezone" hint="例如 Asia/Shanghai、Europe/Berlin。影响每日定时与日期小组件。">
                <Input id="cfg-timezone" value={draft.refresh.timezone} onChange={(e) => update('refresh', { ...draft.refresh, timezone: e.target.value })} placeholder="Asia/Shanghai" spellCheck={false} />
              </Field>
              {(['battery', 'usb'] as const).map((channel) => {
                const ch = draft.refresh[channel]
                const isUsb = channel === 'usb'
                return (
                  <div key={channel} className="rounded-[20px] bg-canvas p-3.5">
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <h3 className="text-[13px] font-medium text-ink">{isUsb ? 'USB 供电时' : '电池供电时'}</h3>
                      <span className="text-[11px] text-quiet">{isUsb ? '插线 / 底座' : '内置电池'}</span>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="刷新模式" htmlFor={`cfg-${channel}-mode`}>
                        <Select
                          id={`cfg-${channel}-mode`}
                          value={ch.mode}
                          onChange={(e) => update('refresh', { ...draft.refresh, [channel]: { ...ch, mode: e.target.value } })}
                        >
                          {Object.entries(REFRESH_MODE_LABEL).map(([v, label]) => (
                            <option key={v} value={v}>
                              {label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="间隔（分钟）" htmlFor={`cfg-${channel}-interval`} hint={`按间隔模式生效，不得小于 ${loaded.options.min_refresh_minutes}。`}>
                        <Input
                          id={`cfg-${channel}-interval`}
                          type="number"
                          min={loaded.options.min_refresh_minutes}
                          step={1}
                          value={ch.interval_minutes}
                          onChange={(e) => update('refresh', { ...draft.refresh, [channel]: { ...ch, interval_minutes: Number(e.target.value) } })}
                        />
                      </Field>
                      <div className="sm:col-span-2">
                        <DailyTimesField
                          id={`cfg-${channel}-times`}
                          label="每日时间点（HH:MM，逗号分隔）"
                          mode={ch.mode}
                          text={isUsb ? usbTimes : batteryTimes}
                          onChange={(text) => {
                            if (isUsb) setUsbTimes(text)
                            else setBatteryTimes(text)
                            update('refresh', { ...draft.refresh, [channel]: { ...ch, daily_times: parseTimes(text) } })
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </ConfigSection>

          {/* ------------------------------------------------ delivery + dnd */}
          <ConfigSection icon={Layers} title="投送与免打扰" subtitle="控制相框何时被唤醒、是否接受投送，以及夜间的免打扰时段。">
            <div className="flex flex-col gap-4">
              <Field label="休眠时唤醒并检查队列的间隔" htmlFor="cfg-sleep-poll" hint="设备休眠时按这个节奏短暂唤醒检查投送与提醒；选「不休眠」会保持长连接，耗电更高。">
                <Select id="cfg-sleep-poll" value={String(draft.delivery.sleep_poll_minutes)} onChange={(e) => update('delivery', { ...draft.delivery, sleep_poll_minutes: Number(e.target.value) })}>
                  {loaded.options.sleep_poll_options.map((m) => (
                    <option key={m} value={m}>
                      {m === 0 ? '不休眠 · 保持长连接' : `${m} 分钟`}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex flex-col gap-1">
                <ToggleRow label="USB 连接时实时投送" description="插线时保持在线，收到投送后立即刷新。" checked={draft.delivery.usb_realtime} onChange={(v) => update('delivery', { ...draft.delivery, usb_realtime: v })} />
                <ToggleRow label="允许 App 投送" description="关闭后下次同步不取走投送队列（播放与定时提醒仍按配置执行）。" checked={draft.delivery.airdrop_enabled} onChange={(v) => update('delivery', { ...draft.delivery, airdrop_enabled: v })} />
                <ToggleRow label="为提醒主动唤醒" description="开启后，到点的定时提醒会纳入下次唤醒计划；关闭时只在原本就该唤醒时执行。" checked={draft.delivery.wake_for_reminders} onChange={(v) => update('delivery', { ...draft.delivery, wake_for_reminders: v })} />
              </div>
              <div className="rounded-[20px] bg-canvas p-3.5">
                <ToggleRow label="启用免打扰" description="时段内不自动刷新、不显示投送（除非允许紧急提醒并命中）。" checked={draft.dnd.enabled} onChange={(v) => update('dnd', { ...draft.dnd, enabled: v })} />
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Field label="开始时间" htmlFor="cfg-dnd-start">
                    <Input id="cfg-dnd-start" type="time" value={draft.dnd.start} onChange={(e) => update('dnd', { ...draft.dnd, start: e.target.value })} disabled={!draft.dnd.enabled} />
                  </Field>
                  <Field label="结束时间" htmlFor="cfg-dnd-end" hint="支持跨夜，例如 22:30 到 07:00。">
                    <Input id="cfg-dnd-end" type="time" value={draft.dnd.end} onChange={(e) => update('dnd', { ...draft.dnd, end: e.target.value })} disabled={!draft.dnd.enabled} />
                  </Field>
                </div>
                <div className="mt-1">
                  <ToggleRow label="免打扰期间允许紧急提醒" description="仅对标记为紧急的提醒生效。" checked={draft.dnd.allow_critical} onChange={(v) => update('dnd', { ...draft.dnd, allow_critical: v })} />
                </div>
              </div>
            </div>
          </ConfigSection>

          {/* ------------------------------------------------ playback */}
          <ConfigSection icon={Sparkles} title="轮播与播放" subtitle="设备按计划刷新时，从已关联相册的照片里选择下一张。来源只接受已关联到本设备的相册。">
            <div className="flex flex-col gap-4">
              <Field label="选片顺序" htmlFor="cfg-order">
                <Select id="cfg-order" value={draft.playback.order} onChange={(e) => update('playback', { ...draft.playback, order: e.target.value })}>
                  {Object.entries(ORDER_LABEL).map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="收藏权重倍数" htmlFor="cfg-fav-boost" hint="收藏照片被抽中的权重倍数，1 表示与普通照片相同。">
                  <Input id="cfg-fav-boost" type="number" min={0} max={10} step={1} value={draft.playback.favorites_boost} onChange={(e) => update('playback', { ...draft.playback, favorites_boost: Number(e.target.value) })} />
                </Field>
                <Field label="避免最近 N 张重复" htmlFor="cfg-no-repeat" hint="近期刚展示过的照片暂时跳过；0 表示不限制。">
                  <Input id="cfg-no-repeat" type="number" min={0} max={20} step={1} value={draft.playback.no_repeat_last} onChange={(e) => update('playback', { ...draft.playback, no_repeat_last: Number(e.target.value) })} />
                </Field>
              </div>
              <ToggleRow label="当天的照片优先" description="带今天拍摄日期的照片会优先入队。" checked={draft.playback.history_today_first} onChange={(v) => update('playback', { ...draft.playback, history_today_first: v })} />

              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[13px] text-ink">选择要轮播的相册</p>
                  <span className="text-[11px] text-quiet">已关联 {linkedAlbums.length} 个 · 按列表顺序播放</span>
                </div>
                {linkedQ.error && !linkedQ.data ? (
                  <p className="rounded-[16px] bg-warn-soft px-3 py-2 text-[12px] text-warn">关联相册读取失败：{errorMessage(linkedQ.error)}</p>
                ) : sources.length === 0 ? (
                  <div className="rounded-[18px] bg-canvas px-3.5 py-3 text-[12px] leading-5 text-muted">
                    还没有轮播来源。{linkedAlbums.length === 0 ? '请到「共享与相册」标签页关联相册；关联后会自动成为轮播来源。' : '从下面选择一个已关联的相册加入来源。'}
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {sources.map((s, idx) => {
                      const album = linkedAlbums.find((a) => a.id === s.album_id) || allAlbums.find((a) => a.id === s.album_id)
                      const moveSource = (delta: number) => {
                        const j = idx + delta
                        if (j < 0 || j >= sources.length) return
                        const next = [...sources]
                        ;[next[idx], next[j]] = [next[j], next[idx]]
                        update('playback', { ...draft.playback, sources: next })
                      }
                      return (
                        <div key={s.album_id} className="flex items-center gap-2 rounded-[18px] bg-canvas px-3 py-2">
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">{album?.name || `相册 ${s.album_id.slice(0, 8)}`}</span>
                            {!linkedIds.has(s.album_id) ? <span className="block text-[11px] text-warn">尚未关联到本设备，请移除后再保存</span> : null}
                          </span>
                          <button
                            type="button"
                            aria-label={`上移 ${album?.name || '相册'}`}
                            disabled={idx === 0}
                            onClick={() => moveSource(-1)}
                            className="flex size-7 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowUp className="size-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`下移 ${album?.name || '相册'}`}
                            disabled={idx === sources.length - 1}
                            onClick={() => moveSource(1)}
                            className="flex size-7 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowDown className="size-3.5" aria-hidden="true" />
                          </button>
                          <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-quiet">
                            权重
                            <Input
                              aria-label={`${album?.name || '相册'} 的权重`}
                              type="number"
                              min={0.1}
                              max={10}
                              step={0.1}
                              value={s.weight ?? 1}
                              onChange={(e) =>
                                update('playback', {
                                  ...draft.playback,
                                  sources: draft.playback.sources.map((x) => (x.album_id === s.album_id ? { ...x, weight: Math.max(0.1, Number(e.target.value) || 1) } : x)),
                                })
                              }
                              className="h-8 w-[64px] px-2 text-[12px]"
                            />
                          </label>
                          <button
                            type="button"
                            aria-label={`从轮播来源移除 ${album?.name || s.album_id}`}
                            onClick={() => update('playback', { ...draft.playback, sources: draft.playback.sources.filter((x) => x.album_id !== s.album_id) })}
                            className="flex size-8 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-danger"
                          >
                            <RotateCcw className="size-3.5 rotate-45" aria-hidden="true" />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
                {availableSources.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {availableSources.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => update('playback', { ...draft.playback, sources: [...draft.playback.sources, { album_id: a.id, weight: 1 }] })}
                        className="inline-flex h-8 items-center gap-1 rounded-full bg-chip px-3 text-[12px] text-muted transition-colors hover:bg-chip-strong hover:text-ink"
                      >
                        + {a.name}
                      </button>
                    ))}
                  </div>
                ) : null}
                <p className="mt-2 text-[11px] leading-4 text-quiet">只能播放已关联的相册；关联 / 取消关联会自动调整来源并生成新的配置版本。顺序模式按此列表和相册内顺序播放；随机模式每张机会均等；加权随机按右侧权重抽取。</p>
              </div>

              {/* Time-of-Day Scenes */}
              <div className="rounded-[22px] bg-canvas p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div>
                    <p className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                      <CalendarClock className="size-4 text-icon" aria-hidden="true" />
                      分时场景（按时间段自动切换模板 / 相册）
                    </p>
                    <p className="mt-0.5 text-[11px] text-quiet">例如工作日早上 07:00–09:30 自动显示「晨间日报」，晚上切换「展厅版画」。</p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const next: PlaybackScene = {
                        id: `scene_${Date.now().toString(36)}`,
                        name: (draft.playback.scenes?.length || 0) === 0 ? '晨间日报' : `场景 ${(draft.playback.scenes?.length || 0) + 1}`,
                        enabled: true,
                        days: [0, 1, 2, 3, 4],
                        start: '07:00',
                        end: '09:30',
                        template: 'info_panel_v1',
                        album_id: null,
                        palette_id: null,
                      }
                      update('playback', { ...draft.playback, scenes: [...(draft.playback.scenes || []), next] })
                    }}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    添加场景
                  </Button>
                </div>

                {!(draft.playback.scenes || []).length ? (
                  <p className="rounded-[18px] bg-surface px-3.5 py-3 text-[12px] text-quiet">未设置分时场景，相框将始终使用上方的默认模板与轮播相册。</p>
                ) : (
                  <div className="space-y-2.5">
                    {(draft.playback.scenes || []).map((sc, idx) => {
                      const patchScene = (patch: Partial<PlaybackScene>) => {
                        const list = [...(draft.playback.scenes || [])]
                        list[idx] = { ...sc, ...patch }
                        update('playback', { ...draft.playback, scenes: list })
                      }
                      const removeScene = () => {
                        const list = (draft.playback.scenes || []).filter((_, i) => i !== idx)
                        update('playback', { ...draft.playback, scenes: list })
                      }
                      const days = Array.isArray(sc.days) ? sc.days : [0, 1, 2, 3, 4, 5, 6]
                      return (
                        <div key={sc.id || idx} className="space-y-2.5 rounded-[20px] bg-surface p-3 shadow-soft">
                          <div className="flex items-center gap-2">
                            <Input
                              value={sc.name}
                              maxLength={40}
                              onChange={(e) => patchScene({ name: e.target.value })}
                              placeholder="场景名称"
                              className="h-9 flex-1 text-[13px]"
                            />
                            <button
                              type="button"
                              onClick={() => patchScene({ enabled: !sc.enabled })}
                              className={cx(
                                'h-8 rounded-full px-3 text-[11px] font-medium transition-colors',
                                sc.enabled ? 'bg-success-soft text-success' : 'bg-chip text-quiet',
                              )}
                            >
                              {sc.enabled ? '已启用' : '已暂停'}
                            </button>
                            <button
                              type="button"
                              aria-label="删除场景"
                              onClick={removeScene}
                              className="flex size-8 items-center justify-center rounded-full text-quiet hover:bg-danger-soft hover:text-danger"
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </button>
                          </div>
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                            <Input type="time" value={sc.start || '07:00'} onChange={(e) => patchScene({ start: e.target.value })} className="h-9 text-[12px]" aria-label="开始时间" />
                            <Input type="time" value={sc.end || '09:30'} onChange={(e) => patchScene({ end: e.target.value })} className="h-9 text-[12px]" aria-label="结束时间" />
                            <Select value={sc.template || ''} onChange={(e) => patchScene({ template: e.target.value || null })} className="h-9 text-[12px]">
                              <option value="">跟随默认模板</option>
                              {templates.map((t) => (
                                <option key={t.id} value={t.id}>
                                  {t.name}
                                </option>
                              ))}
                            </Select>
                            <Select value={sc.album_id || ''} onChange={(e) => patchScene({ album_id: e.target.value || null })} className="h-9 text-[12px]">
                              <option value="">全部关联相册</option>
                              {linkedAlbums.map((a) => (
                                <option key={a.id} value={a.id}>
                                  {a.name}
                                </option>
                              ))}
                            </Select>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="mr-1 text-[11px] text-quiet">生效星期</span>
                            {WEEKDAY_SHORT.map((lbl, d) => {
                              const on = days.includes(d)
                              return (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() => {
                                    const nextDays = on ? days.filter((x) => x !== d) : [...days, d].sort()
                                    if (nextDays.length > 0) patchScene({ days: nextDays })
                                  }}
                                  className={cx(
                                    'flex size-7 items-center justify-center rounded-full text-[11px] font-medium transition-colors',
                                    on ? 'bg-ink text-white' : 'bg-chip text-quiet hover:text-ink',
                                  )}
                                >
                                  {lbl}
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Content Sources binding (RSS / Quotes) */}
              <div className="rounded-[22px] bg-canvas p-3.5">
                <p className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                  <Rss className="size-4 text-icon" aria-hidden="true" />
                  绑定内容源（晨间日报 / 今日便签）
                </p>
                <p className="mt-0.5 text-[11px] text-quiet">选择已启用的语录或 RSS 订阅源，相框刷新日报或便签时会自动摘录最新内容。</p>
                {contentSources.length === 0 ? (
                  <p className="mt-2 rounded-[16px] bg-surface px-3 py-2.5 text-[12px] text-quiet">还没有启用的内容源，可在「账户与设置 → 开发者与内容源」添加 RSS 或每日语录。</p>
                ) : (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {contentSources.map((src) => {
                      const ids = draft.content?.source_ids || []
                      const selected = ids.includes(src.id)
                      return (
                        <button
                          key={src.id}
                          type="button"
                          onClick={() => {
                            const next = selected ? ids.filter((x) => x !== src.id) : [...ids, src.id]
                            update('content', { ...(draft.content || { source_ids: [] }), source_ids: next })
                          }}
                          className={cx(
                            'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors',
                            selected ? 'bg-ink text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                          )}
                        >
                          {selected ? <Check className="size-3" aria-hidden="true" /> : null}
                          {src.name}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          </ConfigSection>

          {/* ------------------------------------------------ buttons + offline */}
          <ConfigSection icon={Music2} title="实体按键与离线" subtitle="KEY / BOOT 键的短按、双击与长按动作；离线时循环播放缓存画面。">
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3">
                {BUTTONS.map((b) => {
                  const mapping = draft.buttons?.[b.id] || { short: 'nothing', double: 'nothing', long: 'nothing' }
                  return (
                    <div key={b.id} className="rounded-[20px] bg-canvas p-3.5">
                      <div className="mb-2 flex items-baseline justify-between gap-2">
                        <h3 className="text-[13px] font-medium text-ink">{b.name}</h3>
                        <span className="text-[11px] text-quiet">{b.desc}</span>
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        {GESTURES.map((g) => {
                          const lockedKeyLong = b.id === 'KEY' && g.id === 'long'
                          const actions = b.id === 'BOOT' && g.id === 'long' ? buttonActions.filter((a) => a !== 'start_provisioning') : buttonActions
                          const options = lockedKeyLong ? Array.from(new Set([...actions, 'start_provisioning'])) : actions
                          return (
                            <Field key={g.id} label={g.label} htmlFor={`cfg-btn-${b.id}-${g.id}`}>
                              <Select
                                id={`cfg-btn-${b.id}-${g.id}`}
                                value={mapping[g.id]}
                                disabled={lockedKeyLong}
                                onChange={(e) => update('buttons', { ...draft.buttons, [b.id]: { ...mapping, [g.id]: e.target.value } })}
                                className="h-9 text-[12px]"
                              >
                                {options.map((a) => (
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
                <p className="text-[11px] leading-4 text-quiet">KEY 长按固定为「进入配网」，保证随时可以重新配网；BOOT 长按不允许映射为该动作。</p>
              </div>
              <div className="rounded-[20px] bg-canvas p-3.5">
                <ToggleRow label="允许离线轮播缓存" description="联网时缓存最近的画面，断网或离线时仍可轮播。" checked={draft.offline.enabled} onChange={(v) => update('offline', { ...draft.offline, enabled: v })} />
                <div className="mt-2">
                  <Field label="最多缓存画面数" htmlFor="cfg-cache-count" hint={`范围 1–${loaded.options.cache_max} 张；离线时循环播放缓存画面。`}>
                    <Input
                      id="cfg-cache-count"
                      type="number"
                      min={1}
                      max={loaded.options.cache_max}
                      step={1}
                      value={draft.offline.cache_count}
                      onChange={(e) => update('offline', { ...draft.offline, cache_count: Number(e.target.value) })}
                      disabled={!draft.offline.enabled}
                    />
                  </Field>
                </div>
              </div>
            </div>
          </ConfigSection>

          {/* ------------------------------------------------ audio + ai */}
          <ConfigSection icon={Volume2} title="声音与 AI" subtitle="扬声器、麦克风与语音提示；AI 能力由 AI 服务和固件决定，未配置时可保持关闭。">
            <div className="flex flex-col gap-3">
              <ToggleRow label="启用扬声器" checked={draft.audio.speaker_enabled} onChange={(v) => update('audio', { ...draft.audio, speaker_enabled: v })} />
              <ToggleRow label="启用麦克风" description="用于录音留言与语音交互；关闭后无法在设备上录音。" checked={draft.audio.mic_enabled} onChange={(v) => update('audio', { ...draft.audio, mic_enabled: v })} />
              <div>
                <RangeRow id="cfg-volume" label="扬声器音量" value={draft.audio.volume} min={0} max={100} step={1} onChange={(v) => update('audio', { ...draft.audio, volume: Math.round(v) })} format={(v) => `${v}`} />
              </div>
              <ToggleRow label="操作提示音" checked={draft.audio.prompt_tone} onChange={(v) => update('audio', { ...draft.audio, prompt_tone: v })} />
              <ToggleRow label="自动播放照片语音" description="展示带语音的照片时，自动播放随附语音。" checked={draft.audio.auto_play_photo_voice} onChange={(v) => update('audio', { ...draft.audio, auto_play_photo_voice: v })} />
              <div className="mt-1 rounded-[20px] bg-canvas p-3.5">
                <ToggleRow label="平台草稿：启用 AI 语音能力" description="仅保存为平台草稿，不控制已内置的原生小智。原生语音由相框固件与设备内原有小智服务配置决定。" checked={draft.ai.enabled} onChange={(v) => update('ai', { ...draft.ai, enabled: v })} />
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
                  <dt className="text-quiet">唤醒方式</dt>
                  <dd className="text-right text-muted">{draft.ai.wake_mode || '未设置'}</dd>
                  <dt className="text-quiet">语音角色</dt>
                  <dd className="text-right text-muted">{draft.ai.voice || '默认'}</dd>
                  <dt className="text-quiet">语速</dt>
                  <dd className="tabular text-right text-muted">{draft.ai.speech_rate ?? 1}</dd>
                  <dt className="text-quiet">外部智能体</dt>
                  <dd className="truncate text-right text-muted">{draft.ai.agent_ref || '未绑定'}</dd>
                </dl>
                <p className="mt-2 text-[11px] leading-4 text-quiet">以上是平台草稿记录，不会下发为原生语音配置。原生小智使用设备里已有小智服务凭据，当前唤醒词为“你好小智”；音色或智能体请在原小智服务侧调整。</p>
              </div>
            </div>
          </ConfigSection>
        </div>

        {/* ------------------------------------------------ revisions */}
        <ConfigSection icon={History} title="配置版本记录" subtitle="每次保存都会生成一个新版本。可以把历史版本载入为草稿，确认后再保存；载入本身不会改动设备。" className="mt-4">
          {revQ.loading && !revQ.data ? (
            <div className="flex flex-col gap-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="skeleton h-14 rounded-[18px]" />
              ))}
            </div>
          ) : revQ.error && !revQ.data ? (
            <ErrorState compact error={revQ.error} onRetry={revQ.reload} title="版本记录没有加载出来" />
          ) : revisions.length === 0 ? (
            <p className="rounded-[18px] bg-canvas px-4 py-4 text-[13px] text-muted">还没有历史版本。第一次保存配置后会在这里留下版本记录。</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {revisions.slice(0, 10).map((rev) => {
                const isCurrent = rev.version === loaded.version
                return (
                  <div key={rev.id} className="flex flex-wrap items-center gap-2 rounded-[18px] bg-canvas px-3 py-2.5">
                    <span className="inline-flex h-7 min-w-[44px] items-center justify-center rounded-full bg-surface px-2.5 text-[12px] font-medium text-ink shadow-soft">v{rev.version}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12px] text-muted">
                        {rev.settings?.display?.template || '未知模板'} · {DITHER_LABEL[rev.settings?.display?.dither || ''] || rev.settings?.display?.dither || '—'}
                        {isCurrent ? <span className="ml-1.5 rounded-full bg-primary/45 px-1.5 py-0.5 text-[10px] text-[#0c3c60]">当前</span> : null}
                      </p>
                      <p className="mt-0.5 text-[11px] text-quiet">
                        {fmtDateTime(rev.created_at)}
                        {rev.updated_by_user_id ? ` · 修改者 ${rev.updated_by_user_id.slice(0, 8)}` : ' · 系统'}
                      </p>
                    </div>
                    <Button variant="secondary" size="sm" onClick={() => loadRevision(rev)} disabled={isCurrent || saving}>
                      {isCurrent ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      {isCurrent ? '当前版本' : '载入为草稿'}
                    </Button>
                  </div>
                )
              })}
              {revisions.length > 10 ? <p className="mt-1 text-[11px] text-quiet">仅显示最近 10 个版本（共 {revisions.length} 个）。</p> : null}
            </div>
          )}
          {revQ.error && revQ.data ? <p className="mt-2 text-[12px] text-warn">刷新版本记录失败：{errorMessage(revQ.error)}</p> : null}
        </ConfigSection>
      </fieldset>

      {dirty && canManage ? (
        <div className="floating-bar sticky bottom-4 z-20 flex items-center justify-between gap-3 self-end rounded-full bg-ink/92 px-4 py-2.5 text-white shadow-lift backdrop-blur md:px-5">
          <span className="flex items-center gap-1.5 text-[12px]">
            <AlertTriangle className="size-3.5 text-[#ffd27a]" aria-hidden="true" />
            有未保存的配置修改
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={resetDraft} disabled={saving} className="rounded-full px-3 py-1.5 text-[12px] text-white/80 hover:bg-white/10 hover:text-white">
              放弃
            </button>
            <Button variant="primary" size="sm" onClick={() => void save()} loading={saving}>
              <Save className="size-3.5" aria-hidden="true" />
              保存配置
            </Button>
          </div>
        </div>
      ) : null}

      {/* preview modal */}
      <Modal
        open={!!preview}
        onClose={() => setPreview(null)}
        title="配置草稿预览"
        description="使用当前编辑中的草稿在服务端渲染 800×480 的 E6 预览；还没有保存，也不会影响设备。"
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPreview(null)}>
              关闭
            </Button>
            <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty || !canManage}>
              <Save className="size-4" aria-hidden="true" />
              保存这份草稿
            </Button>
          </>
        }
      >
        {preview ? (
          <div className="flex flex-col gap-4">
            <div className="overflow-hidden rounded-[24px] bg-[#d8d3cb] p-2">
              <img
                src={preview.preview_data_url}
                alt="配置草稿的 E6 预览"
                className={cx(
                  'mx-auto rounded-[16px] object-contain',
                  preview.orientation_deg === 90 || preview.orientation_deg === 270 ? 'aspect-[3/5] max-h-[480px]' : 'aspect-[5/3] w-full',
                )}
              />
            </div>
            <div className="grid gap-2 rounded-[20px] bg-canvas px-4 py-3 text-[12px] text-muted sm:grid-cols-2">
              <p>模板：<span className="text-ink">{templates.find((t) => t.id === preview.template)?.name || preview.template}</span></p>
              <p>抖动：<span className="text-ink">{DITHER_LABEL[preview.dither] || preview.dither}</span></p>
              <p>方向：<span className="tabular text-ink">{preview.orientation_deg}°</span></p>
              <p>帧大小：<span className="tabular text-ink">{fmtBytes(preview.byte_size)}</span></p>
              <p className="sm:col-span-2">SHA-256：<span className="font-mono text-[11px] break-all text-ink">{preview.sha256}</span></p>
              {typeof preview.settings_version_base === 'number' ? (
                <p className="sm:col-span-2 text-quiet">
                  草稿基于配置 v{preview.settings_version_base}；预览素材：{preview.asset_id ? `${preview.asset_id.slice(0, 8)}…` : '纯文字便签模式'}
                </p>
              ) : null}
            </div>
            <InlineNotice tone="info">预览会优先使用设备当前画面；没有当前画面时使用最新一张可用照片。它只验证「画面效果」，不代表设备已经应用了这份配置。</InlineNotice>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
