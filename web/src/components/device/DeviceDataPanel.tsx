import { useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BatteryCharging,
  CheckCircle2,
  Droplets,
  History,
  RefreshCw,
  ScrollText,
  Signal,
  Thermometer,
  Wifi,
} from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, InlineNotice, SectionHeader, Select, StatTile } from '../ui'
import { api, errorMessage } from '../../lib/api'
import { fmtBytes, fmtDateTime, fmtTime, timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { DeviceAlert, DeviceStateResponse, PlayHistoryItem, SyncLogItem, TelemetrySample } from '../../lib/types'

interface TelemetryResponse {
  samples: TelemetrySample[]
  hourly: Array<{ hour_start: string; sample_count: number; aggregates: Record<string, unknown> }>
}

type MetricKey = 'battery_percent' | 'temperature_c' | 'wifi_rssi'

function makeSeries(samples: TelemetrySample[], key: MetricKey): Array<{ t: string; v: number }> {
  const out: Array<{ t: string; v: number }> = []
  for (const s of samples) {
    const v = s[key]
    if (typeof v === 'number' && Number.isFinite(v)) out.push({ t: s.recorded_at || s.received_at || '', v })
  }
  return out
}

function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d} 天 ${h} 小时`
  if (h > 0) return `${h} 小时 ${m} 分`
  return `${m} 分钟`
}

function MetricChart({
  title,
  unit,
  points,
  color,
  hint,
}: {
  title: string
  unit: string
  points: Array<{ t: string; v: number }>
  color: string
  hint: string
}) {
  if (points.length === 0) {
    return (
      <div className="rounded-[22px] bg-canvas p-4">
        <p className="text-[13px] font-medium text-ink">{title}</p>
        <p className="mt-6 mb-4 text-center text-[12px] text-quiet">这段时间没有采样数据</p>
      </div>
    )
  }
  const vals = points.map((p) => p.v)
  const min = Math.min(...vals)
  const max = Math.max(...vals)
  const range = max - min || 1
  const W = 300
  const H = 88
  const PAD = 7
  const coords = points.map((p, i) => {
    const x = points.length === 1 ? W / 2 : PAD + (i * (W - PAD * 2)) / (points.length - 1)
    const y = H - PAD - ((p.v - min) / range) * (H - PAD * 2)
    return [Number(x.toFixed(2)), Number(y.toFixed(2))] as const
  })
  const polyline = coords.map(([x, y]) => `${x},${y}`).join(' ')
  const last = points[points.length - 1]
  const lastCoord = coords[coords.length - 1]
  const latest = Number.isInteger(last.v) ? String(last.v) : last.v.toFixed(1)
  const decimals = unit === '°C' || unit === 'dBm' ? 1 : 0
  return (
    <div className="rounded-[22px] bg-canvas p-4">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-[13px] font-medium text-ink">{title}</p>
        <p className="tabular text-[16px] leading-6 font-[430] text-ink">
          {latest}
          <span className="ml-0.5 text-[11px] font-normal text-quiet">{unit}</span>
        </p>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-1.5 h-[88px] w-full overflow-visible" role="img" aria-label={`${title}趋势图，${points.length} 个采样点，最低 ${min.toFixed(decimals)}${unit}，最高 ${max.toFixed(decimals)}${unit}，最新 ${latest}${unit}`} preserveAspectRatio="none">
        <line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} stroke="#e4e0db" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        <line x1={PAD} y1={PAD} x2={W - PAD} y2={PAD} stroke="#eeebe7" strokeWidth={1} strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
        {points.length > 1 ? <polyline points={polyline} fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" /> : null}
        <circle cx={lastCoord[0]} cy={lastCoord[1]} r={3.5} fill="#ffffff" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex items-center justify-between text-[11px] text-quiet">
        <span className="tabular">最低 {min.toFixed(decimals)}{unit} · 最高 {max.toFixed(decimals)}{unit}</span>
        <span>{last.t ? fmtTime(last.t) : '最新'}</span>
      </div>
      <p className="mt-1.5 text-[11px] leading-4 text-quiet">{hint}</p>
    </div>
  )
}

function durationMs(item: PlayHistoryItem): number | null {
  if (!item.ended_at) return null
  const a = new Date(item.started_at).getTime()
  const b = new Date(item.ended_at).getTime()
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.max(0, b - a)
}

function severityTone(sev: string): 'danger' | 'warn' | 'sky' | 'neutral' {
  const s = (sev || '').toLowerCase()
  if (s === 'critical' || s === 'error' || s === 'high') return 'danger'
  if (s === 'warning' || s === 'warn' || s === 'medium') return 'warn'
  if (s === 'info' || s === 'low') return 'sky'
  return 'neutral'
}
function severityLabel(sev: string): string {
  const s = (sev || '').toLowerCase()
  if (s === 'critical') return '严重'
  if (s === 'warning' || s === 'warn') return '警告'
  if (s === 'info') return '提示'
  return sev || '未知'
}

export function DeviceDataPanel({ deviceId }: { deviceId: string }) {
  const [hours, setHours] = useState(24)
  const [refreshing, setRefreshing] = useState(false)

  const telemetryQ = useAsync(
    (signal) => api.get<TelemetryResponse>(`/devices/${deviceId}/telemetry`, { signal, query: { hours, limit: 1000 } }),
    `device-telemetry-${deviceId}-${hours}`,
  )
  const stateQ = useAsync((signal) => api.get<DeviceStateResponse>(`/devices/${deviceId}/state`, { signal, query: { hours: 24 } }), `device-state-history-${deviceId}`)
  const logsQ = useAsync((signal) => api.get<{ items: SyncLogItem[] }>(`/devices/${deviceId}/logs`, { signal, query: { limit: 50 } }), `device-logs-${deviceId}`)
  const alertsQ = useAsync((signal) => api.get<{ items: DeviceAlert[] }>(`/devices/${deviceId}/alerts`, { signal }), `device-alerts-${deviceId}`)

  const samples = useMemo(() => telemetryQ.data?.samples ?? [], [telemetryQ.data])
  const history = useMemo(() => stateQ.data?.history ?? [], [stateQ.data])
  const logs = useMemo(() => logsQ.data?.items ?? [], [logsQ.data])
  const alerts = useMemo(() => alertsQ.data?.items ?? [], [alertsQ.data])

  const latest: TelemetrySample | null = samples.length > 0 ? samples[samples.length - 1] : null
  const batterySeries = useMemo(() => makeSeries(samples, 'battery_percent'), [samples])
  const tempSeries = useMemo(() => makeSeries(samples, 'temperature_c'), [samples])
  const rssiSeries = useMemo(() => makeSeries(samples, 'wifi_rssi'), [samples])
  const openAlerts = alerts.filter((a) => a.status === 'open')

  function refreshAll() {
    setRefreshing(true)
    telemetryQ.reload()
    stateQ.reload()
    logsQ.reload()
    alertsQ.reload()
    window.setTimeout(() => setRefreshing(false), 700)
  }

  function logTone(item: SyncLogItem): 'success' | 'warn' | 'danger' | 'neutral' {
    if (item.error_code || (item.http_status && item.http_status >= 400)) return 'danger'
    if (item.http_status === 204 || item.result === 'noop' || item.result === 'not_modified') return 'neutral'
    if (item.http_status && item.http_status >= 200 && item.http_status < 300) return 'success'
    return 'neutral'
  }

  return (
    <div className="flex flex-col gap-4">
      {/* telemetry */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-[18px] leading-7 font-[450] text-ink">
              <Activity className="size-4.5 text-icon" aria-hidden="true" />
              遥测与电量
            </h2>
            <p className="mt-1 max-w-[68ch] text-[13px] leading-5 text-quiet">相框在每次同步时上报的电量、温度、湿度与 Wi-Fi 信号。采样只在设备联网同步时产生，休眠期间不会有点。</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label="遥测时间范围" value={String(hours)} onChange={(e) => setHours(Number(e.target.value))} className="h-9 w-[112px] text-[12px]">
              <option value="24">最近 24 小时</option>
              <option value="72">最近 72 小时</option>
              <option value="168">最近 7 天</option>
            </Select>
            <Button variant="secondary" size="sm" onClick={refreshAll} loading={refreshing}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新数据
            </Button>
          </div>
        </div>

        {telemetryQ.loading && !telemetryQ.data ? (
          <div className="mt-4 grid grid-cols-2 gap-2.5 md:grid-cols-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="skeleton h-[86px] rounded-card" />
            ))}
          </div>
        ) : telemetryQ.error && !telemetryQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={telemetryQ.error} onRetry={telemetryQ.reload} title="遥测数据没有加载出来" />
          </div>
        ) : samples.length === 0 && !latest ? (
          <div className="mt-4">
            <EmptyState
              compact
              icon={Signal}
              title="这段时间还没有遥测样本"
              description="相框尚未上报过遥测，或所选时间范围内没有同步记录。可以切换时间范围，或让相框联网同步一次后再来看。"
            />
          </div>
        ) : (
          <>
            <div className="mt-4 grid grid-cols-2 gap-2.5 md:grid-cols-4">
              <StatTile label="电量" value={latest?.battery_percent !== null && latest?.battery_percent !== undefined ? `${latest.battery_percent}%` : '—'} sub={latest?.battery_mv ? `${latest.battery_mv} mV${latest.charging ? ' · 充电中' : ''}` : latest?.charging ? '充电中' : latest?.power_source ? `供电：${latest.power_source}` : '暂无电压数据'} icon={BatteryCharging} />
              <StatTile label="温度" value={latest?.temperature_c !== null && latest?.temperature_c !== undefined ? `${latest.temperature_c.toFixed(1)}°C` : '—'} sub="机身环境温度" icon={Thermometer} />
              <StatTile label="湿度" value={latest?.humidity_rh !== null && latest?.humidity_rh !== undefined ? `${latest.humidity_rh.toFixed(0)}%` : '—'} sub="相对湿度" icon={Droplets} />
              <StatTile label="Wi-Fi 信号" value={latest?.wifi_rssi !== null && latest?.wifi_rssi !== undefined ? `${latest.wifi_rssi} dBm` : '—'} sub="越接近 0 越强" icon={Wifi} />
              <StatTile label="可用内存" value={latest?.free_heap_bytes !== null && latest?.free_heap_bytes !== undefined ? fmtBytes(latest.free_heap_bytes) : '—'} sub="设备空闲堆" icon={Activity} />
              <StatTile label="本次运行" value={formatUptime(latest?.uptime_s)} sub={latest?.clock_estimated ? '设备时钟为估算值' : '设备已上报运行时长'} icon={History} />
              <StatTile label="最近采样" value={latest?.recorded_at ? fmtTime(latest.recorded_at) : '—'} sub={latest?.recorded_at ? timeAgo(latest.recorded_at) : ''} icon={RefreshCw} />
              <StatTile label="样本数" value={`${samples.length}`} sub={`最近 ${hours === 168 ? '7 天' : `${hours} 小时`} · 服务端最多返回 1000 条`} icon={Signal} />
            </div>
            <p className="mt-2 px-1 text-[11px] leading-4 text-quiet">
              数据来源：设备遥测上报{latest?.recorded_at ? ` · 最新样本记录于 ${fmtDateTime(latest.recorded_at)}` : ''}。{latest?.clock_estimated ? '设备时钟曾丢失，时间可能为估算值。' : ''}
            </p>

            <div className="mt-4 grid gap-3 md:grid-cols-3">
              <MetricChart title="电池电量" unit="%" color="#3b7d5c" points={batterySeries} hint="电量在充电或长期插线时会保持高位；低电量会触发提醒。" />
              <MetricChart title="机身温度" unit="°C" color="#c27a3a" points={tempSeries} hint="电子纸与电池的工作温度；持续高温会加速电池老化。" />
              <MetricChart title="Wi-Fi 信号" unit="dBm" color="#3f6c9e" points={rssiSeries} hint="−50 以内很好，−70 左右一般，低于 −80 容易掉线。" />
            </div>
          </>
        )}
        {telemetryQ.error && telemetryQ.data ? <p className="mt-3 text-[12px] text-warn">刷新遥测失败：{errorMessage(telemetryQ.error)}。当前展示上次加载的数据。</p> : null}
      </section>

      {/* play history */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <History className="size-4.5 text-icon" aria-hidden="true" />
              播放记录
            </span>
          }
          subtitle="设备屏幕实际开始与结束展示画面的记录（最多最近 30 条）。被移除协作者的内容会脱敏显示。"
          action={
            <Button variant="ghost" size="sm" onClick={stateQ.reload} loading={stateQ.loading && !!stateQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        {stateQ.loading && !stateQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="skeleton h-16 rounded-[20px]" />
            ))}
          </div>
        ) : stateQ.error && !stateQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={stateQ.error} onRetry={stateQ.reload} title="播放记录没有加载出来" />
          </div>
        ) : history.length === 0 ? (
          <p className="mt-4 rounded-[18px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">还没有播放记录。设备屏幕首次完成刷新并回执后，这里会出现第一条记录。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-1.5">
            {history.map((h) => {
              const ms = durationMs(h)
              return (
                <div key={h.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[20px] bg-canvas px-3.5 py-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-muted shadow-soft">
                    <History className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                      <span className="truncate">{h.title || (h.redacted ? '[已移除成员的内容]' : '未命名照片')}</span>
                      {h.redacted ? <Badge tone="neutral">已脱敏</Badge> : null}
                      {h.source ? <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">{h.source}</span> : null}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-4 text-quiet">
                      {fmtDateTime(h.started_at)}
                      {h.ended_at ? ` → ${fmtTime(h.ended_at)}` : ' → 至今'}
                      {ms !== null ? ` · 展示 ${formatUptime(ms / 1000)}` : ''}
                    </p>
                    {h.story ? <p className="mt-1 line-clamp-2 text-[12px] leading-5 text-muted">{h.story}</p> : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {stateQ.error && stateQ.data ? <p className="mt-3 text-[12px] text-warn">刷新播放记录失败：{errorMessage(stateQ.error)}</p> : null}
      </section>

      {/* alerts */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <AlertTriangle className="size-4.5 text-icon" aria-hidden="true" />
              设备告警
              {openAlerts.length > 0 ? <Badge tone="danger">{openAlerts.length} 条未处理</Badge> : null}
            </span>
          }
          subtitle="低电量、离线超时、同步失败等由平台生成的设备告警。告警由设备恢复或后台任务自动关闭，当前页面为只读。"
          action={
            <Button variant="ghost" size="sm" onClick={alertsQ.reload} loading={alertsQ.loading && !!alertsQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        {alertsQ.loading && !alertsQ.data ? (
          <div className="skeleton mt-4 h-20 rounded-[20px]" />
        ) : alertsQ.error && !alertsQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={alertsQ.error} onRetry={alertsQ.reload} title="告警列表没有加载出来" />
          </div>
        ) : alerts.length === 0 ? (
          <div className="mt-4 flex items-center gap-2.5 rounded-[20px] bg-canvas px-4 py-5 text-[13px] text-muted">
            <CheckCircle2 className="size-4.5 text-success" aria-hidden="true" />
            没有设备告警，一切正常。
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {alerts.map((a) => (
              <div key={a.id} className="rounded-[20px] bg-canvas px-3.5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={severityTone(a.severity)} dot>
                    {severityLabel(a.severity)}
                  </Badge>
                  <p className="min-w-0 flex-1 text-[13px] font-medium text-ink">{a.title}</p>
                  <Badge tone={a.status === 'open' ? 'danger' : 'neutral'}>{a.status === 'open' ? '未处理' : a.status === 'resolved' ? '已恢复' : a.status}</Badge>
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-muted">{a.message}</p>
                <p className="mt-1 text-[11px] text-quiet">
                  发生于 {fmtDateTime(a.created_at)}
                  {a.resolved_at ? ` · 恢复于 ${fmtDateTime(a.resolved_at)}` : ''}
                  {a.kind ? ` · 类型 ${a.kind}` : ''}
                </p>
              </div>
            ))}
          </div>
        )}
        {alertsQ.error && alertsQ.data ? <p className="mt-3 text-[12px] text-warn">刷新告警失败：{errorMessage(alertsQ.error)}</p> : null}
      </section>

      {/* sync logs */}
      <section className="rounded-card-lg bg-surface p-4 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <ScrollText className="size-4.5 text-icon" aria-hidden="true" />
              同步请求日志
              <span className="rounded-full bg-chip px-2 py-0.5 text-[11px] font-normal text-muted">{logs.length} 条</span>
            </span>
          }
          subtitle="设备每次请求同步接口的记录，用于排查为什么没有刷新、下发延迟或认证失败。最多显示最近 50 条。"
          action={
            <Button variant="ghost" size="sm" onClick={logsQ.reload} loading={logsQ.loading && !!logsQ.data}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          }
        />
        {logsQ.loading && !logsQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="skeleton h-10 rounded-[16px]" />
            ))}
          </div>
        ) : logsQ.error && !logsQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={logsQ.error} onRetry={logsQ.reload} title="同步日志没有加载出来" />
          </div>
        ) : logs.length === 0 ? (
          <EmptyState compact icon={ScrollText} title="还没有同步日志" description="设备第一次请求同步接口后，这里会记录请求时间、HTTP 状态、耗时与结果。" />
        ) : (
          <div className="scroll-slim mt-4 max-h-[420px] overflow-auto rounded-[20px] bg-canvas">
            <table className="w-full min-w-[720px] border-collapse text-left text-[12px]">
              <thead className="sticky top-0 z-10 bg-canvas/95 backdrop-blur">
                <tr className="text-[11px] text-quiet">
                  <th scope="col" className="px-3.5 py-2.5 font-normal">时间</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">结果</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">HTTP</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">耗时</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">动作 / 计划</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">错误</th>
                  <th scope="col" className="px-3.5 py-2.5 font-normal">下次同步</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id} className="border-t border-[#eeeae5] align-top text-muted">
                    <td className="px-3.5 py-2.5 whitespace-nowrap">
                      <span className="block text-ink">{fmtDateTime(l.occurred_at)}</span>
                      <span className="block text-[10px] text-quiet">{l.request_id ? l.request_id.slice(0, 10) : '—'}</span>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge tone={logTone(l)}>{l.result || (l.http_status ? String(l.http_status) : '记录')}</Badge>
                    </td>
                    <td className="tabular px-3 py-2.5 whitespace-nowrap">{l.http_status ?? '—'}</td>
                    <td className="tabular px-3 py-2.5 whitespace-nowrap">{l.latency_ms !== null && l.latency_ms !== undefined ? `${l.latency_ms} ms` : '—'}</td>
                    <td className="px-3 py-2.5">
                      <span className="block text-ink">{l.action || (l.plan_id ? '下发画面' : '同步')}</span>
                      {l.plan_id ? <span className="block font-mono text-[10px] text-quiet">{l.plan_id.slice(0, 12)}</span> : null}
                      {l.config_version !== null && l.config_version !== undefined ? <span className="block text-[10px] text-quiet">配置 v{l.config_version}</span> : null}
                    </td>
                    <td className="px-3 py-2.5">
                      {l.error_code ? <span className="font-mono text-[11px] text-danger">{l.error_code}</span> : <span className="text-quiet">—</span>}
                    </td>
                    <td className="px-3.5 py-2.5 whitespace-nowrap">{l.next_sync_at ? fmtDateTime(l.next_sync_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {logsQ.error && logsQ.data ? <p className="mt-3 text-[12px] text-warn">刷新同步日志失败：{errorMessage(logsQ.error)}</p> : null}
        {logs.length > 0 ? <p className="mt-2 px-1 text-[11px] leading-4 text-quiet">日志由服务端保留，超过保留期会自动清理；页面只读。如设备持续返回 401/403，可能需要在设备端重新配网或检查绑定状态。</p> : null}
      </section>

      {telemetryQ.error && telemetryQ.data && logsQ.error && logsQ.data ? (
        <InlineNotice tone="warn" title="部分数据刷新失败">部分面板展示的是上次成功加载的数据；请稍后重试或用上方刷新按钮。</InlineNotice>
      ) : null}
    </div>
  )
}
