import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { AuthShell } from '../components/AuthShell'
import { PasswordInput } from '../components/PasswordInput'
import { Button, Field, InlineNotice, Input, PageLoader } from '../components/ui'
import { safeNext, useAuth } from '../context/AuthContext'
import { api, errorMessage } from '../lib/api'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { AuthStatus } from '../lib/types'

function passwordIssue(pw: string): string | null {
  if (pw.length < 8) return '密码至少需要 8 个字符'
  if (pw.length > 256) return '密码不能超过 256 个字符'
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return '密码需同时包含字母与数字'
  return null
}

export default function RegisterPage() {
  useDocumentTitle('注册')
  const { user, booting, register } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [invite, setInvite] = useState(params.get('invite') || '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const statusQ = useAsync((signal) => api.get<AuthStatus>('/auth/status', { signal, skipAuthRedirect: true }), 'auth-status-register', { enabled: !user })
  const status = statusQ.data

  useEffect(() => {
    if (!booting && user) navigate(next, { replace: true })
  }, [booting, user, next, navigate])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (submitting) return
    setError(null)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) return setError('请输入有效的邮箱地址')
    if (status?.invite_required && !invite.trim()) return setError('请输入邀请码')
    const issue = passwordIssue(password)
    if (issue) return setError(issue)
    if (password !== confirm) return setError('两次输入的密码不一致')
    setSubmitting(true)
    try {
      await register({ email: email.trim(), password, display_name: name.trim() || '新用户', invite_code: invite.trim() || undefined })
      navigate(next, { replace: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (statusQ.loading && !status) {
    return (
      <AuthShell title="创建账号" subtitle="读取注册设置中…">
        <PageLoader label="正在读取注册设置…" />
      </AuthShell>
    )
  }

  const closed = status?.registration_mode === 'closed'

  return (
    <AuthShell
      title="创建账号"
      subtitle="加入这个自托管的 PhotoPainter 实例，开始整理你的相框时光。"
      footer={
        <Link to="/login" className="inline-flex items-center gap-1.5 font-medium text-link hover:underline">
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          已有账号，去登录
        </Link>
      }
    >
      {status?.setup_required ? (
        <InlineNotice tone="warn" title="实例尚未初始化">
          请先创建第一个管理员账号。
          <Link to="/setup" className="ml-1 font-medium underline">
            前往初始化
          </Link>
        </InlineNotice>
      ) : closed ? (
        <InlineNotice tone="info" title="当前仅限管理员邀请注册">
          注册已关闭。请联系实例管理员，或使用收到的协作邀请链接。
        </InlineNotice>
      ) : (
        <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
          {error ? (
            <InlineNotice tone="danger" title="注册没有完成">
              {error}
            </InlineNotice>
          ) : null}

          <Field label="称呼" htmlFor="reg-name">
            <Input id="reg-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="怎么称呼你？" autoComplete="name" />
          </Field>
          <Field label="邮箱" htmlFor="reg-email" required>
            <Input
              id="reg-email"
              type="email"
              inputMode="email"
              autoComplete="username"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </Field>

          {status?.invite_required ? (
            <Field label="邀请码" htmlFor="reg-invite" hint="向管理员索取；每个邀请码有使用次数与有效期。" required>
              <Input id="reg-invite" value={invite} onChange={(e) => setInvite(e.target.value)} placeholder="粘贴邀请码" autoComplete="off" required />
            </Field>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="密码" htmlFor="reg-password" hint="8–256 位，同时包含字母与数字" required>
              <PasswordInput
                id="reg-password"
                autoComplete="new-password"
                placeholder="设置密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <Field label="确认密码" htmlFor="reg-confirm" required>
              <PasswordInput
                id="reg-confirm"
                autoComplete="new-password"
                placeholder="再输入一次"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
              />
            </Field>
          </div>

          <Button type="submit" variant="primary" size="lg" loading={submitting} className="mt-1 w-full">
            {submitting ? '正在创建…' : '创建账号'}
            {!submitting ? <ArrowRight className="size-4" aria-hidden="true" /> : null}
          </Button>
        </form>
      )}
    </AuthShell>
  )
}
