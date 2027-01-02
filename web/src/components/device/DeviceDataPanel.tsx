import { useId, useMemo, useState } from 'react'
import {
  AlertTriangle,
  BatteryCharging,
  ChevronDown,
  ChevronUp,
  Droplets,
  History,
  RefreshCw,
  ScrollText,
  Signal,
  Thermometer,
  Wifi,
} from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, StatTile } from '../ui'
import { api } from '../../lib/api'
import { cx, fmtDateTime, fmtTime, timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { DeviceAlert, DeviceStateResponse, EnvironmentSummary, PlayHistoryItem, SyncLogItem, TelemetrySample } from '../../lib/types'

interface TelemetryResponse {
  samples: TelemetrySample[]
  hourly: Array<{ hour_start: string; sample_count: number; aggregates: Record<string, unknown> }>
}

interface Point {
  t: string
  v: number
  extra?: string
}

function makeSeries(
  samples: TelemetrySample[],
  pick: (s: TelemetrySample) => number | null | undefined,
  extra?: (s: TelemetrySample) => string | undefined,
): Point[] {
  const out: Point[] = []
  for (const s of samples) {
    const v = pick(s)
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push({ t: s.recorded_at || s.received_at || '', v, extra: extra?.(s) })
    }
  }
  return out
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}天${h}时`
  if (h > 0) return `${h}时${m}分`
  return `${m}分`
}

/** Smooth Catmull-Rom to Cubic Bezier SVG path. */
function smoothPath(coords: Array<[number, number]>): string {
  if (coords.length === 0) return ''
  if (coords.length === 1) return `M ${coords[0][0]} ${coords[0][1]}`
  let d = `M ${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`
  for (let i = 0; i < coords.length - 1; i += 1) {
    const p0 = coords[Math.max(0, i - 1)]
    const p1 = coords[i]
    const p2 = coords[i + 1]
    const p3 = coords[Math.min(coords.length - 1, i + 2)]
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`
  }
  return d
}

function AnimatedAreaChart({
  title,
  unit,
  points,
  color,
  minBound,
  maxBound,
  decimals = 0,
}: {
  title: string
  unit: string
  points: Point[]
  color: string
  minBound?: number
  maxBound?: number
  decimals?: number
}) {
  const gradId = useId()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  if (points.length === 0) {
    return (
      <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
        <p className="text-[14px] font-medium text-ink">{title}</p>
        <div className="flex h-[132px] items-center justify-center text-[12px] text-quiet">暂无数据</div>
      </div>
    )
  }

  const vals = points.map((p) => p.v)
  const rawMin = Math.min(...vals)
  const rawMax = Math.max(...vals)
  const lo = minBound !== undefined ? Math.min(minBound, rawMin) : rawMin - Math.max(0.5, (rawMax - rawMin) * 0.15)
  const hi = maxBound !== undefined ? Math.max(maxBound, rawMax) : rawMax + Math.max(0.5, (rawMax - rawMin) * 0.15)
  const span = hi - lo || 1

  const W = 460
  const H = 128
  const PX = 6
  const PY = 14
  const coords: Array<[number, number]> = points.map((p, i) => {
    const x = points.length === 1 ? W / 2 : PX + (i * (W - PX * 2)) / (points.length - 1)
    const y = H - PY - ((p.v - lo) / span) * (H - PY * 2)
    return [x, y]
  })
  const lineD = smoothPath(coords)
  const areaD =
    coords.length > 1
      ? `${lineD} L ${coords[coords.length - 1][0].toFixed(1)} ${(H - PY + 6).toFixed(1)} L ${coords[0][0].toFixed(1)} ${(H - PY + 6).toFixed(1)} Z`
      : ''

  const activeIdx = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : points.length - 1
  const activePt = points[activeIdx]
  const activeCoord = coords[activeIdx]

  function onPointer(clientX: number, svgEl: SVGSVGElement) {
    if (points.length <= 1) {
      setHoverIdx(0)
      return
    }
    const rect = svgEl.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    setHoverIdx(Math.round(ratio * (points.length - 1)))
  }

  return (
    <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[14px] font-medium text-ink">{title}</span>
        <div className="text-right">
          <span className="tabular text-[22px] leading-none font-[450] text-ink">
            {activePt.v.toFixed(decimals)}
            <span className="ml-0.5 text-[12px] font-normal text-quiet">{unit}</span>
          </span>
          {activePt.extra ? <span className="ml-2 text-[11px] text-quiet">{activePt.extra}</span> : null}
        </div>
      </div>

      <div className="relative mt-3">
        {hoverIdx !== null ? (
          <div
            className="floating-bar pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-ink transition-[left] duration-75 ease-out"
            style={{ left: `${Math.max(14, Math.min(86, (activeCoord[0] / W) * 100))}%` }}
          >
            <span className="tabular">{activePt.v.toFixed(decimals)}{unit}</span>
            {activePt.t ? <span className="ml-1.5 font-normal text-quiet">{fmtTime(activePt.t)}</span> : null}
          </div>
        ) : null}
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-[128px] w-full cursor-crosshair touch-none overflow-visible"
          role="img"
          aria-label={`${title} ${activePt.v.toFixed(decimals)}${unit}`}
          onPointerMove={(e) => onPointer(e.clientX, e.currentTarget)}
          onPointerDown={(e) => onPointer(e.clientX, e.currentTarget)}
          onPointerLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {[0.25, 0.5, 0.75].map((r) => (
            <line
              key={r}
              x1={PX}
              y1={PY + r * (H - PY * 2)}
              x2={W - PX}
              y2={PY + r * (H - PY * 2)}
              stroke="#ece9e5"
              strokeWidth={1}
              strokeDasharray="3 4"
            />
          ))}

          {areaD ? <path d={areaD} fill={`url(#${gradId})`} className="chart-area-reveal" /> : null}
          {coords.length > 1 ? (
            <path d={lineD} fill="none" stroke={color} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className="chart-line-draw" />
          ) : null}

          {/* Active crosshair & glowing dot */}
          <line x1={activeCoord[0]} y1={PY - 4} x2={activeCoord[0]} y2={H - PY + 6} stroke={color} strokeOpacity="0.32" strokeWidth={1.2} strokeDasharray="2 3" />
          <circle cx={activeCoord[0]} cy={activeCoord[1]} r={hoverIdx !== null ? 8.5 : 7} fill={color} fillOpacity={hoverIdx !== null ? '0.2' : '0.14'} />
          <circle cx={activeCoord[0]} cy={activeCoord[1]} r={3.8} fill="#ffffff" stroke={color} strokeWidth={2.2} />
        </svg>
      </div>

      <div className="mt-2 flex items-center justify-between text-[11px] text-quiet">
        <span className="tabular">
          {rawMin.toFixed(decimals)} – {rawMax.toFixed(decimals)}
          {unit}
        </span>
        <span>{activePt.t ? fmtTime(activePt.t) : '—'}</span>
      </div>
    </div>
  )
}

function DualClimateChart({ temp, hum }: { temp: Point[]; hum: Point[] }) {
  const tempGrad = useId()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const count = Math.max(temp.length, hum.length)

  if (count === 0) {
    return (
      <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
        <p className="text-[14px] font-medium text-ink">设备温湿度</p>
        <div className="flex h-[132px] flex-col items-center justify-center gap-1 text-center text-[12px] text-quiet">
          <span>设备尚未上报温湿度读数</span>
          <span className="text-[11px]">联网补充仅显示在上方，不计入设备遥测曲线</span>
        </div>
      </div>
    )
  }

  const W = 460
  const H = 128
  const PX = 6
  const PY = 14

  const buildCoords = (pts: Point[]) => {
    if (!pts.length) return [] as Array<[number, number]>
    const vs = pts.map((p) => p.v)
    const lo = Math.min(...vs) - 1
    const hi = Math.max(...vs) + 1
    const span = hi - lo || 1
    return pts.map((p, i) => {
      const x = pts.length === 1 ? W / 2 : PX + (i * (W - PX * 2)) / (pts.length - 1)
      const y = H - PY - ((p.v - lo) / span) * (H - PY * 2)
      return [x, y] as [number, number]
    })
  }

  const tCoords = buildCoords(temp)
  const hCoords = buildCoords(hum)
  const tPath = smoothPath(tCoords)
  const hPath = smoothPath(hCoords)
  const tArea =
    tCoords.length > 1
      ? `${tPath} L ${tCoords[tCoords.length - 1][0].toFixed(1)} ${(H - PY + 6).toFixed(1)} L ${tCoords[0][0].toFixed(1)} ${(H - PY + 6).toFixed(1)} Z`
      : ''

  const idxT = hoverIdx !== null && temp.length ? Math.min(temp.length - 1, hoverIdx) : temp.length - 1
  const idxH = hoverIdx !== null && hum.length ? Math.min(hum.length - 1, hoverIdx) : hum.length - 1

  function onPointer(clientX: number, svgEl: SVGSVGElement) {
    if (count <= 1) return
    const rect = svgEl.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    setHoverIdx(Math.round(ratio * (count - 1)))
  }

  return (
    <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-[14px] font-medium text-ink">设备温湿度</span>
        <div className="flex items-center gap-3 text-[14px] font-[450]">
          {temp[idxT] ? (
            <span className="tabular inline-flex items-center gap-1 text-[#c26a2b]">
              <span className="size-2 rounded-full bg-[#c26a2b]" aria-hidden="true" />
              {temp[idxT].v.toFixed(1)}°C
            </span>
          ) : null}
          {hum[idxH] ? (
            <span className="tabular inline-flex items-center gap-1 text-[#2c72b8]">
              <span className="size-2 rounded-full bg-[#2c72b8]" aria-hidden="true" />
              {hum[idxH].v.toFixed(0)}%
            </span>
          ) : null}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-3 h-[128px] w-full cursor-crosshair touch-none overflow-visible"
        role="img"
        aria-label="设备上报的温湿度趋势"
        onPointerMove={(e) => onPointer(e.clientX, e.currentTarget)}
        onPointerDown={(e) => onPointer(e.clientX, e.currentTarget)}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={tempGrad} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#c26a2b" stopOpacity="0.2" />
            <stop offset="100%" stopColor="#c26a2b" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((r) => (
          <line key={r} x1={PX} y1={PY + r * (H - PY * 2)} x2={W - PX} y2={PY + r * (H - PY * 2)} stroke="#ece9e5" strokeWidth={1} strokeDasharray="3 4" />
        ))}
        {tArea ? <path d={tArea} fill={`url(#${tempGrad})`} className="chart-area-reveal" /> : null}
        {hCoords.length > 1 ? (
          <path d={hPath} fill="none" stroke="#2c72b8" strokeWidth={2} strokeDasharray="5 4" strokeLinecap="round" className="chart-area-reveal" />
        ) : null}
        {tCoords.length > 1 ? (
          <path d={tPath} fill="none" stroke="#c26a2b" strokeWidth={2.4} strokeLinecap="round" className="chart-line-draw" />
        ) : null}
        {tCoords[idxT] ? <circle cx={tCoords[idxT][0]} cy={tCoords[idxT][1]} r={3.5} fill="#ffffff" stroke="#c26a2b" strokeWidth={2} /> : null}
        {hCoords[idxH] ? <circle cx={hCoords[idxH][0]} cy={hCoords[idxH][1]} r={3.5} fill="#ffffff" stroke="#2c72b8" strokeWidth={2} /> : null}
      </svg>

      <div className="mt-2 flex items-center justify-between text-[11px] text-quiet">
        <span>{temp.length} 个设备采样 · 不含联网补充</span>
        <span>{temp[idxT]?.t ? fmtTime(temp[idxT].t) : hum[idxH]?.t ? fmtTime(hum[idxH].t) : '—'}</span>
      </div>
    </div>
  )
}

function SyncLatencyChart({ logs }: { logs: SyncLogItem[] }) {
  const recent = useMemo(() => [...logs].slice(0, 24).reverse(), [logs])
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  if (recent.length === 0) {
    return (
      <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
        <p className="text-[14px] font-medium text-ink">同步耗时</p>
        <div className="flex h-[132px] items-center justify-center text-[12px] text-quiet">暂无记录</div>
      </div>
    )
  }

  const maxMs = Math.max(50, ...recent.map((l) => l.latency_ms ?? 0))
  const active = hoverIdx !== null ? recent[hoverIdx] : recent[recent.length - 1]
  const okCount = recent.filter((l) => !l.error_code && (!l.http_status || l.http_status < 400)).length

  return (
    <div className="rounded-[22px] squircle bg-surface p-5 shadow-soft">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[14px] font-medium text-ink">同步耗时</span>
        <span className="tabular text-[20px] leading-none font-[450] text-ink">
          {active?.latency_ms ?? '—'}
          <span className="ml-0.5 text-[12px] font-normal text-quiet">ms</span>
        </span>
      </div>

      <div className="mt-3 flex h-[128px] items-end gap-1 pt-4" onMouseLeave={() => setHoverIdx(null)}>
        {recent.map((l, i) => {
          const ms = l.latency_ms ?? 10
          const hPct = Math.max(10, Math.min(100, (ms / maxMs) * 100))
          const isErr = !!l.error_code || (l.http_status !== null && l.http_status >= 400)
          const isShow = l.action === 'show' || !!l.plan_id
          const bg = isErr ? 'bg-danger' : isShow ? 'bg-primary-deep' : 'bg-[#cad7e4]'
          return (
            <button
              key={l.id}
              type="button"
              onMouseEnter={() => setHoverIdx(i)}
              onFocus={() => setHoverIdx(i)}
              aria-label={`${fmtTime(l.occurred_at)} ${ms}ms`}
              className="group flex h-full flex-1 items-end"
            >
              <span
                className={cx('chart-bar-grow block w-full rounded-t-[4px] transition-opacity', bg, hoverIdx !== null && hoverIdx !== i && 'opacity-45')}
                style={{ height: `${hPct}%`, animationDelay: `${Math.min(i * 18, 360)}ms` }}
              />
            </button>
          )
        })}
      </div>

      <div className="mt-2 flex items-center justify-between text-[11px] text-quiet">
        <span className="tabular">
          成功 {okCount}/{recent.length}
        </span>
        <span>{active ? `${fmtTime(active.occurred_at)} · ${active.action || active.result || 'sync'}` : '—'}</span>
      </div>
    </div>
  )
}

function rssiQuality(rssi: number | null | undefined): string | undefined {
  if (rssi === null || rssi === undefined) return undefined
  if (rssi >= -55) return '极佳'
  if (rssi >= -68) return '良好'
  if (rssi >= -78) return '一般'
  return '较弱'
}

function durationMs(item: PlayHistoryItem): number | null {
  if (!item.ended_at) return null
  const a = new Date(item.started_at).getTime()
  const b = new Date(item.ended_at).getTime()
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : null
}

const ENV_REASON_TEXT: Record<string, string> = {
  device_missing: '设备尚未上报温度与湿度。',
  device_partial: '设备只上报了部分读数，缺失项由联网天气补充。',
  device_partial_weather_unavailable: '设备只上报了部分读数，联网天气暂时不可用。',
  weather_disabled: '设备尚未上报温湿度，且系统已关闭联网天气。',
  weather_not_requested: '设备尚未上报温湿度，本次未请求联网天气。',
  weather_unavailable: '设备尚未上报温湿度，联网天气暂时不可用。',
}

function envTime(value: string | null | undefined): string {
  return value ? fmtDateTime(value) : '时间未知'
}

/** Explains why a temperature/humidity value is missing or networked (never "indoor"). */
function EnvironmentNotice({ environment }: { environment: EnvironmentSummary }) {
  if (!environment.is_fallback && environment.source !== 'unavailable') return null
  const unavailable = environment.source === 'unavailable'
  const locationName = environment.location?.name ?? '默认地点'
  const parts: string[] = []
  if (environment.temperature_c !== null) parts.push(`${environment.temperature_c.toFixed(1)}°C`)
  if (environment.humidity_rh !== null) parts.push(`${environment.humidity_rh.toFixed(0)}%`)
  return (
    <section className="rounded-[18px] squircle bg-surface p-4 text-[12px] leading-5 shadow-soft">
      <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-ink">
        <Thermometer className="size-4 text-icon" aria-hidden="true" />
        {unavailable ? '温度与湿度暂无读数' : '设备读数缺失，已用联网天气补充'}
        <Badge tone={unavailable ? 'neutral' : 'warn'}>{unavailable ? '暂无读数' : environment.source_label}</Badge>
      </div>
      {unavailable ? (
        <>
          <p className="mt-1.5 text-muted">
            {ENV_REASON_TEXT[environment.fallback_reason ?? ''] ?? '设备尚未上报温湿度，联网天气也不可用。'}
          </p>
          <p className="mt-1 text-quiet">
            设备固件尚未上报温湿度（部分设备带 SHTC3 传感器，但需要固件采集并上报）；页面与模板不会在缺少真实读数时编造数值。
            检查时间 {envTime(environment.fetched_at)}。
          </p>
        </>
      ) : (
        <>
          <p className="mt-1.5 text-muted">
            <span className="font-medium text-ink">{environment.source_label}</span>
            {parts.length ? ` ${parts.join(' / ')}` : ''} · 观测 {envTime(environment.observed_at)}
          </p>
          <p className="mt-1 text-quiet">
            {ENV_REASON_TEXT[environment.fallback_reason ?? ''] ?? ''}
            联网数据是{locationName}的室外天气，不是室内读数或硬件测量，也不会写入设备历史；设备上报温湿度后会自动优先设备。
          </p>
          <p className="mt-1 text-quiet">
            来源 Open-Meteo · 获取 {envTime(environment.fetched_at)}
          </p>
        </>
      )}
    </section>
  )
}

export function DeviceDataPanel({ deviceId }: { deviceId: string }) {
  const [hours, setHours] = useState(24)
  const [showRawLogs, setShowRawLogs] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const telemetryQ = useAsync(
    (signal) => api.get<TelemetryResponse>(`/devices/${deviceId}/telemetry`, { signal, query: { hours, limit: 1000 } }),
    `device-telemetry-${deviceId}-${hours}`,
  )
  const stateQ = useAsync((signal) => api.get<DeviceStateResponse>(`/devices/${deviceId}/state`, { signal, query: { hours: 24 } }), `device-state-history-${deviceId}`)
  const logsQ = useAsync((signal) => api.get<{ items: SyncLogItem[] }>(`/devices/${deviceId}/logs`, { signal, query: { limit: 40 } }), `device-logs-${deviceId}`)
  const alertsQ = useAsync((signal) => api.get<{ items: DeviceAlert[] }>(`/devices/${deviceId}/alerts`, { signal }), `device-alerts-${deviceId}`)

  const samples = useMemo(() => telemetryQ.data?.samples ?? [], [telemetryQ.data])
  const history = useMemo(() => stateQ.data?.history ?? [], [stateQ.data])
  const logs = useMemo(() => logsQ.data?.items ?? [], [logsQ.data])
  const alerts = useMemo(() => alertsQ.data?.items ?? [], [alertsQ.data])

  const latest = samples.length > 0 ? samples[samples.length - 1] : null
  const live = stateQ.data ?? null
  const environment = live?.environment ?? null
  const kpiBattery = latest?.battery_percent ?? live?.battery_percent ?? null
  const kpiBatteryMv = latest?.battery_mv ?? live?.battery_mv ?? null
  const kpiCharging = latest?.charging ?? live?.charging ?? null
  const liveTemp = live?.temperature_c ?? null
  const liveHum = live?.humidity_rh ?? null
  const envTempField = environment?.fields?.temperature_c
  const envHumField = environment?.fields?.humidity_rh
  // Prefer the current device state; only when it is missing use the labelled
  // networked fallback, and only then an older real telemetry sample.
  const kpiTemp = liveTemp ?? envTempField?.value ?? latest?.temperature_c ?? null
  const kpiHum = liveHum ?? envHumField?.value ?? latest?.humidity_rh ?? null
  const kpiRecordedAt = latest?.recorded_at ?? live?.telemetry_recorded_at ?? null
  const deviceStamp = kpiRecordedAt ? ` · ${timeAgo(kpiRecordedAt)}` : ''
  const tempSourceSub = liveTemp !== null
    ? `设备${deviceStamp}`
    : envTempField
      ? `${envTempField.source_label} · ${envTempField.observed_at ? timeAgo(envTempField.observed_at) : '观测时间未知'}`
      : latest?.temperature_c !== null && latest?.temperature_c !== undefined
        ? `设备${deviceStamp}`
        : undefined
  const humSourceSub = liveHum !== null
    ? `设备${deviceStamp}`
    : envHumField
      ? `${envHumField.source_label} · ${envHumField.observed_at ? timeAgo(envHumField.observed_at) : '观测时间未知'}`
      : latest?.humidity_rh !== null && latest?.humidity_rh !== undefined
        ? `设备${deviceStamp}`
        : undefined
  const kpiRssi = latest?.wifi_rssi ?? live?.wifi_rssi ?? null
  const batterySeries = useMemo(
    () => makeSeries(samples, (s) => s.battery_percent, (s) => (s.battery_mv ? `${s.battery_mv}mV` : undefined)),
    [samples],
  )
  const tempSeries = useMemo(() => makeSeries(samples, (s) => s.temperature_c), [samples])
  const humSeries = useMemo(() => makeSeries(samples, (s) => s.humidity_rh), [samples])
  const rssiSeries = useMemo(() => makeSeries(samples, (s) => s.wifi_rssi), [samples])
  const openAlerts = alerts.filter((a) => a.status === 'open')

  function refreshAll() {
    setRefreshing(true)
    telemetryQ.reload()
    stateQ.reload()
    logsQ.reload()
    alertsQ.reload()
    window.setTimeout(() => setRefreshing(false), 600)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Range toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-0.5 rounded-[13px] squircle bg-chip p-1" role="group" aria-label="统计范围">
          {[
            [24, '24 小时'],
            [72, '3 天'],
            [168, '7 天'],
          ].map(([h, label]) => (
            <button
              key={h}
              type="button"
              onClick={() => setHours(Number(h))}
              className={cx(
                'h-8 rounded-[10px] squircle px-3 text-[12px] transition-all',
                hours === h ? 'bg-surface font-medium text-ink shadow-soft' : 'text-muted hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <Button variant="secondary" size="sm" onClick={refreshAll} loading={refreshing}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          刷新
        </Button>
      </div>

      {/* Active alerts only when present */}
      {openAlerts.length > 0 ? (
        <section className="rounded-[22px] squircle bg-danger-soft/75 p-4">
          <div className="flex items-center gap-2 text-[14px] font-medium text-danger">
            <AlertTriangle className="size-4" aria-hidden="true" />
            {openAlerts.length} 条告警
          </div>
          <div className="mt-2.5 flex flex-col gap-1.5">
            {openAlerts.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] squircle bg-surface/85 px-3 py-2 text-[12px]">
                <span className="font-medium text-ink">{a.title}</span>
                <span className="text-quiet">{timeAgo(a.created_at)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Top 4 crisp KPIs */}
      {telemetryQ.error && !telemetryQ.data ? (
        <ErrorState compact error={telemetryQ.error} onRetry={telemetryQ.reload} title="遥测加载失败" />
      ) : (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <StatTile
            className="bg-surface shadow-soft"
            label="电量"
            value={kpiBattery !== null ? `${kpiBattery}%` : '—'}
            sub={kpiCharging ? '充电中' : kpiBatteryMv ? `${kpiBatteryMv} mV` : undefined}
            icon={BatteryCharging}
          />
          <StatTile
            className="bg-surface shadow-soft"
            label="温度"
            value={kpiTemp !== null ? `${kpiTemp.toFixed(1)}°C` : '—'}
            sub={kpiTemp !== null ? tempSourceSub : '尚未上报，暂无可用读数'}
            icon={Thermometer}
          />
          <StatTile
            className="bg-surface shadow-soft"
            label="湿度"
            value={kpiHum !== null ? `${kpiHum.toFixed(0)}%` : '—'}
            sub={kpiHum !== null ? humSourceSub : '尚未上报，暂无可用读数'}
            icon={Droplets}
          />
          <StatTile
            className="bg-surface shadow-soft"
            label="Wi-Fi"
            value={kpiRssi !== null ? `${kpiRssi} dBm` : '—'}
            sub={rssiQuality(kpiRssi)}
            icon={Wifi}
          />
        </div>
      )}
      {environment && (environment.is_fallback || environment.source === 'unavailable') ? (
        <EnvironmentNotice environment={environment} />
      ) : null}

      {/* Animated Charts 2x2 Grid */}
      {telemetryQ.loading && !telemetryQ.data ? (
        <div className="grid gap-4 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="skeleton h-[210px] rounded-[22px] squircle" />
          ))}
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <AnimatedAreaChart key={`bat-${hours}-${samples.length}`} title="电池电量" unit="%" points={batterySeries} color="#1f8555" minBound={0} maxBound={100} />
          <DualClimateChart key={`cli-${hours}-${samples.length}`} temp={tempSeries} hum={humSeries} />
          <AnimatedAreaChart key={`rssi-${hours}-${samples.length}`} title="Wi-Fi 信号" unit=" dBm" points={rssiSeries} color="#2c72b8" minBound={-95} maxBound={-30} />
          <SyncLatencyChart key={`lat-${logs.length}`} logs={logs} />
        </div>
      )}

      {/* Play History */}
      <section className="rounded-[24px] squircle bg-surface p-5 shadow-soft">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-[15px] font-medium text-ink">
            <History className="size-4 text-icon" aria-hidden="true" />
            播放记录
          </h2>
          <span className="tabular text-[12px] text-quiet">{history.length} 条</span>
        </div>
        {history.length === 0 ? (
          <EmptyState compact icon={Signal} title="暂无播放记录" className="bg-canvas shadow-none" />
        ) : (
          <div className="flex flex-col gap-1.5">
            {history.slice(0, 12).map((h) => {
              const ms = durationMs(h)
              return (
                <div key={h.id} className="flex items-center justify-between gap-3 rounded-[14px] squircle bg-canvas px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-ink">{h.title || (h.redacted ? '[已移除]' : '未命名照片')}</p>
                    <p className="mt-0.5 text-[11px] text-quiet">
                      {fmtDateTime(h.started_at)}
                      {ms !== null ? ` · ${formatDuration(ms / 1000)}` : ' · 显示中'}
                    </p>
                  </div>
                  {h.source ? <Badge tone="neutral">{h.source}</Badge> : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Collapsible raw sync logs */}
      <section className="rounded-[24px] squircle bg-surface p-4 shadow-soft">
        <button
          type="button"
          onClick={() => setShowRawLogs((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-1 py-1 text-left"
        >
          <span className="flex items-center gap-2 text-[14px] font-medium text-ink">
            <ScrollText className="size-4 text-icon" aria-hidden="true" />
            同步明细
            <span className="tabular text-[12px] font-normal text-quiet">{logs.length}</span>
          </span>
          {showRawLogs ? <ChevronUp className="size-4 text-icon" aria-hidden="true" /> : <ChevronDown className="size-4 text-icon" aria-hidden="true" />}
        </button>

        {showRawLogs ? (
          <div className="scroll-slim mt-3 max-h-[340px] overflow-auto rounded-[16px] squircle bg-canvas">
            <table className="w-full min-w-[540px] border-collapse text-left text-[12px]">
              <thead className="sticky top-0 bg-canvas/95 backdrop-blur">
                <tr className="text-[11px] text-quiet">
                  <th className="px-3 py-2 font-normal">时间</th>
                  <th className="px-3 py-2 font-normal">状态</th>
                  <th className="px-3 py-2 font-normal">动作</th>
                  <th className="px-3 py-2 font-normal">耗时</th>
                  <th className="px-3 py-2 font-normal">错误</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => {
                  const err = !!l.error_code || (l.http_status !== null && l.http_status >= 400)
                  return (
                    <tr key={l.id} className="text-muted odd:bg-surface/70">
                      <td className="px-3 py-2 whitespace-nowrap text-ink">{fmtDateTime(l.occurred_at)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Badge tone={err ? 'danger' : l.http_status === 200 ? 'success' : 'neutral'}>{l.http_status ?? l.result ?? '—'}</Badge>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{l.action || l.result || '—'}</td>
                      <td className="tabular px-3 py-2 whitespace-nowrap">{l.latency_ms !== null ? `${l.latency_ms} ms` : '—'}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-danger">{l.error_code || '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </div>
  )
}
