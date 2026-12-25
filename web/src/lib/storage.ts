import { fmtBytes } from './format'
import type {
  DeviceStorageFile,
  DeviceStorageInfo,
} from './types'

/**
 * One E6R1 display frame is always 800x480 at 4bpp plus its 32-byte header:
 * 32 + 192000 = 192032 bytes. The card library stores finished six-colour
 * frames, so this is the space each new platform-managed photo needs.
 */
export const E6R1_FRAME_BYTES = 192032

/**
 * The backend reserves headroom for FAT tables / temporary files before
 * accepting another upload (`CARD_SPACE_SAFETY_MARGIN_BYTES`). Keep the UI
 * budget aligned with that check so the button is disabled before a 409.
 */
export const STORAGE_SPACE_SAFETY_MARGIN_BYTES = 1024 * 1024

/** One accepted upload therefore needs at least this much reported free space. */
export const STORAGE_UPLOAD_HEADROOM_BYTES = E6R1_FRAME_BYTES + STORAGE_SPACE_SAFETY_MARGIN_BYTES

/** `reported_at` older than this is presented as "上次上报", never as live state. */
export const STORAGE_REPORT_FRESH_MS = 2 * 60 * 1000

/** How often to look for new frame reports while uploads/deletions are pending. */
export const STORAGE_POLL_DELAYS_MS = [3000, 5000, 10000, 20000, 30000] as const
export const STORAGE_INITIAL_PROBE_DELAY_MS = 4000
/** Bounded catch-up polls when the panel is first opened with an old report. */
export const STORAGE_INITIAL_PROBES = 2

export type StorageBadgeTone = 'neutral' | 'sky' | 'success' | 'warn' | 'danger' | 'info' | 'ink'

export const ACTIVE_STORAGE_FILE_STATUSES: ReadonlySet<string> = new Set(['queued', 'uploading', 'deleting'])

const STORAGE_ERROR_LABELS: Record<string, string> = {
  CARD_UNSUPPORTED: '相框尚未报告支持储存卡照片库，请更新固件或检查储存卡。',
  CARD_LIBRARY_FULL: '相框的储存卡照片库已满，请先删除不再需要的照片。',
  CARD_NO_SPACE: '储存卡可用空间不足，写入需要一张成片的空间与 FAT 安全余量，请先清理卡内空间。',
  CARD_PHOTO_EXISTS: '这张照片已经在储存卡照片库或上传队列中。',
  CARD_FILE_NOT_RETRYABLE: '只有失败或卡内缺失的照片可以重试，请刷新列表后再试。',
  CARD_CLEAR_NOT_CONFIRMED: '清空请求没有携带确认信息，请重新确认后再试。',
  CARD_SHA_MISMATCH: '卡内画面与平台记录的校验值不一致，请重试上传。',
  CARD_FILE_MISSING: '相框上报卡内找不到这张照片，可以重试重新传入。',
  CARD_STORE_FAILED: '相框写入储存卡失败，请稍后重试。',
  CARD_DELETE_FAILED: '相框没有完成删除，请稍后重试删除。',
  CARD_CLEAR_FAILED: '相框没有完成清空平台照片库，请稍后重试。',
  CARD_DELETE_UNCONFIRMED: '相框没有确认删除结果，请稍后刷新；如果仍显示删除中，可以再次删除。',
  CARD_CLEAR_UNCONFIRMED: '相框没有确认清空结果，请稍后刷新；如果仍显示删除中，可以再次清空。',
  COMMAND_EXPIRED: '相框超过 24 小时没有执行这条指令，请重新提交。',
  INVALID_STORAGE_REPORT: '相框上报的储存卡数据无效，请刷新状态、重连相框或更新固件。',
  FRAME_MISSING: '平台缺少这张照片的成片文件，无法传给相框，请删除后重新上传。',
  FRAME_NOT_CACHED: '相框还没有拿到这张成片，请稍后重试或重新上传。',
  FRAME_URL_EXPIRED: '成片下载地址已过期，请重试。',
  FRAME_DESC_MISSING: '相框没有收到画面描述，请重试。',
  FRAME_MISMATCH: '相框收到的画面与平台记录不一致，请重试。',
  SD_UNAVAILABLE: '储存卡暂不可用，请检查卡是否插好、相框是否已开机。',
  SD_NOT_PRESENT: '未检测到储存卡，请插入卡后重试。',
  SD_TIMEOUT: '读取储存卡超时，请重新插卡或更换储存卡。',
  SD_MOUNT_FAILED: '储存卡挂载失败，可尝试重新插卡或更换储存卡。',
  SD_NOT_MOUNTED: '储存卡尚未挂载，请重新插卡后再试。',
  SD_MOUNT_PATH_MISSING: '没有找到相框的储存卡挂载路径。',
  SD_UNMOUNT_FAILED: '未能正常卸载储存卡，请稍后重试。',
  SD_FULL_OR_IO: '储存卡空间不足或读写失败，请清理卡内空间后重试。',
  SD_WRITE_FAILED: '写入储存卡失败，请检查卡是否已满、只读或损坏。',
  SD_DELETE_FAILED: '从储存卡删除照片失败，请稍后重试。',
  SD_CLEAR_FAILED: '清空储存卡平台照片库失败，请稍后重试。',
  SD_INDEX_WRITE_FAILED: '平台照片库索引写入失败，卡内目录可能不完整。',
  SD_FS_INFO_FAILED: '读取储存卡容量失败，请重新插卡后再试。',
  SD_NO_MEMORY: '相框内存不足，暂时无法处理储存卡任务。',
  FRAME_SHA256: '下载的画面未通过 SHA-256 校验。',
  FRAME_SHA_MISMATCH: '卡内画面与平台记录不一致，请重试上传。',
  FRAME_HTTP: '相框下载画面时网络请求失败。',
  FRAME_DOWNLOAD: '相框下载画面中断，请检查网络后重试。',
  FRAME_SIZE: '画面文件大小不正确。',
  FRAME_DESC_INVALID: '平台返回的画面描述无效。',
  FRAME_OOM: '相框内存不足，无法接收画面。',
  LIBRARY_FULL: '平台照片库已满，请先删除不再需要的照片。',
  CACHE_SD_UNAVAILABLE: '相框无法访问储存卡上的轮播缓存。',
  CACHE_WRITE_FAILED: '写入轮播缓存失败。',
  CACHE_EMPTY: '相框上没有可用的轮播缓存。',
  DISPLAY_BUSY: '相框正在显示其他内容，请稍后重试。',
  DISPLAY_NOT_READY: '相框显示尚未就绪，请稍后重试。',
  DISPLAY_TIMEOUT: '相框显示操作超时，请稍后重试。',
}

export function storageErrorText(code: string | null | undefined): string {
  if (!code) return ''
  return STORAGE_ERROR_LABELS[code] || `相框返回了未识别的错误（${code}）。`
}

export function hasKnownStorageError(code: string | null | undefined): boolean {
  return !!code && !!STORAGE_ERROR_LABELS[code]
}

export function isActiveStorageStatus(status: string | null | undefined): boolean {
  return !!status && ACTIVE_STORAGE_FILE_STATUSES.has(status)
}

export function storageFileStatusMeta(status: string | null | undefined): { label: string; tone: StorageBadgeTone } {
  switch (status) {
    case 'queued':
      return { label: '排队', tone: 'info' }
    case 'uploading':
      return { label: '传输中', tone: 'sky' }
    case 'stored':
      return { label: '已在卡中', tone: 'success' }
    case 'failed':
      return { label: '失败', tone: 'danger' }
    case 'missing':
      return { label: '卡内缺失', tone: 'warn' }
    case 'deleting':
      return { label: '删除中', tone: 'warn' }
    default:
      return { label: status ? `未知状态（${status}）` : '未知状态', tone: 'neutral' }
  }
}

export function storageStateMeta(info: DeviceStorageInfo | null | undefined): { label: string; tone: StorageBadgeTone } {
  if (!info) return { label: '等待加载', tone: 'neutral' }
  // The backend reports supported=false when no card report has ever arrived,
  // so "unreported" must win over the supported flag.
  if (info.state === 'unreported') return { label: '等待上报', tone: 'neutral' }
  if (info.error_code === 'INVALID_STORAGE_REPORT') return { label: '上报异常', tone: 'danger' }
  if (!info.supported) return { label: '固件不支持', tone: 'warn' }
  switch (info.state) {
    case 'ready':
      return { label: '已就绪', tone: 'success' }
    case 'unmounted':
      return { label: '卡未挂载', tone: 'warn' }
    case 'error':
      return { label: '储存卡异常', tone: 'danger' }
    default:
      return { label: '等待上报', tone: 'neutral' }
  }
}

/** True when there is no usable report time or the report is older than the freshness window. */
export function isStorageReportStale(reportedAt: string | null | undefined, now = Date.now(), maxAgeMs = STORAGE_REPORT_FRESH_MS): boolean {
  if (!reportedAt) return true
  const t = new Date(reportedAt).getTime()
  if (!Number.isFinite(t)) return true
  return now - t > maxAgeMs
}

/**
 * Any queued/uploading/deleting file (or a non-zero pending counter) means the
 * panel should look again after a backoff. These timers only live while mounted.
 * A delete that failed (`deleting` + `error_code`) is terminal until the user
 * retries; the backend excludes it from `pending_deletions`, so it must not keep
 * the panel polling forever.
 */
export function hasActiveStorageWork(info: DeviceStorageInfo | null | undefined, items: readonly DeviceStorageFile[]): boolean {
  if (!info) return false
  if ((info.pending_uploads || 0) > 0 || (info.pending_deletions || 0) > 0) return true
  return items.some((item) => {
    if (!isActiveStorageStatus(item.status)) return false
    return !(item.status === 'deleting' && !!item.error_code)
  })
}

export function storagePollDelayMs(attempt: number): number {
  const index = Math.min(Math.max(0, Math.floor(attempt)), STORAGE_POLL_DELAYS_MS.length - 1)
  return STORAGE_POLL_DELAYS_MS[index]
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export interface StorageCapacity {
  /** Platform library records, which occupy one slot each. */
  managedCount: number
  storedCount: number
  libraryLimit: number
  remainingCount: number
  managedBytes: number
  totalBytes: number | null
  freeBytes: number | null
  usedBytes: number | null
  usedPercent: number | null
  remainingBySpace: number | null
  /** How many more photos this panel may submit right now. */
  slotsAvailable: number
  /** Why the upload action is blocked; null means the action (and quota) is available. */
  uploadBlockedReason: string | null
}

/**
 * Combines the two independent limits: the library's photo count and the
 * card's free space. `used_bytes` is for the whole card, while `managed_bytes`
 * is only the platform directory; neither value is substituted for the other.
 */
export function storageCapacity(
  info: DeviceStorageInfo | null | undefined,
  items: readonly DeviceStorageFile[],
): StorageCapacity {
  const managedCount = items.length
  const storedCount = items.filter((item) => item.status === 'stored').length
  const libraryLimit = finiteNumber(info?.library_limit) ?? 0
  const remainingCount = info ? Math.max(0, libraryLimit - managedCount) : 0
  const managedBytes = finiteNumber(info?.managed_bytes) ?? 0
  const totalBytes = finiteNumber(info?.total_bytes)
  const freeBytes = finiteNumber(info?.free_bytes)
  const reportedUsed = finiteNumber(info?.used_bytes)
  const usedBytes = reportedUsed ?? (totalBytes !== null && freeBytes !== null ? Math.max(0, totalBytes - freeBytes) : null)
  const usedPercent =
    totalBytes !== null && totalBytes > 0 && usedBytes !== null
      ? Math.max(0, Math.min(100, (usedBytes / totalBytes) * 100))
      : null
  const pendingUploads = Math.max(0, finiteNumber(info?.pending_uploads) ?? 0)
  // Pending uploads are already counted against the photo quota, but have not
  // reached FAT yet. Reserve their frames plus the backend's safety margin so
  // the UI never offers space that the next writes will consume.
  const spaceCommitted = pendingUploads * E6R1_FRAME_BYTES + STORAGE_SPACE_SAFETY_MARGIN_BYTES
  const remainingBySpace =
    freeBytes === null ? null : Math.max(0, Math.floor((freeBytes - spaceCommitted) / E6R1_FRAME_BYTES))
  const uploadReady =
    !!info && info.state === 'ready' && info.supported && info.error_code !== 'INVALID_STORAGE_REPORT'

  let uploadBlockedReason: string | null = null
  if (info) {
    if (info.state === 'unreported') {
      uploadBlockedReason =
        '相框尚未上报储存卡状态，暂时不能上传。请稍后刷新状态；如果相框固件较旧，请先更新到支持储存卡的版本。'
    } else if (info.error_code === 'INVALID_STORAGE_REPORT') {
      uploadBlockedReason = '相框上报的储存卡数据无效，暂时不能上传。请刷新状态、重连相框或更新固件后再试。'
    } else if (!info.supported) {
      uploadBlockedReason = '当前固件不支持储存卡照片库，请先把相框固件更新到支持储存卡的版本。'
    } else if (info.state === 'unmounted') {
      uploadBlockedReason = '储存卡未挂载，插好并挂载储存卡后才能上传新照片。'
    } else if (info.state === 'error') {
      uploadBlockedReason = '储存卡状态异常，请按上方提示处理后重试。'
    } else if (info.state !== 'ready') {
      uploadBlockedReason = '储存卡尚未就绪，暂时不能上传新照片。'
    } else if (remainingCount <= 0) {
      uploadBlockedReason = `平台照片库已达 ${libraryLimit} 张上限，请先删除不再需要的照片。`
    } else if (freeBytes === null) {
      uploadBlockedReason = '相框还没有上报储存卡可用空间，暂时不能上传。请稍后刷新状态。'
    } else if (remainingBySpace !== null && remainingBySpace <= 0) {
      if (pendingUploads > 0) {
        uploadBlockedReason = `还有 ${pendingUploads} 张照片待上传，加上写卡的 FAT 安全余量后，当前可用空间已放不下更多照片；请等待上传完成或先清理卡内空间。`
      } else {
        uploadBlockedReason = `储存卡可用空间须至少保留约 ${fmtBytes(STORAGE_UPLOAD_HEADROOM_BYTES)}（一张 E6R1 成片加 FAT 安全余量），当前可用 ${fmtBytes(freeBytes)}，请先清理卡内空间。`
      }
    }
  }
  const slotsAvailable =
    uploadReady && !uploadBlockedReason ? Math.min(remainingCount, remainingBySpace ?? 0) : 0

  return {
    managedCount,
    storedCount,
    libraryLimit,
    remainingCount,
    managedBytes,
    totalBytes,
    freeBytes,
    usedBytes,
    usedPercent,
    remainingBySpace,
    slotsAvailable,
    uploadBlockedReason,
  }
}
