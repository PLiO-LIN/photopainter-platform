import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Album as AlbumIcon, ArrowRight, Plus } from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, Field, Input, Modal, PageHeader, Textarea } from '../components/ui'
import { Thumb } from '../components/Thumb'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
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
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" type="submit" form="create-album-form" loading={saving}>
            <Plus className="size-4" aria-hidden="true" />
            创建
          </Button>
        </>
      }
    >
      <form id="create-album-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error ? (
          <div role="alert" className="rounded-[14px] squircle bg-danger-soft px-4 py-3 text-[13px] text-danger">
            {error}
          </div>
        ) : null}
        <Field label="名称" htmlFor="album-name" required>
          <Input id="album-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="相册名称" data-autofocus autoFocus />
        </Field>
        <Field label="描述" htmlFor="album-description">
          <Textarea id="album-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} placeholder="可选" />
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
  const publicAlbums = albums.filter((a) => a.is_system).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  const ownAlbums = albums.filter((a) => !a.is_system)

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        title="相册"
        actions={
          <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" aria-hidden="true" />
            新建相册
          </Button>
        }
      />

      {albumsQ.loading && !albumsQ.data ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="rounded-[24px] squircle bg-surface p-3 shadow-soft">
              <div className="skeleton aspect-[4/3] rounded-[16px] squircle" />
              <div className="px-2 pt-4 pb-2">
                <div className="skeleton h-5 w-1/2 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : albumsQ.error && !albumsQ.data ? (
        <ErrorState error={albumsQ.error} onRetry={albumsQ.reload} title="相册加载失败" />
      ) : albums.length === 0 ? (
        <EmptyState
          icon={AlbumIcon}
          title="还没有相册"
          action={
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus className="size-4" aria-hidden="true" />
              新建相册
            </Button>
          }
        />
      ) : (
        <>
          {publicAlbums.length > 0 ? (
            <section aria-labelledby="public-albums-title" className="flex flex-col gap-3">
              <div>
                <h2 id="public-albums-title" className="text-[18px] font-medium text-ink">全站公共相册</h2>
                <p className="mt-0.5 text-[12px] text-muted">按类目整理，由管理员维护；所有已登录用户可只读浏览、查看大图，并选择其中几个相册关联到设备轮播或投放到相框。</p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
                {publicAlbums.map((al) => (
                  <AlbumCard key={al.id} album={al} />
                ))}
              </div>
            </section>
          ) : null}
          <section aria-labelledby="my-albums-title" className="flex flex-col gap-3">
            <div className="flex items-end justify-between gap-3">
              <div>
                <h2 id="my-albums-title" className="text-[18px] font-medium text-ink">我的相册</h2>
                <p className="mt-0.5 text-[12px] text-muted">仅你和获得你设备访问权的合作者可见；用于整理自己的照片，也可关联到设备轮播。</p>
              </div>
            </div>
            {ownAlbums.length > 0 ? (
              <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
                {ownAlbums.map((al) => (
                  <AlbumCard key={al.id} album={al} />
                ))}
              </div>
            ) : (
              <div className="rounded-[20px] squircle bg-surface px-4 py-5 text-[13px] text-muted shadow-soft">
                还没有自己的相册。<button type="button" className="font-medium text-link underline underline-offset-2" onClick={() => setCreateOpen(true)}>新建一个</button>，把喜欢的照片收进来。
              </div>
            )}
          </section>
        </>
      )}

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

function AlbumCard({ album: al }: { album: Album }) {
  return (
    <Link
      to={`/albums/${al.id}`}
      className="group flex flex-col rounded-[24px] squircle bg-surface p-3 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float"
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-[16px] squircle bg-chip">
        {al.cover_url ? (
          <Thumb src={al.cover_url} alt={al.name} rounded="rounded-[16px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.03]" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_45%,#f5efe6)] text-[#2c4c62]">
            <AlbumIcon className="size-8" strokeWidth={1.4} aria-hidden="true" />
          </div>
        )}
        <span className="absolute top-2.5 left-2.5 rounded-full bg-black/40 px-2.5 py-0.5 text-[11px] text-white backdrop-blur-md">
          {al.item_count} 张
        </span>
        {al.is_system ? <Badge tone="sky" className="absolute top-2.5 right-2.5">公共相册</Badge> : null}
      </div>
      <div className="flex items-start justify-between gap-2 px-1.5 pt-3 pb-1">
        <div className="min-w-0">
          <h3 className="text-[16px] leading-6 font-medium text-ink">{al.name}</h3>
          {al.description ? <p className="mt-0.5 line-clamp-2 text-[12px] leading-[18px] text-quiet">{al.description}</p> : null}
        </div>
        <ArrowRight className="mt-1 size-4 shrink-0 text-icon transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
      </div>
    </Link>
  )
}
