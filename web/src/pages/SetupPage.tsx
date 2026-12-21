import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, ShieldCheck } from 'lucide-react'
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

export default function SetupPage() {
  useDocumentTitle('初始化管理员')
  const { user, booting, setup } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [token, setToken] = useState('')
  const [name, setName] = useState('管理员')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const statusQ = useAsync((signal) => api.get<AuthStatus>('/auth/status', { signal, skipAuthRedirect: true }), 'auth-status-setup')
  const status = statusQ.data

  useEffect(() => {
    if (!booting && user) navigate('/', { replace: true })
  }, [booting, user, navigate])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (submitting) return
    setError(null)
    if (!token.trim()) return setError('请输入初始化令牌')
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) return setError('请输入有效的邮箱地址')
    const issue = passwordIssue(password)
    if (issue) return setError(issue)
    if (password !== confirm) return setError('两次输入的密码不一致')
    setSubmitting(true)
    try {
      await setup({ setup_token: token.trim(), email: email.trim(), password, display_name: name.trim() || '管理员' })
      navigate(next, { replace: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (statusQ.loading && !status) {
    return (
      <AuthShell title="初始化实例" subtitle="检查实例状态中…">
        <PageLoader label="正在检查初始化状态…" />
      </AuthShell>
    )
  }

  if (status && !status.setup_required) {
    return (
      <AuthShell title="实例已就绪" subtitle="这个 PhotoPainter 实例已经完成了初始化。">
        <div className="flex flex-col gap-4">
          <InlineNotice tone="success" title="无需重复初始化">
            首个管理员账号已经创建。如果你忘记了密码，请在服务器端由维护者处理。
          </InlineNotice>
          <Link to="/login" className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary px-6 text-[15px] font-medium text-black">
            前往登录
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </div>
      </AuthShell>
    )
  }

  if (statusQ.error && !status) {
    return (
      <AuthShell title="初始化实例" subtitle="暂时无法读取实例状态。">
        <InlineNotice tone="danger" title="无法连接服务">
          {errorMessage(statusQ.error)}
        </InlineNotice>
        <Button variant="secondary" className="mt-4 w-full" onClick={statusQ.reload}>
          重试
        </Button>
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title="初始化你的实例"
      subtitle="创建第一个管理员账号。初始化令牌由部署者在服务端环境变量 SETUP_TOKEN 中设置，不设默认密码。"
      footer={
        <Link to="/login" className="inline-flex items-center gap-1.5 font-medium text-link hover:underline">
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          返回登录
        </Link>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        {error ? (
          <InlineNotice tone="danger" title="初始化没有完成">
            {error}
          </InlineNotice>
        ) : null}

        <Field label="初始化令牌" htmlFor="setup-token" hint="仅首次启动时需要；来自服务端 SETUP_TOKEN 环境变量。" required>
          <PasswordInput
            id="setup-token"
            name="setup_token"
            autoComplete="off"
            placeholder="粘贴一次性初始化令牌"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoFocus
            required
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="管理员称呼" htmlFor="setup-name">
            <Input id="setup-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="name" />
          </Field>
          <Field label="邮箱" htmlFor="setup-email" required>
            <Input
              id="setup-email"
              type="email"
              inputMode="email"
              autoComplete="username"
              placeholder="admin@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="密码" htmlFor="setup-password" hint="8–256 位，同时包含字母与数字" required>
            <PasswordInput
              id="setup-password"
              autoComplete="new-password"
              placeholder="设置管理员密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </Field>
          <Field label="确认密码" htmlFor="setup-confirm" required>
            <PasswordInput
              id="setup-confirm"
              autoComplete="new-password"
              placeholder="再输入一次"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
            />
          </Field>
        </div>

        <Button type="submit" variant="primary" size="lg" loading={submitting} className="mt-1 w-full">
          {submitting ? '正在创建…' : '创建管理员并进入'}
          {!submitting ? <ArrowRight className="size-4" aria-hidden="true" /> : null}
        </Button>

        <p className="flex items-center justify-center gap-1.5 text-[12px] leading-5 text-quiet">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          该账号将拥有 super_admin 权限，请妥善保管凭据
        </p>
      </form>
    </AuthShell>
  )
}
