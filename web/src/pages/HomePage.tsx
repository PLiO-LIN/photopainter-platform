import { useMemo, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  Cloud,
  CloudRain,
  Frame,
  ImagePlus,
  Images,
  Palette,
  QrCode,
  RefreshCw,
  SendHorizontal,
  Sun,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { useConfirm } from '../context/ConfirmContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtBytes, fmtDateTime, fmtTime, greetingWord, longDate, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { ActionMessage, DeviceSummary, MediaAsset, WeatherInfo } from '../lib/types'
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  InlineNotice,
  Modal,
  QuotaMeter,
  SectionHeader,
  Select,
  Textarea,
} from '../components/ui'
import { Thumb } from '../components/Thumb'

function WeatherGlyph({ icon, className }: { icon?: string; className?: string }) {
  if (icon === 'sunny') return <Sun className={className} aria-hidden="true" />
  if (icon === 'rain') return <CloudRain className={className} aria-hidden="true" />
  return <Cloud className={className} aria-hidden="true" />
}

interface QuickAirdropProps {
  open: boolean
  onClose: () => void
  devices: DeviceSummary[]
  initialDeviceId: string | null
  onDone: () => void
}

function QuickAirdropModal({ open, onClose, devices, initialDeviceId, onDone }: QuickAirdropProps) {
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
      toast.error('还没有选择内容', '挑一张照片，或写一句话再发送。')
      return
    }
    setSending(true)
    try {
      const res = await api.post<ActionMessage>(`/devices/${target.id}/airdrop`, {
        asset_id: selected || undefined,
        message: message.trim() || undefined,
      })
      toast.success('已送入下一张队列', res.message || '相框刷新后就会看到。')
      setSelected(null)
      setMessage('')
      onDone()
      onClose()
    } catch (err) {
      toast.error('空投没有成功', errorMessage(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="空投一张照片"
      description="选中的照片会优先进入相框的下一张队列；不会打断已锁定的画面。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={sending} disabled={!target}>
            <SendHorizontal className="size-4" aria-hidden="true" />
            空投到「{target?.name || '相框'}」
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {devices.length > 1 ? (
          <Field label="发送到" htmlFor="home-airdrop-device">
            <Select id="home-airdrop-device" value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} · {d.online ? '在线' : '休眠 / 离线'}
                </option>
              ))}
            </Select>
          </Field>
        ) : target ? (
          <div className="flex items-center gap-2 rounded-full bg-chip px-4 py-2.5 text-[13px] text-muted">
            <Frame className="size-4" aria-hidden="true" />
            发送到 <span className="font-medium text-ink">{target.name}</span>
            {target.online ? <Badge tone="success" dot>在线</Badge> : <Badge tone="neutral" dot>休眠 / 离线</Badge>}
          </div>
        ) : (
          <InlineNotice tone="warn" title="还没有可用的相框">
            请先配对新相框，再回来空投照片。
          </InlineNotice>
        )}

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="px-1 text-[13px] font-medium text-muted">从最近的图片中挑选</span>
            <span className="text-[12px] text-quiet">{photos.length} 张可选</span>
          </div>
          {photosQ.loading && photos.length === 0 ? (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="skeleton aspect-[4/3] rounded-[18px]" />
              ))}
            </div>
          ) : photosQ.error ? (
            <ErrorState error={photosQ.error} onRetry={photosQ.reload} compact title="照片列表没有加载出来" />
          ) : photos.length === 0 ? (
            <div className="rounded-card bg-chip/70 px-4 py-6 text-center text-[13px] text-muted">
              图库还是空的，
              <Link to="/gallery?upload=1" className="font-medium text-link hover:underline" onClick={onClose}>
                先上传一张照片
              </Link>
              。
            </div>
          ) : (
            <div className="grid max-h-[290px] grid-cols-3 gap-2 overflow-y-auto pr-1 sm:grid-cols-4 scroll-slim">
              {photos.map((p) => {
                const active = selected === p.id
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelected(active ? null : p.id)}
                    aria-pressed={active}
                    aria-label={`选择照片 ${p.title || '未命名'}`}
                    className={cx(
                      'group relative aspect-[4/3] overflow-hidden rounded-[18px] transition-all duration-200',
                      active ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-white' : 'hover:opacity-90',
                    )}
                  >
                    <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[18px]" className="h-full w-full" />
                    {active ? <span className="absolute top-1.5 right-1.5 size-3 rounded-full bg-primary ring-2 ring-white" aria-hidden="true" /> : null}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <Field label="随照片带一句话（可选）" htmlFor="home-airdrop-message">
          <Textarea
            id="home-airdrop-message"
            rows={3}
            maxLength={500}
            placeholder="例如：这是今天傍晚的云，想你也能看见。"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </Field>
        {target && !target.online ? (
          <p className="px-1 text-[12px] leading-5 text-quiet">相框当前不在线：照片会留在队列里，等它下次唤醒 / 轮询时显示。</p>
        ) : null}
      </div>
    </Modal>
  )
}

export default function HomePage() {
  useDocumentTitle('首页')
  const { user, quota } = useAuth()
  const navigate = useNavigate()
  const toast = useToast()
  const confirm = useConfirm()
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [airdropOpen, setAirdropOpen] = useState(false)
  const [airdropDevice, setAirdropDevice] = useState<string | null>(null)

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
  const dateLine = longDate()

  async function sendMessage(e: FormEvent) {
    e.preventDefault()
    if (!primary) {
      toast.info('还没有配对相框', '先去配对新相框，再回来给它留句话。')
      navigate('/pair')
      return
    }
    if (!message.trim() || sending) return
    setSending(true)
    try {
      const res = await api.post<ActionMessage>(`/devices/${primary.id}/airdrop`, { message: message.trim() })
      toast.success('已送到相框的下一张队列', res.message || '相框刷新后就会看到。')
      setMessage('')
      devicesQ.reload()
    } catch (err) {
      toast.error('发送没有成功', errorMessage(err))
    } finally {
      setSending(false)
    }
  }

  async function syncNow(device: DeviceSummary) {
    if (syncingId) return
    const ok = await confirm({
      title: `让「${device.name}」立即同步？`,
      message: '会发送一条同步门铃。相框在线时会立刻拉取；休眠时将在下次唤醒时执行，不会主动唤醒。',
      confirmLabel: '立即同步',
    })
    if (!ok) return
    setSyncingId(device.id)
    try {
      const res = await api.post<ActionMessage>(`/devices/${device.id}/sync-now`)
      toast.success(res.delivered_hint ? '门铃已送达相框' : '同步请求已记录', res.message || '')
      devicesQ.reload()
    } catch (err) {
      toast.error('同步门铃没有发出', errorMessage(err))
    } finally {
      setSyncingId(null)
    }
  }

  const quotaCategories = useMemo(() => {
    if (!quota?.by_category) return []
    const labels: Record<string, string> = {
      image: '照片原图',
      original: '原图',
      preview: '预览',
      thumb: '缩略图',
      thumbnail: '缩略图',
      frame: 'E6 渲染帧',
      voice: '语音',
      audio: '音频',
      video: '视频',
    }
    return Object.entries(quota.by_category)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => ({ label: labels[k] || k, value: v }))
  }, [quota])

  return (
    <div className="flex flex-col gap-8 md:gap-10">
      {/* ------------------------------------------------------------ Hero */}
      <section className="relative -mx-2 overflow-hidden rounded-[36px] px-2 pt-3 pb-1 sm:px-4 md:-mx-2 md:px-6 md:pt-6">
        <div className="glow pointer-events-none absolute top-[6%] right-[-6%] h-[420px] w-[620px] opacity-80" aria-hidden="true" />
        <div className="relative grid gap-8 xl:grid-cols-[1.12fr_0.88fr] xl:items-center">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
              <span className="font-medium">{dateLine}</span>
              {weather ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface/80 px-3 py-1.5 shadow-soft backdrop-blur">
                  <WeatherGlyph icon={weather.icon} className="size-4 text-ink" />
                  {weather.city} · {Math.round(weather.temperature_c)}°
                  <span className="text-quiet">{weather.condition}</span>
                </span>
              ) : weatherQ.loading ? (
                <span className="skeleton h-7 w-28 rounded-full" aria-hidden="true" />
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-chip px-3 py-1.5 text-quiet">
                  <Cloud className="size-4" aria-hidden="true" />
                  天气暂不可用
                </span>
              )}
            </div>

            <h1 className="mt-4 text-[32px] leading-[42px] font-[320] tracking-[-0.025em] text-ink sm:text-[40px] sm:leading-[52px] md:text-[46px] md:leading-[58px]">
              {greetingWord()}，{name}。
            </h1>
            <p className="mt-2 max-w-[46ch] text-[15px] leading-6 text-muted text-pretty md:text-[16px] md:leading-7">
              今天想让客厅的相框看到什么？挑一张照片，或者写一句话让它亮起来。
            </p>

            <form onSubmit={sendMessage} className="relative mt-6 max-w-[620px]">
              <div className="flex items-center gap-1 rounded-[32px] bg-surface py-2 pr-2 pl-2.5 shadow-[0_10px_40px_-16px_rgba(24,44,66,0.28),0_2px_8px_-4px_rgba(24,44,66,0.12)] transition-shadow focus-within:shadow-[0_10px_44px_-12px_rgba(24,44,66,0.36),0_0_0_2px_rgba(11,87,208,0.28)] md:pl-3">
                <button
                  type="button"
                  onClick={() => {
                    setAirdropDevice(primary?.id || null)
                    setAirdropOpen(true)
                  }}
                  aria-label="空投一张照片"
                  title="空投一张照片"
                  className="flex size-11 shrink-0 items-center justify-center rounded-full text-icon transition-colors hover:bg-chip hover:text-ink"
                >
                  <ImagePlus className="size-[20px]" aria-hidden="true" />
                </button>
                <label htmlFor="home-prompt" className="sr-only">
                  给相框留一句话
                </label>
                <input
                  id="home-prompt"
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  maxLength={500}
                  placeholder={primary ? '给相框写一句话，或点左侧选一张照片…' : '还没有相框？写句话，我们带你去配对…'}
                  className="h-11 min-w-0 flex-1 bg-transparent px-1 text-[15px] text-ink outline-none placeholder:text-quiet"
                />
                <button
                  type="submit"
                  aria-label="发送到相框"
                  disabled={sending}
                  className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary text-black transition-[background-color,transform] duration-200 hover:bg-primary-deep active:scale-95 disabled:opacity-60"
                >
                  {sending ? <RefreshCw className="size-[18px] animate-spin" aria-hidden="true" /> : <SendHorizontal className="size-[18px]" aria-hidden="true" />}
                </button>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 text-[12px] text-quiet">
                <span className="inline-flex items-center gap-1.5">
                  {primary ? (
                    <>
                      <span className={cx('size-1.5 rounded-full', primary.online ? 'bg-success' : 'bg-quiet')} aria-hidden="true" />
                      将发送到 {primary.name} · {primary.online ? '在线' : '休眠时会排队'}
                    </>
                  ) : (
                    <>
                      <QrCode className="size-3.5" aria-hidden="true" />
                      还没有配对的相框
                    </>
                  )}
                </span>
                <span className="hidden sm:inline">Enter 发送 · 一句话也会成为相框上的字幕</span>
              </div>
            </form>
          </div>

          {/* Device spotlight */}
          <div className="hidden xl:block">
            {devicesQ.loading && !devices ? (
              <div className="skeleton h-[330px] rounded-[40px]" />
            ) : primary ? (
              <div className="relative rounded-[40px] bg-surface p-3 shadow-[0_24px_60px_-32px_rgba(23,42,58,0.42)] transition-transform duration-500 hover:-translate-y-1">
                <div className="frame-ratio relative overflow-hidden rounded-[32px] bg-[#e9e4dd]">
                  {primary.current_asset?.preview_url ? (
                    <img
                      src={appUrl(primary.current_asset.preview_url)}
                      alt={primary.current_asset.title || '相框正在显示的照片'}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_45%,#f5efe6)] text-[#2c4c62]">
                      <Frame className="size-9" strokeWidth={1.4} aria-hidden="true" />
                      <span className="text-[13px]">还没有推送过照片</span>
                      <Link to="/studio" className="mt-1 inline-flex h-9 items-center gap-1.5 rounded-full bg-white/80 px-4 text-[12px] font-medium text-ink shadow-soft">
                        去创作台做一张
                        <ArrowRight className="size-3.5" aria-hidden="true" />
                      </Link>
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 via-black/15 to-transparent px-4 pt-12 pb-3.5">
                    <div className="flex items-end justify-between gap-3">
                      <div className="min-w-0 text-white">
                        <div className="flex items-center gap-2">
                          <span className="size-1.5 rounded-full bg-white/90" aria-hidden="true" />
                          <span className="text-[12px] text-white/85">相框此刻</span>
                        </div>
                        <p className="mt-0.5 truncate text-[17px] leading-6 font-[450]">{primary.name}</p>
                        <p className="truncate text-[12px] text-white/80">
                          {primary.current_asset?.title || '等待第一张照片'}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        <span className="inline-flex items-center gap-1 rounded-full bg-black/35 px-2.5 py-1 text-[11px] text-white backdrop-blur-md">
                          {primary.online ? <Wifi className="size-3" aria-hidden="true" /> : <WifiOff className="size-3" aria-hidden="true" />}
                          {primary.online ? '在线' : '休眠 / 离线'}
                        </span>
                        {primary.battery_percent !== null ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-black/35 px-2.5 py-1 text-[11px] text-white backdrop-blur-md">
                            <BatteryCharging className="size-3" aria-hidden="true" />
                            {primary.battery_percent}%
                            {primary.charging ? ' · 充电中' : ''}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 px-2 pt-3 pb-1">
                  <div className="min-w-0 text-[12px] text-quiet">
                    {primary.last_refresh_at ? `上次刷新 ${timeAgo(primary.last_refresh_at)}` : '尚未同步过'}
                    {primary.next_sync_at ? ` · 下次 ${fmtDateTime(primary.next_sync_at)}` : ''}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button variant="ghost" size="sm" onClick={() => void syncNow(primary)} loading={syncingId === primary.id}>
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      同步
                    </Button>
                    <Link
                      to={`/devices/${primary.id}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-full bg-chip px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong"
                    >
                      设备详情
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </div>
            ) : (
              <div className="relative overflow-hidden rounded-[40px] bg-surface p-7 shadow-soft">
                <div className="glow-soft absolute -top-20 -right-20 h-72 w-72" aria-hidden="true" />
                <div className="relative mb-5 flex h-[190px] items-center justify-center rounded-[28px] bg-canvas">
                  <div className="flex flex-col items-center gap-2 text-center">
                    <span className="flex size-14 items-center justify-center rounded-full bg-primary/45">
                      <Frame className="size-7 text-ink" strokeWidth={1.5} aria-hidden="true" />
                    </span>
                    <p className="text-[16px] font-[420] text-ink">让第一台相框亮起来</p>
                    <p className="max-w-[30ch] text-[12px] leading-5 text-quiet">在相框屏幕上生成 6 位配对码，回来输入即可认领。</p>
                  </div>
                </div>
                <Link
                  to="/pair"
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-full bg-primary text-[14px] font-medium text-black transition-colors hover:bg-primary-deep"
                >
                  <QrCode className="size-4" aria-hidden="true" />
                  开始配对
                </Link>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* --------------------------------------------------- Quick actions */}
      <section aria-labelledby="home-quick-title">
        <SectionHeader title={<span id="home-quick-title">快捷动作</span>} subtitle="把今天想留下的东西，一步步放到相框里。" />
        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Link to="/gallery?upload=1" className="group flex items-center gap-3.5 rounded-[26px] bg-surface p-4 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary text-black">
              <Upload className="size-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">上传照片</span>
              <span className="mt-0.5 block truncate text-[12px] text-quiet">原图、故事与语音</span>
            </span>
          </Link>
          <button
            type="button"
            onClick={() => {
              setAirdropDevice(primary?.id || null)
              setAirdropOpen(true)
            }}
            className="group flex items-center gap-3.5 rounded-[26px] bg-surface p-4 text-left shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float"
          >
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-chip text-ink">
              <ImagePlus className="size-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">空投一张</span>
              <span className="mt-0.5 block truncate text-[12px] text-quiet">插队到下一张</span>
            </span>
          </button>
          <Link to="/studio" className="group flex items-center gap-3.5 rounded-[26px] bg-surface p-4 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-chip text-ink">
              <Palette className="size-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">E6 创作台</span>
              <span className="mt-0.5 block truncate text-[12px] text-quiet">模板、调色与预览</span>
            </span>
          </Link>
          <Link to="/pair" className="group flex items-center gap-3.5 rounded-[26px] bg-surface p-4 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-chip text-ink">
              <QrCode className="size-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">配对新相框</span>
              <span className="mt-0.5 block truncate text-[12px] text-quiet">6 位码或邀请链接</span>
            </span>
          </Link>
        </div>
      </section>

      {/* --------------------------------------------- Recent + side column */}
      <div className="grid gap-8 lg:grid-cols-[1.35fr_0.65fr] lg:items-start">
        <section aria-labelledby="home-recent-title">
          <SectionHeader
            title={<span id="home-recent-title">最近照片</span>}
            subtitle={photos && photos.length > 0 ? `最新 ${photos.length} 张 · 点击查看详情` : '你上传的照片会出现在这里。'}
            action={
              <Link to="/gallery" className="inline-flex h-9 items-center gap-1 rounded-full px-3 text-[13px] font-medium text-link transition-colors hover:bg-[#eaf2fd]">
                全部图库
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            }
          />
          <div className="mt-4">
            {mediaQ.loading && !photos ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="skeleton aspect-[4/3] rounded-[24px]" />
                ))}
              </div>
            ) : mediaQ.error && !photos ? (
              <ErrorState error={mediaQ.error} onRetry={mediaQ.reload} title="最近照片没有加载出来" />
            ) : photos && photos.length > 0 ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {photos.map((p) => (
                  <Link
                    key={p.id}
                    to={`/gallery?asset=${encodeURIComponent(p.id)}`}
                    className="group relative block aspect-[4/3] overflow-hidden rounded-[24px] bg-chip shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float"
                  >
                    <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[24px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.04]" />
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent px-3 pt-8 pb-2.5">
                      <span className="line-clamp-1 text-[13px] font-medium text-white">{p.title || '未命名照片'}</span>
                    </span>
                    {p.is_favorite ? (
                      <span className="absolute top-2.5 right-2.5 flex size-7 items-center justify-center rounded-full bg-white/85 text-[#b04a3c] backdrop-blur" aria-label="已收藏">
                        ♥
                      </span>
                    ) : null}
                  </Link>
                ))}
              </div>
            ) : (
              <EmptyState
                icon={Images}
                title="图库还是空的"
                description="上传第一张照片，让它成为相框里的第一幅画面。"
                action={
                  <Link to="/gallery?upload=1" className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black hover:bg-primary-deep">
                    <Upload className="size-4" aria-hidden="true" />
                    上传照片
                  </Link>
                }
              />
            )}
          </div>
        </section>

        <aside className="flex flex-col gap-4">
          {/* Devices */}
          <CardBlock title="我的相框" action={devices && devices.length > 0 ? { to: '/devices', label: '全部设备' } : undefined}>
            {devicesQ.loading && !devices ? (
              <div className="flex flex-col gap-2">
                <div className="skeleton h-[62px] rounded-[20px]" />
                <div className="skeleton h-[62px] rounded-[20px]" />
              </div>
            ) : devicesQ.error && !devices ? (
              <ErrorState error={devicesQ.error} onRetry={devicesQ.reload} compact title="设备没有加载出来" />
            ) : devices && devices.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {devices.slice(0, 3).map((d) => (
                  <Link
                    key={d.id}
                    to={`/devices/${d.id}`}
                    className="group flex items-center gap-3 rounded-[22px] bg-canvas p-2.5 pr-3 transition-colors hover:bg-chip"
                  >
                    <Thumb
                      src={d.current_asset?.preview_url || null}
                      alt={d.current_asset?.title || d.name}
                      rounded="rounded-[16px]"
                      className="h-[54px] w-[72px] shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-[14px] font-medium text-ink">{d.name}</span>
                        {d.online ? <Badge tone="success" dot>在线</Badge> : <Badge tone="neutral" dot>休眠</Badge>}
                      </span>
                      <span className="mt-1 block truncate text-[12px] text-quiet">
                        {d.battery_percent !== null ? `电量 ${d.battery_percent}%` : '未上报电量'}
                        {d.next_sync_at ? ` · 下次同步 ${fmtTime(d.next_sync_at)}` : ''}
                      </span>
                    </span>
                    <ArrowRight className="size-4 shrink-0 text-icon transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </Link>
                ))}
                {devices.length > 3 ? <p className="px-2 pt-1 text-[12px] text-quiet">还有 {devices.length - 3} 台相框</p> : null}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3 rounded-[22px] bg-canvas px-4 py-5 text-center">
                <span className="flex size-11 items-center justify-center rounded-full bg-primary/45">
                  <Frame className="size-5 text-ink" aria-hidden="true" />
                </span>
                <div>
                  <p className="text-[14px] font-medium text-ink">还没有相框</p>
                  <p className="mt-0.5 text-[12px] leading-5 text-quiet">拿到相框屏幕上的 6 位配对码，就能把它带回家。</p>
                </div>
                <Link to="/pair" className="inline-flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                  <QrCode className="size-4" aria-hidden="true" />
                  开始配对
                </Link>
              </div>
            )}
          </CardBlock>

          {/* Weather */}
          <div className="rounded-card bg-surface p-5 shadow-soft">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-medium text-ink">今日天气</h2>
              <span className="text-[11px] text-quiet">Open-Meteo</span>
            </div>
            {weatherQ.loading && !weather ? (
              <div className="mt-4 flex items-center gap-4">
                <div className="skeleton size-12 rounded-full" />
                <div className="flex-1 space-y-2">
                  <div className="skeleton h-6 w-24 rounded-full" />
                  <div className="skeleton h-4 w-40 rounded-full" />
                </div>
              </div>
            ) : weather ? (
              <div className="mt-2">
                <div className="flex items-center gap-4">
                  <span className="flex size-12 items-center justify-center rounded-full bg-primary/40 text-ink">
                    <WeatherGlyph icon={weather.icon} className="size-6" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="tabular text-[32px] leading-none font-[320] text-ink">{Math.round(weather.temperature_c)}°</span>
                      <span className="text-[13px] text-muted">{weather.condition}</span>
                    </div>
                    <p className="mt-1 text-[12px] text-quiet">
                      {weather.city} · 体感 {weather.apparent_c !== null ? `${Math.round(weather.apparent_c)}°` : '—'} · 最高 {weather.high !== null ? `${Math.round(weather.high)}°` : '—'} / 最低 {weather.low !== null ? `${Math.round(weather.low)}°` : '—'}
                    </p>
                  </div>
                </div>
                {weather.dress_advice ? <p className="mt-3 rounded-[18px] bg-canvas px-3.5 py-2.5 text-[12px] leading-5 text-muted">{weather.dress_advice}</p> : null}
                <p className="mt-2 px-1 text-[11px] text-quiet">更新于 {fmtTime(weather.updated_at)} · 默认城市可在设备配置中修改</p>
              </div>
            ) : (
              <div className="mt-3 flex items-start gap-2.5 text-[13px] leading-5 text-muted">
                <Cloud className="mt-0.5 size-4 shrink-0 text-quiet" aria-hidden="true" />
                <span>
                  天气服务未启用或暂时不可用。
                  {weatherQ.error ? (
                    <button type="button" onClick={weatherQ.reload} className="ml-1 font-medium text-link hover:underline">
                      重试
                    </button>
                  ) : null}
                </span>
              </div>
            )}
          </div>

          {/* Quota */}
          <div className="rounded-card bg-surface p-5 shadow-soft">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-medium text-ink">存储空间</h2>
              <Link to="/account" className="rounded-full px-1 text-[12px] font-medium text-link hover:underline">
                用量详情
              </Link>
            </div>
            <QuotaMeter quota={quota} detailed />
            {quotaCategories.length > 0 ? (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {quotaCategories.map((c) => (
                  <span key={c.label} className="inline-flex items-center gap-1 rounded-full bg-canvas px-2.5 py-1 text-[11px] text-muted">
                    {c.label} <span className="tabular text-quiet">{fmtBytes(c.value)}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {quota && !quota.unlimited && quota.level !== 'normal' ? (
              <InlineNotice tone={quota.level === 'warning' ? 'warn' : 'danger'} className="mt-3" title={quota.level === 'warning' ? '空间快用完了' : '空间已满或即将用尽'}>
                可以清理回收站里的照片，或前往账户查看分类用量。
              </InlineNotice>
            ) : null}
          </div>

          {weatherQ.error && weather ? (
            <p className="px-1 text-[11px] text-quiet">天气数据可能不是最新。</p>
          ) : null}
        </aside>
      </div>

      <QuickAirdropModal
        open={airdropOpen}
        onClose={() => setAirdropOpen(false)}
        devices={devices || []}
        initialDeviceId={airdropDevice}
        onDone={() => devicesQ.reload()}
      />
    </div>
  )
}

function CardBlock({
  title,
  action,
  children,
}: {
  title: string
  action?: { to: string; label: string }
  children: React.ReactNode
}) {
  return (
    <div className="rounded-card bg-surface p-5 shadow-soft">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-[15px] font-medium text-ink">{title}</h2>
        {action ? (
          <Link to={action.to} className="rounded-full px-1 text-[12px] font-medium text-link hover:underline">
            {action.label}
          </Link>
        ) : null}
      </div>
      {children}
    </div>
  )
}
