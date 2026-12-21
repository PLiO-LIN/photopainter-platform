/** Small presentation helpers shared across pages. */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

export function fmtBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—'
  const n = Number(bytes)
  if (n < 0) return '不限'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  const rounded = v >= 100 ? Math.round(v) : Number(v.toFixed(digits))
  return `${rounded} ${units[i]}`
}

export function fmtNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—'
  return new Intl.NumberFormat('zh-CN').format(Number(n))
}

function toDate(iso: string | number | Date | null | undefined): Date | null {
  if (!iso) return null
  const d = iso instanceof Date ? iso : new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

export function fmtDateTime(iso: string | null | undefined, opts?: { seconds?: boolean; timeZone?: string }): string {
  const d = toDate(iso)
  if (!d) return '—'
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(opts?.seconds ? { second: '2-digit' as const } : {}),
      hour12: false,
      ...(opts?.timeZone ? { timeZone: opts.timeZone } : {}),
    }).format(d)
  } catch {
    return d.toLocaleString('zh-CN')
  }
}

export function fmtDate(iso: string | null | undefined, opts?: { timeZone?: string }): string {
  const d = toDate(iso)
  if (!d) return '—'
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(opts?.timeZone ? { timeZone: opts.timeZone } : {}),
    }).format(d)
  } catch {
    return d.toLocaleDateString('zh-CN')
  }
}

export function fmtTime(iso: string | null | undefined): string {
  const d = toDate(iso)
  if (!d) return '—'
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(d)
}

export function timeAgo(iso: string | null | undefined): string {
  const d = toDate(iso)
  if (!d) return '—'
  const diff = Date.now() - d.getTime()
  const future = diff < 0
  const sec = Math.abs(diff) / 1000
  if (sec < 45) return future ? '即将' : '刚刚'
  if (sec < 3600) return future ? `${Math.max(1, Math.round(sec / 60))} 分钟后` : `${Math.max(1, Math.round(sec / 60))} 分钟前`
  if (sec < 86400) return future ? `${Math.round(sec / 3600)} 小时后` : `${Math.round(sec / 3600)} 小时前`
  if (sec < 86400 * 30) return future ? `${Math.round(sec / 86400)} 天后` : `${Math.round(sec / 86400)} 天前`
  return fmtDate(iso)
}

export function fmtCountdown(iso: string | null | undefined): string {
  const d = toDate(iso)
  if (!d) return '—'
  const diff = d.getTime() - Date.now()
  if (diff <= 0) return '已到期'
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return '不到 1 分钟'
  if (mins < 60) return `${mins} 分钟`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  if (hours < 24) return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`
  const days = Math.floor(hours / 24)
  return `${days} 天 ${hours % 24} 小时`
}

export function fmtDuration(ms: number | null | undefined): string {
  if (!ms && ms !== 0) return '0:00'
  const total = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function greetingWord(date = new Date()): string {
  const h = date.getHours()
  if (h < 5) return '夜深了'
  if (h < 11) return '早上好'
  if (h < 13) return '中午好'
  if (h < 18) return '下午好'
  return '晚上好'
}

export function longDate(date = new Date()): string {
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()]
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${weekday}`
}

/** `<input type="datetime-local">` value from an ISO instant (local time). */
export function toLocalInput(iso: string | null | undefined): string {
  const d = toDate(iso)
  if (!d) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function fromLocalInput(value: string): string | null {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

export function isoDateOnly(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function humanizeCode(code: string | null | undefined): string {
  if (!code) return ''
  return code
    .toLowerCase()
    .split('_')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
}

export function initials(name: string | null | undefined): string {
  const s = (name || '').trim()
  if (!s) return 'P'
  if (/^[\u4e00-\u9fff]/.test(s)) return s.slice(-2)
  return s
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('')
}

export function truncate(s: string | null | undefined, max = 60): string {
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export function pct(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  return `${Number(value).toFixed(digits)}%`
}

export function parseTags(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，\n]/)) {
    const t = part.trim().slice(0, 40)
    if (t && !seen.has(t)) {
      seen.add(t)
      out.push(t)
    }
  }
  return out.slice(0, 20)
}
