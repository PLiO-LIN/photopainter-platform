import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, HardDrive, ImagePlus, RefreshCw, Trash2 } from 'lucide-react'
import { Button, EmptyState, ErrorState, InlineNotice } from '../ui'
import { DeviceStorageFileCard, type StorageFileBusyAction } from './DeviceStorageFileCard'
import { DeviceStorageOverview } from './DeviceStorageOverview'
import { DeviceStorageUploadModal } from './DeviceStorageUploadModal'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { useAsync } from '../../lib/hooks'
import {
  STORAGE_INITIAL_PROBE_DELAY_MS,
  STORAGE_INITIAL_PROBES,
  hasActiveStorageWork,
  isStorageReportStale,
  storageCapacity,
  storagePollDelayMs,
} from '../../lib/storage'
import type { DeviceStorageFile, DeviceStorageResponse, StorageAcceptedResponse } from '../../lib/types'

const EMPTY_STORAGE_FILES: DeviceStorageFile[] = []

function StoragePanelSkeleton() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-live="polite" aria-label="正在加载储存卡状态">
      <span className="sr-only">正在加载储存卡状态…</span>
      <div className="flex flex-col gap-3">
        <div className="skeleton h-6 w-40 rounded-full" />
        <div className="skeleton h-4 w-full max-w-[520px] rounded-full" />
      </div>
      <div className="rounded-[24px] squircle bg-surface p-4 shadow-soft md:p-5">
        <div className="flex items-center gap-3">
          <div className="skeleton size-10 rounded-[14px]" />
          <div className="flex-1">
            <div className="skeleton h-4 w-32 rounded-full" />
            <div className="skeleton mt-2 h-3 w-44 rounded-full" />
          </div>
        </div>
        <div className="skeleton mt-5 h-5 w-52 rounded-full" />
        <div className="skeleton mt-3 h-2 w-full rounded-full" />
        <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="skeleton h-[76px] rounded-[16px]" />
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 3 }).map((_, index) => (
          <div key={index} className="skeleton aspect-[4/3] rounded-[22px]" />
        ))}
      </div>
    </div>
  )
}

export function DeviceStoragePanel({ deviceId }: { deviceId: string }) {
  const toast = useToast()
  const confirm = useConfirm()
  const [now, setNow] = useState(() => Date.now())
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [busyActions, setBusyActions] = useState<Record<string, StorageFileBusyAction>>({})
  const [clearing, setClearing] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [activePollCount, setActivePollCount] = useState(0)
  const [initialProbeBudget, setInitialProbeBudget] = useState(0)
  const bootRef = useRef(false)
  const devicePath = `/devices/${encodeURIComponent(deviceId)}/storage`

  const storageQ = useAsync(
    (signal) => api.get<DeviceStorageResponse>(devicePath, { signal }),
    `device-storage-${deviceId}`,
  )
  const {
    data,
    loading: storageLoading,
    error: storageError,
    reload: reloadStorage,
    setData: setStorageData,
  } = storageQ
  const storage = data?.storage ?? null
  const items = data?.items ?? EMPTY_STORAGE_FILES
  const canManage = data?.capabilities?.manage === true
  const capacity = useMemo(() => storageCapacity(storage, items), [storage, items])
  const hasActive = hasActiveStorageWork(storage, items)
  const hasClearable = items.some((item) => item.status !== 'deleting' || !!item.error_code)

  // Relative times and the "last reported" marker move forward without any network traffic.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // A panel opened against an old report gets a small, bounded catch-up, not endless polling.
  useEffect(() => {
    if (bootRef.current || !data) return
    bootRef.current = true
    if (isStorageReportStale(data.storage.reported_at, Date.now())) {
      setInitialProbeBudget(STORAGE_INITIAL_PROBES)
    }
  }, [data])

  // Active uploads/deletions poll with backoff; once nothing is active, polling stops.
  useEffect(() => {
    if (!hasActive) setActivePollCount(0)
  }, [hasActive])

  useEffect(() => {
    if (!data || storageLoading) return
    const active = hasActiveStorageWork(data.storage, data.items)
    if (!active && initialProbeBudget <= 0) return
    const delay = active ? storagePollDelayMs(activePollCount) : STORAGE_INITIAL_PROBE_DELAY_MS
    const timer = window.setTimeout(() => {
      if (active) setActivePollCount((count) => count + 1)
      else setInitialProbeBudget((count) => Math.max(0, count - 1))
      reloadStorage()
    }, delay)
    return () => window.clearTimeout(timer)
  }, [data, hasActive, initialProbeBudget, activePollCount, storageLoading, reloadStorage])

  useEffect(() => {
    if (!storageLoading) setManualRefreshing(false)
  }, [storageLoading])

  const refreshAfterChange = useCallback(() => {
    setActivePollCount(0)
    reloadStorage()
  }, [reloadStorage])

  const manualRefresh = useCallback(() => {
    setManualRefreshing(true)
    setActivePollCount(0)
    reloadStorage()
  }, [reloadStorage])

  async function deleteFile(file: DeviceStorageFile) {
    const deleteFailed = file.status === 'deleting' && !!file.error_code
    if (!canManage || busyActions[file.id] || (file.status === 'deleting' && !deleteFailed)) return
    const title = file.title?.trim() || '未命名照片'
    const ok = await confirm({
      title: `从储存卡删除「${title}」？`,
      message: (
        <div className="flex flex-col gap-2">
          <p>只删除平台照片库里的这条记录，以及储存卡平台目录中的这张六色成片。</p>
          <p>
            不会删除平台图库里的原图，也不会扫描或删除储存卡里的其他文件；离线轮播缓存不受影响。相框会在下次同步时执行；相框离线或卡未就绪时，删除会先排队。
          </p>
        </div>
      ),
      confirmLabel: '删除照片',
      tone: 'danger',
    })
    if (!ok) return
    setBusyActions((prev) => ({ ...prev, [file.id]: 'delete' }))
    try {
      const res = await api.delete<StorageAcceptedResponse & { status?: string }>(
        `${devicePath}/files/${encodeURIComponent(file.id)}`,
      )
      if (res?.accepted === false) {
        toast.error('删除请求未被接受', res.message || '请稍后重试。')
        return
      }
      if (res?.status === 'cancelled') {
        toast.info('已从上传队列移除', '这张照片还没有传给相框，已直接取消。')
        setStorageData((prev) =>
          prev ? { ...prev, items: prev.items.filter((item) => item.id !== file.id) } : prev,
        )
        refreshAfterChange()
        return
      }
      toast.info('已提交删除请求', '等待相框下次同步执行；完成前这条记录会显示为「删除中」，列表会自动刷新。')
      setStorageData((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) =>
                item.id === file.id ? { ...item, status: 'deleting', error_code: null } : item,
              ),
            }
          : prev,
      )
      refreshAfterChange()
    } catch (err) {
      toast.error('删除没有提交', errorMessage(err))
    } finally {
      setBusyActions((prev) => {
        if (!(file.id in prev)) return prev
        const next = { ...prev }
        delete next[file.id]
        return next
      })
    }
  }

  async function retryFile(file: DeviceStorageFile) {
    if (!canManage || busyActions[file.id]) return
    const title = file.title?.trim() || '未命名照片'
    setBusyActions((prev) => ({ ...prev, [file.id]: 'retry' }))
    try {
      await api.post(`${devicePath}/files/${encodeURIComponent(file.id)}/retry`)
      toast.info(`已重新提交「${title}」`, '等待相框下次同步写入；相框写入并上报后才会显示为「已在卡中」。')
      setStorageData((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) =>
                item.id === file.id ? { ...item, status: 'queued', error_code: null } : item,
              ),
            }
          : prev,
      )
      refreshAfterChange()
    } catch (err) {
      toast.error('重试没有提交', errorMessage(err))
    } finally {
      setBusyActions((prev) => {
        if (!(file.id in prev)) return prev
        const next = { ...prev }
        delete next[file.id]
        return next
      })
    }
  }

  async function clearAll() {
    if (!canManage || clearing || items.length === 0 || !hasClearable) return
    const count = items.length
    const ok = await confirm({
      title: '清空平台照片库？',
      message: (
        <div className="flex flex-col gap-2">
          <p>将删除平台照片库里的全部 {count} 条记录，并请相框清理储存卡上的平台托管目录。</p>
          <p>
            <strong className="font-medium text-ink">只清平台托管目录：</strong>
            不会扫描、修改或删除储存卡里的其他文件；不会清离线轮播缓存，也不会删除平台图库里的原图。
          </p>
          <p>提交后相框会在下次同步时领取清理任务；相框离线或储存卡未就绪时会继续等待，且提交后无法逐张恢复。</p>
        </div>
      ),
      confirmLabel: `清空 ${count} 张`,
      cancelLabel: '取消',
      tone: 'danger',
    })
    if (!ok) return
    setClearing(true)
    try {
      const res = await api.post<StorageAcceptedResponse>(`${devicePath}/clear`, { confirm: true })
      if (res?.accepted === false) {
        toast.error('清空请求未被接受', res.message || '请稍后重试。')
        return
      }
      toast.info('已提交清空请求', '等待相框下次同步清理；完成前照片会显示为「删除中」，列表会自动刷新。')
      setStorageData((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) => ({ ...item, status: 'deleting', error_code: null })),
            }
          : prev,
      )
      refreshAfterChange()
    } catch (err) {
      toast.error('清空没有提交', errorMessage(err))
    } finally {
      setClearing(false)
    }
  }

  if (storageLoading && !data) return <StoragePanelSkeleton />
  if (storageError && !data) {
    return <ErrorState error={storageError} onRetry={manualRefresh} title="储存卡状态没有加载出来" />
  }
  if (!data || !storage) return null

  const showBlockedReason = canManage && !!capacity.uploadBlockedReason
  const canOpenPicker = canManage && capacity.slotsAvailable > 0 && !capacity.uploadBlockedReason
  const showClear = canManage && items.length > 0 && (clearing || hasClearable)

  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="storage-panel-title" className="flex flex-col gap-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-[12px] squircle bg-surface text-ink shadow-soft">
                <HardDrive className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
              </span>
              <h2 id="storage-panel-title" className="text-[19px] leading-7 font-[450] text-ink">
                储存卡照片
              </h2>
            </div>
            <p className="mt-1.5 max-w-[64ch] text-[13px] leading-5 text-quiet text-pretty">
              平台把六色已成片的画面传入储存卡，不是把原始文件拷进去。这里只管理平台照片库，不扫描或删除卡里的其他文件。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canManage ? (
              <Button
                variant="primary"
                onClick={() => setPickerOpen(true)}
                disabled={!canOpenPicker}
                aria-describedby={showBlockedReason ? 'storage-upload-blocked' : undefined}
              >
                <ImagePlus className="size-4" aria-hidden="true" />
                从图库选择照片
              </Button>
            ) : null}
            <Button variant="secondary" onClick={manualRefresh} loading={manualRefreshing}>
              {manualRefreshing ? null : <RefreshCw className="size-4" aria-hidden="true" />}
              刷新状态
            </Button>
          </div>
        </div>

        {showBlockedReason ? (
          <p
            id="storage-upload-blocked"
            role="note"
            className="flex items-start gap-2 rounded-[14px] squircle bg-warn-soft px-3.5 py-2.5 text-[12px] leading-5 text-warn"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{capacity.uploadBlockedReason}</span>
          </p>
        ) : null}

        {!canManage ? (
          <InlineNotice tone="neutral" title="只读查看">
            当前账号可以查看储存卡状态与照片列表；上传、删除、重试和清空需要设备管理权限。
          </InlineNotice>
        ) : null}
      </section>

      {storageError ? (
        <InlineNotice
          tone="danger"
          title="储存卡状态刷新失败"
          action={
            <Button variant="secondary" size="sm" onClick={manualRefresh}>
              重新加载
            </Button>
          }
        >
          {errorMessage(storageError)} 下方是上一次成功获取的数据，可能已经过期。
        </InlineNotice>
      ) : null}

      <DeviceStorageOverview storage={storage} capacity={capacity} now={now} />

      <section aria-labelledby="storage-library-title" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            <h3 id="storage-library-title" className="text-[15px] leading-5 font-medium text-ink">
              平台照片库
            </h3>
            <p className="mt-0.5 text-[12px] leading-5 text-quiet">
              共 {items.length} 张{hasActive ? ' · 等待相框下次同步，列表会自动刷新' : ''}
              。相框写入并上报后才会显示为「已在卡中」。
            </p>
          </div>
          {showClear ? (
            <Button
              variant="ghost"
              size="sm"
              className="text-danger hover:bg-danger-soft"
              onClick={() => void clearAll()}
              loading={clearing}
              disabled={clearing || !hasClearable}
            >
              {clearing ? null : <Trash2 className="size-3.5" aria-hidden="true" />}
              清空平台照片库
            </Button>
          ) : null}
        </div>

        {items.length === 0 ? (
          <EmptyState
            icon={HardDrive}
            compact
            title="平台照片库还是空的"
            description="从图库选择照片后，平台会把六色已成片传入储存卡。这里只管理平台照片库，不会扫描卡内其他文件，也不等同于离线轮播缓存。"
            action={
              canOpenPicker ? (
                <Button variant="primary" size="sm" onClick={() => setPickerOpen(true)}>
                  <ImagePlus className="size-4" aria-hidden="true" />
                  从图库选择照片
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((file) => (
              <DeviceStorageFileCard
                key={file.id}
                file={file}
                canManage={canManage}
                busyAction={busyActions[file.id] ?? null}
                onRetry={(target) => void retryFile(target)}
                onDelete={(target) => void deleteFile(target)}
              />
            ))}
          </div>
        )}
      </section>

      {pickerOpen ? (
        <DeviceStorageUploadModal
          open={pickerOpen}
          deviceId={deviceId}
          storage={storage}
          items={items}
          capacity={capacity}
          onClose={() => setPickerOpen(false)}
          onChanged={refreshAfterChange}
        />
      ) : null}
    </div>
  )
}
