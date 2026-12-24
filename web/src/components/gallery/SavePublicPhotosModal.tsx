import { useMemo, useState, type FormEvent } from 'react'
import { BookmarkPlus } from 'lucide-react'
import { Button, Field, Input, InlineNotice, Modal, Select } from '../ui'
import { Thumb } from '../Thumb'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { useAsync } from '../../lib/hooks'
import type { Album, MediaAsset } from '../../lib/types'

type AlbumWithItems = Album & { items?: MediaAsset[] }

const MAX_PER_REQUEST = 500

function collectionDescription(sourceLabel: string): string {
  return `收藏自公共相册「${sourceLabel}」。照片仅引用原图，不复制文件，不占用个人存储空间。`
}

async function appendItems(albumId: string, assetIds: string[]): Promise<AlbumWithItems> {
  let last: AlbumWithItems | null = null
  for (let start = 0; start < assetIds.length; start += MAX_PER_REQUEST) {
    last = await api.post<AlbumWithItems>(`/albums/${albumId}/items`, {
      asset_ids: assetIds.slice(start, start + MAX_PER_REQUEST),
    })
  }
  if (!last) throw new Error('没有可保存的照片')
  return last
}

export function SavePublicPhotosModal({
  items,
  sourceLabel,
  defaultAlbumName,
  onClose,
  onSaved,
}: {
  items: MediaAsset[]
  sourceLabel: string
  defaultAlbumName: string
  onClose: () => void
  onSaved?: () => void
}) {
  const toast = useToast()
  const destinationsQ = useAsync(
    (signal) => api.get<{ items: Album[] }>('/albums', { signal }),
    'save-public-photos-destinations',
  )
  const ownAlbums = useMemo(
    () => (destinationsQ.data?.items ?? []).filter((album) => !album.is_system && album.can_edit),
    [destinationsQ.data],
  )
  const [destination, setDestination] = useState<'new' | 'existing'>('new')
  const [newName, setNewName] = useState(defaultAlbumName.slice(0, 120))
  const [targetId, setTargetId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const effectiveTargetId = targetId || ownAlbums[0]?.id || ''
  const selectedTarget = ownAlbums.find((album) => album.id === effectiveTargetId)
  const assetIds = useMemo(() => Array.from(new Set(items.map((item) => item.id))), [items])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    setError(null)
    if (assetIds.length === 0) {
      setError('这个相册里还没有可以保存的照片。')
      return
    }
    if (destination === 'new') {
      const cleanName = newName.trim()
      if (!cleanName) {
        setError('请填写新相册名称。')
        return
      }
      setSaving(true)
      let created: AlbumWithItems | null = null
      try {
        created = await api.post<AlbumWithItems>('/albums', {
          name: cleanName,
          description: collectionDescription(sourceLabel),
        })
        const updated = await appendItems(created.id, assetIds)
        toast.success('已保存到个人相册', `「${updated.name}」已收藏 ${assetIds.length} 张公共照片，仅引用原图，不占个人存储空间。`)
        onSaved?.()
        onClose()
      } catch (err) {
        if (created) {
          try {
            await api.delete(`/albums/${created.id}`)
          } catch {
            // The error below is the useful one; leave cleanup best-effort.
          }
        }
        const message = errorMessage(err)
        setError(message)
        toast.error('保存到我的相册失败', message)
      } finally {
        setSaving(false)
      }
      return
    }

    if (!effectiveTargetId) {
      setError('请选择要加入的个人相册，或新建一本。')
      return
    }
    setSaving(true)
    try {
      const beforeCount = selectedTarget?.item_count ?? 0
      const updated = await appendItems(effectiveTargetId, assetIds)
      const added = Math.max(0, updated.item_count - beforeCount)
      const skipped = Math.max(0, assetIds.length - added)
      toast.success(
        `已加入「${updated.name}」`,
        `新增 ${added} 张引用照片，不占个人存储空间。${skipped > 0 ? `其中 ${skipped} 张已经在相册中，未重复添加。` : ''}`,
      )
      onSaved?.()
      onClose()
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast.error('加入相册失败', message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="保存到我的相册"
      description={`从公共相册「${sourceLabel}」引用收藏，不复制文件，也不占用个人存储空间。`}
      size="lg"
      dismissible={!saving}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" type="submit" form="save-public-photos-form" loading={saving} disabled={assetIds.length === 0}>
            <BookmarkPlus className="size-4" aria-hidden="true" />
            {destination === 'new' ? '新建并保存' : '加入相册'}
          </Button>
        </>
      }
    >
      <form id="save-public-photos-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <div className="flex items-start gap-3 rounded-[20px] squircle bg-canvas p-3.5">
          <Thumb
            src={items[0]?.thumbnail_url || undefined}
            alt={items[0]?.title || '待保存的公共照片'}
            rounded="rounded-[12px]"
            className="size-16 shrink-0 bg-chip"
          />
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-ink">
              {assetIds.length === 1 ? '保存 1 张公共照片' : `保存 ${assetIds.length} 张公共照片`}
            </p>
            <p className="mt-0.5 break-words text-[12px] leading-5 text-muted">来自「{sourceLabel}」</p>
            <p className="mt-0.5 text-[11px] leading-4 text-quiet">只建立引用关系：不复制原图，不增加你的存储配额。</p>
          </div>
        </div>

        <InlineNotice tone="info" title="收藏后仍保留公共相册来源">
          公共相册更新或下架某张照片后，个人相册里的引用也会随权限变化；你自己的照片和已加入的个人相册不受影响。
        </InlineNotice>

        <div className="flex flex-wrap gap-2" role="group" aria-label="保存到个人相册的方式">
          <button
            type="button"
            aria-pressed={destination === 'new'}
            onClick={() => setDestination('new')}
            className={`h-9 rounded-full px-3.5 text-[12px] font-medium transition-colors ${
              destination === 'new' ? 'bg-ink text-white' : 'bg-chip text-muted hover:text-ink'
            }`}
          >
            新建个人相册
          </button>
          <button
            type="button"
            aria-pressed={destination === 'existing'}
            disabled={destinationsQ.loading || ownAlbums.length === 0}
            onClick={() => setDestination('existing')}
            className={`h-9 rounded-full px-3.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              destination === 'existing' ? 'bg-ink text-white' : 'bg-chip text-muted hover:text-ink'
            }`}
          >
            加入已有相册{ownAlbums.length > 0 ? `（${ownAlbums.length}）` : ''}
          </button>
        </div>

        {destination === 'new' ? (
          <Field label="新相册名称" htmlFor="save-public-new-album-name" required hint="最多 120 个字符，可稍后在相册页重命名。">
            <Input
              id="save-public-new-album-name"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              maxLength={120}
              placeholder="例如：我收藏的浮世绘"
              autoComplete="off"
              data-autofocus
              autoFocus
            />
          </Field>
        ) : destinationsQ.loading ? (
          <div className="skeleton h-11 rounded-[14px]" />
        ) : destinationsQ.error && !destinationsQ.data ? (
          <p role="alert" className="rounded-[14px] squircle bg-warn-soft px-3.5 py-2.5 text-[12px] text-warn">
            个人相册列表加载失败：{errorMessage(destinationsQ.error)}。
            <button type="button" className="ml-1 font-medium text-link underline" onClick={destinationsQ.reload}>
              重试
            </button>
          </p>
        ) : ownAlbums.length === 0 ? (
          <p className="rounded-[14px] squircle bg-canvas px-3.5 py-3 text-[12px] leading-5 text-muted">
            你还没有自己的相册，选择「新建个人相册」即可保存。
          </p>
        ) : (
          <Field label="目标个人相册" htmlFor="save-public-target-album" hint="新照片会追加到这本相册的末尾；已存在的照片不会重复添加。">
            <Select
              id="save-public-target-album"
              value={effectiveTargetId}
              onChange={(event) => setTargetId(event.target.value)}
            >
              {ownAlbums.map((album) => (
                <option key={album.id} value={album.id}>
                  {album.name}（{album.item_count} 张）
                </option>
              ))}
            </Select>
          </Field>
        )}

        {error ? (
          <p role="alert" className="rounded-[14px] squircle bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  )
}
