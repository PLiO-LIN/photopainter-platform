import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowRight, KeyRound } from 'lucide-react'
import { AuthShell } from '../components/AuthShell'
import { PasswordInput } from '../components/PasswordInput'
import { Button, Field, InlineNotice, Input } from '../components/ui'
import { safeNext, useAuth } from '../context/AuthContext'
import { api, errorMessage } from '../lib/api'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { AuthStatus } from '../lib/types'

export default function LoginPage() {
  useDocumentTitle('登录')
  const { user, booting, login } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const nextRaw = params.get('next')
  const next = safeNext(nextRaw)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const statusQ = useAsync((signal) => api.get<AuthStatus>('/auth/status', { signal, skipAuthRedirect: true }), 'auth-status', { enabled: !user })
  const status = statusQ.data

  useEffect(() => {
    if (!booting && user) navigate(next, { replace: true })
  }, [booting, user, next, navigate])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (submitting) return
    setError(null)
    if (!email.trim() || !password) {
      setError('请输入邮箱和密码')
      return
    }
    setSubmitting(true)
    try {
      await login(email.trim(), password)
      navigate(next, { replace: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthShell
      title="欢迎回来"
      subtitle="登录后管理你的照片、相册与相框。"
      footer={
        <>
          还没有账号？
          {status && status.registration_mode !== 'closed' ? (
            <Link to={`/register${nextRaw ? `?next=${encodeURIComponent(next)}` : ''}`} className="font-medium text-link hover:underline">
              创建一个
            </Link>
          ) : (
            <span>请联系管理员获取邀请</span>
          )}
        </>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        {status?.setup_required ? (
          <InlineNotice
            tone="warn"
            title="系统尚未初始化"
            action={
              <Link to="/setup" className="inline-flex h-9 items-center gap-1 rounded-full bg-white px-3 text-[13px] font-medium text-ink shadow-soft">
                去初始化
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            }
          >
            这是首次启动的实例，请先用一次性初始化令牌创建管理员账号。
          </InlineNotice>
        ) : null}

        {error ? (
          <InlineNotice tone="danger" title="登录没有成功">
            {error}
          </InlineNotice>
        ) : null}

        <Field label="邮箱" htmlFor="login-email">
          <Input
            id="login-email"
            name="email"
            type="email"
            autoComplete="username"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoFocus
            required
          />
        </Field>

        <Field label="密码" htmlFor="login-password">
          <PasswordInput
            id="login-password"
            name="password"
            autoComplete="current-password"
            placeholder="输入密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>

        <Button type="submit" variant="primary" size="lg" loading={submitting} className="mt-1 w-full">
          {submitting ? '正在登录…' : '登录'}
          {!submitting ? <ArrowRight className="size-4" aria-hidden="true" /> : null}
        </Button>

        <p className="flex items-center justify-center gap-1.5 text-[12px] leading-5 text-quiet">
          <KeyRound className="size-3.5" aria-hidden="true" />
          会话保存在 HttpOnly Cookie 中，写操作受 CSRF 令牌保护
        </p>
      </form>
    </AuthShell>
  )
}
