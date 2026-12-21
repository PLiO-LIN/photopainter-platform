import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowRight, CheckCircle2, Frame as FrameIcon, KeyRound, Link2, QrCode, ScanLine, ShieldCheck, Smartphone, UserPlus, Wifi } from 'lucide-react'
import { Badge, Button, Field, InlineNotice, Input, PageHeader } from '../components/ui'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage, isApiError } from '../lib/api'
import { fmtCountdown, fmtDateTime, timeAgo } from '../lib/format'
import { useDocumentTitle } from '../lib/hooks'
import type { ClaimAcceptResult, ClaimResolveResult, InvitationAcceptResult } from '../lib/types'

const ROLE_LABEL: Record<string, string> = {
  owner: '所有者',
  manager: '管理员',
  sender: '投送者',
  viewer: '只读成员',
}

const nowMs = (): number => Date.now()

export default function PairPage() {
  useDocumentTitle('配对新相框')
  const navigate = useNavigate()
  const toast = useToast()
  const { user } = useAuth()
  const [searchParams] = useSearchParams()
  const tokenParam = searchParams.get('token') || searchParams.get('claim_token') || ''
  const initialCode = /^\d{6}$/.test(searchParams.get('code') || '') ? (searchParams.get('code') as string) : ''
  const inviteToken = searchParams.get('invite') || ''

  const [code, setCode] = useState(initialCode)
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState<string | null>(null)
  const [resolved, setResolved] = useState<ClaimResolveResult | null>(null)
  const [deviceName, setDeviceName] = useState('我的相框')
  const [accepting, setAccepting] = useState(false)
  const [acceptError, setAcceptError] = useState<string | null>(null)
  const [accepted, setAccepted] = useState<ClaimAcceptResult | null>(null)
  const [now, setNow] = useState(() => nowMs())

  const [inviteAccepting, setInviteAccepting] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [inviteResult, setInviteResult] = useState<InvitationAcceptResult | null>(null)

  // Auto-resolve QR links (`?token=` / `?claim_token=`) and 6-digit `?code=` links.
  useEffect(() => {
    if (accepted) return
    if (!tokenParam && !initialCode) return
    let alive = true
    setResolving(true)
    setResolveError(null)
    const body = tokenParam ? { claim_token: tokenParam } : { code: initialCode }
    api
      .post<ClaimResolveResult>('/device-claims/resolve', body)
      .then((res) => {
        if (alive) setResolved(res)
      })
      .catch((err) => {
        if (alive) setResolveError(errorMessage(err))
      })
      .finally(() => {
        if (alive) setResolving(false)
      })
    return () => {
      alive = false
    }
  }, [tokenParam, initialCode, accepted])

  useEffect(() => {
    if (!resolved || accepted) return
    const timer = window.setInterval(() => setNow(nowMs()), 30000)
    return () => window.clearInterval(timer)
  }, [resolved, accepted])

  async function submitCode(e: FormEvent) {
    e.preventDefault()
    if (resolving) return
    const value = code.trim()
    if (!/^\d{6}$/.test(value)) {
      setResolveError('请输入相框屏幕上显示的 6 位数字配对码。')
      return
    }
    setResolving(true)
    setResolveError(null)
    setResolved(null)
    setAcceptError(null)
    try {
      const res = await api.post<ClaimResolveResult>('/device-claims/resolve', { code: value })
      setResolved(res)
    } catch (err) {
      setResolveError(errorMessage(err))
    } finally {
      setResolving(false)
    }
  }

  function resetClaim() {
    setResolved(null)
    setResolveError(null)
    setAcceptError(null)
    setCode('')
    if (tokenParam || initialCode) navigate('/pair', { replace: true })
  }

  async function acceptClaim(e: FormEvent) {
    e.preventDefault()
    if (accepting || !resolved) return
    const name = deviceName.trim()
    if (!name) {
      setAcceptError('请给相框起一个名字，例如「客厅的相框」。')
      return
    }
    if (name.length > 80) {
      setAcceptError('设备名称最多 80 个字符。')
      return
    }
    setAccepting(true)
    setAcceptError(null)
    try {
      const res = await api.post<ClaimAcceptResult>(`/device-claims/${resolved.enrollment_id}/accept`, { device_name: name })
      setAccepted(res)
      toast.success('相框已认领', '等相框下一次同步后会完成绑定，届时就可以投送照片了。')
    } catch (err) {
      const status = isApiError(err) ? err.status : 0
      if (status === 410) {
        setAcceptError(`${errorMessage(err)}（配对码已失效，请让相框重新生成配对码。）`)
        setResolved(null)
      } else {
        setAcceptError(errorMessage(err))
      }
    } finally {
      setAccepting(false)
    }
  }

  async function acceptInvite() {
    if (inviteAccepting || !inviteToken) return
    setInviteAccepting(true)
    setInviteError(null)
    try {
      const res = await api.post<InvitationAcceptResult>('/device-invitations/accept', { token: inviteToken })
      setInviteResult(res)
      toast.success('已接受邀请', `你现在是「${res.device_name}」的${ROLE_LABEL[res.role] || res.role}。`)
    } catch (err) {
      setInviteError(errorMessage(err))
    } finally {
      setInviteAccepting(false)
    }
  }

  const remaining = resolved ? new Date(resolved.expires_at).getTime() - now : 0
  const expired = !!resolved && remaining <= 0

  return (
    <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-5 md:gap-6">
      <PageHeader
        eyebrow="PAIR A FRAME"
        title="把一台新相框带回家"
        subtitle="用相框屏幕上的 6 位配对码或二维码完成认领。认领后相框会在下一次同步时归入你的账号，你就可以投送照片、语音和提醒了。"
        icon={QrCode}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(280px,0.65fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          {/* invitation */}
          {inviteToken ? (
            <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
              <div className="flex items-start gap-3">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/50 text-ink">
                  <UserPlus className="size-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h2 className="text-[19px] leading-7 font-[430] text-ink">有人邀请你一起照看一台相框</h2>
                  <p className="mt-1 text-[13px] leading-5 text-muted text-pretty">
                    接受邀请后，你会成为这台相框的协作者，权限由邀请人指定。你现在登录的账号是 <span className="font-medium text-ink">{user?.email}</span>，请确认这是收到邀请的邮箱。
                  </p>
                </div>
              </div>

              {inviteResult ? (
                <div className="mt-4 rounded-[22px] bg-success-soft/70 p-4">
                  <p className="flex items-center gap-2 text-[14px] font-medium text-success">
                    <CheckCircle2 className="size-4.5" aria-hidden="true" />
                    已加入「{inviteResult.device_name}」
                  </p>
                  <p className="mt-1 text-[12px] leading-5 text-success/85">
                    你的角色是 {ROLE_LABEL[inviteResult.role] || inviteResult.role}。可以打开设备页查看状态{inviteResult.role === 'viewer' ? '（只读）' : '，并按角色使用投送或管理功能'}。
                  </p>
                  <Link to={`/devices/${inviteResult.device_id}`} className="mt-3 inline-flex h-10 items-center gap-1.5 rounded-full bg-ink px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90">
                    打开设备
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                </div>
              ) : (
                <>
                  {inviteError ? (
                    <div className="mt-4">
                      <InlineNotice tone="danger" title="邀请没有接受成功">
                        {inviteError}
                        <span className="mt-1 block text-[12px] opacity-80">如果提示邀请已过期或已被使用，请让设备所有者重新邀请；如果提示账号不匹配，请用收到邀请的邮箱登录。</span>
                      </InlineNotice>
                    </div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <Button variant="primary" onClick={() => void acceptInvite()} loading={inviteAccepting}>
                      <UserPlus className="size-4" aria-hidden="true" />
                      {inviteAccepting ? '正在接受邀请…' : '接受邀请'}
                    </Button>
                    <Link to="/devices" className="inline-flex h-11 items-center rounded-full px-4 text-[13px] font-medium text-muted transition-colors hover:bg-chip hover:text-ink">
                      暂不接受，去设备列表
                    </Link>
                  </div>
                  <p className="mt-3 text-[11px] leading-4 text-quiet">邀请链接只能使用一次，并可能设置了有效期；接受后，所有者可以在设备的「共享与相册」里调整你的角色或移除你。</p>
                </>
              )}
            </section>
          ) : null}

          {/* claim */}
          <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
            {accepted ? (
              <div className="py-4 text-center">
                <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-success-soft text-success">
                  <CheckCircle2 className="size-8" strokeWidth={1.5} aria-hidden="true" />
                </span>
                <h2 className="mt-4 text-[24px] leading-8 font-[400] text-ink">「{accepted.device_name}」已认领</h2>
                <p className="mx-auto mt-2 max-w-[46ch] text-[13px] leading-6 text-muted text-pretty">
                  {accepted.message || '设备将在下一次同步后完成绑定。'}{' '}
                  相框通常会按刷新计划（电池模式约每 6 小时，USB 模式约每小时）自动联网同步；也可以回到设备页试试「立即同步」，但睡眠中的相框不会收到实时门铃。
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                  <Badge tone={accepted.status === 'pending' ? 'warn' : 'success'} dot>
                    {accepted.status === 'pending' ? '等待相框首次同步' : '已激活'}
                  </Badge>
                  {accepted.already_claimed ? <Badge tone="sky">之前已认领过</Badge> : null}
                </div>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <Link to={`/devices/${accepted.device_id}`} className="inline-flex h-11 items-center gap-1.5 rounded-full bg-ink px-5 text-[14px] font-medium text-white transition-opacity hover:opacity-90">
                    打开设备
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                  <Link to="/devices" className="inline-flex h-11 items-center rounded-full bg-chip px-5 text-[14px] font-medium text-ink transition-colors hover:bg-chip-strong">
                    全部设备
                  </Link>
                </div>
              </div>
            ) : resolved ? (
              <div>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/50 text-ink">
                      <FrameIcon className="size-5" aria-hidden="true" />
                    </span>
                    <div>
                      <h2 className="text-[19px] leading-7 font-[430] text-ink">找到了这台相框</h2>
                      <p className="mt-0.5 text-[13px] leading-5 text-muted">请核对型号与硬件 ID 是否和相框屏幕或机身标签一致，然后给它起个名字。</p>
                    </div>
                  </div>
                  <Badge tone={expired ? 'danger' : 'sky'} dot>
                    {expired ? '配对码已过期' : `配对码 ${fmtCountdown(resolved.expires_at)}后过期`}
                  </Badge>
                </div>

                <dl className="mt-4 grid gap-x-5 gap-y-3 rounded-[22px] bg-canvas p-4 text-[13px] sm:grid-cols-2">
                  <div>
                    <dt className="text-[11px] text-quiet">型号</dt>
                    <dd className="mt-0.5 text-ink">{resolved.device_summary.model || 'PhotoPainter'}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-quiet">固件版本</dt>
                    <dd className="mt-0.5 text-ink">{resolved.device_summary.firmware_version || '尚未上报'}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] text-quiet">硬件 ID</dt>
                    <dd className="mt-0.5 font-mono text-[12px] break-all text-ink">{resolved.device_summary.hardware_id}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-quiet">配对码过期时间</dt>
                    <dd className="mt-0.5 text-ink">{fmtDateTime(resolved.expires_at)}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-quiet">认领状态</dt>
                    <dd className="mt-0.5 text-ink">{resolved.already_claimed ? '你之前已经认领过，继续即可' : '等待确认认领'}</dd>
                  </div>
                </dl>

                {expired ? (
                  <div className="mt-4">
                    <InlineNotice tone="warn" title="这个配对码已经过期">
                      请在相框上重新生成配对码（通常是长按按键进入配网/配对模式），然后用新的 6 位码再试一次。
                    </InlineNotice>
                  </div>
                ) : null}

                {acceptError ? (
                  <div className="mt-4">
                    <InlineNotice tone="danger" title="认领没有完成">
                      {acceptError}
                    </InlineNotice>
                  </div>
                ) : null}

                <form onSubmit={acceptClaim} className="mt-4 flex flex-col gap-3">
                  <Field label="给相框起个名字" htmlFor="pair-device-name" hint="1–80 个字符。之后可以在设备详情页重命名；会显示在首页、分享页和提醒里。">
                    <Input id="pair-device-name" value={deviceName} onChange={(e) => setDeviceName(e.target.value)} maxLength={80} placeholder="例如：客厅的相框" autoComplete="off" disabled={accepting || expired} />
                  </Field>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" type="submit" loading={accepting} disabled={expired}>
                      <ShieldCheck className="size-4" aria-hidden="true" />
                      {accepting ? '正在认领…' : resolved.already_claimed ? '继续并打开设备' : '确认认领这台相框'}
                    </Button>
                    <Button variant="secondary" type="button" onClick={resetClaim} disabled={accepting}>
                      不是这台，重新输入
                    </Button>
                  </div>
                  <p className="text-[11px] leading-4 text-quiet">认领只代表把设备登记到你的账号；相框还需要在下一次联网同步时上报回执，状态才会从「待激活」变为「已激活」。</p>
                </form>
              </div>
            ) : (
              <div>
                <div className="flex items-start gap-3">
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/50 text-ink">
                    <KeyRound className="size-5" aria-hidden="true" />
                  </span>
                  <div>
                    <h2 className="text-[19px] leading-7 font-[430] text-ink">输入相框上的 6 位配对码</h2>
                    <p className="mt-0.5 text-[13px] leading-5 text-muted">相框首次开机或进入「配网 / 配对模式」后，屏幕上会显示一个 6 位数字配对码，以及一个可扫码的二维码。配对码有时效，过期后重新生成即可。</p>
                  </div>
                </div>

                {resolveError ? (
                  <div className="mt-4">
                    <InlineNotice tone="danger" title="没有找到可配对的相框">
                      {resolveError}
                      <span className="mt-1 block text-[12px] opacity-80">请确认配对码没有输错、相框仍然开机，并且配对码没有过期或被别人认领。</span>
                    </InlineNotice>
                  </div>
                ) : null}

                <form onSubmit={submitCode} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
                  <Field label="6 位配对码" htmlFor="pair-code" className="flex-1" hint="只输入数字；扫码链接会自动填入。">
                    <Input
                      id="pair-code"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="例如 123456"
                      maxLength={6}
                      className="tabular h-12 text-center text-[22px] tracking-[0.35em] placeholder:text-[15px] placeholder:tracking-normal"
                      disabled={resolving}
                    />
                  </Field>
                  <Button variant="primary" type="submit" size="lg" loading={resolving} disabled={code.length !== 6} className="shrink-0">
                    <ScanLine className="size-4.5" aria-hidden="true" />
                    {resolving ? '正在查找相框…' : '查找相框'}
                  </Button>
                </form>

                {resolving ? (
                  <p className="mt-3 flex items-center gap-2 text-[12px] text-quiet" role="status">
                    <span className="size-3 animate-spin rounded-full border-2 border-primary border-t-transparent" aria-hidden="true" />
                    正在通过安全通道查找配对中的相框，请稍候…
                  </p>
                ) : null}
              </div>
            )}
          </section>
        </div>

        {/* side help */}
        <aside className="flex min-w-0 flex-col gap-4">
          <section className="rounded-card-lg bg-surface p-5 shadow-soft">
            <h2 className="text-[15px] leading-6 font-[450] text-ink">配对前请准备</h2>
            <ol className="mt-3 flex flex-col gap-3.5">
              {[
                { icon: Wifi, title: '让相框连上 Wi-Fi', text: '首次开机或长按按键进入配网模式，按屏幕提示连接家里的 2.4 GHz Wi-Fi。' },
                { icon: Smartphone, title: '打开配对码或扫码', text: '屏幕会显示 6 位数字配对码和二维码；用手机相机扫码会直接打开本页并自动识别。' },
                { icon: ShieldCheck, title: '确认并命名', text: '核对型号与硬件 ID，确认认领。一台相框只能属于一个账号，若提示已绑定，请先在原账号解绑。' },
                { icon: Link2, title: '等待首次同步', text: '认领后相框会在下一次唤醒同步时完成绑定。睡眠中的设备不会立即联网，这是正常的省电行为。' },
              ].map((s, i) => (
                <li key={s.title} className="flex gap-3">
                  <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-canvas text-ink">
                    <s.icon className="size-4" strokeWidth={1.7} aria-hidden="true" />
                    <span className="absolute -top-1 -left-1 flex size-4.5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-black">{i + 1}</span>
                  </span>
                  <div>
                    <p className="text-[13px] font-medium text-ink">{s.title}</p>
                    <p className="mt-0.5 text-[12px] leading-5 text-muted">{s.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>

          <section className="rounded-[26px] bg-canvas p-5">
            <h2 className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              <QrCode className="size-4 text-icon" aria-hidden="true" />
              已经绑定过了？
            </h2>
            <p className="mt-1.5 text-[12px] leading-5 text-muted">如果相框之前属于其他账号，需要原账号所有者在设备详情页底部点击「解绑这台设备」，之后才能重新配对。解绑会清空分享链接与设备级令牌。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link to="/devices" className="inline-flex h-9 items-center gap-1 rounded-full bg-surface px-3.5 text-[12px] font-medium text-ink shadow-soft transition-colors hover:bg-chip">
                查看我的设备
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
              <Link to="/account" className="inline-flex h-9 items-center rounded-full px-3 text-[12px] text-muted transition-colors hover:text-ink">
                账户与设置
              </Link>
            </div>
          </section>

          {user ? (
            <p className="px-2 text-[11px] leading-4 text-quiet">
              当前账号：{user.email}
              {user.last_login_at ? ` · 上次登录 ${timeAgo(user.last_login_at)}` : ''}。配对记录会写入审计日志，仅账号本人与管理员可见。
            </p>
          ) : null}

        </aside>
      </div>
    </div>
  )
}
