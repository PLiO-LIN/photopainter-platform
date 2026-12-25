import type { ReactNode } from 'react'
import { Clock3, HardDrive } from 'lucide-react'
import { Badge, InlineNotice } from '../ui'
import { cx, fmtBytes, fmtDateTime, timeAgo } from '../../lib/format'
import {
  E6R1_FRAME_BYTES,
  STORAGE_SPACE_SAFETY_MARGIN_BYTES,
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
        <p>
          刚升级固件、刚开机或相框暂时不在线时，状态可能还没有上报；如果相框已联网却一直不上报，可能固件较旧，请先更新固件。
        </p>
        <p className="mt-1">上报并确认储存卡可用前暂不能上传新照片；刷新状态也不会把未上报显示成正常。</p>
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
        <p className="mt-1">异常上报期间暂不能上传新照片；请重新连接相框或更新固件，再刷新状态。</p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (!storage.supported) {
    return (
      <InlineNotice tone="warn" title="当前固件不支持储存卡照片库">
        <p>请先把相框固件更新到支持储存卡的版本，再回来上传和管理照片。{pending ? ` 当前${pending}。` : ''}</p>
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
        <p className="mt-1">卡就绪前暂不能上传新照片；已有上传/删除任务会保留，等卡挂载并在相框下次同步后继续，不会显示为「已在卡中」。</p>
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
        <p className="mt-1">请根据上面的原因检查储存卡或清理空间；问题解决前，上传和删除可能会等待或失败。</p>
        {queueLine}
      </InlineNotice>
    )
  }

  if (pending) {
    return (
      <InlineNotice tone="info" title="等待相框处理储存卡任务">
        {pending}。等待相框下次同步（USB 连接下通常 1 分钟内送达）；完成后列表会自动刷新，相框离线或卡未就绪时会继续等待。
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
  const uploadReady =
    storage.state === 'ready' && storage.supported && storage.error_code !== 'INVALID_STORAGE_REPORT'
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
  const usedLabel = capacity.usedBytes !== null ? fmtBytes(capacity.usedBytes) : '—'
  const managedLabel = fmtBytes(capacity.managedBytes)
  const freeLabel = capacity.freeBytes !== null ? fmtBytes(capacity.freeBytes) : '—'
  const remainingHint =
    capacity.remainingCount <= 0
      ? `已达上限 · 卡内已写入 ${capacity.storedCount} 张`
      : uploadReady && capacity.slotsAvailable < capacity.remainingCount
        ? `按卡内空间还可选 ${capacity.slotsAvailable} 张 · 已写入 ${capacity.storedCount} 张`
        : `还剩 ${capacity.remainingCount} 个位置 · 卡内已写入 ${capacity.storedCount} 张`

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
            {storage.reported_at && stale ? (
              <p className="text-[11px] leading-4 text-warn">这是上次上报的结果，不代表相框此刻在线或容量仍然实时。</p>
            ) : !storage.reported_at ? (
              <p className="text-[11px] leading-4 text-quiet">刷新状态或等相框下次上报后再查看容量。</p>
            ) : null}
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
          <p className="mt-1.5 text-[11px] leading-4 text-quiet">
            这里的已用/可用是<strong className="font-medium text-muted">整张卡</strong>的全部空间，包括卡里的非平台文件。
          </p>
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <Metric
            label="平台托管照片"
            value={`${capacity.managedCount} / ${capacity.libraryLimit} 张`}
            hint={remainingHint}
          />
          <Metric label="平台托管占用" value={managedLabel} hint="仅平台照片库目录" />
          <Metric
            label="整张卡可用"
            value={freeLabel}
            hint={
              capacity.freeBytes !== null
                ? `一张成片约 ${fmtBytes(E6R1_FRAME_BYTES)}，另需 ${fmtBytes(STORAGE_SPACE_SAFETY_MARGIN_BYTES)} 安全余量`
                : '等待相框上报'
            }
          />
          <Metric
            label="待处理任务"
            value={pendingCount > 0 ? `${pendingCount} 项` : '无'}
            hint={pendingLabel}
          />
        </dl>

        <div className="mt-4 flex flex-col gap-1.5 rounded-[16px] squircle bg-canvas px-3.5 py-3 text-[12px] leading-5 text-muted">
          <p>
            <span className="font-medium text-ink">容量口径：</span>
            {capacity.usedBytes !== null
              ? `整张卡已用 ${usedLabel} 包含卡内全部文件（含非平台文件）`
              : '整张卡已用空间包含卡内全部文件（含非平台文件）'}
            ；平台托管占用仅 {managedLabel}。本页只管理平台照片库，不扫描、也不会删除卡里的其他文件。
          </p>
          <p>
            <span className="font-medium text-ink">保存方式：</span>
            平台把六色已成片的画面传入储存卡，不是把原始文件拷进去；这个照片库是持久存档，独立于离线自动缓存轮播。
          </p>
        </div>
      </section>
    </div>
  )
}
