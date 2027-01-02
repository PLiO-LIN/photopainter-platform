import { useMemo, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  Bot,
  Frame,
  ImagePlus,
  Images,
  QrCode,
  RefreshCw,
  SendHorizontal,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtTime, greetingWord } from '../lib/format'
import { useAsync, useDocumentTitle, useVisibilityReload } from '../lib/hooks'
import { devicePresence, nextWakeLabel, presenceLabel } from '../lib/devicePresence'
import type { ActionMessage, DeviceSummary, MediaAsset } from '../lib/types'
import { Badge, Button, EmptyState, ErrorState, Field, Modal, QuotaMeter, Select } from '../components/ui'
import { Thumb } from '../components/Thumb'
import { DeviceFrame, photoOrientation } from '../components/device/DeviceFrame'

function QuickAirdropModal({
  open,
  onClose,
  devices,
  initialDeviceId,
  onDone,
}: {
  open: boolean
  onClose: () => void
  devices: DeviceSummary[]
  initialDeviceId: string | null
  onDone: () => void
}) {
  const toast = useToast()
  const [deviceId, setDeviceId] = useState(initialDeviceId || devices[0]?.id || '')
  const [selected, setSelected] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  const photosQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[] }>('/media', { signal, query: { media_type: 'image', status: 'active', limit: 12 } }),
    'home-airdrop-photos',
    { enabled: open },
  )
  const photos = photosQ.data?.items ?? []
  const target = devices.find((d) => d.id === deviceId) || devices[0] || null

  async function submit() {
    if (!target || !selected) return
    setSending(true)
    try {
      await api.post<ActionMessage>(`/devices/${target.id}/airdrop`, { asset_id: selected })
      toast.success('已加入下一张队列')
      setSelected(null)
      onDone()
      onClose()
    } catch (err) {
      toast.error('投送失败', errorMessage(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="投送照片"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={sending} disabled={!target || !selected}>
            <SendHorizontal className="size-4" aria-hidden="true" />
            投送
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {devices.length > 1 ? (
          <Field label="设备" htmlFor="home-airdrop-device">
            <Select id="home-airdrop-device" value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}

        {photos.length > 0 ? (
          <div className="scroll-slim grid max-h-[320px] grid-cols-3 gap-2 overflow-y-auto pr-1 sm:grid-cols-4">
            {photos.map((p) => {
              const active = selected === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelected(active ? null : p.id)}
                  aria-pressed={active}
                  className={cx(
                    'relative aspect-[4/3] overflow-hidden rounded-[14px] squircle transition-all',
                    active ? 'ring-2 ring-link ring-offset-2 ring-offset-white' : 'hover:opacity-90',
                  )}
                >
                  <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[14px]" className="h-full w-full" />
                </button>
              )
            })}
          </div>
        ) : (
          <div className="py-8 text-center">
            <Button variant="secondary" onClick={() => { onClose(); window.location.assign('/gallery?upload=1') }}>
              <Upload className="size-4" aria-hidden="true" />
              上传照片
            </Button>
          </div>
        )}
      </div>
    </Modal>
  )
}

export default function HomePage() {
  useDocumentTitle('首页')
  const { user, quota } = useAuth()
  const toast = useToast()
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [airdropOpen, setAirdropOpen] = useState(false)

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[]; count: number }>('/devices', { signal }), 'home-devices')
  useVisibilityReload(devicesQ.reload)
  const mediaQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[]; next_cursor: string | null }>('/media', { signal, query: { media_type: 'image', status: 'active', limit: 8 } }),
    'home-media',
  )

  const devices = devicesQ.data?.items ?? null
  const photos = mediaQ.data?.items ?? null
  const primary = useMemo(() => {
    if (!devices || devices.length === 0) return null
    return devices.find((d) => d.online) || devices.find((d) => d.is_owner) || devices[0]
  }, [devices])

  const name = user?.display_name || '朋友'

  async function syncNow(device: DeviceSummary) {
    if (syncingId) return
    setSyncingId(device.id)
    try {
      const res = await api.post<ActionMessage>(`/devices/${device.id}/sync-now`)
      toast.success(res.delivered_hint ? '已通知相框同步' : '同步请求已记录')
      devicesQ.reload()
    } catch (err) {
      toast.error('同步失败', errorMessage(err))
    } finally {
      setSyncingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <section className="relative px-1 pt-2 sm:px-2 md:pt-5">
        <div className="glow pointer-events-none absolute -top-12 right-[-8%] h-[380px] w-[560px] opacity-70" aria-hidden="true" />
        <div className="relative grid gap-8 xl:grid-cols-[1.12fr_0.88fr] xl:items-center">
          <div className="min-w-0">
            <h1 className="text-[30px] leading-[40px] font-[330] tracking-[-0.02em] text-ink sm:text-[38px] sm:leading-[48px] md:text-[44px] md:leading-[54px]">
              {greetingWord()}，{name}
            </h1>

            <div className="mt-6 grid max-w-[560px] grid-cols-2 gap-2.5 sm:grid-cols-3">
              <Link to="/gallery?upload=1" className="group interactive-card flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3 text-[13px] font-medium text-ink shadow-soft active:scale-[0.985]">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-chip text-ink transition-colors duration-200 group-hover:bg-primary/70">
                  <Upload className="size-3.5" aria-hidden="true" />
                </span>
                上传照片
              </Link>
              <button
                type="button"
                onClick={() => setAirdropOpen(true)}
                className="group interactive-card flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3 text-[13px] font-medium text-ink shadow-soft active:scale-[0.985]"
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-chip text-ink transition-colors duration-200 group-hover:bg-primary/70">
                  <ImagePlus className="size-3.5" aria-hidden="true" />
                </span>
                投送照片
              </button>
              <Link to="/ai" className="group interactive-card col-span-2 flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3 text-[13px] font-medium text-ink shadow-soft active:scale-[0.985] sm:col-span-1">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-chip text-ink transition-colors duration-200 group-hover:bg-primary/70">
                  <Bot className="size-3.5" aria-hidden="true" />
                </span>
                小智设置
              </Link>
            </div>
          </div>

          <div className="min-w-0">
            {devicesQ.loading && !devices ? (
              <div className="skeleton h-[260px] rounded-[28px] squircle xl:h-[340px]" />
            ) : primary ? (
              <div className="group interactive-card rounded-[28px] squircle bg-surface p-3 shadow-soft md:p-4">
                <Link to={`/devices/${primary.id}`} className="gallery-pedestal block rounded-[20px] squircle px-5 py-5 md:px-6 md:py-6">
                  <DeviceFrame
                    src={primary.current_frame?.preview_url || primary.current_asset?.preview_url || null}
                    fallbackSrc={primary.current_asset?.preview_url || null}
                    rendered={Boolean(primary.current_frame?.preview_url)}
                    alt={primary.current_asset?.title || primary.name}
                    orientation={primary.current_frame?.orientation_deg ?? photoOrientation(primary.current_asset?.width, primary.current_asset?.height)}
                    className={cx(
                      'mx-auto transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.018]',
                      (primary.current_frame?.orientation_deg ?? photoOrientation(primary.current_asset?.width, primary.current_asset?.height)) === 90 ||
                        (primary.current_frame?.orientation_deg ?? photoOrientation(primary.current_asset?.width, primary.current_asset?.height)) === 270
                        ? 'max-w-[200px] xl:max-w-[240px]'
                        : 'max-w-[320px] xl:max-w-[360px]',
                    )}
                  />
                </Link>
                <div className="flex flex-wrap items-center justify-between gap-2 px-1.5 pt-3 pb-0.5">
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate text-[15px] font-medium text-ink">{primary.name}</span>
                    <Badge
                      tone={devicePresence(primary) === 'online' ? 'success' : devicePresence(primary) === 'sleeping' ? 'warn' : 'neutral'}
                      dot
                      pulse={devicePresence(primary) === 'online'}
                    >
                      {presenceLabel(devicePresence(primary))}
                    </Badge>
                    {devicePresence(primary) === 'sleeping' ? (
                      <span className="hidden text-[11px] text-quiet sm:inline">{nextWakeLabel(primary.next_sync_at)}</span>
                    ) : null}
                    {primary.battery_percent !== null ? (
                      <span className="tabular hidden items-center gap-1 text-[12px] text-quiet sm:inline-flex">
                        <BatteryCharging className="size-3.5" aria-hidden="true" />
                        {primary.battery_percent}%
                      </span>
                    ) : null}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label="立即同步"
                      onClick={() => void syncNow(primary)}
                      loading={syncingId === primary.id}
                      className="max-sm:w-9 max-sm:px-0"
                    >
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">同步</span>
                    </Button>
                    <Link to={`/devices/${primary.id}`} className="inline-flex h-9 items-center gap-1 rounded-full bg-chip px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong">
                      管理
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex h-[240px] flex-col items-center justify-center gap-4 rounded-[28px] squircle bg-surface p-6 text-center shadow-soft xl:h-[280px]">
                <span className="flex size-14 items-center justify-center rounded-full bg-primary/45">
                  <Frame className="size-6 text-ink" aria-hidden="true" />
                </span>
                <Link to="/pair" className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-6 text-[14px] font-medium text-black transition-colors hover:bg-primary-deep">
                  <QrCode className="size-4" aria-hidden="true" />
                  配对相框
                </Link>
              </div>
            )}
          </div>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[1.35fr_0.65fr] lg:items-start">
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-[18px] font-[460] text-ink">最近照片</h2>
            <Link to="/gallery" className="inline-flex items-center gap-1 text-[13px] font-medium text-link hover:underline">
              全部
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
          {mediaQ.loading && !photos ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="skeleton aspect-[4/3] rounded-[18px] squircle" />
              ))}
            </div>
          ) : mediaQ.error && !photos ? (
            <ErrorState error={mediaQ.error} onRetry={mediaQ.reload} />
          ) : photos && photos.length > 0 ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {photos.map((p, idx) => (
                <Link
                  key={p.id}
                  to={`/gallery?asset=${encodeURIComponent(p.id)}`}
                  style={{ ['--stagger-i' as string]: idx } as CSSProperties}
                  className="stagger-item group interactive-card relative block aspect-[4/3] overflow-hidden rounded-[18px] squircle bg-chip shadow-soft"
                >
                  <Thumb
                    src={p.thumbnail_url || p.preview_url}
                    alt={p.title || '照片'}
                    rounded="rounded-[18px]"
                    fadeIn
                    eager={idx < 4}
                    className="h-full w-full"
                    imgClassName="transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.045]"
                  />
                  {p.title ? (
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/58 via-black/14 to-transparent px-3 pt-7 pb-2 transition-opacity duration-200">
                      <span className="line-clamp-1 text-[12px] font-medium text-white">{p.title}</span>
                    </span>
                  ) : null}
                </Link>
              ))}
            </div>
          ) : (
            <EmptyState
              icon={Images}
              title="还没有照片"
              action={
                <Link to="/gallery?upload=1" className="inline-flex h-10 items-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black hover:bg-primary-deep">
                  <Upload className="size-4" aria-hidden="true" />
                  上传照片
                </Link>
              }
            />
          )}
        </section>

        <aside className="flex flex-col gap-4">
          <section className="rounded-[22px] squircle bg-surface p-4 shadow-soft">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[15px] font-medium text-ink">设备</h2>
              <Link to="/devices" className="text-[12px] font-medium text-link hover:underline">
                全部
              </Link>
            </div>
            {devices && devices.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {devices.slice(0, 3).map((d) => (
                  <Link key={d.id} to={`/devices/${d.id}`} className="group flex items-center gap-3 rounded-[16px] squircle bg-canvas p-2 pr-3 transition-colors hover:bg-chip">
                    <span className="block w-[64px] shrink-0">
                      <DeviceFrame
                        src={d.current_frame?.preview_url || d.current_asset?.preview_url || null}
                        fallbackSrc={d.current_asset?.preview_url || null}
                        rendered={Boolean(d.current_frame?.preview_url)}
                        alt={d.name}
                        orientation={d.current_frame?.orientation_deg ?? photoOrientation(d.current_asset?.width, d.current_asset?.height)}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-medium text-ink">{d.name}</span>
                        <span className="inline-flex items-center" title={devicePresence(d) === 'sleeping' ? `省电休眠 · ${nextWakeLabel(d.next_sync_at)}` : presenceLabel(devicePresence(d))}>
                          {devicePresence(d) === 'online' ? <Wifi className="size-3 text-success" aria-hidden="true" /> : <WifiOff className="size-3 text-quiet" aria-hidden="true" />}
                        </span>
                      </span>
                      <span className="mt-0.5 block text-[12px] text-quiet">
                        {d.battery_percent !== null ? `${d.battery_percent}%` : '—'}
                        {d.next_sync_at ? ` · ${fmtTime(d.next_sync_at)}` : ''}
                      </span>
                    </span>
                    <ArrowRight className="size-4 shrink-0 text-icon transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </Link>
                ))}
              </div>
            ) : (
              <Link to="/pair" className="flex h-11 items-center justify-center gap-2 rounded-full bg-primary text-[13px] font-medium text-black hover:bg-primary-deep">
                <QrCode className="size-4" aria-hidden="true" />
                配对设备
              </Link>
            )}
          </section>

          <section className="rounded-[22px] squircle bg-surface p-4 shadow-soft">
            <div className="mb-2.5 flex items-center justify-between">
              <h2 className="text-[15px] font-medium text-ink">存储</h2>
              <Link to="/account" className="text-[12px] font-medium text-link hover:underline">
                详情
              </Link>
            </div>
            <QuotaMeter quota={quota} detailed />
          </section>
        </aside>
      </div>

      <QuickAirdropModal open={airdropOpen} onClose={() => setAirdropOpen(false)} devices={devices || []} initialDeviceId={primary?.id || null} onDone={() => devicesQ.reload()} />
    </div>
  )
}
