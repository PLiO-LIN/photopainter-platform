import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, Check, FolderOpen, HardDrive, ImagePlus, Plus, Trash2, X } from 'lucide-react'
import { Button, ErrorState, Field, InlineNotice, Input, Modal, Tabs } from '../ui'
import { Thumb } from '../Thumb'
import { LibraryPhotoPicker } from '../gallery/LibraryPhotoPicker'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { cx } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { Album, DeviceConfigResponse, MediaAsset, PlaybackTemplate } from '../../lib/types'

type PlayMode = 'single' | 'sequential' | 'shuffle' | 'weighted' | 'recent'
type SelectorTab = 'albums' | 'photos'
type AlbumScope = 'mine' | 'public'
type DraftPhoto = { id: string; title?: string | null; thumbnail_url?: string | null }

const MAX_ALBUMS = 50

const MODE_OPTIONS: Array<{ value: PlayMode; title: string; hint: string }> = [
  { value: 'single', title: '单图播放', hint: '只循环一张指定的照片' },
  { value: 'sequential', title: '顺序循环', hint: '按相册与照片顺序逐张循环' },
  { value: 'shuffle', title: '随机循环', hint: '每次从候选里随机抽取' },
  { value: 'weighted', title: '加权随机', hint: '按相册权重调整出现频率' },
  { value: 'recent', title: '最新优先', hint: '优先播放较新的照片' },
]

function normalizeWeight(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(10, Math.max(0.1, Math.round(value * 10) / 10))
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
      <span className="mt-0.5 px-1 text-[11px] text-quiet">{album.is_system ? '公共相册 · 整本勾选' : '我的相册 · 整本勾选'}</span>
    </button>
  )
}

export function DevicePlaybackModal({
  open,
  deviceId,
  config,
  canManage,
  onClose,
  onSaved,
}: {
  open: boolean
  deviceId: string
  config: DeviceConfigResponse | null
  canManage: boolean
  onClose: () => void
  onSaved: (next: DeviceConfigResponse) => void
}) {
  const toast = useToast()
  const confirm = useConfirm()
  const templatesQ = useAsync(
    (signal) => api.get<{ items: PlaybackTemplate[] }>('/playback-templates', { signal }),
    'device-playback-templates',
    { enabled: open },
  )
  const albumsQ = useAsync(
    (signal) => api.get<{ items: Album[] }>('/albums', { signal }),
    'device-playback-albums',
    { enabled: open },
  )
  const initialAssetIds = useMemo(() => {
    const ids = (config?.settings.playback?.asset_ids || []).filter(Boolean)
    return ids.length <= 40 ? ids : []
  }, [config])
  const assetMetaQ = useAsync(
    async (signal) => {
      const assets = await Promise.all(
        initialAssetIds.map((id) => api.get<MediaAsset>(`/media/${id}`, { signal }).catch(() => null)),
      )
      return { items: assets.filter((asset): asset is MediaAsset => asset !== null) }
    },
    `device-playback-asset-meta:${initialAssetIds.join(',')}`,
    { enabled: open && initialAssetIds.length > 0 },
  )

  const [mode, setMode] = useState<PlayMode>('weighted')
  const [source, setSource] = useState<'photos' | 'storage_library'>('photos')
  const [albumIds, setAlbumIds] = useState<string[]>([])
  const [albumWeights, setAlbumWeights] = useState<Record<string, number>>({})
  const [assetIds, setAssetIds] = useState<string[]>([])
  const [assetLabels, setAssetLabels] = useState<Record<string, string>>({})
  const [singleAsset, setSingleAsset] = useState<DraftPhoto | null>(null)
  const [selectorTab, setSelectorTab] = useState<SelectorTab>('albums')
  const [albumScope, setAlbumScope] = useState<AlbumScope>('mine')
  const [templateName, setTemplateName] = useState('')
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null)
  const [editingTemplateVersion, setEditingTemplateVersion] = useState<number | null>(null)
  const [templateBusy, setTemplateBusy] = useState(false)
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const storageQ = useAsync(
    (signal) => api.get<{ items?: Array<{ status?: string }> }>(`/devices/${deviceId}/storage`, { signal }),
    `device-playback-storage:${deviceId}`,
    { enabled: open && source === 'storage_library' },
  )

  useEffect(() => {
    if (!open || !config) return
    const playback = config.settings.playback || { sources: [], asset_ids: [], order: 'weighted' }
    setSource(playback.source === 'storage_library' ? 'storage_library' : 'photos')
    const sources = (playback.sources || []).filter((source) => source.album_id)
    const ids = (playback.asset_ids || []).filter(Boolean)
    const singleOnly = sources.length === 0 && ids.length === 1
    const allowed = ['weighted', 'shuffle', 'sequential', 'recent'] as PlayMode[]
    setMode(singleOnly ? 'single' : allowed.includes(playback.order as PlayMode) ? (playback.order as PlayMode) : 'weighted')
    setAlbumIds(sources.map((source) => source.album_id))
    setAlbumWeights(Object.fromEntries(sources.map((source) => [source.album_id, normalizeWeight(Number(source.weight ?? 1))])))
    setAssetIds(ids)
    setAssetLabels({})
    setSingleAsset(singleOnly ? { id: ids[0] } : null)
    setSelectorTab('albums')
    setAlbumScope('mine')
    setTemplateName('')
    setEditingTemplateId(null)
    setEditingTemplateVersion(null)
    setTemplateError(null)
    setError(null)
  }, [open, config])

  useEffect(() => {
    const assets = assetMetaQ.data?.items ?? []
    if (assets.length === 0) return
    setAssetLabels((previous) => {
      const updated = { ...previous }
      for (const asset of assets) updated[asset.id] = asset.title || '未命名照片'
      return updated
    })
    setSingleAsset((previous) => {
      if (!previous) return previous
      const matched = assets.find((asset) => asset.id === previous.id)
      return matched
        ? { id: matched.id, title: matched.title, thumbnail_url: matched.thumbnail_url }
        : previous
    })
  }, [assetMetaQ.data])

  const templates = templatesQ.data?.items ?? []
  const albums = useMemo(() => albumsQ.data?.items ?? [], [albumsQ.data])
  const ownAlbums = useMemo(
    () => albums.filter((album) => !album.is_system).sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [albums],
  )
  const publicAlbums = useMemo(
    () => albums.filter((album) => album.is_system).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    [albums],
  )
  const selectedAssetSet = useMemo(() => new Set(assetIds), [assetIds])
  const selectedSingleSet = useMemo(() => new Set(singleAsset ? [singleAsset.id] : []), [singleAsset])
  const selectedAlbumIds = useMemo(() => new Set(albumIds), [albumIds])
  const templateAlbumIds = mode === 'single' ? [] : albumIds
  const templateAssetIds = mode === 'single' ? (singleAsset ? [singleAsset.id] : []) : assetIds
  const hasContentForTemplate = templateAlbumIds.length + templateAssetIds.length > 0
  const albumName = (id: string) => albums.find((album) => album.id === id)?.name || '已失效的相册'

  function toggleAlbum(id: string) {
    if (albumIds.includes(id)) {
      setAlbumIds((previous) => previous.filter((item) => item !== id))
      return
    }
    if (albumIds.length >= MAX_ALBUMS) {
      toast.info('最多选择 50 本相册', '可以取消一些相册，或改用逐张选择。')
      return
    }
    setAlbumIds((previous) => [...previous, id])
    setAlbumWeights((previous) => ({ ...previous, [id]: previous[id] ?? 1 }))
  }

  function moveAlbum(index: number, delta: number) {
    const target = index + delta
    if (target < 0 || target >= albumIds.length) return
    const next = [...albumIds]
    ;[next[index], next[target]] = [next[target], next[index]]
    setAlbumIds(next)
  }

  function handleAssetSelection(next: Set<string>, assets?: MediaAsset[]) {
    setAssetIds(Array.from(next))
    if (assets && assets.length > 0) {
      setAssetLabels((previous) => {
        const updated = { ...previous }
        for (const asset of assets) updated[asset.id] = asset.title || '未命名照片'
        return updated
      })
    }
  }

  function handleSingleSelection(next: Set<string>, assets?: MediaAsset[]) {
    const id = Array.from(next)[0]
    if (!id) {
      setSingleAsset(null)
      return
    }
    const picked = assets?.find((asset) => asset.id === id)
    setSingleAsset(picked ? { id: picked.id, title: picked.title, thumbnail_url: picked.thumbnail_url } : { id })
  }

  function chooseMode(next: PlayMode) {
    if (next === 'single' && !singleAsset && albumIds.length === 0 && assetIds.length === 1) {
      const id = assetIds[0]
      setSingleAsset({ id, title: assetLabels[id] || null })
    }
    setMode(next)
    setError(null)
  }

  function clearSelection() {
    setAlbumIds([])
    setAssetIds([])
    setSingleAsset(null)
  }

  async function loadTemplate(template: PlaybackTemplate) {
    if (templateBusy) return
    const nextAlbumIds = template.albums.map((album) => album.id)
    const nextAssets = template.assets
    const nextAssetIds = nextAssets.map((asset) => asset.id)
    setAlbumIds(nextAlbumIds)
    setAlbumWeights(Object.fromEntries(nextAlbumIds.map((id) => [id, 1])))
    setAssetIds(nextAssetIds)
    setAssetLabels(Object.fromEntries(nextAssets.map((asset) => [asset.id, asset.title || '未命名照片'])))
    const singleOnly = nextAlbumIds.length === 0 && nextAssetIds.length === 1
    setSingleAsset(singleOnly ? { id: nextAssetIds[0], title: nextAssets[0].title, thumbnail_url: nextAssets[0].thumbnail_url } : null)
    if (mode === 'single' && !singleOnly) setMode('sequential')
    setSelectorTab(nextAlbumIds.length > 0 || nextAssetIds.length === 0 ? 'albums' : 'photos')
    setEditingTemplateId(template.id)
    setEditingTemplateVersion(template.version)
    setTemplateName(template.name)
    setTemplateError(null)
    setError(null)
    const skipped = (template.album_ids.length - nextAlbumIds.length) + (template.asset_ids.length - nextAssetIds.length)
    if (skipped > 0) {
      toast.info('已载入我的播放队列', `已跳过 ${skipped} 个已失效的相册或照片引用。`)
    } else {
      toast.success('已载入我的播放队列', `「${template.name}」已填入，可继续调整后保存到设备。`)
    }
  }

  async function saveTemplate() {
    if (templateBusy) return
    setTemplateError(null)
    const cleanName = templateName.trim()
    if (!cleanName) {
      setTemplateError('先给这份播放队列起个名字。')
      return
    }
    if (!hasContentForTemplate) {
      setTemplateError('先选择相册或多张照片，再保存到我的播放队列。')
      return
    }
    setTemplateBusy(true)
    try {
      const payload = { name: cleanName, album_ids: templateAlbumIds, asset_ids: templateAssetIds }
      const saved = editingTemplateId
        ? await api.patch<PlaybackTemplate>(`/playback-templates/${editingTemplateId}`, {
            ...payload,
            expected_version: editingTemplateVersion ?? undefined,
          })
        : await api.post<PlaybackTemplate>('/playback-templates', payload)
      templatesQ.setData((previous) => {
        const list = previous?.items ?? []
        return {
          items: editingTemplateId
            ? list.map((template) => (template.id === saved.id ? saved : template))
            : [saved, ...list],
        }
      })
      setEditingTemplateId(saved.id)
      setEditingTemplateVersion(saved.version)
      setTemplateName(saved.name)
      toast.success(editingTemplateId ? '我的播放队列已更新' : '已保存到我的播放队列', `「${saved.name}」已保存。下次可以在这里载入它。`)
    } catch (err) {
      setTemplateError(errorMessage(err))
    } finally {
      setTemplateBusy(false)
    }
  }

  async function deleteTemplate(template: PlaybackTemplate) {
    if (templateBusy) return
    const ok = await confirm({
      title: `删除我的播放队列「${template.name}」？`,
      message: '只会删除保存的这份相册/照片组合；相册、照片和这台相框已经生效的播放设置都不会改变。',
      confirmLabel: '删除播放队列',
      tone: 'danger',
    })
    if (!ok) return
    setTemplateBusy(true)
    try {
      await api.delete(`/playback-templates/${template.id}`)
      templatesQ.setData((previous) => ({ items: (previous?.items ?? []).filter((item) => item.id !== template.id) }))
      if (editingTemplateId === template.id) {
        setEditingTemplateId(null)
        setEditingTemplateVersion(null)
        setTemplateName('')
      }
      toast.success('已删除我的播放队列', `「${template.name}」已从我的播放队列中移除。`)
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    } finally {
      setTemplateBusy(false)
    }
  }

  async function saveToDevice() {
    if (!canManage || saving || !config) return
    setError(null)
    if (source === 'photos' && mode === 'single' && !singleAsset) {
      setError('单图播放需要先在下面选择一张照片。')
      return
    }
    setSaving(true)
    try {
      const selectedAlbumIds = source === 'storage_library' || mode === 'single' ? [] : albumIds
      // The legacy config API requires every source album to be linked first.
      // Linking is idempotent; after it settles we refetch the latest version
      // and write the complete playback selection atomically.
      for (const albumId of selectedAlbumIds) {
        await api.post<{ ok: boolean; album_id: string; config_version?: number }>(`/devices/${deviceId}/albums`, { album_id: albumId })
      }
      const latest = await api.get<DeviceConfigResponse>(`/devices/${deviceId}/config`)
      const nextPlayback = {
        ...(latest.settings.playback || {}),
        source,
        sources: selectedAlbumIds.map((id) => ({
          album_id: id,
          weight: normalizeWeight(albumWeights[id] ?? 1),
        })),
        asset_ids: mode === 'single' && singleAsset ? [singleAsset.id] : assetIds,
        order: mode === 'single' ? 'sequential' : mode,
      }
      const updated = await api.patch<DeviceConfigResponse>(`/devices/${deviceId}/config`, {
        expected_version: latest.version,
        settings: { playback: nextPlayback },
      })
      const label = MODE_OPTIONS.find((option) => option.value === mode)?.title || '轮播'
      if (source === 'storage_library') {
        toast.success('已选择储存卡照片库', '相框会优先本地读取已同步的成片，离线也可用机身按键切图。')
      } else {
        toast.success('播放设置已保存', `之后会按「${label}」选片。下一次切图时生效。`)
      }
      onSaved(updated)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  if (!open || !config) return null

  return (
    <Modal
      open
      onClose={onClose}
      title="播放设置"
      description="在设备里直接选要播放的相册或多张照片，再选播放方式。保存只更新后续轮播，不会立刻更换当前画面。"
      size="xl"
      dismissible={!saving && !templateBusy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving || templateBusy}>
            取消
          </Button>
          {canManage ? (
            <Button variant="primary" onClick={() => void saveToDevice()} loading={saving} disabled={templateBusy}>
              保存到相框
            </Button>
          ) : null}
        </>
      }
    >
      <fieldset disabled={!canManage || saving || templateBusy} className="flex min-w-0 flex-col gap-5">
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}

        <Tabs<'photos' | 'storage_library'>
          ariaLabel="播放源"
          value={source}
          onChange={(next) => {
            setSource(next)
            setError(null)
          }}
          items={[
            { id: 'photos', label: '图库照片', icon: ImagePlus },
            { id: 'storage_library', label: '储存卡照片库', icon: HardDrive },
          ]}
        />

        <div className={source === 'photos' ? 'contents' : 'hidden'}>
        <section className="flex flex-col gap-3" aria-labelledby="device-play-mode-title">
          <div>
            <h3 id="device-play-mode-title" className="text-[15px] font-medium text-ink">播放方式</h3>
            <p className="mt-0.5 text-[12px] leading-5 text-quiet">当前设备使用哪种顺序从候选照片里选下一张。</p>
          </div>
          <div role="group" aria-label="播放方式" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {MODE_OPTIONS.map((option) => {
              const active = mode === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => chooseMode(option.value)}
                  className={cx(
                    'flex min-h-[62px] items-start gap-2.5 rounded-[16px] squircle border p-3 text-left transition-colors',
                    active ? 'border-primary bg-primary-soft' : 'border-transparent bg-canvas hover:border-chip-strong hover:bg-surface',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cx(
                      'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border-2',
                      active ? 'border-primary bg-primary text-black' : 'border-quiet/50 text-transparent',
                    )}
                  >
                    <Check className="size-2.5" strokeWidth={3.2} />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-ink">{option.title}</span>
                    <span className="mt-0.5 block text-[11px] leading-4 text-quiet">{option.hint}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        {mode === 'single' ? (
          <section className="flex flex-col gap-3" aria-labelledby="device-single-photo-title">
            <div>
              <h3 id="device-single-photo-title" className="text-[15px] font-medium text-ink">只播放一张照片</h3>
              <p className="mt-0.5 text-[12px] leading-5 text-quiet">从我的图库或公共图库选一张，相框会一直循环这一张，直到你再次修改播放设置。</p>
            </div>
            <div className="rounded-[18px] squircle bg-canvas p-3">
              <LibraryPhotoPicker selectedIds={selectedSingleSet} onChange={handleSingleSelection} single />
            </div>
            {singleAsset ? (
              <p className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-ink">
                <ImagePlus className="size-3.5 text-icon" aria-hidden="true" />
                已选：{singleAsset.title || '未命名照片'}
              </p>
            ) : null}
          </section>
        ) : (
          <>
            <section className="flex flex-col gap-3" aria-labelledby="device-play-content-title">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                  <h3 id="device-play-content-title" className="text-[15px] font-medium text-ink">播放内容</h3>
                  <p className="mt-0.5 text-[12px] leading-5 text-quiet">
                    可以选一本或多本相册，也可以一次次勾选多张照片；相册里以后新增的照片会自动进入候选。
                  </p>
                </div>
                {albumIds.length + assetIds.length > 0 ? (
                  <button type="button" onClick={clearSelection} className="text-[12px] font-medium text-link hover:underline">
                    使用全部可用照片
                  </button>
                ) : null}
              </div>
              <Tabs<SelectorTab>
                ariaLabel="播放内容选择方式"
                value={selectorTab}
                onChange={setSelectorTab}
                items={[
                  { id: 'albums', label: '按整本相册', icon: FolderOpen, count: albumIds.length },
                  { id: 'photos', label: '多张图', icon: ImagePlus, count: assetIds.length },
                ]}
              />
              {selectorTab === 'albums' ? (
                <div className="flex flex-col gap-3">
                  <Tabs<AlbumScope>
                    ariaLabel="相册归属"
                    value={albumScope}
                    onChange={setAlbumScope}
                    items={[
                      { id: 'mine', label: '我的相册', count: ownAlbums.length },
                      { id: 'public', label: '公共相册', count: publicAlbums.length },
                    ]}
                  />
                  {albumsQ.loading && !albumsQ.data ? (
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {Array.from({ length: 6 }).map((_, index) => (
                        <div key={index} className="rounded-[20px] squircle bg-canvas p-2">
                          <div className="skeleton aspect-[4/3] rounded-[14px]" />
                          <div className="skeleton mt-2 h-4 w-2/3 rounded-full" />
                        </div>
                      ))}
                    </div>
                  ) : albumsQ.error && !albumsQ.data ? (
                    <ErrorState error={albumsQ.error} onRetry={albumsQ.reload} title="相册加载失败" />
                  ) : (albumScope === 'mine' ? ownAlbums : publicAlbums).length === 0 ? (
                    <div className="rounded-[18px] squircle bg-canvas px-4 py-8 text-center text-[13px] text-muted">
                      {albumScope === 'mine'
                        ? '还没有自己的相册。可以切换到公共相册，或选择「多张图」逐张挑照片。'
                        : '目前没有公共相册。可以切换到我的相册，或选择「多张图」逐张挑照片。'}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {(albumScope === 'mine' ? ownAlbums : publicAlbums).map((album) => {
                        const checked = selectedAlbumIds.has(album.id)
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
                  )}
                </div>
              ) : (
                <div className="rounded-[18px] squircle bg-canvas p-3">
                  <LibraryPhotoPicker selectedIds={selectedAssetSet} onChange={handleAssetSelection} />
                </div>
              )}
            </section>

            <section className="rounded-[18px] squircle bg-canvas p-3.5" aria-labelledby="device-selected-content-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="device-selected-content-title" className="text-[13px] font-medium text-ink">已选播放内容</h3>
                <span className="text-[12px] text-quiet">
                  {albumIds.length + assetIds.length > 0
                    ? `${albumIds.length} 本相册 · ${assetIds.length} 张单图`
                    : '没有限定内容，使用设备全部可用照片'}
                </span>
              </div>
              {albumIds.length + assetIds.length === 0 ? (
                <p className="mt-2 text-[12px] leading-5 text-quiet">上面不勾选任何内容时，会沿用设备默认的全部可用照片。</p>
              ) : (
                <div className="mt-2.5 flex flex-col gap-1.5">
                  {albumIds.map((id, index) => (
                    <div key={id} className="flex flex-wrap items-center gap-2 rounded-[14px] squircle bg-surface px-3 py-2">
                      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] font-medium text-ink">
                        <span className="tabular text-[11px] text-quiet">{index + 1}.</span>
                        <FolderOpen className="size-3.5 shrink-0 text-icon" aria-hidden="true" />
                        <span className="truncate">{albumName(id)}</span>
                      </span>
                      {mode === 'weighted' ? (
                        <label className="flex items-center gap-1 text-[11px] text-quiet">
                          权重
                          <Input
                            aria-label={`${albumName(id)} 权重`}
                            type="number"
                            min={0.1}
                            max={10}
                            step={0.1}
                            value={albumWeights[id] ?? 1}
                            onChange={(event) =>
                              setAlbumWeights((previous) => ({ ...previous, [id]: Number(event.target.value) || 1 }))
                            }
                            className="h-8 w-[64px] px-2 text-[12px]"
                          />
                        </label>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`上移相册「${albumName(id)}」`}
                        disabled={index === 0}
                        onClick={() => moveAlbum(index, -1)}
                        className="flex size-7 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        <ArrowUp className="size-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移相册「${albumName(id)}」`}
                        disabled={index === albumIds.length - 1}
                        onClick={() => moveAlbum(index, 1)}
                        className="flex size-7 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        <ArrowDown className="size-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`移除相册「${albumName(id)}」`}
                        onClick={() => toggleAlbum(id)}
                        className="flex size-7 items-center justify-center rounded-full text-quiet hover:bg-danger-soft hover:text-danger"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                  {assetIds.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {assetIds.map((id, index) => (
                        <span key={id} className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-surface py-1 pr-1 pl-3 text-[12px] text-ink">
                          <span className="truncate">
                            单张 #{index + 1} · {assetLabels[id] || `照片 ${id.slice(0, 8)}`}
                          </span>
                          <button
                            type="button"
                            aria-label={`移除第 ${index + 1} 张单张照片`}
                            onClick={() => setAssetIds((previous) => previous.filter((assetId) => assetId !== id))}
                            className="flex size-5 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-chip hover:text-ink"
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          </>
        )}

        <section className="rounded-[20px] squircle bg-canvas p-4" aria-labelledby="device-my-playlists-title">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 id="device-my-playlists-title" className="text-[15px] font-medium text-ink">我的播放队列</h3>
              <p className="mt-0.5 text-[12px] leading-5 text-quiet">把常用的相册和多图组合保存下来，下次直接点一下载入；不包含播放方式。</p>
            </div>
            {editingTemplateId ? <span className="rounded-full bg-primary-soft px-2.5 py-1 text-[11px] font-medium text-ink">正在编辑</span> : null}
          </div>

          {templatesQ.loading && !templatesQ.data ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {Array.from({ length: 2 }).map((_, index) => (
                <div key={index} className="skeleton h-9 w-36 rounded-full" />
              ))}
            </div>
          ) : templatesQ.error && !templatesQ.data ? (
            <div className="mt-3">
              <ErrorState compact error={templatesQ.error} onRetry={templatesQ.reload} title="我的播放队列没有加载出来" />
            </div>
          ) : templates.length === 0 ? (
            <p className="mt-3 rounded-[14px] squircle bg-surface px-3.5 py-3 text-[12px] leading-5 text-muted">
              还没有保存的播放队列。在上面选好相册或多张照片，在下面起个名字保存，就会出现在这里。
            </p>
          ) : (
            <div className="mt-3 flex flex-wrap gap-2">
              {templates.map((template) => {
                const selected = editingTemplateId === template.id
                return (
                  <div
                    key={template.id}
                    className={cx(
                      'inline-flex max-w-full items-center rounded-full border transition-colors',
                      selected ? 'border-primary bg-primary-soft' : 'border-transparent bg-surface shadow-soft',
                    )}
                  >
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => void loadTemplate(template)}
                      className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-l-full py-1.5 pr-2 pl-3.5 text-left text-[12px] font-medium text-ink hover:bg-chip/60"
                    >
                      <span className="max-w-[220px] truncate">{template.name}</span>
                      <span className="shrink-0 text-[11px] font-normal text-quiet">
                        {template.albums.length} 相册{template.assets.length > 0 ? ` · ${template.assets.length} 张` : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除播放队列「${template.name}」`}
                      title="删除播放队列"
                      onClick={() => void deleteTemplate(template)}
                      className="mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-quiet hover:bg-danger-soft hover:text-danger"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end">
            <Field label="保存当前选择到我的播放队列" htmlFor="device-playlist-name" className="min-w-0 flex-1">
              <Input
                id="device-playlist-name"
                value={templateName}
                onChange={(event) => setTemplateName(event.target.value)}
                maxLength={60}
                placeholder="例如：周末客厅轮播"
                autoComplete="off"
                className="bg-surface"
              />
            </Field>
            <Button
              variant="secondary"
              onClick={() => void saveTemplate()}
              loading={templateBusy}
              disabled={!hasContentForTemplate}
              className="shrink-0"
            >
              <Plus className="size-4" aria-hidden="true" />
              {editingTemplateId ? '更新我的播放队列' : '保存到我的播放队列'}
            </Button>
          </div>
          {hasContentForTemplate ? (
            <p className="mt-1.5 px-1 text-[11px] leading-4 text-quiet">
              将保存 {templateAlbumIds.length} 本相册、{templateAssetIds.length} 张单张照片。只保存内容组合，不包含播放方式。
            </p>
          ) : (
            <p className="mt-1.5 px-1 text-[11px] leading-4 text-quiet">先选相册或多张照片，才可以保存到我的播放队列。</p>
          )}
          {templateError ? (
            <p role="alert" className="mt-2 rounded-[12px] squircle bg-danger-soft px-3 py-2 text-[12px] text-danger">
              {templateError}
            </p>
          ) : null}
        </section>
        </div>

        {source === 'storage_library' ? (
          <section className="rounded-[20px] squircle bg-canvas p-4" aria-labelledby="device-card-playback-title">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-[14px] squircle bg-surface text-ink shadow-soft">
                <HardDrive className="size-5" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 id="device-card-playback-title" className="text-[15px] font-medium text-ink">储存卡照片库</h3>
                <p className="mt-0.5 text-[12px] leading-5 text-quiet">
                  {storageQ.loading && !storageQ.data
                    ? '正在读取…'
                    : `${(storageQ.data?.items ?? []).filter((item) => item.status === 'stored').length} 张已同步到储存卡`}
                </p>
              </div>
              <Link
                to={`/devices/${deviceId}?tab=storage`}
                onClick={onClose}
                className="inline-flex h-9 shrink-0 items-center rounded-full bg-surface px-3.5 text-[12px] font-medium text-ink shadow-soft"
              >
                管理
              </Link>
            </div>
            {storageQ.error && !storageQ.data ? (
              <ErrorState compact error={storageQ.error} onRetry={storageQ.reload} title="储存卡状态加载失败" />
            ) : null}
            {(storageQ.data?.items ?? []).filter((item) => item.status === 'stored').length === 0 && !storageQ.loading ? (
              <p className="mt-3 rounded-[14px] squircle bg-surface px-3.5 py-3 text-[12px] leading-5 text-muted">
                先到「储存卡」页从图库添加照片；同步完成后即可在这里选择本地轮播。
              </p>
            ) : null}
          </section>
        ) : null}
      </fieldset>
    </Modal>
  )
}
