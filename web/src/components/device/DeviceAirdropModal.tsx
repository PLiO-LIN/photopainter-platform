import { useEffect, useMemo, useState } from 'react'
import { Check, Image as ImageIcon, Mic, Search, SendHorizontal, X } from 'lucide-react'
import { Button, ErrorState, Field, InlineNotice, Input, Modal, Select, Textarea } from '../ui'
import { Thumb } from '../Thumb'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { cx } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { MediaAsset, VoiceClip } from '../../lib/types'

interface AirdropResult {
  accepted: boolean
  takeover_id: string
  status: string
  delivered_hint: boolean
  online: boolean
  message: string
}

export function DeviceAirdropModal({
  open,
  deviceId,
  deviceName,
  onClose,
  onSent,
}: {
  open: boolean
  deviceId: string
  deviceName: string
  onClose: () => void
  onSent: () => void
}) {
  const toast = useToast()
  const [assetId, setAssetId] = useState<string | null>(null)
  const [voiceId, setVoiceId] = useState<string>('')
  const [message, setMessage] = useState('')
  const [priority, setPriority] = useState('80')
  const [photoQuery, setPhotoQuery] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setAssetId(null)
    setVoiceId('')
    setMessage('')
    setPriority('80')
    setPhotoQuery('')
    setError(null)
  }, [open])

  const photosQ = useAsync(
    (signal) => api.get<{ items: MediaAsset[] }>('/media', { signal, query: { status: 'active', media_type: 'image', limit: 100 } }),
    'airdrop-photos',
    { enabled: open },
  )
  const voiceQ = useAsync((signal) => api.get<{ items: VoiceClip[] }>('/voice', { signal }), 'airdrop-voice', { enabled: open })

  const photos = useMemo(() => (photosQ.data?.items ?? []).filter((p) => p.status === 'active'), [photosQ.data])
  const clips = useMemo(() => (voiceQ.data?.items ?? []).filter((c) => c.status === 'ready'), [voiceQ.data])
  const filteredPhotos = useMemo(() => {
    const q = photoQuery.trim().toLowerCase()
    if (!q) return photos
    return photos.filter((p) => `${p.title || ''} ${p.story_text || ''} ${(p.tags || []).join(' ')}`.toLowerCase().includes(q))
  }, [photos, photoQuery])
  const selected = photos.find((p) => p.id === assetId) || null
  const selectedClip = clips.find((c) => c.id === voiceId) || null
  const canSubmit = !!selected || !!selectedClip || message.trim().length > 0

  async function submit() {
    if (!canSubmit) {
      setError('请至少选择一张照片、一段语音或写一句话。')
      return
    }
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const res = await api.post<AirdropResult>(`/devices/${deviceId}/airdrop`, {
        asset_id: assetId || undefined,
        voice_clip_id: voiceId || undefined,
        message: message.trim() || undefined,
        priority: Number(priority) || 80,
      })
      toast.success(res.delivered_hint ? '已通知在线相框' : '已排入相框的下一张队列', res.message || '屏幕刷新完成前不会标记为已显示。')
      onSent()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`投送给「${deviceName}」`}
      description="投送会进入相框的下一张队列（next-only），不会改动轮播配置。屏幕真正刷新并回执之前，不会被视为已显示。"
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={submitting} disabled={!canSubmit}>
            <SendHorizontal className="size-4" aria-hidden="true" />
            {submitting ? '正在投送…' : '投送到相框'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {error ? (
          <InlineNotice tone="danger" title="投送没有成功" action={<button type="button" onClick={() => setError(null)} aria-label="关闭错误提示" className="rounded-full p-1 hover:bg-black/5"><X className="size-4" aria-hidden="true" /></button>}>
            {error}
          </InlineNotice>
        ) : null}

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
                <ImageIcon className="size-4 text-icon" aria-hidden="true" />
                选择一张照片 <span className="text-[12px] font-normal text-quiet">（可选）</span>
              </p>
              <p className="mt-0.5 text-[12px] text-quiet">只显示图库中可用的图片；已选的会高亮，再点一次取消。</p>
            </div>
            {photos.length > 4 ? (
              <div className="relative w-[170px]">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-icon" aria-hidden="true" />
                <Input value={photoQuery} onChange={(e) => setPhotoQuery(e.target.value)} placeholder="筛选照片" aria-label="筛选投送照片" className="h-9 pr-7 pl-8 text-[13px]" />
                {photoQuery ? (
                  <button type="button" aria-label="清除照片筛选" onClick={() => setPhotoQuery('')} className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-icon hover:bg-chip">
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {photosQ.loading && !photosQ.data ? (
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton aspect-square rounded-[16px]" />
              ))}
            </div>
          ) : photosQ.error && !photosQ.data ? (
            <ErrorState compact error={photosQ.error} onRetry={photosQ.reload} title="照片列表没有加载出来" />
          ) : photos.length === 0 ? (
            <div className="rounded-[20px] bg-canvas px-4 py-5 text-center text-[13px] text-muted">
              图库里还没有照片，可以只投送一句话或一段语音。
            </div>
          ) : filteredPhotos.length === 0 ? (
            <div className="rounded-[20px] bg-canvas px-4 py-5 text-center text-[13px] text-muted">没有匹配「{photoQuery.trim()}」的照片。</div>
          ) : (
            <div className="scroll-slim grid max-h-[260px] grid-cols-4 gap-2 overflow-y-auto pr-1 sm:grid-cols-6">
              {filteredPhotos.map((p) => {
                const active = p.id === assetId
                return (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={active}
                    aria-label={`${active ? '取消选择' : '选择投送'}：${p.title || '未命名照片'}`}
                    title={p.title || '未命名照片'}
                    onClick={() => setAssetId(active ? null : p.id)}
                    className={cx(
                      'relative aspect-square overflow-hidden rounded-[16px] bg-chip transition-all',
                      active ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-white' : 'hover:opacity-90',
                    )}
                  >
                    <Thumb src={p.thumbnail_url || p.preview_url} alt={p.title || '照片'} rounded="rounded-[16px]" className="h-full w-full" />
                    {active ? (
                      <span className="absolute top-1.5 left-1.5 flex size-6 items-center justify-center rounded-full bg-primary text-black shadow-soft">
                        <Check className="size-3.5" aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          )}
          {selected ? (
            <div className="mt-2.5 flex items-center justify-between gap-3 rounded-[18px] bg-canvas px-3.5 py-2.5">
              <p className="min-w-0 truncate text-[13px] text-ink">
                已选照片：<span className="font-medium">{selected.title || '未命名照片'}</span>
              </p>
              <button type="button" onClick={() => setAssetId(null)} className="shrink-0 text-[12px] font-medium text-link hover:underline">
                取消选择
              </button>
            </div>
          ) : null}
        </div>

        <Field label="随照片送出一句话" htmlFor="airdrop-message" hint={`最多 500 字，当前 ${message.length} / 500。留空则只发送照片或语音。`}>
          <Textarea
            id="airdrop-message"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="例如：今天的晚霞很好看，想让你也看看。"
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="附带语音"
            htmlFor="airdrop-voice"
            hint={
              selectedClip
                ? `已选「${selectedClip.title}」${selectedClip.duration_ms ? ` · ${(selectedClip.duration_ms / 1000).toFixed(1)} 秒` : ''}`
                : voiceQ.loading && !voiceQ.data
                  ? '正在读取语音…'
                  : clips.length === 0
                    ? '还没有已就绪的语音。可以在照片详情里录制或上传语音。'
                    : '可选：随下一张画面播放的语音。'
            }
          >
            <Select id="airdrop-voice" value={voiceId} onChange={(e) => setVoiceId(e.target.value)} disabled={clips.length === 0}>
              <option value="">不附带语音</option>
              {clips.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title || '未命名语音'}
                  {c.duration_ms ? ` · ${(c.duration_ms / 1000).toFixed(1)}s` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="优先级" htmlFor="airdrop-priority" hint="数值越高越先被相框取走；普通投送为 80。">
            <Select id="airdrop-priority" value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option value="40">稍后（40）</option>
              <option value="80">普通（80）</option>
              <option value="100">最优先（100）</option>
            </Select>
          </Field>
        </div>

        <div className="flex items-start gap-2 rounded-[18px] bg-canvas px-3.5 py-3 text-[12px] leading-5 text-quiet">
          <Mic className="mt-0.5 size-3.5 shrink-0 text-icon" aria-hidden="true" />
          <p>投送记录会出现在本页的「投送队列」里，可以在相框取走之前撤回。相框休眠时不会立即显示，会在下次唤醒/同步时处理。</p>
        </div>
      </div>
    </Modal>
  )
}
