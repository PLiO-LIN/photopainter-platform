import { useMemo, useState, type FormEvent, type MouseEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  Album as AlbumIcon,
  ArrowLeft,
  Check,
  FolderPlus,
  ImagePlus,
  Pencil,
  Plus,
  Search,
  Smartphone,
  Star,
  Trash2,
} from 'lucide-react'
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  Input,
  Modal,
  PageHeader,
  PageLoader,
  Textarea,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { MediaDetailModal } from './GalleryPage'
import { AlbumMasonry } from '../components/gallery/AlbumMasonry'
import { AlbumPlaybackModal } from '../components/gallery/AlbumPlaybackModal'
import { PhotoEditorModal } from '../components/gallery/PhotoEditorModal'
import { SavePublicPhotosModal } from '../components/gallery/SavePublicPhotosModal'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { Album, MediaAsset } from '../lib/types'

type AlbumWithItems = Album & { items: MediaAsset[] }

function EditAlbumModal({ album, onClose, onSaved }: { album: AlbumWithItems; onClose: () => void; onSaved: (album: AlbumWithItems) => void }) {
  const toast = useToast()
  const [name, setName] = useState(album.name)
  const [description, setDescription] = useState(album.description || '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    setError(null)
    if (!name.trim()) {
      setError('相册名称不能为空。')
      return
    }
    setSaving(true)
    try {
      const updated = await api.patch<AlbumWithItems>(`/albums/${album.id}`, { name: name.trim(), description: description.trim() })
      toast.success('相册信息已更新')
      onSaved(updated)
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
      title="编辑相册"
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" type="submit" form="edit-album-form" loading={saving}>
            保存修改
          </Button>
        </>
      }
    >
      <form id="edit-album-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error ? (
          <div role="alert" className="rounded-card bg-danger-soft px-4 py-3 text-[13px] text-danger">
            {error}
          </div>
        ) : null}
        <Field label="相册名称" htmlFor="edit-album-name" required>
          <Input id="edit-album-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} data-autofocus autoFocus />
        </Field>
        <Field label="描述（可选）" htmlFor="edit-album-desc" hint="最多 1000 字。">
          <Textarea id="edit-album-desc" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} />
        </Field>
      </form>
    </Modal>
  )
}

function PhotoPickerModal({
  album,
  onClose,
  onAdded,
}: {
  album: AlbumWithItems
  onClose: () => void
  onAdded: (album: AlbumWithItems) => void
}) {
  const toast = useToast()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [saving, setSaving] = useState(false)
  const libraryQ = useAsync(
    async (signal) => {
      const res = await api.get<{ items: MediaAsset[]; next_cursor: string | null }>('/media', {
        signal,
        query: { status: 'active', media_type: 'image', limit: 100, include_public: scope === 'all' ? true : undefined },
      })
      return { ...res, scope }
    },
    `album-picker:${album.id}:${scope}`,
  )
  const libraryData = libraryQ.data?.scope === scope ? libraryQ.data : null
  const libraryLoading = libraryQ.loading || (libraryQ.data !== null && libraryQ.data.scope !== scope)
  const existingIds = useMemo(() => new Set((album.items || []).map((i) => i.id)), [album.items])
  const candidates = useMemo(() => {
    const all = (libraryData?.items || []).filter((a) => !existingIds.has(a.id))
    const needle = q.trim().toLowerCase()
    if (!needle) return all
    return all.filter((a) => {
      const hay = [a.title || '', a.story_text || '', a.location_name || '', ...(a.tags || [])].join(' ').toLowerCase()
      return hay.includes(needle)
    })
  }, [libraryData, existingIds, q])

  function changeScope(next: 'mine' | 'all') {
    if (next === scope) return
    setScope(next)
    setSelected(new Set())
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function add() {
    if (saving || selected.size === 0) return
    if (selected.size > 100) {
      toast.error('一次最多加入 100 张照片')
      return
    }
    setSaving(true)
    try {
      const updated = await api.post<AlbumWithItems>(`/albums/${album.id}/items`, { asset_ids: Array.from(selected) })
      toast.success(`已添加 ${selected.size} 张照片`, `「${album.name}」现在共有 ${updated.item_count} 张照片。`)
      onAdded(updated)
      onClose()
    } catch (err) {
      toast.error('添加照片失败', errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="从图库添加照片"
      description={`选择要收进「${album.name}」的照片。${
        scope === 'all' ? '当前包含公共图库；公共照片只建立引用，不占个人存储空间。' : '这里显示最近上传的图库照片，已在相册中的不会重复出现。'
      }`}
      size="xl"
      dismissible={!saving}
      footer={
        <>
          <span className="mr-auto px-1 text-[12px] text-quiet">已选 {selected.size} 张</span>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void add()} loading={saving} disabled={selected.size === 0}>
            <Plus className="size-4" aria-hidden="true" />
            加入相册{selected.size > 0 ? `（${selected.size}）` : ''}
          </Button>
        </>
      }
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-full bg-chip p-1" role="group" aria-label="照片来源">
          <button
            type="button"
            aria-pressed={scope === 'mine'}
            onClick={() => changeScope('mine')}
            className={cx(
              'h-8 rounded-full px-3 text-[12px] font-medium transition-colors',
              scope === 'mine' ? 'bg-ink text-white' : 'text-muted hover:text-ink',
            )}
          >
            我的图库
          </button>
          <button
            type="button"
            aria-pressed={scope === 'all'}
            onClick={() => changeScope('all')}
            className={cx(
              'h-8 rounded-full px-3 text-[12px] font-medium transition-colors',
              scope === 'all' ? 'bg-ink text-white' : 'text-muted hover:text-ink',
            )}
          >
            我的图库 + 公共图库
          </button>
        </div>
        <span className="text-[11px] text-quiet">公共照片只引用，不占个人存储空间</span>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="按标题、故事、地点或标签筛选" aria-label="筛选照片" className="pl-10" />
        </div>
        {candidates.length > 0 ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              if (selected.size === candidates.length) setSelected(new Set())
              else setSelected(new Set(candidates.map((c) => c.id)))
            }}
          >
            {selected.size === candidates.length && candidates.length > 0 ? '取消全选' : `全选当前 ${candidates.length} 张`}
          </Button>
        ) : null}
      </div>

      {libraryLoading && !libraryData ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton aspect-[4/3] rounded-[20px]" />
          ))}
        </div>
      ) : libraryQ.error && !libraryData ? (
        <ErrorState error={libraryQ.error} onRetry={libraryQ.reload} title="图库照片没有加载出来" />
      ) : candidates.length === 0 ? (
        <EmptyState
          compact
          icon={ImagePlus}
          title={
            q.trim()
              ? '没有匹配的照片'
              : existingIds.size > 0 && (libraryData?.items.length || 0) > 0
                ? '可选照片都已在相册中'
                : scope === 'all'
                  ? '没有可添加的照片'
                  : '图库里还没有照片'
          }
          description={q.trim() ? '换个关键词，或清空筛选看看全部可选照片。' : scope === 'all' ? '可以切换回「我的图库」，或去公共相册里保存。' : '先去图库上传照片，再回来把它们加入这个相册。'}
          action={
            q.trim() ? (
              <Button variant="secondary" onClick={() => setQ('')}>
                清空筛选
              </Button>
            ) : (
              <Link to="/gallery?upload=1" className="inline-flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black hover:bg-primary-deep">
                去图库上传
              </Link>
            )
          }
        />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {candidates.map((a) => {
            const active = selected.has(a.id)
            return (
              <button
                key={a.id}
                type="button"
                aria-pressed={active}
                aria-label={`${active ? '取消选择' : '选择'} ${a.title || '未命名照片'}`}
                onClick={() => toggle(a.id)}
                className={cx(
                  'group relative block aspect-[4/3] overflow-hidden rounded-[20px] text-left transition-all duration-200',
                  active ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-white' : 'hover:opacity-90',
                )}
              >
                <Thumb src={a.thumbnail_url || a.preview_url} alt={a.title || '照片'} rounded="rounded-[20px]" className="h-full w-full" />
                <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-2.5 pt-8 pb-2">
                  <span className="line-clamp-1 text-[12px] font-medium text-white">{a.title || '未命名照片'}</span>
                </span>
                <span
                  aria-hidden="true"
                  className={cx(
                    'absolute top-2 left-2 flex size-6 items-center justify-center rounded-full border-2 border-white shadow-soft',
                    active ? 'bg-primary text-black' : 'bg-black/25 text-transparent',
                  )}
                >
                  <Check className="size-3.5" strokeWidth={3} />
                </span>
              </button>
            )
          })}
        </div>
      )}
      {libraryData && (libraryData.items.length || 0) >= 100 ? (
        <p className="mt-4 text-[12px] text-quiet">
          {scope === 'all'
            ? '这里显示最近 100 张自己的照片与公共图库照片；公共照片仅引用，不占个人存储空间。更早的公共照片可从对应公共相册保存到我的相册。'
            : '这里只列出最近 100 张照片。要加入更早的照片，可在图库里批量选择后加入相册，或使用「我的图库 + 公共图库」。'}
        </p>
      ) : null}
    </Modal>
  )
}

export default function AlbumDetailPage() {
  // The route is declared as `/albums/:id` in App.tsx — read the matching `id` param.
  const { id: albumId = '' } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const confirm = useConfirm()
  const [editOpen, setEditOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [editorAsset, setEditorAsset] = useState<MediaAsset | null>(null)
  const [playbackOpen, setPlaybackOpen] = useState(false)
  const [saveTarget, setSaveTarget] = useState<{ items: MediaAsset[]; defaultAlbumName: string } | null>(null)
  const [busy, setBusy] = useState<{ id: string; action: 'cover' | 'remove' } | null>(null)
  const [deleting, setDeleting] = useState(false)

  const albumQ = useAsync((signal) => api.get<AlbumWithItems>(`/albums/${albumId}`, { signal }), `album-detail:${albumId}`)
  const album = albumQ.data
  useDocumentTitle(album?.name || '相册详情')

  // A public album always belongs back to the public tab, including when it was
  // opened from a shared/direct link that has no list navigation state.
  const fromAlbumsTab = (location.state as { fromAlbumsTab?: string } | null)?.fromAlbumsTab
  const backToPublic = album?.is_system === true || (!album && fromAlbumsTab === 'public')
  const albumsHref = backToPublic ? '/albums?tab=public' : '/albums'
  const backLabel = backToPublic ? '返回公共相册' : album ? '返回我的相册' : '返回相册'
  const cameFromAlbums = (fromAlbumsTab === 'mine' || fromAlbumsTab === 'public') && location.key !== 'default'
  function goBack(event: MouseEvent<HTMLAnchorElement>) {
    if (!cameFromAlbums || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(-1)
  }

  const items = album?.items ?? []
  const coverId = album?.cover_asset_id ?? null
  const canEdit = album?.can_edit === true

  async function setCover(asset: MediaAsset) {
    if (!album || busy) return
    if (album.cover_asset_id === asset.id) return
    setBusy({ id: asset.id, action: 'cover' })
    try {
      const updated = await api.patch<AlbumWithItems>(`/albums/${album.id}`, { cover_asset_id: asset.id })
      albumQ.setData(updated)
      toast.success('封面已更新', `「${asset.title || '未命名照片'}」成了这个相册的封面。`)
    } catch (err) {
      toast.error('设置封面失败', errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function removeItem(asset: MediaAsset) {
    if (!album || busy) return
    const ok = await confirm({
      title: `把「${asset.title || '未命名照片'}」移出相册？`,
      message: '照片本身仍会保留在原处（你的图库或公共相册），只是不再属于这个相册。使用该相册的设备轮播会随之更新。',
      confirmLabel: '移出相册',
    })
    if (!ok) return
    setBusy({ id: asset.id, action: 'remove' })
    try {
      const updated = await api.delete<AlbumWithItems>(`/albums/${album.id}/items/${asset.id}`)
      albumQ.setData(updated)
      toast.success('已从相册移出', '照片仍保留在原图库或公共相册中。')
    } catch (err) {
      toast.error('移出相册失败', errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function deleteAlbum() {
    if (!album || deleting) return
    const ok = await confirm({
      title: `删除相册「${album.name}」？`,
      message: '相册本身会被删除，照片仍保留在原处（个人图库或公共相册）；已绑定该相册的设备轮播来源也会被移除。此操作不可撤销。',
      confirmLabel: '删除相册',
      tone: 'danger',
    })
    if (!ok) return
    setDeleting(true)
    try {
      await api.delete(`/albums/${album.id}`)
      toast.success('相册已删除', '里面的照片仍保留在原处。')
      navigate(album.is_system ? '/albums?tab=public' : '/albums', { replace: true })
    } catch (err) {
      toast.error('删除相册失败', errorMessage(err))
      setDeleting(false)
    }
  }

  if (albumQ.loading && !album) {
    return (
      <div className="flex flex-col gap-5">
        <Link replace={!cameFromAlbums} to={albumsHref} onClick={goBack} className="inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-1 text-[13px] text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          {backLabel}
        </Link>
        <PageLoader label="正在打开相册…" />
      </div>
    )
  }

  if (albumQ.error && !album) {
    return (
      <div className="flex flex-col gap-5">
        <Link replace={!cameFromAlbums} to={albumsHref} onClick={goBack} className="inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-1 text-[13px] text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          {backLabel}
        </Link>
        <ErrorState error={albumQ.error} onRetry={albumQ.reload} title="这个相册没有加载出来" />
      </div>
    )
  }

  if (!album) return null

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <div className="flex flex-col gap-4">
        <Link replace={!cameFromAlbums} to={albumsHref} onClick={goBack} className="inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-1 text-[13px] text-muted transition-colors hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />
          {backLabel}
        </Link>
        <PageHeader
          eyebrow="相册"
          title={
            <span className="flex flex-wrap items-center gap-3">
              {album.name}
              {album.is_system ? <Badge tone="sky">公共相册</Badge> : null}
            </span>
          }
          subtitle={
            album.description || (
              canEdit ? (
              <span className="text-quiet">还没有描述。可以编辑相册，写下这段时光的关键词与故事。</span>
              ) : (
                <span className="text-quiet">由管理员维护的全站公共相册。</span>
              )
            )
          }
          actions={
            <>
              {canEdit ? (
                <>
                <Button variant="secondary" onClick={() => setEditOpen(true)}>
                  <Pencil className="size-4" aria-hidden="true" />
                  编辑相册
                </Button>
                <Button variant="primary" onClick={() => setPickerOpen(true)}>
                  <ImagePlus className="size-4" aria-hidden="true" />
                  添加照片
                </Button>
                <IconButton label="删除相册" onClick={() => void deleteAlbum()} disabled={deleting} className="text-danger hover:bg-danger-soft">
                  <Trash2 className="size-[18px]" aria-hidden="true" />
                </IconButton>
                </>
              ) : (
                <Badge tone="neutral">只读 · 管理员维护</Badge>
              )}
              <Button variant="secondary" onClick={() => setPlaybackOpen(true)} disabled={items.length === 0}>
                <Smartphone className="size-4" aria-hidden="true" />
                用于相框轮播
              </Button>
              {album.is_system ? (
                <Button
                  variant={canEdit ? 'secondary' : 'primary'}
                  onClick={() => setSaveTarget({ items, defaultAlbumName: album.name.slice(0, 120) })}
                  disabled={items.length === 0}
                >
                  <FolderPlus className="size-4" aria-hidden="true" />
                  保存到我的相册
                </Button>
              ) : null}
            </>
          }
        />
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-quiet">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 shadow-soft">
            <AlbumIcon className="size-3.5" aria-hidden="true" />
            {album.item_count} 张照片
          </span>
          <span className="rounded-full bg-surface px-3 py-1.5 shadow-soft">更新于 {fmtDateTime(album.updated_at)} · {timeAgo(album.updated_at)}</span>
          <span className="rounded-full bg-surface px-3 py-1.5 shadow-soft">创建于 {fmtDateTime(album.created_at)}</span>
          {album.cover_url ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 shadow-soft">
              <Star className="size-3.5 fill-[#e8c53a] text-[#b8961f]" aria-hidden="true" />
              已设置封面
            </span>
          ) : null}
        </div>
      </div>

      {albumQ.error ? (
        <div className="rounded-card bg-warn-soft px-4 py-3 text-[13px] text-warn">刷新相册时出错：{errorMessage(albumQ.error)}。当前展示的是上次加载的内容。</div>
      ) : null}

      {items.length === 0 ? (
        <EmptyState
          icon={ImagePlus}
          title="这个相册还是空的"
          description={canEdit ? '从图库挑选照片加入相册，再把相册设为相框的轮播来源，让同一段时光轮流亮起。' : '管理员还没有向公共相册添加照片。'}
          action={canEdit ? (
            <>
              <Button variant="primary" onClick={() => setPickerOpen(true)}>
                <ImagePlus className="size-4" aria-hidden="true" />
                从图库添加照片
              </Button>
              <Link to="/gallery?upload=1" className="inline-flex h-11 items-center gap-1.5 rounded-full bg-chip px-4 text-[14px] font-medium text-ink transition-colors hover:bg-chip-strong">
                <Plus className="size-4" aria-hidden="true" />
                上传新照片
              </Link>
            </>
          ) : undefined}
        />
      ) : (
        <AlbumMasonry
          items={items}
          coverId={coverId}
          canEdit={canEdit}
          busy={busy}
          onOpen={(asset) => setDetailId(asset.id)}
          onSetCover={(asset) => void setCover(asset)}
          onRemove={(asset) => void removeItem(asset)}
          onAdd={canEdit ? () => setPickerOpen(true) : undefined}
        />
      )}

      {editOpen ? (
        <EditAlbumModal
          album={album}
          onClose={() => setEditOpen(false)}
          onSaved={(updated) => {
            albumQ.setData(updated)
            setEditOpen(false)
          }}
        />
      ) : null}
      {pickerOpen ? (
        <PhotoPickerModal
          album={album}
          onClose={() => setPickerOpen(false)}
          onAdded={(updated) => {
            albumQ.setData(updated)
          }}
        />
      ) : null}
      {detailId ? (
        <MediaDetailModal
          assetId={detailId}
          onClose={() => setDetailId(null)}
          readOnly={!canEdit}
          onAddToMyAlbum={
            album.is_system
              ? (asset) => {
                  setSaveTarget({ items: [asset], defaultAlbumName: `${album.name} · 收藏`.slice(0, 120) })
                }
              : undefined
          }
          onEditPhoto={(a) => setEditorAsset(a)}
          onChanged={() => albumQ.reload()}
        />
      ) : null}
      {saveTarget ? (
        <SavePublicPhotosModal
          items={saveTarget.items}
          sourceLabel={album.name}
          defaultAlbumName={saveTarget.defaultAlbumName}
          onClose={() => setSaveTarget(null)}
        />
      ) : null}
      {playbackOpen ? <AlbumPlaybackModal album={album} onClose={() => setPlaybackOpen(false)} /> : null}
      <PhotoEditorModal open={!!editorAsset} asset={editorAsset} allowCaptionWriteback={canEdit} onClose={() => setEditorAsset(null)} />
    </div>
  )
}
