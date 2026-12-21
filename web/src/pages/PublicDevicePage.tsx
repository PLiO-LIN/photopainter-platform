import { useState, type ReactNode } from 'react'
import { useParams } from 'react-router-dom'
import { Aperture, CalendarClock, Camera, Eye, ImageOff, Info, LockKeyhole, RefreshCw, ShieldCheck, Sparkles, X } from 'lucide-react'
import { Logo } from '../components/Logo'
import { Badge, Button, Modal } from '../components/ui'
import { Thumb } from '../components/Thumb'
import { api, errorMessage, isApiError } from '../lib/api'
import { cx, fmtDate, fmtDateTime, fmtCountdown } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'

interface PublicPhoto {
  id: string
  title: string
  story: string
  caption: string
  captured_at: string | null
  created_at: string
  preview_url: string | null
}
interface Showcase {
  mode: 'd'
  device_name: string
  model: string
  label: string | null
  owner_display_name: string
  expires_at: string | null
  uses_remaining: number | null
  current: PublicPhoto | null
  photos: PublicPhoto[]
  photo_count: number
  generated_at: string
  notice: string
}

function ShowcaseShell({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden bg-canvas">
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-0 h-[420px] bg-[radial-gradient(120%_95%_at_50%_-12%,#c2e2fd_0%,#e3f2ff_40%,rgba(250,249,249,0)_80%)]" aria-hidden="true" />
      <header className="relative z-10 mx-auto flex w-full max-w-[1120px] items-center justify-between gap-3 px-5 py-5 md:px-8 md:py-7">
        <Logo compact />
        <span className="inline-flex items-center gap-1.5 rounded-full bg-white/70 px-3 py-1.5 text-[11px] text-muted shadow-soft backdrop-blur">
          <Eye className="size-3" aria-hidden="true" />
          只读展示页
        </span>
      </header>
      <main className="relative z-10 mx-auto w-full max-w-[1120px] flex-1 px-4 pb-10 md:px-8">{children}</main>
      <footer className="relative z-10 mx-auto flex w-full max-w-[1120px] flex-col items-center gap-1 px-5 pb-6 text-center text-[11px] leading-4 text-quiet md:px-8">
        <span>由 PhotoPainter 提供支持 · 仅展示设备主人主动公开的照片，不包含账号、设备令牌或私密设置。</span>
        <span className="inline-flex items-center gap-1">
          <ShieldCheck className="size-3" aria-hidden="true" />
          只读页面，不能操作相框或查看其他内容
        </span>
      </footer>
    </div>
  )
}

export default function PublicDevicePage() {
  const { token = '' } = useParams()
  const q = useAsync((signal) => api.get<Showcase>(`/public/d/${encodeURIComponent(token)}`, { signal, skipAuthRedirect: true }), `public-d-${token}`)
  const data = q.data
  useDocumentTitle(data ? `${data.device_name} · 相框展示` : '相框展示')
  const [active, setActive] = useState<PublicPhoto | null>(null)

  if (q.loading && !data) {
    return (
      <ShowcaseShell>
        <div className="flex flex-col gap-4">
          <div className="skeleton h-[140px] rounded-card-lg" />
          <div className="skeleton h-[420px] rounded-card-lg" />
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton aspect-[4/3] rounded-[22px]" />
            ))}
          </div>
        </div>
      </ShowcaseShell>
    )
  }

  if (!data) {
    const status = isApiError(q.error) ? q.error.status : 0
    const code = isApiError(q.error) ? q.error.code : ''
    const notFound = status === 404 || code === 'SHARE_NOT_FOUND'
    const limit = code === 'SHARE_LIMIT_REACHED'
    const expired = status === 410 || code === 'SHARE_EXPIRED' || limit
    return (
      <ShowcaseShell>
        <div className="mx-auto mt-6 max-w-[560px] rounded-card-lg bg-surface px-6 py-10 text-center shadow-soft md:mt-10 md:px-10">
          <span className={cx('mx-auto flex size-16 items-center justify-center rounded-full', expired || notFound ? 'bg-warn-soft text-warn' : 'bg-danger-soft text-danger')}>
            {expired || notFound ? <CalendarClock className="size-7" strokeWidth={1.4} aria-hidden="true" /> : <X className="size-7" strokeWidth={1.4} aria-hidden="true" />}
          </span>
          <h1 className="mt-4 text-[22px] leading-8 font-[430] text-ink md:text-[26px] md:leading-9">
            {limit ? '这个分享链接的访问次数已经用完' : notFound ? '展示页不存在或已失效' : expired ? '这个展示链接已关闭或过期' : '展示页暂时打不开'}
          </h1>
          <p className="mx-auto mt-2 max-w-[42ch] text-[13px] leading-6 text-muted text-pretty">
            {limit
              ? '设备主人为展示页设置了访问次数上限。请让主人重新生成一个展示链接。'
              : notFound
                ? '链接可能输入有误，或者分享已被主人关闭、设备已解绑。请向分享给你链接的人确认。'
                : expired
                  ? '设备主人可能已关闭分享，或者链接超过了有效期。请让主人重新创建一个展示链接。'
                  : errorMessage(q.error)}
          </p>
          {!expired && !notFound ? (
            <Button variant="secondary" className="mt-5" onClick={q.reload}>
              <RefreshCw className="size-4" aria-hidden="true" />
              再试一次
            </Button>
          ) : null}
          <p className="mt-5 text-[11px] leading-4 text-quiet">展示链接由相框主人在 PhotoPainter 中创建和管理。</p>
        </div>
      </ShowcaseShell>
    )
  }

  const hero = data.current || data.photos[0] || null
  const rest = hero ? data.photos.filter((p) => p.id !== hero.id) : []
  const isCurrentHero = !!data.current

  return (
    <ShowcaseShell>
      <section className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(260px,340px)] md:items-end">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="sky">
              <Sparkles className="mr-1 size-3" aria-hidden="true" />
              {data.label || '相框照片展'}
            </Badge>
            <Badge tone="neutral">{data.photo_count} 张照片</Badge>
            {data.uses_remaining === 0 ? <Badge tone="warn">这是最后 1 次访问</Badge> : null}
          </div>
          <h1 className="mt-3 text-[30px] leading-[1.25] font-[430] tracking-[-0.015em] text-ink md:text-[44px] md:leading-[1.2]">
            {data.device_name}
            <span className="mt-1 block text-[16px] leading-7 font-normal text-muted md:text-[19px] md:leading-8">的相框与它的照片故事</span>
          </h1>
          <p className="mt-2 max-w-[56ch] text-[13px] leading-6 text-muted text-pretty">
            这是 {data.owner_display_name} 分享的一页只读相册。照片旁的文字来自主人的记录；此刻相框上展示的画面会优先出现在最上方。
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/65 px-3 py-1.5 text-muted shadow-soft backdrop-blur">
              <Aperture className="size-3.5 text-icon" aria-hidden="true" />
              {data.model}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/65 px-3 py-1.5 text-muted shadow-soft backdrop-blur">
              <Camera className="size-3.5 text-icon" aria-hidden="true" />
              主人：{data.owner_display_name}
            </span>
          </div>
        </div>

        <div className="rounded-card bg-white/70 p-4 shadow-soft backdrop-blur">
          <p className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
            <Info className="size-3.5 text-icon" aria-hidden="true" />
            关于这个页面
          </p>
          <p className="mt-1.5 text-[11px] leading-5 text-muted">{data.notice || '这是由设备主人分享的只读展示页；不包含账号、设备令牌或私密设置。'}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-quiet">
            <span className="inline-flex items-center gap-1 rounded-full bg-canvas px-2.5 py-1">
              <LockKeyhole className="size-3" aria-hidden="true" />
              无需登录
            </span>
            {data.expires_at ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-canvas px-2.5 py-1">
                <CalendarClock className="size-3" aria-hidden="true" />
                有效至 {fmtDateTime(data.expires_at)}
                {fmtCountdown(data.expires_at) !== '已到期' ? `（${fmtCountdown(data.expires_at)}）` : ''}
              </span>
            ) : (
              <span className="rounded-full bg-canvas px-2.5 py-1">长期有效</span>
            )}
            {data.uses_remaining !== null ? <span className="rounded-full bg-canvas px-2.5 py-1">剩余访问 {data.uses_remaining} 次</span> : null}
          </div>
        </div>
      </section>

      {hero ? (
        <>
          <section className="mt-5">
            <div className="overflow-hidden rounded-card-lg bg-surface p-2.5 shadow-soft md:p-4">
              <button
                type="button"
                onClick={() => setActive(hero)}
                className="group relative block w-full cursor-zoom-in text-left"
                aria-label={`查看大图：${hero.title || '未命名照片'}`}
              >
                <Thumb src={hero.preview_url} alt={hero.title || '相框照片'} className="aspect-[4/3] w-full md:aspect-[16/9]" rounded="rounded-[24px] md:rounded-[30px]" eager>
                  <span className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-white/85 px-3 py-1.5 text-[11px] font-medium text-ink shadow-soft backdrop-blur">
                    {isCurrentHero ? (
                      <>
                        <Aperture className="size-3.5" aria-hidden="true" />
                        此刻在相框上
                      </>
                    ) : (
                      <>
                        <Camera className="size-3.5" aria-hidden="true" />
                        来自这面相框的相册
                      </>
                    )}
                  </span>
                  <span className="absolute right-3 bottom-3 hidden rounded-full bg-black/45 px-3 py-1.5 text-[11px] text-white opacity-0 backdrop-blur transition-opacity group-hover:opacity-100 md:inline-flex">点击查看大图</span>
                </Thumb>
              </button>
              <div className="px-2 pt-4 pb-2 md:px-4 md:pt-5 md:pb-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-[22px] leading-8 font-[430] text-ink md:text-[28px] md:leading-9">{hero.title || '未命名照片'}</h2>
                    {(hero.story || hero.caption) && hero.story !== hero.title ? (
                      <p className="mt-1.5 max-w-[66ch] text-[13px] leading-6 text-muted text-pretty">{hero.story || hero.caption}</p>
                    ) : null}
                  </div>
                  <p className="shrink-0 text-[11px] text-quiet">{hero.captured_at ? `拍摄于 ${fmtDate(hero.captured_at)}` : `记录于 ${fmtDate(hero.created_at)}`}</p>
                </div>
              </div>
            </div>
          </section>

          {rest.length > 0 ? (
            <section className="mt-8">
              <div className="flex flex-wrap items-end justify-between gap-2 px-1">
                <div>
                  <h2 className="text-[20px] leading-7 font-[430] text-ink md:text-[24px] md:leading-8">{isCurrentHero ? '这面相框里的其他照片' : '这面相框里的照片'}</h2>
                  <p className="mt-1 text-[12px] leading-5 text-muted">共 {data.photos.length} 张公开照片{isCurrentHero ? `，上方是此刻展示的 1 张，这里是另外 ${rest.length} 张` : ''}。点开任意一张可以看大图与背后的文字。</p>
                </div>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4">
                {rest.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setActive(p)}
                    className="group flex cursor-zoom-in flex-col overflow-hidden rounded-[24px] bg-surface p-2 text-left shadow-soft transition-shadow hover:shadow-lift"
                    aria-label={`查看大图：${p.title || '未命名照片'}`}
                  >
                    <Thumb src={p.preview_url} alt={p.title || '相框照片'} className="aspect-[4/3] w-full" rounded="rounded-[18px]" />
                    <div className="flex flex-1 flex-col px-1.5 pt-2.5 pb-1.5">
                      <p className="line-clamp-1 text-[13px] font-medium text-ink">{p.title || '未命名照片'}</p>
                      {(p.story || p.caption) && p.story !== p.title ? <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-muted">{p.story || p.caption}</p> : null}
                      <p className="mt-1.5 text-[10px] text-quiet">{p.captured_at ? fmtDate(p.captured_at) : fmtDate(p.created_at)}</p>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          <div className="mt-8 flex flex-wrap items-center justify-between gap-2 rounded-[24px] bg-white/60 px-4 py-3 text-[11px] leading-4 text-quiet backdrop-blur">
            <span>页面生成于 {fmtDateTime(data.generated_at)} · 照片预览链接为临时签名地址，过期后刷新本页即可重新获取。</span>
            <span className="inline-flex items-center gap-1">
              <Info className="size-3.5" aria-hidden="true" />
              展示仅代表主人愿意公开的部分，不代表相框内的全部内容。
            </span>
          </div>
        </>
      ) : (
        <section className="mt-5 rounded-card-lg bg-surface px-6 py-12 text-center shadow-soft md:py-16">
          <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-canvas text-quiet">
            <ImageOff className="size-7" strokeWidth={1.4} aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-[22px] leading-8 font-[430] text-ink">这面相框还没有公开可展示的照片</h2>
          <p className="mx-auto mt-2 max-w-[46ch] text-[13px] leading-6 text-muted text-pretty">
            主人还没有把照片放进与这面相框关联的相册，或者还没有开始使用。等主人准备好照片并重新分享后，这里就会出现画面与故事。
          </p>
          <p className="mx-auto mt-4 max-w-[44ch] rounded-[16px] bg-canvas px-3 py-2 text-[11px] leading-4 text-quiet">相框：{data.device_name} · 主人：{data.owner_display_name}</p>
        </section>
      )}

      <Modal
        open={!!active}
        onClose={() => setActive(null)}
        title={active?.title || '照片'}
        description={active ? `${active.captured_at ? `拍摄于 ${fmtDate(active.captured_at)} · ` : ''}来自「${data.device_name}」的公开相册` : undefined}
        size="xl"
        footer={
          <Button variant="primary" onClick={() => setActive(null)}>
            关闭
          </Button>
        }
      >
        {active ? (
          <div className="flex flex-col gap-3">
            <Thumb src={active.preview_url} alt={active.title || '相框照片'} className="aspect-[4/3] w-full" rounded="rounded-[24px]" eager />
            {active.story || active.caption ? (
              <div className="rounded-[20px] bg-canvas px-4 py-3">
                <p className="text-[11px] text-quiet">照片背后的文字</p>
                <p className="mt-1 text-[14px] leading-7 whitespace-pre-wrap text-ink text-pretty">{active.story || active.caption}</p>
              </div>
            ) : (
              <p className="text-center text-[11px] text-quiet">主人没有为这张照片留下文字。</p>
            )}
            <p className="text-center text-[11px] text-quiet">只读展示 · 照片与文字归设备主人所有</p>
          </div>
        ) : null}
      </Modal>
    </ShowcaseShell>
  )
}
