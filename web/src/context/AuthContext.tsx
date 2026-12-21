import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api, ApiError, setCsrfToken, setUnauthorizedHandler } from '../lib/api'
import type { AuthResponse, MeResponse, QuotaState, User } from '../lib/types'

interface AuthContextValue {
  user: User | null
  quota: QuotaState | null
  csrfToken: string | null
  /** True until the initial `/auth/me` bootstrap settles. */
  booting: boolean
  login: (email: string, password: string) => Promise<User>
  register: (payload: { email: string; password: string; display_name: string; invite_code?: string }) => Promise<User>
  setup: (payload: { setup_token: string; email: string; password: string; display_name: string }) => Promise<User>
  logout: () => Promise<void>
  refreshMe: () => Promise<MeResponse | null>
  setQuota: (quota: QuotaState | null) => void
  setUser: (user: User | null) => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

function safeNext(raw: string | null): string {
  if (!raw) return '/'
  try {
    const decoded = decodeURIComponent(raw)
    if (decoded.startsWith('/') && !decoded.startsWith('//')) return decoded
  } catch {
    // ignore malformed next
  }
  return '/'
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<User | null>(null)
  const [quota, setQuota] = useState<QuotaState | null>(null)
  const [csrfToken, setCsrfState] = useState<string | null>(null)
  const [booting, setBooting] = useState(true)
  const navigate = useNavigate()
  const location = useLocation()
  const locationRef = useRef(location)
  const userRef = useRef<User | null>(null)

  useEffect(() => {
    locationRef.current = location
  }, [location])

  useEffect(() => {
    userRef.current = user
  }, [user])

  const applyCsrf = useCallback((token: string | null | undefined) => {
    setCsrfToken(token || null)
    setCsrfState(token || null)
  }, [])

  const clearSession = useCallback(() => {
    setUserState(null)
    setQuota(null)
    applyCsrf(null)
  }, [applyCsrf])

  const refreshMe = useCallback(async (): Promise<MeResponse | null> => {
    try {
      const me = await api.get<MeResponse>('/auth/me', { skipAuthRedirect: true })
      setUserState(me.user)
      setQuota(me.quota)
      applyCsrf(me.csrf_token)
      return me
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        clearSession()
        return null
      }
      // Network error / server unavailable: keep whatever state we have and surface via pages.
      return null
    }
  }, [applyCsrf, clearSession])

  useEffect(() => {
    let alive = true
    refreshMe().finally(() => {
      if (alive) setBooting(false)
    })
    return () => {
      alive = false
    }
  }, [refreshMe])

  // Single global 401 handler: clear session and send the user to /login?next=…
  useEffect(() => {
    setUnauthorizedHandler(() => {
      const { pathname, search } = locationRef.current
      if (pathname === '/login' || pathname === '/setup' || pathname === '/register') return
      clearSession()
      if (userRef.current) {
        const next = encodeURIComponent(pathname + search)
        navigate(`/login?next=${next}`, { replace: true })
      }
    })
    return () => setUnauthorizedHandler(null)
  }, [clearSession, navigate])

  const finishAuth = useCallback(
    async (res: AuthResponse): Promise<User> => {
      setUserState(res.user)
      applyCsrf(res.csrf_token)
      // `/auth/login` and `/auth/setup` don't include quota — fetch it with `/auth/me`.
      const me = await refreshMe()
      return me?.user || res.user
    },
    [applyCsrf, refreshMe],
  )

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await api.post<AuthResponse>('/auth/login', { email, password }, { skipAuthRedirect: true })
      return finishAuth(res)
    },
    [finishAuth],
  )

  const register = useCallback(
    async (payload: { email: string; password: string; display_name: string; invite_code?: string }) => {
      const res = await api.post<AuthResponse>('/auth/register', payload, { skipAuthRedirect: true })
      return finishAuth(res)
    },
    [finishAuth],
  )

  const setup = useCallback(
    async (payload: { setup_token: string; email: string; password: string; display_name: string }) => {
      const res = await api.post<AuthResponse>('/auth/setup', payload, { skipAuthRedirect: true })
      return finishAuth(res)
    },
    [finishAuth],
  )

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout', {}, { skipAuthRedirect: true })
    } catch {
      // Even if the session already expired, clear local state.
    }
    clearSession()
    navigate('/login', { replace: true })
  }, [clearSession, navigate])

  const setUser = useCallback((next: User | null) => setUserState(next), [])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      quota,
      csrfToken,
      booting,
      login,
      register,
      setup,
      logout,
      refreshMe,
      setQuota,
      setUser,
    }),
    [user, quota, csrfToken, booting, login, register, setup, logout, refreshMe, setUser],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}

export { safeNext }
