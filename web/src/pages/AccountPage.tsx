import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  BookOpen,
  CalendarHeart,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe2,
  KeyRound,
  LockKeyhole,
  Pencil,
  Plus,
  Quote,
  RefreshCw,
  Rss,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
  Webhook,
} from 'lucide-react'
import {
  Badge,
  Button,
  CopyField,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
  QuotaMeter,
  SectionHeader,
  Select,
  Switch,
  Tabs,
  Textarea,
  ToggleRow,
} from '../components/ui'
import { PasswordInput } from '../components/PasswordInput'
import { useAuth } from '../context/AuthContext'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime, fmtDate, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { DeviceSummary, SpecialDate, User } from '../lib/types'

type AccountTab = 'profile' | 'dates' | 'developer' | 'sources'

const nowMs = (): number => Date.now()

const TIMEZONES = [
  ['Asia/Shanghai', '中国标准时间 · 上海（UTC+8）'],
  ['Asia/Hong_Kong', '香港（UTC+8）'],
  ['Asia/Taipei', '台北（UTC+8）'],
  ['Asia/Tokyo', '东京（UTC+9）'],
  ['Asia/Singapore', '新加坡（UTC+8）'],
  ['Europe/London', '伦敦'],
  ['Europe/Berlin', '柏林'],
  ['Europe/Paris', '巴黎'],
  ['America/New_York', '纽约'],
  ['America/Chicago', '芝加哥'],
  ['America/Los_Angeles', '洛杉矶'],
  ['Australia/Sydney', '悉尼'],
  ['UTC', '协调世界时 UTC'],
]

const ROLE_LABEL: Record<string, string> = {
  user: '普通成员',
  super_admin: '超级管理员',
  owner: '所有者',
  manager: '管理员',
  sender: '投送者',
  viewer: '只读成员',
}

/* ====================================================================== PROFILE */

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
      setError('显示名称不能为空。')
      return
    }
    if (name.length > 80) {
      setError('显示名称最多 80 个字符。')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await api.patch<{ user: User; saved: boolean }>('/auth/me', { display_name: name, timezone, locale })
      if (res.user) setUser(res.user)
      await refreshMe()
      toast.success('个人资料已保存', '显示名称、时区与语言设置已更新。')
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
      setPwError('请输入当前密码。')
      return
    }
    if (newPassword.length < 8 || newPassword.length > 256) {
      setPwError('新密码需为 8–256 个字符。')
      return
    }
    if (newPassword !== newPassword.trim()) {
      setPwError('新密码首尾不能包含空格。')
      return
    }
    if (/^\d+$/.test(newPassword) || /^[A-Za-z]+$/.test(newPassword)) {
      setPwError('新密码需同时包含字母与数字。')
      return
    }
    if (newPassword !== confirmPassword) {
      setPwError('两次输入的新密码不一致。')
      return
    }
    if (newPassword === currentPassword) {
      setPwError('新密码不能与当前密码相同。')
      return
    }
    setPwSaving(true)
    try {
      await api.post<{ ok: boolean; csrf_token?: string }>('/auth/change-password', { current_password: currentPassword, new_password: newPassword })
      await refreshMe()
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      toast.success('密码已修改', '其他设备上的登录会话已失效；当前浏览器会保持登录。')
    } catch (err) {
      setPwError(errorMessage(err))
    } finally {
      setPwSaving(false)
    }
  }

  async function refreshQuota() {
    setRefreshing(true)
    try {
      await refreshMe()
      toast.info('配额信息已刷新')
    } finally {
      setRefreshing(false)
    }
  }

  if (!user) return null

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(300px,0.85fr)] xl:items-start">
      <div className="flex min-w-0 flex-col gap-4">
        <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
          <SectionHeader title="个人资料" subtitle="显示名称会出现在协作者列表、分享页和审计日志里；时区会影响提醒与「今天」的判断，请选择你实际所在的时区。" />
          <form onSubmit={saveProfile} className="mt-4 flex flex-col gap-4">
            {error ? (
              <InlineNotice tone="danger" title="资料没有保存">
                {error}
              </InlineNotice>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="显示名称" htmlFor="account-display-name" hint="1–80 个字符。" required>
                <Input id="account-display-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={80} autoComplete="name" />
              </Field>
              <Field label="登录邮箱" htmlFor="account-email" hint="登录邮箱暂不支持在网页端修改。">
                <Input id="account-email" value={user.email} readOnly disabled className="opacity-70" />
              </Field>
              <Field label="时区" htmlFor="account-timezone" hint="用于提醒发送、纪念日与首页问候的时间。">
                <Select id="account-timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                  {tzOptions.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="界面语言" htmlFor="account-locale" hint="目前网页界面以简体中文为主；该偏好也会传给其他端。">
                <Select id="account-locale" value={locale} onChange={(e) => setLocale(e.target.value)}>
                  <option value="zh-CN">简体中文（zh-CN）</option>
                  <option value="en-US">English（en-US）</option>
                </Select>
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" type="submit" loading={saving}>
                保存资料
              </Button>
              <Button
                variant="ghost"
                type="button"
                onClick={() => {
                  setDisplayName(user.display_name || '')
                  setTimezone(user.timezone || 'Asia/Shanghai')
                  setLocale(user.locale || 'zh-CN')
                  setError(null)
                }}
                disabled={saving}
              >
                还原
              </Button>
            </div>
          </form>
        </section>

        <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
          <SectionHeader title="修改密码" subtitle="修改成功后，其他设备上的登录会话会全部失效，需要用新密码重新登录。当前浏览器会自动续期。" />
          <form onSubmit={savePassword} className="mt-4 flex flex-col gap-4">
            {pwError ? (
              <InlineNotice tone="danger" title="密码没有修改">
                {pwError}
              </InlineNotice>
            ) : null}
            <Field label="当前密码" htmlFor="account-current-password" required>
              <PasswordInput id="account-current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="新密码" htmlFor="account-new-password" hint="8–256 个字符，同时包含字母与数字。" required>
                <PasswordInput id="account-new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" />
              </Field>
              <Field label="确认新密码" htmlFor="account-confirm-password" error={confirmPassword && confirmPassword !== newPassword ? '两次输入不一致' : undefined} required>
                <PasswordInput id="account-confirm-password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" type="submit" loading={pwSaving}>
                <LockKeyhole className="size-4" aria-hidden="true" />
                更新密码
              </Button>
              <span className="text-[11px] text-quiet">修改密码不会解绑相框或撤销 API 令牌；如需撤销访问，请到「开发者」标签停用令牌。</span>
            </div>
          </form>
        </section>
      </div>

      <aside className="flex min-w-0 flex-col gap-4">
        <section className="rounded-card-lg bg-surface p-5 shadow-soft">
          <SectionHeader
            title="存储配额"
            action={
              <Button variant="ghost" size="sm" onClick={() => void refreshQuota()} loading={refreshing}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
            }
          />
          {quota ? (
            <>
              <QuotaMeter quota={quota} detailed className="mt-3" />
              <dl className="mt-4 space-y-1 text-[12px]">
                {Object.entries(quota.by_category || {}).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between gap-3 rounded-[14px] px-2.5 py-1.5 odd:bg-canvas/75">
                    <dt className="text-quiet">{CATEGORY_LABEL[k] || k}</dt>
                    <dd className="tabular text-muted">{Math.round((v || 0) / 1024 / 1024 * 10) / 10} MB</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-[11px] leading-4 text-quiet">
                配额统计原图、预览、相框文件、语音与生成结果等所有存储对象。删除的照片会先进入回收站（默认 14 天），彻底清除后才会释放空间。
              </p>
            </>
          ) : (
            <p className="mt-3 text-[12px] text-quiet">配额信息暂不可用。</p>
          )}
        </section>

        <section className="rounded-card-lg bg-surface p-5 shadow-soft">
          <SectionHeader title="账户信息" />
          <dl className="mt-2 space-y-1 text-[12px]">
            <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 odd:bg-canvas/75">
              <dt className="shrink-0 text-quiet">账号角色</dt>
              <dd className="text-right text-muted">
                <Badge tone={user.role === 'super_admin' ? 'ink' : 'neutral'}>{ROLE_LABEL[user.role] || user.role}</Badge>
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 odd:bg-canvas/75">
              <dt className="shrink-0 text-quiet">账户状态</dt>
              <dd className="text-right text-muted">{user.status === 'active' ? '正常' : user.status}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 odd:bg-canvas/75">
              <dt className="shrink-0 text-quiet">注册时间</dt>
              <dd className="text-right text-muted">{fmtDateTime(user.created_at)}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 odd:bg-canvas/75">
              <dt className="shrink-0 text-quiet">最近登录</dt>
              <dd className="text-right text-muted">{user.last_login_at ? `${fmtDateTime(user.last_login_at)} · ${timeAgo(user.last_login_at)}` : '—'}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 rounded-[14px] px-2.5 py-2 odd:bg-canvas/75">
              <dt className="shrink-0 text-quiet">用户 ID</dt>
              <dd className="text-right font-mono text-[11px] break-all text-muted">{user.id}</dd>
            </div>
          </dl>
          {user.role === 'super_admin' ? (
            <Link to="/admin" className="mt-3 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-full bg-chip px-4 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong">
              <ShieldCheck className="size-4" aria-hidden="true" />
              前往管理后台
            </Link>
          ) : null}
        </section>
      </aside>
    </div>
  )
}

const CATEGORY_LABEL: Record<string, string> = {
  original: '原始照片',
  preview: '预览图',
  frame: '相框画面文件',
  voice: '语音',
  tts: '合成语音',
  ai: 'AI 生成',
  ota: '固件',
  avatar: '头像',
  other: '其他',
}

/* ====================================================================== SPECIAL DATES */

const DATE_TYPES: Array<{ value: string; label: string }> = [
  { value: 'anniversary', label: '纪念日' },
  { value: 'birthday', label: '生日' },
  { value: 'lunar_birthday', label: '农历生日' },
  { value: 'family', label: '家庭日' },
  { value: 'other', label: '其他' },
]
const DATE_TYPE_LABEL: Record<string, string> = Object.fromEntries(DATE_TYPES.map((d) => [d.value, d.label]))

interface DateFormState {
  id: string | null
  title: string
  dateType: string
  mode: 'solar' | 'lunar'
  eventDate: string
  lunarMonth: string
  lunarDay: string
  recurring: boolean
  enabled: boolean
  notes: string
  deviceId: string
  createdAt: string | null
}

const EMPTY_DATE_FORM: DateFormState = {
  id: null,
  title: '',
  dateType: 'anniversary',
  mode: 'solar',
  eventDate: '',
  lunarMonth: '1',
  lunarDay: '1',
  recurring: true,
  enabled: true,
  notes: '',
  deviceId: '',
  createdAt: null,
}

function DatesTab() {
  const toast = useToast()
  const confirm = useConfirm()
  const datesQ = useAsync((signal) => api.get<{ items: SpecialDate[] }>('/special-dates', { signal }), 'account-special-dates')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'account-special-date-devices')
  const dates = useMemo(() => datesQ.data?.items ?? [], [datesQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<DateFormState>(EMPTY_DATE_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  function openCreate() {
    setForm({ ...EMPTY_DATE_FORM })
    setFormError(null)
    setOpen(true)
  }
  function openEdit(d: SpecialDate) {
    setForm({
      id: d.id,
      title: d.title,
      dateType: d.date_type || 'anniversary',
      mode: d.event_date ? 'solar' : 'lunar',
      eventDate: d.event_date || '',
      lunarMonth: d.lunar_month ? String(d.lunar_month) : '1',
      lunarDay: d.lunar_day ? String(d.lunar_day) : '1',
      recurring: d.recurring,
      enabled: d.enabled,
      notes: d.notes || '',
      deviceId: d.device_id || '',
      createdAt: d.created_at,
    })
    setFormError(null)
    setOpen(true)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const title = form.title.trim()
    if (!title) {
      setFormError('请填写标题，例如「我们的结婚纪念日」。')
      return
    }
    if (title.length > 80) {
      setFormError('标题最多 80 个字符。')
      return
    }
    if (form.mode === 'solar' && !/^\d{4}-\d{2}-\d{2}$/.test(form.eventDate)) {
      setFormError('请选择公历日期。')
      return
    }
    if (form.mode === 'lunar') {
      const m = Number(form.lunarMonth)
      const d = Number(form.lunarDay)
      if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 30)) {
        setFormError('农历月需为 1–12，农历日需为 1–30。')
        return
      }
    }
    setSaving(true)
    setFormError(null)
    try {
      if (form.id) {
        const payload: Record<string, unknown> = {
          title,
          date_type: form.dateType,
          recurring: form.recurring,
          enabled: form.enabled,
          notes: form.notes.trim(),
        }
        if (form.mode === 'solar') {
          payload.event_date = form.eventDate
          payload.lunar_month = null
          payload.lunar_day = null
        } else {
          payload.event_date = null
          payload.lunar_month = Number(form.lunarMonth)
          payload.lunar_day = Number(form.lunarDay)
        }
        await api.patch<SpecialDate>(`/special-dates/${form.id}`, payload)
        toast.success('纪念日已更新', `「${title}」已保存。`)
      } else {
        const payload: Record<string, unknown> = {
          title,
          date_type: form.dateType,
          recurring: form.recurring,
          enabled: form.enabled,
          notes: form.notes.trim(),
          device_id: form.deviceId || null,
        }
        if (form.mode === 'solar') payload.event_date = form.eventDate
        else {
          payload.lunar_month = Number(form.lunarMonth)
          payload.lunar_day = Number(form.lunarDay)
        }
        await api.post<SpecialDate>('/special-dates', payload)
        toast.success('纪念日已添加', `「${title}」会出现在相框的纪念日组件与日历提示里。`)
      }
      setOpen(false)
      datesQ.reload()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function toggleEnabled(d: SpecialDate) {
    if (togglingId) return
    setTogglingId(d.id)
    try {
      await api.patch<SpecialDate>(`/special-dates/${d.id}`, { enabled: !d.enabled })
      toast.success(d.enabled ? '已停用纪念日' : '已启用纪念日', `「${d.title}」${d.enabled ? '将不再显示在相框上。' : '会重新出现在相框上。'}`)
      datesQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    } finally {
      setTogglingId(null)
    }
  }

  async function remove(d: SpecialDate) {
    const ok = await confirm({
      title: `删除纪念日「${d.title}」？`,
      message: '删除后无法恢复；已渲染进相框画面或已生成的画面不会自动改变，下一次刷新会使用新的纪念日列表。',
      confirmLabel: '删除纪念日',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await api.delete(`/special-dates/${d.id}`)
      toast.success('纪念日已删除')
      datesQ.reload()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    }
  }

  function deviceName(id: string | null): string | null {
    if (!id) return null
    return devices.find((d) => d.id === id)?.name || null
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title="纪念日与重要日子"
          subtitle="这些日期可以显示在相框的日期、纪念日组件里。公历日期可设为每年重复或仅一次；农历生日等可以只填农历月日。"
          action={
            <Button variant="primary" size="sm" onClick={openCreate}>
              <Plus className="size-4" aria-hidden="true" />
              添加纪念日
            </Button>
          }
        />
        {datesQ.loading && !datesQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="skeleton h-20 rounded-[22px]" />
            ))}
          </div>
        ) : datesQ.error && !datesQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={datesQ.error} onRetry={datesQ.reload} title="纪念日列表没有加载出来" />
          </div>
        ) : dates.length === 0 ? (
          <div className="mt-4">
            <EmptyState
              icon={CalendarHeart}
              title="还没有纪念日"
              description="添加你们的重要日子：结婚纪念日、家人生日、第一次旅行的日期。相框的纪念日组件会提前提醒，让电子纸画面多一层只有你们懂的意味。"
              action={
                <Button variant="primary" onClick={openCreate}>
                  <Plus className="size-4" aria-hidden="true" />
                  添加第一个纪念日
                </Button>
              }
            />
          </div>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {dates.map((d) => {
              const isLunar = !!d.lunar_month && !d.event_date
              const dateText = isLunar ? `农历 ${d.lunar_month} 月 ${d.lunar_day} 日` : d.event_date ? fmtDate(d.event_date) : '未设置日期'
              const dev = deviceName(d.device_id)
              return (
                <div key={d.id} className={cx('flex flex-col rounded-[24px] bg-canvas p-4 transition-opacity', !d.enabled && 'opacity-65')}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                        <CalendarHeart className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-[15px] leading-6 font-medium break-words text-ink">{d.title}</p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
                          <span className="tabular">{dateText}</span>
                          <span className="text-quiet">·</span>
                          <span>{DATE_TYPE_LABEL[d.date_type] || d.date_type}</span>
                          {d.recurring ? <Badge tone="sky">每年重复</Badge> : <Badge tone="neutral">仅一次</Badge>}
                          {!d.enabled ? <Badge tone="neutral">已停用</Badge> : null}
                        </p>
                      </div>
                    </div>
                    <Switch checked={d.enabled} onChange={() => void toggleEnabled(d)} disabled={togglingId === d.id} label={`${d.enabled ? '停用' : '启用'}纪念日「${d.title}」`} />
                  </div>
                  {d.notes ? <p className="mt-2 text-[12px] leading-5 whitespace-pre-wrap text-muted">{d.notes}</p> : null}
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-quiet">
                    <span>适用于：{dev ? `设备「${dev}」` : '所有相框'}</span>
                    {d.created_at ? <span>创建于 {fmtDate(d.created_at)}</span> : null}
                  </div>
                  <div className="mt-3 flex items-center gap-1.5">
                    <Button variant="secondary" size="sm" onClick={() => openEdit(d)}>
                      <Pencil className="size-3.5" aria-hidden="true" />
                      编辑
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void remove(d)}>
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      删除
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {datesQ.error && datesQ.data ? <p className="mt-3 text-[12px] text-warn">刷新失败：{errorMessage(datesQ.error)}</p> : null}
      </section>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={form.id ? '编辑纪念日' : '添加纪念日'}
        description="选择公历或农历日期；农历日期按「农历月 / 农历日」保存，适用于农历生日与传统节日。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="special-date-form" loading={saving}>
              {form.id ? '保存修改' : '添加纪念日'}
            </Button>
          </>
        }
      >
        <form id="special-date-form" onSubmit={submit} className="flex flex-col gap-4">
          {formError ? (
            <InlineNotice tone="danger" title="纪念日没有保存">
              {formError}
            </InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="标题" htmlFor="sd-title" hint="最多 80 个字符；会显示在相框的纪念日组件中。" required>
              <Input id="sd-title" value={form.title} onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))} maxLength={80} placeholder="例如：我们的结婚纪念日" autoFocus data-autofocus />
            </Field>
            <Field label="类型" htmlFor="sd-type">
              <Select
                id="sd-type"
                value={form.dateType}
                onChange={(e) => {
                  const v = e.target.value
                  setForm((p) => ({ ...p, dateType: v, mode: v === 'lunar_birthday' ? 'lunar' : p.mode }))
                }}
              >
                {DATE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div>
            <p className="mb-1.5 text-[12px] font-medium text-muted">日期类型</p>
            <div className="inline-flex rounded-full bg-chip p-1" role="group" aria-label="公历或农历">
              <button
                type="button"
                onClick={() => setForm((p) => ({ ...p, mode: 'solar' }))}
                aria-pressed={form.mode === 'solar'}
                className={cx('rounded-full px-4 py-1.5 text-[12px] font-medium transition-colors', form.mode === 'solar' ? 'bg-surface text-ink shadow-soft' : 'text-muted hover:text-ink')}
              >
                公历日期
              </button>
              <button
                type="button"
                onClick={() => setForm((p) => ({ ...p, mode: 'lunar' }))}
                aria-pressed={form.mode === 'lunar'}
                className={cx('rounded-full px-4 py-1.5 text-[12px] font-medium transition-colors', form.mode === 'lunar' ? 'bg-surface text-ink shadow-soft' : 'text-muted hover:text-ink')}
              >
                农历月日
              </button>
            </div>
          </div>

          {form.mode === 'solar' ? (
            <Field label="公历日期" htmlFor="sd-event-date" hint="例如结婚纪念日选择当年的日期；开启「每年重复」后会按每年同月同日计算。" required>
              <Input id="sd-event-date" type="date" value={form.eventDate} onChange={(e) => setForm((p) => ({ ...p, eventDate: e.target.value }))} />
            </Field>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Field label="农历月" htmlFor="sd-lunar-month" required>
                <Select id="sd-lunar-month" value={form.lunarMonth} onChange={(e) => setForm((p) => ({ ...p, lunarMonth: e.target.value }))}>
                  {Array.from({ length: 12 }).map((_, i) => (
                    <option key={i + 1} value={String(i + 1)}>
                      {['正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月'][i]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="农历日" htmlFor="sd-lunar-day" required>
                <Select id="sd-lunar-day" value={form.lunarDay} onChange={(e) => setForm((p) => ({ ...p, lunarDay: e.target.value }))}>
                  {Array.from({ length: 30 }).map((_, i) => (
                    <option key={i + 1} value={String(i + 1)}>
                      {['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十', '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'][i]}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          )}

          <div className="grid gap-2 rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="每年重复" description="开启后每年都会出现；关闭表示只在指定的那一年显示。" checked={form.recurring} onChange={(v) => setForm((p) => ({ ...p, recurring: v }))} />
            <ToggleRow label="启用" description="停用后不会显示在相框上，但记录会保留，可以随时重新启用。" checked={form.enabled} onChange={(v) => setForm((p) => ({ ...p, enabled: v }))} />
          </div>

          <Field label="适用设备" htmlFor="sd-device" hint={form.id ? '创建后不能更换适用设备；如需更改，请删除后重新创建。' : '默认对所有相框生效；也可以指定某一台相框。'}>
            <Select id="sd-device" value={form.deviceId} onChange={(e) => setForm((p) => ({ ...p, deviceId: e.target.value }))} disabled={!!form.id}>
              <option value="">所有相框</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="备注（可选）" htmlFor="sd-notes" hint={`最多 500 字，当前 ${form.notes.length} / 500。备注只在这里显示，不会出现在相框画面上。`}>
            <Textarea id="sd-notes" value={form.notes} onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))} maxLength={500} rows={2} placeholder="例如：第一次一起看海的日子" />
          </Field>
        </form>
      </Modal>
    </div>
  )
}

/* ====================================================================== DEVELOPER */

const SCOPE_OPTIONS: Array<{ id: string; label: string; desc: string }> = [
  { id: 'mcp', label: 'mcp', desc: '通过 MCP 调用已绑定设备的工具（读写取决于范围）' },
  { id: 'devices:read', label: 'devices:read', desc: '读取设备状态、配置与日志' },
  { id: 'devices:write', label: 'devices:write', desc: '修改设备配置、相册与共享设置' },
  { id: 'takeover:write', label: 'takeover:write', desc: '投送、播放控制、提醒与语音合成' },
  { id: 'media:read', label: 'media:read', desc: '读取照片与相册' },
  { id: 'media:write', label: 'media:write', desc: '上传、修改、删除照片' },
  { id: 'chat', label: 'chat', desc: '使用 AI 对话与任务接口' },
  { id: 'profile:write', label: 'profile:write', desc: '修改个人资料' },
  { id: '*', label: '*（全部权限）', desc: '允许访问所有范围，请仅在完全信任的集成中使用' },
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
  note?: string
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
  signature_header?: string
  timestamp_header?: string
}
interface CreatedWebhook extends WebhookItem {
  token?: string
  secret?: string
  secret_note?: string
  example?: { headers?: Record<string, string>; body?: Record<string, unknown> }
}
interface WebhookDelivery {
  id: string
  status: string
  received_at: string
  response: Record<string, unknown> | null
}

function WebhookDeliveries({ webhookId }: { webhookId: string }) {
  const q = useAsync((signal) => api.get<{ items: WebhookDelivery[] }>(`/webhooks/${webhookId}/deliveries`, { signal }), `webhook-deliveries-${webhookId}`)
  const items = q.data?.items ?? []
  return (
    <div className="mt-2 rounded-[18px] bg-surface px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] font-medium text-ink">最近投递回执</p>
        <Button variant="ghost" size="sm" onClick={q.reload} loading={q.loading && !!q.data}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          刷新
        </Button>
      </div>
      {q.loading && !q.data ? (
        <div className="skeleton mt-2 h-10 rounded-[14px]" />
      ) : q.error && !q.data ? (
        <p className="mt-2 text-[12px] text-warn">{errorMessage(q.error)}</p>
      ) : items.length === 0 ? (
        <p className="mt-2 text-[12px] leading-5 text-quiet">还没有收到这个地址的签名请求。用上方示例发起一次请求后，这里会出现回执。</p>
      ) : (
        <div className="mt-2 flex flex-col gap-1.5">
          {items.slice(0, 10).map((d) => (
            <div key={d.id} className="flex flex-wrap items-center gap-2 text-[12px]">
              <Badge tone={d.status === 'accepted' || d.status === 'ok' ? 'success' : d.status === 'rejected' ? 'danger' : 'neutral'}>{d.status}</Badge>
              <span className="text-muted">{fmtDateTime(d.received_at)}</span>
              <span className="min-w-0 flex-1 truncate text-quiet">{d.response ? JSON.stringify(d.response) : ''}</span>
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

  // token modal
  const [tokenOpen, setTokenOpen] = useState(false)
  const [tName, setTName] = useState('')
  const [tScopes, setTScopes] = useState<string[]>(['mcp'])
  const [tDevice, setTDevice] = useState('')
  const [tDays, setTDays] = useState('90')
  const [tSaving, setTSaving] = useState(false)
  const [tError, setTError] = useState<string | null>(null)

  // webhook modal
  const [whOpen, setWhOpen] = useState(false)
  const [whName, setWhName] = useState('')
  const [whDevice, setWhDevice] = useState('')
  const [whSaving, setWhSaving] = useState(false)
  const [whError, setWhError] = useState<string | null>(null)

  function openTokenModal() {
    setTName('')
    setTScopes(['mcp'])
    setTDevice('')
    setTDays('90')
    setTError(null)
    setTokenOpen(true)
  }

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
    const name = tName.trim()
    if (!name) {
      setTError('请填写令牌名称，方便以后辨认用途。')
      return
    }
    if (tScopes.length === 0) {
      setTError('请至少选择一个权限范围。')
      return
    }
    setTSaving(true)
    setTError(null)
    try {
      const res = await api.post<CreatedToken>('/api-tokens', {
        name,
        scopes: tScopes,
        device_id: tDevice || undefined,
        expires_in_days: tDays ? Number(tDays) : undefined,
      })
      setCreatedToken(res)
      setTokenOpen(false)
      tokensQ.reload()
      toast.success('API 令牌已创建', '令牌只在这一次显示，请立即复制保存。')
    } catch (err) {
      setTError(errorMessage(err))
    } finally {
      setTSaving(false)
    }
  }

  async function revokeToken(t: ApiTokenItem) {
    if (revokingId) return
    const ok = await confirm({
      title: `停用令牌「${t.name}」？`,
      message: '使用该令牌的脚本或集成会立即失去访问权限，且无法恢复。',
      confirmLabel: '停用令牌',
      tone: 'danger',
    })
    if (!ok) return
    setRevokingId(t.id)
    try {
      await api.delete(`/api-tokens/${t.id}`)
      toast.success('令牌已停用')
      if (createdToken?.id === t.id) setCreatedToken(null)
      tokensQ.reload()
    } catch (err) {
      toast.error('停用令牌失败', errorMessage(err))
    } finally {
      setRevokingId(null)
    }
  }

  function openWebhookModal() {
    setWhName('')
    setWhDevice('')
    setWhError(null)
    setWhOpen(true)
  }

  async function createWebhook(e: FormEvent) {
    e.preventDefault()
    if (whSaving) return
    const name = whName.trim()
    if (!name) {
      setWhError('请填写 Webhook 名称。')
      return
    }
    setWhSaving(true)
    setWhError(null)
    try {
      const res = await api.post<CreatedWebhook>('/webhooks', { name, device_id: whDevice || undefined, default_kind: 'airdrop', enabled: true })
      setCreatedWebhook(res)
      setWhOpen(false)
      webhooksQ.reload()
      toast.success('Webhook 已创建', '签名密钥只显示这一次，请立即复制保存。')
    } catch (err) {
      setWhError(errorMessage(err))
    } finally {
      setWhSaving(false)
    }
  }

  async function toggleWebhook(w: WebhookItem) {
    try {
      await api.patch<WebhookItem>(`/webhooks/${w.id}`, { enabled: !w.enabled })
      toast.success(w.enabled ? 'Webhook 已停用' : 'Webhook 已启用')
      webhooksQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    }
  }

  async function deleteWebhook(w: WebhookItem) {
    const ok = await confirm({
      title: `删除 Webhook「${w.name}」？`,
      message: '删除后该签名地址会立即失效，后续请求将被拒绝。无人能再用这个地址投送照片。',
      confirmLabel: '删除 Webhook',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await api.delete(`/webhooks/${w.id}`)
      toast.success('Webhook 已删除')
      if (createdWebhook?.id === w.id) setCreatedWebhook(null)
      webhooksQ.reload()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const devName = (id: string | null): string | null => (id ? devices.find((d) => d.id === id)?.name || null : null)

  return (
    <div className="flex flex-col gap-4">
      {createdToken ? (
        <section className="rounded-card-lg bg-primary/35 p-5 shadow-soft md:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-[16px] leading-6 font-medium text-ink">
                <CheckCircle2 className="size-4.5 text-ink" aria-hidden="true" />
                令牌「{createdToken.name}」已创建
              </h2>
              <p className="mt-1 text-[12px] leading-5 text-[#1b4560]">请立即复制下面的令牌。关闭本提示或离开页面后，平台只保存哈希，无法再次显示完整令牌。</p>
            </div>
            <IconButton label="关闭令牌提示" onClick={() => setCreatedToken(null)} className="bg-white/50">
              <span aria-hidden="true">×</span>
            </IconButton>
          </div>
          <div className="mt-3 flex flex-col gap-2.5">
            <CopyField value={createdToken.token} label="API 令牌（只显示一次）" />
            {createdToken.mcp_url ? <CopyField value={createdToken.mcp_url} label="MCP 端点（配合 scope=mcp 的令牌）" /> : null}
            <p className="text-[11px] leading-4 text-[#1b4560]">请求头：<code className="rounded bg-white/50 px-1.5 py-0.5 font-mono text-[11px]">Authorization: Bearer &lt;token&gt;</code> · 权限范围：{createdToken.scopes.join(', ')}</p>
          </div>
        </section>
      ) : null}

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <KeyRound className="size-4.5 text-icon" aria-hidden="true" />
              API 令牌
            </span>
          }
          subtitle="用令牌让脚本、MCP 客户端或自动化工具代表你访问平台。建议按最小权限创建，并设置有效期。网页会话不能通过令牌替代，创建与停用只能在网页中操作。"
          action={
            <Button variant="primary" size="sm" onClick={openTokenModal}>
              <Plus className="size-4" aria-hidden="true" />
              创建令牌
            </Button>
          }
        />
        {tokensQ.loading && !tokensQ.data ? (
          <div className="skeleton mt-4 h-20 rounded-[20px]" />
        ) : tokensQ.error && !tokensQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={tokensQ.error} onRetry={tokensQ.reload} title="令牌列表没有加载出来" />
          </div>
        ) : tokens.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] leading-5 text-muted">还没有 API 令牌。如果你要把相框接入自己的脚本或 AI 助手，可以创建一个 scope 为 mcp 的令牌，再把它配置到 MCP 客户端。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {tokens.map((t) => {
              const inactive = !!t.revoked_at || (!!t.expires_at && new Date(t.expires_at).getTime() <= nowMs())
              const dn = devName(t.device_id)
              return (
                <div key={t.id} className={cx('flex flex-wrap items-start gap-3 rounded-[22px] bg-canvas px-3.5 py-3', inactive && 'opacity-65')}>
                  <div className="min-w-[200px] flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                      {t.name}
                      {t.revoked_at ? <Badge tone="danger">已停用</Badge> : t.expires_at && new Date(t.expires_at).getTime() <= nowMs() ? <Badge tone="warn">已过期</Badge> : <Badge tone="success" dot>有效</Badge>}
                    </p>
                    <p className="mt-1 flex flex-wrap items-center gap-1.5">
                      {t.scopes.map((s) => (
                        <span key={s} className="rounded-full bg-surface px-2 py-0.5 font-mono text-[10px] text-muted">
                          {s}
                        </span>
                      ))}
                      <span className="font-mono text-[11px] text-quiet">{t.prefix}…</span>
                    </p>
                    <p className="mt-1 text-[11px] leading-4 text-quiet">
                      创建于 {fmtDateTime(t.created_at)} · {t.last_used_at ? `最近使用 ${timeAgo(t.last_used_at)}` : '尚未使用'} · {t.expires_at ? `过期时间 ${fmtDateTime(t.expires_at)}` : '永不过期'}
                      {dn ? ` · 绑定设备「${dn}」` : t.device_id ? '' : ' · 未绑定设备'}
                    </p>
                  </div>
                  {!t.revoked_at ? (
                    <Button variant="secondary" size="sm" onClick={() => void revokeToken(t)} loading={revokingId === t.id}>
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      停用
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
        {tokensQ.error && tokensQ.data ? <p className="mt-2 text-[12px] text-warn">刷新失败：{errorMessage(tokensQ.error)}</p> : null}
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <Webhook className="size-4.5 text-icon" aria-hidden="true" />
              Webhook 入口
            </span>
          }
          subtitle="为外部服务提供一个带 HMAC-SHA256 签名的投送入口：对方用 POST 发送 JSON，即可把一张照片、一句话或语音送到你指定相框的下一张队列。当前仅支持 airdrop 类型。"
          action={
            <Button variant="primary" size="sm" onClick={openWebhookModal}>
              <Plus className="size-4" aria-hidden="true" />
              创建 Webhook
            </Button>
          }
        />
        {webhooksQ.loading && !webhooksQ.data ? (
          <div className="skeleton mt-4 h-20 rounded-[20px]" />
        ) : webhooksQ.error && !webhooksQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={webhooksQ.error} onRetry={webhooksQ.reload} title="Webhook 列表没有加载出来" />
          </div>
        ) : webhooks.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] leading-5 text-muted">还没有 Webhook。适合把 IFTTT、Zapier、GitHub Actions 或家里的自动化服务接入相框。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {webhooks.map((w) => {
              const fullUrl = w.url || `${origin}${w.path}`
              const dn = devName(w.device_id)
              const open = expanded === w.id
              return (
                <div key={w.id} className="rounded-[22px] bg-canvas px-3.5 py-3">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-[200px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        {w.name}
                        {w.enabled ? <Badge tone="success" dot>启用中</Badge> : <Badge tone="neutral">已停用</Badge>}
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">airdrop</span>
                      </p>
                      <div className="mt-2">
                        <CopyField value={fullUrl} mono />
                      </div>
                      <p className="mt-1.5 text-[11px] leading-4 text-quiet">
                        创建于 {fmtDateTime(w.created_at)} · {w.last_used_at ? `最近使用 ${timeAgo(w.last_used_at)}` : '尚未收到请求'} · 默认目标：{dn ? `设备「${dn}」` : '请求体中的 device_id'}
                        {' '}· 签名头 <span className="font-mono">{w.signature_header || 'X-PP-Signature'}</span> / <span className="font-mono">{w.timestamp_header || 'X-PP-Timestamp'}</span>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => void toggleWebhook(w)}>
                        {w.enabled ? '停用' : '启用'}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setExpanded(open ? null : w.id)}>
                        {open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
                        回执
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => void deleteWebhook(w)}>
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  </div>
                  {open ? <WebhookDeliveries webhookId={w.id} /> : null}
                </div>
              )
            })}
          </div>
        )}
        {webhooksQ.error && webhooksQ.data ? <p className="mt-2 text-[12px] text-warn">刷新失败：{errorMessage(webhooksQ.error)}</p> : null}
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-[15px] font-medium text-ink">
                <Sparkles className="size-4 text-icon" aria-hidden="true" />
                手机一键传图向导（iOS 快捷指令 / 自动化）
              </h2>
              <p className="mt-0.5 text-[12px] text-quiet">在 iPhone 相册点「分享 → 发送到我的相框」，无需打开浏览器即可秒传照片或便签。</p>
            </div>
            <span className="rounded-full bg-chip px-3 py-1 text-[12px] text-muted group-open:bg-ink group-open:text-white">展开步骤</span>
          </summary>
          <div className="mt-4 space-y-3 rounded-[22px] bg-canvas p-4 text-[12px] leading-6 text-muted">
            <ol className="list-decimal space-y-2 pl-5">
              <li>
                在上方「API 令牌」创建一个包含 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">media:write</code> 与 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">takeover:write</code> 权限的个人令牌，复制保存。
              </li>
              <li>
                打开 iPhone「快捷指令」App，新建快捷指令，开启「在共享表单中显示」，接受「图像」。
              </li>
              <li>
                添加动作「获取 URL 内容」→ 方法选 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">POST</code> → 请求头填写 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">Authorization: Bearer 你的令牌</code> → 表单字段 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">file</code> 设为「快捷指令输入」，先上传到：
                <div className="mt-1.5">
                  <CopyField value={`${origin}/api/v1/media`} mono />
                </div>
              </li>
              <li>
                再添加第二个「获取 URL 内容」（JSON），把上一步返回的 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">asset.id</code> 作为 JSON 字段 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">asset_id</code> 发送到相框空投接口（仅发文字留言时可跳过第 3 步，直接传 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">message</code> 与 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">template: &quot;note_card_v1&quot;</code>）：
                <div className="mt-1.5">
                  <CopyField value={`${origin}/api/v1/devices/<设备ID>/airdrop`} mono />
                </div>
              </li>
            </ol>
          </div>
        </details>
      </section>

      <section className="rounded-[26px] bg-canvas p-5">
        <h2 className="flex items-center gap-2 text-[14px] font-medium text-ink">
          <Sparkles className="size-4 text-icon" aria-hidden="true" />
          通过 MCP 连接 AI 助手
        </h2>
        <p className="mt-1.5 max-w-[78ch] text-[12px] leading-5 text-muted">
          平台在 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">/mcp</code> 提供 JSON-RPC 2.0 的 MCP 端点（initialize / tools/list / tools/call）。创建一个 scope 包含 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">mcp</code> 的 API 令牌，并在 MCP 客户端配置请求头 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">Authorization: Bearer &lt;token&gt;</code>。绑定设备的令牌只能操作该设备，角色权限与网页一致；工具返回 queued/accepted 只表示已排队，实际显示以设备回执为准。
        </p>
      </section>

      {/* token modal */}
      <Modal
        open={tokenOpen}
        onClose={() => setTokenOpen(false)}
        title="创建 API 令牌"
        description="按最小权限原则选择范围。令牌明文只显示一次，平台仅保存哈希。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setTokenOpen(false)} disabled={tSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="token-form" loading={tSaving}>
              <KeyRound className="size-4" aria-hidden="true" />
              创建令牌
            </Button>
          </>
        }
      >
        <form id="token-form" onSubmit={createToken} className="flex flex-col gap-4">
          {tError ? (
            <InlineNotice tone="danger" title="令牌没有创建成功">
              {tError}
            </InlineNotice>
          ) : null}
          <Field label="令牌名称" htmlFor="token-name" hint="最多 80 个字符，例如「Claude Desktop MCP」。">
            <Input id="token-name" value={tName} onChange={(e) => setTName(e.target.value)} maxLength={80} placeholder="例如：家庭自动化脚本" autoFocus data-autofocus />
          </Field>
          <div>
            <p className="mb-1.5 text-[12px] font-medium text-muted">权限范围</p>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {SCOPE_OPTIONS.map((s) => {
                const checked = tScopes.includes(s.id)
                return (
                  <label key={s.id} className={cx('flex cursor-pointer items-start gap-2 rounded-[16px] border px-3 py-2.5 transition-colors', checked ? 'border-primary-deep bg-primary/25' : 'border-transparent bg-canvas hover:bg-chip')}>
                    <input type="checkbox" checked={checked} onChange={() => toggleScope(s.id)} className="mt-0.5 size-4 accent-[#2f7fb8]" />
                    <span className="min-w-0">
                      <span className="block font-mono text-[12px] font-medium text-ink">{s.label}</span>
                      <span className="block text-[11px] leading-4 text-quiet">{s.desc}</span>
                    </span>
                  </label>
                )
              })}
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="绑定设备（可选）" htmlFor="token-device" hint="绑定后令牌只能用于这台设备；需要至少管理员角色。">
              <Select id="token-device" value={tDevice} onChange={(e) => setTDevice(e.target.value)}>
                <option value="">不绑定特定设备</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="有效期" htmlFor="token-days" hint="到期后令牌自动失效；建议设置有效期。">
              <Select id="token-days" value={tDays} onChange={(e) => setTDays(e.target.value)}>
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="365">1 年</option>
                <option value="">永不过期</option>
              </Select>
            </Field>
          </div>
        </form>
      </Modal>

      {/* webhook modal */}
      <Modal
        open={whOpen}
        onClose={() => setWhOpen(false)}
        title="创建 Webhook 入口"
        description="创建后会生成一个带随机路径的签名 URL 和一把 HMAC 密钥。外部服务用它们签名并发送 JSON 投送请求。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setWhOpen(false)} disabled={whSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="webhook-form" loading={whSaving}>
              <Webhook className="size-4" aria-hidden="true" />
              创建 Webhook
            </Button>
          </>
        }
      >
        <form id="webhook-form" onSubmit={createWebhook} className="flex flex-col gap-4">
          {whError ? (
            <InlineNotice tone="danger" title="Webhook 没有创建成功">
              {whError}
            </InlineNotice>
          ) : null}
          <Field label="名称" htmlFor="wh-name" hint="最多 80 个字符，仅自己可见。">
            <Input id="wh-name" value={whName} onChange={(e) => setWhName(e.target.value)} maxLength={80} placeholder="例如：GitHub 每日一图" autoFocus data-autofocus />
          </Field>
          <Field label="默认目标设备（可选）" htmlFor="wh-device" hint="请求体未指定 device_id 时使用这台设备。需要至少投送者角色；不选则由请求体指定。">
            <Select id="wh-device" value={whDevice} onChange={(e) => setWhDevice(e.target.value)}>
              <option value="">不设默认设备（由请求体指定）</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>
          <InlineNotice tone="info">
            请求签名：签名串为 <code className="font-mono text-[11px]">timestamp + &quot;.&quot; + 原始请求体</code>，用 HMAC-SHA256 计算后十六进制写入 <span className="font-mono text-[11px]">X-PP-Signature</span>（可带 <span className="font-mono text-[11px]">sha256=</span> 前缀），时间戳放在 <span className="font-mono text-[11px]">X-PP-Timestamp</span>。平台会校验时间窗口与防重放。
          </InlineNotice>
        </form>
      </Modal>

      {createdWebhook ? (
        <Modal
          open={!!createdWebhook}
          onClose={() => setCreatedWebhook(null)}
          title={`Webhook「${createdWebhook?.name || ''}」已创建`}
          description="URL 与 HMAC 密钥只显示这一次，请立即复制并保存到你的自动化服务中。关闭后无法再次查看密钥。"
          size="lg"
          footer={
            <Button variant="primary" onClick={() => setCreatedWebhook(null)}>
              我已保存，关闭
            </Button>
          }
        >
          <div className="flex flex-col gap-3">
            <CopyField value={createdWebhook.url || `${origin}${createdWebhook.path}`} label="Webhook URL" />
            {createdWebhook.secret ? <CopyField value={createdWebhook.secret} label="HMAC 签名密钥（只显示一次）" /> : null}
            {createdWebhook.secret_note ? <p className="text-[12px] leading-5 text-muted">{createdWebhook.secret_note}</p> : null}
            {createdWebhook.example ? (
              <div>
                <p className="mb-1.5 text-[12px] font-medium text-muted">请求示例</p>
                <pre className="scroll-slim overflow-auto rounded-[18px] bg-canvas p-3.5 font-mono text-[11px] leading-5 text-ink">{JSON.stringify(createdWebhook.example, null, 2)}</pre>
              </div>
            ) : null}
            <InlineNotice tone="warn" title="密钥不会再次出现">
              列表里只保留带随机路径的 URL；如果密钥丢失，请删除这个 Webhook 并重新创建一个。
            </InlineNotice>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

/* ====================================================================== CONTENT SOURCES */

interface ContentItem {
  id: string
  title: string
  body: string
  link: string | null
  published_at: string | null
  used_count?: number
}
interface ContentSourceItem {
  id: string
  name: string
  kind: 'quote' | 'rss' | 'atom' | string
  url: string | null
  enabled: boolean
  is_builtin: boolean
  config: Record<string, unknown>
  last_fetched_at: string | null
  last_error: string | null
  created_at: string
  items: ContentItem[]
}
interface QuoteRow {
  title: string
  body: string
}

const SOURCE_KIND_LABEL: Record<string, string> = { quote: '语录', rss: 'RSS', atom: 'Atom' }

function SourcesTab() {
  const toast = useToast()
  const confirm = useConfirm()
  const { user } = useAuth()
  const sourcesQ = useAsync((signal) => api.get<{ items: ContentSourceItem[] }>('/content-sources', { signal }), 'account-content-sources')
  const sources = useMemo(() => sourcesQ.data?.items ?? [], [sourcesQ.data])
  const [open, setOpen] = useState(false)
  const [sName, setSName] = useState('')
  const [sKind, setSKind] = useState<'quote' | 'rss' | 'atom'>('quote')
  const [sUrl, setSUrl] = useState('')
  const [quotes, setQuotes] = useState<QuoteRow[]>([{ title: '', body: '' }])
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [quoteSource, setQuoteSource] = useState<ContentSourceItem | null>(null)
  const [qTitle, setQTitle] = useState('')
  const [qBody, setQBody] = useState('')
  const [qSaving, setQSaving] = useState(false)
  const [qError, setQError] = useState<string | null>(null)

  function openCreate() {
    setSName('')
    setSKind('quote')
    setSUrl('')
    setQuotes([{ title: '', body: '' }])
    setFormError(null)
    setOpen(true)
  }

  async function createSource(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const name = sName.trim()
    if (!name) {
      setFormError('请填写内容源名称。')
      return
    }
    let body: Record<string, unknown>
    if (sKind === 'quote') {
      const valid = quotes.map((q) => ({ title: q.title.trim(), body: q.body.trim() })).filter((q) => q.body)
      if (valid.length === 0) {
        setFormError('语录内容源至少需要一条正文不为空的语录。')
        return
      }
      body = { name, kind: 'quote', config: { quotes: valid }, enabled: true }
    } else {
      let url: string
      try {
        url = new URL(sUrl.trim()).toString()
        if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('protocol')
      } catch {
        setFormError('请填写以 https:// 或 http:// 开头的有效 RSS / Atom 地址。')
        return
      }
      body = { name, kind: sKind, url, config: {}, enabled: true }
    }
    setSaving(true)
    setFormError(null)
    try {
      await api.post<ContentSourceItem>('/content-sources', body)
      toast.success('内容源已创建', sKind === 'quote' ? '语录会进入相框的内容轮换素材池。' : '可以点击「刷新」抓取最新条目。')
      setOpen(false)
      sourcesQ.reload()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function refreshSource(s: ContentSourceItem) {
    if (busyId) return
    setBusyId(s.id)
    try {
      const res = await api.post<{ ok: boolean; added: number; total_parsed: number; final_url?: string }>(`/content-sources/${s.id}/refresh`)
      toast.success('内容源已刷新', `解析 ${res.total_parsed} 条，新增 ${res.added} 条；重复链接不会重复入库。`)
      sourcesQ.reload()
    } catch (err) {
      toast.error('刷新内容源失败', errorMessage(err))
      sourcesQ.reload()
    } finally {
      setBusyId(null)
    }
  }

  async function deleteSource(s: ContentSourceItem) {
    const ok = await confirm({
      title: `删除内容源「${s.name}」？`,
      message: '该内容源及其已抓取的条目都会被删除，使用这些条目的画面不会自动重新渲染。',
      confirmLabel: '删除内容源',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(s.id)
    try {
      await api.delete(`/content-sources/${s.id}`)
      toast.success('内容源已删除')
      sourcesQ.reload()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function toggleSource(s: ContentSourceItem) {
    if (busyId) return
    setBusyId(s.id)
    try {
      await api.patch<ContentSourceItem>(`/content-sources/${s.id}`, { enabled: !s.enabled })
      toast.success(s.enabled ? '内容源已停用' : '内容源已启用')
      sourcesQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  function openQuoteModal(s: ContentSourceItem) {
    setQuoteSource(s)
    setQTitle('')
    setQBody('')
    setQError(null)
  }

  async function addQuote(e: FormEvent) {
    e.preventDefault()
    if (qSaving || !quoteSource) return
    const body = qBody.trim()
    if (!body) {
      setQError('请填写语录正文。')
      return
    }
    setQSaving(true)
    setQError(null)
    try {
      await api.post<ContentItem>(`/content-sources/${quoteSource.id}/items`, { title: qTitle.trim(), body })
      toast.success('语录已添加', '会出现在该内容源的条目列表里。')
      setQuoteSource(null)
      sourcesQ.reload()
    } catch (err) {
      setQError(errorMessage(err))
    } finally {
      setQSaving(false)
    }
  }

  const isAdmin = user?.role === 'super_admin'

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <BookOpen className="size-4.5 text-icon" aria-hidden="true" />
              内容源
            </span>
          }
          subtitle="给相框的「内容轮换」提供文字素材：可以维护自己的语录，也可以订阅 RSS / Atom 源。抓取只允许公网地址，且会做 SSRF 防护。"
          action={
            <Button variant="primary" size="sm" onClick={openCreate}>
              <Plus className="size-4" aria-hidden="true" />
              新建内容源
            </Button>
          }
        />
        {sourcesQ.loading && !sourcesQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="skeleton h-28 rounded-[22px]" />
            ))}
          </div>
        ) : sourcesQ.error && !sourcesQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={sourcesQ.error} onRetry={sourcesQ.reload} title="内容源列表没有加载出来" />
          </div>
        ) : sources.length === 0 ? (
          <div className="mt-4">
            <EmptyState icon={BookOpen} title="还没有内容源" description="创建一个语录内容源，写下几句喜欢的话；或者订阅一个 RSS / Atom 博客。开启后，相框的内容模板就能从这些素材里轮换。" action={<Button variant="primary" onClick={openCreate}><Plus className="size-4" aria-hidden="true" />新建内容源</Button>} />
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {sources.map((s) => {
              const open = expandedId === s.id
              const canDelete = !s.is_builtin || isAdmin
              const canAddQuote = s.kind === 'quote' && (!s.is_builtin || isAdmin)
              const isFeed = s.kind === 'rss' || s.kind === 'atom'
              return (
                <div key={s.id} className="rounded-[22px] bg-canvas px-3.5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                      {s.kind === 'quote' ? <Quote className="size-4" aria-hidden="true" /> : <Rss className="size-4" aria-hidden="true" />}
                    </span>
                    <div className="min-w-[200px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        {s.name}
                        <Badge tone={s.kind === 'quote' ? 'sky' : 'neutral'}>{SOURCE_KIND_LABEL[s.kind] || s.kind}</Badge>
                        {s.is_builtin ? <Badge tone="neutral">内置</Badge> : null}
                        {!s.enabled ? <Badge tone="warn">已停用</Badge> : null}
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">{s.items?.length ?? 0} 条</span>
                      </p>
                      {s.url ? (
                        <p className="mt-1 truncate font-mono text-[11px] text-quiet">
                          <a href={s.url} target="_blank" rel="noreferrer noopener" className="inline-flex max-w-full items-center gap-1 text-link hover:underline">
                            {s.url}
                            <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                          </a>
                        </p>
                      ) : null}
                      <p className="mt-1 text-[11px] leading-4 text-quiet">
                        {s.last_fetched_at ? `最近抓取 ${fmtDateTime(s.last_fetched_at)}` : '尚未抓取'}
                        {s.created_at ? ` · 创建于 ${fmtDate(s.created_at)}` : ''}
                      </p>
                      {s.last_error ? <p className="mt-1.5 rounded-[12px] bg-danger-soft px-2.5 py-1.5 text-[11px] leading-4 text-danger">最近失败：{s.last_error}</p> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isFeed ? (
                        <Button variant="secondary" size="sm" onClick={() => void refreshSource(s)} loading={busyId === s.id}>
                          <RefreshCw className="size-3.5" aria-hidden="true" />
                          刷新
                        </Button>
                      ) : null}
                      {canAddQuote ? (
                        <Button variant="secondary" size="sm" onClick={() => openQuoteModal(s)}>
                          <Plus className="size-3.5" aria-hidden="true" />
                          添加语录
                        </Button>
                      ) : null}
                      {!s.is_builtin ? (
                        <Button variant="ghost" size="sm" onClick={() => void toggleSource(s)} disabled={busyId === s.id}>
                          {s.enabled ? '停用' : '启用'}
                        </Button>
                      ) : null}
                      {canDelete ? (
                        <Button variant="ghost" size="sm" onClick={() => void deleteSource(s)} disabled={busyId === s.id}>
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          删除
                        </Button>
                      ) : null}
                      {s.items?.length ? (
                        <Button variant="ghost" size="sm" onClick={() => setExpandedId(open ? null : s.id)}>
                          {open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
                          条目
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {open && s.items?.length ? (
                    <div className="mt-3 flex max-h-[320px] flex-col gap-1.5 overflow-y-auto rounded-[18px] bg-surface p-2.5 scroll-slim">
                      {s.items.map((it) => (
                        <div key={it.id} className="rounded-[14px] px-2.5 py-2">
                          {it.title ? <p className="text-[12px] font-medium text-ink">{it.title}</p> : null}
                          <p className="mt-0.5 text-[12px] leading-5 whitespace-pre-wrap text-muted">{it.body}</p>
                          <p className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-quiet">
                            {it.published_at ? <span>{fmtDate(it.published_at)}</span> : null}
                            {typeof it.used_count === 'number' ? <span>已使用 {it.used_count} 次</span> : null}
                            {it.link ? (
                              <a href={it.link} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-link hover:underline">
                                原文
                                <ExternalLink className="size-2.5" aria-hidden="true" />
                              </a>
                            ) : null}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
        {sourcesQ.error && sourcesQ.data ? <p className="mt-2 text-[12px] text-warn">刷新失败：{errorMessage(sourcesQ.error)}</p> : null}
      </section>

      <section className="rounded-[26px] bg-canvas p-5">
        <h2 className="flex items-center gap-2 text-[14px] font-medium text-ink">
          <Globe2 className="size-4 text-icon" aria-hidden="true" />
          这些素材会出现在哪里？
        </h2>
        <p className="mt-1.5 max-w-[80ch] text-[12px] leading-5 text-muted">
          启用的内容源会进入平台的公共内容池。你可以在「工作室」选择「留白」「生活信息板」等模板并打开内容轮换，让相框从语录与订阅源中挑选内容；内置内容源由平台维护，个人创建的内容源仅自己与管理员可见、可管理。订阅源刷新失败时会保留上次抓到的条目并显示错误原因。
        </p>
      </section>

      {/* create source modal */}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="新建内容源"
        description="语录适合手写短句；RSS / Atom 适合订阅喜欢的博客、专栏或周刊。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="source-form" loading={saving}>
              创建内容源
            </Button>
          </>
        }
      >
        <form id="source-form" onSubmit={createSource} className="flex flex-col gap-4">
          {formError ? (
            <InlineNotice tone="danger" title="内容源没有创建成功">
              {formError}
            </InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="名称" htmlFor="source-name" required>
              <Input id="source-name" value={sName} onChange={(e) => setSName(e.target.value)} maxLength={120} placeholder="例如：每日一句" autoFocus data-autofocus />
            </Field>
            <Field label="类型" htmlFor="source-kind" hint={sKind === 'quote' ? '手动维护的短句与语录。' : '需填写可公开访问的订阅地址。'}>
              <Select id="source-kind" value={sKind} onChange={(e) => setSKind(e.target.value as 'quote' | 'rss' | 'atom')}>
                <option value="quote">语录（手动维护）</option>
                <option value="rss">RSS 订阅</option>
                <option value="atom">Atom 订阅</option>
              </Select>
            </Field>
          </div>
          {sKind === 'quote' ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="text-[12px] font-medium text-muted">初始语录（最多 50 条，至少 1 条）</p>
                <Button variant="ghost" size="sm" onClick={() => setQuotes((p) => [...p, { title: '', body: '' }])} disabled={quotes.length >= 50}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  再加一条
                </Button>
              </div>
              <div className="flex max-h-[300px] flex-col gap-2 overflow-y-auto pr-1 scroll-slim">
                {quotes.map((q, i) => (
                  <div key={i} className="rounded-[18px] bg-canvas p-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] text-quiet">第 {i + 1} 条</p>
                      {quotes.length > 1 ? (
                        <button type="button" onClick={() => setQuotes((p) => p.filter((_, idx) => idx !== i))} className="rounded-full p-1 text-quiet transition-colors hover:bg-chip hover:text-danger" aria-label={`删除第 ${i + 1} 条语录`}>
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    <Input aria-label={`第 ${i + 1} 条语录标题`} value={q.title} onChange={(e) => setQuotes((p) => p.map((x, idx) => (idx === i ? { ...x, title: e.target.value } : x)))} maxLength={200} placeholder="标题 / 出处（可选）" className="mt-1.5 h-9 text-[12px]" />
                    <Textarea aria-label={`第 ${i + 1} 条语录正文`} value={q.body} onChange={(e) => setQuotes((p) => p.map((x, idx) => (idx === i ? { ...x, body: e.target.value } : x)))} maxLength={2000} rows={2} placeholder="正文（必填，最多 2000 字）" className="mt-1.5 text-[12px]" />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <Field label="订阅地址" htmlFor="source-url" hint="必须是以 http(s):// 开头的公网地址；内网、回环地址会被安全策略拒绝。" required>
              <Input id="source-url" value={sUrl} onChange={(e) => setSUrl(e.target.value)} placeholder="https://example.com/feed.xml" inputMode="url" />
            </Field>
          )}
          <InlineNotice tone="info">创建后可在列表中点击「刷新」抓取 RSS / Atom 条目；语录内容源可以随时追加语录。</InlineNotice>
        </form>
      </Modal>

      {/* add quote modal */}
      <Modal
        open={!!quoteSource}
        onClose={() => setQuoteSource(null)}
        title={`向「${quoteSource?.name || ''}」添加语录`}
        description="新语录会立即进入该内容源，并可用于内容轮换模板。"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setQuoteSource(null)} disabled={qSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="quote-form" loading={qSaving}>
              添加语录
            </Button>
          </>
        }
      >
        <form id="quote-form" onSubmit={addQuote} className="flex flex-col gap-4">
          {qError ? (
            <InlineNotice tone="danger" title="语录没有添加成功">
              {qError}
            </InlineNotice>
          ) : null}
          <Field label="标题 / 出处（可选）" htmlFor="quote-title">
            <Input id="quote-title" value={qTitle} onChange={(e) => setQTitle(e.target.value)} maxLength={200} placeholder="例如：汪曾祺《人间草木》" />
          </Field>
          <Field label="正文" htmlFor="quote-body" hint={`最多 2000 字，当前 ${qBody.length} / 2000。`} required>
            <Textarea id="quote-body" value={qBody} onChange={(e) => setQBody(e.target.value)} maxLength={2000} rows={3} placeholder="写下想留在相框上的一句话…" autoFocus data-autofocus />
          </Field>
        </form>
      </Modal>
    </div>
  )
}

/* ====================================================================== PAGE */

export default function AccountPage() {
  useDocumentTitle('账户与设置')
  const { user } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const raw = searchParams.get('tab')
  const tab: AccountTab = raw === 'dates' || raw === 'developer' || raw === 'sources' ? raw : 'profile'
  const setTab = (next: AccountTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'profile') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  const tabs: Array<{ id: AccountTab; label: string; icon: typeof UserRound }> = [
    { id: 'profile', label: '个人资料', icon: UserRound },
    { id: 'dates', label: '纪念日', icon: CalendarHeart },
    { id: 'developer', label: '开发者', icon: KeyRound },
    { id: 'sources', label: '内容源', icon: BookOpen },
  ]

  return (
    <div className="flex flex-col gap-5 md:gap-6">
      <PageHeader
        eyebrow="账户与偏好"
        title="账户与设置"
        subtitle={`${user?.display_name || '你'}，在这里管理个人资料、登录密码、存储配额、纪念日、API 令牌、Webhook 与内容源。`}
        icon={Settings}
      />
      <Tabs items={tabs} value={tab} onChange={setTab} ariaLabel="账户与设置分区" />
      {tab === 'profile' ? <ProfileTab /> : null}
      {tab === 'dates' ? <DatesTab /> : null}
      {tab === 'developer' ? <DeveloperTab /> : null}
      {tab === 'sources' ? <SourcesTab /> : null}
    </div>
  )
}
