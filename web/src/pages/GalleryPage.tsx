import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Album as AlbumIcon,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CloudUpload,
  Crop,
  FileAudio,
  FileImage,
  FolderPlus,
  Heart,
  Images,
  ListChecks,
  Mic,
  MoreHorizontal,
  Music2,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  InlineNotice,
  Input,
  Meter,
  Modal,
  PageHeader,
  PageLoader,
  Select,
  Tabs,
  Textarea,
  ToggleRow,
} from '../components/ui'
import { Thumb } from '../components/Thumb'
import { ActionSheetRow } from '../components/ActionSheet'
import { MobilePhotoGrid } from '../components/gallery/MobilePhotoGrid'
import PhotoCropSheet from '../components/gallery/PhotoCropSheet'
import { AlbumCard, CreateAlbumModal } from './AlbumsPage'
import { useConfirm } from '../context/ConfirmContext'
import { useToast } from '../context/ToastContext'
import { api, apiUpload, appUrl, errorMessage, formData } from '../lib/api'
import {
  cx,
  fmtBytes,
  fmtDateTime,
  fmtDuration,
  fromLocalInput,
  parseTags,
  toLocalInput,
} from '../lib/format'
import { useAsync, useDebounced, useDocumentTitle, useIsMobile } from '../lib/hooks'
import type { Album, MediaAsset, MediaDetail, VoiceClip } from '../lib/types'

type StatusTab = 'active' | 'trashed'
type TypeFilter = 'image' | 'audio' | 'all'
type ShapeFilter = 'all' | 'landscape' | 'portrait' | 'square'
type GalleryView = 'library' | 'albums' | 'public' | 'trash'
type GalleryMainTab = 'photos' | 'albums'

interface MediaListResponse {
  items: MediaAsset[]
  next_cursor: string | null
  limit: number
}

interface UploadFailure {
  name: string
  message: string
  key: string
}

function fileKey(f: File): string {
  return `${f.name}:${f.size}:${f.lastModified}`
}

/* ========================================================================== */
/*                                  Upload                                    */
/* ========================================================================== */

function isAudioFile(file: File): boolean {
  return file.type.startsWith('audio/') || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)$/i.test(file.name)
}

function UploadModal({
  albums,
  onClose,
  onUploaded,
}: {
  albums: Album[]
  onClose: () => void
  onUploaded: () => void
}) {
  const toast = useToast()
  const isMobile = useIsMobile()
  const inputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<File[]>([])
  const [dragging, setDragging] = useState(false)
  const [title, setTitle] = useState('')
  const [story, setStory] = useState('')
  const [tags, setTags] = useState('')
  const [albumId, setAlbumId] = useState('')
  const [autoCompress, setAutoCompress] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' })
  const [failures, setFailures] = useState<UploadFailure[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  function addFiles(list: FileList | File[] | null) {
    if (!list) return
    const incoming = Array.from(list)
    if (incoming.length === 0) return
    setFailures([])
    setNotice(null)
    const seen = new Set(files.map(fileKey))
    const merged = [...files]
    for (const f of incoming) {
      const key = fileKey(f)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(f)
    }
    if (merged.length > 12) setNotice('一次最多上传 12 个文件，超出的文件没有加入队列。')
    setFiles(merged.slice(0, 12))
  }

  function onPick(e: ChangeEvent<HTMLInputElement>) {
    addFiles(e.target.files)
    // Allow picking the same file again later.
    e.target.value = ''
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    setDragging(false)
    if (uploading) return
    addFiles(e.dataTransfer.files)
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault()
    if (uploading) return
    if (files.length === 0) {
      setNotice('先选择至少一张照片或一段语音。')
      return
    }
    setNotice(null)
    setFailures([])
    setUploading(true)
    setProgress({ done: 0, total: files.length, current: files[0]?.name || '' })
    const failed: UploadFailure[] = []
    let ok = 0
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i]
      setProgress({ done: i, total: files.length, current: f.name })
      try {
        const fd = formData({
          file: f,
          title: files.length === 1 ? title.trim() : '',
          story: story.trim(),
          tags: tags.trim(),
          album_id: albumId || null,
          auto_compress: autoCompress && !isAudioFile(f) ? 'true' : null,
        })
        await apiUpload<MediaDetail>('/media', fd)
        ok += 1
      } catch (err) {
        failed.push({ name: f.name, message: errorMessage(err), key: fileKey(f) })
      }
    }
    setProgress({ done: files.length, total: files.length, current: '' })
    setUploading(false)
    if (ok > 0) {
      onUploaded()
      toast.success(`已上传 ${ok} 个文件`)
    }
    if (failed.length === 0) {
      onClose()
      return
    }
    setFailures(failed)
    const failedKeys = new Set(failed.map((f) => f.key))
    setFiles((prev) => prev.filter((f) => failedKeys.has(fileKey(f))))
    if (ok === 0) toast.error('没有文件上传成功', `${failed.length} 个文件失败，请查看下方原因。`)
    else toast.error(`${failed.length} 个文件没有上传成功`, '已保留失败的文件，可修改后重试。')
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="上传"
      size="lg"
      dismissible={!uploading}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={uploading}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={uploading} disabled={files.length === 0}>
            <Upload className="size-4" aria-hidden="true" />
            {uploading ? `上传中 ${progress.done + 1}/${progress.total}` : files.length > 0 ? `上传 ${files.length} 个文件` : '选择文件后上传'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
        {failures.length > 0 ? (
          <InlineNotice tone="danger" title={`${failures.length} 个文件没有上传成功`}>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              {failures.map((f) => (
                <li key={f.key} className="break-all">
                  <span className="font-medium">{f.name}</span>：{f.message}
                </li>
              ))}
            </ul>
          </InlineNotice>
        ) : null}
        {notice ? <InlineNotice tone="warn">{notice}</InlineNotice> : null}

        {isMobile ? (
          <div className="flex flex-col items-center gap-3 rounded-[22px] bg-canvas px-4 py-5 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
              <Images className="size-6" aria-hidden="true" />
            </span>
            <div>
              <p className="text-[15px] font-medium text-ink">从手机相册选择照片</p>
            </div>
            <Button type="button" variant="primary" onClick={() => inputRef.current?.click()} disabled={uploading} className="w-full">
              <Images className="size-4" aria-hidden="true" />
              从相册选择
            </Button>
            <button
              type="button"
              onClick={() => audioInputRef.current?.click()}
              disabled={uploading}
              className="text-[12px] text-link hover:underline disabled:opacity-40"
            >
              也可以选择语音文件
            </button>
          </div>
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault()
              if (!uploading) setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cx(
              'relative flex flex-col items-center justify-center gap-2 rounded-card px-5 py-8 text-center transition-colors',
              dragging ? 'bg-[#eaf4fd] shadow-float' : 'bg-canvas hover:bg-chip/70',
              uploading && 'pointer-events-none opacity-70',
            )}
          >
            <span className="flex size-12 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
              <CloudUpload className="size-6" aria-hidden="true" />
            </span>
            <p className="text-[15px] font-medium text-ink">把照片拖到这里，或</p>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-surface px-4 text-[13px] font-medium text-ink shadow-soft transition-shadow hover:shadow-float"
            >
              <Plus className="size-4" aria-hidden="true" />
              从设备选择文件
            </button>
          </div>
        )}
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={isMobile ? 'image/*' : 'image/*,audio/*'}
          onChange={onPick}
          className="sr-only"
          aria-label={isMobile ? '从手机相册选择照片' : '选择要上传的照片或音频'}
        />
        {isMobile ? (
          <input
            ref={audioInputRef}
            type="file"
            multiple
            accept="audio/*"
            onChange={onPick}
            className="sr-only"
            aria-label="选择要上传的语音文件"
          />
        ) : null}

        {files.length > 0 ? (
          <div>
            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-[13px] font-medium text-muted">待上传队列（{files.length}）</span>
              <button
                type="button"
                onClick={() => {
                  setFiles([])
                  setFailures([])
                }}
                disabled={uploading}
                className="text-[12px] text-link hover:underline disabled:opacity-40"
              >
                清空
              </button>
            </div>
            <ul className="flex max-h-[210px] flex-col gap-1.5 overflow-y-auto pr-1 scroll-slim">
              {files.map((f, i) => {
                const audio = isAudioFile(f)
                return (
                  <li key={fileKey(f)} className="flex items-center gap-2.5 rounded-[18px] bg-chip px-3 py-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-muted">
                      {audio ? <FileAudio className="size-4" aria-hidden="true" /> : <FileImage className="size-4" aria-hidden="true" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-ink">{f.name}</span>
                      <span className="block text-[11px] text-quiet">
                        {audio ? '音频' : '照片'} · {fmtBytes(f.size)}
                        {i === 0 && files.length > 1 ? ' · 上传时按队列顺序处理' : ''}
                      </span>
                    </span>
                    <IconButton
                      label={`从队列移除 ${f.name}`}
                      size="sm"
                      onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                      disabled={uploading}
                    >
                      <X className="size-4" aria-hidden="true" />
                    </IconButton>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        {uploading ? (
          <div className="rounded-[22px] bg-canvas p-4">
            <div className="mb-2 flex items-center justify-between gap-3 text-[13px]">
              <span className="min-w-0 truncate text-ink">正在上传：{progress.current || '准备中…'}</span>
              <span className="tabular shrink-0 text-quiet">
                {Math.min(progress.done + 1, progress.total)} / {progress.total}
              </span>
            </div>
            <Meter value={progress.done} max={progress.total} label="上传进度" />
            <p className="mt-2 text-[12px] text-quiet">请保持此窗口打开。上传完成前不会被中断。</p>
          </div>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="标题" htmlFor="upload-title">
            <Input id="upload-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="标题（可选）" disabled={uploading || files.length > 1} />
          </Field>
          <Field label="上传到" htmlFor="upload-album">
            <Select id="upload-album" value={albumId} onChange={(e) => setAlbumId(e.target.value)} disabled={uploading || albums.length === 0}>
              <option value="">默认图库</option>
              {albums.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}（{a.item_count} 张）
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label="故事" htmlFor="upload-story">
          <Textarea id="upload-story" rows={2} value={story} onChange={(e) => setStory(e.target.value)} maxLength={2000} placeholder="可选备注…" disabled={uploading} />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="标签" htmlFor="upload-tags">
            <Input id="upload-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="逗号分隔" disabled={uploading} />
          </Field>
          <div className="flex items-end pb-1">
            <ToggleRow
              label="自动压缩大图"
              checked={autoCompress}
              onChange={setAutoCompress}
              disabled={uploading}
            />
          </div>
        </div>
      </form>
    </Modal>
  )
}

/* ========================================================================== */
/*                              Media detail                                  */
/* ========================================================================== */

function VoiceSection({ asset, onChanged }: { asset: MediaDetail; onChanged: () => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const inputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  async function upload(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    if (!file) {
      toast.error('还没有选音频', '先选择一段录音或音频文件（mp3 / wav / ogg / m4a 等）。')
      return
    }
    setBusy(true)
    try {
      await apiUpload<VoiceClip>('/voice', formData({ file, title: title.trim(), text: text.trim(), asset_id: asset.id }))
      toast.success('语音已附加')
      setFile(null)
      setTitle('')
      setText('')
      if (inputRef.current) inputRef.current.value = ''
      onChanged()
    } catch (err) {
      toast.error('语音没有上传成功', errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function removeClip(clip: VoiceClip) {
    const ok = await confirm({
      title: '删除这段语音？',
      message: `「${clip.title || '未命名语音'}」会从照片的语音列表中移除，使用它的计划或画面可能需要重新生成。`,
      confirmLabel: '删除语音',
      tone: 'danger',
    })
    if (!ok) return
    setDeletingId(clip.id)
    try {
      await api.delete(`/voice/${clip.id}`)
      toast.success('语音已删除')
      onChanged()
    } catch (err) {
      toast.error('删除失败', errorMessage(err))
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <section className="rounded-card squircle bg-canvas p-4">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-full bg-surface text-muted">
          <Mic className="size-4" aria-hidden="true" />
        </span>
        <h3 className="text-[14px] font-medium text-ink">照片语音</h3>
      </div>

      {asset.voice_clips.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2">
          {asset.voice_clips.map((clip) => (
            <li key={clip.id} className="rounded-[18px] bg-surface p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-ink">{clip.title || '未命名语音'}</p>
                  <p className="mt-0.5 text-[11px] text-quiet">
                    {fmtDuration(clip.duration_ms)} · {clip.source === 'tts' ? '合成语音' : '上传音频'}
                    {clip.status !== 'ready' ? ` · 状态 ${clip.status}` : ''}
                  </p>
                  {clip.text ? <p className="mt-1 text-[12px] leading-5 text-muted">{clip.text}</p> : null}
                </div>
                <IconButton label={`删除语音 ${clip.title || ''}`} size="sm" onClick={() => void removeClip(clip)} disabled={deletingId === clip.id}>
                  <Trash2 className="size-4" aria-hidden="true" />
                </IconButton>
              </div>
              {clip.content_url && clip.status === 'ready' ? (
                <audio controls preload="none" src={appUrl(clip.content_url)} className="mt-2 h-9 w-full" aria-label={`${clip.title || '语音'} 播放器`}>
                  你的浏览器不支持音频播放。
                </audio>
              ) : (
                <p className="mt-2 text-[12px] text-quiet">音频尚不可播放（状态：{clip.status}{clip.error_code ? ` / ${clip.error_code}` : ''}）。</p>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      <form onSubmit={upload} className="mt-3 flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            id="voice-file"
            type="file"
            accept="audio/*"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
            className="sr-only"
            aria-label="选择语音文件"
          />
          <label
            htmlFor="voice-file"
            className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full bg-surface px-3.5 text-[12px] font-medium text-ink shadow-soft transition-shadow hover:shadow-float"
          >
            <FileAudio className="size-3.5" aria-hidden="true" />
            {file ? '更换音频' : '选择音频文件'}
          </label>
          {file ? (
            <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
              {file.name} · {fmtBytes(file.size)}
            </span>
          ) : (
            <span className="text-[12px] text-quiet">mp3 / wav / ogg / m4a 等</span>
          )}
        </div>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="语音标题（可选）" aria-label="语音标题" className="h-10 bg-surface text-[13px]" />
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={2000} placeholder="语音的文字内容 / 备注（可选）" aria-label="语音文字内容" className="bg-surface py-2.5 text-[13px]" />
        <Button type="submit" variant="secondary" size="sm" loading={busy} className="self-start">
          <Upload className="size-3.5" aria-hidden="true" />
          附加语音到照片
        </Button>
      </form>
    </section>
  )
}

function StoryWithLinks({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g)
  return (
    <>
      {parts.map((part, index) =>
        /^https?:\/\//.test(part) ? (
          <a
            key={`${index}-${part}`}
            href={part}
            target="_blank"
            rel="noreferrer"
            className="font-medium break-words text-link underline decoration-link/30 underline-offset-2 hover:decoration-link"
          >
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  )
}

function DetailContent({
  asset,
  onCrop,
  onChanged,
  onClose,
  reloadDetail,
  readOnly = false,
  onAddToMyAlbum,
}: {
  asset: MediaDetail
  onCrop?: (orientation: 0 | 90 | 180 | 270) => void
  onChanged: () => void
  onClose: () => void
  reloadDetail: () => void
  readOnly?: boolean
  onAddToMyAlbum?: (asset: MediaDetail) => void
}) {
  const toast = useToast()
  const confirm = useConfirm()
  const [title, setTitle] = useState(asset.title || '')
  const [story, setStory] = useState(asset.story_text || '')
  const [location, setLocation] = useState(asset.location_name || '')
  const [tags, setTags] = useState((asset.tags || []).join(', '))
  const [captured, setCaptured] = useState(toLocalInput(asset.captured_at))
  const [saving, setSaving] = useState(false)
  const [acting, setActing] = useState(false)
  const isAudio = asset.media_type === 'audio'
  const isTrashed = asset.status === 'trashed'

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    if (title.trim().length > 120) {
      toast.error('标题太长', '标题最多 120 个字符。')
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        story_text: story.trim(),
        location_name: location.trim(),
        tags: parseTags(tags),
      }
      if (captured) {
        const iso = fromLocalInput(captured)
        if (!iso) {
          toast.error('拍摄时间格式不正确', '请使用日期时间选择器重新选择。')
          setSaving(false)
          return
        }
        payload.captured_at = iso
      }
      await api.patch<MediaDetail>(`/media/${asset.id}`, payload)
      toast.success('已保存修改', isTrashed ? '恢复后即可在画面中使用新的标题与故事。' : '标题、故事与标签已更新。')
      reloadDetail()
      onChanged()
    } catch (err) {
      toast.error('保存失败', errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function toggleFavorite() {
    if (acting) return
    setActing(true)
    try {
      await api.patch(`/media/${asset.id}`, { is_favorite: !asset.is_favorite })
      toast.success(asset.is_favorite ? '已取消收藏' : '已收藏')
      reloadDetail()
      onChanged()
    } catch (err) {
      toast.error('操作失败', errorMessage(err))
    } finally {
      setActing(false)
    }
  }

  async function trash() {
    const ok = await confirm({
      title: '把这张照片移入回收站？',
      message: '移入回收站后会从图库、相册和可用轮播中隐藏；在保留期内可以恢复，到期后会被清理。',
      confirmLabel: '移入回收站',
      tone: 'danger',
    })
    if (!ok) return
    setActing(true)
    try {
      await api.delete(`/media/${asset.id}`)
      toast.success('已移入回收站', '在「图库 → 回收站」里可以恢复。')
      onChanged()
      onClose()
    } catch (err) {
      toast.error('移入回收站失败', errorMessage(err))
      setActing(false)
    }
  }

  async function restore() {
    setActing(true)
    try {
      await api.post(`/media/${asset.id}/restore`)
      toast.success('照片已恢复', '它回到了图库，可以继续使用。')
      reloadDetail()
      onChanged()
    } catch (err) {
      toast.error('恢复失败', errorMessage(err))
    } finally {
      setActing(false)
    }
  }

  async function purge() {
    const ok = await confirm({
      title: '彻底删除这张照片？',
      message: '此操作不可撤销：原图、缩略图、渲染帧引用和相关语音都会被永久清理，无法恢复。',
      confirmLabel: '永久删除',
      tone: 'danger',
    })
    if (!ok) return
    setActing(true)
    try {
      await api.post(`/media/${asset.id}/purge`)
      toast.success('照片已永久删除')
      onChanged()
      onClose()
    } catch (err) {
      toast.error('永久删除失败', errorMessage(err))
      setActing(false)
    }
  }

  const exifRows: Array<{ label: string; value: string }> = []
  if (asset.camera_make || asset.camera_model) {
    exifRows.push({ label: '相机', value: [asset.camera_make, asset.camera_model].filter(Boolean).join(' ') })
  }
  if (asset.lens) exifRows.push({ label: '镜头', value: asset.lens })
  const exposure = Object.entries(asset.exposure || {})
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${String(v)}`)
  if (exposure.length > 0) exifRows.push({ label: '曝光', value: exposure.join(' · ') })
  if (asset.gps_lat !== null && asset.gps_lng !== null) {
    exifRows.push({ label: 'GPS', value: `${Number(asset.gps_lat).toFixed(5)}, ${Number(asset.gps_lng).toFixed(5)}` })
  }

  return (
    <div className="grid gap-6 md:grid-cols-[1.08fr_0.92fr]">
      <div className="min-w-0">
        <div className="overflow-hidden rounded-[26px] bg-[#1f2020]">
          {isAudio ? (
            <div className="flex aspect-[4/3] flex-col items-center justify-center gap-4 bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_55%,#f4efe8)] text-[#23445c]">
              <span className="flex size-16 items-center justify-center rounded-full bg-white/75 shadow-soft">
                <Music2 className="size-7" aria-hidden="true" />
              </span>
              <p className="text-[15px] font-medium">{asset.title || '未命名语音'}</p>
              <p className="text-[12px] text-muted">时长 {fmtDuration(asset.duration_ms)}</p>
              {asset.content_url ? <audio controls preload="metadata" src={appUrl(asset.content_url)} className="w-[78%]" aria-label="语音播放器" /> : null}
            </div>
          ) : (
            <img
              src={appUrl(asset.preview_url || asset.original_url)}
              alt={asset.title || '照片预览'}
              className="max-h-[58vh] w-full object-contain"
            />
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 px-1">
          {isTrashed ? <Badge tone="warn" dot>回收站中</Badge> : <Badge tone="success" dot>图库中</Badge>}
          {asset.is_favorite ? <Badge tone="danger" dot>已收藏</Badge> : null}
          {asset.auto_compressed ? <Badge tone="neutral">已自动压缩</Badge> : null}
          {isAudio ? <Badge tone="neutral">语音</Badge> : <Badge tone="neutral">{asset.width || '—'} × {asset.height || '—'}</Badge>}
          {isTrashed && asset.purge_after ? <span className="text-[12px] text-quiet">将于 {fmtDateTime(asset.purge_after)} 清理</span> : null}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!readOnly ? <Button variant="secondary" size="sm" onClick={() => void toggleFavorite()} loading={acting && !saving}>
            <Heart className={cx('size-4', asset.is_favorite && 'fill-[#b04a3c] text-[#b04a3c]')} aria-hidden="true" />
            {asset.is_favorite ? '取消收藏' : '收藏'}
          </Button> : null}
          {!isTrashed && !isAudio && onAddToMyAlbum ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                onClose()
                onAddToMyAlbum(asset)
              }}
            >
              <FolderPlus className="size-4" aria-hidden="true" />
              保存到我的相册
            </Button>
          ) : null}
          {!readOnly && (!isTrashed ? (
            <>
              <Button variant="ghost" size="sm" onClick={() => void trash()} disabled={acting} className="text-danger hover:bg-danger-soft">
                <Trash2 className="size-4" aria-hidden="true" />
                回收站
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" size="sm" onClick={() => void restore()} loading={acting}>
                <RotateCcw className="size-4" aria-hidden="true" />
                恢复照片
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void purge()} disabled={acting} className="text-danger hover:bg-danger-soft">
                <Trash2 className="size-4" aria-hidden="true" />
                彻底删除
              </Button>
            </>
          ))}
          {onCrop && !isAudio && !isTrashed && asset.width && asset.height ? (
            <Button variant="secondary" size="sm" onClick={() => onCrop(asset.width! > asset.height! ? 0 : 90)}>
              <Crop className="size-4" aria-hidden="true" />
              自由裁切
            </Button>
          ) : null}
          {!isAudio && asset.original_url ? (
            <a
              href={appUrl(asset.original_url)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center gap-1 rounded-full px-3 text-[13px] font-medium text-link hover:bg-[#eaf2fd]"
            >
              查看原图
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
          ) : null}
        </div>

        <div className="mt-4 rounded-card bg-canvas p-4">
          <h3 className="text-[13px] font-medium text-muted">文件信息</h3>
          <dl className="mt-2 grid grid-cols-1 gap-x-5 gap-y-2 text-[12px] sm:grid-cols-2">
            <MetaRow label="文件名" value={asset.original_filename || '—'} breakAll />
            <MetaRow label="大小" value={fmtBytes(asset.original_bytes)} />
            <MetaRow label="类型" value={asset.mime_original || asset.media_type} />
            <MetaRow label="来源" value={asset.source_label || asset.source} />
            <MetaRow label="上传时间" value={fmtDateTime(asset.created_at)} />
            <MetaRow label="拍摄时间" value={asset.captured_at ? fmtDateTime(asset.captured_at) : '未提供'} />
            {exifRows.map((r) => (
              <MetaRow key={r.label} label={r.label} value={r.value} className="sm:col-span-2" breakAll />
            ))}
          </dl>
          {asset.ai_caption || asset.ai_labels?.length ? (
            <div className="mt-3 rounded-[18px] bg-surface p-3">
              <p className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
                <Sparkles className="size-3.5" aria-hidden="true" />
                AI 理解
              </p>
              {asset.ai_caption ? <p className="mt-1 text-[12px] leading-5 text-muted">{asset.ai_caption}</p> : null}
              {asset.ai_labels?.length ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {asset.ai_labels.map((l) => (
                    <Badge key={l} tone="neutral">
                      {l}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <details className="mt-3 text-[12px] text-quiet">
            <summary className="cursor-pointer select-none hover:text-ink">校验与压缩详情</summary>
            <div className="mt-2 space-y-1 break-all">
              <p>SHA-256：{asset.sha256_original || '—'}</p>
              {asset.compression_meta && Object.keys(asset.compression_meta).length > 0 ? (
                <p>压缩信息：{Object.entries(asset.compression_meta).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · ')}</p>
              ) : null}
              <p>ID：{asset.id}</p>
            </div>
          </details>
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        {readOnly ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div>
              <h3 className="text-[13px] font-medium text-muted">作品说明</h3>
              <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-6 text-ink">
                {asset.story_text ? <StoryWithLinks text={asset.story_text} /> : '暂无说明'}
              </p>
            </div>
            {asset.location_name ? (
              <div>
                <h3 className="text-[13px] font-medium text-muted">地点</h3>
                <p className="mt-1 text-[13px] text-ink">{asset.location_name}</p>
              </div>
            ) : null}
            {asset.tags?.length ? (
              <div>
                <h3 className="text-[13px] font-medium text-muted">标签</h3>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {asset.tags.map((t) => <Badge key={t} tone="neutral">{t}</Badge>)}
                </div>
              </div>
            ) : null}
            {asset.albums.length > 0 ? (
              <div>
                <p className="mb-1.5 px-1 text-[13px] font-medium text-muted">所在相册</p>
                <div className="flex flex-wrap gap-1.5">
                  {asset.albums.map((al) => (
                    <Link key={al.id} to={`/albums/${al.id}`} onClick={onClose} className="inline-flex items-center gap-1 rounded-full bg-chip px-3 py-1.5 text-[12px] text-ink transition-colors hover:bg-chip-strong">
                      {al.name}
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </Link>
                  ))}
                </div>
              </div>
            ) : null}
            <InlineNotice tone="neutral" title="公共相册只读">
              照片由管理员维护。可以「保存到我的相册」引用收藏：只建立引用关系，不复制文件，也不占用个人存储空间；也可以在自己的设备中关联这个相册来轮播，或查看原图。如需调整照片或相册信息，请联系管理员。
            </InlineNotice>
          </div>
        ) : (
        <form onSubmit={save} className="flex flex-col gap-3.5">
          <Field label="标题" htmlFor="detail-title">
            <Input id="detail-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="照片名称" />
          </Field>
          <Field label="故事" htmlFor="detail-story">
            <Textarea id="detail-story" rows={3} value={story} onChange={(e) => setStory(e.target.value)} maxLength={2000} placeholder="可选备注…" />
          </Field>
          <div className="grid gap-3.5 sm:grid-cols-2">
            <Field label="地点" htmlFor="detail-location">
              <Input id="detail-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={120} placeholder="地点" />
            </Field>
            <Field label="拍摄时间" htmlFor="detail-captured">
              <Input id="detail-captured" type="datetime-local" value={captured} onChange={(e) => setCaptured(e.target.value)} />
            </Field>
          </div>
          <Field label="标签" htmlFor="detail-tags">
            <Input id="detail-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="逗号分隔" />
          </Field>

          {asset.albums.length > 0 ? (
            <div>
              <p className="mb-1.5 px-1 text-[13px] font-medium text-muted">所在相册</p>
              <div className="flex flex-wrap gap-1.5">
                {asset.albums.map((al) => (
                  <Link key={al.id} to={`/albums/${al.id}`} onClick={onClose} className="inline-flex items-center gap-1 rounded-full bg-chip px-3 py-1.5 text-[12px] text-ink transition-colors hover:bg-chip-strong">
                    {al.name}
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </Link>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="submit" variant="primary" loading={saving}>
              <Check className="size-4" aria-hidden="true" />
              保存修改
            </Button>
          </div>
        </form>
        )}

        {!readOnly ? <VoiceSection asset={asset} onChanged={reloadDetail} /> : null}

        {isTrashed ? (
          <InlineNotice tone="warn" title="在回收站中">
            恢复后可继续轮播与创作。
          </InlineNotice>
        ) : null}
      </div>
    </div>
  )
}

function MetaRow({ label, value, breakAll, className }: { label: string; value: string; breakAll?: boolean; className?: string }) {
  return (
    <div className={cx('flex min-w-0 gap-2', className)}>
      <dt className="w-[62px] shrink-0 text-quiet">{label}</dt>
      <dd className={cx('min-w-0 flex-1 text-muted', breakAll ? 'break-all' : 'break-words')}>{value}</dd>
    </div>
  )
}

export function MediaDetailModal({
  assetId,
  onClose,
  onChanged,
  readOnly = false,
  onAddToMyAlbum,
}: {
  assetId: string
  onClose: () => void
  onChanged: () => void
  readOnly?: boolean
  onAddToMyAlbum?: (asset: MediaDetail) => void
}) {
  const detailQ = useAsync((signal) => api.get<MediaDetail>(`/media/${assetId}`, { signal }), `media-detail:${assetId}`)
  const asset = detailQ.data
  const heading = asset ? asset.title || (asset.media_type === 'audio' ? '未命名语音' : '未命名照片') : '详情'
  const [cropOrientation, setCropOrientation] = useState<0 | 90 | 180 | 270 | null>(null)
  return (
    <>
    <Modal
      open
      onClose={onClose}
      title={heading}
      size="xl"
      dismissible={cropOrientation === null}
    >
      {detailQ.loading && !asset ? (
        <PageLoader label="加载中…" />
      ) : detailQ.error && !asset ? (
        <ErrorState error={detailQ.error} onRetry={detailQ.reload} title="加载失败" />
      ) : asset ? (
        <>
          {detailQ.error ? (
            <InlineNotice tone="warn" className="mb-4">
              {errorMessage(detailQ.error)}
            </InlineNotice>
          ) : null}
          <DetailContent
            key={asset.id}
            asset={asset}
            onCrop={readOnly ? undefined : setCropOrientation}
            onChanged={onChanged}
            onClose={onClose}
            reloadDetail={detailQ.reload}
            readOnly={readOnly}
            onAddToMyAlbum={onAddToMyAlbum}
          />
        </>
      ) : null}
    </Modal>
    {asset && cropOrientation !== null ? <PhotoCropSheet key={asset.id} assetId={asset.id} editable={!readOnly} initialOrientation={cropOrientation} onClose={() => setCropOrientation(null)} onSaved={() => { detailQ.reload(); onChanged() }} /> : null}
    </>
  )
}

/* ========================================================================== */
/*                                   Page                                     */
/* ========================================================================== */

export default function GalleryPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const isMobile = useIsMobile()
  const [searchParams, setSearchParams] = useSearchParams()
  const rawStatus = searchParams.get('status')
  const rawView = searchParams.get('view')
  const view: GalleryView =
    rawView === 'albums' || rawView === 'public' || rawView === 'trash'
      ? rawView
      : rawStatus === 'trashed'
        ? 'trash'
        : 'library'
  const status: StatusTab = view === 'trash' ? 'trashed' : 'active'
  useDocumentTitle(
    view === 'albums' ? '图库 · 我的相册' : view === 'public' ? '图库 · 公共相册' : view === 'trash' ? '图库 · 回收站' : '图库',
  )
  const rawType = searchParams.get('type')
  // The trash holds every media type; active photos keep the photo/voice filter.
  const type: TypeFilter = view === 'trash' ? 'all' : rawType === 'audio' || rawType === 'all' ? rawType : 'image'
  const favOnly = status === 'active' && searchParams.get('fav') === '1'
  const rawShape = searchParams.get('shape')
  const shape: ShapeFilter = rawShape === 'landscape' || rawShape === 'portrait' || rawShape === 'square' ? rawShape : 'all'
  const query = searchParams.get('q') || ''
  const debounced = useDebounced(query.trim(), 350)
  const activeFilterCount = (type !== 'image' ? 1 : 0) + (favOnly ? 1 : 0) + (shape !== 'all' ? 1 : 0)
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [targetAlbumId, setTargetAlbumId] = useState('')
  const detailId = searchParams.get('asset') || null
  const [manualUpload, setManualUpload] = useState(false)
  const [createAlbumOpen, setCreateAlbumOpen] = useState(false)
  const [albumSelectMode, setAlbumSelectMode] = useState(false)
  const [selectedAlbumIds, setSelectedAlbumIds] = useState<Set<string>>(new Set())
  const [albumBulkBusy, setAlbumBulkBusy] = useState(false)
  const [favBusy, setFavBusy] = useState<string | null>(null)
  const [rowBusy, setRowBusy] = useState<string | null>(null)
  const [bulkBusy, setBulkBusy] = useState<'album' | 'trash' | null>(null)
  const [extraPages, setExtraPages] = useState<{ key: string; items: MediaAsset[]; nextCursor: string | null }>({ key: '', items: [], nextCursor: null })
  const [loadingMore, setLoadingMore] = useState(false)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)

  const uploadOpen = manualUpload || searchParams.get('upload') === '1'

  useEffect(() => {
    if (view !== 'albums') {
      setAlbumSelectMode(false)
      setSelectedAlbumIds(new Set())
    }
  }, [view])

  const filterKey = `${status}|${type}|${favOnly ? 'fav' : 'all'}|${shape}|${debounced}`
  const listKey = `gallery:${filterKey}`

  useEffect(() => {
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    setLoadingMore(false)
    setExtraPages({ key: '', items: [], nextCursor: null })
    return () => {
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
    }
  }, [filterKey])

  const listQ = useAsync(async (signal) => {
    const res = await api.get<MediaListResponse>('/media', {
      signal,
      query: {
        status,
        media_type: type === 'all' ? undefined : type,
        favorite: status === 'active' && favOnly ? 'true' : undefined,
        orientation: shape === 'all' ? undefined : shape,
        q: debounced || undefined,
        limit: 24,
      },
    })
    return { items: res.items, nextCursor: res.next_cursor ?? null }
  }, listKey)

  function reloadList() {
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    setLoadingMore(false)
    setExtraPages({ key: '', items: [], nextCursor: null })
    listQ.reload()
  }

  const albumsQ = useAsync((signal) => api.get<{ items: Album[] }>('/albums', { signal }), 'gallery-albums')
  const allAlbums = useMemo(() => albumsQ.data?.items ?? [], [albumsQ.data])
  // The gallery upload / bulk "加入相册" actions may only target albums the
  // signed-in user can edit. Public system albums are read-only for everyone
  // except their administrator owner.
  const albums = useMemo(() => allAlbums.filter((a) => a.can_edit), [allAlbums])
  const ownAlbums = useMemo(() => allAlbums.filter((a) => !a.is_system), [allAlbums])
  const publicAlbums = useMemo(
    () => allAlbums.filter((a) => a.is_system).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    [allAlbums],
  )
  const effectiveAlbumId = targetAlbumId || albums[0]?.id || ''

  const hasExtraPages = extraPages.key === filterKey
  const items = useMemo(() => {
    const first = listQ.data?.items ?? []
    if (!hasExtraPages || extraPages.items.length === 0) return first
    const seen = new Set(first.map((item) => item.id))
    const merged = [...first]
    for (const item of extraPages.items) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        merged.push(item)
      }
    }
    return merged
  }, [listQ.data, hasExtraPages, extraPages.items])
  const nextCursor = hasExtraPages ? extraPages.nextCursor : (listQ.data?.nextCursor ?? null)
  const loadingFirst = listQ.loading && !listQ.data
  const isFilteredSearch = debounced.length > 0 || favOnly || type !== 'image' || shape !== 'all'

  function clearFilters() {
    const next = new URLSearchParams(searchParams)
    next.delete('q')
    next.delete('fav')
    next.delete('type')
    next.delete('shape')
    setSearchParams(next, { replace: true })
    setSelected(new Set())
    setSelectMode(false)
  }

  function switchView(next: GalleryView) {
    if (next === view) return
    const params = new URLSearchParams(searchParams)
    params.delete('view')
    params.delete('status')
    params.delete('fav')
    params.delete('type')
    params.delete('shape')
    params.delete('q')
    if (next === 'albums') params.set('view', 'albums')
    if (next === 'public') params.set('view', 'public')
    if (next === 'trash') params.set('view', 'trash')
    setSearchParams(params, { replace: true })
    setSelected(new Set())
    setSelectMode(false)
    setAlbumSelectMode(false)
    setSelectedAlbumIds(new Set())
    setExtraPages({ key: '', items: [], nextCursor: null })
  }

  function switchType(next: TypeFilter) {
    const params = new URLSearchParams(searchParams)
    if (next === 'image') params.delete('type')
    else params.set('type', next)
    if (next === 'audio') params.delete('shape')
    setSearchParams(params, { replace: true })
    setSelected(new Set())
    setSelectMode(false)
    setExtraPages({ key: '', items: [], nextCursor: null })
  }

  function updateFilters(change: (params: URLSearchParams) => void) {
    const next = new URLSearchParams(searchParams)
    change(next)
    setSearchParams(next, { replace: true })
  }

  function setQuery(value: string) {
    updateFilters((params) => {
      if (value) params.set('q', value)
      else params.delete('q')
    })
  }

  function setFavOnly(value: boolean) {
    updateFilters((params) => {
      if (value) params.set('fav', '1')
      else params.delete('fav')
    })
  }

  function setShape(nextShape: ShapeFilter) {
    const params = new URLSearchParams(searchParams)
    if (nextShape === 'all') params.delete('shape')
    else params.set('shape', nextShape)
    setSearchParams(params, { replace: true })
    setSelected(new Set())
    setSelectMode(false)
  }

  function removeQueryParam(key: string) {
    const next = new URLSearchParams(searchParams)
    next.delete(key)
    setSearchParams(next, { replace: true })
  }

  function openAsset(id: string) {
    const next = new URLSearchParams(searchParams)
    next.set('asset', id)
    next.delete('upload')
    setSearchParams(next)
  }

  function closeAsset() {
    removeQueryParam('asset')
  }

  function closeUpload() {
    setManualUpload(false)
    if (searchParams.get('upload') === '1') removeQueryParam('upload')
  }

  function openUpload() {
    setManualUpload(true)
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function selectAll() {
    setSelected(new Set(items.map((i) => i.id)))
  }

  function startSelectingWith(id: string) {
    setSelected(new Set([id]))
    setSelectMode(true)
  }

  function exitSelection() {
    setSelectMode(false)
    setSelected(new Set())
  }

  function startAlbumSelecting(album: Album) {
    if (!album.can_edit) return
    setAlbumSelectMode(true)
    setSelectedAlbumIds(new Set([album.id]))
  }

  function exitAlbumSelection() {
    setAlbumSelectMode(false)
    setSelectedAlbumIds(new Set())
  }

  function toggleAlbumSelect(album: Album) {
    if (!album.can_edit) return
    setSelectedAlbumIds((previous) => {
      const next = new Set(previous)
      if (next.has(album.id)) next.delete(album.id)
      else next.add(album.id)
      return next
    })
  }

  function toggleAllAlbums() {
    const selectable = ownAlbums.filter((album) => album.can_edit)
    const allSelected = selectable.length > 0 && selectable.every((album) => selectedAlbumIds.has(album.id))
    setSelectedAlbumIds(allSelected ? new Set() : new Set(selectable.map((album) => album.id)))
  }

  async function deleteSelectedAlbums() {
    if (albumBulkBusy || selectedAlbumIds.size === 0) return
    const chosen = ownAlbums.filter((album) => album.can_edit && selectedAlbumIds.has(album.id))
    if (chosen.length === 0) return
    const ok = await confirm({
      title: `删除选中的 ${chosen.length} 个相册？`,
      message: '相册里的照片仍会保留在图库中；已绑定这些相册的设备轮播来源会被移除。此操作不可撤销。',
      confirmLabel: `删除 ${chosen.length} 个相册`,
      tone: 'danger',
    })
    if (!ok) return
    setAlbumBulkBusy(true)
    let removed = 0
    let firstError = ''
    for (const album of chosen) {
      try {
        await api.delete(`/albums/${album.id}`)
        removed += 1
      } catch (err) {
        if (!firstError) firstError = errorMessage(err)
      }
    }
    setAlbumBulkBusy(false)
    exitAlbumSelection()
    albumsQ.reload()
    if (removed > 0) toast.success(`已删除 ${removed} 个相册`, '相册里的照片仍保留在图库中。')
    if (firstError) toast.error('部分相册没有删除成功', firstError)
  }

  async function loadMore() {
    if (!nextCursor || listQ.loading || loadingMore) return
    const keySnapshot = filterKey
    loadMoreAbortRef.current?.abort()
    const ac = new AbortController()
    loadMoreAbortRef.current = ac
    setLoadingMore(true)
    try {
      const res = await api.get<MediaListResponse>('/media', {
        signal: ac.signal,
        query: {
          status,
          media_type: type === 'all' ? undefined : type,
          favorite: status === 'active' && favOnly ? 'true' : undefined,
          orientation: shape === 'all' ? undefined : shape,
          q: debounced || undefined,
          cursor: nextCursor,
          limit: 24,
        },
      })
      if (ac.signal.aborted) return
      setExtraPages((prev) => {
        const prior = prev.key === keySnapshot ? prev.items : []
        const seen = new Set(prior.map((item) => item.id))
        const appended = [...prior]
        for (const item of res.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id)
            appended.push(item)
          }
        }
        return { key: keySnapshot, items: appended, nextCursor: res.next_cursor ?? null }
      })
    } catch (err) {
      if (ac.signal.aborted) return
      toast.error('加载更多失败', errorMessage(err))
    } finally {
      if (loadMoreAbortRef.current === ac) {
        loadMoreAbortRef.current = null
        setLoadingMore(false)
      }
    }
  }

  async function toggleFavorite(a: MediaAsset) {
    if (favBusy) return
    setFavBusy(a.id)
    try {
      await api.patch(`/media/${a.id}`, { is_favorite: !a.is_favorite })
      reloadList()
    } catch (err) {
      toast.error('收藏操作失败', errorMessage(err))
    } finally {
      setFavBusy(null)
    }
  }

  async function restoreRow(a: MediaAsset) {
    if (rowBusy) return
    setRowBusy(a.id)
    try {
      await api.post(`/media/${a.id}/restore`)
      toast.success('照片已恢复', `「${a.title || '未命名照片'}」回到了图库。`)
      reloadList()
    } catch (err) {
      toast.error('恢复失败', errorMessage(err))
    } finally {
      setRowBusy(null)
    }
  }

  async function purgeRow(a: MediaAsset) {
    if (rowBusy) return
    const ok = await confirm({
      title: `彻底删除「${a.title || '未命名照片'}」？`,
      message: '此操作不可撤销：原图、缩略图、相关渲染帧引用和语音都会被永久清理，无法恢复。',
      confirmLabel: '永久删除',
      tone: 'danger',
    })
    if (!ok) return
    setRowBusy(a.id)
    try {
      await api.post(`/media/${a.id}/purge`)
      toast.success('照片已永久删除')
      reloadList()
    } catch (err) {
      toast.error('永久删除失败', errorMessage(err))
    } finally {
      setRowBusy(null)
    }
  }

  async function bulkAddToAlbum() {
    if (bulkBusy || !effectiveAlbumId || selected.size === 0) return
    setBulkBusy('album')
    try {
      await api.post(`/albums/${effectiveAlbumId}/items`, { asset_ids: Array.from(selected) })
      const album = albums.find((a) => a.id === effectiveAlbumId)
      toast.success(`已把 ${selected.size} 张照片加入「${album?.name || '相册'}」`)
      albumsQ.reload()
      setSelected(new Set())
      setSelectMode(false)
    } catch (err) {
      toast.error('加入相册失败', errorMessage(err))
    } finally {
      setBulkBusy(null)
    }
  }

  async function bulkTrash() {
    if (bulkBusy || selected.size === 0) return
    const count = selected.size
    const ok = await confirm({
      title: `把选中的 ${count} 张照片移入回收站？`,
      message: '移入回收站后会从图库、相册和可用轮播中隐藏；在保留期内可以恢复，到期后会被清理。',
      confirmLabel: `移入回收站（${count}）`,
      tone: 'danger',
    })
    if (!ok) return
    setBulkBusy('trash')
    const ids = Array.from(selected)
    let okCount = 0
    let firstErr = ''
    for (const id of ids) {
      try {
        await api.delete(`/media/${id}`)
        okCount += 1
      } catch (err) {
        if (!firstErr) firstErr = errorMessage(err)
      }
    }
    setBulkBusy(null)
    if (okCount > 0) toast.success(`已移入回收站 ${okCount} 张`, okCount < ids.length ? `${ids.length - okCount} 张没有成功：${firstErr}` : '在回收站里可以恢复。')
    else toast.error('移入回收站失败', firstErr || '请稍后再试')
    setSelected(new Set())
    setSelectMode(false)
    reloadList()
  }

  return (
    <div className={cx('flex flex-col gap-5 md:gap-7', (selectMode || albumSelectMode) && 'pb-44 md:pb-24')}>
      {/* Phone: one large title plus an overflow button. Desktop keeps the full action bar. */}
      <div className="-mt-1 flex items-center justify-between gap-2 md:hidden">
        {view === 'trash' ? (
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => switchView('library')}
              aria-label="返回图库"
              className="-ml-2 flex size-10 shrink-0 items-center justify-center rounded-full text-ink active:bg-chip"
            >
              <ArrowLeft className="size-5" strokeWidth={2} aria-hidden="true" />
            </button>
            <h1 className="text-[26px] leading-8 font-[500] tracking-[-0.025em] text-ink">回收站</h1>
          </div>
        ) : (
          <h1 className="text-[30px] leading-9 font-[500] tracking-[-0.025em] text-ink">图库</h1>
        )}
        {view !== 'trash' && !selectMode && !albumSelectMode ? (
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-label="更多图库操作"
            aria-haspopup="dialog"
            className="flex size-10 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft transition-colors active:bg-chip"
          >
            <MoreHorizontal className="size-5" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="hidden md:block">
        <PageHeader
          title={view === 'trash' ? '回收站' : '图库'}
          actions={
            view === 'trash' ? (
              <Button variant="secondary" size="sm" onClick={() => switchView('library')}>
                <ArrowLeft className="size-4" aria-hidden="true" />
                返回图库
              </Button>
            ) : view === 'library' ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSelectMode((s) => !s)
                    setSelected(new Set())
                  }}
                  disabled={!items.length}
                >
                  <ListChecks className="size-4" aria-hidden="true" />
                  {selectMode ? '完成' : '多选'}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => switchView('trash')}>
                  <Trash2 className="size-4" aria-hidden="true" />
                  回收站
                </Button>
                <Button variant="primary" size="sm" onClick={openUpload}>
                  <Upload className="size-4" aria-hidden="true" />
                  上传
                </Button>
              </>
            ) : view === 'albums' ? (
              <Button variant="primary" size="sm" onClick={openUpload}>
                <Upload className="size-4" aria-hidden="true" />
                上传
              </Button>
            ) : undefined
          }
        />
      </div>

      {view !== 'trash' ? (
        <div className="flex flex-col gap-3">
          <Tabs<GalleryMainTab>
            ariaLabel="图库分类"
            value={view === 'library' ? 'photos' : 'albums'}
            onChange={(next) => switchView(next === 'photos' ? 'library' : 'albums')}
            stretch
            items={[
              { id: 'photos', label: '照片' },
              { id: 'albums', label: '相册' },
            ]}
          />
          {view === 'library' ? (
            <>
              <div className="flex items-center gap-2 md:max-w-[560px]">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-icon" aria-hidden="true" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索照片"
                    aria-label="搜索图库"
                    maxLength={120}
                    className="h-11 pr-10 pl-10"
                  />
                  {query ? (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      aria-label="清除搜索"
                      className="absolute top-1/2 right-2.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-icon hover:bg-chip-strong hover:text-ink"
                    >
                      <X className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => setFilterOpen(true)}
                  aria-label={activeFilterCount > 0 ? `筛选照片，已启用 ${activeFilterCount} 项` : '筛选照片'}
                  aria-haspopup="dialog"
                  className={cx(
                    'relative flex size-11 shrink-0 items-center justify-center rounded-full transition-colors',
                    activeFilterCount > 0 ? 'bg-primary text-black' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                  )}
                >
                  <SlidersHorizontal className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
                  {activeFilterCount > 0 ? (
                    <span className="absolute top-2.5 right-2.5 size-1.5 rounded-full bg-link ring-2 ring-primary" aria-hidden="true" />
                  ) : null}
                </button>
              </div>
              <div className="no-scrollbar -mx-1 flex items-center gap-2 overflow-x-auto px-1 pb-0.5" role="group" aria-label="照片形状与收藏筛选">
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
                      className={cx(
                        'inline-flex h-8 shrink-0 items-center rounded-full px-3.5 text-[13px] font-medium transition-colors',
                        active ? 'bg-ink text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                      )}
                    >
                      {label}
                    </button>
                  )
                })}
                <span className="mx-0.5 h-5 w-px shrink-0 bg-chip-strong" aria-hidden="true" />
                <button
                  type="button"
                  aria-pressed={favOnly}
                  onClick={() => {
                    setFavOnly(!favOnly)
                    setSelected(new Set())
                    setSelectMode(false)
                  }}
                  className={cx(
                    'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors',
                    favOnly ? 'bg-[#b04a3c] text-white' : 'bg-chip text-muted hover:bg-chip-strong hover:text-ink',
                  )}
                >
                  <Heart className={cx('size-3.5', favOnly && 'fill-white')} aria-hidden="true" />
                  收藏
                </button>
              </div>
              {activeFilterCount > 0 ? (
                <div className="flex justify-end px-1 text-[12px] leading-4 text-quiet">
                  <button type="button" onClick={clearFilters} className="font-medium text-link">
                    清除筛选
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : (
        <p className="flex items-center gap-1.5 px-0.5 text-[12px] leading-5 text-quiet">
          <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
          回收站中的项目到期后自动清理。
        </p>
      )}

      {listQ.error && items.length > 0 && (view === 'library' || view === 'trash') ? (
        <InlineNotice tone="warn" title="刷新列表时出错">
          {errorMessage(listQ.error)} · 当前展示的是上次成功加载的内容。
        </InlineNotice>
      ) : null}

      {view === 'albums' || view === 'public' ? (
        <div className="flex flex-col gap-8">
          {albumsQ.error && allAlbums.length > 0 ? (
            <InlineNotice tone="warn" title="刷新相册时出错">
              {errorMessage(albumsQ.error)} · 当前展示的是上次成功加载的内容。
            </InlineNotice>
          ) : null}
          {albumsQ.loading && !albumsQ.data ? (
            <div className="grid grid-cols-2 gap-3 sm:gap-5 xl:grid-cols-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="rounded-[20px] squircle bg-surface p-2.5 shadow-soft sm:rounded-[24px] sm:p-3">
                  <div className="skeleton aspect-[4/3] rounded-[16px] squircle" />
                  <div className="px-2 pt-3 pb-1">
                    <div className="skeleton h-5 w-1/2 rounded-full" />
                  </div>
                </div>
              ))}
            </div>
          ) : albumsQ.error && !albumsQ.data ? (
            <ErrorState error={albumsQ.error} onRetry={albumsQ.reload} title="相册加载失败" />
          ) : (
            <>
              {view === 'albums' ? (
                <section aria-labelledby="my-albums-heading">
                  <div className="mb-3 flex items-end justify-between gap-3">
                    <div className="min-w-0">
                      <h2 id="my-albums-heading" className="text-[20px] leading-7 font-[500] tracking-[-0.01em] text-ink">
                        我的相册
                      </h2>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {albumSelectMode ? (
                        <button
                          type="button"
                          onClick={exitAlbumSelection}
                          className="inline-flex h-9 items-center rounded-full px-3 text-[13px] font-medium text-link"
                        >
                          完成
                        </button>
                      ) : (
                        <>
                          {ownAlbums.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAlbumIds(new Set())
                                setAlbumSelectMode(true)
                              }}
                              className="inline-flex h-9 items-center rounded-full px-3 text-[13px] text-link transition-colors hover:bg-chip"
                            >
                              编辑
                            </button>
                          ) : null}
                          <Button variant="secondary" size="sm" onClick={() => setCreateAlbumOpen(true)}>
                            <Plus className="size-4" aria-hidden="true" />
                            新建相册
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  {ownAlbums.length > 0 ? (
                    <div className="grid grid-cols-2 gap-3 sm:gap-5 xl:grid-cols-3">
                      {ownAlbums.map((al) => (
                        <AlbumCard
                          key={al.id}
                          album={al}
                          fromTab="mine"
                          selectionMode={albumSelectMode && al.can_edit}
                          selected={selectedAlbumIds.has(al.id)}
                          onToggleSelect={() => toggleAlbumSelect(al)}
                          onLongPressSelect={isMobile && al.can_edit ? () => startAlbumSelecting(al) : undefined}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-3 rounded-[22px] bg-surface p-4 shadow-soft">
                      <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-info-soft text-ink">
                        <AlbumIcon className="size-5" strokeWidth={1.6} aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[15px] font-medium text-ink">还没有相册</p>
                      </div>
                    </div>
                  )}
                </section>
              ) : null}

              {view === 'public' || publicAlbums.length > 0 ? (
                <section aria-labelledby="public-albums-heading">
                  <div className="mb-3 flex items-end justify-between gap-3">
                    <div className="min-w-0">
                      <h2 id="public-albums-heading" className="text-[20px] leading-7 font-[500] tracking-[-0.01em] text-ink">
                        公共相册
                      </h2>
                    </div>
                    {view === 'public' ? (
                      <button
                        type="button"
                        onClick={() => switchView('albums')}
                        className="inline-flex h-9 shrink-0 items-center rounded-full px-3 text-[13px] text-link"
                      >
                        全部相册
                      </button>
                    ) : null}
                  </div>
                  {publicAlbums.length > 0 ? (
                    <div className="grid grid-cols-2 gap-3 sm:gap-5 xl:grid-cols-3">
                      {publicAlbums.map((al) => (
                        <AlbumCard key={al.id} album={al} fromTab="public" />
                      ))}
                    </div>
                  ) : (
                    <EmptyState icon={AlbumIcon} title="暂时没有公共相册" />
                  )}
                </section>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <>
      {loadingFirst ? (
        isMobile ? (
          <div className="-mx-4 grid grid-cols-3 gap-[2px]">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="skeleton aspect-square" />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 xl:grid-cols-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="rounded-[26px] bg-surface p-2 shadow-soft">
                <div className="skeleton aspect-[4/3] rounded-[20px]" />
                <div className="px-2 pt-3 pb-2">
                  <div className="skeleton h-4 w-2/3 rounded-full" />
                  <div className="skeleton mt-2 h-3 w-1/2 rounded-full" />
                </div>
              </div>
            ))}
          </div>
        )
      ) : listQ.error && items.length === 0 ? (
        <ErrorState error={listQ.error} onRetry={reloadList} title="图库没有加载出来" />
      ) : items.length === 0 ? (
        status === 'trashed' ? (
          <EmptyState
            icon={Trash2}
            title="回收站是空的"
          />
        ) : type === 'audio' && !debounced && !favOnly ? (
          <EmptyState
            icon={Music2}
            title="还没有语音"
            action={
              <Button variant="primary" onClick={openUpload}>
                <Upload className="size-4" aria-hidden="true" />
                上传语音
              </Button>
            }
          />
        ) : isFilteredSearch ? (
          <EmptyState
            icon={Search}
            title="没有找到符合条件的照片"
            description={debounced ? `没有包含「${debounced}」的照片。` : undefined}
            action={
              <Button variant="secondary" onClick={clearFilters}>
                清除筛选
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={Images}
            title="还没有照片"
            action={
              <>
                <Button variant="primary" onClick={openUpload}>
                  <Upload className="size-4" aria-hidden="true" />
                  上传照片
                </Button>
              </>
            }
          />
        )
      ) : (
        <>
          {isMobile ? (
            <MobilePhotoGrid
              items={items}
              selectedIds={selected}
              selectionMode={selectMode && status === 'active'}
              onOpen={(asset) => openAsset(asset.id)}
              onToggleSelect={(asset) => toggleSelect(asset.id)}
              onLongPressSelect={status === 'active' ? (asset) => startSelectingWith(asset.id) : undefined}
              showTrash={status === 'trashed'}
            />
          ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 xl:grid-cols-4">
            {items.map((a) => {
              const isAudio = a.media_type === 'audio'
              const isSelected = selected.has(a.id)
              const isTrashed = a.status === 'trashed'
              return (
                <article
                  key={a.id}
                  className={cx(
                    'group interactive-card relative rounded-[22px] squircle bg-surface p-2 shadow-soft',
                    isSelected && 'ring-2 ring-[#0b57d0] ring-offset-2 ring-offset-canvas',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => (selectMode ? toggleSelect(a.id) : openAsset(a.id))}
                    className="block w-full rounded-[16px] squircle text-left outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0]"
                    aria-label={
                      selectMode
                        ? `${isSelected ? '取消选择' : '选择'} ${a.title || '未命名照片'}`
                        : `查看 ${a.title || '未命名照片'}`
                    }
                    aria-pressed={selectMode ? isSelected : undefined}
                  >
                    <div className="relative aspect-[4/3] overflow-hidden rounded-[15px] squircle bg-chip">
                      {isAudio ? (
                        <span className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_30%_20%,#e3f1ff,#c2e2fd_55%,#f4efe8)] text-[#23445c]">
                          <span className="flex size-12 items-center justify-center rounded-full bg-white/75 shadow-soft">
                            <Music2 className="size-5" aria-hidden="true" />
                          </span>
                          <span className="tabular text-[12px]">{fmtDuration(a.duration_ms)}</span>
                        </span>
                      ) : (
                        <Thumb
                          src={a.thumbnail_url || a.preview_url}
                          alt={a.title || '照片'}
                          rounded="rounded-[15px]"
                          fadeIn
                          className="h-full w-full"
                          imgClassName={cx('transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.04]', isTrashed && 'opacity-70 saturate-50')}
                        />
                      )}
                      {selectMode ? (
                        <span
                          aria-hidden="true"
                          className={cx(
                            'absolute top-2.5 left-2.5 flex size-7 items-center justify-center rounded-full border-2 border-white shadow-soft transition-colors',
                            isSelected ? 'bg-primary text-black' : 'bg-black/25 text-transparent',
                          )}
                        >
                          <Check className="size-4" strokeWidth={3} />
                        </span>
                      ) : null}
                      {isTrashed ? (
                        <span className="absolute top-2.5 left-2.5">
                          <Badge tone="warn" dot>
                            回收站
                          </Badge>
                        </span>
                      ) : null}
                    </div>
                    <div className="px-1.5 pt-2.5 pb-1">
                      <p className="line-clamp-1 text-[14px] leading-5 font-medium text-ink">{a.title || (isAudio ? '未命名语音' : '未命名照片')}</p>
                      <p className="mt-0.5 flex items-center gap-1.5 text-[12px] text-quiet">
                        <span className="shrink-0">{fmtDateShort(a.created_at)}</span>
                        {isAudio ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{fmtDuration(a.duration_ms)}</span>
                          </>
                        ) : null}
                      </p>
                    </div>
                  </button>

                  {!selectMode && !isTrashed ? (
                    <div className="absolute top-3.5 right-3.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void toggleFavorite(a)}
                        disabled={favBusy === a.id}
                        aria-label={a.is_favorite ? `取消收藏 ${a.title || '未命名照片'}` : `收藏 ${a.title || '未命名照片'}`}
                        aria-pressed={a.is_favorite}
                        className={cx(
                          'flex size-8 items-center justify-center rounded-full bg-white/90 shadow-soft backdrop-blur-md transition-[transform,background-color,color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:scale-108 hover:bg-white active:scale-90 disabled:opacity-60',
                          a.is_favorite ? 'text-[#b04a3c]' : 'text-[#5b646d]',
                        )}
                      >
                        <Heart key={a.is_favorite ? 'fav' : 'unfav'} className={cx('size-[15px]', a.is_favorite && 'animate-heart-pop fill-[#b04a3c]')} aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}

                  {!selectMode && isTrashed ? (
                    <div className="flex items-center gap-1.5 px-1.5 pt-1 pb-1.5">
                      <Button variant="secondary" size="sm" className="flex-1" onClick={() => void restoreRow(a)} loading={rowBusy === a.id}>
                        <RotateCcw className="size-3.5" aria-hidden="true" />
                        恢复
                      </Button>
                      <Button variant="ghost" size="sm" className="flex-1 text-danger hover:bg-danger-soft" onClick={() => void purgeRow(a)} disabled={rowBusy === a.id}>
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
          )}

          {nextCursor ? (
            <div className="flex justify-center py-2">
              <Button variant="secondary" size="md" onClick={() => void loadMore()} loading={loadingMore || listQ.loading}>
                {loadingMore || listQ.loading ? '正在加载…' : '加载更多'}
              </Button>
            </div>
          ) : null}
        </>
      )}
        </>
      )}

      {selectMode && status === 'active'
        ? createPortal(
        <div className="fixed bottom-[88px] left-1/2 z-50 w-[calc(100%-1.5rem)] max-w-[820px] -translate-x-1/2 md:bottom-6">
          <div className="flex flex-wrap items-center gap-2 rounded-[28px] bg-surface/95 p-2.5 shadow-lift backdrop-blur-xl">
            <span className="tabular px-2.5 text-[13px] font-medium text-ink">已选 {selected.size} 张</span>
            <button
              type="button"
              onClick={exitSelection}
              disabled={bulkBusy !== null}
              className="text-[12px] text-link hover:underline disabled:opacity-40"
            >
              取消
            </button>
            <Button variant="ghost" size="sm" onClick={selectAll} disabled={items.length === 0 || bulkBusy !== null}>
              全选本页
            </Button>
            {selected.size > 0 ? (
              <button type="button" onClick={() => setSelected(new Set())} className="text-[12px] text-link hover:underline" disabled={bulkBusy !== null}>
                清空
              </button>
            ) : null}
            <span className="mx-1 hidden h-5 w-px bg-chip-strong sm:block" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              {albumsQ.loading && albums.length === 0 ? (
                <span className="text-[12px] text-quiet">相册加载中…</span>
              ) : albums.length > 0 ? (
                <Select
                  aria-label="选择目标相册"
                  value={effectiveAlbumId}
                  onChange={(e) => setTargetAlbumId(e.target.value)}
                  className="h-9 w-[150px] text-[13px]"
                  wrapperClassName="w-[150px] shrink-0 max-sm:order-3 max-sm:w-full"
                  disabled={bulkBusy !== null}
                >
                  {albums.map((al) => (
                    <option key={al.id} value={al.id}>
                      {al.name}
                    </option>
                  ))}
                </Select>
              ) : (
                <button type="button" onClick={() => switchView('albums')} className="inline-flex h-9 items-center gap-1 rounded-full bg-chip px-3.5 text-[12px] font-medium text-link hover:bg-chip-strong">
                  <Plus className="size-3.5" aria-hidden="true" />
                  先创建一个相册
                </button>
              )}
              <Button variant="primary" size="sm" onClick={() => void bulkAddToAlbum()} loading={bulkBusy === 'album'} disabled={selected.size === 0 || !effectiveAlbumId || bulkBusy !== null}>
                <FolderPlus className="size-4" aria-hidden="true" />
                加入相册
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void bulkTrash()} loading={bulkBusy === 'trash'} disabled={selected.size === 0 || bulkBusy !== null} className="text-danger hover:bg-danger-soft">
                <Trash2 className="size-4" aria-hidden="true" />
                移入回收站
              </Button>
            </div>
          </div>
        </div>,
        document.body,
      )
        : null}

      {view === 'albums' && albumSelectMode
        ? createPortal(
        <div className="fixed bottom-[88px] left-1/2 z-50 w-[calc(100%-1.5rem)] max-w-[820px] -translate-x-1/2 md:bottom-6">
          <div className="flex flex-wrap items-center gap-2 rounded-[28px] bg-surface/95 p-2.5 shadow-lift backdrop-blur-xl">
            <span className="tabular px-2.5 text-[13px] font-medium text-ink">已选 {selectedAlbumIds.size} 个相册</span>
            <button
              type="button"
              onClick={exitAlbumSelection}
              disabled={albumBulkBusy}
              className="text-[12px] text-link hover:underline disabled:opacity-40"
            >
              取消
            </button>
            <Button variant="ghost" size="sm" onClick={toggleAllAlbums} disabled={albumBulkBusy}>
              全选相册
            </Button>
            <div className="ml-auto flex min-w-0 flex-1 items-center justify-end">
              <Button
                variant="danger"
                size="sm"
                onClick={() => void deleteSelectedAlbums()}
                loading={albumBulkBusy}
                disabled={selectedAlbumIds.size === 0 || albumBulkBusy}
              >
                <Trash2 className="size-4" aria-hidden="true" />
                删除相册
              </Button>
            </div>
          </div>
        </div>,
        document.body,
      )
        : null}

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="图库" size="sm">
        <div className="-mx-1 flex flex-col gap-0.5 pb-1">
          <ActionSheetRow
            icon={Upload}
            label="上传照片"
            onClick={() => {
              setMoreOpen(false)
              openUpload()
            }}
          />
          {view === 'library' ? (
            <>
              <ActionSheetRow
                icon={ListChecks}
                label="选择照片"
                disabled={!items.length}
                onClick={() => {
                  setMoreOpen(false)
                  setSelected(new Set())
                  setSelectMode(true)
                }}
              />
            </>
          ) : null}
          <ActionSheetRow
            icon={Trash2}
            label="回收站"
            onClick={() => {
              setMoreOpen(false)
              switchView('trash')
            }}
          />
        </div>
      </Modal>

      <Modal
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        title="筛选照片"
        size="sm"
      >
        <div className="flex flex-col gap-5 pb-1">
          <div>
            <p className="mb-2 text-[13px] font-medium text-ink">内容类型</p>
            <Tabs<TypeFilter>
              ariaLabel="媒体类型"
              stretch
              items={[
                { id: 'image', label: '照片' },
                { id: 'audio', label: '语音' },
                { id: 'all', label: '全部' },
              ]}
              value={type}
              onChange={switchType}
            />
          </div>
          <ToggleRow
            label="只看收藏"
            checked={favOnly}
            onChange={(next) => {
              setFavOnly(next)
              setSelected(new Set())
              setSelectMode(false)
            }}
          />
          <div className="flex gap-2">
            <Button
              variant="secondary"
              className="flex-1"
              disabled={type === 'image' && !favOnly && shape === 'all'}
              onClick={() => {
                switchType('image')
                setFavOnly(false)
                setShape('all')
                setSelected(new Set())
                setSelectMode(false)
              }}
            >
              重置
            </Button>
            <Button variant="primary" className="flex-1" onClick={() => setFilterOpen(false)}>
              完成
            </Button>
          </div>
        </div>
      </Modal>

      {uploadOpen ? (
        <UploadModal
          albums={albums}
          onClose={closeUpload}
          onUploaded={() => {
            reloadList()
            albumsQ.reload()
          }}
        />
      ) : null}

      {createAlbumOpen ? (
        <CreateAlbumModal
          onClose={() => setCreateAlbumOpen(false)}
          onCreated={() => {
            setCreateAlbumOpen(false)
            albumsQ.reload()
          }}
        />
      ) : null}

      {detailId ? (
        <MediaDetailModal
          assetId={detailId}
          onClose={closeAsset}
          onChanged={() => {
            reloadList()
            albumsQ.reload()
          }}
        />
      ) : null}

    </div>
  )
}

function fmtDateShort(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`
}
