import { Link } from 'react-router-dom'
import { ArrowLeft, Compass, Image as ImageIcon } from 'lucide-react'
import { useDocumentTitle } from '../lib/hooks'

export default function NotFoundPage() {
  useDocumentTitle('页面走丢了')
  return (
    <div className="mx-auto flex max-w-[680px] flex-col items-center rounded-card-lg bg-surface px-6 py-12 text-center shadow-soft md:py-16">
      <div className="relative flex size-24 items-center justify-center rounded-full bg-[radial-gradient(80%_80%_at_30%_20%,#e3f2ff_0%,#c2e2fd_60%,#9dd2ff_100%)] text-ink shadow-soft">
        <Compass className="size-9" strokeWidth={1.3} aria-hidden="true" />
      </div>
      <p className="mt-5 text-[11px] font-medium tracking-[0.16em] text-quiet">ERROR 404 · PAGE NOT FOUND</p>
      <h1 className="mt-2 text-[30px] leading-[1.25] font-[430] tracking-[-0.015em] text-ink md:text-[38px] md:leading-[1.2]">这一页没有找到</h1>
      <p className="mx-auto mt-3 max-w-[44ch] text-[13px] leading-6 text-muted text-pretty">
        你访问的地址可能写错了、页面已经搬家，或者对应的内容已被删除。相框里的照片不会因此丢失，可以回到首页或图库继续浏览。
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
        <Link to="/" className="inline-flex h-11 items-center gap-1.5 rounded-full bg-primary px-5 text-[13px] font-medium text-black transition-colors hover:bg-primary-deep">
          <ArrowLeft className="size-4" aria-hidden="true" />
          回到首页
        </Link>
        <Link to="/gallery" className="inline-flex h-11 items-center gap-1.5 rounded-full bg-chip px-5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong">
          <ImageIcon className="size-4" aria-hidden="true" />
          打开图库
        </Link>
      </div>
      <p className="mt-6 text-[11px] leading-4 text-quiet">
        如果你是从应用内的链接来到这里，请告诉我们具体页面；外部链接可能来自旧版本。
      </p>
    </div>
  )
}
