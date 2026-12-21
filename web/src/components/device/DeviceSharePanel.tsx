import { useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import {
  Album as AlbumIcon,
  CheckCircle2,
  Clock,
  ExternalLink,
  Link2,
  Mail,
  Plus,
  Share2,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import {
  Avatar,
  Badge,
  Button,
  CopyField,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Select,
} from '../ui'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { cx, fmtDateTime, fmtNumber } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { Album, Collaborator, DeviceRole, Invitation, ShareLink } from '../../lib/types'

const ROLE_LABEL: Record<string, string> = {
  owner: '所有者',
  manager: '管理员',
  sender: '投送者',
  viewer: '只读',
}
const ROLE_HINT: Record<string, string> = {
  manager: '可修改配置、关联相册、管理分享链接、投送与控制播放',
  sender: '可投送照片 / 留言 / 提醒，并控制播放与锁定',
  viewer: '只能查看设备状态、历史与配置',
}
const SHARE_MODE_LABEL: Record<string, { name: string; desc: string; icon: typeof Link2 }> = {
  f: { name: '访客上传 / 留言', desc: '拿到链接的人无需登录，可以上传照片并留言到这台相框。', icon: Mail },
  d: { name: '只读设备展示', desc: '拿到链接的人可以只读查看这台相框正在展示的照片与故事。', icon: ExternalLink },
}

interface InviteCreated {
  email: string
  role: string
  acceptPath: string
  fullUrl: string
  expiresAt: string
  message?: string
}

interface LinkCreated {
  id: string
  mode: 'f' | 'd'
  label: string
  fullUrl: string
  note?: string
  expiresAt: string | null
  maxUses: number | null
}

function mapLink(l: ShareLink): ShareLink {
  return l
}

export function DeviceSharePanel({ deviceId, role, isOwner, onChanged }: { deviceId: string; role: DeviceRole; isOwner: boolean; onChanged: () => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const canManage = role === 'owner' || role === 'manager'

  const collabsQ = useAsync((signal) => api.get<{ items: Collaborator[] }>(`/devices/${deviceId}/collaborators`, { signal }), `device-collabs-${deviceId}`)
  const invQ = useAsync((signal) => api.get<{ items: Invitation[] }>(`/devices/${deviceId}/invitations`, { signal }), `device-invites-${deviceId}`, { enabled: isOwner })
  const linksQ = useAsync((signal) => api.get<{ items: ShareLink[] }>(`/devices/${deviceId}/share-links`, { signal }), `device-sharelinks-${deviceId}`, { enabled: canManage })
  const albumsQ = useAsync((signal) => api.get<{ items: Album[] }>('/albums', { signal }), `device-share-albums-${deviceId}`)
  const linkedQ = useAsync(
    (signal) => api.get<{ items: Array<{ id: string; name: string; description?: string; item_count?: number; added_by_user_id?: string }> }>(`/devices/${deviceId}/albums`, { signal }),
    `device-linked-albums-${deviceId}`,
  )

  const collabs = useMemo(() => collabsQ.data?.items ?? [], [collabsQ.data])
  const invitations = useMemo(() => invQ.data?.items ?? [], [invQ.data])
  const links = useMemo(() => (linksQ.data?.items ?? []).map(mapLink), [linksQ.data])
  const allAlbums = useMemo(() => albumsQ.data?.items ?? [], [albumsQ.data])
  const linkedAlbums = useMemo(() => linkedQ.data?.items ?? [], [linkedQ.data])
  const linkedIds = useMemo(() => new Set(linkedAlbums.map((a) => a.id)), [linkedAlbums])
  const availableAlbums = useMemo(() => allAlbums.filter((a) => !linkedIds.has(a.id)), [allAlbums, linkedIds])

  /* ---------------------------------------------- collaborators state */
  const [email, setEmail] = useState('')
  const [newRole, setNewRole] = useState<'viewer' | 'sender' | 'manager'>('viewer')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [inviteCreated, setInviteCreated] = useState<InviteCreated | null>(null)
  const [roleBusy, setRoleBusy] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  /* ---------------------------------------------- share link state */
  const [mode, setMode] = useState<'f' | 'd'>('f')
  const [label, setLabel] = useState('')
  const [expires, setExpires] = useState('30')
  const [maxUses, setMaxUses] = useState('')
  const [creatingLink, setCreatingLink] = useState(false)
  const [linkError, setLinkError] = useState<string | null>(null)
  const [createdLink, setCreatedLink] = useState<LinkCreated | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  /* ---------------------------------------------- albums state */
  const [albumToLink, setAlbumToLink] = useState('')
  const [linkingAlbum, setLinkingAlbum] = useState(false)
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null)
  const effectiveAlbumToLink = albumToLink || availableAlbums[0]?.id || ''

  async function addCollaborator(e: FormEvent) {
    e.preventDefault()
    if (adding || !isOwner) return
    setAddError(null)
    const value = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
      setAddError('请输入有效的邮箱地址。')
      return
    }
    setAdding(true)
    try {
      const res = await api.post<{
        status: 'added' | 'invited'
        collaborator?: Collaborator
        invitation_id?: string
        invite_token?: string | null
        accept_path?: string
        accept_url?: string
        expires_at?: string
        message?: string
      }>(`/devices/${deviceId}/collaborators`, { email: value, role: newRole })
      if (res.status === 'invited' && res.accept_path) {
        const fullUrl = window.location.origin + res.accept_path
        setInviteCreated({
          email: value,
          role: newRole,
          acceptPath: res.accept_path,
          fullUrl,
          expiresAt: res.expires_at || '',
          message: res.message,
        })
        toast.success('已创建邀请', '对方还没有注册；请把仅显示一次的邀请链接发给他/她。')
      } else {
        toast.success('协作者已添加', `${value} 现在是此设备的${ROLE_LABEL[newRole] || newRole}。`)
        setEmail('')
      }
      collabsQ.reload()
      invQ.reload()
      onChanged()
    } catch (err) {
      setAddError(errorMessage(err))
    } finally {
      setAdding(false)
    }
  }

  async function changeRole(c: Collaborator, next: string) {
    if (roleBusy || !isOwner) return
    setRoleBusy(c.user_id)
    try {
      await api.patch(`/devices/${deviceId}/collaborators/${c.user_id}`, { role: next })
      toast.success('角色已更新', `${c.display_name || c.email || '协作者'} 现在是${ROLE_LABEL[next] || next}。`)
      collabsQ.reload()
      onChanged()
    } catch (err) {
      toast.error('角色更新失败', errorMessage(err))
      collabsQ.reload()
    } finally {
      setRoleBusy(null)
    }
  }

  async function removeCollaborator(c: Collaborator) {
    if (removingId || !isOwner) return
    const ok = await confirm({
      title: `移除协作者「${c.display_name || c.email || '成员'}」？`,
      message: '移除后，对方上传到这台设备的照片会从后续轮播与待执行队列中排除，历史播放记录会脱敏保留。此操作不可撤销，但可以重新邀请。',
      confirmLabel: '移除协作者',
      tone: 'danger',
    })
    if (!ok) return
    setRemovingId(c.user_id)
    try {
      const res = await api.delete<{ ok: boolean; message?: string }>(`/devices/${deviceId}/collaborators/${c.user_id}`)
      toast.success('协作者已移除', res.message || '其内容已从后续轮播中排除。')
      collabsQ.reload()
      onChanged()
    } catch (err) {
      toast.error('移除协作者失败', errorMessage(err))
    } finally {
      setRemovingId(null)
    }
  }

  async function createShareLink(e: FormEvent) {
    e.preventDefault()
    if (creatingLink || !canManage) return
    setLinkError(null)
    const days = expires === 'never' ? undefined : Number(expires)
    const uses = maxUses.trim() ? Number(maxUses) : undefined
    if (uses !== undefined && (!Number.isInteger(uses) || uses < 1 || uses > 1000000)) {
      setLinkError('最大使用次数需为 1 到 1,000,000 之间的整数，或留空表示不限。')
      return
    }
    setCreatingLink(true)
    try {
      const res = await api.post<ShareLink>(`/devices/${deviceId}/share-links`, {
        mode,
        label: label.trim(),
        expires_in_days: days,
        max_uses: uses,
      })
      const path = res.path || ''
      setCreatedLink({
        id: res.id,
        mode: res.mode,
        label: res.label,
        fullUrl: path ? window.location.origin + path : res.url || '',
        note: res.note,
        expiresAt: res.expires_at,
        maxUses: res.max_uses,
      })
      setLabel('')
      setMaxUses('')
      linksQ.reload()
      toast.success('分享链接已创建', '链接令牌只显示这一次，请立即复制并妥善保管。')
    } catch (err) {
      setLinkError(errorMessage(err))
    } finally {
      setCreatingLink(false)
    }
  }

  async function revokeLink(l: ShareLink) {
    if (revokingId) return
    const ok = await confirm({
      title: '停用这条分享链接？',
      message: `停用后，已发出的链接立即失效且无法恢复。${l.label ? `（${l.label}）` : ''}`,
      confirmLabel: '停用链接',
      tone: 'danger',
    })
    if (!ok) return
    setRevokingId(l.id)
    try {
      await api.delete(`/devices/${deviceId}/share-links/${l.id}`)
      toast.success('分享链接已停用')
      linksQ.reload()
      if (createdLink?.id === l.id) setCreatedLink(null)
    } catch (err) {
      toast.error('停用链接失败', errorMessage(err))
    } finally {
      setRevokingId(null)
    }
  }

  async function linkAlbum() {
    if (linkingAlbum || !canManage) return
    const albumId = effectiveAlbumToLink
    if (!albumId) return
    const album = availableAlbums.find((a) => a.id === albumId)
    setLinkingAlbum(true)
    try {
      const res = await api.post<{ ok: boolean; album_id: string; config_version?: number }>(`/devices/${deviceId}/albums`, { album_id: albumId })
      toast.success('相册已关联', `「${album?.name || '相册'}」已加入轮播来源${typeof res.config_version === 'number' ? `，生成配置 v${res.config_version}` : ''}；设备将在下次同步时获取。`)
      setAlbumToLink('')
      linkedQ.reload()
      onChanged()
    } catch (err) {
      toast.error('关联相册失败', errorMessage(err))
    } finally {
      setLinkingAlbum(false)
    }
  }

  async function unlinkAlbum(albumId: string, name: string) {
    if (unlinkingId || !canManage) return
    const ok = await confirm({
      title: `取消关联相册「${name}」？`,
      message: '取消关联后，这个相册的照片会从设备轮播来源中移除，并生成新的配置版本；相册与照片本身不会被删除。',
      confirmLabel: '取消关联',
      tone: 'danger',
    })
    if (!ok) return
    setUnlinkingId(albumId)
    try {
      await api.delete(`/devices/${deviceId}/albums/${albumId}`)
      toast.success('已取消关联', `「${name}」不再作为这台设备的轮播来源。`)
      linkedQ.reload()
      onChanged()
    } catch (err) {
      toast.error('取消关联失败', errorMessage(err))
    } finally {
      setUnlinkingId(null)
    }
  }

  const pendingInvites = invitations.filter((i) => i.pending)
  const currentUserIsOwner = isOwner

  return (
    <div className="flex flex-col gap-4">
      {/* ------------------------------------------------ collaborators */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-[18px] leading-7 font-[450] text-ink">
              <Users className="size-4.5 text-icon" aria-hidden="true" />
              协作者
              <span className="rounded-full bg-chip px-2 py-0.5 text-[11px] font-normal text-muted">{collabs.length} 人</span>
            </h2>
            <p className="mt-1 max-w-[64ch] text-[13px] leading-5 text-quiet">一起看同一台相框的人。所有者可以邀请成员并分配权限；成员之间共享相框的轮播与投送，但各自上传的照片仍归各自所有。</p>
          </div>
          <div className="hidden items-center gap-1.5 rounded-full bg-canvas px-3 py-1.5 text-[11px] text-quiet sm:flex">
            <ShieldCheck className="size-3.5 text-icon" aria-hidden="true" />
            所有者管理成员与权限
          </div>
        </div>

        {collabsQ.loading && !collabsQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="skeleton h-16 rounded-[20px]" />
            ))}
          </div>
        ) : collabsQ.error && !collabsQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={collabsQ.error} onRetry={collabsQ.reload} title="协作者列表没有加载出来" />
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {collabs.map((c) => {
              const isDeviceOwner = c.role === 'owner' || c.user_id === collabs.find((x) => x.role === 'owner')?.user_id
              return (
                <div key={c.id} className="flex flex-wrap items-center gap-3 rounded-[20px] bg-canvas px-3.5 py-3">
                  <Avatar name={c.display_name || c.email || '成员'} />
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-[14px] font-medium text-ink">
                      {c.display_name || '未命名成员'}
                      {isDeviceOwner ? (
                        <span className="rounded-full bg-primary/45 px-2 py-0.5 text-[10px] font-medium text-[#0c3c60]">所有者{isOwner ? ' · 你' : ''}</span>
                      ) : null}
                    </p>
                    <p className="truncate text-[12px] text-quiet">{c.email || '邮箱不可见'}</p>
                  </div>
                  {isDeviceOwner ? (
                    <Badge tone="sky">所有者</Badge>
                  ) : canManage && isOwner ? (
                    <div className="flex items-center gap-1.5">
                      <Select
                        aria-label={`调整 ${c.display_name || c.email || '协作者'} 的角色`}
                        value={c.role}
                        onChange={(e) => void changeRole(c, e.target.value)}
                        disabled={roleBusy !== null || removingId !== null}
                        className="h-9 w-[104px] text-[12px]"
                      >
                        <option value="manager">管理员</option>
                        <option value="sender">投送者</option>
                        <option value="viewer">只读</option>
                      </Select>
                      <IconButton
                        label={`移除协作者 ${c.display_name || c.email || ''}`}
                        size="sm"
                        onClick={() => void removeCollaborator(c)}
                        disabled={removingId !== null || roleBusy !== null}
                        className="text-quiet hover:text-danger"
                      >
                        <Trash2 className="size-4" aria-hidden="true" />
                      </IconButton>
                    </div>
                  ) : (
                    <div className="text-right">
                      <Badge tone={c.role === 'manager' ? 'sky' : 'neutral'}>{ROLE_LABEL[c.role] || c.role}</Badge>
                      <p className="mt-0.5 text-[10px] text-quiet">{ROLE_HINT[c.role] || ''}</p>
                    </div>
                  )}
                </div>
              )
            })}
            {currentUserIsOwner && collabs.length === 1 ? (
              <p className="px-1 text-[12px] leading-5 text-quiet">目前只有你一个人。把家人或朋友加进来，他们也能向这台相框投送照片和留言。</p>
            ) : null}
          </div>
        )}

        {!isOwner ? (
          <InlineNotice className="mt-4" tone="neutral" title="只有设备所有者可以管理协作者">
            你可以查看成员列表、使用自己角色允许的功能；如需邀请或调整成员，请联系设备所有者。
          </InlineNotice>
        ) : (
          <form onSubmit={addCollaborator} className="mt-5 rounded-[22px] bg-canvas p-3.5">
            <p className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              <UserPlus className="size-4 text-icon" aria-hidden="true" />
              添加协作者
            </p>
            <p className="mt-0.5 text-[12px] leading-5 text-quiet">输入对方的登录邮箱。已注册的账号会立即加入；未注册的邮箱会生成一条 7 天内有效的邀请链接，需要你手动发给对方（平台不会自动发送邮件）。</p>
            <div className="mt-3 flex flex-col gap-2.5 md:flex-row md:items-end">
              <Field label="邮箱" htmlFor="collab-email" className="flex-1" error={addError || undefined}>
                <Input id="collab-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" autoComplete="off" spellCheck={false} />
              </Field>
              <Field label="角色" htmlFor="collab-role" className="md:w-[150px]">
                <Select id="collab-role" value={newRole} onChange={(e) => setNewRole(e.target.value as 'viewer' | 'sender' | 'manager')}>
                  <option value="viewer">只读</option>
                  <option value="sender">投送者</option>
                  <option value="manager">管理员</option>
                </Select>
              </Field>
              <Button type="submit" variant="primary" loading={adding} className="shrink-0 md:mb-[1px]">
                <Plus className="size-4" aria-hidden="true" />
                {adding ? '正在添加…' : '添加 / 邀请'}
              </Button>
            </div>
            <p className="mt-2 text-[11px] leading-4 text-quiet">当前角色：{ROLE_LABEL[newRole]} — {ROLE_HINT[newRole]}</p>
          </form>
        )}

        {inviteCreated ? (
          <div className="mt-4 rounded-[22px] bg-[#eef6ff] p-3.5">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="flex items-center gap-1.5 text-[13px] font-medium text-[#0c3c60]">
                  <Clock className="size-3.5" aria-hidden="true" />
                  邀请链接 · 只显示这一次
                </p>
                <p className="mt-1 text-[12px] leading-5 text-[#2c4c62]">
                  发给 <span className="font-medium">{inviteCreated.email}</span>，对方需用同一邮箱登录或注册后打开链接接受（角色：{ROLE_LABEL[inviteCreated.role] || inviteCreated.role}）。
                  {inviteCreated.expiresAt ? ` 有效期至 ${fmtDateTime(inviteCreated.expiresAt)}。` : ''}
                  {inviteCreated.message ? ` ${inviteCreated.message}` : ''}
                </p>
              </div>
              <IconButton label="收起邀请链接" size="sm" onClick={() => setInviteCreated(null)}>
                <X className="size-4" aria-hidden="true" />
              </IconButton>
            </div>
            <div className="mt-2.5">
              <CopyField value={inviteCreated.fullUrl} label="邀请链接" />
            </div>
            <p className="mt-2 text-[11px] leading-4 text-quiet">链接里的令牌只显示这一次；离开页面后将无法再次查看，只能重新邀请。</p>
          </div>
        ) : null}
      </section>

      {/* ------------------------------------------------ pending invitations */}
      {isOwner ? (
        <section className="rounded-card bg-surface p-4 shadow-soft md:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[16px] font-medium text-ink">
              <Mail className="size-4 text-icon" aria-hidden="true" />
              待接受的邀请
              {pendingInvites.length > 0 ? <span className="rounded-full bg-chip px-2 py-0.5 text-[11px] font-normal text-muted">{pendingInvites.length}</span> : null}
            </h2>
            <span className="text-[11px] text-quiet">邀请链接有效期内未接受 · 无法在此撤回，请让链接自然过期</span>
          </div>
          {invQ.loading && !invQ.data ? (
            <div className="skeleton mt-3 h-12 rounded-[18px]" />
          ) : invQ.error && !invQ.data ? (
            <p className="mt-3 text-[12px] text-warn">邀请列表读取失败：{errorMessage(invQ.error)}</p>
          ) : pendingInvites.length === 0 ? (
            <p className="mt-3 rounded-[18px] bg-canvas px-4 py-4 text-[12px] leading-5 text-muted">没有待接受的邀请。添加尚未注册的邮箱后，会在这里看到邀请记录。</p>
          ) : (
            <div className="mt-3 flex flex-col gap-1.5">
              {pendingInvites.map((inv) => (
                <div key={inv.id} className="flex flex-wrap items-center gap-2 rounded-[18px] bg-canvas px-3.5 py-2.5 text-[12px]">
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{inv.email}</span>
                  <Badge tone="neutral">{ROLE_LABEL[inv.role] || inv.role}</Badge>
                  <span className="text-quiet">有效期至 {fmtDateTime(inv.expires_at)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {/* ------------------------------------------------ share links */}
      {canManage ? (
        <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-[18px] leading-7 font-[450] text-ink">
                <Share2 className="size-4.5 text-icon" aria-hidden="true" />
                分享链接
              </h2>
              <p className="mt-1 max-w-[68ch] text-[13px] leading-5 text-quiet">不需要登录的公开入口：访客可以上传照片并给相框留言，或者只读查看这台相框当前展示的照片。令牌只在创建时显示一次，过期、达到次数或手动停用后立即失效。</p>
            </div>
          </div>

          {createdLink ? (
            <div className="mt-4 rounded-[24px] bg-[#eef6ff] p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="flex items-center gap-1.5 text-[13px] font-medium text-[#0c3c60]">
                    <CheckCircle2 className="size-4" aria-hidden="true" />
                    {SHARE_MODE_LABEL[createdLink.mode]?.name || createdLink.mode} 链接已创建 · 只显示这一次
                  </p>
                  <p className="mt-1 text-[12px] leading-5 text-[#2c4c62]">
                    {createdLink.label ? `标签：${createdLink.label}。` : ''}
                    {createdLink.expiresAt ? ` 有效期至 ${fmtDateTime(createdLink.expiresAt)}。` : ' 永不过期。'}
                    {createdLink.maxUses ? ` 最多使用 ${fmtNumber(createdLink.maxUses)} 次。` : ' 不限使用次数。'}
                    {createdLink.note ? ` ${createdLink.note}` : ''}
                  </p>
                </div>
                <IconButton label="收起新建的分享链接" size="sm" onClick={() => setCreatedLink(null)}>
                  <X className="size-4" aria-hidden="true" />
                </IconButton>
              </div>
              <div className="mt-2.5">
                <CopyField value={createdLink.fullUrl} label="分享链接（当前站点地址）" />
              </div>
              <p className="mt-2 text-[11px] leading-4 text-quiet">这里按当前访问的站点地址拼接，便于直接在本环境分享；令牌不会再次显示，请现在复制保存。</p>
            </div>
          ) : null}

          <form onSubmit={createShareLink} className="mt-4 rounded-[22px] bg-canvas p-3.5">
            <p className="text-[13px] font-medium text-ink">新建分享链接</p>
            <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              <Field label="类型" htmlFor="share-mode">
                <Select id="share-mode" value={mode} onChange={(e) => setMode(e.target.value === 'd' ? 'd' : 'f')}>
                  <option value="f">访客上传 / 留言（/f/…）</option>
                  <option value="d">只读设备展示（/d/…）</option>
                </Select>
              </Field>
              <Field label="标签（可选）" htmlFor="share-label" hint="方便自己识别，例如「客厅相框给爸妈」。">
                <Input id="share-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder="例如：给家人的上传入口" />
              </Field>
              <Field label="有效期" htmlFor="share-expires">
                <Select id="share-expires" value={expires} onChange={(e) => setExpires(e.target.value)}>
                  <option value="7">7 天</option>
                  <option value="30">30 天</option>
                  <option value="90">90 天</option>
                  <option value="never">永不过期</option>
                </Select>
              </Field>
              <Field label="最大使用次数（可选）" htmlFor="share-max-uses" hint="留空表示不限次数。" error={linkError || undefined}>
                <Input id="share-max-uses" type="number" min={1} max={1000000} step={1} value={maxUses} onChange={(e) => setMaxUses(e.target.value)} placeholder="不限" inputMode="numeric" />
              </Field>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] leading-5 text-quiet">{SHARE_MODE_LABEL[mode]?.desc}</p>
              <Button type="submit" variant="primary" loading={creatingLink}>
                <Link2 className="size-4" aria-hidden="true" />
                {creatingLink ? '正在创建…' : '创建分享链接'}
              </Button>
            </div>
          </form>

          {linksQ.loading && !linksQ.data ? (
            <div className="mt-4 flex flex-col gap-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <div key={i} className="skeleton h-16 rounded-[20px]" />
              ))}
            </div>
          ) : linksQ.error && !linksQ.data ? (
            <div className="mt-4">
              <ErrorState compact error={linksQ.error} onRetry={linksQ.reload} title="分享链接没有加载出来" />
            </div>
          ) : links.length === 0 ? (
            <p className="mt-4 rounded-[18px] bg-canvas px-4 py-5 text-center text-[12px] leading-5 text-muted">还没有分享链接。创建一条访客上传链接，家人不用注册也能把照片送到相框上；或者创建只读展示链接，把相框正在看的画面分享给朋友。</p>
          ) : (
            <div className="mt-4 flex flex-col gap-2">
              {links.map((l) => {
                const ModeIcon = SHARE_MODE_LABEL[l.mode]?.icon || Link2
                return (
                  <div key={l.id} className={cx('flex flex-wrap items-center gap-3 rounded-[20px] bg-canvas px-3.5 py-3', !l.enabled && 'opacity-65')}>
                    <span className={cx('flex size-10 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft', !l.enabled && 'text-quiet')}>
                      <ModeIcon className="size-4.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[14px] font-medium text-ink">
                        {l.label || SHARE_MODE_LABEL[l.mode]?.name || '分享链接'}
                        <Badge tone={l.enabled ? 'success' : 'neutral'} dot>
                          {l.enabled ? '生效中' : '已停用'}
                        </Badge>
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">{l.mode === 'f' ? '访客上传 / 留言' : '只读展示'}</span>
                      </p>
                      <p className="mt-0.5 text-[11px] leading-4 text-quiet">
                        已使用 {fmtNumber(l.use_count)}
                        {l.max_uses ? ` / ${fmtNumber(l.max_uses)} 次` : ' 次（不限）'}
                        {' · '}
                        {l.expires_at ? `到期 ${fmtDateTime(l.expires_at)}` : '永不过期'}
                        {' · '}
                        创建于 {fmtDateTime(l.created_at)}
                        {l.last_used_at ? ` · 最近使用 ${fmtDateTime(l.last_used_at)}` : ' · 尚未使用'}
                      </p>
                    </div>
                    {l.enabled ? (
                      <Button variant="secondary" size="sm" onClick={() => void revokeLink(l)} loading={revokingId === l.id} disabled={revokingId !== null}>
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        停用
                      </Button>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
          {linksQ.error && linksQ.data ? <p className="mt-2 text-[12px] text-warn">刷新分享链接失败：{errorMessage(linksQ.error)}</p> : null}
          <p className="mt-3 px-1 text-[11px] leading-4 text-quiet">安全提示：分享链接等同于钥匙，任何拿到链接的人都可以按该链接的类型操作。请只发给信任的人，并设置合理的有效期与次数。公开页面地址为 /f/:token 与 /d/:token，链接令牌不会写入日志或页面标题。</p>
        </section>
      ) : (
        <InlineNotice tone="neutral" title="分享链接需要管理员及以上角色">
          你在此设备上的角色是{ROLE_LABEL[role] || role}，可以查看协作者与已关联相册，但无法创建或停用分享链接。
        </InlineNotice>
      )}

      {/* ------------------------------------------------ linked albums */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-[18px] leading-7 font-[450] text-ink">
              <AlbumIcon className="size-4.5 text-icon" aria-hidden="true" />
              设备相册
              <span className="rounded-full bg-chip px-2 py-0.5 text-[11px] font-normal text-muted">{linkedAlbums.length} 个</span>
            </h2>
            <p className="mt-1 max-w-[68ch] text-[13px] leading-5 text-quiet">把相册关联到这台相框后，相册里的照片会进入轮播池，并自动加入播放来源。取消关联不会删除相册或照片；关联 / 取消关联都会生成新的配置版本。</p>
          </div>
          <Link to="/albums" className="inline-flex h-9 items-center gap-1.5 rounded-full bg-canvas px-3.5 text-[12px] font-medium text-muted transition-colors hover:bg-chip hover:text-ink">
            管理相册
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </Link>
        </div>

        {linkedQ.loading && !linkedQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="skeleton h-16 rounded-[20px]" />
            ))}
          </div>
        ) : linkedQ.error && !linkedQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={linkedQ.error} onRetry={linkedQ.reload} title="设备相册没有加载出来" />
          </div>
        ) : linkedAlbums.length === 0 ? (
          <div className="mt-4">
            <EmptyState
              compact
              icon={AlbumIcon}
              title="还没有关联相册"
              description="关联一个相册后，相框会自动从里面挑照片轮播；也可以把相册里当前的照片通过「投送」临时送过去。"
              action={
                availableAlbums.length > 0 && canManage ? (
                  <span className="text-[12px] text-quiet">从下方选择相册并点击「关联到设备」。</span>
                ) : (
                  <Link to="/albums" className="inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                    去创建相册
                  </Link>
                )
              }
            />
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {linkedAlbums.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center gap-3 rounded-[20px] bg-canvas px-3.5 py-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                  <AlbumIcon className="size-4.5" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-medium text-ink">{a.name}</p>
                  <p className="mt-0.5 truncate text-[12px] text-quiet">
                    {typeof a.item_count === 'number' ? `${a.item_count} 张照片` : '相册'}
                    {a.description ? ` · ${a.description}` : ''}
                  </p>
                </div>
                <Link to={`/albums/${a.id}`} className="inline-flex h-9 items-center gap-1.5 rounded-full bg-surface px-3.5 text-[12px] font-medium text-muted shadow-soft transition-colors hover:text-ink">
                  查看相册
                </Link>
                {canManage ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void unlinkAlbum(a.id, a.name)}
                    loading={unlinkingId === a.id}
                    disabled={unlinkingId !== null}
                  >
                    取消关联
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}

        {canManage ? (
          <div className="mt-4 rounded-[22px] bg-canvas p-3.5">
            <p className="text-[13px] font-medium text-ink">关联相册</p>
            {albumsQ.loading && !albumsQ.data ? (
              <div className="skeleton mt-3 h-10 rounded-full" />
            ) : albumsQ.error && !albumsQ.data ? (
              <p className="mt-2 text-[12px] text-warn">相册列表读取失败：{errorMessage(albumsQ.error)} <button type="button" onClick={albumsQ.reload} className="font-medium text-link hover:underline">重试</button></p>
            ) : availableAlbums.length === 0 ? (
              <p className="mt-1.5 text-[12px] leading-5 text-quiet">
                {allAlbums.length === 0 ? '你还没有相册。' : '你的相册都已经关联到这台设备了。'}
                <Link to="/albums" className="ml-1 font-medium text-link hover:underline">前往相册</Link>
              </p>
            ) : (
              <div className="mt-2.5 flex flex-col gap-2 sm:flex-row sm:items-end">
                <Field label="选择相册" htmlFor="link-album-select" className="flex-1">
                  <Select id="link-album-select" value={effectiveAlbumToLink} onChange={(e) => setAlbumToLink(e.target.value)}>
                    {availableAlbums.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {typeof a.item_count === 'number' ? `（${a.item_count} 张）` : ''}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button variant="primary" onClick={() => void linkAlbum()} loading={linkingAlbum} disabled={!effectiveAlbumToLink} className="shrink-0 sm:mb-[1px]">
                  <Link2 className="size-4" aria-hidden="true" />
                  {linkingAlbum ? '正在关联…' : '关联到设备'}
                </Button>
              </div>
            )}
            <p className="mt-2 text-[11px] leading-4 text-quiet">关联后会自动把相册加入播放来源；如需调整权重或选片顺序，请到「设备配置 → 轮播与播放」。合作者只能关联自己名下的相册。</p>
          </div>
        ) : (
          <p className="mt-3 px-1 text-[12px] leading-5 text-quiet">关联或取消关联相册需要管理员及以上角色；你当前是{ROLE_LABEL[role] || role}。</p>
        )}
      </section>
    </div>
  )
}
