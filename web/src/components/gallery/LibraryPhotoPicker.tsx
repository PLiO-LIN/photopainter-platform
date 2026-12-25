import { useId, useMemo, useState } from 'react'
import { Check, Search } from 'lucide-react'
import { Button, ErrorState, Input, Select } from '../ui'
import { Thumb } from '../Thumb'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import type { Album, MediaAsset } from '../../lib/types'

type Scope = 'mine' | 'public'

/**
 * Shared photo picker used both by "添加照片到相册" and device playback.
 * My library shows my recent uploads; the public library lets me choose a
 * curated public album and check photos inside it. Public choices are
 * references and never copy a file or consume the viewer's quota.
 */
export function LibraryPhotoPicker({
  selectedIds,
  onChange,
  excludedIds,
  single = false,
  mineOnly = false,
  maxSelected,
  excludedEmptyHint,
}: {
  selectedIds: ReadonlySet<string>
  onChange: (next: Set<string>, assets?: MediaAsset[]) => void
  excludedIds?: ReadonlySet<string>
  single?: boolean
  /** Only show the signed-in user's own library (used where public references are not valid). */
  mineOnly?: boolean
  /** Optional cap on the number of selected photos; extra picks are disabled. */
  maxSelected?: number
  /** Detail shown when every library photo was filtered out via excludedIds. */
  excludedEmptyHint?: string
}) {
  const albumId = useId()
  const [scopeState, setScopeState] = useState<Scope>('mine')
  const scope: Scope = mineOnly ? 'mine' : scopeState
  const [publicAlbumId, setPublicAlbumId] = useState('')
  const [q, setQ] = useState('')
  const libraryQ = useAsync(
    async (signal) => {
      if (scope === 'mine') {
        const res = await api.get<{ items: MediaAsset[] }>('/media', {
          signal,
          query: { status: 'active', media_type: 'image', limit: 100 },
        })
        return { scope: 'mine' as const, requestedId: '', items: res.items, albums: [] as Album[], chosenId: '' }
      }
      const all = await api.get<{ items: Album[] }>('/albums', { signal })
      const publicAlbums = all.items
        .filter((album) => album.is_system)
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      const chosen = publicAlbums.find((album) => album.id === publicAlbumId) || publicAlbums[0]
      let items: MediaAsset[] = []
      if (chosen) {
        const detail = await api.get<{ items: MediaAsset[] }>(`/albums/${chosen.id}`, { signal })
        items = detail.items
      }
      return {
        scope: 'public' as const,
        requestedId: publicAlbumId,
        items,
        albums: publicAlbums,
        chosenId: chosen?.id || '',
      }
    },
    `library-photo-picker:${scope}:${publicAlbumId}`,
  )

  const libraryData =
    libraryQ.data && libraryQ.data.scope === scope && libraryQ.data.requestedId === publicAlbumId
      ? libraryQ.data
      : null
  const loadingLibrary = libraryQ.loading || (!libraryData && libraryQ.data !== null)
  const publicAlbums = libraryData?.albums ?? []
  const chosenAlbumId = publicAlbumId || libraryData?.chosenId || ''
  const chosenPublicAlbum = publicAlbums.find((album) => album.id === chosenAlbumId) || null

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const candidates = useMemo(() => {
    const existing = excludedIds ?? new Set<string>()
    const available = (libraryData?.items ?? []).filter((asset) => !existing.has(asset.id))
    const needle = q.trim().toLowerCase()
    if (!needle) return available
    return available.filter((asset) => {
      const hay = [asset.title || '', asset.story_text || '', asset.location_name || '', ...(asset.tags || [])]
        .join(' ')
        .toLowerCase()
      return hay.includes(needle)
    })
  }, [libraryData, excludedIds, q])
  const allSelected = candidates.length > 0 && candidates.every((asset) => selectedSet.has(asset.id))
  const selectCount = candidates.length
  const selectionLimit = single ? undefined : maxSelected
  const atLimit = selectionLimit !== undefined && selectedSet.size >= selectionLimit
  const remainingRoom = selectionLimit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, selectionLimit - selectedSet.size)
  const unselectedCount = candidates.filter((asset) => !selectedSet.has(asset.id)).length
  const limitedSelect = !allSelected && selectionLimit !== undefined && remainingRoom < unselectedCount
  const selectAllLabel = allSelected
    ? '取消全选'
    : limitedSelect
      ? remainingRoom > 0
        ? `再选 ${remainingRoom} 张至上限`
        : `已选满 ${selectionLimit} 张`
      : scope === 'public' && !q.trim()
        ? `全选这本相册 ${selectCount} 张`
        : `全选当前 ${selectCount} 张`
  const showSelectAll = candidates.length > 0 && !single && !(atLimit && !allSelected)

  function changeScope(next: Scope) {
    if (mineOnly) return
    if (next === scope) return
    setScopeState(next)
    setQ('')
  }

  function changePublicAlbum(next: string) {
    setPublicAlbumId(next)
    setQ('')
  }

  function toggle(asset: MediaAsset) {
    const next = new Set(selectedSet)
    if (next.has(asset.id)) {
      next.delete(asset.id)
    } else {
      if (single) next.clear()
      else if (atLimit) return
      next.add(asset.id)
    }
    onChange(next, [asset])
  }

  function toggleAll() {
    const next = new Set(selectedSet)
    if (allSelected) {
      candidates.forEach((asset) => next.delete(asset.id))
    } else {
      if (single) next.clear()
      let room = selectionLimit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, selectionLimit - next.size)
      for (const asset of candidates) {
        if (next.has(asset.id)) continue
        if (room <= 0) break
        next.add(asset.id)
        room -= 1
      }
    }
    onChange(next, candidates)
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {mineOnly ? (
          <span className="inline-flex h-8 items-center rounded-full bg-chip px-3.5 text-[12px] font-medium text-ink">我的图库</span>
        ) : (
          <div className="inline-flex rounded-full bg-chip p-1" role="group" aria-label="照片来源">
            <button
              type="button"
              aria-pressed={scope === 'mine'}
              onClick={() => changeScope('mine')}
              className={cx(
                'h-8 rounded-full px-3.5 text-[12px] font-medium transition-colors',
                scope === 'mine' ? 'bg-ink text-white' : 'text-muted hover:text-ink',
              )}
            >
              我的图库
            </button>
            <button
              type="button"
              aria-pressed={scope === 'public'}
              onClick={() => changeScope('public')}
              className={cx(
                'h-8 rounded-full px-3.5 text-[12px] font-medium transition-colors',
                scope === 'public' ? 'bg-ink text-white' : 'text-muted hover:text-ink',
              )}
            >
              公共图库
            </button>
          </div>
        )}
        <span className="text-[11px] leading-4 text-quiet">
          {mineOnly ? '只显示我的图库照片，可选择用于这台设备的储存卡' : '公共照片只引用，不复制文件，不占个人存储空间'}
        </span>
      </div>

      {scope === 'public' && publicAlbums.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-[16px] squircle bg-canvas p-3 sm:flex-row sm:items-end">
          <label htmlFor={albumId} className="flex min-w-0 flex-1 flex-col gap-1.5 text-[12px] font-medium text-muted">
            选择公共相册
            <Select id={albumId} value={chosenAlbumId} onChange={(event) => changePublicAlbum(event.target.value)} disabled={loadingLibrary}>
              {publicAlbums.map((album) => (
                <option key={album.id} value={album.id}>
                  {album.name}（{album.item_count} 张）
                </option>
              ))}
            </Select>
          </label>
          <p className="shrink-0 pb-1 text-[11px] leading-4 text-quiet">
            {chosenPublicAlbum ? `共 ${chosenPublicAlbum.item_count} 张 · 可整本勾选` : '选择一本公共相册查看照片'}
          </p>
        </div>
      ) : null}

      {scope === 'public' && libraryData && publicAlbums.length === 0 ? (
        <div className="rounded-[18px] squircle bg-canvas px-4 py-8 text-center text-[13px] text-muted">
          目前没有公共相册。
        </div>
      ) : libraryQ.error && !libraryData ? (
        <ErrorState error={libraryQ.error} onRetry={libraryQ.reload} title="图库照片没有加载出来" />
      ) : loadingLibrary || !libraryData ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" aria-label="正在加载照片">
          {Array.from({ length: 8 }).map((_, index) => (
            <div key={index} className="skeleton aspect-[4/3] rounded-[20px]" />
          ))}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-icon"
                aria-hidden="true"
              />
              <Input
                value={q}
                onChange={(event) => setQ(event.target.value)}
                placeholder="按标题、故事、地点或标签筛选"
                aria-label="筛选照片"
                maxLength={120}
                className="pl-10"
              />
            </div>
            {showSelectAll ? (
              <Button variant="secondary" size="sm" onClick={toggleAll}>
                {selectAllLabel}
              </Button>
            ) : null}
          </div>

          {candidates.length === 0 ? (
            <div className="rounded-[18px] squircle bg-canvas px-4 py-8 text-center">
              <p className="text-[13px] text-muted">
                {q.trim()
                  ? '没有匹配的照片'
                  : (libraryData.items.length || 0) === 0
                    ? scope === 'public'
                      ? '这本公共相册还没有照片'
                      : '图库里还没有照片'
                    : '没有可添加的照片'}
              </p>
              {q.trim() ? (
                <Button variant="secondary" size="sm" className="mt-3" onClick={() => setQ('')}>
                  清空筛选
                </Button>
              ) : (libraryData.items.length || 0) > 0 ? (
                <p className="mt-1 text-[12px] leading-5 text-quiet">
                  {excludedEmptyHint ||
                    (single ? '换一本相册，或换一个来源看看。' : '照片都已经在相册中了，换一本相册或来源看看。')}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" aria-busy={loadingLibrary}>
              {candidates.map((asset) => {
                const active = selectedSet.has(asset.id)
                const capped = !active && atLimit
                return (
                  <button
                    key={asset.id}
                    type="button"
                    aria-pressed={active}
                    disabled={capped}
                    aria-label={`${active ? '取消选择' : '选择'} ${asset.title || '未命名照片'}`}
                    onClick={() => toggle(asset)}
                    className={cx(
                      'group relative block aspect-[4/3] overflow-hidden rounded-[20px] text-left transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45',
                      active ? 'ring-3 ring-[#0b57d0] ring-offset-2 ring-offset-white' : !capped && 'hover:opacity-90',
                    )}
                  >
                    <Thumb
                      src={asset.thumbnail_url || asset.preview_url}
                      alt={asset.title || '照片'}
                      rounded="rounded-[20px]"
                      className="h-full w-full"
                    />
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-2.5 pt-8 pb-2">
                      <span className="line-clamp-1 text-[12px] font-medium text-white">{asset.title || '未命名照片'}</span>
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

          {scope === 'mine' && libraryData.items.length >= 100 ? (
            <p className="text-[12px] leading-5 text-quiet">
              {mineOnly
                ? '这里只列出最近 100 张我的照片，筛选也只会作用于这 100 张。'
                : '这里只列出最近 100 张我的照片。要加入更早的照片，可在图库里批量选择后加入相册，或切换到「公共图库」挑一本相册。'}
            </p>
          ) : scope === 'public' && chosenPublicAlbum ? (
            <p className="text-[12px] leading-5 text-quiet">
              已显示「{chosenPublicAlbum.name}」的全部 {chosenPublicAlbum.item_count} 张照片。公共照片仅建立引用，不复制文件。
            </p>
          ) : null}
        </>
      )}
    </div>
  )
}
