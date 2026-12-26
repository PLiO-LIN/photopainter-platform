import { useState } from 'react'
import { Link } from 'react-router-dom'
import { RefreshCw, Smartphone } from 'lucide-react'
import { Button, EmptyState, ErrorState, InlineNotice, Modal } from '../ui'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { useAsync } from '../../lib/hooks'
import { devicePresence, presenceLabel } from '../../lib/devicePresence'
import type { Album, DeviceConfigResponse, DeviceSummary } from '../../lib/types'

type DevicePlaybackStatus = {
  device: DeviceSummary
  inQueue: boolean
  weight: number
}

const ROLE_LABEL: Record<string, string> = {
  owner: '我的相框',
  manager: '我可管理',
}

export function AlbumPlaybackModal({ album, onClose }: { album: Album; onClose: () => void }) {
  const toast = useToast()
  const [busyId, setBusyId] = useState<string | null>(null)
  const statusQ = useAsync(async (signal) => {
    const res = await api.get<{ items: DeviceSummary[] }>('/devices', { signal })
    const manageable = res.items.filter((device) => device.role === 'owner' || device.role === 'manager')
    const rows = await Promise.all(
      manageable.map(async (device): Promise<DevicePlaybackStatus> => {
        const cfg = await api.get<DeviceConfigResponse>(`/devices/${device.id}/config`, { signal })
        const source = (cfg.settings?.playback?.sources ?? []).find((item) => item.album_id === album.id)
        return { device, inQueue: !!source, weight: Number(source?.weight ?? 1) }
      }),
    )
    return rows
  }, `album-playback-devices:${album.id}`)

  async function toggle(device: DeviceSummary, inQueue: boolean) {
    if (busyId) return
    setBusyId(device.id)
    try {
      if (inQueue) {
        await api.delete(`/devices/${device.id}/albums/${album.id}`)
        toast.success('已移出轮播', `「${album.name}」不再作为「${device.name}」的轮播来源。`)
      } else {
        const result = await api.post<{ ok: boolean; album_id: string; config_version?: number }>(
          `/devices/${device.id}/albums`,
          { album_id: album.id },
        )
        toast.success(
          '已加入相框轮播',
          `「${album.name}」已加入「${device.name}」的轮播来源${typeof result.config_version === 'number' ? `（配置 v${result.config_version}）` : ''}，相框会按现有轮播设置选片。`,
        )
      }
      statusQ.reload()
    } catch (err) {
      toast.error(inQueue ? '移出轮播失败' : '加入轮播失败', errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const rows = statusQ.data ?? []
  return (
    <Modal
      open
      onClose={onClose}
      title="让相框轮播这个相册"
      description={`「${album.name}」 · ${album.item_count} 张照片`}
      size="md"
      footer={<Button variant="secondary" onClick={onClose}>关闭</Button>}
    >
      <div className="flex flex-col gap-4">
        <InlineNotice tone="info" title="加入后会自动进入轮播队列">
          相框下次同步时会从这些照片里选下一张；不会改变相册内容，也不会立即替换当前画面。间隔、顺序和权重可在「设备 → 切图间隔与轮播 → 轮播规则」里调整。
        </InlineNotice>

        {statusQ.loading && !statusQ.data ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 2 }).map((_, index) => (
              <div key={index} className="skeleton h-16 rounded-[18px]" />
            ))}
          </div>
        ) : statusQ.error && !statusQ.data ? (
          <ErrorState compact error={statusQ.error} onRetry={statusQ.reload} title="相框列表没有加载出来" />
        ) : rows.length === 0 ? (
          <EmptyState
            compact
            icon={Smartphone}
            title="还没有可管理的相框"
            description="需要先配对自己的相框，或接受他人的管理员邀请，才能把相册加入设备轮播。"
            action={
              <Link to="/pair" className="inline-flex h-10 items-center rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                去配对相框
              </Link>
            }
          />
        ) : (
          <div className="flex flex-col gap-2">
            {rows.map(({ device, inQueue, weight }) => (
              <div key={device.id} className="flex flex-wrap items-center gap-3 rounded-[18px] squircle bg-canvas p-3.5">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-[13px] squircle bg-surface text-ink shadow-soft">
                  <Smartphone className="size-[18px]" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-medium text-ink">{device.name}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] leading-4 text-quiet">
                    <span className="inline-flex items-center gap-1">
                      <span className={`size-1.5 rounded-full ${devicePresence(device) === 'online' ? 'bg-success' : devicePresence(device) === 'sleeping' ? 'bg-warn' : 'bg-quiet/50'}`} aria-hidden="true" />
                      {presenceLabel(devicePresence(device))}
                    </span>
                    <span>{ROLE_LABEL[device.role] || '可管理'}</span>
                    <span className={inQueue ? 'font-medium text-success' : ''}>
                      {inQueue ? `轮播中 · 权重 ${Number.isInteger(weight) ? weight : weight.toFixed(1)}` : '未加入轮播'}
                    </span>
                  </p>
                </div>
                <Button
                  variant={inQueue ? 'secondary' : 'primary'}
                  size="sm"
                  loading={busyId === device.id}
                  disabled={busyId !== null}
                  onClick={() => void toggle(device, inQueue)}
                >
                  {inQueue ? '移出轮播' : '加入轮播'}
                </Button>
              </div>
            ))}
          </div>
        )}

        {statusQ.error && statusQ.data ? (
          <button
            type="button"
            onClick={statusQ.reload}
            className="inline-flex items-center justify-center gap-1.5 text-[12px] text-danger hover:underline"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新轮播状态失败，点击重试
          </button>
        ) : null}
      </div>
    </Modal>
  )
}
