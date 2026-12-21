import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Info, RefreshCw, RotateCcw, Save, Settings2 } from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, SectionHeader, Select, ToggleRow } from '../ui'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { fmtBytes } from '../../lib/format'
import { useAsync } from '../../lib/hooks'

interface SettingsResponse {
  settings: Record<string, unknown>
  defaults: Record<string, unknown>
}

const GIB = 1024 * 1024 * 1024
const GB_KEYS = ['default_user_quota_bytes', 'storage_soft_limit_bytes', 'storage_safety_margin_bytes'] as const
const INT_KEYS = ['offline_cache_max_items', 'offline_cache_default_items', 'min_refresh_minutes', 'default_battery_refresh_minutes', 'default_usb_refresh_minutes', 'auto_compress_max_edge', 'jpeg_quality', 'firmware_min_battery_percent_default'] as const
const BOOL_KEYS = ['auto_compress_default', 'weather_enabled', 'dnd_allow_critical_default'] as const
const POLL_OPTIONS = [0, 15, 30, 60, 120, 240, 360]

type Draft = Record<string, string>

function toGb(bytes: unknown): string {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  const gb = n / GIB
  return String(Math.round(gb * 100) / 100)
}
function initDraft(s: Record<string, unknown>): Draft {
  const d: Draft = {}
  for (const k of GB_KEYS) d[k] = toGb(s[k])
  for (const k of INT_KEYS) d[k] = String(typeof s[k] === 'number' ? s[k] : 0)
  for (const k of BOOL_KEYS) d[k] = String(!!s[k])
  d.registration_mode = String(s.registration_mode || 'invite')
  d.sleep_poll_minutes = String(typeof s.sleep_poll_minutes === 'number' ? s.sleep_poll_minutes : 30)
  return d
}

export function AdminSettings() {
  const toast = useToast()
  const q = useAsync((signal) => api.get<SettingsResponse>('/admin/settings', { signal }), 'admin-settings')
  const [draft, setDraft] = useState<Draft>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const settings = q.data?.settings
  const defaults = q.data?.defaults
  const initial = useMemo(() => (settings ? initDraft(settings) : {}), [settings])

  useEffect(() => {
    if (settings) {
      setDraft(initDraft(settings))
      setError(null)
    }
  }, [settings])

  const dirty = useMemo(() => Object.keys(initial).some((k) => draft[k] !== initial[k]), [draft, initial])

  function set(k: string, v: string) {
    setDraft((prev) => ({ ...prev, [k]: v }))
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving || !settings) return
    if (draft.min_refresh_minutes && Number(draft.min_refresh_minutes) < 15) {
      setError('最小刷新间隔不能低于 15 分钟。')
      return
    }
    const patch: Record<string, unknown> = {}
    const nextGb: Record<string, number> = {}
    for (const k of GB_KEYS) {
      if (draft[k] !== initial[k]) {
        const gb = Number(draft[k])
        if (!Number.isFinite(gb) || gb < 0) {
          setError('存储配额与软上限必须为不小于 0 的数字（GB）。')
          return
        }
        nextGb[k] = Math.round(gb * GIB)
        patch[k] = nextGb[k]
      } else {
        nextGb[k] = Math.round(Number(draft[k]) * GIB)
      }
    }
    const soft = nextGb.storage_soft_limit_bytes
    const margin = nextGb.storage_safety_margin_bytes
    if (margin >= soft) {
      setError('安全余量必须小于存储软上限。请调整「存储软上限」或「安全余量」。')
      return
    }
    for (const k of INT_KEYS) {
      if (draft[k] !== initial[k]) {
        const n = Number(draft[k])
        if (!Number.isInteger(n)) {
          setError(`「${k}」必须为整数。`)
          return
        }
        patch[k] = n
      }
    }
    if ('min_refresh_minutes' in patch && (patch.min_refresh_minutes as number) < 15) {
      setError('最小刷新间隔 cannot be below 15 minutes.')
      return
    }
    if ('offline_cache_max_items' in patch || 'offline_cache_default_items' in patch) {
      const mx = patch.offline_cache_max_items ?? settings.offline_cache_max_items
      const dflt = patch.offline_cache_default_items ?? settings.offline_cache_default_items
      if (typeof mx !== 'number' || typeof dflt !== 'number' || !(1 <= dflt && dflt <= mx && mx <= 20)) {
        setError('离线缓存数量需满足 1 ≤ 默认数量 ≤ 最大数量 ≤ 20。')
        return
      }
    }
    if ('auto_compress_max_edge' in patch && !(512 <= (patch.auto_compress_max_edge as number) && (patch.auto_compress_max_edge as number) <= 8192)) {
      setError('自动压缩最长边需在 512–8192 像素之间。')
      return
    }
    if ('jpeg_quality' in patch && !(40 <= (patch.jpeg_quality as number) && (patch.jpeg_quality as number) <= 95)) {
      setError('JPEG 质量需在 40–95 之间。')
      return
    }
    if ('firmware_min_battery_percent_default' in patch) {
      const v = patch.firmware_min_battery_percent_default as number
      if (v < 0 || v > 100) {
        setError('OTA 默认最低电量需在 0–100 之间。')
        return
      }
    }
    for (const k of BOOL_KEYS) {
      if (draft[k] !== initial[k]) patch[k] = draft[k] === 'true'
    }
    if (draft.registration_mode !== initial.registration_mode) patch.registration_mode = draft.registration_mode
    if (draft.sleep_poll_minutes !== initial.sleep_poll_minutes) patch.sleep_poll_minutes = Number(draft.sleep_poll_minutes)
    if (Object.keys(patch).length === 0) {
      toast.info('没有需要保存的修改', '你还没有改动任何设置。')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await api.patch<{ settings: Record<string, unknown>; saved: boolean }>('/admin/settings', { settings: patch })
      toast.success('系统设置已保存', `已更新 ${Object.keys(patch).length} 项设置；新请求会立即按新值校验。`)
      q.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  function resetDraft() {
    if (settings) {
      setDraft(initDraft(settings))
      setError(null)
    }
  }

  if (q.loading && !q.data) {
    return (
      <div className="flex flex-col gap-4">
        <div className="skeleton h-[360px] rounded-card-lg" />
        <div className="skeleton h-[260px] rounded-card-lg" />
      </div>
    )
  }
  if (q.error && !q.data) {
    return (
      <div className="rounded-card-lg bg-surface p-5 shadow-soft">
        <ErrorState error={q.error} onRetry={q.reload} title="系统设置没有加载出来" />
      </div>
    )
  }
  if (!settings) return null

  const poll = draft.sleep_poll_minutes ?? String(settings.sleep_poll_minutes ?? 30)
  const pollList = POLL_OPTIONS.includes(Number(poll)) ? POLL_OPTIONS : [...POLL_OPTIONS, Number(poll)].sort((a, b) => a - b)
  const limits = (settings.limits || {}) as Record<string, number>
  const retention = (settings.retention || {}) as Record<string, number>
  const weather = (settings.default_weather_location || {}) as Record<string, unknown>
  const voicePrompt = typeof settings.voice_prompt === 'string' ? settings.voice_prompt : ''

  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <Settings2 className="size-4.5 text-icon" aria-hidden="true" />
              系统设置
            </span>
          }
          subtitle="这些设置是平台级默认值与硬性约束，会影响新用户、新设备、上传校验与 OTA。页面只提交你实际修改过的字段；后端会再次做完整校验（422 时不会部分保存）。"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={q.reload} loading={q.loading && !!q.data} disabled={saving}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                重新读取
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={resetDraft} disabled={!dirty || saving}>
                <RotateCcw className="size-3.5" aria-hidden="true" />
                撤销未保存修改
              </Button>
            </div>
          }
        />

        {error ? (
          <div className="mt-4">
            <InlineNotice tone="danger" title="设置没有保存">
              {error}
            </InlineNotice>
          </div>
        ) : null}
        {q.error && q.data ? (
          <div className="mt-4">
            <InlineNotice tone="warn" title="重新读取设置失败">{errorMessage(q.error)} 下面显示的是上次成功读取的值。</InlineNotice>
          </div>
        ) : null}

        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <Field label="注册模式" htmlFor="set-reg-mode" hint="invite = 必须邀请码；open = 任何人可注册；closed = 关闭注册（已有账号仍可登录）。">
            <Select id="set-reg-mode" value={draft.registration_mode || 'invite'} onChange={(e) => set('registration_mode', e.target.value)}>
              <option value="invite">invite · 仅邀请码注册</option>
              <option value="open">open · 开放注册</option>
              <option value="closed">closed · 关闭注册</option>
            </Select>
          </Field>
          <Field label="默认用户配额（GB）" htmlFor="set-quota" hint={`当前 ${fmtBytes(Number(settings.default_user_quota_bytes) || 0)}；默认值 ${fmtBytes(Number(defaults?.default_user_quota_bytes) || 0)}。用户可通过管理员单独覆盖。`}>
            <Input id="set-quota" type="number" min={0} step={0.1} value={draft.default_user_quota_bytes ?? ''} onChange={(e) => set('default_user_quota_bytes', e.target.value)} inputMode="decimal" />
          </Field>
          <Field label="存储软上限（GB）" htmlFor="set-soft" hint={`当前 ${fmtBytes(Number(settings.storage_soft_limit_bytes) || 0)}。超过软上限后新上传会被拒绝；默认值 ${fmtBytes(Number(defaults?.storage_soft_limit_bytes) || 0)}。`}>
            <Input id="set-soft" type="number" min={0} step={0.1} value={draft.storage_soft_limit_bytes ?? ''} onChange={(e) => set('storage_soft_limit_bytes', e.target.value)} inputMode="decimal" />
          </Field>
          <Field label="存储安全余量（GB）" htmlFor="set-margin" hint={`当前 ${fmtBytes(Number(settings.storage_safety_margin_bytes) || 0)}。必须小于存储软上限；用于给处理中预留与突发写入留出空间。`}>
            <Input id="set-margin" type="number" min={0} step={0.1} value={draft.storage_safety_margin_bytes ?? ''} onChange={(e) => set('storage_safety_margin_bytes', e.target.value)} inputMode="decimal" />
          </Field>
        </div>
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader title="离线缓存与刷新" subtitle="设备的离线缓存上限、刷新频率下限与默认刷新计划。这些值会影响新设备的默认配置；已配置设备可在设备配置页单独覆盖。" />
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <Field label="离线缓存最大条目" htmlFor="set-cache-max" hint="1–20，默认值来自平台默认。设备最多保留多少张离线缓存图片。">
            <Input id="set-cache-max" type="number" min={1} max={20} step={1} value={draft.offline_cache_max_items ?? ''} onChange={(e) => set('offline_cache_max_items', e.target.value)} />
          </Field>
          <Field label="离线缓存默认条目" htmlFor="set-cache-default" hint="1–20，必须不大于最大条目数。">
            <Input id="set-cache-default" type="number" min={1} max={20} step={1} value={draft.offline_cache_default_items ?? ''} onChange={(e) => set('offline_cache_default_items', e.target.value)} />
          </Field>
          <Field label="最小刷新间隔（分钟）" htmlFor="set-min-refresh" hint="不得低于 15 分钟；用于防止设备过于频繁刷新缩短续航。">
            <Input id="set-min-refresh" type="number" min={15} step={1} value={draft.min_refresh_minutes ?? ''} onChange={(e) => set('min_refresh_minutes', e.target.value)} />
          </Field>
          <Field label="休眠轮询间隔（分钟）" htmlFor="set-poll" hint="设备休眠时多久醒来检查一次队列。0 表示不休眠轮询；可选 0 / 15 / 30 / 60 / 120 / 240 / 360。">
            <Select id="set-poll" value={poll} onChange={(e) => set('sleep_poll_minutes', e.target.value)}>
              {pollList.map((m) => (
                <option key={m} value={String(m)}>
                  {m === 0 ? '0 · 不休眠轮询' : `${m} 分钟`}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="电池模式默认刷新间隔（分钟）" htmlFor="set-battery-refresh" hint="默认值来自服务端；不能小于最小刷新间隔。">
            <Input id="set-battery-refresh" type="number" min={15} step={1} value={draft.default_battery_refresh_minutes ?? ''} onChange={(e) => set('default_battery_refresh_minutes', e.target.value)} />
          </Field>
          <Field label="USB 模式默认刷新间隔（分钟）" htmlFor="set-usb-refresh" hint="默认值来自服务端；不能小于最小刷新间隔。">
            <Input id="set-usb-refresh" type="number" min={15} step={1} value={draft.default_usb_refresh_minutes ?? ''} onChange={(e) => set('default_usb_refresh_minutes', e.target.value)} />
          </Field>
        </div>
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader title="图像压缩与 OTA 默认值" subtitle="自动压缩用户上传图片时的最长边与 JPEG 质量；以及新设备 / OTA 的默认最低电量门槛。" />
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <div className="rounded-[20px] bg-canvas p-3.5 md:col-span-2">
            <ToggleRow label="默认开启自动压缩" description="新上传的图片默认压缩到设备友好的尺寸，节省流量与存储。用户上传时仍可单独关闭。" checked={draft.auto_compress_default === 'true'} onChange={(v) => set('auto_compress_default', String(v))} />
          </div>
          <Field label="自动压缩最长边（像素）" htmlFor="set-edge" hint="512–8192；超过该尺寸的图片在压缩时等比缩小到最长边不超过此值。">
            <Input id="set-edge" type="number" min={512} max={8192} step={1} value={draft.auto_compress_max_edge ?? ''} onChange={(e) => set('auto_compress_max_edge', e.target.value)} />
          </Field>
          <Field label="JPEG 质量" htmlFor="set-jpeg" hint="40–95；越高越清晰、文件越大。默认值来自服务端。">
            <Input id="set-jpeg" type="number" min={40} max={95} step={1} value={draft.jpeg_quality ?? ''} onChange={(e) => set('jpeg_quality', e.target.value)} />
          </Field>
          <Field label="OTA 默认最低电量（%）" htmlFor="set-ota-battery" hint="0–100。新固件的默认最低电量；管理员在发布固件时可以针对版本单独覆盖。">
            <Input id="set-ota-battery" type="number" min={0} max={100} step={1} value={draft.firmware_min_battery_percent_default ?? ''} onChange={(e) => set('firmware_min_battery_percent_default', e.target.value)} />
          </Field>
          <div className="rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="天气总开关" description="关闭后，设备与网页端的天气组件会隐藏，避免向天气服务发起请求。" checked={draft.weather_enabled === 'true'} onChange={(v) => set('weather_enabled', String(v))} />
          </div>
          <div className="rounded-[20px] bg-canvas p-3.5 md:col-span-2">
            <ToggleRow label="勿扰模式下仍允许紧急提醒" description="新设备的默认值：开启后，标记为紧急的提醒（critical）可以穿透勿扰时段。用户可在设备配置里覆盖。" checked={draft.dnd_allow_critical_default === 'true'} onChange={(v) => set('dnd_allow_critical_default', String(v))} />
          </div>
        </div>
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader title="高级设置（只读展示）" subtitle="以下嵌套设置在本页以只读方式展示，避免误改复杂结构。如需调整请联系后端/运维通过受支持的接口修改；保存上面的表单不会改动这些值。" />
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <div className="rounded-[20px] bg-canvas p-4">
            <p className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
              上传限制 <Badge tone="neutral">limits</Badge>
            </p>
            <ul className="mt-2 flex flex-col gap-1 text-[12px] text-muted">
              <li>图片上限：{fmtBytes(Number(limits.image_bytes) || 0)}</li>
              <li>音频上限：{fmtBytes(Number(limits.audio_bytes) || 0)}</li>
              <li>语音时长上限：{limits.voice_seconds ?? '—'} 秒</li>
            </ul>
          </div>
          <div className="rounded-[20px] bg-canvas p-4">
            <p className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
              默认天气位置 <Badge tone="neutral">default_weather_location</Badge>
            </p>
            <ul className="mt-2 flex flex-col gap-1 text-[12px] text-muted">
              <li>城市：{String(weather.name ?? '—')}</li>
              <li>
                纬度 {String(weather.latitude ?? '—')} · 经度 {String(weather.longitude ?? '—')}
              </li>
              <li>时区：{String(weather.timezone ?? '—')}</li>
            </ul>
          </div>
          <div className="rounded-[20px] bg-canvas p-4 md:col-span-2">
            <p className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
              数据保留天数 <Badge tone="neutral">retention</Badge>
            </p>
            <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] text-muted sm:grid-cols-3">
              {Object.entries(retention).map(([k, v]) => (
                <span key={k}>
                  {k}：{String(v)} 天
                </span>
              ))}
            </div>
          </div>
          {voicePrompt ? (
            <div className="rounded-[20px] bg-canvas p-4 md:col-span-2">
              <p className="text-[12px] font-medium text-ink">默认语音提示文案（voice_prompt）</p>
              <p className="mt-1 text-[12px] leading-5 whitespace-pre-wrap text-muted">{voicePrompt}</p>
            </div>
          ) : null}
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-4 text-quiet">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          设置读取自 GET /admin/settings，保存通过 PATCH /admin/settings 仅提交变更字段（settings 对象）；服务端会校验全部约束并在失败时返回 422，不改动任何设置。未知字段会被拒绝。
        </p>
      </section>

      <div className="sticky bottom-[86px] z-10 flex flex-wrap items-center justify-between gap-3 rounded-card bg-surface/95 px-4 py-3 shadow-float backdrop-blur md:bottom-4">
        <p className="text-[12px] text-muted">
          {dirty ? (
            <>
              <span className="mr-1 inline-block size-2 animate-pulse rounded-full bg-warn" aria-hidden="true" />
              有未保存的修改。保存后立即生效，并写入审计日志（admin.settings.update）。
            </>
          ) : (
            '当前显示的是服务端已保存的设置。'
          )}
        </p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={resetDraft} disabled={!dirty || saving}>
            撤销修改
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!dirty}>
            <Save className="size-4" aria-hidden="true" />
            保存设置
          </Button>
        </div>
      </div>
    </form>
  )
}
