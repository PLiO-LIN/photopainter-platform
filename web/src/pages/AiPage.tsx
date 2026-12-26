import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Bot, Mic, QrCode, RotateCcw, Save, Volume2, VolumeX, Wifi, WifiOff } from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, InlineNotice, PageHeader, Select, Switch, ToggleRow } from '../components/ui'
import { useToast } from '../context/ToastContext'
import { api, ApiError, errorMessage } from '../lib/api'
import { cx } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import { devicePresence, presenceLabel } from '../lib/devicePresence'
import type { DeviceConfigResponse, DeviceSummary } from '../lib/types'

/** Only settings that the firmware actually reads and applies are editable here. */
interface HardwareDraft {
  enabled: boolean
  mic_enabled: boolean
  speaker_enabled: boolean
  prompt_tone: boolean
  volume: number
}

function extractDraft(cfg: DeviceConfigResponse): HardwareDraft {
  const ai = cfg.settings.ai || { enabled: false }
  const audio = cfg.settings.audio || { speaker_enabled: true, mic_enabled: true, prompt_tone: true, volume: 55 }
  return {
    enabled: !!ai.enabled,
    mic_enabled: audio.mic_enabled ?? true,
    speaker_enabled: audio.speaker_enabled ?? true,
    prompt_tone: audio.prompt_tone ?? true,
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

  const [baseDraft, setBaseDraft] = useState<HardwareDraft | null>(null)
  const [draft, setDraft] = useState<HardwareDraft | null>(null)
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
  const active = !!draft && draft.enabled && draft.mic_enabled
  const presence = selectedDevice ? devicePresence(selectedDevice) : 'offline'

  function selectDevice(id: string) {
    const next = new URLSearchParams(searchParams)
    next.set('device', id)
    setSearchParams(next, { replace: true })
  }

  async function save() {
    if (!selectedId || !draft || !cfgQ.data || !canManage || saving) return
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<DeviceConfigResponse>(`/devices/${selectedId}/config`, {
        expected_version: cfgQ.data.version,
        settings: {
          ai: { enabled: draft.enabled },
          audio: {
            speaker_enabled: draft.speaker_enabled,
            mic_enabled: draft.mic_enabled,
            prompt_tone: draft.prompt_tone,
            volume: draft.volume,
          },
        },
      })
      const synced = extractDraft(res)
      setBaseDraft(synced)
      setDraft(synced)
      cfgQ.reload()
      devicesQ.reload()
      toast.info('小智设置已保存', '开关变更后相框会重启一次。')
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
          <InlineNotice tone="info" title="AI 与麦克风同时开启才启动原生语音；运行时不自动浅睡。">
            开关变更后相框重启生效。
          </InlineNotice>

          <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
            <div className="flex items-center justify-between gap-4 border-b border-chip pb-5">
              <div className="flex items-center gap-3">
                <span className={cx('flex size-11 items-center justify-center rounded-[14px] squircle', draft.enabled ? 'bg-primary text-black' : 'bg-chip text-quiet')}>
                  <Bot className="size-5" aria-hidden="true" />
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-[16px] font-medium text-ink">{selectedDevice.name}</h2>
                    <Badge tone={presence === 'online' ? 'success' : presence === 'sleeping' ? 'warn' : 'neutral'}>
                      {presence === 'online' ? <Wifi className="size-3" aria-hidden="true" /> : <WifiOff className="size-3" aria-hidden="true" />}
                      {presenceLabel(presence)}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[12px] text-quiet">{active ? '原生语音运行中' : '原生语音已关闭'}</p>
                </div>
              </div>
              <Switch
                label="小智语音开关"
                checked={draft.enabled}
                onChange={(v) => setDraft({ ...draft, enabled: v })}
                disabled={!canManage || saving}
              />
            </div>

            <fieldset disabled={!canManage || saving} className="mt-5 flex flex-col gap-4">
              <div className="rounded-[18px] squircle bg-canvas px-4 py-2">
                <ToggleRow
                  label={<span className="inline-flex items-center gap-2"><Mic className="size-4 text-icon" aria-hidden="true" />麦克风</span>}
                  checked={draft.mic_enabled}
                  onChange={(v) => setDraft({ ...draft, mic_enabled: v })}
                />
                <ToggleRow
                  label={<span className="inline-flex items-center gap-2">{draft.speaker_enabled ? <Volume2 className="size-4 text-icon" aria-hidden="true" /> : <VolumeX className="size-4 text-icon" aria-hidden="true" />}扬声器</span>}
                  checked={draft.speaker_enabled}
                  onChange={(v) => setDraft({ ...draft, speaker_enabled: v })}
                />
                <ToggleRow
                  label="操作提示音"
                  checked={draft.prompt_tone}
                  onChange={(v) => setDraft({ ...draft, prompt_tone: v })}
                />
              </div>

              <div>
                <div className="flex items-center justify-between px-1 text-[13px]">
                  <label htmlFor="xz-vol" className="font-medium text-muted">音量</label>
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
