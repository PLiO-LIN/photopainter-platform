import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  Activity,
  ArrowLeft,
  BatteryCharging,
  Bell,
  Frame as FrameIcon,
  Heart,
  LayoutDashboard,
  Lock,
  LockOpen,
  Palette,
  Pencil,
  Power,
  RefreshCw,
  SendHorizontal,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  Unplug,
  Users,
  Wifi,
  WifiOff,
  X,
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
  SectionHeader,
  Select,
  StatTile,
  Tabs,
  Textarea,
} from '../components/ui'
import { DeviceAirdropModal } from '../components/device/DeviceAirdropModal'
import { DeviceConfigPanel } from '../components/device/DeviceConfigPanel'
import { DeviceDataPanel } from '../components/device/DeviceDataPanel'
import { DeviceSharePanel } from '../components/device/DeviceSharePanel'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtBytes, fmtDateTime, fmtTime, fromLocalInput, timeAgo, toLocalInput } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type {
  ActionMessage,
  Announcement,
  DeviceDetail,
  DeviceRole,
  DeviceStateResponse,
  DeviceSummary,
  TakeoverEvent,
  VoiceClip,
} from '../lib/types'

type DevTab = 'overview' | 'config' | 'share' | 'data'

const nowMs = (): number => Date.now()

const ROLE_LABEL: Record<string, string> = {
  owner: '所有者',
  manager: '管理员',
  sender: '投送者',
  viewer: '只读',
}

const ANN_KIND_LABEL: Record<string, string> = {
  reminder: '提醒',
  anniversary: '纪念日',
  weather: '天气',
  medicine: '用药',
  greeting: '问候',
  custom: '自定义',
}
const ANN_STATUS: Record<string, { label: string; tone: 'sky' | 'success' | 'neutral' | 'danger' | 'warn' }> = {
  pending: { label: '待发送', tone: 'sky' },
  sent: { label: '已发送', tone: 'success' },
  cancelled: { label: '已取消', tone: 'neutral' },
  failed: { label: '发送失败', tone: 'danger' },
}
const TAKEOVER_KIND: Record<string, string> = {
  airdrop: '投送',
  webhook: '外部接口',
  next: '下一张',
  previous: '上一张',
  lock: '锁定',
  unlock: '解锁',
}
const SOURCE_LABEL: Record<string, string> = {
  library: '相册轮播',
  airdrop: '即时投送',
  studio: '创作台推送',
  locked: '锁定保持',
  webhook: '外部接口',
  next: '手动下一张',
  previous: '手动上一张',
}
const REASON_LABEL: Record<string, string> = {
  first_sync: '首次同步',
  scheduled_refresh: '定时刷新',
  airdrop_next: '优先空投',
  airdrop_note: '留言便签卡',
  frame_push: '创作台推送',
  locked: '画面锁定',
  takeover: '临时插播',
  waiting: '等待下一次刷新',
  no_content: '暂无可播照片',
  dnd: '免打扰时段',
  polling: '定时心跳检查',
  pending_action: '待执行任务',
  scheduled: '计划刷新时间',
  reminder: '定时提醒时间',
}
const PLAN_ACTION_LABEL: Record<string, string> = {
  show: '下发新画面',
  keep: '保持当前画面',
}
const PLAN_STATUS_LABEL: Record<string, string> = {
  planned: '等待同步',
  delivered: '已下发',
  applied: '已上屏',
  acked: '已确认',
  done: '已完成',
  failed: '失败',
  superseded: '已被替代',
  cancelled: '已取消',
}
const DEVICE_STATUS_LABEL: Record<string, string> = {
  active: '正常运行',
  pending: '待首次同步激活',
  unbound: '已解绑',
  disabled: '已停用',
}
const POWER_LABEL: Record<string, string> = {
  usb: 'USB 供电',
  battery: '电池供电',
}
const PARTITION_LABEL: Record<string, string> = {
  ota_0: '固件分区 A',
  ota_1: '固件分区 B',
}
const TAKEOVER_STATUS: Record<string, { label: string; tone: 'sky' | 'success' | 'neutral' | 'danger' | 'warn' }> = {
  queued: { label: '排队中', tone: 'sky' },
  delivering: { label: '下发中', tone: 'warn' },
  delivered: { label: '已送达', tone: 'success' },
  displayed: { label: '已显示', tone: 'success' },
  acked: { label: '已确认', tone: 'success' },
  cancelled: { label: '已取消', tone: 'neutral' },
  failed: { label: '失败', tone: 'danger' },
  expired: { label: '已过期', tone: 'neutral' },
}

const LOCK_DURATIONS = [
  { id: '1h', label: '1 小时', ms: 60 * 60 * 1000 },
  { id: '6h', label: '6 小时', ms: 6 * 60 * 60 * 1000 },
  { id: '24h', label: '24 小时', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', label: '7 天', ms: 7 * 24 * 60 * 60 * 1000 },
  { id: 'forever', label: '一直锁定，直到手动解除', ms: 0 },
]

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 text-[12px] leading-5 odd:bg-canvas/75">
      <dt className="shrink-0 text-quiet">{label}</dt>
      <dd className="min-w-0 text-right break-words text-muted">{children}</dd>
    </div>
  )
}

interface AnnouncementCreateResponse {
  id: string
  delivered_hint?: boolean
  semantics?: string
  status?: string
}

export default function DeviceDetailPage() {
  const { id } = useParams<{ id: string }>()
  const deviceId = id || ''
  const navigate = useNavigate()
  const toast = useToast()
  const confirm = useConfirm()
  const [searchParams, setSearchParams] = useSearchParams()

  const detailQ = useAsync((signal) => api.get<DeviceDetail>(`/devices/${deviceId}`, { signal }), `device-detail-${deviceId}`, { enabled: !!deviceId })
  const stateQ = useAsync((signal) => api.get<DeviceStateResponse>(`/devices/${deviceId}/state`, { signal, query: { hours: 24 } }), `device-state-${deviceId}`, { enabled: !!deviceId })
  const takeoversQ = useAsync((signal) => api.get<{ items: TakeoverEvent[] }>(`/devices/${deviceId}/takeovers`, { signal, query: { limit: 20 } }), `device-takeovers-${deviceId}`, { enabled: !!deviceId })
  const annQ = useAsync((signal) => api.get<{ items: Announcement[] }>(`/devices/${deviceId}/announcements`, { signal }), `device-announcements-${deviceId}`, { enabled: !!deviceId })
  const groupsQ = useAsync((signal) => api.get<{ items: Array<{ id: string; name: string; device_count: number }> }>('/device-groups', { signal }), 'device-detail-groups', { enabled: !!deviceId })

  const detail = detailQ.data
  const state = stateQ.data ?? detail?.state ?? null
  const role: DeviceRole = detail?.role ?? stateQ.data?.role ?? 'viewer'
  const isOwner = role === 'owner'
  const canManage = role === 'owner' || role === 'manager'
  const canSend = canManage || role === 'sender'

  const [airdropOpen, setAirdropOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editName, setEditName] = useState('')
  const [editGroupId, setEditGroupId] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [annOpen, setAnnOpen] = useState(false)
  const [annTitle, setAnnTitle] = useState('')
  const [annText, setAnnText] = useState('')
  const [annKind, setAnnKind] = useState('reminder')
  const [annRunAt, setAnnRunAt] = useState('')
  const [annVoiceId, setAnnVoiceId] = useState('')
  const [annCreating, setAnnCreating] = useState(false)
  const [annError, setAnnError] = useState<string | null>(null)
  const [lockOpen, setLockOpen] = useState(false)
  const [lockDuration, setLockDuration] = useState('24h')
  const [lockBusy, setLockBusy] = useState(false)
  const [lockError, setLockError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [playBusy, setPlayBusy] = useState<string | null>(null)
  const [unlocking, setUnlocking] = useState(false)
  const [cancellingTakeover, setCancellingTakeover] = useState<string | null>(null)
  const [cancellingAnn, setCancellingAnn] = useState<string | null>(null)
  const [commandBusy, setCommandBusy] = useState<string | null>(null)
  const [unbindBusy, setUnbindBusy] = useState(false)

  const voiceQ = useAsync((signal) => api.get<{ items: VoiceClip[] }>('/voice', { signal }), 'device-announcement-voice', { enabled: annOpen })
  const announcements = useMemo(() => annQ.data?.items ?? [], [annQ.data])
  const takeovers = useMemo(() => takeoversQ.data?.items ?? [], [takeoversQ.data])
  const groups = useMemo(() => groupsQ.data?.items ?? [], [groupsQ.data])
  const voiceClips = useMemo(() => (voiceQ.data?.items ?? []).filter((c) => c.status === 'ready'), [voiceQ.data])

  const rawTab = searchParams.get('tab')
  const tab: DevTab = rawTab === 'config' || rawTab === 'share' || rawTab === 'data' ? rawTab : 'overview'
  const setTab = (next: DevTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'overview') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  const reloadState = stateQ.reload
  const reloadDetail = detailQ.reload
  useEffect(() => {
    if (!deviceId) return
    const timer = window.setInterval(() => {
      reloadState()
      reloadDetail()
    }, 25000)
    return () => window.clearInterval(timer)
  }, [deviceId, reloadState, reloadDetail])

  const model = detail?.model || stateQ.data?.model || ''
  useDocumentTitle(detail?.name || (detailQ.loading ? '设备' : '设备'))

  if (detailQ.loading && !detail) {
    return (
      <div className="flex flex-col gap-5">
        <div className="skeleton h-4 w-24 rounded-full" />
        <div className="skeleton h-10 w-64 rounded-full" />
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(320px,0.85fr)]">
          <div className="skeleton aspect-[5/3] rounded-card-lg" />
          <div className="skeleton h-[360px] rounded-card-lg" />
        </div>
      </div>
    )
  }

  if (detailQ.error && !detail) {
    const status = detailQ.error.status
    const denied = status === 403 || status === 404
    return (
      <div className="flex flex-col gap-5">
        <Link to="/devices" className="inline-flex w-fit items-center gap-1.5 text-[13px] text-muted transition-colors hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          全部设备
        </Link>
        <div className="rounded-card-lg bg-surface px-6 py-14 text-center shadow-soft">
          <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-canvas text-muted">
            <FrameIcon className="size-6" strokeWidth={1.4} aria-hidden="true" />
          </span>
          <h1 className="mt-4 text-[24px] leading-8 font-[400] text-ink">{denied ? (status === 403 ? '你没有访问这台设备的权限' : '找不到这台设备') : '设备信息没有加载出来'}</h1>
          <p className="mx-auto mt-2 max-w-[48ch] text-[14px] leading-6 text-muted">
            {denied ? '它可能已被解绑、删除，或者所有者没有把你加入协作者。请回到设备列表确认，或请所有者重新邀请你。' : errorMessage(detailQ.error)}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            {!denied ? (
              <Button variant="primary" onClick={detailQ.reload}>
                <RefreshCw className="size-4" aria-hidden="true" />
                重试
              </Button>
            ) : null}
            <Link to="/devices" className="inline-flex h-11 items-center gap-1.5 rounded-full bg-chip px-5 text-[14px] font-medium text-ink transition-colors hover:bg-chip-strong">
              <ArrowLeft className="size-4" aria-hidden="true" />
              返回设备列表
            </Link>
          </div>
        </div>
      </div>
    )
  }

  if (!detail) return null

  const online = state?.online ?? detail.online
  const currentAsset = state?.current_asset ?? detail.current_asset
  const currentPlan = state?.current_plan ?? detail.current_plan
  const lockedAsset = state?.locked_asset ?? detail.locked_asset ?? null
  const lockExpiresAt = state?.lock_expires_at ?? null
  const groupName = detail.group_id ? groups.find((g) => g.id === detail.group_id)?.name : null
  const pendingConfig = state?.pending_config ?? detail.pending_config
  const configVersion = state?.config_version ?? detail.config_version
  const appliedVersion = state?.config_applied_version ?? detail.config_applied_version
  const battery = state?.battery_percent ?? detail.battery_percent
  const charging = state?.charging ?? detail.charging
  const nextSyncAt = state?.next_sync_at ?? detail.next_sync_at
  const lastSeenAt = state?.last_seen_at ?? detail.last_seen_at
  const lastRefreshAt = state?.last_refresh_at ?? detail.last_refresh_at
  const firmware = state?.firmware_version ?? detail.firmware_version
  const hardwareId = detail.hardware_id || ''
  const viewOnly = !canSend

  /* ---------------------------------------------------------------- actions */
  async function refreshAll() {
    detailQ.reload()
    stateQ.reload()
    takeoversQ.reload()
    annQ.reload()
  }

  async function syncNow() {
    if (syncing || !canSend) return
    setSyncing(true)
    try {
      const res = await api.post<ActionMessage>(`/devices/${deviceId}/sync-now`)
      const toastFn = res.delivered_hint ? toast.success : toast.info
      toastFn(res.delivered_hint ? '门铃已送达相框' : '相框当前不在线', res.message || '')
      stateQ.reload()
      detailQ.reload()
    } catch (err) {
      toast.error('同步门铃没有发出', errorMessage(err))
    } finally {
      setSyncing(false)
    }
  }

  async function playback(action: 'next' | 'previous') {
    if (playBusy || !canSend) return
    setPlayBusy(action)
    try {
      const res = await api.post<{ accepted: boolean; takeover_id: string; asset_id: string; asset_title: string | null; delivered_hint: boolean; status: string }>(`/devices/${deviceId}/playback/${action}`)
      toast.success(action === 'next' ? '已请求播放下一张' : '已请求播放上一张', `${res.asset_title ? `「${res.asset_title}」` : '目标照片'}已排入下一张队列；${res.delivered_hint ? '已通知在线相框，等待屏幕刷新回执。' : '相框不在线，将在下次同步时执行。'}`)
      stateQ.reload()
      detailQ.reload()
      takeoversQ.reload()
    } catch (err) {
      toast.error('播放控制没有成功', errorMessage(err))
    } finally {
      setPlayBusy(null)
    }
  }

  async function favoriteCurrent() {
    if (playBusy || !canSend) return
    setPlayBusy('favorite')
    try {
      const res = await api.post<{ accepted: boolean; asset_id: string; is_favorite: boolean }>(`/devices/${deviceId}/playback/favorite`)
      toast.success(res.is_favorite ? '已收藏当前照片' : '已取消收藏当前照片', '收藏会提升它在轮播中的权重（可在设备配置的「轮播与播放」里调整倍数）。')
      stateQ.reload()
    } catch (err) {
      toast.error('收藏没有成功', errorMessage(err))
    } finally {
      setPlayBusy(null)
    }
  }

  function openLockModal() {
    setLockDuration('24h')
    setLockError(null)
    setLockOpen(true)
  }

  async function submitLock() {
    if (lockBusy || !canSend) return
    setLockBusy(true)
    setLockError(null)
    try {
      const found = LOCK_DURATIONS.find((d) => d.id === lockDuration) ?? LOCK_DURATIONS[2]
      const payload: { lock_expires_at?: string } = {}
      if (found.ms > 0) payload.lock_expires_at = new Date(nowMs() + found.ms).toISOString()
      const res = await api.post<{ accepted: boolean; locked_asset: { id: string; title: string | null }; lock_expires_at: string | null; delivered_hint: boolean; message: string }>(`/devices/${deviceId}/playback/lock`, payload)
      toast.success('已锁定当前画面', `${res.locked_asset?.title ? `「${res.locked_asset.title}」` : '当前照片'}${res.lock_expires_at ? `将保持到 ${fmtDateTime(res.lock_expires_at)}` : '将一直保持，直到手动解除'}。${res.delivered_hint ? '已通知在线相框。' : '相框不在线，将在下次同步时生效。'}`)
      setLockOpen(false)
      stateQ.reload()
      detailQ.reload()
    } catch (err) {
      setLockError(errorMessage(err))
    } finally {
      setLockBusy(false)
    }
  }

  async function unlockCurrent() {
    if (unlocking || !canSend) return
    setUnlocking(true)
    try {
      const res = await api.post<ActionMessage>(`/devices/${deviceId}/playback/unlock`)
      toast.success('已解除锁定', res.message || '下一次计划刷新将恢复正常轮播。')
      stateQ.reload()
      detailQ.reload()
    } catch (err) {
      toast.error('解除锁定失败', errorMessage(err))
    } finally {
      setUnlocking(false)
    }
  }

  function openAnnouncementModal() {
    setAnnTitle('')
    setAnnText('')
    setAnnKind('reminder')
    setAnnRunAt(toLocalInput(new Date(nowMs() + 60 * 60 * 1000).toISOString()))
    setAnnVoiceId('')
    setAnnError(null)
    setAnnOpen(true)
  }

  async function createAnnouncement(e: FormEvent) {
    e.preventDefault()
    if (annCreating || !canSend) return
    setAnnError(null)
    if (!annRunAt) {
      setAnnError('请选择发送时间。')
      return
    }
    if (!annTitle.trim() && !annText.trim() && !annVoiceId) {
      setAnnError('至少填写标题、正文或选择一段语音。')
      return
    }
    const iso = fromLocalInput(annRunAt)
    if (!iso || Number.isNaN(new Date(iso).getTime())) {
      setAnnError('发送时间格式不正确，请重新选择。')
      return
    }
    setAnnCreating(true)
    try {
      const res = await api.post<AnnouncementCreateResponse>(`/devices/${deviceId}/announcements`, {
        title: annTitle.trim(),
        text: annText.trim(),
        kind: annKind,
        run_at: iso,
        voice_clip_id: annVoiceId || undefined,
      })
      toast.success(res.delivered_hint ? '提醒已排期并通知相框' : '提醒已排期', res.semantics || '到点后相框会在下次唤醒/同步时执行这条提醒。')
      setAnnOpen(false)
      annQ.reload()
      stateQ.reload()
    } catch (err) {
      setAnnError(errorMessage(err))
    } finally {
      setAnnCreating(false)
    }
  }

  async function cancelAnnouncement(a: Announcement) {
    if (cancellingAnn) return
    const ok = await confirm({
      title: `取消提醒「${a.title || '提醒'}」？`,
      message: `原定于 ${fmtDateTime(a.run_at)} 发送。取消后不会执行，且无法恢复。`,
      confirmLabel: '取消提醒',
      cancelLabel: '保留提醒',
      tone: 'danger',
    })
    if (!ok) return
    setCancellingAnn(a.id)
    try {
      await api.delete(`/devices/${deviceId}/announcements/${a.id}`)
      toast.success('提醒已取消')
      annQ.reload()
    } catch (err) {
      toast.error('取消提醒失败', errorMessage(err))
    } finally {
      setCancellingAnn(null)
    }
  }

  async function cancelTakeover(t: TakeoverEvent) {
    if (cancellingTakeover) return
    const ok = await confirm({
      title: '撤回这条投送？',
      message: '撤回后，这条投送会标记为已取消并从待执行队列移除；如果它已经被设备取走，撤回会失败。',
      confirmLabel: '撤回投送',
      tone: 'danger',
    })
    if (!ok) return
    setCancellingTakeover(t.id)
    try {
      await api.delete(`/devices/${deviceId}/takeovers/${t.id}`)
      toast.success('投送已撤回')
      takeoversQ.reload()
      stateQ.reload()
    } catch (err) {
      toast.error('撤回投送失败', errorMessage(err))
      takeoversQ.reload()
    } finally {
      setCancellingTakeover(null)
    }
  }

  function openEditModal() {
    if (!canManage) return
    setEditName(detail!.name)
    setEditGroupId(detail!.group_id || '')
    setEditError(null)
    setEditOpen(true)
  }

  async function saveDeviceInfo(e: FormEvent) {
    e.preventDefault()
    if (editSaving || !canManage) return
    const name = editName.trim()
    if (!name) {
      setEditError('设备名称不能为空。')
      return
    }
    if (name.length > 80) {
      setEditError('设备名称最多 80 个字符。')
      return
    }
    setEditSaving(true)
    setEditError(null)
    try {
      await api.patch<DeviceSummary>(`/devices/${deviceId}`, { name, group_id: editGroupId })
      toast.success('设备信息已更新', editGroupId ? '名称与分组已保存。' : '名称已保存；设备已移出分组。')
      setEditOpen(false)
      detailQ.reload()
      groupsQ.reload()
    } catch (err) {
      setEditError(errorMessage(err))
    } finally {
      setEditSaving(false)
    }
  }

  async function runCommand(type: 'display.refresh' | 'display.test_pattern' | 'cache.clear' | 'device.reboot') {
    if (commandBusy || !canSend) return
    if (type === 'device.reboot' && !canManage) return
    if (type === 'device.reboot' || type === 'cache.clear') {
      const isReboot = type === 'device.reboot'
      const ok = await confirm({
        title: isReboot ? '重启相框？' : '清除相框缓存？',
        message: isReboot
          ? '相框会立即重启；正在显示的画面会保留，但需要重新连接 Wi-Fi 并同步。请确认设备当前没有正在进行的重要任务。'
          : '相框会清空离线缓存的画面，之后断网时可能无法继续轮播，直到重新联网缓存。',
        confirmLabel: isReboot ? '重启相框' : '清除缓存',
        tone: 'danger',
      })
      if (!ok) return
    }
    const label = type === 'display.refresh' ? '刷新屏幕' : type === 'display.test_pattern' ? '显示测试画面' : type === 'cache.clear' ? '清除缓存' : '重启相框'
    setCommandBusy(type)
    try {
      const res = await api.post<ActionMessage>(`/devices/${deviceId}/commands`, { type })
      toast.success(`${label} 命令已入队`, res.message || '设备将在 5 分钟内取走命令；过期未取走会自动失效。')
      stateQ.reload()
    } catch (err) {
      toast.error(`${label} 失败`, errorMessage(err))
    } finally {
      setCommandBusy(null)
    }
  }

  async function unbind() {
    if (unbindBusy || !isOwner) return
    const ok = await confirm({
      title: `解绑「${detail?.name || '相框'}」？`,
      message: '解绑会撤销设备令牌、清空待执行队列，并使该设备的所有分享链接与设备级 API 令牌失效。设备需要重新配网并认领才能再次绑定；此操作不可撤销。',
      confirmLabel: '解绑设备',
      tone: 'danger',
    })
    if (!ok) return
    setUnbindBusy(true)
    try {
      const res = await api.post<{ ok: boolean; message?: string }>(`/devices/${deviceId}/unbind`)
      toast.success('设备已解绑', res.message || '相框已从你的账号中移除。')
      navigate('/devices', { replace: true })
    } catch (err) {
      toast.error('解绑失败', errorMessage(err))
      detailQ.reload()
    } finally {
      setUnbindBusy(false)
    }
  }

  const tabs: Array<{ id: DevTab; label: string; icon: typeof LayoutDashboard; count?: number }> = [
    { id: 'overview', label: '概览', icon: LayoutDashboard },
    { id: 'config', label: '设备配置', icon: SlidersHorizontal },
    { id: 'share', label: '共享与相册', icon: Users },
    { id: 'data', label: '数据与记录', icon: Activity, count: detail.open_alerts > 0 ? detail.open_alerts : undefined },
  ]

  const titlePieces = [model, firmware ? `固件 ${firmware}` : null, groupName ? `分组 · ${groupName}` : null].filter(Boolean)

  return (
    <div className="flex flex-col gap-5 md:gap-6">
      <Link to="/devices" className="inline-flex w-fit items-center gap-1.5 text-[13px] text-muted transition-colors hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden="true" />
        全部设备
      </Link>

      <PageHeader
        eyebrow="设备详情"
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words">{detail.name}</span>
            {canManage ? (
              <button
                type="button"
                onClick={openEditModal}
                aria-label="重命名设备或修改分组"
                title="重命名 / 修改分组"
                className="flex size-9 shrink-0 items-center justify-center rounded-full bg-chip text-muted transition-colors hover:bg-chip-strong hover:text-ink"
              >
                <Pencil className="size-4" aria-hidden="true" />
              </button>
            ) : null}
          </span>
        }
        subtitle={titlePieces.join(' · ')}
        actions={
          <>
            <IconButton label="刷新设备状态" onClick={() => void refreshAll()} disabled={syncing || stateQ.loading} className="bg-surface shadow-soft">
              <RefreshCw className={cx('size-4', (stateQ.loading || detailQ.loading) && 'animate-spin')} aria-hidden="true" />
            </IconButton>
            {canSend ? (
              <Button variant="secondary" onClick={() => void syncNow()} loading={syncing}>
                <RefreshCw className="size-4" aria-hidden="true" />
                {syncing ? '正在发送门铃…' : '立即同步'}
              </Button>
            ) : null}
            {canSend ? (
              <Button variant="primary" onClick={() => setAirdropOpen(true)}>
                <SendHorizontal className="size-4" aria-hidden="true" />
                投送照片 / 留言
              </Button>
            ) : null}
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <span className={cx('inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium', online ? 'bg-success-soft text-success' : 'bg-chip text-muted')}>
          {online ? <Wifi className="size-3.5" aria-hidden="true" /> : <WifiOff className="size-3.5" aria-hidden="true" />}
          {online ? '在线' : '休眠 / 离线'}
        </span>
        <span className="rounded-full bg-surface px-3 py-1.5 text-[12px] text-muted shadow-soft">
          你的角色：<span className="font-medium text-ink">{ROLE_LABEL[role] || role}</span>
        </span>
        {battery !== null && battery !== undefined ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 text-[12px] text-muted shadow-soft">
            <BatteryCharging className="size-3.5 text-icon" aria-hidden="true" />
            {battery}%{charging ? ' · 充电中' : ''}
          </span>
        ) : null}
        {pendingConfig ? (
          <span className="rounded-full bg-warn-soft px-3 py-1.5 text-[12px] font-medium text-warn">配置 v{configVersion} 待设备应用</span>
        ) : null}
        {lockedAsset ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 text-[12px] text-muted shadow-soft">
            <Lock className="size-3.5 text-icon" aria-hidden="true" />
            已锁定画面
          </span>
        ) : null}
        <span className="ml-auto hidden text-[12px] text-quiet sm:inline">
          {lastSeenAt ? `最近在线 ${timeAgo(lastSeenAt)}` : '尚未上线'} · 每 25 秒自动刷新状态
        </span>
      </div>

      {viewOnly ? (
        <InlineNotice tone="neutral" title="你在该设备上是只读成员">
          可以查看设备状态、当前画面、配置与历史记录，但不能投送、控制播放、修改配置或管理共享。
        </InlineNotice>
      ) : null}

      {state?.config_apply_error ? (
        <InlineNotice tone="danger" title="设备报告配置应用失败">
          {state.config_apply_error}。设备当前仍在使用已应用的 v{appliedVersion}；可到「设备配置」查看版本并重新保存，或到「数据与记录」查看同步日志。
        </InlineNotice>
      ) : pendingConfig ? (
        <InlineNotice tone="info" title={`配置 v${configVersion} 已保存，等待设备应用`}>
          设备当前应用的是 v{appliedVersion}。相框在线时会收到配置更新通知；离线或休眠时会在下次同步时拉取并回执。
        </InlineNotice>
      ) : null}

      {state?.error_code ? (
        <InlineNotice tone="warn" title="设备最近上报了错误码">
          <span className="font-mono">{state.error_code}</span> · 可到「数据与记录」查看同步日志与告警；持续失败时请检查 Wi-Fi 或重新配网。
        </InlineNotice>
      ) : null}

      {detailQ.error && detail ? <InlineNotice tone="warn" title="刷新设备信息失败">{errorMessage(detailQ.error)} · 当前展示上次成功加载的内容。</InlineNotice> : null}

      <Tabs items={tabs} value={tab} onChange={setTab} ariaLabel="设备页面分区" />

      {/* ================================================================ OVERVIEW */}
      {tab === 'overview' ? (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(320px,0.85fr)] xl:items-start">
          <div className="flex min-w-0 flex-col gap-4">
            {/* digital twin */}
            <section className="rounded-card-lg bg-surface p-3 shadow-soft md:p-4" aria-label="相框当前画面">
              <div className="relative overflow-hidden rounded-[26px] bg-[#d8d3cb]">
                <div className="relative aspect-[5/3] w-full">
                  {currentAsset?.preview_url ? (
                    <img src={appUrl(currentAsset.preview_url)} alt={currentAsset.title || '相框当前画面'} className="absolute inset-0 h-full w-full object-cover" />
                  ) : (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_30%_20%,#e8f3ff,#c2e2fd_48%,#f5efe6)] px-6 text-center text-[#2c4c62]">
                      <FrameIcon className="size-8" strokeWidth={1.3} aria-hidden="true" />
                      <p className="text-[14px] font-medium">相框还没有显示任何照片</p>
                      <p className="max-w-[38ch] text-[12px] leading-5 opacity-80">用上方「投送照片 / 留言」把一张照片送过去，或在「共享与相册」关联相册并同步，设备刷新后这里会显示当前画面。</p>
                    </div>
                  )}
                  <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-black/45 px-3 py-1.5 text-[11px] text-white backdrop-blur-md">
                      <span className={cx('size-1.5 rounded-full', online ? 'bg-[#7be3a7]' : 'bg-white/60')} aria-hidden="true" />
                      相框当前画面 · 电子纸
                    </span>
                    {currentAsset?.title ? <span className="max-w-[50%] truncate rounded-full bg-black/45 px-3 py-1.5 text-[11px] text-white backdrop-blur-md">{currentAsset.title}</span> : null}
                  </div>
                  {currentAsset?.story_text && currentAsset.preview_url ? (
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 via-black/15 to-transparent px-4 pt-12 pb-3">
                      <p className="line-clamp-2 text-[13px] leading-5 text-white">{currentAsset.story_text}</p>
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="mt-3 grid gap-2.5 px-1 pb-1 sm:grid-cols-3">
                <div>
                  <p className="text-[11px] text-quiet">画面来源</p>
                  <p className="mt-0.5 truncate text-[13px] text-ink">
                    {SOURCE_LABEL[state?.current_source || currentPlan?.source || ''] || state?.current_source || currentPlan?.source || '—'}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-quiet">上次刷新</p>
                  <p className="mt-0.5 text-[13px] text-ink">{lastRefreshAt ? `${fmtDateTime(lastRefreshAt)}` : '尚未上报'}</p>
                </div>
                <div>
                  <p className="text-[11px] text-quiet">下次计划同步</p>
                  <p className="mt-0.5 text-[13px] text-ink">{nextSyncAt ? fmtDateTime(nextSyncAt) : '暂无计划'}</p>
                </div>
              </div>
              {state?.next_sync_reason ? (
                <p className="mt-1 px-1 text-[11px] text-quiet">
                  下次同步原因：{REASON_LABEL[state.next_sync_reason] || state.next_sync_reason}
                </p>
              ) : null}
            </section>

            {/* playback & plan */}
            <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
              <SectionHeader
                title="播放控制"
                subtitle="控制相框下一张显示什么。所有操作先进入队列，在设备完成刷新并回执前不会显示为已生效。"
                action={
                  lockedAsset ? (
                    <Badge tone="ink">
                      <Lock className="size-3" aria-hidden="true" />
                      已锁定
                    </Badge>
                  ) : undefined
                }
              />
              {lockedAsset ? (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[20px] bg-canvas px-3.5 py-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                      <Lock className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-medium text-ink">已锁定：{lockedAsset.title || '当前照片'}</p>
                      <p className="text-[11px] text-quiet">
                        {lockExpiresAt ? `保持到 ${fmtDateTime(lockExpiresAt)}；到期后恢复正常轮播。` : '将一直保持这张画面，直到手动解除。'}
                        {state?.lock_mode ? ` 模式：${state.lock_mode}` : ''}
                      </p>
                    </div>
                  </div>
                  {canSend ? (
                    <Button variant="secondary" size="sm" onClick={() => void unlockCurrent()} loading={unlocking}>
                      <LockOpen className="size-3.5" aria-hidden="true" />
                      解除锁定
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {canSend ? (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => void playback('previous')} loading={playBusy === 'previous'} disabled={playBusy !== null || unlocking}>
                    <SkipBack className="size-3.5" aria-hidden="true" />
                    上一张
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void playback('next')} loading={playBusy === 'next'} disabled={playBusy !== null || unlocking}>
                    <SkipForward className="size-3.5" aria-hidden="true" />
                    下一张
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void favoriteCurrent()} loading={playBusy === 'favorite'} disabled={playBusy !== null || unlocking || !currentAsset}>
                    <Heart className="size-3.5" aria-hidden="true" />
                    收藏当前照片
                  </Button>
                  {lockedAsset ? null : (
                    <Button variant="secondary" size="sm" onClick={openLockModal} disabled={playBusy !== null || unlocking || !currentAsset}>
                      <Lock className="size-3.5" aria-hidden="true" />
                      锁定当前画面
                    </Button>
                  )}
                  <span className="text-[11px] text-quiet">「上一张 / 下一张」会从可播放的轮播池里选片；没有可播放照片时会返回明确错误。</span>
                </div>
              ) : null}

              <div className="mt-4 rounded-[20px] bg-canvas px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] font-medium text-ink">当前下发计划</p>
                  {currentPlan ? (
                    <Badge tone={currentPlan.error_code ? 'danger' : currentPlan.status === 'acked' || currentPlan.status === 'applied' || currentPlan.status === 'done' ? 'success' : currentPlan.status === 'delivered' ? 'warn' : 'neutral'} dot>
                      {PLAN_STATUS_LABEL[currentPlan.status] || currentPlan.status}
                    </Badge>
                  ) : (
                    <span className="text-[11px] text-quiet">无进行中的计划</span>
                  )}
                </div>
                {currentPlan ? (
                  <dl className="mt-2 grid gap-x-5 gap-y-1.5 text-[12px] sm:grid-cols-2">
                    <div className="flex justify-between gap-2 sm:block">
                      <dt className="text-quiet">动作 / 原因</dt>
                      <dd className="mt-0.5 text-ink">
                        {PLAN_ACTION_LABEL[currentPlan.action] || currentPlan.action} · {REASON_LABEL[currentPlan.reason] || currentPlan.reason}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2 sm:block">
                      <dt className="text-quiet">来源</dt>
                      <dd className="mt-0.5 text-ink">{SOURCE_LABEL[currentPlan.source] || currentPlan.source}</dd>
                    </div>
                    <div className="flex justify-between gap-2 sm:block">
                      <dt className="text-quiet">创建 / 送达</dt>
                      <dd className="mt-0.5 text-ink">
                        {fmtDateTime(currentPlan.created_at)}
                        {currentPlan.delivered_at ? ` → ${fmtTime(currentPlan.delivered_at)}` : ' → 尚未送达'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2 sm:block">
                      <dt className="text-quiet">确认回执</dt>
                      <dd className="mt-0.5 text-ink">
                        {currentPlan.acked_at ? fmtDateTime(currentPlan.acked_at) : '尚未回执'}
                        {currentPlan.error_code ? <span className="ml-1.5 font-mono text-danger">{currentPlan.error_code}</span> : null}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="mt-1 text-[12px] leading-5 text-quiet">当设备按计划刷新或你投送 / 控制播放时，会生成一个下发计划；设备取走画面并完成刷新后回执，这里会显示状态与时间。</p>
                )}
              </div>
            </section>

            {/* announcements */}
            <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
              <SectionHeader
                title="定时提醒"
                subtitle="在指定时间给相框送去一条提醒（文字、语音或两者）。到点时相框在线会立即收到门铃；休眠设备会在下次唤醒/同步时执行。"
                action={
                  canSend ? (
                    <Button variant="secondary" size="sm" onClick={openAnnouncementModal}>
                      <Bell className="size-3.5" aria-hidden="true" />
                      新增提醒
                    </Button>
                  ) : undefined
                }
              />
              {annQ.loading && !annQ.data ? (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="skeleton h-16 rounded-[20px]" />
                  <div className="skeleton h-16 rounded-[20px]" />
                </div>
              ) : annQ.error && !annQ.data ? (
                <div className="mt-3">
                  <ErrorState compact error={annQ.error} onRetry={annQ.reload} title="提醒列表没有加载出来" />
                </div>
              ) : announcements.length === 0 ? (
                <p className="mt-3 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] leading-5 text-muted">还没有定时提醒。可以给明天的自己或家人留一句话、一段语音，到点由相框提醒。</p>
              ) : (
                <div className="mt-3 flex flex-col gap-2">
                  {announcements.slice(0, 8).map((a) => {
                    const st = ANN_STATUS[a.status] || { label: a.status, tone: 'neutral' as const }
                    const canCancel = canSend && a.status === 'pending'
                    return (
                      <div key={a.id} className="flex flex-wrap items-start gap-3 rounded-[20px] bg-canvas px-3.5 py-3">
                        <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                          <Bell className="size-4" aria-hidden="true" />
                        </span>
                        <div className="min-w-[200px] flex-1">
                          <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                            {a.title || '提醒'}
                            <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">{ANN_KIND_LABEL[a.kind] || a.kind}</span>
                            <Badge tone={st.tone}>{st.label}</Badge>
                          </p>
                          {a.text ? <p className="mt-1 text-[12px] leading-5 whitespace-pre-wrap text-muted">{a.text}</p> : null}
                          <p className="mt-1 text-[11px] leading-4 text-quiet">
                            {a.status === 'sent' ? '已于' : '计划于'} {fmtDateTime(a.run_at)}
                            {a.sent_at ? ` · 实际发送 ${fmtDateTime(a.sent_at)}` : ''}
                            {a.voice_clip_id ? ' · 含语音' : ''}
                            {a.asset_id ? ' · 含照片' : ''}
                          </p>
                        </div>
                        {canCancel ? (
                          <Button variant="secondary" size="sm" onClick={() => void cancelAnnouncement(a)} loading={cancellingAnn === a.id} disabled={cancellingAnn !== null}>
                            取消提醒
                          </Button>
                        ) : null}
                      </div>
                    )
                  })}
                  {announcements.length > 8 ? <p className="px-1 text-[11px] text-quiet">仅显示最近 8 条（共 {announcements.length} 条）。</p> : null}
                </div>
              )}
              {annQ.error && annQ.data ? <p className="mt-2 text-[12px] text-warn">刷新提醒列表失败：{errorMessage(annQ.error)}</p> : null}
            </section>

            {/* takeovers */}
            <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
              <SectionHeader
                title="投送队列"
                subtitle="最近的投送、上一张 / 下一张等一次性事件。排队中的事件可以撤回；已经开始显示或已结束的不能撤回。"
                action={
                  <Button variant="ghost" size="sm" onClick={takeoversQ.reload} loading={takeoversQ.loading && !!takeoversQ.data}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    刷新
                  </Button>
                }
              />
              {takeoversQ.loading && !takeoversQ.data ? (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="skeleton h-14 rounded-[20px]" />
                  <div className="skeleton h-14 rounded-[20px]" />
                </div>
              ) : takeoversQ.error && !takeoversQ.data ? (
                <div className="mt-3">
                  <ErrorState compact error={takeoversQ.error} onRetry={takeoversQ.reload} title="投送队列没有加载出来" />
                </div>
              ) : takeovers.length === 0 ? (
                <p className="mt-3 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] leading-5 text-muted">还没有投送事件。点右上角「投送照片 / 留言」，把一张照片或一句话送到相框的下一张队列。</p>
              ) : (
                <div className="mt-3 flex flex-col gap-1.5">
                  {takeovers.slice(0, 10).map((t) => {
                    const st = TAKEOVER_STATUS[t.status] || { label: t.status, tone: 'neutral' as const }
                    const cancellable = canSend && (t.status === 'queued' || t.status === 'delivering')
                    return (
                      <div key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[18px] bg-canvas px-3.5 py-2.5">
                        <span className="inline-flex h-7 items-center rounded-full bg-surface px-2.5 text-[11px] font-medium text-ink shadow-soft">{TAKEOVER_KIND[t.kind] || t.kind}</span>
                        <div className="min-w-0 flex-1">
                          <p className="flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                            <span className="truncate font-medium">{t.asset_title || t.message_text || '一条投送'}</span>
                            <Badge tone={st.tone}>{st.label}</Badge>
                            {t.voice_clip_id ? <span className="text-[10px] text-quiet">含语音</span> : null}
                            <span className="text-[10px] text-quiet">优先级 {t.priority}</span>
                          </p>
                          <p className="mt-0.5 text-[11px] text-quiet">
                            {fmtDateTime(t.created_at)}
                            {t.message_text && t.asset_title ? ` · ${t.message_text}` : ''}
                            {t.plan_id ? ` · 计划 ${t.plan_id.slice(0, 8)}` : ''}
                          </p>
                        </div>
                        {cancellable ? (
                          <Button variant="secondary" size="sm" onClick={() => void cancelTakeover(t)} loading={cancellingTakeover === t.id} disabled={cancellingTakeover !== null}>
                            撤回
                          </Button>
                        ) : null}
                      </div>
                    )
                  })}
                  {takeovers.length > 10 ? <p className="px-1 text-[11px] text-quiet">仅显示最近 10 条（共 {takeovers.length} 条）。</p> : null}
                </div>
              )}
              {takeoversQ.error && takeoversQ.data ? <p className="mt-2 text-[12px] text-warn">刷新投送队列失败：{errorMessage(takeoversQ.error)}</p> : null}
            </section>
          </div>

          {/* right column */}
          <aside className="flex min-w-0 flex-col gap-4">
            {/* live stats */}
            <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
              <SectionHeader
                title="运行状态"
                subtitle={state?.checked_at ? `平台检查于 ${fmtDateTime(state.checked_at)}` : undefined}
                action={
                  <Button variant="ghost" size="sm" onClick={() => stateQ.reload()} loading={stateQ.loading && !!stateQ.data}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    刷新
                  </Button>
                }
              />
              <div className="mt-3 grid grid-cols-2 gap-2.5">
                <StatTile label="连接状态" value={online ? '在线' : '离线'} sub={online ? `在线判定窗口 ${state?.online_window_seconds ?? 90} 秒` : '休眠或离线，门铃可能无法即时送达'} icon={online ? Wifi : WifiOff} />
                <StatTile label="电量" value={battery !== null && battery !== undefined ? `${battery}%` : '—'} sub={charging ? '充电中' : state?.power_source ? (POWER_LABEL[state.power_source] || state.power_source) : '尚未上报'} icon={BatteryCharging} />
                <StatTile label="可用内存" value={state?.free_heap_bytes !== null && state?.free_heap_bytes !== undefined ? fmtBytes(state.free_heap_bytes) : '—'} sub={state?.running_partition ? (PARTITION_LABEL[state.running_partition] || `运行分区 ${state.running_partition}`) : '固件可用堆'} icon={Activity} />
                <StatTile label="配置版本" value={configVersion !== null && configVersion !== undefined ? `v${configVersion}` : '—'} sub={pendingConfig ? `设备已应用 v${appliedVersion ?? '—'}，待同步` : `设备已应用 v${appliedVersion ?? configVersion ?? '—'}`} icon={SlidersHorizontal} />
              </div>
              <dl className="mt-3 space-y-1">
                <InfoRow label="最近在线">{lastSeenAt ? `${fmtDateTime(lastSeenAt)} · ${timeAgo(lastSeenAt)}` : '尚未上线'}</InfoRow>
                <InfoRow label="上次同步">{state?.last_sync_at ? `${fmtDateTime(state.last_sync_at)}${state.last_sync_ip ? ` · ${state.last_sync_ip}` : ''}` : '尚未同步'}</InfoRow>
                <InfoRow label="下次同步">{nextSyncAt ? fmtDateTime(nextSyncAt) : '暂无计划'}{state?.next_sync_reason ? ` · ${REASON_LABEL[state.next_sync_reason] || state.next_sync_reason}` : ''}</InfoRow>
                <InfoRow label="最近刷新">{lastRefreshAt ? `${fmtDateTime(lastRefreshAt)}${state?.last_refresh_ms ? ` · 用时 ${state.last_refresh_ms} ms` : ''}` : '尚未上报'}</InfoRow>
                {state?.temperature_c !== null && state?.temperature_c !== undefined ? (
                  <InfoRow label="温度 / 湿度">
                    {state.temperature_c.toFixed(1)}°C{state.humidity_rh !== null && state.humidity_rh !== undefined ? ` / ${state.humidity_rh.toFixed(0)}%` : ''}
                  </InfoRow>
                ) : null}
                {state?.wifi_rssi !== null && state?.wifi_rssi !== undefined ? <InfoRow label="Wi-Fi 信号">{state.wifi_rssi} dBm</InfoRow> : null}
                {state?.uptime_s !== null && state?.uptime_s !== undefined ? (
                  <InfoRow label="本次运行">{state.uptime_s >= 3600 ? `${Math.floor(state.uptime_s / 3600)} 小时 ${Math.floor((state.uptime_s % 3600) / 60)} 分` : `${Math.floor(state.uptime_s / 60)} 分钟`}</InfoRow>
                ) : null}
                {state?.telemetry_recorded_at ? <InfoRow label="遥测记录于">{fmtDateTime(state.telemetry_recorded_at)}{state.clock_estimated ? ' · 估算时间' : ''}</InfoRow> : null}
              </dl>
              {stateQ.error && state ? <p className="mt-2 text-[12px] text-warn">刷新状态失败：{errorMessage(stateQ.error)}。当前展示上次加载的数据。</p> : null}
            </section>

            {/* maintenance commands */}
            {canSend ? (
              <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
                <SectionHeader title="维护命令" subtitle="命令会排队等待相框取走；5 分钟内未取走会自动过期。" />
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <Button variant="secondary" size="sm" onClick={() => void runCommand('display.refresh')} loading={commandBusy === 'display.refresh'} disabled={commandBusy !== null}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    刷新屏幕
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void runCommand('display.test_pattern')} loading={commandBusy === 'display.test_pattern'} disabled={commandBusy !== null}>
                    <Palette className="size-3.5" aria-hidden="true" />
                    测试画面
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void runCommand('cache.clear')} loading={commandBusy === 'cache.clear'} disabled={commandBusy !== null}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    清除缓存
                  </Button>
                  {canManage ? (
                    <Button variant="secondary" size="sm" onClick={() => void runCommand('device.reboot')} loading={commandBusy === 'device.reboot'} disabled={commandBusy !== null}>
                      <Power className="size-3.5" aria-hidden="true" />
                      重启相框
                    </Button>
                  ) : null}
                </div>
                <p className="mt-2 text-[11px] leading-4 text-quiet">「刷新屏幕」「测试画面」用于确认显示与连接是否正常；「清除缓存」与「重启相框」会影响离线可用性，需要管理员及以上角色。</p>
              </section>
            ) : null}

            {/* device info */}
            <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
              <SectionHeader
                title="设备信息"
                action={
                  canManage ? (
                    <Button variant="ghost" size="sm" onClick={openEditModal}>
                      <Pencil className="size-3.5" aria-hidden="true" />
                      编辑
                    </Button>
                  ) : undefined
                }
              />
              <dl className="mt-2 space-y-1">
                <InfoRow label="设备名称">{detail.name}</InfoRow>
                <InfoRow label="型号">{detail.model}</InfoRow>
                <InfoRow label="硬件 ID">
                  <span className="font-mono text-[11px] break-all">{hardwareId || '—'}</span>
                </InfoRow>
                <InfoRow label="硬件版本">{detail.hardware_revision || '—'}</InfoRow>
                <InfoRow label="固件版本">{firmware || '尚未上报'}</InfoRow>
                <InfoRow label="分组">{groupName || '未分组'}</InfoRow>
                <InfoRow label="设备状态">{DEVICE_STATUS_LABEL[detail.status] || detail.status}</InfoRow>
                <InfoRow label="认领时间">{detail.claimed_at ? fmtDateTime(detail.claimed_at) : '—'}</InfoRow>
                <InfoRow label="激活时间">{detail.activated_at ? fmtDateTime(detail.activated_at) : '尚未激活'}</InfoRow>
                <InfoRow label="设备 ID">
                  <span className="font-mono text-[11px]">{detail.id}</span>
                </InfoRow>
                <InfoRow label="已关联相册">{detail.albums?.length ? `${detail.albums.length} 个` : '无'}</InfoRow>
                <InfoRow label="协作者">{detail.collaborator_count ?? 0} 人</InfoRow>
              </dl>
              {isOwner ? (
                <div className="mt-4 rounded-[20px] bg-danger-soft/70 p-3.5">
                  <p className="flex items-center gap-1.5 text-[13px] font-medium text-danger">
                    <Unplug className="size-4" aria-hidden="true" />
                    解绑设备
                  </p>
                  <p className="mt-1 text-[12px] leading-5 text-danger/85">解绑会撤销设备令牌、清空待执行队列，并使该设备的分享链接与设备级 API 令牌失效。相框需要重新配网并认领才能再次绑定，操作不可撤销。</p>
                  <Button variant="danger" size="sm" className="mt-2.5" onClick={() => void unbind()} loading={unbindBusy}>
                    <Unplug className="size-3.5" aria-hidden="true" />
                    {unbindBusy ? '正在解绑…' : '解绑这台设备'}
                  </Button>
                </div>
              ) : null}
            </section>
          </aside>
        </div>
      ) : null}

      {/* ================================================================ OTHER TABS */}
      {tab === 'config' ? <DeviceConfigPanel deviceId={deviceId} role={role} onChanged={() => { detailQ.reload(); stateQ.reload() }} /> : null}
      {tab === 'share' ? <DeviceSharePanel deviceId={deviceId} role={role} isOwner={isOwner} onChanged={() => { detailQ.reload(); groupsQ.reload() }} /> : null}
      {tab === 'data' ? <DeviceDataPanel deviceId={deviceId} /> : null}

      {/* ================================================================ MODALS */}
      {canSend ? <DeviceAirdropModal open={airdropOpen} deviceId={deviceId} deviceName={detail.name} onClose={() => setAirdropOpen(false)} onSent={() => { takeoversQ.reload(); detailQ.reload(); stateQ.reload() }} /> : null}

      {/* edit device info */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="编辑设备信息"
        description="修改设备名称或把它归到某个分组。分组用于在设备列表里筛选；不会影响相框本身的运行。"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditOpen(false)} disabled={editSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="edit-device-form" loading={editSaving}>
              保存修改
            </Button>
          </>
        }
      >
        <form id="edit-device-form" onSubmit={saveDeviceInfo} className="flex flex-col gap-4">
          <Field label="设备名称" htmlFor="edit-device-name" hint="1–80 个字符，会显示在设备列表与相框相关页面。" error={editError || undefined} required>
            <Input id="edit-device-name" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={80} autoFocus data-autofocus />
          </Field>
          <Field label="所属分组" htmlFor="edit-device-group" hint={groups.length === 0 ? '还没有分组。可以在「设备」页点「分组」创建。' : '选择「未分组」会把设备从当前分组移出。'}>
            <Select id="edit-device-group" value={editGroupId} onChange={(e) => setEditGroupId(e.target.value)}>
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </Select>
          </Field>
        </form>
      </Modal>

      {/* lock modal */}
      <Modal
        open={lockOpen}
        onClose={() => setLockOpen(false)}
        title="锁定当前画面"
        description={`把「${currentAsset?.title || '当前照片'}」固定在相框上，直到到达设定时间或你手动解除。锁定期间轮播与定时刷新会保持这张照片（投送等一次性事件仍按队列处理）。`}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setLockOpen(false)} disabled={lockBusy}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void submitLock()} loading={lockBusy}>
              <Lock className="size-4" aria-hidden="true" />
              {lockBusy ? '正在锁定…' : '确认锁定'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {lockError ? (
            <InlineNotice tone="danger" title="锁定没有成功">
              {lockError}
            </InlineNotice>
          ) : null}
          <Field label="保持时长" htmlFor="lock-duration" hint="时长从提交时刻开始计算；设备会先显示当前锁定的照片，再保持。">
            <Select id="lock-duration" value={lockDuration} onChange={(e) => setLockDuration(e.target.value)}>
              {LOCK_DURATIONS.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </Select>
          </Field>
          <InlineNotice tone="info">
            锁定的照片：<span className="font-medium">{currentAsset?.title || '当前画面'}</span>
            {currentAsset?.id ? ` （${currentAsset.id.slice(0, 8)}…）` : ''}。如果相框当前离线，锁定将在它下次同步时生效。
          </InlineNotice>
        </div>
      </Modal>

      {/* announcement modal */}
      <Modal
        open={annOpen}
        onClose={() => setAnnOpen(false)}
        title="新增定时提醒"
        description="到点后，相框会显示一条提醒（或播放语音）。开启设备的「为提醒主动唤醒」后，到点时间才会被纳入唤醒计划。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAnnOpen(false)} disabled={annCreating}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="announcement-form" loading={annCreating}>
              <Bell className="size-4" aria-hidden="true" />
              {annCreating ? '正在排期…' : '创建提醒'}
            </Button>
          </>
        }
      >
        <form id="announcement-form" onSubmit={createAnnouncement} className="flex flex-col gap-4">
          {annError ? (
            <InlineNotice tone="danger" title="提醒没有创建成功" action={<button type="button" onClick={() => setAnnError(null)} aria-label="关闭错误提示" className="rounded-full p-1 hover:bg-black/5"><X className="size-4" aria-hidden="true" /></button>}>
              {annError}
            </InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="标题" htmlFor="ann-title" hint="留空时相框会显示「提醒」。">
              <Input id="ann-title" value={annTitle} onChange={(e) => setAnnTitle(e.target.value)} maxLength={120} placeholder="例如：记得吃药" autoFocus data-autofocus />
            </Field>
            <Field label="类型" htmlFor="ann-kind">
              <Select id="ann-kind" value={annKind} onChange={(e) => setAnnKind(e.target.value)}>
                {Object.entries(ANN_KIND_LABEL).map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="提醒内容" htmlFor="ann-text" hint={`最多 1000 字，当前 ${annText.length} / 1000。文字、语音至少提供一个。`}>
            <Textarea id="ann-text" value={annText} onChange={(e) => setAnnText(e.target.value)} maxLength={1000} rows={3} placeholder="例如：今天降温了，出门记得带外套。" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="发送时间" htmlFor="ann-run-at" hint="按你当前浏览器时区选择；服务端以 UTC 存储。" required>
              <Input id="ann-run-at" type="datetime-local" value={annRunAt} onChange={(e) => setAnnRunAt(e.target.value)} required />
            </Field>
            <Field
              label="附带语音（可选）"
              htmlFor="ann-voice"
              hint={voiceQ.loading && !voiceQ.data ? '正在读取语音…' : voiceClips.length === 0 ? '还没有已就绪的语音，可以只发文字提醒。' : '到点时相框会播放这段语音。'}
            >
              <Select id="ann-voice" value={annVoiceId} onChange={(e) => setAnnVoiceId(e.target.value)} disabled={voiceClips.length === 0}>
                <option value="">不附带语音</option>
                {voiceClips.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title || '未命名语音'}
                    {c.duration_ms ? ` · ${(c.duration_ms / 1000).toFixed(1)} 秒` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <InlineNotice tone="info">
            提醒到点后，在线相框会立即收到门铃；休眠设备只有在开启「为提醒主动唤醒」且处于可唤醒状态时才会按时醒来，否则会在下次同步时执行。创建后会出现在「定时提醒」列表里，待发送的提醒可以取消。
          </InlineNotice>
        </form>
      </Modal>
    </div>
  )
}
