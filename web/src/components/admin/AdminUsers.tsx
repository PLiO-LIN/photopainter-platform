import { useMemo, useState, type FormEvent } from 'react'
import { CheckCircle2, Pencil, Plus, RefreshCw, Search, Ticket, Trash2, UserPlus, X } from 'lucide-react'
import { Badge, Button, CopyField, ErrorState, Field, InlineNotice, Input, Modal, SectionHeader, Select, Textarea } from '../ui'
import { useAuth } from '../../context/AuthContext'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { cx, fmtBytes, fmtDateTime, fmtNumber, timeAgo } from '../../lib/format'
import { useAsync, useDebounced } from '../../lib/hooks'

interface AdminUser {
  id: string
  email: string
  display_name: string
  role: 'user' | 'super_admin' | string
  status: string
  quota_bytes: number | null
  effective_quota_bytes: number
  used_bytes: number
  reserved_bytes: number
  device_count: number
  timezone: string
  locale: string
  last_login_at: string | null
  created_at: string
  disabled_at: string | null
}
interface InviteItem {
  id: string
  hint: string
  max_uses: number
  used_count: number
  expires_at: string | null
  revoked_at: string | null
  note: string | null
  created_at: string
  status: string
}
interface CreatedInvite extends InviteItem {
  code: string
  note_once?: string
}

const GIB = 1024 * 1024 * 1024
const INVITE_STATUS: Record<string, { label: string; tone: 'success' | 'neutral' | 'warn' | 'danger' }> = {
  active: { label: '可用', tone: 'success' },
  used: { label: '已用完', tone: 'neutral' },
  expired: { label: '已过期', tone: 'warn' },
  revoked: { label: '已撤销', tone: 'danger' },
}

function quotaLabel(u: AdminUser): string {
  if (u.quota_bytes === -1 || u.effective_quota_bytes < 0) return '不限'
  if (u.quota_bytes === null) return `默认 · ${fmtBytes(u.effective_quota_bytes)}`
  return fmtBytes(u.quota_bytes)
}

export function AdminUsers() {
  const toast = useToast()
  const confirm = useConfirm()
  const { user: me, refreshMe } = useAuth()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [offset, setOffset] = useState(0)
  const dq = useDebounced(q, 350)
  const limit = 20
  const usersQ = useAsync(
    (signal) => api.get<{ items: AdminUser[]; total: number; limit: number; offset: number }>('/admin/users', { signal, query: { q: dq.trim() || undefined, status: status || undefined, limit, offset } }),
    `admin-users-${dq}-${status}-${offset}`,
  )
  const invitesQ = useAsync((signal) => api.get<{ items: InviteItem[] }>('/admin/invites', { signal }), 'admin-invites')
  const users = useMemo(() => usersQ.data?.items ?? [], [usersQ.data])
  const invites = useMemo(() => invitesQ.data?.items ?? [], [invitesQ.data])
  const total = usersQ.data?.total ?? 0

  // edit user
  const [editing, setEditing] = useState<AdminUser | null>(null)
  const [eName, setEName] = useState('')
  const [eRole, setERole] = useState('user')
  const [eStatus, setEStatus] = useState('active')
  const [eQuotaMode, setEQuotaMode] = useState<'default' | 'unlimited' | 'custom'>('default')
  const [eCustomGB, setECustomGB] = useState('2')
  const [eSaving, setESaving] = useState(false)
  const [eError, setEError] = useState<string | null>(null)

  // invite modal
  const [inviteOpen, setInviteOpen] = useState(false)
  const [iMax, setIMax] = useState('1')
  const [iDays, setIDays] = useState('30')
  const [iNote, setINote] = useState('')
  const [iSaving, setISaving] = useState(false)
  const [iError, setIError] = useState<string | null>(null)
  const [createdInvite, setCreatedInvite] = useState<CreatedInvite | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  function openEdit(u: AdminUser) {
    setEditing(u)
    setEName(u.display_name)
    setERole(u.role === 'super_admin' ? 'super_admin' : 'user')
    setEStatus(u.status === 'disabled' ? 'disabled' : 'active')
    if (u.quota_bytes === null) setEQuotaMode('default')
    else if (u.quota_bytes === -1) setEQuotaMode('unlimited')
    else {
      setEQuotaMode('custom')
      setECustomGB(String(Math.round((u.quota_bytes / GIB) * 100) / 100))
    }
    setEError(null)
  }

  async function saveUser(e: FormEvent) {
    e.preventDefault()
    if (eSaving || !editing) return
    const name = eName.trim()
    if (!name) {
      setEError('显示名称不能为空。')
      return
    }
    let quotaBytes: number | null
    if (eQuotaMode === 'default') quotaBytes = null
    else if (eQuotaMode === 'unlimited') quotaBytes = -1
    else {
      const gb = Number(eCustomGB)
      if (!Number.isFinite(gb) || gb < 0) {
        setEError('自定义配额需为不小于 0 的数字（单位 GB）。')
        return
      }
      quotaBytes = Math.round(gb * GIB)
    }
    setESaving(true)
    setEError(null)
    try {
      await api.patch<AdminUser>(`/admin/users/${editing.id}`, {
        display_name: name,
        role: eRole,
        status: eStatus,
        quota_bytes: quotaBytes,
      })
      toast.success('用户已更新', `「${name}」的资料、状态与配额已保存。`)
      setEditing(null)
      usersQ.reload()
      if (editing.id === me?.id) await refreshMe()
    } catch (err) {
      setEError(errorMessage(err))
    } finally {
      setESaving(false)
    }
  }

  function openInviteModal() {
    setIMax('1')
    setIDays('30')
    setINote('')
    setIError(null)
    setInviteOpen(true)
  }

  async function createInvite(e: FormEvent) {
    e.preventDefault()
    if (iSaving) return
    const maxUses = Number(iMax)
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
      setIError('可使用次数需为 1–1000 的整数。')
      return
    }
    const days = iDays ? Number(iDays) : null
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
      setIError('有效期需为 1–365 天，或选择永不过期。')
      return
    }
    setISaving(true)
    setIError(null)
    try {
      const res = await api.post<CreatedInvite>('/admin/invites', { max_uses: maxUses, expires_in_days: days, note: iNote.trim() || undefined })
      setCreatedInvite(res)
      setInviteOpen(false)
      invitesQ.reload()
      toast.success('邀请码已创建', '邀请码只显示这一次，请立即复制。')
    } catch (err) {
      setIError(errorMessage(err))
    } finally {
      setISaving(false)
    }
  }

  async function revokeInvite(inv: InviteItem) {
    if (revokingId) return
    const ok = await confirm({
      title: '撤销这个邀请码？',
      message: `前缀 ${inv.hint}… 的邀请码将立即失效，未使用的名额不能恢复。已注册的账号不受影响。`,
      confirmLabel: '撤销邀请码',
      tone: 'danger',
    })
    if (!ok) return
    setRevokingId(inv.id)
    try {
      await api.delete(`/admin/invites/${inv.id}`)
      toast.success('邀请码已撤销')
      invitesQ.reload()
    } catch (err) {
      toast.error('撤销失败', errorMessage(err))
    } finally {
      setRevokingId(null)
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const inviteLink = createdInvite ? `${origin}/register?invite=${encodeURIComponent(createdInvite.code)}` : ''
  const pages = Math.max(1, Math.ceil(total / limit))
  const page = Math.floor(offset / limit) + 1

  return (
    <div className="flex flex-col gap-4">
      {/* users */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title="用户管理"
          subtitle="查看注册用户、设备数、存储用量与角色。停用账号会立即吊销其登录会话、API 令牌与 Webhook，并停用其设备与分享链接；可随时重新启用。"
          action={
            <Button variant="ghost" size="sm" onClick={usersQ.reload} loading={usersQ.loading && !!usersQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
            <Input
              aria-label="搜索用户邮箱或名称"
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setOffset(0)
              }}
              placeholder="搜索邮箱或显示名称…"
              className="pl-10"
            />
          </div>
          <Select
            aria-label="按状态筛选用户"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value)
              setOffset(0)
            }}
            className="w-[140px]"
          >
            <option value="">全部状态</option>
            <option value="active">启用</option>
            <option value="disabled">已停用</option>
          </Select>
          <span className="text-[12px] text-quiet">共 {fmtNumber(total)} 位用户</span>
        </div>

        {usersQ.loading && !usersQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="skeleton h-16 rounded-[20px]" />
            ))}
          </div>
        ) : usersQ.error && !usersQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={usersQ.error} onRetry={usersQ.reload} title="用户列表没有加载出来" />
          </div>
        ) : users.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">没有匹配的用户。可以更换搜索词或状态筛选。</p>
        ) : (
          <>
            <div className="scroll-slim mt-4 overflow-x-auto rounded-[22px] bg-canvas">
              <table className="w-full min-w-[880px] border-collapse text-left text-[12px]">
                <thead>
                  <tr className="text-[11px] text-quiet">
                    <th scope="col" className="px-4 py-3 font-normal">用户</th>
                    <th scope="col" className="px-3 py-3 font-normal">角色 / 状态</th>
                    <th scope="col" className="px-3 py-3 font-normal">存储配额</th>
                    <th scope="col" className="px-3 py-3 font-normal">设备</th>
                    <th scope="col" className="px-3 py-3 font-normal">最近登录</th>
                    <th scope="col" className="px-3 py-3 font-normal">注册时间</th>
                    <th scope="col" className="px-4 py-3 text-right font-normal">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id} className={cx('border-t border-[#eeeae5] align-middle', u.status !== 'active' && 'opacity-70')}>
                      <td className="px-4 py-3">
                        <p className="flex items-center gap-1.5 font-medium text-ink">
                          {u.display_name}
                          {u.id === me?.id ? <Badge tone="sky">当前登录</Badge> : null}
                        </p>
                        <p className="mt-0.5 text-[11px] text-muted">{u.email}</p>
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge tone={u.role === 'super_admin' ? 'ink' : 'neutral'}>{u.role === 'super_admin' ? '超级管理员' : '普通用户'}</Badge>
                          <Badge tone={u.status === 'active' ? 'success' : 'danger'} dot>
                            {u.status === 'active' ? '启用' : '已停用'}
                          </Badge>
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <p className="tabular text-ink">
                          {fmtBytes(u.used_bytes)} <span className="text-quiet">/ {quotaLabel(u)}</span>
                        </p>
                        {u.reserved_bytes > 0 ? <p className="text-[10px] text-quiet">处理中 {fmtBytes(u.reserved_bytes)}</p> : null}
                      </td>
                      <td className="tabular px-3 py-3 text-ink">{u.device_count} 台</td>
                      <td className="px-3 py-3 text-muted">{u.last_login_at ? `${fmtDateTime(u.last_login_at)}` : '从未登录'}</td>
                      <td className="px-3 py-3 text-muted">{fmtDateTime(u.created_at)}</td>
                      <td className="px-4 py-3 text-right">
                        <Button variant="secondary" size="sm" onClick={() => openEdit(u)}>
                          <Pencil className="size-3.5" aria-hidden="true" />
                          编辑
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-quiet">
                第 {page} / {pages} 页 · 当前显示 {offset + 1}–{Math.min(offset + users.length, total)} 条，共 {total} 条
              </p>
              <div className="flex items-center gap-1.5">
                <Button variant="secondary" size="sm" onClick={() => setOffset(Math.max(0, offset - limit))} disabled={offset === 0 || usersQ.loading}>
                  上一页
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setOffset(offset + limit)} disabled={offset + limit >= total || usersQ.loading}>
                  下一页
                </Button>
              </div>
            </div>
          </>
        )}
        {usersQ.error && usersQ.data ? <p className="mt-2 text-[12px] text-warn">刷新用户列表失败：{errorMessage(usersQ.error)}</p> : null}
      </section>

      {/* invites */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <Ticket className="size-4.5 text-icon" aria-hidden="true" />
              邀请码
            </span>
          }
          subtitle={`当前注册模式由「系统设置」的 registration_mode 决定；邀请注册时，新用户需要有效的邀请码。邀请码只显示一次明文，平台仅保存哈希。`}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={invitesQ.reload} loading={invitesQ.loading && !!invitesQ.data}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
              <Button variant="primary" size="sm" onClick={openInviteModal}>
                <Plus className="size-4" aria-hidden="true" />
                创建邀请码
              </Button>
            </div>
          }
        />

        {createdInvite ? (
          <div className="mt-4 rounded-[24px] bg-primary/35 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
                  <CheckCircle2 className="size-4" aria-hidden="true" />
                  邀请码已创建（{createdInvite.max_uses} 次可用）
                </p>
                <p className="mt-0.5 text-[12px] leading-5 text-[#1b4560]">{createdInvite.note_once || '邀请码只显示这一次，请立即复制。'} {createdInvite.expires_at ? `有效期至 ${fmtDateTime(createdInvite.expires_at)}。` : '永不过期。'}</p>
              </div>
              <button type="button" onClick={() => setCreatedInvite(null)} aria-label="关闭邀请码提示" className="rounded-full p-1.5 text-[#1b4560] transition-colors hover:bg-white/50">
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="mt-3 grid gap-2.5 lg:grid-cols-2">
              <CopyField value={createdInvite.code} label="邀请码（只显示一次）" />
              <CopyField value={inviteLink} label="注册链接（自动填入邀请码）" />
            </div>
          </div>
        ) : null}

        {invitesQ.loading && !invitesQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            <div className="skeleton h-16 rounded-[20px]" />
            <div className="skeleton h-16 rounded-[20px]" />
          </div>
        ) : invitesQ.error && !invitesQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={invitesQ.error} onRetry={invitesQ.reload} title="邀请码列表没有加载出来" />
          </div>
        ) : invites.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">还没有邀请码。创建后把邀请码或注册链接发给受邀者即可。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {invites.map((inv) => {
              const st = INVITE_STATUS[inv.status] || { label: inv.status, tone: 'neutral' as const }
              return (
                <div key={inv.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[20px] bg-canvas px-3.5 py-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                    <Ticket className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-[200px] flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                      <span className="font-mono font-medium">{inv.hint}…</span>
                      <Badge tone={st.tone} dot>
                        {st.label}
                      </Badge>
                      <span className="text-[11px] text-quiet">
                        已用 {inv.used_count} / {inv.max_uses} 次
                      </span>
                    </p>
                    <p className="mt-0.5 text-[11px] leading-4 text-quiet">
                      创建于 {fmtDateTime(inv.created_at)} · {inv.expires_at ? `过期时间 ${fmtDateTime(inv.expires_at)}` : '永不过期'}
                      {inv.revoked_at ? ` · 撤销于 ${fmtDateTime(inv.revoked_at)}` : ''}
                      {inv.note ? ` · 备注：${inv.note}` : ''}
                    </p>
                  </div>
                  {inv.status === 'active' ? (
                    <Button variant="secondary" size="sm" onClick={() => void revokeInvite(inv)} loading={revokingId === inv.id}>
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      撤销
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
        {invitesQ.error && invitesQ.data ? <p className="mt-2 text-[12px] text-warn">刷新邀请码失败：{errorMessage(invitesQ.error)}</p> : null}
      </section>

      {/* edit user modal */}
      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing ? `编辑用户：${editing.display_name}` : '编辑用户'}
        description={editing ? `${editing.email} · 用户 ID ${editing.id}` : undefined}
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)} disabled={eSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="admin-user-form" loading={eSaving}>
              保存修改
            </Button>
          </>
        }
      >
        {editing ? (
          <form id="admin-user-form" onSubmit={saveUser} className="flex flex-col gap-4">
            {eError ? (
              <InlineNotice tone="danger" title="用户没有保存">
                {eError}
              </InlineNotice>
            ) : null}
            {eStatus === 'disabled' && editing.status === 'active' ? (
              <InlineNotice tone="danger" title="停用账号的影响">
                保存后会立即吊销该用户的全部登录会话、API 令牌与 Webhook，并停用其名下设备与分享链接；设备上的内容不会被删除。重新启用后可恢复访问（设备状态会按实际情况回到 active 或 pending）。
              </InlineNotice>
            ) : null}
            {eRole === 'user' && editing.role === 'super_admin' ? (
              <InlineNotice tone="warn" title="正在降级超级管理员">
                平台至少需要保留一名启用的超级管理员；若这是最后一名管理员，后端会拒绝这次修改。
              </InlineNotice>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="显示名称" htmlFor="admin-e-name" required>
                <Input id="admin-e-name" value={eName} onChange={(e) => setEName(e.target.value)} maxLength={80} />
              </Field>
              <Field label="登录邮箱">
                <Input value={editing.email} readOnly disabled className="opacity-70" />
              </Field>
              <Field label="角色" htmlFor="admin-e-role" hint="超级管理员可以访问管理后台并管理系统设置。">
                <Select id="admin-e-role" value={eRole} onChange={(e) => setERole(e.target.value)}>
                  <option value="user">普通用户</option>
                  <option value="super_admin">超级管理员</option>
                </Select>
              </Field>
              <Field label="账号状态" htmlFor="admin-e-status" hint="停用后不能登录，已有会话立即失效。">
                <Select id="admin-e-status" value={eStatus} onChange={(e) => setEStatus(e.target.value)}>
                  <option value="active">启用</option>
                  <option value="disabled">停用</option>
                </Select>
              </Field>
            </div>
            <div>
              <p className="mb-1.5 text-[12px] font-medium text-muted">存储配额</p>
              <div className="flex flex-wrap gap-2">
                {[
                  { id: 'default' as const, label: '使用系统默认' },
                  { id: 'unlimited' as const, label: '不限量' },
                  { id: 'custom' as const, label: '自定义' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setEQuotaMode(opt.id)}
                    aria-pressed={eQuotaMode === opt.id}
                    className={cx('rounded-full px-3.5 py-1.5 text-[12px] font-medium transition-colors', eQuotaMode === opt.id ? 'bg-ink text-white' : 'bg-chip text-muted hover:text-ink')}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {eQuotaMode === 'custom' ? (
                <Field label="自定义配额（GB）" htmlFor="admin-e-quota" hint="1 GB = 1024³ 字节；保存时四舍五入为整数字节。">
                  <Input id="admin-e-quota" type="number" min={0} step={0.1} value={eCustomGB} onChange={(e) => setECustomGB(e.target.value)} className="mt-2 w-[180px]" />
                </Field>
              ) : (
                <p className="mt-2 text-[11px] leading-4 text-quiet">
                  {eQuotaMode === 'default' ? '保存为 null：跟随「系统设置」里的默认用户配额。' : '保存为 -1：该用户不受配额限制（仍受平台存储软上限约束）。'}
                  {editing.effective_quota_bytes >= 0 ? ` 当前生效配额：${fmtBytes(editing.effective_quota_bytes)}，已用 ${fmtBytes(editing.used_bytes)}。` : ''}
                </p>
              )}
            </div>
            <p className="text-[11px] leading-4 text-quiet">最近登录：{editing.last_login_at ? `${fmtDateTime(editing.last_login_at)}（${timeAgo(editing.last_login_at)}）` : '从未登录'} · 注册于 {fmtDateTime(editing.created_at)} · 时区 {editing.timezone}</p>
          </form>
        ) : null}
      </Modal>

      {/* invite modal */}
      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title="创建邀请码"
        description="邀请码用于邀请新用户注册。明文只显示一次，平台仅保存哈希；请复制后通过可信渠道发送。"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setInviteOpen(false)} disabled={iSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="invite-form" loading={iSaving}>
              <UserPlus className="size-4" aria-hidden="true" />
              生成邀请码
            </Button>
          </>
        }
      >
        <form id="invite-form" onSubmit={createInvite} className="flex flex-col gap-4">
          {iError ? (
            <InlineNotice tone="danger" title="邀请码没有创建成功">
              {iError}
            </InlineNotice>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Field label="可使用次数" htmlFor="invite-max" hint="1–1000 次；每次成功注册消耗 1 次。" required>
              <Input id="invite-max" type="number" min={1} max={1000} step={1} value={iMax} onChange={(e) => setIMax(e.target.value)} />
            </Field>
            <Field label="有效期" htmlFor="invite-days" hint="最长 365 天。">
              <Select id="invite-days" value={iDays} onChange={(e) => setIDays(e.target.value)}>
                <option value="1">1 天</option>
                <option value="7">7 天</option>
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="365">365 天</option>
                <option value="">永不过期</option>
              </Select>
            </Field>
          </div>
          <Field label="备注（可选）" htmlFor="invite-note" hint="仅管理员可见，最多 200 字，例如「给王阿姨」。">
            <Textarea id="invite-note" value={iNote} onChange={(e) => setINote(e.target.value)} maxLength={200} rows={2} placeholder="例如：给摄影小组的同事" />
          </Field>
          <InlineNotice tone="info">创建后请立即复制邀请码或注册链接；关闭提示后无法再次查看明文。可在列表里撤销仍然有效的邀请码。</InlineNotice>
        </form>
      </Modal>
    </div>
  )
}
