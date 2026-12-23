import { useMemo, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  Bot,
  Cloud,
  CloudRain,
  Frame,
  ImagePlus,
  Images,
  QrCode,
  RefreshCw,
  SendHorizontal,
  StickyNote,
  Sun,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtTime, greetingWord, longDate } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { ActionMessage, DeviceSummary, MediaAsset, WeatherInfo } from '../lib/types'
import { Badge, Button, EmptyState, ErrorState, Field, Modal, QuotaMeter, Select, Textarea } from '../components/ui'
import { Thumb } from '../components/Thumb'

function WeatherGlyph({ icon, className }: { icon?: string; className?: string }) {
  if (icon === 'sunny') return <Sun className={className} aria-hidden="true" />
  if (icon === 'rain') return <CloudRain className={className} aria-hidden="true" />
  return <Cloud className={className} aria-hidden="true" />
}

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
  const [message, setMessage] = useState('')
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
    if (!target) return
    if (!selected && !message.trim()) {
      toast.error('请选择照片或输入留言')
      return
    }
    setSending(true)
    try {
      await api.post<ActionMessage>(`/devices/${target.id}/airdrop`, {
        asset_id: selected || undefined,
        message: message.trim() || undefined,
      })
      toast.success('已加入下一张队列')
      setSelected(null)
      setMessage('')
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
      title="投送"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={sending} disabled={!target}>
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
          <div className="scroll-slim grid max-h-[260px] grid-cols-3 gap-2 overflow-y-auto pr-1 sm:grid-cols-4">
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
        ) : null}

        <Field label="留言" htmlFor="home-airdrop-message">
          <Textarea id="home-airdrop-message" rows={2} maxLength={500} placeholder="写一句话…" value={message} onChange={(e) => setMessage(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}

export default function HomePage() {
  useDocumentTitle('首页')
  const { user, quota } = useAuth()
  const navigate = useNavigate()
  const toast = useToast()
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [airdropOpen, setAirdropOpen] = useState(false)

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[]; count: number }>('/devices', { signal }), 'home-devices')
  const mediaQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[]; next_cursor: string | null }>('/media', { signal, query: { media_type: 'image', status: 'active', limit: 8 } }),
    'home-media',
  )
  const weatherQ = useAsync((signal) => api.get<WeatherInfo>('/weather', { signal }), 'home-weather')

  const devices = devicesQ.data?.items ?? null
  const photos = mediaQ.data?.items ?? null
  const weather = weatherQ.data
  const primary = useMemo(() => {
    if (!devices || devices.length === 0) return null
    return devices.find((d) => d.online) || devices.find((d) => d.is_owner) || devices[0]
  }, [devices])

  const name = user?.display_name || '朋友'

  async function sendMessage(e: FormEvent) {
    e.preventDefault()
    if (!primary) {
      navigate('/pair')
      return
    }
    if (!message.trim() || sending) return
    setSending(true)
    try {
      await api.post<ActionMessage>(`/devices/${primary.id}/airdrop`, { message: message.trim() })
      toast.success('已送到下一张队列')
      setMessage('')
      devicesQ.reload()
    } catch (err) {
      toast.error('发送失败', errorMessage(err))
    } finally {
      setSending(false)
    }
  }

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
      {/* Hero */}
      <section className="relative px-1 pt-2 sm:px-2 md:pt-5">
        <div className="glow pointer-events-none absolute -top-12 right-[-8%] h-[380px] w-[560px] opacity-70" aria-hidden="true" />
        <div className="relative grid gap-8 xl:grid-cols-[1.12fr_0.88fr] xl:items-center">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
              <span>{longDate()}</span>
              {weather ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface/85 px-3 py-1 shadow-soft backdrop-blur">
                  <WeatherGlyph icon={weather.icon} className="size-3.5 text-ink" />
                  {weather.city} {Math.round(weather.temperature_c)}°
                </span>
              ) : null}
            </div>

            <h1 className="mt-3 text-[30px] leading-[40px] font-[330] tracking-[-0.02em] text-ink sm:text-[38px] sm:leading-[48px] md:text-[44px] md:leading-[54px]">
              {greetingWord()}，{name}
            </h1>

            <form onSubmit={sendMessage} className="relative mt-5 max-w-[600px]">
              <div className="flex items-center gap-1 rounded-[16px] squircle bg-surface py-1.5 pr-1.5 pl-2 shadow-[0_10px_36px_-16px_rgba(24,44,66,0.26),0_2px_8px_-4px_rgba(24,44,66,0.1)] transition-shadow focus-within:shadow-[0_10px_42px_-12px_rgba(24,44,66,0.34),0_0_0_2px_rgba(11,87,208,0.24)]">
                <button
                  type="button"
                  onClick={() => setAirdropOpen(true)}
                  aria-label="选择照片投送"
                  className="flex size-10 shrink-0 items-center justify-center rounded-[12px] squircle text-icon transition-colors hover:bg-chip hover:text-ink"
                >
                  <ImagePlus className="size-5" aria-hidden="true" />
                </button>
                <label htmlFor="home-prompt" className="sr-only">
                  发送便签到相框
                </label>
                <input
                  id="home-prompt"
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  maxLength={500}
                  placeholder={primary ? `给「${primary.name}」发一句话…` : '配对相框后即可发送留言…'}
                  className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[15px] text-ink outline-none placeholder:text-quiet"
                />
                <button
                  type="submit"
                  aria-label="发送"
                  disabled={sending}
                  className="flex size-10 shrink-0 items-center justify-center rounded-[12px] squircle bg-primary text-black transition-colors hover:bg-primary-deep active:scale-95 disabled:opacity-60"
                >
                  {sending ? <RefreshCw className="size-4 animate-spin" aria-hidden="true" /> : <SendHorizontal className="size-4" aria-hidden="true" />}
                </button>
              </div>
            </form>

            {/* Quick action pills */}
            <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4 max-w-[600px]">
              <Link to="/gallery?upload=1" className="flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-float">
                <Upload className="size-4 text-icon" aria-hidden="true" />
                上传照片
              </Link>
              <button
                type="button"
                onClick={() => setAirdropOpen(true)}
                className="flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-float"
              >
                <ImagePlus className="size-4 text-icon" aria-hidden="true" />
                空投一张
              </button>
              <Link to="/gallery?create=note" className="flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-float">
                <StickyNote className="size-4 text-icon" aria-hidden="true" />
                制作便签
              </Link>
              <Link to="/ai" className="flex h-12 items-center gap-2.5 rounded-[16px] squircle bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-float">
                <Bot className="size-4 text-icon" aria-hidden="true" />
                小智设置
              </Link>
            </div>
          </div>

          {/* Primary device spotlight */}
          <div className="hidden xl:block">
            {devicesQ.loading && !devices ? (
              <div className="skeleton h-[300px] rounded-[28px] squircle" />
            ) : primary ? (
              <div className="rounded-[28px] squircle bg-surface p-3 shadow-[0_20px_50px_-28px_rgba(23,42,58,0.36)] transition-transform duration-300 hover:-translate-y-0.5">
                <Link to={`/devices/${primary.id}`} className="frame-ratio relative block overflow-hidden rounded-[20px] squircle bg-[#e8e3dc]">
                  {primary.current_asset?.preview_url ? (
                    <img src={appUrl(primary.current_asset.preview_url)} alt={primary.current_asset.title || primary.name} className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[#5c6b77]">
                      <Frame className="size-9" strokeWidth={1.3} aria-hidden="true" />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/55 via-black/10 to-transparent px-4 pt-10 pb-3 text-white">
                    <span className="truncate text-[16px] font-medium">{primary.name}</span>
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-full bg-black/40 px-2.5 py-0.5 text-[11px] backdrop-blur-md">
                        {primary.online ? <Wifi className="size-3" aria-hidden="true" /> : <WifiOff className="size-3" aria-hidden="true" />}
                        {primary.online ? '在线' : primary.recently_synced ? '最近同步' : '离线'}
                      </span>
                      {primary.battery_percent !== null ? (
                        <span className="tabular inline-flex items-center gap-1 rounded-full bg-black/40 px-2.5 py-0.5 text-[11px] backdrop-blur-md">
                          <BatteryCharging className="size-3" aria-hidden="true" />
                          {primary.battery_percent}%
                        </span>
                      ) : null}
                    </div>
                  </div>
                </Link>
                <div className="flex items-center justify-between gap-2 px-1.5 pt-2.5 pb-0.5">
                  <span className="truncate text-[12px] text-quiet">{primary.current_asset?.title || '—'}</span>
                  <div className="flex items-center gap-1.5">
                    <Button variant="ghost" size="sm" onClick={() => void syncNow(primary)} loading={syncingId === primary.id}>
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      同步
                    </Button>
                    <Link to={`/devices/${primary.id}`} className="inline-flex h-9 items-center gap-1 rounded-full bg-chip px-3.5 text-[13px] font-medium text-ink hover:bg-chip-strong">
                      管理
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex h-[280px] flex-col items-center justify-center gap-4 rounded-[28px] squircle bg-surface p-6 text-center shadow-soft">
                <span className="flex size-14 items-center justify-center rounded-full bg-primary/45">
                  <Frame className="size-6 text-ink" aria-hidden="true" />
                </span>
                <Link to="/pair" className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-6 text-[14px] font-medium text-black hover:bg-primary-deep">
                  <QrCode className="size-4" aria-hidden="true" />
                  配对相框
                </Link>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Main Content */}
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
              {photos.map((p) => (
                <Link
                  key={p.id}
                  to={`/gallery?asset=${encodeURIComponent(p.id)}`}
                  className="group relative block aspect-[4/3] overflow-hidden rounded-[18px] squircle bg-chip shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float"
                >
                  <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[18px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.04]" />
                  {p.title ? (
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent px-3 pt-7 pb-2">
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
                    <Thumb src={d.current_asset?.preview_url || null} alt={d.name} rounded="rounded-[12px]" className="h-[48px] w-[64px] shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-medium text-ink">{d.name}</span>
                        <Badge tone={d.online ? 'success' : d.recently_synced ? 'warn' : 'neutral'} dot>
                          {d.online ? '在线' : d.recently_synced ? '同步' : '离线'}
                        </Badge>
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
