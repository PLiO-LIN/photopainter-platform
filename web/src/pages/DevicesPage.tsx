import { useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  BatteryCharging,
  Check,
  Frame as FrameIcon,
  FolderPlus,
  Lock,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import {
  Badge,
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
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { ActionMessage, DeviceGroup, DeviceSummary } from '../lib/types'

const ROLE_LABEL: Record<string, string> = {
  owner: '所有者',
  manager: '管理员',
  sender: '投送者',
  viewer: '只读',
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
      setError('请输入分组名称。')
      return
    }
    setCreating(true)
    try {
      await api.post('/device-groups', { name: name.trim() })
      toast.success('分组已创建', `「${name.trim()}」现在可以在设备详情里分配设备。`)
      setName('')
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  async function rename(group: DeviceGroup) {
    if (busyId) return
    if (!editName.trim()) {
      toast.error('分组名称不能为空')
      return
    }
    setBusyId(group.id)
    try {
      await api.patch(`/device-groups/${group.id}`, { name: editName.trim() })
      toast.success('分组已重命名')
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
    const count = devices.filter((d) => d.group_id === group.id).length
    const ok = await confirm({
      title: `删除分组「${group.name}」？`,
      message: count > 0 ? `组内的 ${count} 台设备不会被解绑，只会变为未分组。此操作不可撤销。` : '这个分组目前没有设备。此操作不可撤销。',
      confirmLabel: '删除分组',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(group.id)
    try {
      await api.delete(`/device-groups/${group.id}`)
      toast.success('分组已删除')
      onChanged()
    } catch (err) {
      toast.error('删除分组失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="设备分组"
      description="用分组把同一间屋子或同一类相框放在一起，设备列表可以按分组筛选。创建后，在设备详情的「设备信息」里选择分组即可。"
      size="md"
      footer={
        <Button variant="secondary" onClick={onClose}>
          完成
        </Button>
      }
    >
      <form onSubmit={create} className="flex flex-col gap-2">
        <div className="flex items-end gap-2">
          <Field label="新分组名称" htmlFor="new-group-name" className="flex-1" error={error || undefined}>
            <Input id="new-group-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="例如：客厅、书房、送给爸妈" autoFocus data-autofocus />
          </Field>
          <Button type="submit" variant="primary" loading={creating} className="mb-[1px] shrink-0">
            <Plus className="size-4" aria-hidden="true" />
            创建
          </Button>
        </div>
      </form>

      <div className="mt-4 flex flex-col gap-2">
        {groups.length === 0 ? (
          <div className="rounded-[20px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">
            <FolderPlus className="mx-auto mb-2 size-6 text-quiet" aria-hidden="true" />
            还没有设备分组。在上面输入名称即可创建第一个。
          </div>
        ) : (
          groups.map((g) => {
            const count = devices.filter((d) => d.group_id === g.id).length
            const editing = editingId === g.id
            return (
              <div key={g.id} className="flex items-center gap-2 rounded-[20px] bg-canvas px-3 py-2.5">
                {editing ? (
                  <>
                    <Input
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      maxLength={80}
                      className="h-9 flex-1 bg-surface text-[13px]"
                      aria-label={`重命名 ${g.name}`}
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void rename(g)
                        }
                        if (e.key === 'Escape') setEditingId(null)
                      }}
                    />
                    <IconButton label="保存分组名称" size="sm" onClick={() => void rename(g)} disabled={busyId === g.id}>
                      <Check className="size-4" aria-hidden="true" />
                    </IconButton>
                    <IconButton label="取消重命名" size="sm" onClick={() => setEditingId(null)}>
                      <X className="size-4" aria-hidden="true" />
                    </IconButton>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-medium text-ink">{g.name}</span>
                      <span className="block text-[11px] text-quiet">{count} 台设备</span>
                    </span>
                    <IconButton
                      label={`重命名分组 ${g.name}`}
                      size="sm"
                      onClick={() => {
                        setEditingId(g.id)
                        setEditName(g.name)
                      }}
                      disabled={busyId !== null}
                    >
                      <Pencil className="size-4" aria-hidden="true" />
                    </IconButton>
                    <IconButton label={`删除分组 ${g.name}`} size="sm" onClick={() => void remove(g)} disabled={busyId !== null} className="text-quiet hover:text-danger">
                      <Trash2 className="size-4" aria-hidden="true" />
                    </IconButton>
                  </>
                )}
              </div>
            )
          })
        )}
      </div>
    </Modal>
  )
}

export default function DevicesPage() {
  useDocumentTitle('设备')
  const toast = useToast()
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)

  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[]; count: number }>('/devices', { signal }), 'devices-list')
  const groupsQ = useAsync((signal) => api.get<{ items: DeviceGroup[] }>('/device-groups', { signal }), 'devices-groups')
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])
  const groups = useMemo(() => groupsQ.data?.items ?? [], [groupsQ.data])

  const visible = useMemo(() => {
    if (groupFilter === 'all') return devices
    if (groupFilter === 'none') return devices.filter((d) => !d.group_id)
    return devices.filter((d) => d.group_id === groupFilter)
  }, [devices, groupFilter])

  // A filter pointing to a deleted group falls back to "all".
  const activeFilter = groupFilter !== 'all' && groupFilter !== 'none' && !groups.some((g) => g.id === groupFilter) ? 'all' : groupFilter

  async function syncNow(d: DeviceSummary) {
    if (syncingId) return
    setSyncingId(d.id)
    try {
      const res = await api.post<ActionMessage>(`/devices/${d.id}/sync-now`)
      toast.success(res.delivered_hint ? '门铃已送达相框' : '同步请求已记录', res.message || '')
      devicesQ.reload()
    } catch (err) {
      toast.error('同步门铃没有发出', errorMessage(err))
    } finally {
      setSyncingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        eyebrow="DEVICES"
        title="设备"
        subtitle="管理你的 PhotoPainter 相框：查看在线状态、电量与当前画面，进入设备后可以控制播放、调整配置、邀请协作者与推送照片。"
        actions={
          <>
            <Button variant="secondary" onClick={() => setGroupsOpen(true)}>
              <FolderPlus className="size-4" aria-hidden="true" />
              分组
            </Button>
            <Link
              to="/pair"
              className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black shadow-[0_1px_2px_rgba(23,42,58,0.08)] transition-colors hover:bg-primary-deep"
            >
              <QrCode className="size-4" aria-hidden="true" />
              配对新设备
            </Link>
          </>
        }
      />

      {devices.length > 0 || groups.length > 0 ? (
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
                  'inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] transition-colors',
                  active ? 'bg-primary font-medium text-black' : 'bg-surface text-muted shadow-soft hover:text-ink',
                )}
              >
                {c.label}
              </button>
            )
          })}
          <span className="ml-auto hidden text-[12px] text-quiet sm:inline">
            {devices.filter((d) => d.online).length} / {devices.length} 台在线
          </span>
        </div>
      ) : null}

      {devicesQ.loading && !devicesQ.data ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="rounded-card-lg bg-surface p-3 shadow-soft">
              <div className="skeleton aspect-[5/3] rounded-[26px]" />
              <div className="px-2 pt-4 pb-2">
                <div className="skeleton h-5 w-1/2 rounded-full" />
                <div className="skeleton mt-2 h-4 w-3/4 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : devicesQ.error && !devicesQ.data ? (
        <ErrorState error={devicesQ.error} onRetry={devicesQ.reload} title="设备列表没有加载出来" />
      ) : devices.length === 0 ? (
        <EmptyState
          icon={FrameIcon}
          title="还没有配对的相框"
          description="打开相框的配对页面，屏幕上会出现一个 6 位配对码（或二维码链接）。回到这里输入它，就能认领第一台 PhotoPainter。"
          action={
            <>
              <Link
                to="/pair"
                className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black transition-colors hover:bg-primary-deep"
              >
                <QrCode className="size-4" aria-hidden="true" />
                开始配对
              </Link>
              <Link to="/gallery?upload=1" className="inline-flex h-11 items-center gap-1.5 rounded-full bg-chip px-4 text-[14px] font-medium text-ink transition-colors hover:bg-chip-strong">
                先上传几张照片
              </Link>
            </>
          }
        />
      ) : visible.length === 0 ? (
        <div className="rounded-card bg-surface px-5 py-10 text-center shadow-soft">
          <p className="text-[15px] font-medium text-ink">这个筛选里还没有设备</p>
          <p className="mt-1 text-[13px] text-muted">可以在设备详情的「设备信息」里把设备分配到分组，或切回全部设备。</p>
          <Button variant="secondary" className="mt-4" onClick={() => setGroupFilter('all')}>
            查看全部设备
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
          {visible.map((d) => {
            const groupName = d.group_id ? groups.find((g) => g.id === d.group_id)?.name : null
            return (
              <article key={d.id} className="group flex flex-col rounded-card-lg bg-surface p-3 shadow-soft transition-all duration-300 hover:-translate-y-1 hover:shadow-float">
                <Link to={`/devices/${d.id}`} className="relative block aspect-[5/3] overflow-hidden rounded-[26px] bg-[#d8d3cb] outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0]" aria-label={`打开设备 ${d.name}`}>
                  <Thumb
                    src={d.current_asset?.preview_url || null}
                    alt={d.current_asset?.title || `${d.name} 当前画面`}
                    rounded="rounded-[26px]"
                    className="h-full w-full"
                    imgClassName="object-cover transition-transform duration-500 group-hover:scale-[1.035]"
                  />
                  {d.current_asset?.preview_url ? (
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent px-4 pt-10 pb-3">
                      <span className="line-clamp-1 text-[13px] font-medium text-white">{d.current_asset.title || '当前画面'}</span>
                    </span>
                  ) : (
                    <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-[#5d6b76]">
                      <FrameIcon className="size-7" strokeWidth={1.4} aria-hidden="true" />
                      <span className="text-[12px]">还没有推送过画面</span>
                    </span>
                  )}
                  <span className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-white/88 px-2.5 py-1 text-[11px] font-medium text-ink shadow-soft backdrop-blur">
                    {d.online ? <Wifi className="size-3 text-success" aria-hidden="true" /> : <WifiOff className="size-3 text-quiet" aria-hidden="true" />}
                    {d.online ? '在线' : '休眠 / 离线'}
                  </span>
                  {d.pending_config ? (
                    <span className="absolute top-3 right-3 rounded-full bg-[#fff2d6] px-2.5 py-1 text-[11px] font-medium text-[#8b5e00] shadow-soft">
                      配置待应用
                    </span>
                  ) : null}
                </Link>

                <div className="flex flex-1 flex-col px-2 pt-4 pb-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link to={`/devices/${d.id}`} className="block truncate text-[20px] leading-7 font-[440] tracking-[-0.01em] text-ink outline-none hover:text-[#0b57d0] focus-visible:underline">
                        {d.name}
                      </Link>
                      <p className="mt-0.5 truncate text-[12px] text-quiet">
                        {d.model}
                        {d.firmware_version ? ` · 固件 ${d.firmware_version}` : ''}
                        {groupName ? ` · ${groupName}` : ''}
                      </p>
                    </div>
                    {d.role && d.role !== 'owner' ? <Badge tone="sky">{ROLE_LABEL[d.role] || d.role}</Badge> : null}
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px]">
                    <span className="inline-flex items-center gap-1 rounded-full bg-canvas px-2.5 py-1 text-muted">
                      <BatteryCharging className="size-3.5 text-icon" aria-hidden="true" />
                      {d.battery_percent !== null ? `${d.battery_percent}%${d.charging ? ' · 充电中' : ''}` : '电量未上报'}
                    </span>
                    <span className="rounded-full bg-canvas px-2.5 py-1 text-muted">{d.last_seen_at ? `上次在线 ${timeAgo(d.last_seen_at)}` : '尚未上线'}</span>
                    {d.locked_asset ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-canvas px-2.5 py-1 text-muted">
                        <Lock className="size-3" aria-hidden="true" />
                        已锁定
                      </span>
                    ) : null}
                  </div>

                  <p className="mt-2.5 line-clamp-1 text-[12px] text-quiet" title={d.next_sync_at || undefined}>
                    {d.next_sync_at ? `下次计划同步：${fmtDateTime(d.next_sync_at)}` : '暂无计划同步时间'}
                  </p>

                  <div className="mt-3 flex items-center gap-2 border-t border-[#efebe6] pt-3">
                    <Button variant="secondary" size="sm" className="flex-1" onClick={() => void syncNow(d)} loading={syncingId === d.id}>
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      立即同步
                    </Button>
                    <Link
                      to={`/devices/${d.id}`}
                      className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 text-[13px] font-medium text-black transition-colors hover:bg-primary-deep"
                    >
                      打开设备
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {devicesQ.error && devicesQ.data ? (
        <InlineNotice tone="warn" title="刷新设备列表时出错">
          {errorMessage(devicesQ.error)} · 当前展示的是上次成功加载的列表。
        </InlineNotice>
      ) : null}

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
    </div>
  )
}
