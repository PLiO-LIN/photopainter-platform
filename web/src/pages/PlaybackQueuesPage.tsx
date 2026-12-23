import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import {
  Bookmark,
  Check,
  FolderOpen,
  Images,
  ListMusic,
  Pencil,
  Plus,
  Save,
  Search,
  Send,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react'
import {
  Badge,
  Button,
  ErrorState,
  Field,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
  Select,
  Tabs,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, errorMessage } from '../lib/api'
import { cx, fmtDateTime } from '../lib/format'
import { useAsync, useDebounced, useDocumentTitle } from '../lib/hooks'
import type {
  Album,
  DeviceSummary,
  MediaAsset,
  Page,
  PlaybackTemplate,
  PlaybackTemplateApplyResult,
} from '../lib/types'

const MAX_ALBUMS = 50
const MAX_ASSETS = 500

type SelectorTab = 'albums' | 'photos'
type AlbumScope = 'mine' | 'public'

function snapshotOf(name: string, albumIds: string[], assetIds: string[]): string {
  return JSON.stringify({ name: name.trim(), albumIds, assetIds })
}

function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]
}

function PickAlbumCard({
  album,
  checked,
  disabled,
  onToggle,
}: {
  album: Album
  checked: boolean
  disabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      aria-label={`${checked ? '取消选择' : '选择整本'}相册「${album.name}」`}
      disabled={disabled && !checked}
      onClick={onToggle}
      className={cx(
        'group flex min-w-0 flex-col rounded-[20px] squircle border p-2 text-left transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        checked ? 'border-primary bg-[#f3f9ff] shadow-soft' : 'border-transparent bg-surface hover:-translate-y-0.5 hover:shadow-soft',
        disabled && !checked && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-[14px] squircle bg-chip">
        <Thumb src={album.cover_url} alt={album.name} rounded="rounded-[14px]" className="h-full w-full" />
        <span className="absolute top-2 left-2 rounded-full bg-black/45 px-2 py-0.5 text-[11px] text-white backdrop-blur-sm">
          {album.item_count} 张
        </span>
        <span
          aria-hidden="true"
          className={cx(
            'absolute top-2 right-2 flex size-6 items-center justify-center rounded-full border-2 transition-colors',
            checked ? 'border-primary bg-primary text-black shadow-sm' : 'border-white/90 bg-black/20 text-transparent',
          )}
        >
          <Check className="size-3.5" strokeWidth={2.8} />
        </span>
      </div>
      <span className="mt-2 line-clamp-2 px-1 text-[13px] leading-[18px] font-medium text-ink">{album.name}</span>
      <span className="mt-0.5 px-1 text-[11px] text-quiet">
        {album.is_system ? '公共相册 · 整本勾选' : '我的相册 · 整本勾选'}
      </span>
    </button>
  )
}

function PhotoPicker({
  selectedIds,
  onToggle,
}: {
  selectedIds: string[]
  onToggle: (asset: MediaAsset) => void
}) {
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebounced(query, 300)
  const firstQ = useAsync(
    (signal) =>
      api.get<Page<MediaAsset>>('/media', {
        signal,
        query: {
          include_public: true,
          media_type: 'image',
          status: 'active',
          limit: 60,
          q: debouncedQuery.trim() || undefined,
        },
      }),
    `queue-photo-picker:${debouncedQuery.trim()}`,
  )
  const [extra, setExtra] = useState<{ query: string; items: MediaAsset[]; nextCursor: string | null } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)

  useEffect(() => {
    setExtra(null)
    setMoreError(null)
  }, [debouncedQuery])

  const firstItems = firstQ.data?.items ?? []
  const extraMatches = extra?.query === debouncedQuery
  const extraItems = extraMatches ? extra.items : []
  const seen = new Set(firstItems.map((a) => a.id))
  const items = [...firstItems, ...extraItems.filter((a) => !seen.has(a.id))]
  const nextCursor = extraMatches ? extra.nextCursor : (firstQ.data?.next_cursor ?? null)

  async function loadMore() {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    setMoreError(null)
    try {
      const res = await api.get<Page<MediaAsset>>('/media', {
        query: {
          include_public: true,
          media_type: 'image',
          status: 'active',
          limit: 60,
          cursor: nextCursor,
          q: debouncedQuery.trim() || undefined,
        },
      })
      setExtra((prev) => ({
        query: debouncedQuery,
        items: [...(prev?.query === debouncedQuery ? prev.items : []), ...res.items],
        nextCursor: res.next_cursor ?? null,
      }))
    } catch (err) {
      setMoreError(errorMessage(err))
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索照片标题、故事或标签"
            aria-label="搜索可加入队列的照片"
            maxLength={120}
            className="h-11 pr-10 pl-10"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <p className="shrink-0 px-1 text-[12px] text-quiet">自己的照片与公共图库都可逐张勾选</p>
      </div>

      {firstQ.loading ? (
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 xl:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="skeleton aspect-square rounded-[16px] squircle" />
          ))}
        </div>
      ) : firstQ.error ? (
        <ErrorState error={firstQ.error} onRetry={firstQ.reload} title="照片加载失败" />
      ) : items.length === 0 ? (
        <div className="rounded-[18px] squircle bg-canvas px-4 py-8 text-center text-[13px] text-muted">
          {debouncedQuery.trim() ? `没有找到与“${debouncedQuery.trim()}”匹配的照片。` : '还没有可选择的照片，先去图库上传一些吧。'}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 xl:grid-cols-5">
            {items.map((asset) => {
              const checked = selectedIds.includes(asset.id)
              const disabled = !checked && selectedIds.length >= MAX_ASSETS
              return (
                <button
                  key={asset.id}
                  type="button"
                  aria-pressed={checked}
                  disabled={disabled}
                  aria-label={`${checked ? '取消选择' : '选择'}照片「${asset.title || '未命名照片'}」`}
                  onClick={() => onToggle(asset)}
                  className={cx(
                    'group relative aspect-square overflow-hidden rounded-[16px] squircle text-left transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
                    checked ? 'ring-2 ring-primary ring-offset-2 ring-offset-surface' : 'hover:brightness-[0.97]',
                    disabled && 'cursor-not-allowed opacity-50',
                  )}
                >
                  <Thumb src={asset.thumbnail_url} alt={asset.title || '照片'} rounded="rounded-[16px]" className="h-full w-full" />
                  <span
                    aria-hidden="true"
                    className={cx(
                      'absolute top-1.5 right-1.5 flex size-5 items-center justify-center rounded-full border-2 transition-colors',
                      checked ? 'border-primary bg-primary text-black' : 'border-white bg-black/20 text-transparent',
                    )}
                  >
                    <Check className="size-3" strokeWidth={2.8} />
                  </span>
                  {asset.title ? (
                    <span className="absolute inset-x-0 bottom-0 line-clamp-1 bg-gradient-to-t from-black/70 to-transparent px-2 pt-5 pb-1.5 text-[11px] leading-4 text-white">
                      {asset.title}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
          {moreError ? <p role="alert" className="text-[12px] text-danger">加载更多失败：{moreError}</p> : null}
          {nextCursor ? (
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" onClick={() => void loadMore()} loading={loadingMore}>
                加载更多照片
              </Button>
            </div>
          ) : (
            <p className="text-center text-[12px] text-quiet">已经显示全部匹配的照片</p>
          )}
        </>
      )}
    </div>
  )
}

export default function PlaybackQueuesPage() {
  useDocumentTitle('播放队列')
  const toast = useToast()
  const confirm = useConfirm()

  const templatesQ = useAsync(
    (signal) => api.get<{ items: PlaybackTemplate[] }>('/playback-templates', { signal }),
    'playback-templates',
  )
  const albumsQ = useAsync((signal) => api.get<{ items: Album[] }>('/albums', { signal }), 'queue-selector-albums')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'queue-devices')

  const templates = templatesQ.data?.items ?? []
  const albums = useMemo(() => albumsQ.data?.items ?? [], [albumsQ.data])
  const ownAlbums = useMemo(
    () => albums.filter((a) => !a.is_system).sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [albums],
  )
  const publicAlbums = useMemo(
    () => albums.filter((a) => a.is_system).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    [albums],
  )
  const manageableDevices = useMemo(
    () => (devicesQ.data?.items ?? []).filter((d) => d.role === 'owner' || d.role === 'manager'),
    [devicesQ.data],
  )

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingVersion, setEditingVersion] = useState<number | null>(null)
  const [name, setName] = useState('')
  const [albumIds, setAlbumIds] = useState<string[]>([])
  const [assetIds, setAssetIds] = useState<string[]>([])
  const [assetLabels, setAssetLabels] = useState<Record<string, string>>({})
  const [savedSnapshot, setSavedSnapshot] = useState(snapshotOf('', [], []))
  const [selectorTab, setSelectorTab] = useState<SelectorTab>('albums')
  const [albumScope, setAlbumScope] = useState<AlbumScope>('mine')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [targetDeviceId, setTargetDeviceId] = useState('')
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [applyResult, setApplyResult] = useState<PlaybackTemplateApplyResult | null>(null)
  const [renaming, setRenaming] = useState<PlaybackTemplate | null>(null)
  const [renameName, setRenameName] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renamingBusy, setRenamingBusy] = useState(false)

  const dirty = snapshotOf(name, albumIds, assetIds) !== savedSnapshot
  const targetDevice = manageableDevices.find((d) => d.id === targetDeviceId) || manageableDevices[0] || null
  const albumName = (id: string) => albums.find((a) => a.id === id)?.name || '已失效的相册'

  function loadTemplate(template: PlaybackTemplate) {
    setEditingId(template.id)
    setEditingVersion(template.version)
    setName(template.name)
    setAlbumIds([...template.album_ids])
    setAssetIds([...template.asset_ids])
    setAssetLabels(Object.fromEntries(template.assets.map((asset) => [asset.id, asset.title || '未命名照片'])))
    setSavedSnapshot(snapshotOf(template.name, template.album_ids, template.asset_ids))
    setSaveError(null)
    window.requestAnimationFrame(() => document.getElementById('queue-editor')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }

  async function startNewSelection() {
    if (dirty && !(await confirm({ title: '清空当前选择？', message: '还没有保存的选择和名称会丢失，已保存的模板不受影响。', confirmLabel: '清空并新建' }))) return
    setEditingId(null)
    setEditingVersion(null)
    setName('')
    setAlbumIds([])
    setAssetIds([])
    setSavedSnapshot(snapshotOf('', [], []))
    setSaveError(null)
  }

  function toggleAlbum(id: string) {
    if (!albumIds.includes(id) && albumIds.length >= MAX_ALBUMS) {
      toast.info('最多选择 50 本相册', '可以取消一些相册，或改用逐张选择。')
      return
    }
    setAlbumIds((prev) => toggleId(prev, id))
  }

  function toggleAsset(asset: MediaAsset) {
    const id = asset.id
    if (!assetIds.includes(id) && assetIds.length >= MAX_ASSETS) {
      toast.info('最多单独选择 500 张照片', '可以取消一些照片，或改用整本相册。')
      return
    }
    setAssetLabels((prev) => ({ ...prev, [id]: asset.title || '未命名照片' }))
    setAssetIds((prev) => toggleId(prev, id))
  }

  async function saveTemplate() {
    if (saving) return
    setSaveError(null)
    const cleanName = name.trim()
    if (!cleanName) {
      setSaveError('先给这个队列起个名字。')
      return
    }
    if (albumIds.length === 0 && assetIds.length === 0) {
      setSaveError('至少勾选一本相册或一张照片。')
      return
    }
    setSaving(true)
    try {
      const payload = { name: cleanName, album_ids: albumIds, asset_ids: assetIds }
      const saved = editingId
        ? await api.patch<PlaybackTemplate>(`/playback-templates/${editingId}`, {
            ...payload,
            expected_version: editingVersion ?? undefined,
          })
        : await api.post<PlaybackTemplate>('/playback-templates', payload)
      templatesQ.setData((prev) => {
        const list = prev?.items ?? []
        return { items: editingId ? list.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...list] }
      })
      setEditingId(saved.id)
      setEditingVersion(saved.version)
      setSavedSnapshot(snapshotOf(saved.name, saved.album_ids, saved.asset_ids))
      toast.success(editingId ? '队列模板已更新' : '队列模板已保存', `「${saved.name}」已保存，选择应用目标后即可用到相框。`)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function renameTemplate(e: FormEvent) {
    e.preventDefault()
    if (!renaming || renamingBusy) return
    setRenameError(null)
    const cleanName = renameName.trim()
    if (!cleanName) {
      setRenameError('请填写模板名称。')
      return
    }
    setRenamingBusy(true)
    try {
      const saved = await api.patch<PlaybackTemplate>(`/playback-templates/${renaming.id}`, {
        name: cleanName,
        expected_version: renaming.version,
      })
      templatesQ.setData((prev) => ({ items: (prev?.items ?? []).map((t) => (t.id === saved.id ? saved : t)) }))
      if (editingId === saved.id) {
        setName(saved.name)
        setEditingVersion(saved.version)
        // Update the saved baseline; any unsaved selection remains dirty.
        setSavedSnapshot(snapshotOf(saved.name, saved.album_ids, saved.asset_ids))
      }
      setRenaming(null)
      toast.success('模板已重命名', `现在叫「${saved.name}」。`)
    } catch (err) {
      setRenameError(errorMessage(err))
    } finally {
      setRenamingBusy(false)
    }
  }

  async function deleteTemplate(template: PlaybackTemplate) {
    const ok = await confirm({
      title: `删除模板「${template.name}」？`,
      message: '只会删除这份保存的队列模板。相册、照片和已经应用到相框的队列都不会改变。',
      confirmLabel: '删除模板',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await api.delete(`/playback-templates/${template.id}`)
      templatesQ.setData((prev) => ({ items: (prev?.items ?? []).filter((t) => t.id !== template.id) }))
      if (editingId === template.id) {
        setEditingId(null)
        setEditingVersion(null)
        setSavedSnapshot(snapshotOf(name, albumIds, assetIds))
      }
      toast.success('模板已删除', `「${template.name}」已从模板列表移除。`)
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    }
  }

  async function applyTemplate(template: PlaybackTemplate) {
    if (applyingId) return
    if (!targetDevice) {
      toast.info('还没有可管理的相框', '请先配对自己的设备，或接受他人的管理邀请。')
      return
    }
    const ok = await confirm({
      title: `把「${template.name}」用到「${targetDevice.name}」？`,
      message: '确认后这套选择会保存为该相框的播放队列，用于后续轮播选片；当前屏幕不会立刻更换。',
      confirmLabel: '保存到相框队列',
    })
    if (!ok) return
    setApplyingId(template.id)
    try {
      const result = await api.post<PlaybackTemplateApplyResult>(`/playback-templates/${template.id}/apply`, {
        device_id: targetDevice.id,
      })
      setApplyResult(result)
      toast.success(
        '已保存到相框队列',
        result.skipped_album_ids.length || result.skipped_asset_ids.length
          ? `可用 ${result.eligible_count} 张，已跳过 ${result.skipped_album_ids.length} 本相册和 ${result.skipped_asset_ids.length} 张失效照片。`
          : `后续选片会从 ${result.eligible_count} 张候选中按现有播放设置选取。`,
      )
    } catch (err) {
      toast.error('应用队列失败', errorMessage(err))
    } finally {
      setApplyingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        icon={ListMusic}
        title="播放队列"
        subtitle="可以整本勾选相册，也可以逐张挑照片。把常用搭配命名保存成模板，再一键用到自己的相框。"
        actions={
          <Button variant="secondary" size="sm" onClick={() => void startNewSelection()}>
            <Plus className="size-4" aria-hidden="true" />
            新建队列
          </Button>
        }
      />

      <InlineNotice tone="info" title="相册会跟着更新，单张照片固定不动">
        选中的相册以后新增照片会自动进入候选队列；单独勾选的照片只保留这一次挑中的那张。应用模板只修改播放队列配置，不替换你现在正在显示的这张照片。
      </InlineNotice>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <section id="queue-editor" aria-labelledby="queue-editor-title" className="scroll-mt-24 rounded-[26px] squircle bg-surface p-4 shadow-soft sm:p-5 md:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex size-9 items-center justify-center rounded-[12px] squircle bg-primary-soft text-ink">
                  <Bookmark className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <div>
                  <h2 id="queue-editor-title" className="text-[18px] leading-6 font-medium text-ink md:text-[20px]">
                    {editingId ? '编辑队列模板' : '挑选队列内容'}
                  </h2>
                  <p className="text-[12px] text-quiet">已选 {albumIds.length} 本相册、{assetIds.length} 张单张照片</p>
                </div>
              </div>
            </div>
            {editingId ? <Badge tone="sky">正在编辑已保存模板</Badge> : <Badge tone="neutral">新模板</Badge>}
          </div>

          <div className="mt-5">
            <Tabs<SelectorTab>
              ariaLabel="队列内容选择方式"
              value={selectorTab}
              onChange={setSelectorTab}
              items={[
                { id: 'albums', label: '按整本相册', icon: FolderOpen, count: albumIds.length },
                { id: 'photos', label: '逐张挑照片', icon: Images, count: assetIds.length },
              ]}
            />
          </div>

          {selectorTab === 'albums' ? (
            <div className="mt-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs<AlbumScope>
                  ariaLabel="相册归属"
                  value={albumScope}
                  onChange={setAlbumScope}
                  items={[
                    { id: 'mine', label: '我的相册', count: ownAlbums.length },
                    { id: 'public', label: '公共相册', count: publicAlbums.length },
                  ]}
                />
                <p className="px-1 text-[12px] text-quiet">点一本相册即可全选或取消整本</p>
              </div>
              {albumsQ.loading && !albumsQ.data ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="rounded-[20px] squircle bg-canvas p-2">
                      <div className="skeleton aspect-[4/3] rounded-[14px]" />
                      <div className="skeleton mt-2 h-4 w-2/3 rounded-full" />
                    </div>
                  ))}
                </div>
              ) : albumsQ.error && !albumsQ.data ? (
                <ErrorState error={albumsQ.error} onRetry={albumsQ.reload} title="相册加载失败" />
              ) : (
                (() => {
                  const current = albumScope === 'mine' ? ownAlbums : publicAlbums
                  if (current.length === 0) {
                    return (
                      <div className="rounded-[18px] squircle bg-canvas px-4 py-8 text-center text-[13px] text-muted">
                        {albumScope === 'mine' ? (
                          <>
                            还没有自己的相册。可以切换到公共相册，或去{' '}
                            <Link to="/albums" className="font-medium text-link underline underline-offset-2">
                              相册页
                            </Link>{' '}
                            新建一个。
                          </>
                        ) : (
                          '目前没有公共相册，可以先从自己的相册或单张照片挑选。'
                        )}
                      </div>
                    )
                  }
                  return (
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {current.map((album) => {
                        const checked = albumIds.includes(album.id)
                        return (
                          <PickAlbumCard
                            key={album.id}
                            album={album}
                            checked={checked}
                            disabled={!checked && albumIds.length >= MAX_ALBUMS}
                            onToggle={() => toggleAlbum(album.id)}
                          />
                        )
                      })}
                    </div>
                  )
                })()
              )}
            </div>
          ) : (
            <div className="mt-4">
              <PhotoPicker selectedIds={assetIds} onToggle={toggleAsset} />
            </div>
          )}

          <div className="mt-6 border-t border-chip pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[14px] font-medium text-ink">已选择的队列内容</h3>
              {albumIds.length + assetIds.length > 0 ? (
                <button
                  type="button"
                  onClick={() => void startNewSelection()}
                  className="text-[12px] font-medium text-link hover:underline"
                >
                  清空并新建
                </button>
              ) : null}
            </div>
            {albumIds.length + assetIds.length === 0 ? (
              <p className="mt-2 rounded-[16px] squircle bg-canvas px-3.5 py-3 text-[13px] text-muted">
                还没有选择内容。在上面勾选相册或照片，选好后给这份队列命名保存即可。
              </p>
            ) : (
              <div className="mt-2 flex max-h-48 flex-wrap gap-2 overflow-y-auto pr-1">
                {albumIds.map((id) => (
                  <span key={`album:${id}`} className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-[#ebf4fd] py-1 pr-1 pl-3 text-[12px] text-ink">
                    <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">整本 · {albumName(id)}</span>
                    <button
                      type="button"
                      aria-label={`从队列移除相册「${albumName(id)}」`}
                      onClick={() => toggleAlbum(id)}
                      className="flex size-5 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-white/70 hover:text-ink"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {assetIds.map((id, index) => (
                  <span key={`asset:${id}`} className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-chip py-1 pr-1 pl-3 text-[12px] text-ink">
                    <span className="truncate">单张 #{index + 1} · {assetLabels[id] || `照片 ${id.slice(0, 8)}`}</span>
                    <button
                      type="button"
                      aria-label={`从队列移除第 ${index + 1} 张单张照片`}
                      onClick={() => setAssetIds((prev) => prev.filter((assetId) => assetId !== id))}
                      className="flex size-5 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-white/70 hover:text-ink"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="mt-5 flex flex-col gap-3">
              <Field label="模板名称" htmlFor="queue-template-name" required hint="最多 60 个字符；之后可按名字找到并应用到相框。">
                <Input
                  id="queue-template-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={60}
                  placeholder="例如：周末客厅轮播"
                  autoComplete="off"
                />
              </Field>
              {saveError ? (
                <div role="alert" className="rounded-[14px] squircle bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger">
                  {saveError}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={() => void saveTemplate()} loading={saving} disabled={albumIds.length + assetIds.length === 0}>
                  <Save className="size-4" aria-hidden="true" />
                  {editingId ? '保存修改' : '保存为队列模板'}
                </Button>
                {editingId ? (
                  <Button variant="ghost" onClick={() => void startNewSelection()}>
                    另建一个新模板
                  </Button>
                ) : null}
                {dirty && (editingId || albumIds.length + assetIds.length > 0) ? <span className="text-[12px] text-warn">有尚未保存的更改</span> : null}
              </div>
            </div>
          </div>
        </section>

        <aside aria-labelledby="saved-queues-title" className="flex min-w-0 flex-col gap-4 xl:sticky xl:top-20">
          <div className="rounded-[24px] squircle bg-surface p-4 shadow-soft">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 id="saved-queues-title" className="text-[17px] font-medium text-ink">我的队列模板</h2>
                <p className="mt-0.5 text-[12px] text-quiet">已保存 {templates.length} 个</p>
              </div>
              <Badge tone="neutral">私有</Badge>
            </div>
            <div className="mt-4 flex flex-col gap-2">
              <label htmlFor="queue-target-device" className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-muted">
                <Smartphone className="size-3.5" aria-hidden="true" />
                应用到哪台相框
              </label>
              {devicesQ.loading && !devicesQ.data ? (
                <div className="skeleton h-11 rounded-[14px]" />
              ) : manageableDevices.length > 0 ? (
                <Select
                  id="queue-target-device"
                  value={targetDevice?.id || ''}
                  onChange={(e) => setTargetDeviceId(e.target.value)}
                >
                  {manageableDevices.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}{device.online ? ' · 在线' : ' · 离线'}
                    </option>
                  ))}
                </Select>
              ) : (
                <p className="rounded-[14px] squircle bg-canvas px-3 py-2.5 text-[12px] leading-5 text-muted">
                  没有可管理的相框。请先在{' '}
                  <Link to="/pair" className="text-link underline underline-offset-2">配对设备</Link>{' '}
                  配对，或接受他人的管理邀请。
                </p>
              )}
              {devicesQ.error ? (
                <button type="button" onClick={devicesQ.reload} className="px-1 text-left text-[12px] text-danger underline">
                  设备列表加载失败，点击重试
                </button>
              ) : null}
            </div>
          </div>

          {applyResult ? (
            <InlineNotice tone="success" title={`已保存到「${applyResult.device_name}」的队列`}>
              <p>
                可用 {applyResult.eligible_count} 张候选，配置版本 v{applyResult.config_version}。
                {applyResult.pending ? '等待相框下次同步应用。' : '相框已同步到该配置版本。'}当前画面不会被立即替换。
              </p>
              {applyResult.skipped_album_ids.length || applyResult.skipped_asset_ids.length ? (
                <p className="mt-1">已跳过 {applyResult.skipped_album_ids.length} 本不可用相册、{applyResult.skipped_asset_ids.length} 张不可用照片。</p>
              ) : null}
              <Link to={`/devices/${applyResult.device_id}`} className="mt-1 inline-block font-medium underline underline-offset-2">
                查看相框配置
              </Link>
            </InlineNotice>
          ) : null}

          {templatesQ.loading && !templatesQ.data ? (
            <div className="flex flex-col gap-3">
              {Array.from({ length: 2 }).map((_, i) => (
                <div key={i} className="rounded-[22px] squircle bg-surface p-4 shadow-soft">
                  <div className="skeleton h-5 w-1/2 rounded-full" />
                  <div className="skeleton mt-3 h-4 w-full rounded-full" />
                  <div className="skeleton mt-2 h-4 w-2/3 rounded-full" />
                </div>
              ))}
            </div>
          ) : templatesQ.error && !templatesQ.data ? (
            <ErrorState error={templatesQ.error} onRetry={templatesQ.reload} title="模板加载失败" />
          ) : templates.length === 0 ? (
            <div className="rounded-[24px] squircle bg-surface px-4 py-7 text-center shadow-soft">
              <div className="mx-auto flex size-11 items-center justify-center rounded-[15px] squircle bg-primary-soft text-ink">
                <ListMusic className="size-5" aria-hidden="true" />
              </div>
              <p className="mt-3 text-[14px] font-medium text-ink">还没有保存的队列模板</p>
              <p className="mt-1 text-[12px] leading-5 text-muted">在左边选好相册或照片，起个名字保存，以后就能反复使用。</p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {templates.map((template) => (
                <article
                  key={template.id}
                  className={cx(
                    'rounded-[22px] squircle bg-surface p-4 shadow-soft transition-shadow',
                    editingId === template.id && 'ring-2 ring-primary/50',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="break-words text-[15px] leading-6 font-medium text-ink">{template.name}</h3>
                      <p className="mt-0.5 text-[11px] text-quiet">更新于 {fmtDateTime(template.updated_at)} · v{template.version}</p>
                    </div>
                    {editingId === template.id ? <Badge tone="sky">编辑中</Badge> : null}
                  </div>

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {template.albums.map((album) => (
                      <Badge key={album.id} tone={album.is_system ? 'sky' : 'neutral'}>
                        <FolderOpen className="size-3" aria-hidden="true" />
                        {album.name} · {album.item_count} 张
                      </Badge>
                    ))}
                    {template.album_ids.length > template.albums.length ? (
                      <Badge tone="warn">{template.album_ids.length - template.albums.length} 本相册已失效</Badge>
                    ) : null}
                  </div>
                  {template.assets.length > 0 ? (
                    <div className="mt-3">
                      <div className="flex items-center gap-2">
                        {template.assets.slice(0, 6).map((asset) => (
                          <Thumb
                            key={asset.id}
                            src={asset.thumbnail_url}
                            alt={asset.title || '单独选择的照片'}
                            rounded="rounded-[9px]"
                            className="size-10 shrink-0 bg-chip"
                          />
                        ))}
                        {template.assets.length > 6 ? <span className="text-[11px] text-quiet">+{template.assets.length - 6}</span> : null}
                        <span className="ml-auto text-[11px] text-quiet">另选 {template.assets.length} 张单张</span>
                      </div>
                    </div>
                  ) : null}
                  {template.asset_ids.length > template.assets.length ? (
                    <p className="mt-2 text-[11px] text-warn">有 {template.asset_ids.length - template.assets.length} 张已失效或不可用，应用时会跳过。</p>
                  ) : null}

                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      className="col-span-2"
                      loading={applyingId === template.id}
                      disabled={!targetDevice || (!!applyingId && applyingId !== template.id)}
                      onClick={() => void applyTemplate(template)}
                    >
                      <Send className="size-3.5" aria-hidden="true" />
                      应用到{targetDevice ? `「${targetDevice.name}」` : '相框'}
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => loadTemplate(template)}>
                      <Pencil className="size-3.5" aria-hidden="true" />
                      加载编辑
                    </Button>
                    <div className="grid grid-cols-2 gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`重命名模板「${template.name}」`}
                        title="重命名"
                        onClick={() => {
                          setRenaming(template)
                          setRenameName(template.name)
                          setRenameError(null)
                        }}
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                        <span className="sr-only">重命名</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`删除模板「${template.name}」`}
                        title="删除"
                        className="text-danger"
                        onClick={() => void deleteTemplate(template)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        <span className="sr-only">删除</span>
                      </Button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </aside>
      </div>

      {renaming ? (
        <Modal
          open
          onClose={() => {
            if (!renamingBusy) setRenaming(null)
          }}
          title="重命名队列模板"
          size="sm"
          dismissible={!renamingBusy}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRenaming(null)} disabled={renamingBusy}>取消</Button>
              <Button variant="primary" type="submit" form="rename-queue-form" loading={renamingBusy}>保存名称</Button>
            </>
          }
        >
          <form id="rename-queue-form" onSubmit={renameTemplate} className="flex flex-col gap-4" noValidate>
            <Field label="新名称" htmlFor="rename-queue-input" required error={renameError}>
              <Input
                id="rename-queue-input"
                value={renameName}
                onChange={(e) => setRenameName(e.target.value)}
                maxLength={60}
                data-autofocus
                autoFocus
                autoComplete="off"
              />
            </Field>
          </form>
        </Modal>
      ) : null}

      {templatesQ.error && templatesQ.data ? (
        <div className="text-center text-[12px] text-danger">
          刷新模板列表失败：
          <button type="button" className="underline" onClick={templatesQ.reload}>点击重试</button>
        </div>
      ) : null}
      {albumsQ.error && albumsQ.data ? (
        <div className="text-center text-[12px] text-danger">
          相册列表可能不是最新：
          <button type="button" className="underline" onClick={albumsQ.reload}>点击刷新</button>
        </div>
      ) : null}
      {templates.length === 0 && !templatesQ.loading ? null : (
        <p className="text-center text-[12px] text-quiet">队列模板仅你自己可见；应用需要是目标相框的所有者或管理员。</p>
      )}
    </div>
  )
}
