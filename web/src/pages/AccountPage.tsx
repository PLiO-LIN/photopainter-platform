import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  KeyRound,
  LockKeyhole,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserRound,
  Webhook,
} from 'lucide-react'
import {
  Badge,
  Button,
  CopyField,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
  QuotaMeter,
  Select,
  Tabs,
} from '../components/ui'
import { PasswordInput } from '../components/PasswordInput'
import { useAuth } from '../context/AuthContext'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { DeviceSummary, User } from '../lib/types'

type AccountTab = 'profile' | 'developer'

const nowMs = (): number => Date.now()

const TIMEZONES = [
  ['Asia/Shanghai', '上海（UTC+8）'],
  ['Asia/Hong_Kong', '香港（UTC+8）'],
  ['Asia/Taipei', '台北（UTC+8）'],
  ['Asia/Tokyo', '东京（UTC+9）'],
  ['Asia/Singapore', '新加坡（UTC+8）'],
  ['Europe/London', '伦敦'],
  ['Europe/Berlin', '柏林'],
  ['America/New_York', '纽约'],
  ['America/Los_Angeles', '洛杉矶'],
  ['UTC', 'UTC'],
]

const CATEGORY_LABEL: Record<string, string> = {
  image: '图片',
  original: '原图',
  preview: '预览',
  thumb: '缩略图',
  thumbnail: '缩略图',
  frame: '画面帧',
  voice: '语音',
  audio: '语音',
  tts: '合成语音',
  ai: 'AI',
  ota: '固件',
  avatar: '头像',
  other: '其他',
}

const SCOPE_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'mcp', label: 'mcp' },
  { id: 'devices:read', label: 'devices:read' },
  { id: 'devices:write', label: 'devices:write' },
  { id: 'takeover:write', label: 'takeover:write' },
  { id: 'media:read', label: 'media:read' },
  { id: 'media:write', label: 'media:write' },
  { id: 'chat', label: 'chat' },
  { id: 'profile:write', label: 'profile:write' },
  { id: '*', label: '*（全部）' },
]

interface ApiTokenItem {
  id: string
  name: string
  prefix: string
  scopes: string[]
  device_id: string | null
  expires_at: string | null
  last_used_at: string | null
  revoked_at: string | null
  created_at: string
}
interface CreatedToken extends ApiTokenItem {
  token: string
  mcp_url?: string
}
interface WebhookItem {
  id: string
  name: string
  prefix: string
  device_id: string | null
  default_kind: string
  enabled: boolean
  last_used_at: string | null
  created_at: string
  path: string
  url?: string
}
interface CreatedWebhook extends WebhookItem {
  secret?: string
}
interface WebhookDelivery {
  id: string
  status: string
  received_at: string
  response: Record<string, unknown> | null
}

/* ================================================================== PROFILE */

function ProfileTab() {
  const { user, quota, refreshMe, setUser } = useAuth()
  const toast = useToast()
  const [displayName, setDisplayName] = useState(user?.display_name || '')
  const [timezone, setTimezone] = useState(user?.timezone || 'Asia/Shanghai')
  const [locale, setLocale] = useState(user?.locale || 'zh-CN')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [pwSaving, setPwSaving] = useState(false)
  const [pwError, setPwError] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    setDisplayName(user.display_name || '')
    setTimezone(user.timezone || 'Asia/Shanghai')
    setLocale(user.locale || 'zh-CN')
  }, [user])

  const tzOptions = useMemo(() => {
    const list = [...TIMEZONES]
    if (timezone && !list.some(([v]) => v === timezone)) list.unshift([timezone, timezone])
    return list
  }, [timezone])

  async function saveProfile(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const name = displayName.trim()
    if (!name) {
      setError('显示名称不能为空')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<{ user: User }>('/auth/me', { display_name: name, timezone, locale })
      if (res.user) setUser(res.user)
      await refreshMe()
      toast.success('资料已保存')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function savePassword(e: FormEvent) {
    e.preventDefault()
    if (pwSaving) return
    setPwError(null)
    if (!currentPassword) {
      setPwError('请输入当前密码')
      return
    }
    if (newPassword.length < 8 || /^\d+$/.test(newPassword) || /^[A-Za-z]+$/.test(newPassword)) {
      setPwError('新密码需 8 位以上且包含字母与数字')
      return
    }
    if (newPassword !== confirmPassword) {
      setPwError('两次输入不一致')
      return
    }
    setPwSaving(true)
    try {
      await api.post('/auth/change-password', { current_password: currentPassword, new_password: newPassword })
      await refreshMe()
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      toast.success('密码已更新')
    } catch (err) {
      setPwError(errorMessage(err))
    } finally {
      setPwSaving(false)
    }
  }

  if (!user) return null

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(290px,0.85fr)] xl:items-start">
      <div className="flex min-w-0 flex-col gap-4">
        <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
          <h2 className="text-[16px] font-medium text-ink">个人资料</h2>
          <form onSubmit={saveProfile} className="mt-4 flex flex-col gap-4">
            {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="名称" htmlFor="account-display-name" required>
                <Input id="account-display-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={80} autoComplete="name" />
              </Field>
              <Field label="邮箱" htmlFor="account-email">
                <Input id="account-email" value={user.email} readOnly disabled className="opacity-70" />
              </Field>
              <Field label="时区" htmlFor="account-timezone">
                <Select id="account-timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                  {tzOptions.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="语言" htmlFor="account-locale">
                <Select id="account-locale" value={locale} onChange={(e) => setLocale(e.target.value)}>
                  <option value="zh-CN">简体中文</option>
                  <option value="en-US">English</option>
                </Select>
              </Field>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="primary" type="submit" loading={saving}>
                保存
              </Button>
            </div>
          </form>
        </section>

        <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
          <h2 className="text-[16px] font-medium text-ink">修改密码</h2>
          <form onSubmit={savePassword} className="mt-4 flex flex-col gap-4">
            {pwError ? <InlineNotice tone="danger">{pwError}</InlineNotice> : null}
            <Field label="当前密码" htmlFor="account-current-password" required>
              <PasswordInput id="account-current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="新密码" htmlFor="account-new-password" required>
                <PasswordInput id="account-new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" placeholder="至少 8 位含字母与数字" />
              </Field>
              <Field label="确认新密码" htmlFor="account-confirm-password" error={confirmPassword && confirmPassword !== newPassword ? '两次输入不一致' : undefined} required>
                <PasswordInput id="account-confirm-password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" />
              </Field>
            </div>
            <div>
              <Button variant="primary" type="submit" loading={pwSaving}>
                <LockKeyhole className="size-4" aria-hidden="true" />
                更新密码
              </Button>
            </div>
          </form>
        </section>
      </div>

      <aside className="flex min-w-0 flex-col gap-4">
        <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[16px] font-medium text-ink">存储</h2>
            <IconButton
              label="刷新配额"
              size="sm"
              onClick={async () => {
                setRefreshing(true)
                try {
                  await refreshMe()
                } finally {
                  setRefreshing(false)
                }
              }}
            >
              <RefreshCw className={cx('size-4', refreshing && 'animate-spin')} aria-hidden="true" />
            </IconButton>
          </div>
          {quota ? (
            <>
              <QuotaMeter quota={quota} detailed className="mt-3" />
              <dl className="mt-4 space-y-1 text-[12px]">
                {Object.entries(quota.by_category || {})
                  .filter(([, v]) => v > 0)
                  .map(([k, v]) => (
                    <div key={k} className="flex items-center justify-between gap-3 rounded-[12px] squircle px-2.5 py-1.5 odd:bg-canvas">
                      <dt className="text-quiet">{CATEGORY_LABEL[k] || k}</dt>
                      <dd className="tabular text-muted">{(Math.round((v / 1024 / 1024) * 10) / 10).toFixed(1)} MB</dd>
                    </div>
                  ))}
              </dl>
            </>
          ) : null}
        </section>

        <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft">
          <h2 className="text-[16px] font-medium text-ink">账户</h2>
          <dl className="mt-3 space-y-1 text-[12px]">
            <div className="flex items-center justify-between rounded-[12px] squircle px-2.5 py-2 odd:bg-canvas">
              <dt className="text-quiet">角色</dt>
              <dd>
                <Badge tone={user.role === 'super_admin' ? 'ink' : 'neutral'}>{user.role === 'super_admin' ? '管理员' : '成员'}</Badge>
              </dd>
            </div>
            <div className="flex items-center justify-between rounded-[12px] squircle px-2.5 py-2 odd:bg-canvas">
              <dt className="text-quiet">注册</dt>
              <dd className="text-muted">{fmtDateTime(user.created_at)}</dd>
            </div>
            <div className="flex items-center justify-between rounded-[12px] squircle px-2.5 py-2 odd:bg-canvas">
              <dt className="text-quiet">最近登录</dt>
              <dd className="text-muted">{user.last_login_at ? timeAgo(user.last_login_at) : '—'}</dd>
            </div>
          </dl>
          {user.role === 'super_admin' ? (
            <Link to="/admin" className="mt-3 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-full bg-chip px-4 text-[13px] font-medium text-ink hover:bg-chip-strong">
              <ShieldCheck className="size-4" aria-hidden="true" />
              管理后台
            </Link>
          ) : null}
        </section>
      </aside>
    </div>
  )
}

/* ================================================================ DEVELOPER */

function WebhookDeliveries({ webhookId }: { webhookId: string }) {
  const q = useAsync((signal) => api.get<{ items: WebhookDelivery[] }>(`/webhooks/${webhookId}/deliveries`, { signal }), `webhook-deliveries-${webhookId}`)
  const items = q.data?.items ?? []
  return (
    <div className="mt-2 rounded-[14px] squircle bg-surface px-3 py-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium text-ink">最近回执</span>
        <IconButton label="刷新" size="sm" onClick={q.reload}>
          <RefreshCw className={cx('size-3.5', q.loading && 'animate-spin')} aria-hidden="true" />
        </IconButton>
      </div>
      {items.length === 0 ? (
        <p className="mt-1.5 text-[12px] text-quiet">暂无记录</p>
      ) : (
        <div className="mt-1.5 flex flex-col gap-1">
          {items.slice(0, 8).map((d) => (
            <div key={d.id} className="flex items-center gap-2 text-[12px]">
              <Badge tone={d.status === 'accepted' || d.status === 'ok' ? 'success' : 'neutral'}>{d.status}</Badge>
              <span className="text-muted">{fmtDateTime(d.received_at)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function DeveloperTab() {
  const toast = useToast()
  const confirm = useConfirm()
  const tokensQ = useAsync((signal) => api.get<{ items: ApiTokenItem[] }>('/api-tokens', { signal }), 'account-api-tokens')
  const webhooksQ = useAsync((signal) => api.get<{ items: WebhookItem[] }>('/webhooks', { signal }), 'account-webhooks')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'account-dev-devices')

  const tokens = useMemo(() => tokensQ.data?.items ?? [], [tokensQ.data])
  const webhooks = useMemo(() => webhooksQ.data?.items ?? [], [webhooksQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])

  const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null)
  const [createdWebhook, setCreatedWebhook] = useState<CreatedWebhook | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const [tokenOpen, setTokenOpen] = useState(false)
  const [tName, setTName] = useState('')
  const [tScopes, setTScopes] = useState<string[]>(['mcp'])
  const [tDevice, setTDevice] = useState('')
  const [tDays, setTDays] = useState('90')
  const [tSaving, setTSaving] = useState(false)
  const [tError, setTError] = useState<string | null>(null)

  const [whOpen, setWhOpen] = useState(false)
  const [whName, setWhName] = useState('')
  const [whDevice, setWhDevice] = useState('')
  const [whSaving, setWhSaving] = useState(false)
  const [whError, setWhError] = useState<string | null>(null)

  function toggleScope(id: string) {
    setTScopes((prev) => {
      if (prev.includes(id)) return prev.filter((s) => s !== id)
      if (id === '*') return ['*']
      return [...prev.filter((s) => s !== '*'), id]
    })
  }

  async function createToken(e: FormEvent) {
    e.preventDefault()
    if (tSaving) return
    if (!tName.trim() || tScopes.length === 0) {
      setTError('请填写名称并选择权限')
      return
    }
    setTSaving(true)
    setTError(null)
    try {
      const res = await api.post<CreatedToken>('/api-tokens', {
        name: tName.trim(),
        scopes: tScopes,
        device_id: tDevice || undefined,
        expires_in_days: tDays ? Number(tDays) : undefined,
      })
      setCreatedToken(res)
      setTokenOpen(false)
      tokensQ.reload()
      toast.success('令牌已创建')
    } catch (err) {
      setTError(errorMessage(err))
    } finally {
      setTSaving(false)
    }
  }

  async function revokeToken(t: ApiTokenItem) {
    if (revokingId) return
    const ok = await confirm({ title: `停用「${t.name}」？`, message: '停用后立即失效。', confirmLabel: '停用', tone: 'danger' })
    if (!ok) return
    setRevokingId(t.id)
    try {
      await api.delete(`/api-tokens/${t.id}`)
      toast.success('已停用')
      tokensQ.reload()
    } catch (err) {
      toast.error('停用失败', errorMessage(err))
    } finally {
      setRevokingId(null)
    }
  }

  async function createWebhook(e: FormEvent) {
    e.preventDefault()
    if (whSaving || !whName.trim()) {
      setWhError('请填写名称')
      return
    }
    setWhSaving(true)
    setWhError(null)
    try {
      const res = await api.post<CreatedWebhook>('/webhooks', { name: whName.trim(), device_id: whDevice || undefined, default_kind: 'airdrop', enabled: true })
      setCreatedWebhook(res)
      setWhOpen(false)
      webhooksQ.reload()
      toast.success('Webhook 已创建')
    } catch (err) {
      setWhError(errorMessage(err))
    } finally {
      setWhSaving(false)
    }
  }

  async function toggleWebhook(w: WebhookItem) {
    try {
      await api.patch(`/webhooks/${w.id}`, { enabled: !w.enabled })
      webhooksQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    }
  }

  async function deleteWebhook(w: WebhookItem) {
    const ok = await confirm({ title: `删除「${w.name}」？`, message: '删除后立即失效。', confirmLabel: '删除', tone: 'danger' })
    if (!ok) return
    try {
      await api.delete(`/webhooks/${w.id}`)
      toast.success('已删除')
      webhooksQ.reload()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  return (
    <div className="flex flex-col gap-4">
      {createdToken ? (
        <section className="rounded-[24px] squircle bg-primary/35 p-5 shadow-soft">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[15px] font-medium text-ink">
              <CheckCircle2 className="size-4" aria-hidden="true" />
              {createdToken.name}
            </h2>
            <IconButton label="关闭" size="sm" onClick={() => setCreatedToken(null)}>
              <span aria-hidden="true">×</span>
            </IconButton>
          </div>
          <div className="mt-3 flex flex-col gap-2">
            <CopyField value={createdToken.token} label="Token（仅显示一次）" />
            {createdToken.mcp_url ? <CopyField value={createdToken.mcp_url} label="MCP" /> : null}
          </div>
        </section>
      ) : null}

      {createdWebhook?.secret ? (
        <section className="rounded-[24px] squircle bg-primary/35 p-5 shadow-soft">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-medium text-ink">{createdWebhook.name}</h2>
            <IconButton label="关闭" size="sm" onClick={() => setCreatedWebhook(null)}>
              <span aria-hidden="true">×</span>
            </IconButton>
          </div>
          <div className="mt-3 flex flex-col gap-2">
            <CopyField value={createdWebhook.url || `${origin}${createdWebhook.path}`} label="URL" />
            <CopyField value={createdWebhook.secret} label="Secret（仅显示一次）" />
          </div>
        </section>
      ) : null}

      {/* API Tokens */}
      <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[16px] font-medium text-ink">
            <KeyRound className="size-4 text-icon" aria-hidden="true" />
            API 令牌
          </h2>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setTName('')
              setTScopes(['mcp'])
              setTDevice('')
              setTDays('90')
              setTError(null)
              setTokenOpen(true)
            }}
          >
            <Plus className="size-4" aria-hidden="true" />
            新建
          </Button>
        </div>

        {tokensQ.error && !tokensQ.data ? (
          <div className="mt-3">
            <ErrorState compact error={tokensQ.error} onRetry={tokensQ.reload} />
          </div>
        ) : tokens.length === 0 ? (
          <p className="mt-4 rounded-[16px] squircle bg-canvas py-6 text-center text-[13px] text-quiet">暂无令牌</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {tokens.map((t) => {
              const expired = !!t.expires_at && new Date(t.expires_at).getTime() <= nowMs()
              return (
                <div key={t.id} className={cx('flex flex-wrap items-center gap-3 rounded-[16px] squircle bg-canvas px-3.5 py-3', (t.revoked_at || expired) && 'opacity-60')}>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                      {t.name}
                      {t.revoked_at ? <Badge tone="danger">已停用</Badge> : expired ? <Badge tone="warn">已过期</Badge> : <Badge tone="success" dot>有效</Badge>}
                    </p>
                    <p className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-quiet">
                      <span>{t.prefix}…</span>
                      {t.scopes.map((s) => (
                        <span key={s} className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted">
                          {s}
                        </span>
                      ))}
                    </p>
                  </div>
                  {!t.revoked_at ? (
                    <Button variant="secondary" size="sm" onClick={() => void revokeToken(t)} loading={revokingId === t.id}>
                      停用
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Webhooks */}
      <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft md:p-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[16px] font-medium text-ink">
            <Webhook className="size-4 text-icon" aria-hidden="true" />
            Webhook
          </h2>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setWhName('')
              setWhDevice('')
              setWhError(null)
              setWhOpen(true)
            }}
          >
            <Plus className="size-4" aria-hidden="true" />
            新建
          </Button>
        </div>

        {webhooks.length === 0 ? (
          <p className="mt-4 rounded-[16px] squircle bg-canvas py-6 text-center text-[13px] text-quiet">暂无 Webhook</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {webhooks.map((w) => {
              const open = expanded === w.id
              return (
                <div key={w.id} className="rounded-[16px] squircle bg-canvas p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-ink">{w.name}</span>
                      <Badge tone={w.enabled ? 'success' : 'neutral'} dot>
                        {w.enabled ? '启用' : '停用'}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => void toggleWebhook(w)}>
                        {w.enabled ? '停用' : '启用'}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setExpanded(open ? null : w.id)}>
                        {open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
                        回执
                      </Button>
                      <IconButton label="删除" size="sm" onClick={() => void deleteWebhook(w)} className="text-quiet hover:text-danger">
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                  <div className="mt-2">
                    <CopyField value={w.url || `${origin}${w.path}`} mono />
                  </div>
                  {open ? <WebhookDeliveries webhookId={w.id} /> : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Token modal */}
      <Modal
        open={tokenOpen}
        onClose={() => setTokenOpen(false)}
        title="新建 API 令牌"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTokenOpen(false)} disabled={tSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="token-form" loading={tSaving}>
              创建
            </Button>
          </>
        }
      >
        <form id="token-form" onSubmit={createToken} className="flex flex-col gap-4">
          {tError ? <InlineNotice tone="danger">{tError}</InlineNotice> : null}
          <Field label="名称" htmlFor="token-name" required>
            <Input id="token-name" value={tName} onChange={(e) => setTName(e.target.value)} maxLength={80} placeholder="例如：MCP" autoFocus data-autofocus />
          </Field>
          <div>
            <p className="mb-1.5 px-1 text-[13px] font-medium text-muted">权限</p>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {SCOPE_OPTIONS.map((s) => {
                const checked = tScopes.includes(s.id)
                return (
                  <label
                    key={s.id}
                    className={cx(
                      'flex cursor-pointer items-center gap-2 rounded-[12px] squircle px-3 py-2 text-[12px] font-mono transition-colors',
                      checked ? 'bg-primary/40 font-medium text-ink' : 'bg-canvas text-muted hover:bg-chip',
                    )}
                  >
                    <input type="checkbox" checked={checked} onChange={() => toggleScope(s.id)} className="size-3.5" />
                    <span className="truncate">{s.label}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="限定设备" htmlFor="token-dev">
              <Select id="token-dev" value={tDevice} onChange={(e) => setTDevice(e.target.value)}>
                <option value="">全部设备</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="有效期（天）" htmlFor="token-days">
              <Input id="token-days" type="number" min={1} max={3650} value={tDays} onChange={(e) => setTDays(e.target.value)} placeholder="留空永久" />
            </Field>
          </div>
        </form>
      </Modal>

      {/* Webhook modal */}
      <Modal
        open={whOpen}
        onClose={() => setWhOpen(false)}
        title="新建 Webhook"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setWhOpen(false)} disabled={whSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="wh-form" loading={whSaving}>
              创建
            </Button>
          </>
        }
      >
        <form id="wh-form" onSubmit={createWebhook} className="flex flex-col gap-4">
          {whError ? <InlineNotice tone="danger">{whError}</InlineNotice> : null}
          <Field label="名称" htmlFor="wh-name" required>
            <Input id="wh-name" value={whName} onChange={(e) => setWhName(e.target.value)} maxLength={80} autoFocus data-autofocus />
          </Field>
          <Field label="默认设备" htmlFor="wh-dev">
            <Select id="wh-dev" value={whDevice} onChange={(e) => setWhDevice(e.target.value)}>
              <option value="">由请求指定</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>
        </form>
      </Modal>
    </div>
  )
}

/* ===================================================================== PAGE */

export default function AccountPage() {
  useDocumentTitle('账户与设置')
  const [searchParams, setSearchParams] = useSearchParams()
  const raw = searchParams.get('tab')
  const tab: AccountTab = raw === 'developer' ? 'developer' : 'profile'
  const setTab = (next: AccountTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'profile') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="账户与设置" />
      <Tabs<AccountTab>
        ariaLabel="设置分区"
        value={tab}
        onChange={setTab}
        items={[
          { id: 'profile', label: '个人资料', icon: UserRound },
          { id: 'developer', label: '开发者', icon: KeyRound },
        ]}
      />
      {tab === 'profile' ? <ProfileTab /> : <DeveloperTab />}
    </div>
  )
}
