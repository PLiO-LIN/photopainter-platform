import { useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, RefreshCw, ScrollText, Search } from 'lucide-react'
import { Badge, Button, ErrorState, Field, Input, SectionHeader, Select } from '../ui'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { fmtDateTime, fmtNumber, timeAgo } from '../../lib/format'
import { useAsync, useDebounced } from '../../lib/hooks'

interface AdminAlert {
  id: string
  device_id: string
  kind: string
  severity: string
  title: string
  message: string
  status: string
  details: Record<string, unknown>
  created_at: string
  resolved_at: string | null
}
interface AuditItem {
  id: string
  actor_user_id: string | null
  actor_type: string | null
  actor_id: string | null
  action: string
  resource_type: string
  resource_id: string | null
  details: Record<string, unknown>
  ip: string | null
  created_at: string
}

const SEVERITY_TONE: Record<string, 'danger' | 'warn' | 'sky' | 'neutral'> = {
  critical: 'danger',
  high: 'danger',
  error: 'danger',
  warning: 'warn',
  warn: 'warn',
  medium: 'warn',
  info: 'sky',
  low: 'sky',
}
const SEVERITY_LABEL: Record<string, string> = { critical: '严重', high: '高', error: '错误', warning: '警告', warn: '警告', medium: '中', info: '提示', low: '低' }
const RESOURCE_OPTIONS = [
  { value: '', label: '全部资源类型' },
  { value: 'user', label: 'user · 用户' },
  { value: 'media', label: 'media · 媒体' },
  { value: 'album', label: 'album · 相册' },
  { value: 'device', label: 'device · 设备' },
  { value: 'device_command', label: 'device_command · 设备命令' },
  { value: 'device_enrollment', label: 'device_enrollment · 设备配对' },
  { value: 'device_alert', label: 'device_alert · 设备告警' },
  { value: 'invite_code', label: 'invite_code · 邀请码' },
  { value: 'api_token', label: 'api_token · API 令牌' },
  { value: 'webhook_endpoint', label: 'webhook_endpoint · Webhook' },
  { value: 'integration_config', label: 'integration_config · 集成' },
  { value: 'firmware_release', label: 'firmware_release · 固件' },
  { value: 'firmware_rollout', label: 'firmware_rollout · 灰度' },
  { value: 'system_setting', label: 'system_setting · 系统设置' },
  { value: 'content_source', label: 'content_source · 内容源' },
  { value: 'special_date', label: 'special_date · 纪念日' },
]

export function AdminAudit() {
  const toast = useToast()
  const confirm = useConfirm()

  // alerts
  const [alertStatus, setAlertStatus] = useState('open')
  const alertsQ = useAsync(
    (signal) => api.get<{ items: AdminAlert[]; total: number }>('/admin/alerts', { signal, query: { status: alertStatus || undefined, limit: 200 } }),
    `admin-alerts-${alertStatus}`,
  )
  const alerts = useMemo(() => alertsQ.data?.items ?? [], [alertsQ.data])
  const [resolvingId, setResolvingId] = useState<string | null>(null)

  async function resolveAlert(a: AdminAlert) {
    if (resolvingId) return
    const ok = await confirm({
      title: `将告警「${a.title}」标记为已解决？`,
      message: '手动标记为已解决只是结束这条告警，不会改变设备当前状态。若问题仍然存在，下一次设备同步可能会再次产生新告警。',
      confirmLabel: '标记为已解决',
    })
    if (!ok) return
    setResolvingId(a.id)
    try {
      await api.post<AdminAlert>(`/admin/alerts/${a.id}/resolve`)
      toast.success('告警已标记为已解决')
      alertsQ.reload()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    } finally {
      setResolvingId(null)
    }
  }

  // audits
  const [action, setAction] = useState('')
  const [actor, setActor] = useState('')
  const [resourceType, setResourceType] = useState('')
  const [offset, setOffset] = useState(0)
  const limit = 50
  const dAction = useDebounced(action, 350)
  const dActor = useDebounced(actor, 350)
  const auditsQ = useAsync(
    (signal) =>
      api.get<{ items: AuditItem[]; total: number; limit: number; offset: number }>('/admin/audits', {
        signal,
        query: { action: dAction.trim() || undefined, actor_user_id: dActor.trim() || undefined, resource_type: resourceType || undefined, limit, offset },
      }),
    `admin-audits-${dAction}-${dActor}-${resourceType}-${offset}`,
  )
  const audits = useMemo(() => auditsQ.data?.items ?? [], [auditsQ.data])
  const total = auditsQ.data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / limit))
  const page = Math.floor(offset / limit) + 1

  return (
    <div className="flex flex-col gap-4">
      {/* alerts */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <AlertTriangle className="size-4.5 text-icon" aria-hidden="true" />
              设备告警
            </span>
          }
          subtitle="低电量、离线超时、同步失败、配置应用失败等由平台生成的设备告警。设备恢复正常时通常会自动关闭；也可以在这里手动标记为已解决（仅结束告警，不改变设备状态）。"
          action={
            <Button variant="ghost" size="sm" onClick={alertsQ.reload} loading={alertsQ.loading && !!alertsQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-quiet">筛选</span>
          {[
            { value: 'open', label: '未处理' },
            { value: 'resolved', label: '已解决' },
            { value: '', label: '全部' },
          ].map((opt) => (
            <button
              key={opt.value || 'all'}
              type="button"
              onClick={() => setAlertStatus(opt.value)}
              aria-pressed={alertStatus === opt.value}
              className={`rounded-full px-3.5 py-1.5 text-[12px] font-medium transition-colors ${alertStatus === opt.value ? 'bg-ink text-white' : 'bg-chip text-muted hover:text-ink'}`}
            >
              {opt.label}
            </button>
          ))}
          <span className="ml-auto text-[12px] text-quiet">共 {fmtNumber(alertsQ.data?.total ?? alerts.length)} 条</span>
        </div>
        {alertsQ.loading && !alertsQ.data ? (
          <div className="mt-3 flex flex-col gap-2">
            <div className="skeleton h-20 rounded-[20px]" />
            <div className="skeleton h-20 rounded-[20px]" />
          </div>
        ) : alertsQ.error && !alertsQ.data ? (
          <div className="mt-3">
            <ErrorState compact error={alertsQ.error} onRetry={alertsQ.reload} title="告警列表没有加载出来" />
          </div>
        ) : alerts.length === 0 ? (
          <div className="mt-3 flex items-center gap-2.5 rounded-[20px] bg-canvas px-4 py-5 text-[13px] text-muted">
            <CheckCircle2 className="size-4.5 text-success" aria-hidden="true" />
            {alertStatus === 'open' ? '当前没有未处理的告警。' : alertStatus === 'resolved' ? '还没有已解决的告警。' : '还没有任何告警记录。'}
          </div>
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            {alerts.map((a) => (
              <div key={a.id} className="rounded-[22px] bg-canvas px-3.5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={SEVERITY_TONE[a.severity] || 'neutral'} dot>
                    {SEVERITY_LABEL[a.severity] || a.severity}
                  </Badge>
                  <p className="min-w-0 flex-1 text-[13px] font-medium text-ink">{a.title}</p>
                  <Badge tone={a.status === 'open' ? 'danger' : 'success'}>{a.status === 'open' ? '未处理' : a.status === 'resolved' ? '已解决' : a.status}</Badge>
                  {a.status === 'open' ? (
                    <Button variant="secondary" size="sm" onClick={() => void resolveAlert(a)} loading={resolvingId === a.id}>
                      标记已解决
                    </Button>
                  ) : null}
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-muted">{a.message}</p>
                <p className="mt-1 text-[11px] leading-4 text-quiet">
                  发生于 {fmtDateTime(a.created_at)}（{timeAgo(a.created_at)}）· 类型 {a.kind} · 设备 <span className="font-mono">{a.device_id.slice(0, 12)}</span>
                  {a.resolved_at ? ` · 解决于 ${fmtDateTime(a.resolved_at)}` : ''}
                </p>
                {Object.keys(a.details || {}).length > 0 ? (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-[11px] text-link">查看详情</summary>
                    <pre className="scroll-slim mt-1.5 overflow-auto rounded-[14px] bg-surface p-2.5 font-mono text-[10px] leading-4 text-muted">{JSON.stringify(a.details, null, 2)}</pre>
                  </details>
                ) : null}
              </div>
            ))}
          </div>
        )}
        {alertsQ.error && alertsQ.data ? <p className="mt-2 text-[12px] text-warn">刷新告警失败：{errorMessage(alertsQ.error)}</p> : null}
      </section>

      {/* audits */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <ScrollText className="size-4.5 text-icon" aria-hidden="true" />
              审计日志
            </span>
          }
          subtitle="记录登录、设备认领、投送、配置变更、成员与密钥管理、固件发布等敏感操作。支持按动作前缀、操作者用户 ID 与资源类型筛选；时间倒序。"
          action={
            <Button variant="ghost" size="sm" onClick={auditsQ.reload} loading={auditsQ.loading && !!auditsQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="动作前缀" htmlFor="audit-action" hint="例如 device.、admin.user.、auth.">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
              <Input
                id="audit-action"
                value={action}
                onChange={(e) => {
                  setAction(e.target.value)
                  setOffset(0)
                }}
                placeholder="action 前缀"
                className="pl-10"
              />
            </div>
          </Field>
          <Field label="资源类型" htmlFor="audit-resource">
            <Select
              id="audit-resource"
              value={resourceType}
              onChange={(e) => {
                setResourceType(e.target.value)
                setOffset(0)
              }}
            >
              {RESOURCE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="操作者用户 ID" htmlFor="audit-actor" hint="完整用户 UUID；留空表示全部。">
            <Input
              id="audit-actor"
              value={actor}
              onChange={(e) => {
                setActor(e.target.value)
                setOffset(0)
              }}
              placeholder="actor_user_id"
              className="font-mono text-[12px]"
            />
          </Field>
          <div className="flex items-end">
            <div className="flex h-11 w-full items-center justify-between rounded-full bg-canvas px-4 text-[12px] text-quiet">
              <span>共 {fmtNumber(total)} 条</span>
              <span>
                第 {page} / {pages} 页
              </span>
            </div>
          </div>
        </div>

        {auditsQ.loading && !auditsQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="skeleton h-12 rounded-[16px]" />
            ))}
          </div>
        ) : auditsQ.error && !auditsQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={auditsQ.error} onRetry={auditsQ.reload} title="审计日志没有加载出来" />
          </div>
        ) : audits.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">{dAction || dActor || resourceType ? '没有符合筛选条件的审计记录。' : '还没有审计记录。'}</p>
        ) : (
          <>
            <div className="scroll-slim mt-4 overflow-x-auto rounded-[22px] bg-canvas">
              <table className="w-full min-w-[980px] border-collapse text-left text-[12px]">
                <thead>
                  <tr className="text-[11px] text-quiet">
                    <th scope="col" className="px-4 py-3 font-normal">时间</th>
                    <th scope="col" className="px-3 py-3 font-normal">动作</th>
                    <th scope="col" className="px-3 py-3 font-normal">操作者</th>
                    <th scope="col" className="px-3 py-3 font-normal">资源</th>
                    <th scope="col" className="px-3 py-3 font-normal">IP</th>
                    <th scope="col" className="px-4 py-3 font-normal">详情</th>
                  </tr>
                </thead>
                <tbody>
                  {audits.map((a) => {
                    const details = a.details || {}
                    const detailKeys = Object.keys(details)
                    return (
                      <tr key={a.id} className="border-t border-[#eeeae5] align-top">
                        <td className="px-4 py-2.5 whitespace-nowrap text-muted">
                          <span className="block text-ink">{fmtDateTime(a.created_at)}</span>
                          <span className="block text-[10px] text-quiet">{timeAgo(a.created_at)}</span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="font-mono text-[11px] font-medium break-all text-ink">{a.action}</span>
                        </td>
                        <td className="px-3 py-2.5">
                          {a.actor_user_id ? (
                            <span className="block font-mono text-[10px] break-all text-muted">{a.actor_user_id}</span>
                          ) : (
                            <span className="text-quiet">—</span>
                          )}
                          <span className="mt-0.5 block text-[10px] text-quiet">
                            {a.actor_type || 'user'}
                            {a.actor_id ? ` · ${a.actor_id.slice(0, 10)}` : ''}
                          </span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="text-muted">{a.resource_type}</span>
                          {a.resource_id ? <span className="mt-0.5 block font-mono text-[10px] break-all text-quiet">{a.resource_id}</span> : null}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] whitespace-nowrap text-muted">{a.ip || '—'}</td>
                        <td className="max-w-[320px] px-4 py-2.5">
                          {detailKeys.length === 0 ? (
                            <span className="text-quiet">—</span>
                          ) : (
                            <details>
                              <summary className="cursor-pointer text-[11px] text-link">
                                {detailKeys.slice(0, 3).map((k) => `${k}=${shortValue(details[k])}`).join(' · ')}
                                {detailKeys.length > 3 ? ` … +${detailKeys.length - 3}` : ''}
                              </summary>
                              <pre className="scroll-slim mt-1.5 max-h-[240px] overflow-auto rounded-[14px] bg-surface p-2.5 font-mono text-[10px] leading-4 whitespace-pre-wrap text-muted">{JSON.stringify(details, null, 2)}</pre>
                            </details>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-quiet">
                当前显示 {offset + 1}–{Math.min(offset + audits.length, total)} 条，共 {fmtNumber(total)} 条。
              </p>
              <div className="flex items-center gap-1.5">
                <Button variant="secondary" size="sm" onClick={() => setOffset(Math.max(0, offset - limit))} disabled={offset === 0 || auditsQ.loading}>
                  <ChevronLeft className="size-3.5" aria-hidden="true" />
                  上一页
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setOffset(offset + limit)} disabled={offset + limit >= total || auditsQ.loading}>
                  下一页
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </>
        )}
        {auditsQ.error && auditsQ.data ? <p className="mt-2 text-[12px] text-warn">刷新审计日志失败：{errorMessage(auditsQ.error)}</p> : null}
      </section>
    </div>
  )
}

function shortValue(v: unknown): string {
  if (v === null || v === undefined) return '—'
  let s: string
  if (typeof v === 'string') s = v
  else if (typeof v === 'number' || typeof v === 'boolean') s = String(v)
  else {
    try {
      s = JSON.stringify(v)
    } catch {
      s = '…'
    }
  }
  return s.length > 28 ? `${s.slice(0, 28)}…` : s
}
