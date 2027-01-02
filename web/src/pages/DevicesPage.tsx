import { useMemo, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  BookOpen,
  Frame as FrameIcon,
  Lock,
  QrCode,
  RefreshCw,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react'
import { Button, EmptyState, ErrorState, IconButton, InlineNotice, PageHeader } from '../components/ui'
import { DeviceFrame, photoOrientation } from '../components/device/DeviceFrame'
import { DeviceGuideModal } from '../components/device/DeviceGuideModal'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx } from '../lib/format'
import { useAsync, useDocumentTitle, useVisibilityReload } from '../lib/hooks'
import { devicePresence, nextWakeLabel, presenceLabel } from '../lib/devicePresence'
import type { ActionMessage, DeviceSummary } from '../lib/types'

export default function DevicesPage() {
  useDocumentTitle('设备')
  const toast = useToast()
  const [guideOpen, setGuideOpen] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [voiceBusyId, setVoiceBusyId] = useState<string | null>(null)

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[]; count: number }>('/devices', { signal }), 'devices-list')
  useVisibilityReload(devicesQ.reload)
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  async function syncNow(d: DeviceSummary) {
    if (syncingId) return
    setSyncingId(d.id)
    try {
      const res = await api.post<ActionMessage>(`/devices/${d.id}/sync-now`)
      if (res.delivered_hint) toast.success('已通知相框同步')
      else toast.info('已记录同步请求', res.message || '')
      devicesQ.reload()
    } catch (err) {
      toast.error('同步失败', errorMessage(err))
    } finally {
      setSyncingId(null)
    }
  }

  async function toggleVoice(d: DeviceSummary) {
    if (voiceBusyId) return
    const next = !(d.audio_enabled ?? true)
    setVoiceBusyId(d.id)
    try {
      await api.patch(`/devices/${d.id}/config`, { settings: { audio: { speaker_enabled: next } } })
      toast.success(next ? `${d.name} 语音已开启` : `${d.name} 语音已关闭`)
      devicesQ.reload()
    } catch (err) {
      toast.error('语音切换失败', errorMessage(err))
    } finally {
      setVoiceBusyId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="设备"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => setGuideOpen(true)} aria-haspopup="dialog">
              <BookOpen className="size-4" aria-hidden="true" />
              操作说明
            </Button>
            <Link
              to="/pair"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black shadow-[0_1px_2px_rgba(23,42,58,0.08)] transition-colors hover:bg-primary-deep"
            >
              <QrCode className="size-4" aria-hidden="true" />
              配对设备
            </Link>
          </>
        }
      />

      {devicesQ.loading && !devicesQ.data ? (
        <div className="grid gap-6 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="rounded-[24px] squircle bg-surface p-4 shadow-soft">
              <div className="skeleton aspect-[5/4] rounded-[16px] squircle" />
              <div className="px-2 pt-4 pb-2">
                <div className="skeleton h-5 w-1/2 rounded-full" />
                <div className="skeleton mt-2 h-4 w-2/3 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : devicesQ.error && !devicesQ.data ? (
        <ErrorState error={devicesQ.error} onRetry={devicesQ.reload} title="设备加载失败" />
      ) : devices.length === 0 ? (
        <EmptyState
          icon={FrameIcon}
          title="还没有相框"
          action={
            <Link
              to="/pair"
              className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black transition-colors hover:bg-primary-deep"
            >
              <QrCode className="size-4" aria-hidden="true" />
              配对第一台相框
            </Link>
          }
        />
      ) : (
        <div className="grid gap-6 sm:grid-cols-2 xl:grid-cols-3">
          {devices.map((d, idx) => {
            const audioOn = d.audio_enabled ?? true
            const canManage = d.role === 'owner' || d.role === 'manager'
            const preview = d.current_frame?.preview_url || d.current_asset?.preview_url || null
            const presence = devicePresence(d)
            return (
              <article
                key={d.id}
                style={{ ['--stagger-i' as string]: idx } as CSSProperties}
                className="stagger-item group interactive-card flex flex-col rounded-[26px] squircle bg-surface p-4 shadow-soft"
              >
                <Link
                  to={`/devices/${d.id}`}
                  state={{ fromDevices: true }}
                  className="gallery-pedestal relative block rounded-[18px] squircle px-4 pt-6 pb-4 outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0]"
                  aria-label={`打开 ${d.name}`}
                >
                  <DeviceFrame
                    src={preview}
                    fallbackSrc={d.current_asset?.preview_url || null}
                    rendered={Boolean(d.current_frame?.preview_url)}
                    alt={d.current_asset?.title || d.name}
                    orientation={d.current_frame?.orientation_deg ?? photoOrientation(d.current_asset?.width, d.current_asset?.height)}
                    className={cx(
                      'mx-auto transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.022]',
                      (d.current_frame?.orientation_deg ?? photoOrientation(d.current_asset?.width, d.current_asset?.height)) === 90 ||
                        (d.current_frame?.orientation_deg ?? photoOrientation(d.current_asset?.width, d.current_asset?.height)) === 270
                        ? 'max-w-[220px]'
                        : 'max-w-[340px]',
                    )}
                  />
                  <span
                    className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-white/92 px-2.5 py-1 text-[11px] font-medium text-ink shadow-soft backdrop-blur-md"
                    title={presence === 'sleeping' ? nextWakeLabel(d.next_sync_at) : undefined}
                  >
                    {presence === 'online' ? (
                      <span className="relative flex size-2 items-center justify-center" aria-hidden="true">
                        <span className="presence-ring absolute inset-0 rounded-full bg-success" />
                        <span className="relative size-1.5 rounded-full bg-success" />
                      </span>
                    ) : (
                      <WifiOff className={presence === 'sleeping' ? 'size-3 text-[#a16a00]' : 'size-3 text-quiet'} aria-hidden="true" />
                    )}
                    {presenceLabel(presence)}
                  </span>
                  {d.locked_asset ? (
                    <span className="absolute top-3 right-3 flex size-7 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur" aria-label="已锁定">
                      <Lock className="size-3.5" aria-hidden="true" />
                    </span>
                  ) : null}
                </Link>

                <div className="flex flex-1 flex-col px-1.5 pt-4 pb-1">
                  <div className="flex items-center justify-between gap-2">
                    <Link to={`/devices/${d.id}`} state={{ fromDevices: true }} className="truncate text-[18px] leading-6 font-medium text-ink hover:text-link">
                      {d.name}
                    </Link>
                    {d.battery_percent !== null ? (
                      <span className="tabular inline-flex shrink-0 items-center gap-1 text-[12px] text-muted">
                        <BatteryCharging className={cx('size-3.5', d.charging ? 'text-success' : 'text-icon')} aria-hidden="true" />
                        {d.battery_percent}%
                      </span>
                    ) : null}
                  </div>

                  {devicePresence(d) === 'sleeping' ? (
                    <p className="mt-0.5 text-[11px] leading-4 text-quiet">{nextWakeLabel(d.next_sync_at)}</p>
                  ) : null}

                  <div className="mt-auto flex items-center gap-2 pt-4">
                    {canManage ? (
                      <button
                        type="button"
                        onClick={() => void toggleVoice(d)}
                        disabled={voiceBusyId === d.id}
                        aria-label={audioOn ? `关闭 ${d.name} 语音` : `开启 ${d.name} 语音`}
                        aria-pressed={audioOn}
                        className={cx(
                          'inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors disabled:opacity-50',
                          audioOn ? 'bg-[#e8f4fe] text-ink hover:bg-[#d8ecfd]' : 'bg-canvas text-quiet hover:bg-chip',
                        )}
                      >
                        {audioOn ? <Volume2 className="size-3.5" aria-hidden="true" /> : <VolumeX className="size-3.5" aria-hidden="true" />}
                        {audioOn ? '语音开' : '静音'}
                      </button>
                    ) : null}
                    <IconButton
                      label="立即同步"
                      variant="secondary"
                      size="sm"
                      onClick={() => void syncNow(d)}
                      disabled={syncingId === d.id}
                      className="h-9 w-9"
                    >
                      <RefreshCw className={cx('size-4', syncingId === d.id && 'animate-spin')} aria-hidden="true" />
                    </IconButton>
                    <Link
                      to={`/devices/${d.id}`}
                      state={{ fromDevices: true }}
                      className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full bg-chip px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong"
                    >
                      管理
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {devicesQ.error && devicesQ.data ? <InlineNotice tone="warn">{errorMessage(devicesQ.error)}</InlineNotice> : null}

      <DeviceGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  )
}
