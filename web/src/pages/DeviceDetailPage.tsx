import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  Activity,
  ArrowLeft,
  BatteryCharging,
  Bell,
  BookOpen,
  Bot,
  ChevronRight,
  Clock3,
  Cpu,
  HardDrive,
  Heart,
  LayoutDashboard,
  ListMusic,
  LoaderCircle,
  Lock,
  LockOpen,
  MoreHorizontal,
  Palette,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  SendHorizontal,
  SkipBack,
  SkipForward,
  Trash2,
  Unplug,
  Users,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react'
import {
  Badge,
  Button,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
  Select,
  Tabs,
  Textarea,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { ActionSheetRow } from '../components/ActionSheet'
import { DeviceAirdropModal } from '../components/device/DeviceAirdropModal'
import { DeviceFrame, orientationLabel, photoOrientation } from '../components/device/DeviceFrame'
import { DeviceGuideModal } from '../components/device/DeviceGuideModal'
import {
  DeviceAudioModal,
  DeviceDisplayModal,
  DeviceHardwareModal,
  DeviceScheduleModal,
} from '../components/device/DeviceConfigModals'
import { DeviceDataPanel } from '../components/device/DeviceDataPanel'
import { DevicePlaybackModal } from '../components/device/DevicePlaybackModal'
import { DeliveryProgress } from '../components/device/DeliveryProgress'
import { DeviceSharePanel } from '../components/device/DeviceSharePanel'
import { DeviceStoragePanel } from '../components/device/DeviceStoragePanel'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime, fromLocalInput, toLocalInput } from '../lib/format'
import { useAsync, useDocumentTitle, useIsMobile } from '../lib/hooks'
import { devicePresence, nextWakeLabel, presenceLabel as presenceText } from '../lib/devicePresence'
import type {
  ActionMessage,
  Announcement,
  DeviceConfigResponse,
  DeviceDetail,
  DeviceQueueResponse,
  DeviceRole,
  DeviceStateResponse,
  DeviceSummary,
  VoiceClip,
} from '../lib/types'

type DevTab = 'overview' | 'storage' | 'data' | 'share'
type ActiveModal = null | 'display' | 'playback' | 'schedule' | 'audio' | 'announcements' | 'hardware'

const PLAY_ORDER_LABEL: Record<string, string> = {
  weighted: '加权随机',
  shuffle: '随机循环',
  sequential: '顺序循环',
  recent: '最新优先',
}

const nowMs = (): number => Date.now()

const LOCK_DURATIONS = [
  { id: '1h', label: '1 小时', ms: 60 * 60 * 1000 },
  { id: '6h', label: '6 小时', ms: 6 * 60 * 60 * 1000 },
  { id: '24h', label: '24 小时', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', label: '7 天', ms: 7 * 24 * 60 * 60 * 1000 },
  { id: 'forever', label: '持续锁定', ms: 0 },
]

function formatIntervalLabel(ch?: { mode?: string; interval_minutes?: number; daily_times?: string[] }): string {
  if (!ch?.mode) return '未设置'
  if (ch.mode === 'manual') return '仅手动'
  if (ch.mode === 'daily') return `每日 ${ch.daily_times?.length || 0} 次`
  const m = ch.interval_minutes || 60
  return m >= 60 && m % 60 === 0 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`
}

function LaunchRow({
  icon: Icon,
  label,
  value,
  onClick,
  to,
  className = '',
}: {
  icon: typeof Palette
  label: string
  value: string
  onClick?: () => void
  to?: string
  className?: string
}) {
  const inner = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[12px] squircle bg-canvas text-ink">
        <Icon className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 text-[14px] font-medium text-ink">{label}</span>
      {value ? <span className="max-w-[44%] truncate text-[12px] text-quiet">{value}</span> : null}
      <ChevronRight className="size-4 shrink-0 text-icon" aria-hidden="true" />
    </>
  )
  const cls = `flex w-full items-center gap-3 rounded-[16px] squircle px-3 py-3 text-left transition-colors hover:bg-canvas ${className}`.trim()
  if (to) {
    return (
      <Link to={to} className={cls}>
        {inner}
      </Link>
    )
  }
  return (
    <button type="button" onClick={onClick} className={cls}>
      {inner}
    </button>
  )
}

function FrameAction({
  label,
  onClick,
  children,
  disabled = false,
  loading = false,
  active = false,
  pressed,
  ariaLabel,
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
  disabled?: boolean
  loading?: boolean
  active?: boolean
  pressed?: boolean
  ariaLabel?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-pressed={pressed}
      aria-label={ariaLabel}
      className={cx(
        'flex min-h-[52px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[14px] squircle px-1 py-1.5 text-[10.5px] leading-3.5 transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.94] disabled:opacity-40',
        active ? 'bg-primary/65 text-black shadow-[0_1px_2px_rgba(23,42,58,0.06)]' : 'text-ink active:bg-surface hover:bg-surface',
      )}
    >
      {loading ? <LoaderCircle className="size-[18px] animate-spin" aria-hidden="true" /> : children}
      <span className="max-w-full truncate">{label}</span>
    </button>
  )
}

export default function DeviceDetailPage() {
  const { id } = useParams<{ id: string }>()
  const deviceId = id || ''
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const confirm = useConfirm()
  const isMobile = useIsMobile()
  const [searchParams, setSearchParams] = useSearchParams()
  const devicesHref = '/devices'
  const cameFromDevices = (location.state as { fromDevices?: boolean } | null)?.fromDevices === true && location.key !== 'default'
  function returnToDevices() {
    if (cameFromDevices) navigate(-1)
    else navigate(devicesHref, { replace: true })
  }
  function goBackToDevices(event: MouseEvent<HTMLAnchorElement>) {
    if (!cameFromDevices || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(-1)
  }

  const detailQ = useAsync((signal) => api.get<DeviceDetail>(`/devices/${deviceId}`, { signal }), `device-detail-${deviceId}`, { enabled: !!deviceId })
  const stateQ = useAsync((signal) => api.get<DeviceStateResponse>(`/devices/${deviceId}/state`, { signal, query: { hours: 24 } }), `device-state-${deviceId}`, { enabled: !!deviceId })
  const configQ = useAsync((signal) => api.get<DeviceConfigResponse>(`/devices/${deviceId}/config`, { signal }), `device-cfg-${deviceId}`, { enabled: !!deviceId })
  const queueQ = useAsync((signal) => api.get<DeviceQueueResponse>(`/devices/${deviceId}/queue`, { signal, query: { limit: 12 } }), `device-queue-${deviceId}`, { enabled: !!deviceId })
  const annQ = useAsync((signal) => api.get<{ items: Announcement[] }>(`/devices/${deviceId}/announcements`, { signal }), `device-announcements-${deviceId}`, { enabled: !!deviceId })

  const detail = detailQ.data
  const state = stateQ.data ?? detail?.state ?? null
  const config = configQ.data ?? null
  const queue = queueQ.data ?? null
  const role: DeviceRole = detail?.role ?? stateQ.data?.role ?? 'viewer'
  const isOwner = role === 'owner'
  const canManage = role === 'owner' || role === 'manager'
  const canSend = canManage || role === 'sender'

  const [activeModal, setActiveModal] = useState<ActiveModal>(null)
  const [guideOpen, setGuideOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [airdropOpen, setAirdropOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editName, setEditName] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [lockOpen, setLockOpen] = useState(false)
  const [lockDuration, setLockDuration] = useState('24h')
  const [lockBusy, setLockBusy] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [playBusy, setPlayBusy] = useState<string | null>(null)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const [unlocking, setUnlocking] = useState(false)
  const [cancellingTakeover, setCancellingTakeover] = useState<string | null>(null)
  const [commandBusy, setCommandBusy] = useState<string | null>(null)
  const [unbindBusy, setUnbindBusy] = useState(false)
  const [recentDeliveryPlanId, setRecentDeliveryPlanId] = useState<string | null>(null)

  // Announcements modal state
  const [annTitle, setAnnTitle] = useState('')
  const [annText, setAnnText] = useState('')
  const [annRunAt, setAnnRunAt] = useState(() => toLocalInput(new Date(nowMs() + 60 * 60 * 1000).toISOString()))
  const [annVoiceId, setAnnVoiceId] = useState('')
  const [annCreating, setAnnCreating] = useState(false)
  const [cancellingAnn, setCancellingAnn] = useState<string | null>(null)
  const voiceQ = useAsync((signal) => api.get<{ items: VoiceClip[] }>('/voice', { signal }), 'device-ann-voice', { enabled: activeModal === 'announcements' })

  const announcements = useMemo(() => annQ.data?.items ?? [], [annQ.data])
  const pendingAnn = useMemo(() => announcements.filter((a) => a.status === 'pending'), [announcements])
  const voiceClips = useMemo(() => (voiceQ.data?.items ?? []).filter((c) => c.status === 'ready'), [voiceQ.data])

  const rawTab = searchParams.get('tab')
  const tab: DevTab = rawTab === 'data' || rawTab === 'share' || rawTab === 'storage' ? rawTab : 'overview'
  const setTab = (next: DevTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'overview') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  // Support deep link ?tab=config by opening the Display modal automatically.
  useEffect(() => {
    if (rawTab === 'config') {
      setActiveModal('display')
      const params = new URLSearchParams(searchParams)
      params.delete('tab')
      setSearchParams(params, { replace: true })
    }
  }, [rawTab, searchParams, setSearchParams])

  // Periodic background refresh — poll faster (4s) while an airdrop/push is in flight
  const reloadState = stateQ.reload
  const reloadDetail = detailQ.reload
  const reloadQueue = queueQ.reload
  const hasInFlightDisplay = Boolean(
    (queue && queue.pending_takeovers.length > 0) ||
      (state?.current_plan && ['planned', 'delivered'].includes(state.current_plan.status)),
  )
  useEffect(() => {
    if (!deviceId) return
    const ms = hasInFlightDisplay ? 4000 : 25000
    const refreshAll = () => {
      reloadState()
      reloadDetail()
      reloadQueue()
    }
    const timer = window.setInterval(() => {
      if (document.hidden) return
      refreshAll()
    }, ms)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshAll()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [deviceId, hasInFlightDisplay, reloadState, reloadDetail, reloadQueue])

  useDocumentTitle(detail?.name || '设备')

  if (detailQ.loading && !detail) {
    return (
      <div className="flex flex-col gap-5">
        <div className="skeleton h-8 w-44 rounded-full" />
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.2fr)_minmax(300px,0.8fr)]">
          <div className="skeleton aspect-[5/3] rounded-[24px] squircle" />
          <div className="skeleton h-[340px] rounded-[24px] squircle" />
        </div>
      </div>
    )
  }

  if (detailQ.error && !detail) {
    return (
      <div className="flex flex-col gap-4">
        <Link replace={!cameFromDevices} to={devicesHref} onClick={goBackToDevices} className="inline-flex w-fit items-center gap-1.5 text-[13px] text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          设备
        </Link>
        <ErrorState error={detailQ.error} onRetry={detailQ.reload} title="设备加载失败" />
      </div>
    )
  }

  if (!detail) return null

  const presence = devicePresence({
    online: state?.online ?? detail.online,
    recently_synced: state?.recently_synced ?? detail.recently_synced,
    presence: state?.presence ?? detail.presence,
  })
  const presenceLabel = presenceText(presence)
  const currentAsset = state?.current_asset ?? detail.current_asset
  const currentFrame = state?.current_frame ?? detail.current_frame ?? null
  const lockedAsset = state?.locked_asset ?? detail.locked_asset ?? null
  const battery = state?.battery_percent ?? detail.battery_percent
  const charging = state?.charging ?? detail.charging
  const audioOn = config?.settings.audio?.speaker_enabled ?? detail.audio_enabled ?? true
  const volume = config?.settings.audio?.volume ?? detail.volume ?? 55
  const displaySummary = orientationLabel(currentFrame?.orientation_deg ?? config?.settings.display?.orientation_deg)
  const activeChannel = (state?.power_source || detail.power_source) === 'usb' ? config?.settings.refresh?.usb : config?.settings.refresh?.battery
  const scheduleSummary = formatIntervalLabel(activeChannel || config?.settings.refresh?.battery)
  const playbackSummary = (() => {
    if (!queue) return ''
    const playback = queue.playback
    if (playback.source === 'storage_library') return '储存卡照片库'
    const sourceAlbums = playback.source_album_ids?.length ?? 0
    const pinnedPhotos = playback.asset_ids?.length ?? 0
    if (sourceAlbums === 0 && pinnedPhotos === 1) return '单图播放'
    const order = PLAY_ORDER_LABEL[playback.order] || playback.order || '轮播'
    if (sourceAlbums === 0 && pinnedPhotos === 0) return `全部可用照片 · ${order}`
    const parts: string[] = []
    if (sourceAlbums > 0) parts.push(`${sourceAlbums} 本相册`)
    if (pinnedPhotos > 0) parts.push(`${pinnedPhotos} 张单图`)
    return `${parts.join(' + ')} · ${order}`
  })()
  const aiEnabled = config?.settings.ai?.enabled ?? detail.ai_enabled ?? false
  const activeDeliveryPlanId =
    state?.current_plan && ['planned', 'delivered'].includes(state.current_plan.status)
      ? state.current_plan.id
      : recentDeliveryPlanId

  function refreshAll() {
    detailQ.reload()
    stateQ.reload()
    configQ.reload()
    queueQ.reload()
    annQ.reload()
  }

  async function syncNow() {
    if (syncing || !canSend) return
    setSyncing(true)
    try {
      const res = await api.post<ActionMessage>(`/devices/${deviceId}/sync-now`)
      if (res.delivered_hint) {
        toast.success('已通知相框同步', '电子墨水屏刷新约需 30–60 秒（随温度变化），完成后画面会自动更新，无需重复点击。')
      }
      else toast.info('同步已排队', res.message || '')
      refreshAll()
    } catch (err) {
      toast.error('同步失败', errorMessage(err))
    } finally {
      setSyncing(false)
    }
  }

  async function toggleVoiceQuick() {
    if (voiceBusy || !canManage) return
    setVoiceBusy(true)
    const next = !audioOn
    try {
      await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        settings: { audio: { speaker_enabled: next } },
      })
      toast.success(next ? '设备语音已开启' : '设备语音已关闭')
      configQ.reload()
      detailQ.reload()
    } catch (err) {
      toast.error('语音切换失败', errorMessage(err))
    } finally {
      setVoiceBusy(false)
    }
  }

  async function playback(action: 'next' | 'previous') {
    if (playBusy || !canSend) return
    setPlayBusy(action)
    try {
      await api.post(`/devices/${deviceId}/playback/${action}`)
      toast.success(action === 'next' ? '已排入下一张' : '已排入上一张')
      queueQ.reload()
      stateQ.reload()
    } catch (err) {
      toast.error('切图失败', errorMessage(err))
    } finally {
      setPlayBusy(null)
    }
  }

  async function favoriteCurrent() {
    if (playBusy || !canSend || !currentAsset) return
    setPlayBusy('favorite')
    try {
      const res = await api.post<{ is_favorite: boolean }>(`/devices/${deviceId}/playback/favorite`)
      toast.success(res.is_favorite ? '已收藏' : '已取消收藏')
      stateQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    } finally {
      setPlayBusy(null)
    }
  }

  async function submitLock() {
    if (lockBusy || !canSend) return
    setLockBusy(true)
    try {
      const found = LOCK_DURATIONS.find((d) => d.id === lockDuration) ?? LOCK_DURATIONS[2]
      const payload: { lock_expires_at?: string } = {}
      if (found.ms > 0) payload.lock_expires_at = new Date(nowMs() + found.ms).toISOString()
      await api.post(`/devices/${deviceId}/playback/lock`, payload)
      toast.success('已锁定画面')
      setLockOpen(false)
      refreshAll()
    } catch (err) {
      toast.error('锁定失败', errorMessage(err))
    } finally {
      setLockBusy(false)
    }
  }

  async function unlockCurrent() {
    if (unlocking || !canSend) return
    setUnlocking(true)
    try {
      await api.post(`/devices/${deviceId}/playback/unlock`)
      toast.success('已解除锁定')
      refreshAll()
    } catch (err) {
      toast.error('解锁失败', errorMessage(err))
    } finally {
      setUnlocking(false)
    }
  }

  async function playQueuedAssetNow(assetId: string, title?: string | null) {
    if (!canSend || playBusy) return
    setPlayBusy(assetId)
    try {
      await api.post(`/devices/${deviceId}/airdrop`, { asset_id: assetId, priority: 85 })
      toast.success(`「${title || '照片'}」已插播到下一张`)
      queueQ.reload()
    } catch (err) {
      toast.error('插播失败', errorMessage(err))
    } finally {
      setPlayBusy(null)
    }
  }

  async function cancelTakeover(takeoverId: string) {
    if (cancellingTakeover) return
    setCancellingTakeover(takeoverId)
    try {
      await api.delete(`/devices/${deviceId}/takeovers/${takeoverId}`)
      toast.success('已撤回')
      queueQ.reload()
      stateQ.reload()
    } catch (err) {
      toast.error('撤回失败', errorMessage(err))
    } finally {
      setCancellingTakeover(null)
    }
  }

  async function createAnnouncement(e: FormEvent) {
    e.preventDefault()
    if (annCreating || !canSend) return
    if (!annTitle.trim() && !annText.trim() && !annVoiceId) {
      toast.error('请填写标题、正文或选择语音')
      return
    }
    const iso = fromLocalInput(annRunAt)
    if (!iso) {
      toast.error('时间格式无效')
      return
    }
    setAnnCreating(true)
    try {
      await api.post(`/devices/${deviceId}/announcements`, {
        title: annTitle.trim(),
        text: annText.trim(),
        kind: 'reminder',
        run_at: iso,
        voice_clip_id: annVoiceId || undefined,
      })
      toast.success('提醒已排期')
      setAnnTitle('')
      setAnnText('')
      setAnnVoiceId('')
      annQ.reload()
    } catch (err) {
      toast.error('创建失败', errorMessage(err))
    } finally {
      setAnnCreating(false)
    }
  }

  async function cancelAnnouncement(a: Announcement) {
    if (cancellingAnn) return
    setCancellingAnn(a.id)
    try {
      await api.delete(`/devices/${deviceId}/announcements/${a.id}`)
      toast.success('已取消')
      annQ.reload()
    } catch (err) {
      toast.error('取消失败', errorMessage(err))
    } finally {
      setCancellingAnn(null)
    }
  }

  async function saveDeviceInfo(e: FormEvent) {
    e.preventDefault()
    if (editSaving || !canManage) return
    const name = editName.trim()
    if (!name) {
      setEditError('名称不能为空')
      return
    }
    setEditSaving(true)
    setEditError(null)
    try {
      await api.patch<DeviceSummary>(`/devices/${deviceId}`, { name })
      toast.success('已更新')
      setEditOpen(false)
      detailQ.reload()
    } catch (err) {
      setEditError(errorMessage(err))
    } finally {
      setEditSaving(false)
    }
  }

  async function runCommand(type: 'display.refresh' | 'display.test_pattern' | 'cache.clear' | 'device.reboot') {
    if (commandBusy || !canSend) return
    if (type === 'device.reboot' || type === 'cache.clear') {
      const ok = await confirm({
        title: type === 'device.reboot' ? '重启相框？' : '清除缓存？',
        message: '命令将在下次同步时执行。',
        confirmLabel: '确认',
        tone: 'danger',
      })
      if (!ok) return
    }
    setCommandBusy(type)
    try {
      await api.post(`/devices/${deviceId}/commands`, { type })
      toast.success('命令已入队')
    } catch (err) {
      toast.error('发送失败', errorMessage(err))
    } finally {
      setCommandBusy(null)
    }
  }

  async function unbind() {
    if (unbindBusy || !isOwner) return
    const ok = await confirm({
      title: `解绑「${detail?.name || '相框'}」？`,
      message: '解绑后需重新配网认领，此操作不可撤销。',
      confirmLabel: '解绑',
      tone: 'danger',
    })
    if (!ok) return
    setUnbindBusy(true)
    try {
      await api.post(`/devices/${deviceId}/unbind`)
      toast.success('已解绑')
      setActiveModal(null)
      returnToDevices()
    } catch (err) {
      toast.error('解绑失败', errorMessage(err))
    } finally {
      setUnbindBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Phone: one compact, iOS-style title bar. Everything secondary lives in the ••• sheet. */}
      <div className="-mt-1 flex items-center gap-1 md:hidden">
        <Link
          replace={!cameFromDevices}
          to={devicesHref}
          onClick={goBackToDevices}
          aria-label="返回设备"
          className="-ml-2 flex size-10 shrink-0 items-center justify-center rounded-full text-ink transition-colors active:bg-chip"
        >
          <ArrowLeft className="size-5" strokeWidth={2} aria-hidden="true" />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[25px] leading-8 font-[500] tracking-[-0.025em] text-ink">{detail.name}</h1>
          <p className="mt-0.5 flex items-center gap-1.5 text-[12px] leading-4 text-quiet">
            <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden="true">
              {presence === 'online' ? <span className="presence-ring absolute inset-0 rounded-full bg-success" /> : null}
              <span
                className={cx('relative size-1.5 rounded-full', presence === 'online' ? 'bg-success' : presence === 'sleeping' ? 'bg-warn' : 'bg-quiet')}
              />
            </span>
            <span>{presenceLabel}</span>
            {presence === 'sleeping' ? <span>· {nextWakeLabel(state?.next_sync_at ?? detail.next_sync_at)}</span> : null}
            {battery !== null && battery !== undefined ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular">{battery}%</span>
              </>
            ) : null}
            {charging ? <span className="text-success">充电中</span> : null}
          </p>
        </div>
        {canSend ? (
          <button
            type="button"
            onClick={() => setAirdropOpen(true)}
            className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-primary px-3.5 text-[13px] font-medium text-black transition-colors active:bg-primary-deep"
          >
            <SendHorizontal className="size-4" aria-hidden="true" />
            投送
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          aria-label="更多操作"
          aria-haspopup="dialog"
          className="flex size-10 shrink-0 items-center justify-center rounded-full text-ink transition-colors hover:bg-chip active:bg-chip"
        >
          <MoreHorizontal className="size-5" aria-hidden="true" />
        </button>
      </div>

      <div className="hidden flex-col gap-5 md:flex">
        <Link replace={!cameFromDevices} to={devicesHref} onClick={goBackToDevices} className="inline-flex w-fit items-center gap-1.5 text-[13px] text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          设备
        </Link>

        <PageHeader
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span>{detail.name}</span>
              {canManage ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditName(detail.name)
                    setEditError(null)
                    setEditOpen(true)
                  }}
                  aria-label="重命名"
                  className="flex size-8 items-center justify-center rounded-full bg-chip text-muted hover:bg-chip-strong hover:text-ink"
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </span>
          }
          actions={
            <>
              <span
                className={cx(
                  'inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium',
                  presence === 'online' ? 'bg-success-soft text-success' : presence === 'sleeping' ? 'bg-warn-soft text-warn' : 'bg-chip text-muted',
                )}
                title={presence === 'sleeping' ? nextWakeLabel(state?.next_sync_at ?? detail.next_sync_at) : undefined}
              >
                {presence === 'online' ? (
                  <span className="relative flex size-2 items-center justify-center" aria-hidden="true">
                    <span className="presence-ring absolute inset-0 rounded-full bg-success" />
                    <span className="relative size-1.5 rounded-full bg-success" />
                  </span>
                ) : (
                  <WifiOff className="size-3.5" aria-hidden="true" />
                )}
                {presenceLabel}
              </span>
              {battery !== null && battery !== undefined ? (
                <span className="tabular inline-flex h-9 items-center gap-1 rounded-full bg-surface px-3 text-[12px] text-muted shadow-soft">
                  <BatteryCharging className={cx('size-3.5', charging ? 'text-success' : 'text-icon')} aria-hidden="true" />
                  {battery}%
                </span>
              ) : null}
              <Button variant="secondary" size="sm" onClick={() => setGuideOpen(true)} aria-haspopup="dialog">
                <BookOpen className="size-3.5" aria-hidden="true" />
                操作说明
              </Button>
              {canSend ? (
                <Button variant="secondary" size="sm" onClick={() => void syncNow()} loading={syncing}>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  同步
                </Button>
              ) : null}
              {canSend ? (
                <Button variant="primary" size="sm" onClick={() => setAirdropOpen(true)}>
                  <SendHorizontal className="size-3.5" aria-hidden="true" />
                  投送
                </Button>
              ) : null}
            </>
          }
        />
      </div>

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="设备操作" size="sm">
        <div className="-mx-1 flex flex-col gap-0.5 pb-1">
          {canSend ? (
            <ActionSheetRow
              icon={RefreshCw}
              label="立即同步"
              description={syncing ? '正在通知相框…' : '让相框马上检查新内容；墨水屏刷新约需 30–60 秒'}
              loading={syncing}
              onClick={() => {
                setMoreOpen(false)
                void syncNow()
              }}
            />
          ) : null}
          {canManage ? (
            <ActionSheetRow
              icon={Pencil}
              label="重命名设备"
              onClick={() => {
                setMoreOpen(false)
                setEditName(detail.name)
                setEditError(null)
                setEditOpen(true)
              }}
            />
          ) : null}
          <ActionSheetRow
            icon={ListMusic}
            label="播放内容"
            description={playbackSummary || '选择照片与播放方式'}
            onClick={() => {
              setMoreOpen(false)
              setActiveModal('playback')
            }}
          />
          <ActionSheetRow
            icon={HardDrive}
            label="储存卡"
            onClick={() => {
              setMoreOpen(false)
              setTab('storage')
            }}
          />
          <ActionSheetRow
            icon={Clock3}
            label="切图间隔"
            description={scheduleSummary}
            onClick={() => {
              setMoreOpen(false)
              setActiveModal('schedule')
            }}
          />
          <ActionSheetRow
            icon={audioOn ? Volume2 : VolumeX}
            label="语音与音量"
            description={audioOn ? `开 · ${volume}%` : '关闭'}
            onClick={() => {
              setMoreOpen(false)
              setActiveModal('audio')
            }}
          />
          <ActionSheetRow
            icon={Cpu}
            label="硬件与维护"
            description={detail.firmware_version || '按键、重启与信息'}
            onClick={() => {
              setMoreOpen(false)
              setActiveModal('hardware')
            }}
          />
          <ActionSheetRow
            icon={BookOpen}
            label="操作说明"
            description="配网、配对与实体按键"
            onClick={() => {
              setMoreOpen(false)
              setGuideOpen(true)
            }}
          />
          {isOwner ? (
            <ActionSheetRow
              icon={Unplug}
              label="解绑设备"
              description="解绑后从列表移除，需重新配对"
              tone="danger"
              loading={unbindBusy}
              onClick={() => {
                setMoreOpen(false)
                void unbind()
              }}
            />
          ) : null}
        </div>
      </Modal>

      {state?.config_apply_error ? (
        <InlineNotice tone="danger" title="配置应用失败">
          {state.config_apply_error}
        </InlineNotice>
      ) : null}
      {activeDeliveryPlanId ? (
        <DeliveryProgress
          deviceId={deviceId || ''}
          planId={activeDeliveryPlanId}
          onSettled={(phase) => {
            setRecentDeliveryPlanId(activeDeliveryPlanId)
            if (phase === 'applied' || phase === 'failed') refreshAll()
          }}
        />
      ) : null}

      <Tabs<DevTab>
        ariaLabel="设备视图"
        value={tab}
        onChange={setTab}
        stretch
        hideIconOnMobile
        items={[
          { id: 'overview', label: '总览', icon: LayoutDashboard },
          { id: 'storage', label: '储存卡', icon: HardDrive },
          { id: 'data', label: '数据', icon: Activity, count: detail.open_alerts > 0 ? detail.open_alerts : undefined },
          { id: 'share', label: '共享', icon: Users },
        ]}
      />

      {tab === 'overview' ? (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.22fr)_minmax(310px,0.78fr)] xl:items-start">
          {/* Left: Current Frame + Controls + Playback Queue */}
          <div className="flex min-w-0 flex-col gap-5">
            {/* Hero Current Frame */}
            <section className="rounded-[30px] squircle bg-surface p-2 shadow-soft md:rounded-[26px] md:p-4">
              <div className="gallery-pedestal flex min-h-[260px] items-center justify-center rounded-[24px] squircle px-5 py-6 md:rounded-[18px] md:px-8 md:py-8">
                <DeviceFrame
                  src={currentFrame?.preview_url || currentAsset?.preview_url || null}
                  fallbackSrc={currentAsset?.preview_url || null}
                  rendered={Boolean(currentFrame?.preview_url)}
                  refreshing={hasInFlightDisplay}
                  alt={currentAsset?.title || '当前画面'}
                  orientation={currentFrame?.orientation_deg ?? photoOrientation(currentAsset?.width, currentAsset?.height)}
                  className={
                    (currentFrame?.orientation_deg ?? photoOrientation(currentAsset?.width, currentAsset?.height)) === 90 ||
                    (currentFrame?.orientation_deg ?? photoOrientation(currentAsset?.width, currentAsset?.height)) === 270
                      ? 'max-w-[340px]'
                      : 'max-w-[520px]'
                  }
                />
              </div>

              <div className="mt-3 flex items-center justify-between gap-2 px-1.5 md:px-1">
                <p className="min-w-0 flex-1 truncate text-[13px] leading-5 text-muted">{currentAsset?.title || '等待画面'}</p>
                {lockedAsset ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-warn">
                    <Lock className="size-3.5" aria-hidden="true" />
                    已锁定
                  </span>
                ) : null}
              </div>

              {canSend || canManage ? (
                <div className="mt-2 flex items-stretch gap-0.5 rounded-[18px] bg-canvas p-1 md:mt-3 md:gap-1" role="group" aria-label="画面控制">
                  {canSend ? (
                    <>
                      <FrameAction
                        label="上一张"
                        onClick={() => void playback('previous')}
                        loading={playBusy === 'previous'}
                        disabled={playBusy !== null}
                      >
                        <SkipBack className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />
                      </FrameAction>
                      <FrameAction
                        label="下一张"
                        onClick={() => void playback('next')}
                        loading={playBusy === 'next'}
                        disabled={playBusy !== null}
                      >
                        <SkipForward className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />
                      </FrameAction>
                      <FrameAction
                        label="收藏"
                        onClick={() => void favoriteCurrent()}
                        disabled={!currentAsset || playBusy !== null}
                        ariaLabel="收藏当前照片"
                      >
                        <Heart className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />
                      </FrameAction>
                      {lockedAsset ? (
                        <FrameAction
                          label="解锁"
                          onClick={() => void unlockCurrent()}
                          loading={unlocking}
                          active
                        >
                          <LockOpen className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />
                        </FrameAction>
                      ) : (
                        <FrameAction
                          label="锁定"
                          onClick={() => setLockOpen(true)}
                          disabled={!currentAsset}
                          ariaLabel="锁定当前画面"
                        >
                          <Lock className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />
                        </FrameAction>
                      )}
                    </>
                  ) : null}
                  {canManage ? (
                    <FrameAction
                      label={audioOn ? '语音开' : '语音关'}
                      onClick={() => void toggleVoiceQuick()}
                      disabled={voiceBusy}
                      pressed={audioOn}
                      active={audioOn}
                      ariaLabel={audioOn ? `语音已开启，音量 ${volume}%。点击关闭` : '语音已关闭。点击开启'}
                    >
                      {audioOn ? <Volume2 className="size-[19px]" strokeWidth={1.9} aria-hidden="true" /> : <VolumeX className="size-[19px]" strokeWidth={1.9} aria-hidden="true" />}
                    </FrameAction>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* What the frame will play next */}
            <section className="rounded-[24px] squircle bg-surface p-4 shadow-soft md:p-5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-[16px] font-medium text-ink">接下来播放</h2>
                  {queue || playbackSummary ? (
                    <p className="mt-0.5 truncate text-[12px] leading-4 text-quiet">
                      {[queue ? `${queue.total_eligible} 张` : null, playbackSummary || null].filter(Boolean).join(' · ')}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {canManage ? (
                    <button
                      type="button"
                      onClick={() => setActiveModal('playback')}
                      className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-[13px] font-medium text-link transition-colors hover:bg-canvas"
                    >
                      <ListMusic className="size-3.5" aria-hidden="true" />
                      播放设置
                    </button>
                  ) : null}
                  {!isMobile ? (
                    <IconButton label="刷新队列" size="sm" onClick={queueQ.reload} className="h-8 w-8">
                      <RefreshCw className={cx('size-3.5', queueQ.loading && 'animate-spin')} aria-hidden="true" />
                    </IconButton>
                  ) : null}
                </div>
              </div>

              {/* Pending takeovers */}
              {queue && queue.pending_takeovers.length > 0 ? (
                <div className="mt-3 flex flex-col gap-1.5">
                  {queue.pending_takeovers.map((t) => (
                    <div key={t.id} className="flex items-center gap-3 rounded-[16px] squircle bg-[#eef6ff] px-3 py-2">
                      {t.thumbnail_url ? (
                        <Thumb src={t.thumbnail_url} alt={t.asset_title || '待播'} rounded="rounded-[10px]" className="size-10 shrink-0" />
                      ) : (
                        <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] squircle bg-white text-ink">
                          <SendHorizontal className="size-4" aria-hidden="true" />
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13px] font-medium text-ink">{t.asset_title || t.message_text || '插播'}</p>
                        <p className="text-[11px] text-link">即将播放</p>
                      </div>
                      {canSend ? (
                        <Button variant="ghost" size="sm" onClick={() => void cancelTakeover(t.id)} loading={cancellingTakeover === t.id}>
                          撤回
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {/* Upcoming photos horizontal visual filmstrip */}
              {queueQ.loading && !queue ? (
                <div className="mt-3 grid grid-cols-4 gap-2.5">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="skeleton aspect-[4/3] rounded-[14px] squircle" />
                  ))}
                </div>
              ) : queue && queue.upcoming.length > 0 ? (
                <div className="no-scrollbar mt-3 flex gap-2.5 overflow-x-auto pb-1">
                  {queue.upcoming.map((item, idx) => (
                    <div key={item.id} className="group relative w-[124px] shrink-0">
                      <div className="relative aspect-[4/3] overflow-hidden rounded-[14px] squircle bg-chip shadow-[0_1px_2px_rgba(23,42,58,0.06)]">
                        <Thumb
                          src={item.thumbnail_url || item.preview_url}
                          alt={item.title || '照片'}
                          rounded="rounded-[14px]"
                          fadeIn
                          className="h-full w-full"
                          imgClassName="transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.05]"
                        />
                        <span className="tabular absolute top-1.5 left-1.5 flex size-5 items-center justify-center rounded-full bg-black/55 text-[10px] font-medium text-white backdrop-blur-sm">
                          {idx + 1}
                        </span>
                        {canSend ? (
                          <button
                            type="button"
                            onClick={() => void playQueuedAssetNow(item.id, item.title)}
                            disabled={playBusy === item.id}
                            aria-label={`插播 ${item.title || '照片'}`}
                            title="立即插播"
                            className="absolute right-1.5 bottom-1.5 flex size-7 items-center justify-center rounded-full bg-white/94 text-ink shadow-soft backdrop-blur-sm transition-[transform,background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:scale-108 hover:bg-white active:scale-92"
                          >
                            <Play className="size-3.5 fill-current" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      <p className="mt-1.5 truncate px-0.5 text-[12px] text-muted">{item.title || '未命名'}</p>
                    </div>
                  ))}
                </div>
              ) : queue && queue.total_eligible === 0 && canManage ? (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[16px] squircle bg-canvas px-4 py-3 text-left">
                  <p className="text-[12px] leading-5 text-quiet">
                    还没有可轮播的照片
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setActiveModal('playback')}
                      className="inline-flex h-8 items-center rounded-full bg-primary px-3.5 text-[12px] font-medium text-black hover:bg-primary-deep"
                    >
                      选择播放内容
                    </button>
                    <Link
                      to="/gallery?view=public"
                      className="inline-flex h-8 items-center rounded-full bg-surface px-3.5 text-[12px] font-medium text-muted shadow-soft hover:text-ink"
                    >
                      逛公共相册
                    </Link>
                  </div>
                </div>
              ) : (
                <div className="mt-3 rounded-[16px] squircle bg-canvas px-4 py-5 text-center text-[13px] text-quiet">
                  {queue && queue.total_eligible > 0 ? '只有当前画面，暂无下一张' : '暂无可轮播照片'}
                </div>
              )}
            </section>
          </div>

          {/* Right: Clean Secondary-Window Launchpad */}
          <aside className="flex min-w-0 flex-col gap-4">
            <section className="rounded-[24px] squircle bg-surface p-2 shadow-soft">
              <LaunchRow
                icon={Palette}
                label="画面与显示"
                value={displaySummary}
                onClick={() => setActiveModal('display')}
              />
              <LaunchRow
                icon={HardDrive}
                className="hidden md:flex"
                label="储存卡"
                value=""
                onClick={() => setTab('storage')}
              />
              <LaunchRow
                icon={ListMusic}
                className="hidden md:flex"
                label="播放内容"
                value={playbackSummary || ''}
                onClick={() => setActiveModal('playback')}
              />
              <LaunchRow
                icon={Clock3}
                className="hidden md:flex"
                label="切图间隔"
                value={scheduleSummary}
                onClick={() => setActiveModal('schedule')}
              />
              <LaunchRow
                icon={audioOn ? Volume2 : VolumeX}
                className="hidden md:flex"
                label="语音与音量"
                value={audioOn ? `开 · ${volume}%` : '关闭'}
                onClick={() => setActiveModal('audio')}
              />
              <LaunchRow
                icon={Bell}
                label="定时提醒"
                value={pendingAnn.length > 0 ? `${pendingAnn.length} 条待发` : '无'}
                onClick={() => setActiveModal('announcements')}
              />
              <LaunchRow
                icon={Cpu}
                label="硬件与维护"
                value={detail.firmware_version ? `v${detail.firmware_version}` : '查看'}
                onClick={() => setActiveModal('hardware')}
              />
            </section>

            <section className="rounded-[24px] squircle bg-surface p-2 shadow-soft">
              <LaunchRow
                icon={Bot}
                label="小智 AI"
                value={aiEnabled ? '开' : '关'}
                to={`/ai?device=${encodeURIComponent(deviceId)}`}
              />
            </section>
          </aside>
        </div>
      ) : null}

      {tab === 'storage' ? <DeviceStoragePanel key={deviceId} deviceId={deviceId} /> : null}
      {tab === 'data' ? <DeviceDataPanel deviceId={deviceId} /> : null}
      {tab === 'share' ? <DeviceSharePanel deviceId={deviceId} role={role} isOwner={isOwner} onChanged={refreshAll} /> : null}

      {/* Secondary Modals */}
      <DeviceDisplayModal
        open={activeModal === 'display'}
        deviceId={deviceId}
        config={config}
        canManage={canManage}
        onClose={() => setActiveModal(null)}
        onSaved={() => refreshAll()}
      />

      <DevicePlaybackModal
        open={activeModal === 'playback'}
        deviceId={deviceId}
        config={config}
        canManage={canManage}
        onClose={() => setActiveModal(null)}
        onSaved={() => refreshAll()}
      />

      <DeviceScheduleModal
        open={activeModal === 'schedule'}
        deviceId={deviceId}
        config={config}
        canManage={canManage}
        onClose={() => setActiveModal(null)}
        onSaved={() => refreshAll()}
      />

      <DeviceAudioModal
        open={activeModal === 'audio'}
        deviceId={deviceId}
        config={config}
        canManage={canManage}
        onClose={() => setActiveModal(null)}
        onSaved={() => refreshAll()}
      />

      <DeviceHardwareModal
        open={activeModal === 'hardware'}
        deviceId={deviceId}
        detail={detail}
        state={state}
        config={config}
        role={role}
        onClose={() => setActiveModal(null)}
        onSaved={() => refreshAll()}
        onRunCommand={runCommand}
        onUnbind={unbind}
        commandBusy={commandBusy}
        unbindBusy={unbindBusy}
      />

      {/* Announcements Secondary Modal */}
      <Modal open={activeModal === 'announcements'} onClose={() => setActiveModal(null)} title="定时提醒" size="md">
        <div className="flex flex-col gap-4">
          {canSend ? (
            <form onSubmit={createAnnouncement} className="flex flex-col gap-3 rounded-[18px] squircle bg-canvas p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="标题" htmlFor="ann-title">
                  <Input id="ann-title" value={annTitle} onChange={(e) => setAnnTitle(e.target.value)} maxLength={120} placeholder="提醒标题" className="bg-surface" />
                </Field>
                <Field label="时间" htmlFor="ann-runat">
                  <Input id="ann-runat" type="datetime-local" value={annRunAt} onChange={(e) => setAnnRunAt(e.target.value)} className="bg-surface" />
                </Field>
              </div>
              <Field label="内容" htmlFor="ann-text">
                <Textarea id="ann-text" rows={2} value={annText} onChange={(e) => setAnnText(e.target.value)} maxLength={1000} placeholder="提醒文字" className="bg-surface" />
              </Field>
              {voiceClips.length > 0 ? (
                <Field label="附带语音" htmlFor="ann-voice">
                  <Select id="ann-voice" value={annVoiceId} onChange={(e) => setAnnVoiceId(e.target.value)} className="bg-surface">
                    <option value="">无语音</option>
                    {voiceClips.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title || '语音'}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <Button type="submit" variant="primary" size="sm" loading={annCreating} className="self-end">
                <Plus className="size-4" aria-hidden="true" />
                添加提醒
              </Button>
            </form>
          ) : null}

          <div className="flex flex-col gap-1.5">
            {announcements.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-quiet">暂无提醒</p>
            ) : (
              announcements.slice(0, 12).map((a) => (
                <div key={a.id} className="flex items-center justify-between gap-3 rounded-[16px] squircle bg-canvas px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-[13px] font-medium text-ink">
                      <span className="truncate">{a.title || '提醒'}</span>
                      <Badge tone={a.status === 'pending' ? 'sky' : a.status === 'sent' ? 'success' : 'neutral'}>
                        {a.status === 'pending' ? '待发' : a.status === 'sent' ? '已发' : '已取消'}
                      </Badge>
                    </p>
                    <p className="mt-0.5 text-[11px] text-quiet">{fmtDateTime(a.run_at)}</p>
                  </div>
                  {canSend && a.status === 'pending' ? (
                    <IconButton label="取消提醒" size="sm" onClick={() => void cancelAnnouncement(a)} disabled={cancellingAnn === a.id}>
                      <Trash2 className="size-4" aria-hidden="true" />
                    </IconButton>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      </Modal>

      {/* Lock Modal */}
      <Modal
        open={lockOpen}
        onClose={() => setLockOpen(false)}
        title="锁定画面"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setLockOpen(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void submitLock()} loading={lockBusy}>
              锁定
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          {LOCK_DURATIONS.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => setLockDuration(d.id)}
              className={cx(
                'flex h-11 items-center justify-between rounded-[14px] squircle px-4 text-[14px] transition-colors',
                lockDuration === d.id ? 'bg-primary/50 font-medium text-ink' : 'bg-canvas text-muted hover:bg-chip',
              )}
            >
              <span>{d.label}</span>
              {lockDuration === d.id ? <Lock className="size-4" aria-hidden="true" /> : null}
            </button>
          ))}
        </div>
      </Modal>

      {/* Rename / Group Modal */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="设备信息"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="dev-edit-form" loading={editSaving}>
              保存
            </Button>
          </>
        }
      >
        <form id="dev-edit-form" onSubmit={saveDeviceInfo} className="flex flex-col gap-4">
          {editError ? <InlineNotice tone="danger">{editError}</InlineNotice> : null}
          <Field label="名称" htmlFor="dev-rename">
            <Input id="dev-rename" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={80} autoFocus data-autofocus />
          </Field>
        </form>
      </Modal>

      <DeviceAirdropModal
        open={airdropOpen}
        deviceId={deviceId}
        deviceName={detail.name}
        onClose={() => setAirdropOpen(false)}
        onSent={refreshAll}
      />
      <DeviceGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  )
}
