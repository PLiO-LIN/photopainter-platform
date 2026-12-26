import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  Album as AlbumIcon,
  ArrowLeft,
  Check,
  FolderPlus,
  ImagePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  Smartphone,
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
import { MediaDetailModal } from './GalleryPage'
import { ActionSheetRow } from '../components/ActionSheet'
import { AlbumMasonry } from '../components/gallery/AlbumMasonry'
import { AlbumPlaybackModal } from '../components/gallery/AlbumPlaybackModal'
import { LibraryPhotoPicker } from '../components/gallery/LibraryPhotoPicker'
import { SavePublicPhotosModal } from '../components/gallery/SavePublicPhotosModal'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { Album, MediaAsset } from '../lib/types'

type AlbumWithItems = Album & { items: MediaAsset[] }
type ShapeFilter = 'all' | 'landscape' | 'portrait' | 'square'

function shapeOf(asset: MediaAsset): Exclude<ShapeFilter, 'all'> | null {
  const w = Number(asset.width)
  const h = Number(asset.height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  if (w > h * 1.02) return 'landscape'
  if (h > w * 1.02) return 'portrait'
  return 'square'
}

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
  const [saving, setSaving] = useState(false)
  const existingIds = useMemo(() => new Set((album.items || []).map((item) => item.id)), [album.items])

  async function add() {
    if (saving || selected.size === 0) return
    setSaving(true)
    try {
      const ids = Array.from(selected)
      let updated: AlbumWithItems | null = null
      for (let start = 0; start < ids.length; start += 500) {
        updated = await api.post<AlbumWithItems>(`/albums/${album.id}/items`, {
          asset_ids: ids.slice(start, start + 500),
        })
      }
      if (!updated) return
      toast.success(`已添加 ${ids.length} 张照片`, `「${album.name}」现在共有 ${updated.item_count} 张照片。公共照片仅引用，不占个人存储空间。`)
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
      description={`从我的图库或公共图库挑选照片加入「${album.name}」。公共照片只建立引用，不复制文件，也不占用个人存储空间。`}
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
      <LibraryPhotoPicker
        selectedIds={selected}
        onChange={(next) => setSelected(next)}
        excludedIds={existingIds}
      />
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
  const [moreOpen, setMoreOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [playbackOpen, setPlaybackOpen] = useState(false)
  const [saveTarget, setSaveTarget] = useState<{ items: MediaAsset[]; defaultAlbumName: string } | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<{ id: string; action: 'cover' | 'remove' } | null>(null)
  const [bulkRemoving, setBulkRemoving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [shape, setShape] = useState<ShapeFilter>('all')

  const albumQ = useAsync((signal) => api.get<AlbumWithItems>(`/albums/${albumId}`, { signal }), `album-detail:${albumId}`)
  const album = albumQ.data
  useDocumentTitle(album?.name || '相册详情')

  // A public album always belongs back to the public tab, including when it was
  // opened from a shared/direct link that has no list navigation state.
  const fromAlbumsTab = (location.state as { fromAlbumsTab?: string } | null)?.fromAlbumsTab
  const backToPublic = album?.is_system === true || (!album && fromAlbumsTab === 'public')
  const albumsHref = backToPublic ? '/gallery?view=public' : '/gallery?view=albums'
  const backLabel = backToPublic ? '返回公共相册' : album ? '返回我的相册' : '返回相册'
  const cameFromAlbums = (fromAlbumsTab === 'mine' || fromAlbumsTab === 'public') && location.key !== 'default'
  function goBack(event: MouseEvent<HTMLAnchorElement>) {
    if (!cameFromAlbums || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(-1)
  }

  const allItems = useMemo(() => album?.items ?? [], [album])
  const items = useMemo(() => (shape === 'all' ? allItems : allItems.filter((asset) => shapeOf(asset) === shape)), [allItems, shape])
  const coverId = album?.cover_asset_id ?? null
  const canEdit = album?.can_edit === true
  const selectedItems = items.filter((item) => selectedIds.has(item.id))
  const allSelected = items.length > 0 && selectedItems.length === items.length

  useEffect(() => {
    setSelecting(false)
    setSelectedIds(new Set())
    setShape('all')
    setBulkRemoving(false)
    setPlaybackOpen(false)
    setSaveTarget(null)
  }, [albumId])

  function startSelecting(initial?: MediaAsset) {
    setDetailId(null)
    setSelecting(true)
    setSelectedIds(initial ? new Set([initial.id]) : new Set())
  }

  function stopSelecting() {
    setSelecting(false)
    setSelectedIds(new Set())
  }

  function toggleSelect(asset: MediaAsset) {
    setSelectedIds((previous) => {
      const next = new Set(previous)
      if (next.has(asset.id)) next.delete(asset.id)
      else next.add(asset.id)
      return next
    })
  }

  function toggleAllSelected() {
    setSelectedIds(allSelected ? new Set() : new Set(items.map((item) => item.id)))
  }

  async function removeSelectedFromAlbum() {
    if (!album || bulkRemoving || selectedItems.length === 0) return
    const chosen = selectedItems
    const ok = await confirm({
      title: `从相册移出 ${chosen.length} 张照片？`,
      message: '照片仍会保留在你的图库中，只是不再属于这个相册；使用该相册的设备轮播会随之更新。',
      confirmLabel: '移出相册',
      tone: 'danger',
    })
    if (!ok) return
    setBulkRemoving(true)
    let removed = 0
    let firstError = ''
    for (const asset of chosen) {
      try {
        const updated = await api.delete<AlbumWithItems>(`/albums/${album.id}/items/${asset.id}`)
        albumQ.setData(updated)
        removed += 1
      } catch (err) {
        if (!firstError) firstError = errorMessage(err)
      }
    }
    setBulkRemoving(false)
    if (removed > 0) {
      setSelectedIds(new Set())
      setSelecting(false)
      toast.success(`已从相册移出 ${removed} 张照片`, '照片仍保留在图库中。')
    } else {
      albumQ.reload()
    }
    if (firstError) toast.error('部分照片没有移出成功', firstError)
  }

  function saveSelectedPhotos() {
    if (!album || selectedItems.length === 0) return
    setSaveTarget({
      items: selectedItems,
      defaultAlbumName: (allSelected ? album.name : `${album.name} · 已选 ${selectedItems.length} 张`).slice(0, 120),
    })
  }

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
      navigate(album.is_system ? '/gallery?view=public' : '/gallery?view=albums', { replace: true })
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
    <div className="flex flex-col gap-4 md:gap-8">
      <div className="flex flex-col gap-3 md:gap-4">
        {/* Phone: large title, one primary action, everything else in the ••• sheet. */}
        <div className="flex flex-col gap-3 md:hidden">
          <div className="-mt-1 flex items-start gap-1">
            <Link
              replace={!cameFromAlbums}
              to={albumsHref}
              onClick={goBack}
              aria-label={backLabel}
              className="-ml-2 mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-full text-ink transition-colors active:bg-chip"
            >
              <ArrowLeft className="size-5" strokeWidth={2} aria-hidden="true" />
            </Link>
            <div className="min-w-0 flex-1 pt-1">
              <h1 className="line-clamp-2 text-[25px] leading-8 font-[500] tracking-[-0.025em] text-ink">{album.name}</h1>
              <p className="mt-0.5 text-[12px] leading-4 text-quiet">
                {album.is_system ? '公共相册 · ' : ''}
                {album.item_count} 张照片 · 更新于 {timeAgo(album.updated_at)}
              </p>
            </div>
            {!selecting && items.length === 0 && (canEdit || album.is_system) ? (
              <IconButton label="更多相册操作" aria-haspopup="dialog" onClick={() => setMoreOpen(true)} className="shrink-0">
                <MoreHorizontal className="size-5" aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
          {album.description ? (
            <p className="line-clamp-2 px-1 text-[13px] leading-5 text-muted">{album.description}</p>
          ) : null}
          {!selecting && items.length > 0 ? (
            <div className="flex items-center gap-2">
              {canEdit ? (
                <>
                  <Button variant="primary" className="min-w-0 flex-1" onClick={() => setPickerOpen(true)}>
                    <ImagePlus className="size-4" aria-hidden="true" />
                    添加照片
                  </Button>
                  <Button variant="secondary" onClick={() => setPlaybackOpen(true)}>
                    <Smartphone className="size-4" aria-hidden="true" />
                    用于轮播
                  </Button>
                </>
              ) : album.is_system ? (
                <>
                  <Button
                    variant="primary"
                    className="min-w-0 flex-1"
                    onClick={() => setSaveTarget({ items, defaultAlbumName: album.name.slice(0, 120) })}
                  >
                    <FolderPlus className="size-4" aria-hidden="true" />
                    保存到我的相册
                  </Button>
                  <Button variant="secondary" onClick={() => setPlaybackOpen(true)}>
                    <Smartphone className="size-4" aria-hidden="true" />
                    用于轮播
                  </Button>
                </>
              ) : (
                <Button variant="secondary" onClick={() => setPlaybackOpen(true)}>
                  <Smartphone className="size-4" aria-hidden="true" />
                  用于轮播
                </Button>
              )}
              {canEdit || album.is_system ? (
                <IconButton
                  label="更多相册操作"
                  aria-haspopup="dialog"
                  onClick={() => setMoreOpen(true)}
                  className="shrink-0"
                >
                  <MoreHorizontal className="size-5" aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="hidden md:flex md:flex-col md:gap-4">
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
          subtitle={album.description || undefined}
          actions={
            selecting ? (
              <Button variant="secondary" onClick={stopSelecting}>
                完成勾选
              </Button>
            ) : (
              <>
                {canEdit ? (
                  <Button variant="primary" onClick={() => setPickerOpen(true)}>
                    <ImagePlus className="size-4" aria-hidden="true" />
                    添加照片
                  </Button>
                ) : album.is_system ? (
                  <Button
                    variant="primary"
                    onClick={() => setSaveTarget({ items, defaultAlbumName: album.name.slice(0, 120) })}
                    disabled={items.length === 0}
                  >
                    <FolderPlus className="size-4" aria-hidden="true" />
                    保存到我的相册
                  </Button>
                ) : null}
                <Button variant="secondary" onClick={() => setPlaybackOpen(true)} disabled={items.length === 0}>
                  <Smartphone className="size-4" aria-hidden="true" />
                  用于相框轮播
                </Button>
                {canEdit || album.is_system ? (
                  <IconButton label="更多相册操作" aria-haspopup="dialog" onClick={() => setMoreOpen(true)}>
                    <MoreHorizontal className="size-5" aria-hidden="true" />
                  </IconButton>
                ) : null}
              </>
            )
          }
        />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-quiet">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-2.5 py-1 text-[11px] shadow-soft md:px-3 md:py-1.5 md:text-[12px]">
            <AlbumIcon className="size-3.5" aria-hidden="true" />
            {album.item_count} 张照片
          </span>
          <span className="hidden rounded-full bg-surface px-3 py-1.5 shadow-soft md:inline-flex">更新于 {fmtDateTime(album.updated_at)} · {timeAgo(album.updated_at)}</span>
          <span className="inline-flex items-center text-[11px] leading-4 md:hidden">更新于 {timeAgo(album.updated_at)}</span>
        </div>
        </div>
      </div>

      {!selecting && allItems.length > 0 ? (
        <div className="no-scrollbar -mx-1 flex items-center gap-2 overflow-x-auto px-1" role="group" aria-label="按照片形状筛选">
          {([
            ['all', '全部'],
            ['landscape', '横屏'],
            ['portrait', '竖屏'],
            ['square', '方形'],
          ] as const).map(([value, label]) => {
            const active = shape === value
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setShape(value)}
                className={active
                  ? 'inline-flex h-8 shrink-0 items-center rounded-full bg-ink px-3.5 text-[13px] font-medium text-white'
                  : 'inline-flex h-8 shrink-0 items-center rounded-full bg-chip px-3.5 text-[13px] font-medium text-muted transition-colors hover:bg-chip-strong hover:text-ink'}
              >
                {label}
              </button>
            )
          })}
        </div>
      ) : null}

      {selecting ? (
        <div className="sticky top-16 z-20 flex flex-wrap items-center gap-2 rounded-[20px] squircle bg-surface/95 p-3 shadow-lift backdrop-blur-md">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
            <Check className="size-4" aria-hidden="true" />
            已选 {selectedIds.size} / {items.length} 张
          </span>
          <Button variant="secondary" size="sm" onClick={toggleAllSelected}>
            {allSelected ? '取消全选' : '全选本相册'}
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={stopSelecting}>
              取消
            </Button>
            {canEdit ? (
              <Button
                variant="danger"
                size="sm"
                onClick={() => void removeSelectedFromAlbum()}
                loading={bulkRemoving}
                disabled={selectedItems.length === 0 || bulkRemoving}
              >
                <Trash2 className="size-4" aria-hidden="true" />
                移出相册{selectedItems.length > 0 ? `（${selectedItems.length}）` : ''}
              </Button>
            ) : (
              <Button variant="primary" size="sm" onClick={saveSelectedPhotos} disabled={selectedItems.length === 0}>
                <FolderPlus className="size-4" aria-hidden="true" />
                加入我的相册{selectedItems.length > 0 ? `（${selectedItems.length}）` : ''}
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {albumQ.error ? (
        <div className="rounded-card bg-warn-soft px-4 py-3 text-[13px] text-warn">刷新相册时出错：{errorMessage(albumQ.error)}。当前展示的是上次加载的内容。</div>
      ) : null}

      {allItems.length === 0 ? (
        <EmptyState
          icon={ImagePlus}
          title="这个相册还是空的"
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
      ) : items.length === 0 ? (
        <EmptyState
          icon={ImagePlus}
          title="没有符合条件的照片"
          action={
            <Button variant="secondary" onClick={() => setShape('all')}>
              查看全部
            </Button>
          }
        />
      ) : (
        <AlbumMasonry
          items={items}
          coverId={coverId}
          canEdit={canEdit}
          busy={busy}
          selectionMode={selecting}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          onLongPressSelect={(asset) => startSelecting(asset)}
          onOpen={(asset) => setDetailId(asset.id)}
          onSetCover={(asset) => void setCover(asset)}
          onRemove={(asset) => void removeItem(asset)}
          onAdd={!selecting && canEdit ? () => setPickerOpen(true) : undefined}
        />
      )}

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="相册操作" size="sm">
        <div className="-mx-1 flex flex-col gap-0.5 pb-1">
          {canEdit ? (
            <ActionSheetRow
              icon={Pencil}
              label="编辑相册"
              onClick={() => {
                setMoreOpen(false)
                setEditOpen(true)
              }}
            />
          ) : null}
          {canEdit || album.is_system ? (
            <ActionSheetRow
              icon={Check}
              label={canEdit ? '选择照片' : '勾选照片'}
              disabled={items.length === 0}
              onClick={() => {
                setMoreOpen(false)
                startSelecting()
              }}
            />
          ) : null}
          {album.is_system && canEdit && items.length > 0 ? (
            <ActionSheetRow
              icon={FolderPlus}
              label="保存到我的相册"
              onClick={() => {
                setMoreOpen(false)
                setSaveTarget({ items, defaultAlbumName: album.name.slice(0, 120) })
              }}
            />
          ) : null}
          {canEdit ? (
            <ActionSheetRow
              icon={Trash2}
              label="删除相册"
              tone="danger"
              onClick={() => {
                setMoreOpen(false)
                void deleteAlbum()
              }}
            />
          ) : null}
        </div>
      </Modal>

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
          onChanged={() => albumQ.reload()}
        />
      ) : null}
      {saveTarget ? (
        <SavePublicPhotosModal
          items={saveTarget.items}
          sourceLabel={album.name}
          defaultAlbumName={saveTarget.defaultAlbumName}
          onClose={() => setSaveTarget(null)}
          onSaved={() => {
            setSelecting(false)
            setSelectedIds(new Set())
          }}
        />
      ) : null}
      {playbackOpen ? <AlbumPlaybackModal album={album} onClose={() => setPlaybackOpen(false)} /> : null}
    </div>
  )
}
