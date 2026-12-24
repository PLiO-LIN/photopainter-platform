import { useMemo, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  BookOpen,
  Check,
  Frame as FrameIcon,
  FolderPlus,
  Lock,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { DeviceGuideModal } from '../components/device/DeviceGuideModal'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { ActionMessage, DeviceGroup, DeviceSummary } from '../lib/types'

const TEMPLATE_SHORT: Record<string, string> = {
  pure_canvas_v1: '无模板',
  museum_v1: '展厅版画',
  magazine_v1: '独立刊物',
  minimal_v1: '东方留白',
  full_bleed_v1: '电影画幅',
  polaroid_v1: '胶片拍立得',
  postcard_v1: '航空明信片',
  grid_4_v1: '四格画廊',
  calendar_v1: '月历画报',
  info_panel_v1: '晨间日报',
  anniversary_v1: '时光纪念',
  weather_dress_v1: '气象穿搭',
  voice_badge_v1: '留声黑胶',
  note_card_v1: '今日便签',
}

function formatScheduleChip(d: DeviceSummary): string {
  const ch = d.power_source === 'usb' ? d.refresh_summary?.usb : d.refresh_summary?.battery
  if (!ch?.mode) return ''
  if (ch.mode === 'manual') return '手动切图'
  if (ch.mode === 'daily') return `每日 ${ch.daily_times?.length || 0} 次`
  const m = ch.interval_minutes
  if (!m) return ''
  return m >= 60 && m % 60 === 0 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`
}

function GroupsModal({
  groups,
  devices,
  onClose,
  onChanged,
}: {
  groups: DeviceGroup[]
  devices: DeviceSummary[]
  onClose: () => void
  onChanged: () => void
}) {
  const toast = useToast()
  const confirm = useConfirm()
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function create(e: FormEvent) {
    e.preventDefault()
    if (creating) return
    setError(null)
    if (!name.trim()) {
      setError('请输入分组名称')
      return
    }
    setCreating(true)
    try {
      await api.post('/device-groups', { name: name.trim() })
      toast.success('分组已创建')
      setName('')
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  async function rename(group: DeviceGroup) {
    if (busyId || !editName.trim()) return
    setBusyId(group.id)
    try {
      await api.patch(`/device-groups/${group.id}`, { name: editName.trim() })
      toast.success('已重命名')
      setEditingId(null)
      onChanged()
    } catch (err) {
      toast.error('重命名失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function remove(group: DeviceGroup) {
    if (busyId) return
    const ok = await confirm({
      title: `删除分组「${group.name}」？`,
      message: '组内设备将变为未分组。',
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(group.id)
    try {
      await api.delete(`/device-groups/${group.id}`)
      toast.success('已删除')
      onChanged()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="设备分组"
      size="sm"
      footer={
        <Button variant="secondary" onClick={onClose}>
          完成
        </Button>
      }
    >
      <form onSubmit={create} className="flex items-end gap-2">
        <Field label="名称" htmlFor="new-group-name" className="flex-1" error={error || undefined}>
          <Input id="new-group-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="客厅、书房…" autoFocus data-autofocus />
        </Field>
        <Button type="submit" variant="primary" loading={creating} className="shrink-0">
          <Plus className="size-4" aria-hidden="true" />
          创建
        </Button>
      </form>

      <div className="mt-4 flex flex-col gap-1.5">
        {groups.map((g) => {
          const count = devices.filter((d) => d.group_id === g.id).length
          const editing = editingId === g.id
          return (
            <div key={g.id} className="flex items-center gap-2 rounded-[14px] squircle bg-canvas px-3 py-2">
              {editing ? (
                <>
                  <Input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    maxLength={80}
                    className="h-9 flex-1 bg-surface text-[13px]"
                    aria-label="重命名分组"
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void rename(g)
                      }
                      if (e.key === 'Escape') setEditingId(null)
                    }}
                  />
                  <IconButton label="保存" size="sm" onClick={() => void rename(g)} disabled={busyId === g.id}>
                    <Check className="size-4" aria-hidden="true" />
                  </IconButton>
                  <IconButton label="取消" size="sm" onClick={() => setEditingId(null)}>
                    <X className="size-4" aria-hidden="true" />
                  </IconButton>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{g.name}</span>
                  <span className="tabular text-[12px] text-quiet">{count}</span>
                  <IconButton
                    label="重命名"
                    size="sm"
                    onClick={() => {
                      setEditingId(g.id)
                      setEditName(g.name)
                    }}
                    disabled={busyId !== null}
                  >
                    <Pencil className="size-4" aria-hidden="true" />
                  </IconButton>
                  <IconButton label="删除" size="sm" onClick={() => void remove(g)} disabled={busyId !== null} className="text-quiet hover:text-danger">
                    <Trash2 className="size-4" aria-hidden="true" />
                  </IconButton>
                </>
              )}
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

export default function DevicesPage() {
  useDocumentTitle('设备')
  const toast = useToast()
  const [searchParams, setSearchParams] = useSearchParams()
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [voiceBusyId, setVoiceBusyId] = useState<string | null>(null)

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[]; count: number }>('/devices', { signal }), 'devices-list')
  const groupsQ = useAsync((signal) => api.get<{ items: DeviceGroup[] }>('/device-groups', { signal }), 'devices-groups')
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])
  const groups = useMemo(() => groupsQ.data?.items ?? [], [groupsQ.data])

  const requestedGroup = searchParams.get('group') || 'all'
  const activeFilter = requestedGroup === 'all' || requestedGroup === 'none' || (!groupsQ.data && !groupsQ.error)
    ? requestedGroup
    : groups.some((g) => g.id === requestedGroup) ? requestedGroup : 'all'
  const setGroupFilter = (next: string) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'all') params.delete('group')
    else params.set('group', next)
    setSearchParams(params, { replace: true })
  }
  const detailHref = (deviceId: string) =>
    activeFilter === 'all' ? `/devices/${deviceId}` : `/devices/${deviceId}?group=${encodeURIComponent(activeFilter)}`
  const visible = useMemo(() => {
    if (activeFilter === 'all') return devices
    if (activeFilter === 'none') return devices.filter((d) => !d.group_id)
    return devices.filter((d) => d.group_id === activeFilter)
  }, [devices, activeFilter])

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
            <Button variant="secondary" size="sm" onClick={() => setGroupsOpen(true)}>
              <FolderPlus className="size-4" aria-hidden="true" />
              分组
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

      {groups.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {[
            { id: 'all', label: `全部 ${devices.length}` },
            ...groups.map((g) => ({ id: g.id, label: g.name })),
            ...(devices.some((d) => !d.group_id) ? [{ id: 'none', label: '未分组' }] : []),
          ].map((c) => {
            const active = activeFilter === c.id
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={active}
                onClick={() => setGroupFilter(c.id)}
                className={cx(
                  'inline-flex h-9 items-center rounded-full px-3.5 text-[13px] transition-colors',
                  active ? 'bg-ink font-medium text-white' : 'bg-surface text-muted shadow-soft hover:text-ink',
                )}
              >
                {c.label}
              </button>
            )
          })}
        </div>
      ) : null}

      {devicesQ.loading && !devicesQ.data ? (
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="rounded-[24px] squircle bg-surface p-3 shadow-soft">
              <div className="skeleton aspect-[5/3] rounded-[16px] squircle" />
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
      ) : visible.length === 0 ? (
        <div className="rounded-[22px] squircle bg-surface px-5 py-10 text-center shadow-soft">
          <p className="text-[15px] font-medium text-ink">该分组暂无设备</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => setGroupFilter('all')}>
            查看全部
          </Button>
        </div>
      ) : (
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {visible.map((d) => {
            const audioOn = d.audio_enabled ?? true
            const canManage = d.role === 'owner' || d.role === 'manager'
            const tplLabel = TEMPLATE_SHORT[d.template || 'pure_canvas_v1'] || '无模板'
            const schedLabel = formatScheduleChip(d)
            return (
              <article
                key={d.id}
                className="group flex flex-col rounded-[24px] squircle bg-surface p-3 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float"
              >
                <Link
                  to={detailHref(d.id)}
                  state={{ fromDevices: true }}
                  className="relative block aspect-[5/3] overflow-hidden rounded-[16px] squircle bg-[#e5e0d8] outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0]"
                  aria-label={`打开 ${d.name}`}
                >
                  <Thumb
                    src={d.current_asset?.preview_url || null}
                    alt={d.current_asset?.title || d.name}
                    rounded="rounded-[16px]"
                    className="h-full w-full"
                    imgClassName="object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                  />
                  {!d.current_asset?.preview_url ? (
                    <span className="absolute inset-0 flex items-center justify-center text-[#687580]">
                      <FrameIcon className="size-8" strokeWidth={1.3} aria-hidden="true" />
                    </span>
                  ) : null}
                  <span className="absolute top-2.5 left-2.5 inline-flex items-center gap-1.5 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-medium text-ink shadow-soft backdrop-blur">
                    {d.online ? (
                      <Wifi className="size-3 text-success" aria-hidden="true" />
                    ) : (
                      <WifiOff className={d.recently_synced ? 'size-3 text-[#a16a00]' : 'size-3 text-quiet'} aria-hidden="true" />
                    )}
                    {d.online ? '在线' : d.recently_synced ? '最近同步' : '离线'}
                  </span>
                  {d.locked_asset ? (
                    <span className="absolute top-2.5 right-2.5 flex size-7 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur" aria-label="已锁定">
                      <Lock className="size-3.5" aria-hidden="true" />
                    </span>
                  ) : null}
                </Link>

                <div className="flex flex-1 flex-col px-1.5 pt-3.5 pb-1">
                  <div className="flex items-center justify-between gap-2">
                    <Link to={detailHref(d.id)} state={{ fromDevices: true }} className="truncate text-[18px] leading-6 font-medium text-ink hover:text-link">
                      {d.name}
                    </Link>
                    {d.battery_percent !== null ? (
                      <span className="tabular inline-flex shrink-0 items-center gap-1 text-[12px] text-muted">
                        <BatteryCharging className={cx('size-3.5', d.charging ? 'text-success' : 'text-icon')} aria-hidden="true" />
                        {d.battery_percent}%
                      </span>
                    ) : null}
                  </div>

                  <p className="mt-1 truncate text-[12px] text-quiet">
                    {tplLabel}
                    {schedLabel ? ` · ${schedLabel}` : ''}
                    {d.pending_config ? ' · 待应用' : ''}
                  </p>

                  <div className="mt-4 flex items-center gap-2">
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
                      to={detailHref(d.id)}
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

      {groupsOpen ? (
        <GroupsModal
          groups={groups}
          devices={devices}
          onClose={() => setGroupsOpen(false)}
          onChanged={() => {
            groupsQ.reload()
            devicesQ.reload()
          }}
        />
      ) : null}

      <DeviceGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  )
}
