import { useEffect, useMemo, useRef, useState } from 'react'
import { Upload } from 'lucide-react'
import { Button, InlineNotice, Modal } from '../ui'
import { LibraryPhotoPicker } from '../gallery/LibraryPhotoPicker'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { fmtBytes } from '../../lib/format'
import {
  E6R1_FRAME_BYTES,
  STORAGE_SPACE_SAFETY_MARGIN_BYTES,
  type StorageCapacity,
} from '../../lib/storage'
import type { DeviceStorageFile, DeviceStorageInfo, MediaAsset } from '../../lib/types'

interface UploadFailure {
  assetId: string
  title: string
  message: string
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError'
}

export function DeviceStorageUploadModal({
  open,
  deviceId,
  storage,
  items,
  capacity,
  onClose,
  onChanged,
}: {
  open: boolean
  deviceId: string
  storage: DeviceStorageInfo
  items: DeviceStorageFile[]
  capacity: StorageCapacity
  onClose: () => void
  onChanged: () => void
}) {
  const toast = useToast()
  const [selected, setSelected] = useState<Map<string, MediaAsset>>(() => new Map())
  const [failures, setFailures] = useState<UploadFailure[]>([])
  const [summary, setSummary] = useState<{ succeeded: number; failed: number } | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const aliveRef = useRef(true)
  const submittingRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const maxSelectable = Math.max(0, capacity.slotsAvailable)
  const selectedIds = useMemo(() => new Set(selected.keys()), [selected])
  const excludedIds = useMemo(
    () => new Set(items.map((item) => item.asset_id).filter((id): id is string => !!id)),
    [items],
  )
  const blockedReason = capacity.uploadBlockedReason
  const overLimit = selected.size > maxSelectable
  const canSubmit = selected.size > 0 && !submitting && !blockedReason && !overLimit
  const pickerDisabled = submitting || !!blockedReason
  const submitLabel = submitting
    ? progress
      ? `正在提交 ${Math.min(progress.done + 1, progress.total)} / ${progress.total}`
      : '正在提交…'
    : selected.size > 0
      ? `提交 ${selected.size} 张到储存卡`
      : '提交到储存卡'

  function closeIfIdle() {
    if (!submitting) onClose()
  }

  function handleSelection(next: Set<string>, assets?: MediaAsset[]) {
    if (submitting) return
    setSelected((prev) => {
      const updated = new Map(prev)
      for (const id of Array.from(updated.keys())) {
        if (!next.has(id)) updated.delete(id)
      }
      for (const asset of assets ?? []) {
        if (next.has(asset.id)) updated.set(asset.id, asset)
      }
      return updated
    })
    setFormError(null)
  }

  async function submit() {
    if (submittingRef.current) return
    if (blockedReason) {
      setFormError(blockedReason)
      return
    }
    if (overLimit) {
      setFormError(`当前最多可提交 ${maxSelectable} 张，已选 ${selected.size} 张，请取消多余的选择。`)
      return
    }
    const queue = Array.from(selected.values())
    if (queue.length === 0) {
      setFormError('请先从我的图库勾选至少一张照片。')
      return
    }

    submittingRef.current = true
    setSubmitting(true)
    setFormError(null)
    setFailures([])
    setSummary(null)
    setProgress({ done: 0, total: queue.length, current: queue[0].title || '未命名照片' })

    const ac = new AbortController()
    abortRef.current = ac
    const base = `/devices/${encodeURIComponent(deviceId)}/storage/files`
    const succeededIds: string[] = []
    const failed: UploadFailure[] = []
    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (!aliveRef.current) return
        const asset = queue[i]
        setProgress({ done: i, total: queue.length, current: asset.title || '未命名照片' })
        try {
          await api.post(base, { asset_id: asset.id }, { signal: ac.signal })
          succeededIds.push(asset.id)
        } catch (err) {
          if (isAbortError(err)) break
          failed.push({
            assetId: asset.id,
            title: asset.title || '未命名照片',
            message: errorMessage(err),
          })
        }
        if (aliveRef.current) {
          setProgress({ done: i + 1, total: queue.length, current: '' })
        }
      }
      if (!aliveRef.current) return

      setSelected((prev) => {
        const next = new Map(prev)
        for (const id of succeededIds) next.delete(id)
        return next
      })
      setFailures(failed)
      setSummary({ succeeded: succeededIds.length, failed: failed.length })
      if (succeededIds.length > 0) onChanged()

      if (failed.length === 0 && succeededIds.length === queue.length) {
        toast.success(
          `已提交 ${succeededIds.length} 张照片`,
          '已加入上传队列；等待相框下次同步，写入并上报后才会显示为「已在卡中」。',
        )
        onClose()
        return
      }
      if (failed.length > 0) {
        toast.push({
          tone: succeededIds.length > 0 ? 'warn' : 'error',
          title:
            succeededIds.length > 0
              ? `已提交 ${succeededIds.length} 张，${failed.length} 张未提交`
              : '照片没有提交成功',
          description: '未成功的照片仍保留勾选，可查看弹窗里的原因后重试。',
        })
      }
    } finally {
      submittingRef.current = false
      abortRef.current = null
      if (aliveRef.current) {
        setSubmitting(false)
        setProgress(null)
      }
    }
  }

  return (
    <Modal
      open={open}
      onClose={closeIfIdle}
      title="选择照片传入储存卡"
      description="平台会生成 E6R1 六色成片再传入储存卡，不是复制原始照片；任务排队后等待相框下次同步，写入并上报后才会显示「已在卡中」。"
      size="lg"
      dismissible={!submitting}
      footer={
        <>
          <Button variant="ghost" onClick={closeIfIdle} disabled={submitting}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={submitting} disabled={!canSubmit}>
            {submitting ? null : <Upload className="size-4" aria-hidden="true" />}
            {submitLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5 rounded-[18px] squircle bg-canvas px-3.5 py-3 text-[12px] leading-5 text-muted sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-5">
          <span>
            平台照片：<strong className="tabular font-medium text-ink">{items.length} / {storage.library_limit} 张</strong>
          </span>
          <span>
            已选：<strong className="tabular font-medium text-ink">{selected.size} / {maxSelectable} 张</strong>
          </span>
          <span>
            整张卡可用：
            <strong className="tabular font-medium text-ink">
              {capacity.freeBytes !== null ? fmtBytes(capacity.freeBytes) : '等待上报'}
            </strong>
          </span>
        </div>

        <p className="text-[12px] leading-5 text-quiet">
          每张六色成片约 {fmtBytes(E6R1_FRAME_BYTES)}，写卡另需约 {fmtBytes(STORAGE_SPACE_SAFETY_MARGIN_BYTES)} 空间安全余量。只显示我的图库；已在平台照片库或队列中的照片不会重复出现，失败或缺失请用卡片上的「重试」。
        </p>

        {blockedReason ? (
          <InlineNotice tone="warn" title="现在不能上传">
            {blockedReason}
          </InlineNotice>
        ) : null}
        {overLimit ? (
          <InlineNotice tone="warn" title="已选照片超过当前名额">
            当前最多可提交 {maxSelectable} 张，已选 {selected.size} 张，请取消多余的选择。
          </InlineNotice>
        ) : null}
        {formError ? (
          <InlineNotice tone="danger" title="无法提交">
            {formError}
          </InlineNotice>
        ) : null}

        {submitting ? (
          <div
            role="status"
            aria-live="polite"
            className="rounded-[16px] squircle bg-info-soft px-3.5 py-3 text-[12px] leading-5 text-info"
          >
            {progress
              ? `正在逐张提交 ${Math.min(progress.done + 1, progress.total)} / ${progress.total}${progress.current ? `：${progress.current}` : ''}`
              : '正在准备提交…'}
            <p className="mt-0.5 opacity-80">已成功的照片不会因为后面的失败而撤回；请保持窗口打开直到提交结束。</p>
          </div>
        ) : null}

        {summary && summary.succeeded > 0 ? (
          <InlineNotice tone="success" title={`已提交 ${summary.succeeded} 张`}>
            已加入上传队列；等待相框下次同步，写入并上报后才会显示「已在卡中」。
            {summary.failed > 0 ? '未成功的照片仍保留勾选，可稍后重试。' : ''}
          </InlineNotice>
        ) : null}
        {failures.length > 0 ? (
          <InlineNotice tone="danger" title={`${failures.length} 张没有提交成功`}>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              {failures.map((failure) => (
                <li key={failure.assetId}>
                  <span className="font-medium">{failure.title}</span>：{failure.message}
                </li>
              ))}
            </ul>
          </InlineNotice>
        ) : null}

        <fieldset disabled={pickerDisabled} className="m-0 min-w-0 border-0 p-0">
          <LibraryPhotoPicker
            selectedIds={selectedIds}
            onChange={handleSelection}
            excludedIds={excludedIds}
            mineOnly
            maxSelected={maxSelectable}
            excludedEmptyHint="我的图库里的照片都已经在平台照片库或上传队列中了；失败或缺失的照片请在列表卡片上点「重试」。"
          />
        </fieldset>
      </div>
    </Modal>
  )
}
