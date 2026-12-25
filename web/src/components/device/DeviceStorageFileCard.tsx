import { RotateCcw, Trash2 } from 'lucide-react'
import { Badge, Button } from '../ui'
import { Thumb } from '../Thumb'
import { fmtBytes, fmtDateTime } from '../../lib/format'
import { storageErrorText, storageFileStatusMeta } from '../../lib/storage'
import type { DeviceStorageFile } from '../../lib/types'

export type StorageFileBusyAction = 'delete' | 'retry' | null

export function DeviceStorageFileCard({
  file,
  canManage,
  busyAction,
  onRetry,
  onDelete,
}: {
  file: DeviceStorageFile
  canManage: boolean
  busyAction: StorageFileBusyAction
  onRetry: (file: DeviceStorageFile) => void
  onDelete: (file: DeviceStorageFile) => void
}) {
  const title = file.title?.trim() || '未命名照片'
  const meta = storageFileStatusMeta(file.status)
  // The backend keeps a failed delete command visible as status=deleting with
  // error_code set. That row is retryable via DELETE again, unlike a delete
  // that is still in flight.
  const deleteFailed = file.status === 'deleting' && !!file.error_code
  const deleting = busyAction === 'delete' || (file.status === 'deleting' && !deleteFailed)
  const statusLabel = deleteFailed ? '删除失败' : deleting ? '删除中' : meta.label
  const statusTone = deleteFailed ? 'danger' : deleting ? 'warn' : meta.tone
  const retryable = file.status === 'failed' || file.status === 'missing'
  const showError = !!file.error_code || file.status === 'failed' || file.status === 'missing'
  const errorPrefix =
    file.status === 'missing' ? '卡内缺失：' : file.status === 'deleting' ? '删除失败：' : '失败原因：'
  const fallbackError =
    file.status === 'missing'
      ? '相框上报卡内找不到这张照片，可以重试重新传入。'
      : file.status === 'deleting'
        ? '相框没有完成删除，可以稍后重试删除。'
      : '相框没有返回具体原因，可以稍后重试或删除这条记录。'
  const errorText = storageErrorText(file.error_code) || fallbackError
  const dateLine =
    file.status === 'stored' && file.stored_at
      ? `已存 ${fmtDateTime(file.stored_at)}`
      : deleteFailed
        ? '删除未完成'
        : file.status === 'deleting'
          ? '等待相框下次同步删除'
        : file.status === 'queued'
          ? '等待相框下次同步'
          : file.status === 'uploading'
            ? '正在传给相框'
            : file.created_at
              ? `创建 ${fmtDateTime(file.created_at)}`
              : null

  return (
    <article
      aria-label={`${title}，${statusLabel}`}
      className="flex h-full flex-col gap-2.5 rounded-[22px] squircle bg-surface p-2.5 shadow-soft"
    >
      <div className="relative aspect-[5/3] overflow-hidden rounded-[16px] squircle bg-chip">
        <Thumb
          src={file.preview_url}
          alt={`${title} 的 E6R1 六色成片预览`}
          rounded="rounded-[16px]"
          className="h-full w-full"
        />
        <span className="absolute top-2 left-2">
          <Badge tone={statusTone} dot className="shadow-soft">
            {statusLabel}
          </Badge>
        </span>
        {file.preview_url ? (
          <span className="pointer-events-none absolute right-2 bottom-2 rounded-full bg-black/55 px-2 py-0.5 text-[10px] leading-4 text-white">
            六色成片预览
          </span>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col px-1.5 pb-1.5">
        <h4 className="line-clamp-2 text-[14px] leading-5 font-medium text-ink text-pretty">{title}</h4>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-quiet">
          <span className="tabular">{file.size_bytes !== null ? fmtBytes(file.size_bytes) : '大小待上报'}</span>
          {dateLine ? <span>· {dateLine}</span> : null}
        </p>

        {showError ? (
          <p className="mt-2 rounded-[12px] squircle bg-danger-soft/70 px-2.5 py-2 text-[12px] leading-5 text-danger">
            <span className="font-medium">{errorPrefix}</span>
            {errorText}
            {file.error_code ? <code className="ml-1 font-mono text-[11px] break-all">{file.error_code}</code> : null}
          </p>
        ) : null}

        {canManage ? (
          <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
            {retryable ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onRetry(file)}
                loading={busyAction === 'retry'}
                disabled={busyAction !== null}
                aria-label={`重试 ${title}`}
              >
                {busyAction === 'retry' ? null : <RotateCcw className="size-3.5" aria-hidden="true" />}
                重试
              </Button>
            ) : null}
            <Button
              variant={deleteFailed ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => onDelete(file)}
              loading={busyAction === 'delete'}
              disabled={busyAction !== null || (file.status === 'deleting' && !deleteFailed)}
              aria-label={deleting ? `${title} 正在删除` : deleteFailed ? `重试删除 ${title}` : `删除 ${title}`}
            >
              {deleting ? null : <Trash2 className="size-3.5" aria-hidden="true" />}
              {deleting ? '删除中…' : deleteFailed ? '重试删除' : '删除'}
            </Button>
            {deleting && busyAction !== 'delete' ? (
              <span className="text-[11px] leading-4 text-quiet">已提交，等待相框下次同步</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  )
}
