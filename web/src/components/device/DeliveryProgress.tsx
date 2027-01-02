import { useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown, Circle, Clock3, RefreshCw, X } from 'lucide-react'
import { api } from '../../lib/api'
import type { DeviceCurrentPlan, DeviceStateResponse } from '../../lib/types'

type Phase = 'queued' | 'picked' | 'applied' | 'failed' | 'missing'

interface ProgressSnapshot {
  state: DeviceStateResponse | null
  loading: boolean
  error: boolean
}

/** Derive honest delivery phases from state we actually persist.
 *
 * A WebSocket notice or a plan row is NOT evidence that the glass changed.
 * "picked" means the frame synced after this plan was queued; the final
 * "applied" phase only appears after the device's display acknowledgement.
 */
export function deliveryPhase(state: DeviceStateResponse | null, planId: string): Phase {
  if (!state) return 'missing'
  const plan: DeviceCurrentPlan | null = state.current_plan
  if (!plan || plan.id !== planId) return 'missing'
  if (plan.status === 'applied') return 'applied'
  if (plan.status === 'failed' || plan.status === 'cancelled' || plan.status === 'superseded') return 'failed'
  const created = new Date(plan.created_at).getTime()
  const lastSync = state.last_sync_at ? new Date(state.last_sync_at).getTime() : 0
  if (lastSync >= created - 1000) return 'picked'
  return 'queued'
}

export function formatClock(value: string | null | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

function Step({ done, active, failed, children }: { done: boolean; active: boolean; failed?: boolean; children: React.ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-1.5" aria-current={active ? 'step' : undefined}>
      <span
        className={
          'grid size-5 shrink-0 place-items-center rounded-full ' +
          (failed
            ? 'bg-danger text-white'
            : done
              ? 'bg-success text-white'
              : active
                ? 'bg-ink text-white'
                : 'bg-chip text-muted')
        }
      >
        {failed ? <X className="size-3" /> : done ? <Check className="size-3" /> : active ? <span className="size-1.5 animate-pulse rounded-full bg-white" /> : <Circle className="size-2" />}
      </span>
      <span className={'whitespace-nowrap text-[11px] ' + (active || done ? 'font-medium text-ink' : 'text-muted')}>{children}</span>
    </li>
  )
}

/**
 * Polls only while a concrete plan is awaiting the frame. Shows scheduled wake
 * time instead of an invented progress percentage, and never says "displayed"
 * before the device acknowledgement.
 */
export function DeliveryProgress({
  deviceId,
  planId,
  deviceName,
  onSettled,
  className = '',
}: {
  deviceId: string
  planId: string | null
  deviceName?: string
  onSettled?: (phase: Phase) => void
  className?: string
}) {
  const [snapshot, setSnapshot] = useState<ProgressSnapshot>({ state: null, loading: true, error: false })
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const settledRef = useRef<string | null>(null)
  const callbackRef = useRef(onSettled)
  useEffect(() => {
    callbackRef.current = onSettled
  }, [onSettled])

  useEffect(() => {
    if (!planId) return
    const watchedPlanId = planId
    let stopped = false
    let timer: number | undefined
    let missingPolls = 0
    let lastPlan: DeviceCurrentPlan | null = null
    settledRef.current = null
    async function poll() {
      try {
        const latest = await api.get<DeviceStateResponse>(`/devices/${deviceId}/state`, { query: { hours: 1 } })
        if (stopped) return
        if (latest.current_plan?.id === watchedPlanId) lastPlan = latest.current_plan
        // A failed acknowledgement clears current_plan_id on the server. Retain
        // the terminal plan we just observed so the failure stays visible.
        const state = lastPlan && !latest.current_plan ? { ...latest, current_plan: lastPlan } : latest
        setSnapshot({ state, loading: false, error: false })
        const phase = deliveryPhase(state, watchedPlanId)
        if ((phase === 'applied' || phase === 'failed') && settledRef.current !== phase) {
          settledRef.current = phase
          callbackRef.current?.(phase)
        }
        if (phase === 'missing') missingPolls += 1
        if (phase === 'queued' || phase === 'picked' || (phase === 'missing' && missingPolls < 3)) {
          timer = window.setTimeout(poll, 2500)
        }
      } catch {
        if (stopped) return
        setSnapshot((old) => ({ ...old, loading: false, error: true }))
        timer = window.setTimeout(poll, 5000)
      }
    }
    void poll()
    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
    }
  }, [deviceId, planId])

  if (!planId) return null
  const state = snapshot.state
  const phase = deliveryPhase(state, planId)
  const plan = state?.current_plan?.id === planId ? state.current_plan : null
  const prefix = deviceName ? `${deviceName} · ` : ''
  const eta = formatClock(state?.next_sync_at)
  const lastSync = formatClock(state?.last_sync_at)
  const refreshSeconds =
    typeof state?.last_refresh_ms === 'number' && state.last_refresh_ms > 0 ? Math.round(state.last_refresh_ms / 1000) : null

  const title =
    phase === 'applied'
      ? prefix + '已显示在相框'
      : phase === 'failed'
        ? prefix + '这次更新未完成'
        : phase === 'picked'
          ? prefix + '相框正在刷新屏幕'
          : phase === 'missing'
            ? snapshot.loading
              ? prefix + '正在确认投递状态'
              : prefix + '这次更新暂未查到'
            : prefix + '等待相框取图'

  const summary =
    phase === 'applied'
      ? '已收到屏幕回执'
      : phase === 'failed'
        ? plan?.error_code
          ? `相框返回 ${plan.error_code}`
          : '更新已取消或被新画面替代'
        : phase === 'picked'
          ? `${lastSync || '刚刚'} 已取图${refreshSeconds ? ` · 上次刷新约 ${refreshSeconds} 秒` : ''}`
          : phase === 'missing'
            ? snapshot.loading
              ? '画面已经保存'
              : '可能已被新的画面替代'
            : eta
              ? `预计 ${eta} 唤醒取图`
              : '相框联网后自动取图'

  const body =
    phase === 'applied'
      ? '已收到相框回执，新画面已显示。'
      : phase === 'failed'
        ? plan?.error_code
          ? `相框返回：${plan.error_code}。可重新推送，或在相框详情查看状态。`
          : '更新已取消或被新的画面替代。若你刚刚重新投放，这条进度已失效。'
        : phase === 'picked'
          ? `相框于 ${lastSync || '刚刚'} 已取走画面，正在刷新电子纸并等待回执。${
              refreshSeconds ? `相框最近一次上报的面板刷新耗时约 ${refreshSeconds} 秒；` : '电子纸刷新本身需要数十秒；'
            }回执可能在下一次联网，页面会自动更新。`
          : phase === 'missing'
            ? snapshot.loading
              ? '正在查询相框状态…'
              : '可能已被更新的画面替代，或刚入队尚未刷新状态。'
            : eta
              ? `相框按省电周期唤醒。计划唤醒 ${eta}；它联网取图并刷新后才会收到回执。休眠中无法由网页强行唤醒。`
              : '相框还没有报告下一次唤醒时间。它联网取图并刷新后才会收到回执，页面会自动更新。'

  const tone =
    phase === 'failed' ? 'danger' : phase === 'applied' ? 'success' : 'info'
  const toneClass = {
    danger: 'text-danger',
    success: 'text-success',
    info: 'text-info',
  }[tone]
  const iconClass = {
    danger: 'bg-danger-soft text-danger',
    success: 'bg-success-soft text-success',
    info: 'bg-info-soft text-info',
  }[tone]
  const completed = phase === 'applied' ? 4 : phase === 'picked' ? 2 : phase === 'queued' || phase === 'missing' ? 1 : 0
  const activeStep = phase === 'applied' ? -1 : phase === 'picked' ? 2 : 1

  return (
    <div
      className={'rounded-[20px] squircle bg-surface shadow-soft ' + className}
      role={phase === 'failed' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div className="flex items-center gap-3 p-3">
        <span className={'flex size-9 shrink-0 items-center justify-center rounded-full ' + iconClass}>
          {phase === 'applied' ? (
            <Check className="size-4" strokeWidth={2.2} aria-hidden="true" />
          ) : phase === 'failed' ? (
            <X className="size-4" aria-hidden="true" />
          ) : phase === 'picked' ? (
            <RefreshCw className="size-4 animate-spin [animation-duration:3s]" aria-hidden="true" />
          ) : (
            <Clock3 className="size-4" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className={'truncate text-[14px] leading-5 font-medium ' + toneClass}>{title}</p>
          <p className="mt-0.5 truncate text-[12px] leading-4 text-quiet">{summary}</p>
        </div>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-controls={detailsId}
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium text-muted transition-colors hover:bg-canvas hover:text-ink"
          aria-label={expanded ? '收起投递详情' : '查看投递详情'}
        >
          <span>{expanded ? '收起' : '详情'}</span>
          <ChevronDown
            className={'size-3.5 transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ' + (expanded ? 'rotate-180' : '')}
            aria-hidden="true"
          />
        </button>
      </div>

      {!expanded && phase !== 'failed' && completed > 0 && completed < 4 ? (
        <div className="mx-3 grid grid-cols-4 gap-1 pb-3" aria-hidden="true">
          {[0, 1, 2, 3].map((index) => (
            <span
              key={index}
              className={
                'h-1 rounded-full transition-colors duration-300 ' +
                (index < completed
                  ? 'bg-primary'
                  : index === activeStep
                    ? 'animate-pulse bg-primary/55'
                    : 'bg-chip-strong')
              }
            />
          ))}
        </div>
      ) : null}

      <div id={detailsId} className="disclosure-grid" data-open={expanded ? 'true' : 'false'}>
        <div className="disclosure-inner">
          <div className="border-t border-chip px-4 pt-3 pb-4 text-[13px] text-muted">
            <p className="leading-5">{body}</p>
            {snapshot.error ? (
              <p className="mt-1.5 text-[12px] leading-5 text-quiet">
                暂时无法刷新进度，正在重试。画面已经保存，不会因页面关闭而丢失。
              </p>
            ) : null}
            <ol className="mt-3 flex flex-wrap gap-x-4 gap-y-2" aria-label="投放进度">
              <Step done={phase !== 'missing'} active={false}>生成画面</Step>
              <Step done={phase === 'picked' || phase === 'applied' || (phase === 'failed' && !!plan)} active={phase === 'queued' || phase === 'missing'} failed={phase === 'failed' && !plan}>已入队</Step>
              <Step done={phase === 'applied'} active={phase === 'picked'} failed={phase === 'failed' && !!plan}>相框取图</Step>
              <Step done={phase === 'applied'} active={false} failed={phase === 'failed' && !!plan}>屏幕回执</Step>
            </ol>
          </div>
        </div>
      </div>
    </div>
  )
}
