import { useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Album as AlbumIcon, ArrowRight, Check, Plus } from 'lucide-react'
import { Badge, Button, EmptyState, ErrorState, Field, Input, Modal, PageHeader, Textarea } from '../components/ui'
import { Thumb } from '../components/Thumb'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx } from '../lib/format'
import { useAsync, useDocumentTitle, useIsMobile } from '../lib/hooks'
import { useLongPress } from '../lib/useLongPress'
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
  const [searchParams, setSearchParams] = useSearchParams()
  const [createOpen, setCreateOpen] = useState(false)
  const tab: 'mine' | 'public' = searchParams.get('tab') === 'public' ? 'public' : 'mine'
  const setTab = (next: 'mine' | 'public') => {
    const params = new URLSearchParams(searchParams)
    if (next === 'public') params.set('tab', 'public')
    else params.delete('tab')
    setSearchParams(params, { replace: true })
  }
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
      ) : (
        <>
          <div
            role="tablist"
            aria-label="相册分类"
            className="grid w-full grid-cols-2 gap-1.5 rounded-[18px] squircle bg-chip p-1.5 sm:w-fit sm:max-w-full sm:grid-cols-[minmax(10rem,1fr)_minmax(10rem,1fr)]"
          >
            <button
              id="albums-tab-mine"
              type="button"
              role="tab"
              aria-selected={tab === 'mine'}
              aria-controls="albums-panel-mine"
              tabIndex={tab === 'mine' ? 0 : -1}
              onClick={() => setTab('mine')}
              className={`flex min-h-11 items-center justify-center gap-2 rounded-[14px] squircle px-4 text-[14px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${tab === 'mine' ? 'bg-surface text-ink shadow-soft' : 'text-muted hover:text-ink'}`}
            >
              我的相册
              <span className={`tabular rounded-full px-2 py-0.5 text-[11px] ${tab === 'mine' ? 'bg-primary-soft text-ink' : 'bg-surface/70 text-quiet'}`}>{ownAlbums.length}</span>
            </button>
            <button
              id="albums-tab-public"
              type="button"
              role="tab"
              aria-selected={tab === 'public'}
              aria-controls="albums-panel-public"
              tabIndex={tab === 'public' ? 0 : -1}
              onClick={() => setTab('public')}
              className={`flex min-h-11 items-center justify-center gap-2 rounded-[14px] squircle px-4 text-[14px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${tab === 'public' ? 'bg-surface text-ink shadow-soft' : 'text-muted hover:text-ink'}`}
            >
              公共相册
              <span className={`tabular rounded-full px-2 py-0.5 text-[11px] ${tab === 'public' ? 'bg-primary-soft text-ink' : 'bg-surface/70 text-quiet'}`}>{publicAlbums.length}</span>
            </button>
          </div>

          {tab === 'mine' ? (
            <section id="albums-panel-mine" role="tabpanel" aria-labelledby="albums-tab-mine" className="flex flex-col gap-3">
              <p className="text-[13px] leading-5 text-muted">你自己的相册都在这里，不会和公共图库混在一起。相册仅你与获得设备访问权的合作者可见，也可以在设备的「播放设置」里直接选择轮播。</p>
              {ownAlbums.length > 0 ? (
              <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
                {ownAlbums.map((al) => <AlbumCard key={al.id} album={al} fromTab="mine" />)}
              </div>
              ) : (
                <div className="rounded-[24px] squircle bg-surface px-5 py-8 text-center shadow-soft">
                  <div className="mx-auto flex size-12 items-center justify-center rounded-[16px] squircle bg-primary-soft text-ink">
                    <AlbumIcon className="size-5" strokeWidth={1.6} aria-hidden="true" />
                  </div>
                  <p className="mt-3 text-[15px] font-medium text-ink">还没有自己的相册</p>
                  <p className="mx-auto mt-1 max-w-md text-[13px] leading-5 text-muted">把喜欢的照片收进来，之后在设备里选相册播放就更方便。</p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                      <Plus className="size-4" aria-hidden="true" />
                      新建我的相册
                    </Button>
                    {publicAlbums.length > 0 ? (
                      <Button variant="secondary" size="sm" onClick={() => setTab('public')}>先逛逛公共相册</Button>
                    ) : null}
                  </div>
                </div>
              )}
            </section>
          ) : (
            <section id="albums-panel-public" role="tabpanel" aria-labelledby="albums-tab-public" className="flex flex-col gap-3">
              <p className="text-[13px] leading-5 text-muted">全站公共图库，由管理员按类目整理。所有已登录用户可只读浏览、勾选照片或整本保存到我的相册（仅引用原图），之后在设备的「播放设置」里选择轮播。</p>
              {publicAlbums.length > 0 ? (
                <div className="grid gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
                  {publicAlbums.map((al) => <AlbumCard key={al.id} album={al} fromTab="public" />)}
                </div>
              ) : (
                <EmptyState icon={AlbumIcon} title="暂时没有公共相册" description="公共图库更新后会显示在这里。" />
              )}
            </section>
          )}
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

export function AlbumCard({
  album: al,
  fromTab,
  selectionMode = false,
  selected = false,
  onToggleSelect,
  onLongPressSelect,
}: {
  album: Album
  fromTab: 'mine' | 'public'
  selectionMode?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  onLongPressSelect?: () => void
}) {
  const isMobile = useIsMobile()
  const longPress = useLongPress({
    onLongPress: onLongPressSelect,
    enabled: !selectionMode && !!onLongPressSelect,
  })

  function handleClick(event: ReactMouseEvent<HTMLAnchorElement>) {
    if (longPress.consumeClick()) {
      event.preventDefault()
      return
    }
    if (selectionMode) {
      event.preventDefault()
      onToggleSelect?.()
      return
    }
  }

  return (
    <Link
      to={`/albums/${al.id}`}
      state={{ fromAlbumsTab: fromTab }}
      {...longPress.bind}
      onClick={handleClick}
      aria-current={selected ? 'true' : undefined}
      className={cx(
        'group flex flex-col rounded-[20px] squircle bg-surface p-2.5 shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:shadow-float sm:rounded-[24px] sm:p-3',
        selectionMode && 'select-none',
        selected && 'ring-2 ring-[#0b57d0] ring-offset-2 ring-offset-canvas',
      )}
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-[14px] squircle bg-chip sm:rounded-[16px]">
        {al.cover_url ? (
          <Thumb src={al.cover_url} alt={al.name} rounded="rounded-[14px] sm:rounded-[16px]" className="h-full w-full" imgClassName="transition-transform duration-500 group-hover:scale-[1.03]" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_45%,#f5efe6)] text-[#2c4c62]">
            <AlbumIcon className="size-8" strokeWidth={1.4} aria-hidden="true" />
          </div>
        )}
        <span className="absolute top-2.5 left-2.5 rounded-full bg-black/40 px-2.5 py-0.5 text-[11px] text-white backdrop-blur-md">
          {al.item_count} 张
        </span>
        {al.is_system && !(isMobile && fromTab === 'public') ? (
          <Badge tone="sky" className="absolute top-2.5 right-2.5">
            公共相册
          </Badge>
        ) : null}
        {selectionMode ? (
          <span
            aria-hidden="true"
            className={cx(
              'absolute top-2.5 right-2.5 flex size-7 items-center justify-center rounded-full border-2 border-white shadow-soft transition-colors',
              selected ? 'bg-primary text-black' : 'bg-black/25 text-transparent',
            )}
          >
            <Check className="size-4" strokeWidth={3} />
          </span>
        ) : null}
      </div>
      <div className="flex items-start justify-between gap-1.5 px-1 pt-2.5 pb-0.5 sm:gap-2 sm:px-1.5 sm:pt-3 sm:pb-1">
        <div className="min-w-0">
          <h3 className="line-clamp-2 text-[14px] leading-5 font-medium text-ink [overflow-wrap:anywhere] [word-break:keep-all] sm:text-[16px] sm:leading-6">
            {al.name}
          </h3>
          {al.description ? (
            <p className="mt-0.5 hidden text-[12px] leading-[18px] text-quiet sm:line-clamp-2 sm:block">
              {al.description}
            </p>
          ) : null}
        </div>
        <ArrowRight className="mt-1 hidden size-4 shrink-0 text-icon transition-transform group-hover:translate-x-0.5 sm:block" aria-hidden="true" />
      </div>
    </Link>
  )
}
