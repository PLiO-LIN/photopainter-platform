/**
 * Thin fetch wrapper for the PhotoPainter API.
 *
 * - same-origin `/api/v1/...` requests with `credentials: 'include'` (HttpOnly session cookie)
 * - `X-CSRF-Token` on every mutating request
 * - uniform error envelope `{error:{code,message,details}}` → ApiError
 * - 401 → a single registered handler redirects to `/login?next=...`
 */

export const API_BASE = String(import.meta.env.VITE_API_BASE || '').replace(/\/+$/, '')

export class ApiError extends Error {
  status: number
  code: string
  details?: unknown
  retryAfterMs?: number

  constructor(status: number, code: string, message: string, details?: unknown, retryAfterMs?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.retryAfterMs = retryAfterMs
  }
}

let csrfToken: string | null = null
let unauthorizedHandler: (() => void) | null = null

export function setCsrfToken(token: string | null | undefined): void {
  csrfToken = token || null
}

export function getCsrfToken(): string | null {
  return csrfToken
}

/** AuthProvider registers this; it redirects to /login?next=<current location>. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error) {
    if (err.name === 'AbortError') return '请求已取消'
    return err.message || '网络请求失败'
  }
  return '发生未知错误'
}

/** Resolve an API-provided relative URL (e.g. `/api/v1/media/x/thumbnail`) for the browser. */
export function appUrl(path: string | null | undefined): string {
  if (!path) return ''
  if (/^(https?:)?\/\//i.test(path) || path.startsWith('data:') || path.startsWith('blob:')) return path
  if (!API_BASE) return path
  return `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`
}

type QueryValue = string | number | boolean | null | undefined

export function buildQuery(query?: Record<string, QueryValue>): string {
  if (!query) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export interface ApiOptions {
  method?: string
  body?: unknown
  rawBody?: BodyInit
  headers?: HeadersInit
  query?: Record<string, QueryValue>
  signal?: AbortSignal
  /** Do not trigger the global 401 → /login redirect (used by auth bootstrap, login, public pages). */
  skipAuthRedirect?: boolean
  /** Do not set Content-Type (e.g. FormData). */
  keepContentType?: boolean
}

function isAuthPath(path: string): boolean {
  return path.startsWith('/auth/')
}

function isPublicPath(path: string): boolean {
  return path.startsWith('/public/')
}

export async function apiFetch<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { method = 'GET', body, rawBody, headers, query, signal, skipAuthRedirect, keepContentType } = options
  const upper = method.toUpperCase()
  const url = appUrl(`/api/v1${path}`) + buildQuery(query)
  const h = new Headers(headers)

  if (!keepContentType && body !== undefined && !h.has('Content-Type')) {
    h.set('Content-Type', 'application/json')
  }
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(upper)
  if (mutating && csrfToken && !h.has('X-CSRF-Token')) {
    h.set('X-CSRF-Token', csrfToken)
  }
  h.set('Accept', h.get('Accept') || 'application/json')

  let payload: BodyInit | undefined
  if (rawBody !== undefined) payload = rawBody
  else if (body !== undefined) payload = JSON.stringify(body)

  let res: Response
  try {
    res = await fetch(url, {
      method: upper,
      credentials: 'include',
      headers: h,
      body: payload,
      signal,
      cache: 'no-store',
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    throw new ApiError(0, 'NETWORK_ERROR', '无法连接到服务，请检查网络后重试')
  }

  const contentType = res.headers.get('Content-Type') || ''
  const isJson = contentType.includes('application/json') || contentType.includes('+json')
  let parsed: unknown = null
  if (res.status !== 204) {
    if (isJson) {
      try {
        parsed = await res.json()
      } catch {
        parsed = null
      }
    } else {
      try {
        parsed = await res.text()
      } catch {
        parsed = null
      }
    }
  }

  if (res.ok) return parsed as T

  const envelope = (parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).error : null) as
    | { code?: string; message?: string; details?: unknown; retry_after_ms?: number }
    | null
  const code = envelope?.code || `HTTP_${res.status}`
  let message = envelope?.message || ''
  if (!message) {
    if (res.status === 401) message = '登录状态已失效，请重新登录'
    else if (res.status === 403) message = '没有权限执行此操作'
    else if (res.status === 404) message = '请求的资源不存在'
    else if (res.status === 409) message = '操作发生冲突，请刷新后重试'
    else if (res.status === 413) message = '文件过大，超出限制'
    else if (res.status === 429) message = '操作过于频繁，请稍后再试'
    else if (res.status >= 500) message = '服务暂时不可用，请稍后重试'
    else message = `请求失败（${res.status}）`
  }
  if (res.status >= 500 && envelope?.message) {
    // Keep the server's message if it is Chinese and useful, otherwise fall back above.
    if (/^Internal|^Request failed/i.test(envelope.message)) message = '服务暂时不可用，请稍后重试'
  }
  const err = new ApiError(res.status, code, message, envelope?.details, envelope?.retry_after_ms)

  if (res.status === 401 && !skipAuthRedirect && !isAuthPath(path) && !isPublicPath(path)) {
    unauthorizedHandler?.()
  }
  throw err
}

export const api = {
  get<T = unknown>(path: string, options: Omit<ApiOptions, 'method' | 'body' | 'rawBody'> = {}) {
    return apiFetch<T>(path, { ...options, method: 'GET' })
  },
  post<T = unknown>(path: string, body?: unknown, options: Omit<ApiOptions, 'method' | 'body'> = {}) {
    return apiFetch<T>(path, { ...options, method: 'POST', body: body ?? {} })
  },
  put<T = unknown>(path: string, body?: unknown, options: Omit<ApiOptions, 'method' | 'body'> = {}) {
    return apiFetch<T>(path, { ...options, method: 'PUT', body: body ?? {} })
  },
  patch<T = unknown>(path: string, body?: unknown, options: Omit<ApiOptions, 'method' | 'body'> = {}) {
    return apiFetch<T>(path, { ...options, method: 'PATCH', body: body ?? {} })
  },
  delete<T = unknown>(path: string, options: Omit<ApiOptions, 'method' | 'body' | 'rawBody'> = {}) {
    return apiFetch<T>(path, { ...options, method: 'DELETE' })
  },
}

/**
 * Multipart upload (media, voice, firmware, materials). Uses fetch with FormData so the
 * browser sets the boundary; CSRF header is still attached.
 */
export async function apiUpload<T = unknown>(
  path: string,
  form: FormData,
  options: { method?: 'POST' | 'PUT'; signal?: AbortSignal; skipAuthRedirect?: boolean } = {},
): Promise<T> {
  const h = new Headers()
  if (csrfToken) h.set('X-CSRF-Token', csrfToken)
  h.set('Accept', 'application/json')
  let res: Response
  try {
    res = await fetch(appUrl(`/api/v1${path}`), {
      method: options.method || 'POST',
      credentials: 'include',
      headers: h,
      body: form,
      signal: options.signal,
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    throw new ApiError(0, 'NETWORK_ERROR', '无法连接到服务，请检查网络后重试')
  }
  let parsed: unknown = null
  const ct = res.headers.get('Content-Type') || ''
  if (ct.includes('json')) {
    try {
      parsed = await res.json()
    } catch {
      parsed = null
    }
  } else {
    try {
      parsed = await res.text()
    } catch {
      parsed = null
    }
  }
  if (res.ok) return parsed as T
  const envelope = (parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).error : null) as
    | { code?: string; message?: string; details?: unknown; retry_after_ms?: number }
    | null
  const message =
    envelope?.message ||
    (res.status === 413 ? '文件过大，超出限制' : res.status === 429 ? '操作过于频繁，请稍后再试' : res.status >= 500 ? '服务暂时不可用，请稍后重试' : `上传失败（${res.status}）`)
  if (res.status === 401 && !options.skipAuthRedirect && !path.startsWith('/public/')) unauthorizedHandler?.()
  throw new ApiError(res.status, envelope?.code || `HTTP_${res.status}`, message, envelope?.details, envelope?.retry_after_ms)
}

/** Build FormData from a plain object, skipping null/undefined. */
export function formData(fields: Record<string, string | number | boolean | Blob | null | undefined>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) {
    if (v === null || v === undefined) continue
    if (v instanceof Blob) fd.append(k, v)
    else fd.append(k, String(v))
  }
  return fd
}
