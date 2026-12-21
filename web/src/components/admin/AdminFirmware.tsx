import { useMemo, useState, type FormEvent } from 'react'
import { AlertTriangle, ArrowUpCircle, Cpu, Download, History, Pause, Play, Plus, RefreshCw, RotateCcw, Square, Trash2, Upload } from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, Modal, SectionHeader, Select, Textarea, ToggleRow } from '../ui'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, apiUpload, errorMessage } from '../../lib/api'
import { fmtBytes, fmtDateTime } from '../../lib/format'
import { useAsync } from '../../lib/hooks'

interface Release {
  id: string
  version: string
  hardware_model: string
  partition: string
  sha256: string
  byte_size: number
  min_battery_percent: number
  require_charging: boolean
  force: boolean
  release_notes: string
  status: string
  created_at: string
  published_at: string | null
  revoked_at: string | null
}
interface Rollout {
  id: string
  release_id: string
  release_version: string | null
  name: string
  status: string
  canary_percent: number
  target_group_ids: string[]
  created_at: string
  started_at: string | null
  completed_at: string | null
  states: Record<string, number>
  device_count: number
}
interface RolloutDevice {
  id: string
  device_id: string
  device_name: string | null
  state: string
  version: string | null
  progress: number | null
  last_error: string | null
  offered_at: string | null
  updated_at: string | null
  completed_at: string | null
}

const RELEASE_STATUS: Record<string, { label: string; tone: 'success' | 'neutral' | 'danger' | 'warn' }> = {
  published: { label: '已发布', tone: 'success' },
  revoked: { label: '已撤销', tone: 'danger' },
  draft: { label: '草稿', tone: 'neutral' },
}
const ROLLOUT_STATUS: Record<string, { label: string; tone: 'sky' | 'success' | 'warn' | 'danger' | 'neutral' }> = {
  draft: { label: '草稿', tone: 'neutral' },
  active: { label: '进行中', tone: 'success' },
  paused: { label: '已暂停', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'danger' },
  completed: { label: '已完成', tone: 'sky' },
}
const DEVICE_STATE_LABEL: Record<string, string> = {
  pending: '待下发',
  offered: '已告知',
  downloading: '下载中',
  verifying: '校验中',
  trial: '试运行',
  success: '已成功',
  failed: '失败',
  skipped: '已跳过',
  cancelled: '已取消',
}

function RolloutDevices({ rolloutId }: { rolloutId: string }) {
  const q = useAsync((signal) => api.get<{ items: RolloutDevice[] }>(`/admin/firmware/rollouts/${rolloutId}/devices`, { signal }), `admin-rollout-devices-${rolloutId}`)
  const items = q.data?.items ?? []
  return (
    <div>
      {q.loading && !q.data ? (
        <div className="flex flex-col gap-2">
          <div className="skeleton h-12 rounded-[16px]" />
          <div className="skeleton h-12 rounded-[16px]" />
        </div>
      ) : q.error && !q.data ? (
        <ErrorState compact error={q.error} onRetry={q.reload} title="灰度设备列表没有加载出来" />
      ) : items.length === 0 ? (
        <p className="rounded-[20px] bg-canvas px-4 py-5 text-center text-[12px] text-muted">这台灰度还没有命中设备。设备在下一次同步并上报当前槽位与电量后，若满足条件就会被纳入。可以把 canary 百分比设为 100 并确认有在线且电量充足的设备。</p>
      ) : (
        <div className="scroll-slim overflow-x-auto rounded-[20px] bg-canvas">
          <table className="w-full min-w-[720px] border-collapse text-left text-[12px]">
            <thead>
              <tr className="text-[11px] text-quiet">
                <th scope="col" className="px-3.5 py-2.5 font-normal">设备</th>
                <th scope="col" className="px-3 py-2.5 font-normal">状态</th>
                <th scope="col" className="px-3 py-2.5 font-normal">版本 / 进度</th>
                <th scope="col" className="px-3 py-2.5 font-normal">最近错误</th>
                <th scope="col" className="px-3.5 py-2.5 font-normal">更新时间</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id} className="border-t border-[#eeeae5] align-top">
                  <td className="px-3.5 py-2.5">
                    <span className="block font-medium text-ink">{d.device_name || '未命名设备'}</span>
                    <span className="block font-mono text-[10px] text-quiet">{d.device_id.slice(0, 12)}</span>
                  </td>
                  <td className="px-3 py-2.5">
                    <Badge tone={d.state === 'success' ? 'success' : d.state === 'failed' ? 'danger' : d.state === 'trial' || d.state === 'verifying' || d.state === 'downloading' ? 'warn' : 'neutral'}>{DEVICE_STATE_LABEL[d.state] || d.state}</Badge>
                  </td>
                  <td className="tabular px-3 py-2.5 text-muted">
                    {d.version || '—'}
                    {d.progress !== null && d.progress !== undefined ? ` · ${d.progress}%` : ''}
                  </td>
                  <td className="max-w-[220px] px-3 py-2.5 text-[11px] break-words text-danger">{d.last_error || '—'}</td>
                  <td className="px-3.5 py-2.5 text-[11px] text-muted">
                    {d.updated_at ? `${fmtDateTime(d.updated_at)}` : '—'}
                    {d.completed_at ? <span className="block text-quiet">完成于 {fmtDateTime(d.completed_at)}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export function AdminFirmware() {
  const toast = useToast()
  const confirm = useConfirm()
  const releasesQ = useAsync((signal) => api.get<{ items: Release[] }>('/admin/firmware/releases', { signal }), 'admin-releases')
  const rolloutsQ = useAsync((signal) => api.get<{ items: Rollout[] }>('/admin/firmware/rollouts', { signal }), 'admin-rollouts')
  const releases = useMemo(() => releasesQ.data?.items ?? [], [releasesQ.data])
  const rollouts = useMemo(() => rolloutsQ.data?.items ?? [], [rolloutsQ.data])
  const publishedReleases = useMemo(() => releases.filter((r) => r.status === 'published' && !r.revoked_at), [releases])

  // upload modal
  const [uploadOpen, setUploadOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [version, setVersion] = useState('')
  const [partition, setPartition] = useState('ota_1')
  const [minBattery, setMinBattery] = useState('50')
  const [requireCharging, setRequireCharging] = useState(false)
  const [force, setForce] = useState(false)
  const [notes, setNotes] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  // rollout modal
  const [rolloutOpen, setRolloutOpen] = useState(false)
  const [rReleaseId, setRReleaseId] = useState('')
  const [rName, setRName] = useState('')
  const [rCanary, setRCanary] = useState('100')
  const [rGroups, setRGroups] = useState('')
  const [rSaving, setRSaving] = useState(false)
  const [rError, setRError] = useState<string | null>(null)

  const [actionBusy, setActionBusy] = useState<string | null>(null)
  const [downloadBusy, setDownloadBusy] = useState<string | null>(null)
  const [devicesRollout, setDevicesRollout] = useState<Rollout | null>(null)

  function openUpload() {
    setFile(null)
    setVersion('')
    setPartition('ota_1')
    setMinBattery('50')
    setRequireCharging(false)
    setForce(false)
    setNotes('')
    setUploadError(null)
    setUploadOpen(true)
  }

  async function uploadRelease(e: FormEvent) {
    e.preventDefault()
    if (uploading) return
    if (!file) {
      setUploadError('请选择要上传的固件 .bin 文件。')
      return
    }
    const v = version.trim()
    if (!/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v)) {
      setUploadError('版本号需为语义化版本，例如 1.2.0 或 1.3.0-beta.1。')
      return
    }
    const minB = Number(minBattery)
    if (!Number.isInteger(minB) || minB < 0 || minB > 100) {
      setUploadError('最低电量需为 0–100 的整数。')
      return
    }
    setUploading(true)
    setUploadError(null)
    try {
      const fd = new FormData()
      fd.append('file', file, file.name)
      fd.append('version', v)
      fd.append('partition', partition)
      fd.append('min_battery_percent', String(minB))
      fd.append('require_charging', String(requireCharging))
      fd.append('force', String(force))
      fd.append('release_notes', notes.trim())
      await apiUpload<Release>('/admin/firmware/releases', fd)
      toast.success('固件已发布', `版本 ${v} 已签名并发布到目标槽位 ${partition}；可创建灰度发布让设备开始升级。`)
      setUploadOpen(false)
      releasesQ.reload()
    } catch (err) {
      setUploadError(errorMessage(err))
    } finally {
      setUploading(false)
    }
  }

  async function revokeRelease(r: Release) {
    const ok = await confirm({
      title: `撤销固件 ${r.version}？`,
      message: '撤销后，该版本不能再用于新的灰度，正在使用它的草稿/进行中/暂停中的灰度会被自动取消。已经升级到该版本的设备不会自动回退。',
      confirmLabel: '撤销版本',
      tone: 'danger',
    })
    if (!ok) return
    setActionBusy(`release:${r.id}:revoke`)
    try {
      await api.post<Release>(`/admin/firmware/releases/${r.id}/revoke`)
      toast.success('固件版本已撤销')
      releasesQ.reload()
      rolloutsQ.reload()
    } catch (err) {
      toast.error('撤销失败', errorMessage(err))
    } finally {
      setActionBusy(null)
    }
  }

  async function downloadRelease(r: Release) {
    if (downloadBusy) return
    setDownloadBusy(r.id)
    try {
      const res = await api.get<{ url: string }>(`/admin/firmware/releases/${r.id}/download`)
      if (res?.url) {
        window.open(res.url, '_blank', 'noopener,noreferrer')
        toast.info('已生成临时下载链接', '下载链接有效期为 10 分钟，请尽快保存文件。')
      } else {
        toast.error('下载失败', '服务端没有返回下载地址。')
      }
    } catch (err) {
      toast.error('下载失败', errorMessage(err))
    } finally {
      setDownloadBusy(null)
    }
  }

  function openRollout(releaseId = '') {
    setRReleaseId(releaseId || publishedReleases[0]?.id || '')
    setRName('')
    setRCanary('100')
    setRGroups('')
    setRError(null)
    setRolloutOpen(true)
  }

  async function createRollout(e: FormEvent) {
    e.preventDefault()
    if (rSaving) return
    if (!rReleaseId) {
      setRError('请选择一个已发布的固件版本。')
      return
    }
    const name = rName.trim()
    if (!name) {
      setRError('请填写灰度名称，例如「夜间小范围验证」。')
      return
    }
    const canary = Number(rCanary)
    if (!Number.isInteger(canary) || canary < 1 || canary > 100) {
      setRError('灰度比例需为 1–100 的整数；默认 100 表示全部符合条件的设备。')
      return
    }
    const groups = rGroups
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    setRSaving(true)
    setRError(null)
    try {
      await api.post<Rollout>('/admin/firmware/rollouts', { release_id: rReleaseId, name, canary_percent: canary, target_group_ids: groups })
      toast.success('灰度发布已创建', '当前为草稿状态；确认无误后点击「启动」才会开始向设备下发。')
      setRolloutOpen(false)
      rolloutsQ.reload()
    } catch (err) {
      setRError(errorMessage(err))
    } finally {
      setRSaving(false)
    }
  }

  async function rolloutAction(r: Rollout, action: 'start' | 'pause' | 'resume' | 'cancel') {
    if (actionBusy) return
    const labels = { start: '启动', pause: '暂停', resume: '恢复', cancel: '取消' }
    if (action === 'start' || action === 'cancel') {
      const ok = await confirm({
        title: `${labels[action]}灰度「${r.name}」？`,
        message:
          action === 'start'
            ? `启动后，平台会在设备下次同步时评估 OTA 条件（当前运行槽位需与发布的目标槽位相反、电量与充电条件满足、灰度比例命中），符合条件的设备会开始下载并升级固件 ${r.release_version || ''}。升级过程可能需要几分钟，期间相框可能重启。`
            : '取消后，尚未完成升级的设备会停止后续 OTA 下发；已升级完成的设备不会回退。该操作不可撤销，如需继续请重新创建灰度。',
        confirmLabel: action === 'start' ? '启动灰度' : '取消灰度',
        tone: action === 'cancel' ? 'danger' : 'default',
      })
      if (!ok) return
    }
    setActionBusy(`${r.id}:${action}`)
    try {
      await api.post<Rollout>(`/admin/firmware/rollouts/${r.id}/${action}`)
      toast.success(`${labels[action]}成功`, action === 'start' ? '设备会在下一次同步时评估并开始 OTA。' : '')
      rolloutsQ.reload()
      if (action === 'start') releasesQ.reload()
    } catch (err) {
      toast.error(`${labels[action]}失败`, errorMessage(err))
      rolloutsQ.reload()
    } finally {
      setActionBusy(null)
    }
  }

  function refreshAll() {
    releasesQ.reload()
    rolloutsQ.reload()
  }

  const loading = (releasesQ.loading && !releasesQ.data) || (rolloutsQ.loading && !rolloutsQ.data)
  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <div className="skeleton h-[280px] rounded-card-lg" />
        <div className="skeleton h-[220px] rounded-card-lg" />
      </div>
    )
  }
  if ((releasesQ.error && !releasesQ.data) || (rolloutsQ.error && !rolloutsQ.data)) {
    return (
      <div className="rounded-card-lg bg-surface p-5 shadow-soft">
        <ErrorState error={releasesQ.error || rolloutsQ.error} onRetry={refreshAll} title="固件 OTA 数据没有加载出来" />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <ArrowUpCircle className="size-4.5 text-icon" aria-hidden="true" />
              固件发布
            </span>
          }
          subtitle="上传签名的 ESP32 OTA 固件并发布。平台会校验固件格式、签名与大小上限；同一版本号未撤销前不能重复发布。固件包属于平台级存储，不计入个人配额。"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={refreshAll} loading={(releasesQ.loading || rolloutsQ.loading) && !!(releasesQ.data || rolloutsQ.data)}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
              <Button variant="primary" size="sm" onClick={openUpload}>
                <Upload className="size-4" aria-hidden="true" />
                发布新固件
              </Button>
            </div>
          }
        />

        <div className="mt-4">
          <InlineNotice tone="info" title="目标槽位怎么选？">
            <span className="font-medium">目标槽位是设备要写入的「非活动」槽位，不是设备当前运行的槽位。</span> 新出厂设备运行在 <code className="font-mono text-[11px]">ota_0</code>，应发布到 <code className="font-mono text-[11px]">ota_1</code>（默认）；如果设备当前运行在 <code className="font-mono text-[11px]">ota_1</code>，则要发布到 <code className="font-mono text-[11px]">ota_0</code>。平台只会在设备上报的当前槽位与目标槽位相反时才下发 OTA；硬件型号固定为 <code className="font-mono text-[11px]">esp32s3-photopainter-e6</code>，上传时无需选择。如果给错槽位，设备会因槽位不匹配而无法升级。
          </InlineNotice>
        </div>

        {releases.length === 0 ? (
          <div className="mt-4 rounded-[24px] bg-canvas px-5 py-8 text-center">
            <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-surface text-quiet shadow-soft">
              <Cpu className="size-5" strokeWidth={1.4} aria-hidden="true" />
            </span>
            <p className="mt-3 text-[15px] font-medium text-ink">还没有发布任何固件</p>
            <p className="mx-auto mt-1 max-w-[54ch] text-[12px] leading-5 text-muted">固件上传后会经过格式校验、哈希与签名，再发布为可用的 OTA 版本。发布后还需要创建一个灰度发布并启动，设备才会收到升级。</p>
            <Button variant="primary" size="sm" className="mt-3" onClick={openUpload}>
              <Upload className="size-3.5" aria-hidden="true" />
              发布第一个固件
            </Button>
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {releases.map((r) => {
              const st = RELEASE_STATUS[r.status] || { label: r.status, tone: 'neutral' as const }
              return (
                <div key={r.id} className="rounded-[22px] bg-canvas px-3.5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                      <Cpu className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-[220px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        固件 {r.version}
                        <Badge tone={st.tone} dot>
                          {st.label}
                        </Badge>
                        <Badge tone={r.partition === 'ota_0' ? 'warn' : 'sky'}>目标槽位 {r.partition}</Badge>
                        {r.require_charging ? <Badge tone="neutral">需充电</Badge> : null}
                        {r.force ? <Badge tone="danger">强制升级</Badge> : null}
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">最低电量 {r.min_battery_percent}%</span>
                      </p>
                      {r.release_notes ? <p className="mt-1.5 text-[12px] leading-5 whitespace-pre-wrap text-muted">{r.release_notes}</p> : null}
                      <p className="mt-1.5 text-[11px] leading-4 text-quiet">
                        硬件 {r.hardware_model} · {fmtBytes(r.byte_size)} · SHA-256 <span className="font-mono" title={r.sha256}>{r.sha256.slice(0, 16)}…</span>
                        {r.published_at ? ` · 发布于 ${fmtDateTime(r.published_at)}` : ` · 创建于 ${fmtDateTime(r.created_at)}`}
                        {r.revoked_at ? ` · 撤销于 ${fmtDateTime(r.revoked_at)}` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => void downloadRelease(r)} loading={downloadBusy === r.id}>
                        <Download className="size-3.5" aria-hidden="true" />
                        下载
                      </Button>
                      {r.status === 'published' && !r.revoked_at ? (
                        <>
                          <Button variant="primary" size="sm" onClick={() => openRollout(r.id)}>
                            <Play className="size-3.5" aria-hidden="true" />
                            创建灰度
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => void revokeRelease(r)} loading={actionBusy === `release:${r.id}:revoke`}>
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            撤销
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {releasesQ.error && releasesQ.data ? <p className="mt-2 text-[12px] text-warn">刷新固件列表失败：{errorMessage(releasesQ.error)}</p> : null}
      </section>

      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <History className="size-4.5 text-icon" aria-hidden="true" />
              灰度发布
            </span>
          }
          subtitle="灰度控制哪些设备可以收到某个固件版本。设备在下一次同步时上报槽位、电量并评估资格；进度与失败原因可以在「设备」里查看。"
          action={
            <Button variant="primary" size="sm" onClick={() => openRollout()} disabled={publishedReleases.length === 0}>
              <Plus className="size-4" aria-hidden="true" />
              创建灰度
            </Button>
          }
        />
        {rollouts.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-6 text-center text-[12px] leading-5 text-muted">
            {publishedReleases.length === 0 ? '还没有已发布的固件。先在上方发布一个固件版本，再创建灰度发布。' : '还没有灰度发布。点击「创建灰度」，选择已发布的固件版本并设置灰度比例（默认 100%）。'}
          </p>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {rollouts.map((r) => {
              const st = ROLLOUT_STATUS[r.status] || { label: r.status, tone: 'neutral' as const }
              const busy = (a: string) => actionBusy === `${r.id}:${a}`
              const canStart = r.status === 'draft'
              const canPause = r.status === 'active'
              const canResume = r.status === 'paused'
              const canCancel = r.status === 'draft' || r.status === 'active' || r.status === 'paused'
              const stateEntries = Object.entries(r.states || {})
              return (
                <div key={r.id} className="rounded-[22px] bg-canvas px-3.5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-[220px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        {r.name}
                        <Badge tone={st.tone} dot>
                          {st.label}
                        </Badge>
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">固件 {r.release_version || r.release_id.slice(0, 8)}</span>
                        <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] font-normal text-quiet">canary {r.canary_percent}%</span>
                      </p>
                      <p className="mt-1 text-[11px] leading-4 text-quiet">
                        创建于 {fmtDateTime(r.created_at)}
                        {r.started_at ? ` · 启动于 ${fmtDateTime(r.started_at)}` : ' · 尚未启动'}
                        {r.completed_at ? ` · 完成于 ${fmtDateTime(r.completed_at)}` : ''}
                        {' '}· 目标分组：{r.target_group_ids.length ? r.target_group_ids.map((g) => g.slice(0, 8)).join(', ') : '全部分组'}
                      </p>
                      <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                        <span>命中设备 {r.device_count} 台</span>
                        {stateEntries.length > 0
                          ? stateEntries.map(([s, c]) => (
                              <span key={s} className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted">
                                {DEVICE_STATE_LABEL[s] || s} {c}
                              </span>
                            ))
                          : null}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canStart ? (
                        <Button variant="primary" size="sm" onClick={() => void rolloutAction(r, 'start')} loading={busy('start')} disabled={actionBusy !== null}>
                          <Play className="size-3.5" aria-hidden="true" />
                          启动
                        </Button>
                      ) : null}
                      {canPause ? (
                        <Button variant="secondary" size="sm" onClick={() => void rolloutAction(r, 'pause')} loading={busy('pause')} disabled={actionBusy !== null}>
                          <Pause className="size-3.5" aria-hidden="true" />
                          暂停
                        </Button>
                      ) : null}
                      {canResume ? (
                        <Button variant="primary" size="sm" onClick={() => void rolloutAction(r, 'resume')} loading={busy('resume')} disabled={actionBusy !== null}>
                          <RotateCcw className="size-3.5" aria-hidden="true" />
                          恢复
                        </Button>
                      ) : null}
                      {canCancel ? (
                        <Button variant="ghost" size="sm" onClick={() => void rolloutAction(r, 'cancel')} loading={busy('cancel')} disabled={actionBusy !== null}>
                          <Square className="size-3.5" aria-hidden="true" />
                          取消
                        </Button>
                      ) : null}
                      <Button variant="secondary" size="sm" onClick={() => setDevicesRollout(r)}>
                        设备
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {rolloutsQ.error && rolloutsQ.data ? <p className="mt-2 text-[12px] text-warn">刷新灰度列表失败：{errorMessage(rolloutsQ.error)}</p> : null}
      </section>

      {/* upload modal */}
      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="发布新固件"
        description="上传已编译的 ESP32 固件 .bin。平台会校验固件镜像格式、计算 SHA-256 并使用签名密钥生成签名清单；任一校验失败都不会发布。"
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setUploadOpen(false)} disabled={uploading}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="firmware-form" loading={uploading}>
              <Upload className="size-4" aria-hidden="true" />
              {uploading ? '正在上传与签名…' : '发布固件'}
            </Button>
          </>
        }
      >
        <form id="firmware-form" onSubmit={uploadRelease} className="flex flex-col gap-4">
          {uploadError ? (
            <InlineNotice tone="danger" title="固件没有发布">
              {uploadError}
            </InlineNotice>
          ) : null}
          <div>
            <p className="mb-1.5 text-[12px] font-medium text-muted">固件文件（.bin）</p>
            <input
              type="file"
              accept=".bin,application/octet-stream"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              aria-label="选择固件文件"
              className="block w-full cursor-pointer rounded-full bg-canvas px-4 py-2 text-[12px] text-muted file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-primary file:px-3.5 file:py-1.5 file:text-[12px] file:font-medium file:text-black hover:file:bg-primary-deep"
            />
            <p className="mt-1 px-1 text-[11px] leading-4 text-quiet">{file ? `已选择：${file.name}（${fmtBytes(file.size)}）` : '最大大小由服务器 OTA 槽位配置决定；过大的文件会被拒绝。'}</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="版本号" htmlFor="fw-version" hint="语义化版本，例如 1.2.0 或 1.3.0-beta.1；未撤销的相同版本不能重复发布。" required>
              <Input id="fw-version" value={version} onChange={(e) => setVersion(e.target.value)} maxLength={40} placeholder="例如：1.2.0" autoFocus data-autofocus />
            </Field>
            <Field
              label="目标槽位"
              htmlFor="fw-partition"
              hint="设备会从「当前运行的槽位」升级到「另一个槽位」。选错会导致设备无法升级。"
              required
            >
              <Select id="fw-partition" value={partition} onChange={(e) => setPartition(e.target.value)}>
                <option value="ota_1">ota_1（设备当前在 ota_0）</option>
                <option value="ota_0">ota_0（设备当前在 ota_1）</option>
              </Select>
            </Field>
            <Field label="最低电量（%）" htmlFor="fw-min-battery" hint="0–100；电量低于此值的设备不会开始 OTA。默认 50。">
              <Input id="fw-min-battery" type="number" min={0} max={100} step={1} value={minBattery} onChange={(e) => setMinBattery(e.target.value)} />
            </Field>
            <Field label="硬件型号（固定）" hint="由服务端固定为当前签名/烧录策略对应的硬件；无需也不能在表单中选择。">
              <Input value="esp32s3-photopainter-e6" readOnly disabled className="opacity-70" />
            </Field>
          </div>
          <div className="grid gap-2 rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="要求正在充电" description="开启后，只有正在充电的设备才会被允许开始升级，降低升级途中断电的风险。" checked={requireCharging} onChange={setRequireCharging} />
            <ToggleRow label="强制升级" description="开启后，平台可能忽略最低电量等部分前置条件（仍会校验槽位与硬件）。请仅在确有必要时使用。" checked={force} onChange={setForce} />
          </div>
          <Field label="发布说明（可选）" htmlFor="fw-notes" hint="最多 2000 字，会显示在发布列表与设备 OTA 状态中。">
            <Textarea id="fw-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} rows={3} placeholder="这一版改进了什么、修复了哪些问题…" />
          </Field>
          <InlineNotice tone="warn" title="发布 ≠ 已升级">
            发布固件只代表版本可供灰度使用。还需要创建一个灰度发布并「启动」，设备在下一次同步且满足条件时才会开始下载、校验、试运行与切换槽位。升级期间相框可能重启或短暂离线。
          </InlineNotice>
        </form>
      </Modal>

      {/* rollout modal */}
      <Modal
        open={rolloutOpen}
        onClose={() => setRolloutOpen(false)}
        title="创建灰度发布"
        description="创建后为草稿状态，需要手动启动。同一个固件版本同时只能有一个未结束的灰度（draft / active / paused）。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRolloutOpen(false)} disabled={rSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="rollout-form" loading={rSaving}>
              创建灰度（草稿）
            </Button>
          </>
        }
      >
        <form id="rollout-form" onSubmit={createRollout} className="flex flex-col gap-4">
          {rError ? (
            <InlineNotice tone="danger" title="灰度没有创建成功">
              {rError}
            </InlineNotice>
          ) : null}
          <Field label="固件版本" htmlFor="rollout-release" hint="只能选择已发布且未撤销的版本。" required>
            <Select id="rollout-release" value={rReleaseId} onChange={(e) => setRReleaseId(e.target.value)}>
              {publishedReleases.length === 0 ? <option value="">没有可用固件</option> : null}
              {publishedReleases.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.version} · 目标槽位 {r.partition} · 最低电量 {r.min_battery_percent}%
                </option>
              ))}
            </Select>
          </Field>
          <Field label="灰度名称" htmlFor="rollout-name" hint="最多 120 字，仅用于后台辨认。" required>
            <Input id="rollout-name" value={rName} onChange={(e) => setRName(e.target.value)} maxLength={120} placeholder="例如：1.2.0 全量灰度" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Canary 比例（%）" htmlFor="rollout-canary" hint="1–100，默认 100（全部符合条件设备）。较小比例用于小范围验证。">
              <Input id="rollout-canary" type="number" min={1} max={100} step={1} value={rCanary} onChange={(e) => setRCanary(e.target.value)} />
            </Field>
            <Field label="目标分组 ID（可选）" htmlFor="rollout-groups" hint="留空 = 全部分组。多个分组用逗号分隔；只能填写真实存在的设备分组 ID。">
              <Input id="rollout-groups" value={rGroups} onChange={(e) => setRGroups(e.target.value)} placeholder="留空表示全部分组" className="font-mono text-[12px]" />
            </Field>
          </div>
          <InlineNotice tone="info">
            设备命中条件：已激活且所属设备在目标分组内、当前运行槽位与固件的目标槽位相反、电量不低于最低电量（或满足要求充电/强制升级条件），并且通过 canary 百分比哈希筛选。灰度比例 100 仍受槽位与电量条件限制。
          </InlineNotice>
        </form>
      </Modal>

      {/* rollout devices modal */}
      <Modal
        open={!!devicesRollout}
        onClose={() => setDevicesRollout(null)}
        title={devicesRollout ? `灰度设备：${devicesRollout.name}` : '灰度设备'}
        description={devicesRollout ? `固件 ${devicesRollout.release_version || devicesRollout.release_id.slice(0, 8)} · canary ${devicesRollout.canary_percent}% · 共 ${devicesRollout.device_count} 台设备` : undefined}
        size="xl"
        footer={
          <Button variant="primary" onClick={() => setDevicesRollout(null)}>
            关闭
          </Button>
        }
      >
        {devicesRollout ? <RolloutDevices rolloutId={devicesRollout.id} /> : null}
      </Modal>

      <p className="flex items-start gap-1.5 px-1 text-[11px] leading-4 text-quiet">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        固件发布与灰度都会写入审计日志（admin.firmware.publish / admin.rollout.*）。OTA 的实际下发由设备端在下一次同步时按 eligibility 条件拉取；后台只负责生成可用的发布与灰度配置。
      </p>
    </div>
  )
}
