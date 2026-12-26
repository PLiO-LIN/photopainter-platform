import type { ReactNode } from 'react'
import { Clock3, HardDrive } from 'lucide-react'
import { Badge, InlineNotice } from '../ui'
import { cx, fmtBytes, fmtDateTime, timeAgo } from '../../lib/format'
import {
  isStorageReportStale,
  storageErrorText,
  storageStateMeta,
  type StorageCapacity,
} from '../../lib/storage'
import type { DeviceStorageInfo } from '../../lib/types'

function pendingSummary(storage: DeviceStorageInfo): string {
  const parts: string[] = []
  if ((storage.pending_uploads || 0) > 0) parts.push(`待上传 ${storage.pending_uploads} 张`)
  if ((storage.pending_deletions || 0) > 0) parts.push(`待删除 ${storage.pending_deletions} 张`)
  return parts.join(' · ')
}

function StorageStateNotice({ storage }: { storage: DeviceStorageInfo }) {
  const pending = pendingSummary(storage)
  const errorText = storage.error_code ? storageErrorText(storage.error_code) : ''
  const errorCode = storage.error_code ? <code className="font-mono text-[11px]">{storage.error_code}</code> : null
  const queueLine = pending ? <p className="mt-1">当前队列：{pending}。</p> : null

  if (storage.state === 'unreported') {
    return (
      <InlineNotice tone="info" title="相框尚未上报储存卡状态">
        <p>联网后会自动刷新。</p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (storage.error_code === 'INVALID_STORAGE_REPORT') {
    return (
      <InlineNotice tone="danger" title="储存卡上报数据异常">
        <p>
          {errorText}
          {storage.error_code ? <> {errorCode}</> : null}
        </p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (!storage.supported) {
    return (
      <InlineNotice tone="warn" title="当前固件不支持储存卡照片库">
        <p>请更新固件。{pending ? `当前${pending}。` : ''}</p>
        {storage.error_code ? (
          <p className="mt-1">
            相框返回：{errorText}
            {storage.error_code ? <> {errorCode}</> : null}
          </p>
        ) : null}
      </InlineNotice>
    )
  }

  if (storage.state === 'unmounted') {
    return (
      <InlineNotice tone="warn" title="储存卡未挂载">
        <p>
          {errorText || '相框没有检测到已挂载的储存卡，请插卡并让相框重新上报。'}
          {storage.error_code ? <> {errorCode}</> : null}
        </p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (storage.state === 'error') {
    return (
      <InlineNotice tone="danger" title="储存卡异常">
        <p>
          {errorText || '相框报告了储存卡异常，但没有返回具体原因。'}
          {storage.error_code ? <> {errorCode}</> : null}
        </p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (pending) {
    return (
      <InlineNotice tone="info" title="等待相框处理储存卡任务">
        {pending}
      </InlineNotice>
    )
  }

  return null
}

function Metric({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-[16px] squircle bg-canvas px-3.5 py-3">
      <dt className="text-[11px] leading-4 text-quiet">{label}</dt>
      <dd className="tabular mt-1 text-[17px] leading-6 font-[450] text-ink">{value}</dd>
      {hint ? <dd className="mt-0.5 text-[11px] leading-4 text-quiet">{hint}</dd> : null}
    </div>
  )
}

export function DeviceStorageOverview({
  storage,
  capacity,
  now,
}: {
  storage: DeviceStorageInfo
  capacity: StorageCapacity
  now: number
}) {
  const stateMeta = storageStateMeta(storage)
  const stale = isStorageReportStale(storage.reported_at, now)
  const title =
    storage.card_name ||
    (storage.state === 'unreported'
      ? '储存卡（等待上报）'
      : storage.error_code === 'INVALID_STORAGE_REPORT'
        ? '储存卡（上报异常）'
        : !storage.supported
          ? '储存卡（固件不支持）'
          : storage.state === 'unmounted'
            ? '储存卡（未挂载）'
            : storage.state === 'error'
              ? '储存卡（异常）'
              : '储存卡')
  const subtitleParts = [
    storage.card_type,
    storage.mounted ? '相框已挂载' : null,
  ].filter(Boolean)
  const subtitle =
    subtitleParts.length > 0
      ? subtitleParts.join(' · ')
      : storage.state === 'unreported'
        ? '相框尚未上报卡信息'
        : storage.error_code === 'INVALID_STORAGE_REPORT'
          ? '上报数据无效'
          : !storage.supported
            ? '需更新固件后使用'
            : '卡信息待上报'
  const reportedLabel = !storage.reported_at
    ? '尚未上报'
    : `${stale ? '上次上报' : '最近上报'}：${fmtDateTime(storage.reported_at)} · ${timeAgo(storage.reported_at)}`
  const usedPct = capacity.usedPercent
  const usedPctText = usedPct === null ? null : `${usedPct >= 10 ? Math.round(usedPct) : usedPct.toFixed(1)}%`
  const barTone = usedPct === null ? '' : usedPct >= 90 ? 'bg-danger' : usedPct >= 75 ? 'bg-[#d9a327]' : 'bg-primary'
  const barText =
    usedPct === null
      ? '相框尚未上报整张卡容量'
      : `整张卡已用 ${fmtBytes(capacity.usedBytes)}，共 ${fmtBytes(capacity.totalBytes)}，${usedPctText}`
  const pendingCount = Math.max(0, storage.pending_uploads || 0) + Math.max(0, storage.pending_deletions || 0)
  const pendingLabel = pendingSummary(storage) || '上传与删除队列为空'
  const managedLabel = fmtBytes(capacity.managedBytes)
  const freeLabel = capacity.freeBytes !== null ? fmtBytes(capacity.freeBytes) : '—'

  return (
    <div className="flex flex-col gap-3">
      <StorageStateNotice storage={storage} />

      <section className="rounded-[24px] squircle bg-surface p-4 shadow-soft md:p-5" aria-labelledby="storage-overview-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-[14px] squircle bg-canvas text-ink">
              <HardDrive className="size-[19px]" strokeWidth={1.8} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="storage-overview-title" className="text-[15px] leading-5 font-medium text-ink">
                  {title}
                </h3>
                <Badge tone={stateMeta.tone} dot>
                  {stateMeta.label}
                </Badge>
              </div>
              <p className="mt-0.5 text-[12px] leading-4 text-quiet">{subtitle}</p>
            </div>
          </div>
          <div className="min-w-0 text-[12px] leading-5 text-quiet sm:text-right">
            <p className={cx('inline-flex items-center gap-1', stale && storage.reported_at && 'text-warn')}>
              <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{reportedLabel}</span>
            </p>
          </div>
        </div>

        <div className="mt-4">
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
            <div>
              <p className="text-[12px] leading-4 text-quiet">整张卡已用</p>
              <p className="tabular mt-0.5 text-[20px] leading-7 font-[450] text-ink">
                {capacity.usedBytes !== null && capacity.totalBytes !== null
                  ? `${fmtBytes(capacity.usedBytes)} / ${fmtBytes(capacity.totalBytes)}`
                  : '等待相框上报容量'}
              </p>
            </div>
            <div className="flex items-center gap-4 text-[12px] leading-5">
              <span className="text-quiet">
                可用 <span className="tabular font-medium text-ink">{freeLabel}</span>
              </span>
              <span className="tabular text-muted">{usedPctText ?? '—'}</span>
            </div>
          </div>
          <div
            role="progressbar"
            aria-label="整张储存卡已用空间"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={usedPct === null ? undefined : Math.round(usedPct)}
            aria-valuetext={barText}
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-chip"
          >
            {usedPct !== null ? (
              <div
                className={cx('h-full rounded-full transition-[width] duration-500', barTone)}
                style={{ width: `${usedPct > 0 ? Math.max(usedPct, 1.5) : 0}%` }}
              />
            ) : null}
          </div>
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <Metric
            label="平台托管照片"
            value={`${capacity.managedCount} / ${capacity.libraryLimit} 张`}
            hint={`可用 ${capacity.remainingCount} 张`}
          />
          <Metric label="平台托管占用" value={managedLabel} />
          <Metric
            label="整张卡可用"
            value={freeLabel}
            hint={capacity.freeBytes !== null ? '整张卡剩余空间' : undefined}
          />
          <Metric
            label="待处理任务"
            value={pendingCount > 0 ? `${pendingCount} 项` : '无'}
            hint={pendingLabel}
          />
        </dl>

      </section>
    </div>
  )
}
