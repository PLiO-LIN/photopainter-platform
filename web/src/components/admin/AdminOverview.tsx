import { Activity, AlertTriangle, CheckCircle2, Database, HardDrive, RefreshCw, Server, ShieldAlert, Users } from 'lucide-react'
import { Badge, Button, ErrorState, InlineNotice, SectionHeader, StatTile } from '../ui'
import { api, errorMessage } from '../../lib/api'
import { cx, fmtBytes, fmtDateTime, fmtNumber, timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/hooks'

interface AdminUsage {
  users: { total: number; active: number; disabled: number; admins: number }
  devices: { total: number; online: number; active: number; pending: number; disabled: number; unbound: number }
  media: { assets: number; images: number; audio: number; total_bytes: number }
  storage: {
    used_bytes: number
    reserved_bytes: number
    by_category: Record<string, number>
    accounted_bytes: number
    soft_limit_bytes: number
    safety_margin_bytes: number
    quota_users: number
    unlimited_users: number
    over_80_percent: number
  }
  jobs: { queued: number; running: number; failed: number; recent: Array<{ id: string; kind: string; status: string; created_at: string }> }
  alerts_open: number
  generated_at: string
}
interface AdminHealth {
  service: string
  version: string
  env: string
  db: string
  redis: string
  disk: { total_bytes: number; used_bytes: number; free_bytes: number; percent_used: number }
  memory: { total_kb: number | null; available_kb: number | null }
  tls: { configured?: boolean; readable?: boolean; days_remaining?: number | null; not_after?: string }
  active_rollouts: number
  open_alerts: number
  time: string
  notes?: string[]
}

const CATEGORY_LABEL: Record<string, string> = {
  image: '照片原图',
  original: '原始照片',
  preview: '预览图',
  thumb: '缩略图',
  thumbnail: '缩略图',
  frame: '相框画面',
  voice: '语音',
  tts: '合成语音',
  ai: 'AI 生成',
  ota: '固件',
  avatar: '头像',
  other: '其他',
}

const JOB_LABEL: Record<string, string> = { queued: '排队中', running: '运行中', failed: '失败', succeeded: '已完成', completed: '已完成', cancelled: '已取消' }

function healthBadge(value: string): 'success' | 'danger' | 'warn' {
  return value === 'ok' ? 'success' : value === 'degraded' ? 'warn' : 'danger'
}

export function AdminOverview({ onNavigate }: { onNavigate: (tab: 'users' | 'audit' | 'integrations' | 'firmware' | 'settings') => void }) {
  const usageQ = useAsync((signal) => api.get<AdminUsage>('/admin/usage', { signal }), 'admin-usage')
  const healthQ = useAsync((signal) => api.get<AdminHealth>('/admin/system/health', { signal }), 'admin-health')
  const u = usageQ.data
  const h = healthQ.data
  const loading = (usageQ.loading && !u) || (healthQ.loading && !h)

  function refresh() {
    usageQ.reload()
    healthQ.reload()
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton h-[106px] rounded-card" />
          ))}
        </div>
        <div className="skeleton h-[260px] rounded-card-lg" />
      </div>
    )
  }

  if ((usageQ.error && !u) || (healthQ.error && !h)) {
    return (
      <div className="rounded-card-lg bg-surface p-5 shadow-soft">
        <ErrorState
          error={usageQ.error || healthQ.error}
          onRetry={refresh}
          title="管理总览没有加载出来"
        />
        <p className="mt-2 text-center text-[12px] text-quiet">管理接口仅对已登录的超级管理员会话开放。</p>
      </div>
    )
  }

  const categoryEntries = Object.entries(u?.storage.by_category || {}).filter(([, v]) => v > 0)
  const maxCat = Math.max(1, ...categoryEntries.map(([, v]) => v))

  return (
    <div className="flex flex-col gap-4">
      {(usageQ.error || healthQ.error) && (u || h) ? (
        <InlineNotice tone="warn" title="部分总览数据刷新失败">{errorMessage(usageQ.error || healthQ.error)}</InlineNotice>
      ) : null}

      {u ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            <StatTile label="用户" value={fmtNumber(u.users.total)} sub={`启用 ${u.users.active} · 停用 ${u.users.disabled} · 管理员 ${u.users.admins}`} icon={Users} />
            <StatTile label="设备" value={fmtNumber(u.devices.total)} sub={`在线 ${u.devices.online} · 待激活 ${u.devices.pending} · 已解绑 ${u.devices.unbound}`} icon={Activity} />
            <StatTile label="媒体素材" value={fmtNumber(u.media.assets)} sub={`图片 ${u.media.images} · 音频 ${u.media.audio}`} icon={Database} />
            <StatTile label="存储用量" value={fmtBytes(u.storage.used_bytes)} sub={`软上限 ${fmtBytes(u.storage.soft_limit_bytes)} · 安全余量 ${fmtBytes(u.storage.safety_margin_bytes)}`} icon={HardDrive} />
            <StatTile label="未处理告警" value={String(u.alerts_open)} sub={u.alerts_open > 0 ? '需要管理员关注或手动恢复' : '当前没有未处理告警'} icon={AlertTriangle} />
            <StatTile label="生成任务" value={`${u.jobs.queued + u.jobs.running}`} sub={`排队 ${u.jobs.queued} · 运行 ${u.jobs.running} · 近期失败 ${u.jobs.failed}`} icon={ShieldAlert} />
            <StatTile label="配额接近上限" value={`${u.storage.over_80_percent}`} sub={`已用超 80% 的用户 · 共 ${u.storage.quota_users} 位有配额记录，${u.storage.unlimited_users} 位不限量`} icon={Users} />
            <StatTile label="上传处理中预留" value={fmtBytes(u.storage.reserved_bytes)} sub={`已计入存储合计 ${fmtBytes(u.storage.accounted_bytes)}`} icon={Database} />
          </div>

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(300px,0.9fr)] xl:items-start">
            <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
              <SectionHeader
                title="存储构成"
                subtitle={`统计于 ${fmtDateTime(u.generated_at)}。按存储对象类别汇总，不含预留中的上传。`}
                action={
                  <Button variant="ghost" size="sm" onClick={refresh} loading={(usageQ.loading || healthQ.loading) && !!(u || h)}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    刷新
                  </Button>
                }
              />
              {categoryEntries.length === 0 ? (
                <p className="mt-4 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] text-muted">还没有存储对象。</p>
              ) : (
                <div className="mt-4 flex flex-col gap-3">
                  {categoryEntries
                    .sort((a, b) => b[1] - a[1])
                    .map(([k, v]) => (
                      <div key={k}>
                        <div className="flex items-baseline justify-between gap-3 text-[12px]">
                          <span className="text-ink">{CATEGORY_LABEL[k] || k}</span>
                          <span className="tabular text-quiet">
                            {fmtBytes(v)} · {u.storage.used_bytes > 0 ? `${((v / u.storage.used_bytes) * 100).toFixed(1)}%` : '0%'}
                          </span>
                        </div>
                        <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-chip">
                          <div className="h-full rounded-full bg-primary-deep/70" style={{ width: `${Math.max(3, (v / maxCat) * 100)}%` }} />
                        </div>
                      </div>
                    ))}
                </div>
              )}
              <div className="mt-4 rounded-[20px] bg-canvas p-3.5">
                <p className="text-[12px] leading-5 text-muted">
                  软上限 {fmtBytes(u.storage.soft_limit_bytes)}，安全余量 {fmtBytes(u.storage.safety_margin_bytes)}。上传时会在软上限之外再预留安全余量，避免磁盘被写满。当前磁盘占用率见下方「系统健康」。
                </p>
              </div>
            </section>

            <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
              <SectionHeader title="最近生成任务" subtitle="最近 10 条 AI 生成任务（所有用户）。" action={<Button variant="ghost" size="sm" onClick={() => onNavigate('integrations')}>集成配置 →</Button>} />
              {u.jobs.recent.length === 0 ? (
                <p className="mt-3 rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] text-muted">还没有生成任务。</p>
              ) : (
                <div className="mt-3 flex flex-col gap-1.5">
                  {u.jobs.recent.map((j) => (
                    <div key={j.id} className="flex items-center justify-between gap-3 rounded-[16px] bg-canvas px-3 py-2">
                      <div className="min-w-0">
                        <p className="text-[12px] text-ink">
                          {j.kind === 'card' ? '图文卡片' : j.kind === 'image' ? '图片' : j.kind} <span className="font-mono text-[10px] text-quiet">{j.id.slice(0, 8)}</span>
                        </p>
                        <p className="text-[10px] text-quiet">{timeAgo(j.created_at)}</p>
                      </div>
                      <Badge tone={j.status === 'failed' ? 'danger' : j.status === 'succeeded' || j.status === 'completed' ? 'success' : j.status === 'running' ? 'warn' : 'sky'}>{JOB_LABEL[j.status] || j.status}</Badge>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </>
      ) : null}

      {h ? (
        <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
          <SectionHeader
            title={
              <span className="flex items-center gap-2">
                <Server className="size-4.5 text-icon" aria-hidden="true" />
                系统健康
              </span>
            }
            subtitle={`${h.service} · 版本 ${h.version} · 环境 ${h.env} · 服务端时间 ${fmtDateTime(h.time)}`}
          />
          <div className="mt-4 grid gap-2.5 md:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">数据库</p>
              <p className="mt-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
                <Badge tone={healthBadge(h.db)} dot>
                  {h.db}
                </Badge>
              </p>
              <p className="mt-1 text-[11px] text-quiet">API 进程可访问性探测</p>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">Redis</p>
              <p className="mt-1">
                <Badge tone={healthBadge(h.redis)} dot>
                  {h.redis}
                </Badge>
              </p>
              <p className="mt-1 text-[11px] text-quiet">缓存、事件总线与限流</p>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">磁盘</p>
              <p className={cx('mt-1 tabular text-[14px] font-medium', h.disk.percent_used >= 90 ? 'text-danger' : h.disk.percent_used >= 80 ? 'text-warn' : 'text-ink')}>{h.disk.percent_used}% 已用</p>
              <p className="mt-1 text-[11px] text-quiet">剩余 {fmtBytes(h.disk.free_bytes)} / 共 {fmtBytes(h.disk.total_bytes)}</p>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">TLS 证书</p>
              <p className="mt-1 text-[14px] font-medium text-ink">
                {h.tls?.readable && typeof h.tls.days_remaining === 'number' ? `剩余 ${h.tls.days_remaining} 天` : h.tls?.configured ? '已配置，暂时无法读取' : '未配置证书信息'}
              </p>
              <p className="mt-1 text-[11px] text-quiet">{h.tls?.not_after ? `到期 ${fmtDateTime(h.tls.not_after)}` : '来自平台健康检查'}</p>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">内存</p>
              <p className="mt-1 text-[14px] font-medium text-ink">{h.memory.total_kb ? `${fmtBytes(h.memory.total_kb * 1024)} 总内存` : '未上报'}</p>
              <p className="mt-1 text-[11px] text-quiet">{h.memory.available_kb ? `可用 ${fmtBytes(h.memory.available_kb * 1024)}` : '容器内 /proc/meminfo 不可用'}</p>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">进行中的固件灰度</p>
              <p className="mt-1 text-[14px] font-medium text-ink">{h.active_rollouts} 个</p>
              <button type="button" onClick={() => onNavigate('firmware')} className="mt-1 text-[11px] text-link hover:underline">去固件 OTA 查看 →</button>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">未处理设备告警</p>
              <p className="mt-1 text-[14px] font-medium text-ink">{h.open_alerts} 条</p>
              <button type="button" onClick={() => onNavigate('audit')} className="mt-1 text-[11px] text-link hover:underline">去告警与审计查看 →</button>
            </div>
            <div className="rounded-[22px] bg-canvas p-3.5">
              <p className="text-[11px] text-quiet">服务状态</p>
              <p className="mt-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
                <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
                可访问
              </p>
              <button type="button" onClick={() => onNavigate('settings')} className="mt-1 text-[11px] text-link hover:underline">查看系统设置 →</button>
            </div>
          </div>
          {h.notes && h.notes.length > 0 ? (
            <ul className="mt-3 flex list-disc flex-col gap-1 pl-5 text-[11px] leading-4 text-quiet">
              {h.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
