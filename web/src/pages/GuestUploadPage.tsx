import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { useParams } from 'react-router-dom'
import { Aperture, CalendarClock, CheckCircle2, ImagePlus, Info, LockKeyhole, RefreshCw, Send, ShieldCheck, Sparkles, Upload, X } from 'lucide-react'
import { Logo } from '../components/Logo'
import { Badge, Button, Field, InlineNotice, Input, Textarea } from '../components/ui'
import { ApiError, api, apiUpload, errorMessage, isApiError } from '../lib/api'
import { cx, fmtDateTime, fmtCountdown } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'

interface UploadInfo {
  mode: 'f'
  device_name: string
  label: string | null
  expires_at: string | null
  max_uses: number | null
  uses_remaining: number | null
  purpose: string
  accepts: string[]
  max_image_bytes: number
  max_message_length: number
}
interface UploadResult {
  ok: boolean
  asset_id: string
  takeover_id: string
  status: string
  delivered_hint: boolean
  message: string
  guest_name: string
}

function PublicShell({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden bg-canvas">
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-0 h-[340px] bg-[radial-gradient(120%_90%_at_50%_-10%,#c2e2fd_0%,#dff0ff_38%,rgba(250,249,249,0)_78%)]" aria-hidden="true" />
      <header className="relative z-10 mx-auto flex w-full max-w-[860px] items-center justify-between gap-3 px-5 py-5 md:px-8 md:py-7">
        <Logo compact />
        <span className="inline-flex items-center gap-1.5 rounded-full bg-white/70 px-3 py-1.5 text-[11px] text-muted shadow-soft backdrop-blur">
          <LockKeyhole className="size-3" aria-hidden="true" />
          访客分享 · 只读
        </span>
      </header>
      <main className="relative z-10 mx-auto w-full max-w-[860px] flex-1 px-4 pb-10 md:px-8">{children}</main>
      <footer className="relative z-10 mx-auto w-full max-w-[860px] px-5 pb-6 text-center text-[11px] leading-4 text-quiet md:px-8">
        由 PhotoPainter 提供支持 · 此页面不包含账号、设备令牌或私密设置
      </footer>
    </div>
  )
}

function InvalidState({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const status = isApiError(error) ? (error as ApiError).status : 0
  const code = isApiError(error) ? (error as ApiError).code : ''
  const expired = status === 410 || code === 'SHARE_EXPIRED' || code === 'SHARE_LIMIT_REACHED'
  const notFound = status === 404 || code === 'SHARE_NOT_FOUND'
  const title = code === 'SHARE_LIMIT_REACHED' ? '这个分享链接的可用次数已经用完' : notFound ? '分享链接不存在或已失效' : expired ? '这个分享链接已关闭或过期' : '分享页面暂时打不开'
  const desc =
    code === 'SHARE_LIMIT_REACHED'
      ? '设备主人为这个链接设置了访问次数上限。如果你还想留言或查看照片，请让主人重新生成一个分享链接。'
      : notFound
        ? '链接可能输入有误，或者分享已被主人关闭、设备已解绑。请向分享给你链接的人确认。'
        : expired
          ? '设备主人可能已关闭分享，或者链接超过了有效期。请让主人重新创建一个分享链接。'
          : errorMessage(error)
  return (
    <div className="mx-auto mt-6 max-w-[560px] rounded-card-lg bg-surface px-6 py-10 text-center shadow-soft md:mt-10 md:px-10">
      <span className={cx('mx-auto flex size-16 items-center justify-center rounded-full', expired || notFound ? 'bg-warn-soft text-warn' : 'bg-danger-soft text-danger')}>
        {expired || notFound ? <CalendarClock className="size-7" strokeWidth={1.4} aria-hidden="true" /> : <X className="size-7" strokeWidth={1.4} aria-hidden="true" />}
      </span>
      <h1 className="mt-4 text-[22px] leading-8 font-[430] text-ink md:text-[26px] md:leading-9">{title}</h1>
      <p className="mx-auto mt-2 max-w-[42ch] text-[13px] leading-6 text-muted text-pretty">{desc}</p>
      {!expired && !notFound ? (
        <Button variant="secondary" className="mt-5" onClick={onRetry}>
          <RefreshCw className="size-4" aria-hidden="true" />
          再试一次
        </Button>
      ) : null}
      <p className="mt-5 text-[11px] leading-4 text-quiet">分享链接由相框主人在 PhotoPainter 中创建和管理；访客无法在此修改或延长链接。</p>
    </div>
  )
}

export default function GuestUploadPage() {
  const { token = '' } = useParams()
  const [preview, setPreview] = useState<string | null>(null)
  const [fileName, setFileName] = useState('')
  const [fileSize, setFileSize] = useState(0)
  const [guestName, setGuestName] = useState('')
  const [message, setMessage] = useState('')
  const [title, setTitle] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [result, setResult] = useState<UploadResult | null>(null)
  const [fileNonce, setFileNonce] = useState(0)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const infoQ = useAsync((signal) => api.get<UploadInfo>(`/public/f/${encodeURIComponent(token)}`, { signal, skipAuthRedirect: true }), `public-f-${token}`)
  const info = infoQ.data
  useDocumentTitle(info ? `给「${info.device_name}」留言` : '给相框留言')
  const infoError = infoQ.error

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [preview])

  function clearFile() {
    if (preview) URL.revokeObjectURL(preview)
    setPreview(null)
    setFileName('')
    setFileSize(0)
    setLocalError(null)
    setFileNonce((n) => n + 1)
    if (inputRef.current) inputRef.current.value = ''
  }

  function acceptFile(f: File | null | undefined) {
    if (!f || !info) return
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp'])
    if (!allowed.has(f.type.toLowerCase())) {
      setLocalError('请选择 JPG、PNG 或 WebP 格式的照片。')
      return
    }
    if (f.size > info.max_image_bytes) {
      setLocalError(`照片不能超过 ${Math.round(info.max_image_bytes / 1024 / 1024)} MB，当前是 ${(f.size / 1024 / 1024).toFixed(1)} MB。请压缩后再上传。`)
      return
    }
    if (f.size === 0) {
      setLocalError('这个文件是空的，请重新选择一张照片。')
      return
    }
    if (preview) URL.revokeObjectURL(preview)
    setPreview(URL.createObjectURL(f))
    setFileName(f.name)
    setFileSize(f.size)
    setLocalError(null)
    setUploadError(null)
  }

  function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    acceptFile(e.target.files?.[0])
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || !info) return
    setUploadError(null)
    setLocalError(null)
    const file = inputRef.current?.files?.[0]
    if (!file) {
      setLocalError('请先选择一张照片。')
      return
    }
    if (message.length > info.max_message_length) {
      setLocalError(`留言最多 ${info.max_message_length} 个字符。`)
      return
    }
    if (info.uses_remaining !== null && info.uses_remaining <= 0) {
      setUploadError('这个分享链接的可用次数已经用完。')
      return
    }
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('file', file, file.name)
      fd.append('guest_name', guestName.trim())
      fd.append('message', message.trim())
      fd.append('title', title.trim())
      const res = await apiUpload<UploadResult>(`/public/f/${encodeURIComponent(token)}/upload`, fd, { skipAuthRedirect: true })
      setResult(res)
      if (preview) URL.revokeObjectURL(preview)
      setPreview(null)
      setFileName('')
      setFileSize(0)
      setGuestName('')
      setMessage('')
      setTitle('')
      setFileNonce((n) => n + 1)
      if (inputRef.current) inputRef.current.value = ''
      infoQ.reload()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (err) {
      const code = isApiError(err) ? (err as ApiError).code : ''
      if (code === 'SHARE_LIMIT_REACHED' || code === 'SHARE_EXPIRED' || code === 'SHARE_NOT_FOUND') {
        setUploadError('分享链接已失效或可用次数已用完，照片没有送达。请让主人重新生成链接。')
        infoQ.reload()
      } else if (code === 'IMAGE_TOO_LARGE') {
        setUploadError('照片超出了大小限制，没有上传成功。请压缩后再试。')
      } else if (code === 'UNSUPPORTED_MEDIA' || code === 'EMPTY_FILE') {
        setUploadError(errorMessage(err) || '照片格式不受支持，请换一张 JPG / PNG / WebP 照片。')
      } else {
        setUploadError(errorMessage(err))
      }
    } finally {
      setBusy(false)
    }
  }

  if (infoQ.loading && !info) {
    return (
      <PublicShell>
        <div className="flex flex-col gap-4">
          <div className="skeleton h-[168px] rounded-card-lg" />
          <div className="skeleton h-[420px] rounded-card-lg" />
        </div>
      </PublicShell>
    )
  }
  if (!info) {
    return (
      <PublicShell>
        <InvalidState error={infoError} onRetry={infoQ.reload} />
      </PublicShell>
    )
  }

  const remaining = info.uses_remaining
  const exhausted = remaining !== null && remaining <= 0
  const expiresText = info.expires_at ? fmtDateTime(info.expires_at) : '长期有效'
  const expiresCountdown = info.expires_at ? fmtCountdown(info.expires_at) : null
  const remainingText = remaining === null ? '不限次数' : `${remaining} 次`

  return (
    <PublicShell>
      <section className="relative overflow-hidden rounded-card-lg bg-white/75 px-5 py-6 shadow-soft backdrop-blur md:px-8 md:py-8">
        <div className="pointer-events-none absolute -top-16 -right-10 size-56 rounded-full bg-[#c2e2fd]/60 blur-2xl" aria-hidden="true" />
        <div className="relative">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="sky">
              <Sparkles className="mr-1 size-3" aria-hidden="true" />
              {info.purpose || '给相框留下照片与一句话'}
            </Badge>
            {info.label ? <Badge tone="neutral">{info.label}</Badge> : null}
          </div>
          <h1 className="mt-3 text-[26px] leading-[1.3] font-[430] tracking-[-0.01em] text-ink md:text-[34px] md:leading-[1.25]">
            给「{info.device_name}」
            <br className="md:hidden" />
            留一张照片
          </h1>
          <p className="mt-2 max-w-[52ch] text-[13px] leading-6 text-muted text-pretty">
            选一张你喜欢的照片，再写一句话。主人会在相框下一次同步时看到它——你不需要登录，也不需要安装任何应用。
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-canvas px-3 py-1.5 text-muted">
              <CalendarClock className="size-3.5 text-icon" aria-hidden="true" />
              有效至 {expiresText}
              {expiresCountdown && expiresCountdown !== '已到期' ? <span className="text-quiet">（{expiresCountdown}）</span> : null}
            </span>
            <span className={cx('inline-flex items-center gap-1.5 rounded-full px-3 py-1.5', exhausted ? 'bg-warn-soft text-warn' : 'bg-canvas text-muted')}>
              <Aperture className="size-3.5 text-icon" aria-hidden="true" />
              剩余可上传 {remainingText}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-canvas px-3 py-1.5 text-muted">
              <ShieldCheck className="size-3.5 text-icon" aria-hidden="true" />
              单张不超过 {Math.round(info.max_image_bytes / 1024 / 1024)} MB
            </span>
          </div>
        </div>
      </section>

      {result ? (
        <section className="mt-4 rounded-card-lg bg-surface px-5 py-8 text-center shadow-soft md:px-10 md:py-10" aria-live="polite">
          <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-success-soft text-success">
            <CheckCircle2 className="size-8" strokeWidth={1.5} aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-[24px] leading-8 font-[430] text-ink">照片已送达</h2>
          <p className="mx-auto mt-2 max-w-[44ch] text-[13px] leading-6 text-muted">
            {result.message || '照片已送达，等待相框在下一次同步时显示。'}
            {result.guest_name ? ` ${result.guest_name}，谢谢你的分享。` : ' 谢谢你的分享。'}
          </p>
          <div className="mx-auto mt-4 max-w-[520px] rounded-[22px] bg-canvas px-4 py-3.5 text-left">
            <p className="flex items-start gap-2 text-[12px] leading-5 text-muted">
              <Info className="mt-0.5 size-4 shrink-0 text-icon" aria-hidden="true" />
              {result.delivered_hint
                ? '相框当前在线，已经收到「有新照片」的提示。它会在下一次同步时取回并显示这张照片；如果主人设置了勿扰或播放队列，可能会稍晚出现。'
                : '相框当前不在线，照片已安全进入等待队列。它会在下一次联网同步时取回并显示；具体时间取决于相框的电量与刷新计划。'}
            </p>
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            {!exhausted ? (
              <Button variant="primary" onClick={() => setResult(null)}>
                <ImagePlus className="size-4" aria-hidden="true" />
                再留一张
              </Button>
            ) : (
              <span className="rounded-full bg-warn-soft px-4 py-2 text-[12px] text-warn">这个链接的上传次数已用完</span>
            )}
            <span className="text-[11px] text-quiet">照片会先进入主人的相框队列，不会公开展示给其他访客。</span>
          </div>
        </section>
      ) : exhausted ? (
        <section className="mt-4 rounded-card-lg bg-surface px-5 py-8 text-center shadow-soft md:px-10">
          <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-warn-soft text-warn">
            <CalendarClock className="size-6" strokeWidth={1.5} aria-hidden="true" />
          </span>
          <h2 className="mt-3 text-[20px] leading-7 font-[430] text-ink">这个分享链接的可用次数已用完</h2>
          <p className="mx-auto mt-1.5 max-w-[42ch] text-[13px] leading-6 text-muted">谢谢你的关注。如果还想给「{info.device_name}」留言，请让主人重新生成一个分享链接。</p>
        </section>
      ) : (
        <form onSubmit={submit} className="mt-4 rounded-card-lg bg-surface p-5 shadow-soft md:p-7" noValidate>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[18px] leading-7 font-[450] text-ink">留一张照片与一句话</h2>
            <span className="text-[11px] text-quiet">第 1 步 / 共 1 步</span>
          </div>

          {(localError || uploadError) && (
            <div className="mt-3">
              <InlineNotice tone="danger" title={uploadError ? '照片没有送达到相框' : '请检查一下'}>
                {uploadError || localError}
              </InlineNotice>
            </div>
          )}

          <div className="mt-4 grid gap-5 md:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] md:items-start">
            <div>
              <p className="mb-1.5 text-[12px] font-medium text-muted">
                照片 <span className="text-danger">*</span>
              </p>
              {preview ? (
                <div className="relative overflow-hidden rounded-[24px] bg-canvas p-2">
                  <img src={preview} alt={`已选照片：${fileName || '预览'}`} className="max-h-[320px] w-full rounded-[18px] object-contain" />
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1 pb-1">
                    <p className="min-w-0 text-[11px] text-muted">
                      <span className="block truncate font-medium text-ink">{fileName}</span>
                      {(fileSize / 1024 / 1024).toFixed(2)} MB · 只会在你提交后上传
                    </p>
                    <Button type="button" variant="ghost" size="sm" onClick={clearFile} disabled={busy}>
                      <X className="size-3.5" aria-hidden="true" />
                      换一张
                    </Button>
                  </div>
                </div>
              ) : (
                <label
                  htmlFor="guest-file"
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragging(true)
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDragging(false)
                    acceptFile(e.dataTransfer.files?.[0])
                  }}
                  className={cx(
                    'flex cursor-pointer flex-col items-center justify-center rounded-[24px] border-2 border-dashed px-4 py-10 text-center transition-colors',
                    dragging ? 'border-primary-deep bg-primary/25' : 'border-[#dcd7d1] bg-canvas hover:border-primary-deep hover:bg-primary/15',
                  )}
                >
                  <span className="flex size-14 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                    <Upload className="size-6" strokeWidth={1.5} aria-hidden="true" />
                  </span>
                  <span className="mt-3 text-[14px] font-medium text-ink">点击选择照片，或拖到这里</span>
                  <span className="mt-1 text-[11px] leading-4 text-quiet">支持 JPG、PNG、WebP · 最多 {Math.round(info.max_image_bytes / 1024 / 1024)} MB</span>
                  <span className="mt-3 rounded-full bg-primary/60 px-4 py-1.5 text-[12px] font-medium text-black">选择照片</span>
                  <input
                    key={fileNonce}
                    ref={inputRef}
                    id="guest-file"
                    name="file"
                    type="file"
                    accept={info.accepts.join(',')}
                    onChange={onFileChange}
                    className="sr-only"
                    disabled={busy}
                  />
                </label>
              )}
              <p className="mt-2 px-1 text-[11px] leading-4 text-quiet">请只上传你有权分享的照片；含他人隐私或敏感信息的照片请先征得同意。照片会保存到主人的图库并可能显示在相框上。</p>
            </div>

            <div className="flex flex-col gap-4">
              <Field label="你的称呼（可选）" htmlFor="guest-name" hint="最多 60 个字符，会显示在留言旁。不填则显示为匿名访客。">
                <Input id="guest-name" value={guestName} onChange={(e) => setGuestName(e.target.value)} maxLength={60} placeholder="例如：小王" autoComplete="name" disabled={busy} />
              </Field>
              <Field label="想对主人说的话（可选）" htmlFor="guest-message" hint={`最多 ${info.max_message_length} 字，当前 ${message.length} / ${info.max_message_length}。`}>
                <Textarea id="guest-message" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={info.max_message_length} rows={3} placeholder="例如：今天路过海边拍到的晚霞，希望你喜欢。" disabled={busy} />
              </Field>
              <Field label="照片标题（可选）" htmlFor="guest-title" hint="最多 120 字；不填会按称呼自动生成标题。">
                <Input id="guest-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="例如：海边的晚霞" disabled={busy} />
              </Field>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" variant="primary" size="lg" loading={busy} className="min-w-[160px]">
                  {!busy ? <Send className="size-4" aria-hidden="true" /> : null}
                  {busy ? '正在把照片送给相框…' : '送给相框'}
                </Button>
                <span className="text-[11px] leading-4 text-quiet">提交后会占用 1 次链接可用次数；上传失败不会占用。</span>
              </div>
              <p className="flex items-start gap-1.5 rounded-[16px] bg-canvas px-3 py-2.5 text-[11px] leading-4 text-quiet">
                <LockKeyhole className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                这是主人通过 PhotoPainter 分享的一次性上传页面。你不需要账号，也不能查看相框里的其他照片或设置。
              </p>
            </div>
          </div>
        </form>
      )}
    </PublicShell>
  )
}
