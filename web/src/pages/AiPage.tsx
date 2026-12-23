import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Bot, Mic, QrCode, RotateCcw, Save, Volume2, Wifi, WifiOff } from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, Field, InlineNotice, Input, PageHeader, Select, Switch, Textarea, ToggleRow } from '../components/ui'
import { useToast } from '../context/ToastContext'
import { api, ApiError, errorMessage } from '../lib/api'
import { cx } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { DeviceConfigResponse, DeviceSummary } from '../lib/types'

interface XiaozhiDraft {
  enabled: boolean
  wake_mode: 'button_only' | 'wake_word' | 'always'
  xiaozhi_ws_url: string
  agent_ref: string
  voice: string
  speech_rate: number
  wake_word: string
  persona: string
  speaker_enabled: boolean
  mic_enabled: boolean
  volume: number
}

const WAKE_MODES: Array<{ id: XiaozhiDraft['wake_mode']; label: string }> = [
  { id: 'button_only', label: '按键唤醒' },
  { id: 'wake_word', label: '语音唤醒词' },
  { id: 'always', label: '持续监听' },
]

function extractDraft(cfg: DeviceConfigResponse): XiaozhiDraft {
  const ai = cfg.settings.ai || {
    enabled: false,
    wake_mode: 'button_only',
    xiaozhi_ws_url: '',
    agent_ref: '',
    voice: '',
    speech_rate: 1.0,
    wake_word: '小智',
    persona: '',
  }
  const audio = cfg.settings.audio || { speaker_enabled: true, mic_enabled: true, volume: 55 }
  const mode = ai.wake_mode === 'wake_word' || ai.wake_mode === 'always' ? ai.wake_mode : 'button_only'
  return {
    enabled: !!ai.enabled,
    wake_mode: mode,
    xiaozhi_ws_url: ai.xiaozhi_ws_url || '',
    agent_ref: ai.agent_ref || '',
    voice: ai.voice || '',
    speech_rate: typeof ai.speech_rate === 'number' && Number.isFinite(ai.speech_rate) ? ai.speech_rate : 1.0,
    wake_word: ai.wake_word || '小智',
    persona: ai.persona || '',
    speaker_enabled: audio.speaker_enabled ?? true,
    mic_enabled: audio.mic_enabled ?? true,
    volume: typeof audio.volume === 'number' ? audio.volume : 55,
  }
}

export default function AiPage() {
  useDocumentTitle('小智')
  const toast = useToast()
  const [searchParams, setSearchParams] = useSearchParams()

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'xiaozhi-devices')
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  const requestedDevice = searchParams.get('device') || ''
  const selectedId = useMemo(() => {
    if (requestedDevice && devices.some((d) => d.id === requestedDevice)) return requestedDevice
    return devices.find((d) => d.online)?.id || devices.find((d) => d.is_owner)?.id || devices[0]?.id || ''
  }, [requestedDevice, devices])
  const selectedDevice = devices.find((d) => d.id === selectedId) || null
  const canManage = selectedDevice ? selectedDevice.role === 'owner' || selectedDevice.role === 'manager' : false

  const cfgQ = useAsync(
    (signal) => api.get<DeviceConfigResponse>(`/devices/${selectedId}/config`, { signal }),
    `xiaozhi-cfg-${selectedId}`,
    { enabled: !!selectedId },
  )

  const [baseDraft, setBaseDraft] = useState<XiaozhiDraft | null>(null)
  const [draft, setDraft] = useState<XiaozhiDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!cfgQ.data) return
    const next = extractDraft(cfgQ.data)
    setBaseDraft(next)
    setDraft(next)
    setError(null)
  }, [cfgQ.data])

  const dirty = !!draft && !!baseDraft && JSON.stringify(draft) !== JSON.stringify(baseDraft)

  function selectDevice(id: string) {
    const next = new URLSearchParams(searchParams)
    next.set('device', id)
    setSearchParams(next, { replace: true })
  }

  async function save() {
    if (!selectedId || !draft || !cfgQ.data || !canManage || saving) return
    const url = draft.xiaozhi_ws_url.trim()
    if (url && !/^(wss?|https?):\/\//i.test(url)) {
      setError('服务地址需以 wss://、ws:// 或 https:// 开头')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${selectedId}/config`, {
        expected_version: cfgQ.data.version,
        settings: {
          ai: {
            enabled: draft.enabled,
            wake_mode: draft.wake_mode,
            xiaozhi_ws_url: url,
            agent_ref: draft.agent_ref.trim(),
            voice: draft.voice.trim(),
            speech_rate: draft.speech_rate,
            wake_word: draft.wake_word.trim(),
            persona: draft.persona.trim(),
          },
          audio: {
            speaker_enabled: draft.speaker_enabled,
            mic_enabled: draft.mic_enabled,
            volume: draft.volume,
          },
        },
      })
      const synced = extractDraft(res)
      setBaseDraft(synced)
      setDraft(synced)
      cfgQ.reload()
      devicesQ.reload()
      toast.info('小智偏好草稿已保存', '这些偏好不会下发或更改原生小智语音；实际服务凭据和唤醒词仍由设备内已有配置与固件决定。')
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFIG_VERSION_CONFLICT') {
        setError('配置已被更新，请刷新后重试')
        cfgQ.reload()
      } else {
        setError(errorMessage(err))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto flex max-w-[720px] flex-col gap-6">
      <PageHeader
        title="小智"
        actions={
          devices.length > 1 ? (
            <Select
              aria-label="选择设备"
              value={selectedId}
              onChange={(e) => selectDevice(e.target.value)}
              className="h-10 min-w-[160px] text-[13px]"
              wrapperClassName="w-auto"
            >
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          ) : undefined
        }
      />

      {devicesQ.loading && !devicesQ.data ? (
        <div className="skeleton h-[360px] rounded-[24px] squircle" />
      ) : devicesQ.error && !devicesQ.data ? (
        <ErrorState error={devicesQ.error} onRetry={devicesQ.reload} title="设备加载失败" />
      ) : !selectedDevice ? (
        <EmptyState
          icon={Bot}
          title="还没有可配置的相框"
          action={
            <Link
              to="/pair"
              className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black hover:bg-primary-deep"
            >
              <QrCode className="size-4" aria-hidden="true" />
              配对设备
            </Link>
          }
        />
      ) : cfgQ.loading && !draft ? (
        <div className="skeleton h-[380px] rounded-[24px] squircle" />
      ) : cfgQ.error && !draft ? (
        <ErrorState error={cfgQ.error} onRetry={cfgQ.reload} title="配置加载失败" />
      ) : draft ? (
        <div className="flex flex-col gap-4">
          {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
          <InlineNotice tone="info" title="原生小智语音由相框固件提供，不由此页草稿控制">
            已运行原生语音固件的相框会直接复用设备里原有小智服务配置：说“你好小智”即可本地唤醒、连接小智服务并得到语音回答，相册与同步继续照常工作；尚未升级到该固件的相框不会启用此能力。
            此页的启用开关、服务地址、智能体、音色、唤醒词、人设和语速<strong>仍只是平台偏好草稿</strong>，不会下发或改写固件里的原生语音配置。当前原生唤醒词为“你好小智”，音色和人设由现有小智服务决定。
          </InlineNotice>

          <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
            {/* Master Xiaozhi header */}
            <div className="flex items-center justify-between gap-4 pb-5 border-b border-chip">
              <div className="flex items-center gap-3">
                <span className={cx('flex size-11 items-center justify-center rounded-[14px] squircle', draft.enabled ? 'bg-primary text-black' : 'bg-chip text-quiet')}>
                  <Bot className="size-5" aria-hidden="true" />
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-[16px] font-medium text-ink">{selectedDevice.name}</h2>
                    <Badge tone={selectedDevice.online ? 'success' : selectedDevice.recently_synced ? 'warn' : 'neutral'}>
                      {selectedDevice.online ? (
                        <Wifi className="size-3" aria-hidden="true" />
                      ) : (
                        <WifiOff className="size-3" aria-hidden="true" />
                      )}
                      {selectedDevice.online ? '在线' : selectedDevice.recently_synced ? '最近同步' : '离线'}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[12px] text-quiet">{draft.enabled ? '平台草稿已勾选 · 不控制固件原生语音' : '平台草稿未启用 · 固件原生语音仍可使用'}</p>
                </div>
              </div>
              <Switch
                label="平台草稿开关（不控制固件语音）"
                checked={draft.enabled}
                onChange={(v) => setDraft({ ...draft, enabled: v })}
                disabled={!canManage || saving}
              />
            </div>

            <fieldset disabled={!canManage || saving} className="mt-5 flex flex-col gap-4">
              <Field label="小智 WebSocket 地址（仅草稿）" htmlFor="xz-ws">
                <Input
                  id="xz-ws"
                  value={draft.xiaozhi_ws_url}
                  onChange={(e) => setDraft({ ...draft, xiaozhi_ws_url: e.target.value })}
                  placeholder="wss://api.tenclass.net/xiaozhi/v1/"
                  inputMode="url"
                  spellCheck={false}
                />
              </Field>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="智能体 ID（仅草稿）" htmlFor="xz-agent">
                  <Input
                    id="xz-agent"
                    value={draft.agent_ref}
                    onChange={(e) => setDraft({ ...draft, agent_ref: e.target.value })}
                    placeholder="可选"
                    maxLength={120}
                  />
                </Field>
                <Field label="音色（仅草稿）" htmlFor="xz-voice">
                  <Input
                    id="xz-voice"
                    value={draft.voice}
                    onChange={(e) => setDraft({ ...draft, voice: e.target.value })}
                    placeholder="默认音色"
                    maxLength={80}
                  />
                </Field>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="唤醒词（偏好草稿）"
                  htmlFor="xz-wake-word"
                  hint="仅记录偏好，不会修改固件。原生固件当前使用离线模型唤醒词“你好小智”。"
                >
                  <Input
                    id="xz-wake-word"
                    value={draft.wake_word}
                    onChange={(e) => setDraft({ ...draft, wake_word: e.target.value })}
                    placeholder="小智"
                    maxLength={32}
                    disabled={!canManage || saving}
                  />
                </Field>
                <Field
                  label="语音是否启用（记录项）"
                  htmlFor="xz-draft-state"
                  hint="只记录配置意图，不改变相框当前固件的行为。"
                >
                  <Input id="xz-draft-state" value={draft.enabled ? '草稿：已勾选启用' : '草稿：未启用'} readOnly />
                </Field>
              </div>

              <Field
                label="人设 / 系统提示词（偏好草稿）"
                htmlFor="xz-persona"
                hint="描述你希望助手如何称呼你、用什么语气、遵守哪些边界。原版小智的人设通常在其智能体后台生效；平台当前不会把它发送给任何语音模型。"
              >
                <Textarea
                  id="xz-persona"
                  rows={4}
                  maxLength={2000}
                  value={draft.persona}
                  onChange={(e) => setDraft({ ...draft, persona: e.target.value })}
                  placeholder="例如：你是小智，用温和、简洁的中文回答。先听我把话说完，不替我编造事实。"
                />
              </Field>

              <div>
                <p className="mb-1.5 px-1 text-[13px] font-medium text-muted">唤醒方式</p>
                <div className="grid grid-cols-3 gap-1.5 rounded-[14px] squircle bg-chip p-1">
                  {WAKE_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setDraft({ ...draft, wake_mode: m.id })}
                      className={cx(
                        'h-9 rounded-[11px] squircle text-[13px] transition-all',
                        draft.wake_mode === m.id ? 'bg-surface font-medium text-ink shadow-soft' : 'text-muted hover:text-ink',
                      )}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between px-1 text-[13px]">
                  <label htmlFor="xz-rate" className="font-medium text-muted">
                    语速
                  </label>
                  <span className="tabular text-ink">{draft.speech_rate.toFixed(2)}×</span>
                </div>
                <input
                  id="xz-rate"
                  type="range"
                  min={0.5}
                  max={2}
                  step={0.05}
                  value={draft.speech_rate}
                  onChange={(e) => setDraft({ ...draft, speech_rate: Number(e.target.value) })}
                  className="range-sky w-full"
                  style={{ '--range-fill': `${((draft.speech_rate - 0.5) / 1.5) * 100}%` } as CSSProperties}
                />
              </div>

              {/* Paired hardware voice controls */}
              <div className="mt-1 rounded-[18px] squircle bg-canvas p-4">
                <p className="mb-2 text-[11px] leading-4 text-quiet">扬声器、麦克风和音量用于画框原有语音播放；原生小智会话由固件运行，不由此处草稿启用或禁用。</p>
                <ToggleRow
                  label={
                    <span className="inline-flex items-center gap-2">
                      <Volume2 className="size-4 text-icon" aria-hidden="true" />
                      设备扬声器
                    </span>
                  }
                  checked={draft.speaker_enabled}
                  onChange={(v) => setDraft({ ...draft, speaker_enabled: v })}
                />
                <ToggleRow
                  label={
                    <span className="inline-flex items-center gap-2">
                      <Mic className="size-4 text-icon" aria-hidden="true" />
                      设备麦克风
                    </span>
                  }
                  checked={draft.mic_enabled}
                  onChange={(v) => setDraft({ ...draft, mic_enabled: v })}
                />
                <div className="mt-2">
                  <div className="flex items-center justify-between text-[13px]">
                    <label htmlFor="xz-vol" className="text-muted">
                      音量
                    </label>
                    <span className="tabular text-ink">{draft.volume}%</span>
                  </div>
                  <input
                    id="xz-vol"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={draft.volume}
                    onChange={(e) => setDraft({ ...draft, volume: Math.round(Number(e.target.value)) })}
                    className="range-sky w-full"
                    style={{ '--range-fill': `${draft.volume}%` } as CSSProperties}
                  />
                </div>
              </div>
            </fieldset>

            {canManage ? (
              <div className="mt-5 flex items-center justify-end gap-2">
                <Button
                  variant="ghost"
                  onClick={() => {
                    if (baseDraft) setDraft(baseDraft)
                    setError(null)
                  }}
                  disabled={!dirty || saving}
                >
                  <RotateCcw className="size-4" aria-hidden="true" />
                  重置
                </Button>
                <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty}>
                  <Save className="size-4" aria-hidden="true" />
                  保存配置
                </Button>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  )
}
