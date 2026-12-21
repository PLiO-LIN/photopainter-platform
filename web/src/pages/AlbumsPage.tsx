import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Album as AlbumIcon, ArrowRight, Frame, Plus, Sparkles } from 'lucide-react'
import { Button, EmptyState, ErrorState, Field, Input, Modal, PageHeader, Textarea } from '../components/ui'
import { Thumb } from '../components/Thumb'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { Album } from '../lib/types'

export function CreateAlbumModal({ onClose, onCreated }: { onClose: () => void; onCreated: (album: Album) => void }) {
  const toast = useToast()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    setError(null)
    if (!name.trim()) {
      setError('给相册起个名字吧。')
      return
    }
    setSaving(true)
    try {
      const album = await api.post<Album>('/albums', { name: name.trim(), description: description.trim() })
      toast.success('相册已创建', `「${album.name}」现在可以添加照片了。`)
      onCreated(album)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="新建相册"
      description="用相册把同一个主题、同一段旅程或同一群人的照片放在一起，之后可以把它设为相框的轮播来源。"
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" type="submit" form="create-album-form" loading={saving}>
            <Plus className="size-4" aria-hidden="true" />
            创建相册
          </Button>
        </>
      }
    >
      <form id="create-album-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error ? (
          <div role="alert" className="rounded-card bg-danger-soft px-4 py-3 text-[13px] text-danger">
            {error}
          </div>
        ) : null}
        <Field label="相册名称" htmlFor="album-name" required>
          <Input id="album-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="例如：二〇二六的冬天" data-autofocus autoFocus />
        </Field>
        <Field label="描述（可选）" htmlFor="album-description" hint="最多 1000 字，会显示在相册标题下方。">
          <Textarea id="album-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} placeholder="这个相册收着什么？" />
        </Field>
      </form>
    </Modal>
  )
}

export default function AlbumsPage() {
  useDocumentTitle('相册')
  const navigate = useNavigate()
  const [createOpen, setCreateOpen] = useState(false)
  const albumsQ = useAsync((signal) => api.get<{ items: Album[] }>('/albums', { signal }), 'albums-list')
  const albums = albumsQ.data?.items ?? []

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        eyebrow="ALBUMS"
        title="相册"
        subtitle="把照片按主题收进相册里。相册既能成为相框轮播的来源，也能让同一段时光更有秩序。"
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" aria-hidden="true" />
            新建相册
          </Button>
        }
      />

      {albumsQ.loading && !albumsQ.data ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="rounded-card-lg bg-surface p-3 shadow-soft">
              <div className="skeleton aspect-[4/3] rounded-[26px]" />
              <div className="px-2 pt-4 pb-2">
                <div className="skeleton h-5 w-1/2 rounded-full" />
                <div className="skeleton mt-2 h-4 w-4/5 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : albumsQ.error && !albumsQ.data ? (
        <ErrorState error={albumsQ.error} onRetry={albumsQ.reload} title="相册列表没有加载出来" />
      ) : albums.length === 0 ? (
        <EmptyState
          icon={AlbumIcon}
          title="还没有相册"
          description="从一次旅行、一个季节或一群人开始。创建相册后，可以在图库批量选择照片加入，也可以把它绑定到相框轮播。"
          action={
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus className="size-4" aria-hidden="true" />
              创建第一个相册
            </Button>
          }
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
          {albums.map((al) => (
            <Link
              key={al.id}
              to={`/albums/${al.id}`}
              className="group flex flex-col rounded-card-lg bg-surface p-3 shadow-soft transition-all duration-300 hover:-translate-y-1 hover:shadow-float"
            >
              <div className="relative aspect-[4/3] overflow-hidden rounded-[26px] bg-chip">
                {al.cover_url ? (
                  <Thumb src={al.cover_url} alt={`${al.name} 封面`} rounded="rounded-[26px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.04]" />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_45%,#f5efe6)] text-[#2c4c62]">
                    <AlbumIcon className="size-8" strokeWidth={1.4} aria-hidden="true" />
                    <span className="text-[12px]">还没有封面照片</span>
                  </div>
                )}
                <span className="absolute top-3 left-3 rounded-full bg-black/35 px-3 py-1 text-[11px] text-white backdrop-blur-md">
                  {al.item_count} 张照片
                </span>
                {al.is_system ? (
                  <span className="absolute top-3 right-3 rounded-full bg-white/85 px-3 py-1 text-[11px] font-medium text-ink backdrop-blur">
                    系统相册
                  </span>
                ) : null}
              </div>
              <div className="flex flex-1 flex-col px-2 pt-4 pb-2">
                <div className="flex items-start justify-between gap-3">
                  <h2 className="text-[20px] leading-7 font-[440] tracking-[-0.01em] text-ink">{al.name}</h2>
                  <span className="mt-1 flex size-9 shrink-0 items-center justify-center rounded-full bg-chip text-ink transition-all duration-300 group-hover:bg-primary">
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 min-h-[40px] text-[13px] leading-5 text-muted">
                  {al.description || '还没有描述。点开相册，可以补充这段时光的说明。'}
                </p>
                <div className="mt-3 flex items-center gap-2 text-[12px] text-quiet">
                  <span>更新于 {timeAgo(al.updated_at)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fmtDateTime(al.created_at)} 创建</span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}

      {albums.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-card bg-surface/70 px-5 py-4 text-[13px] leading-5 text-muted sm:flex-row sm:items-center sm:gap-4">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/45 text-ink">
            <Sparkles className="size-4" aria-hidden="true" />
          </span>
          <p className="flex-1">
            想改变相框轮播的内容？把相册绑定为某台设备的轮播来源即可。也可以在设备详情页把相册里的照片投送到相框。
          </p>
          <Link to="/devices" className="inline-flex h-9 shrink-0 items-center gap-1.5 self-start rounded-full bg-chip px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong sm:self-auto">
            <Frame className="size-4" aria-hidden="true" />
            管理设备
          </Link>
        </div>
      ) : null}

      {createOpen ? (
        <CreateAlbumModal
          onClose={() => setCreateOpen(false)}
          onCreated={(album) => {
            setCreateOpen(false)
            albumsQ.reload()
            navigate(`/albums/${album.id}`)
          }}
        />
      ) : null}
    </div>
  )
}
