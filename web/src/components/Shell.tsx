import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  Album,
  Bot,
  Frame,
  House,
  Images,
  LogOut,
  Menu,
  MoreHorizontal,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  QrCode,
  Settings,
  Shield,
  Sparkles,
  UserRound,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cx } from '../lib/format'
import { useAuth } from '../context/AuthContext'
import { Avatar, Badge, IconButton, Modal, QuotaMeter } from './ui'
import { Logo } from './Logo'

interface NavItem {
  to: string
  label: string
  icon: LucideIcon
  end?: boolean
  adminOnly?: boolean
}

const workspaceNav: NavItem[] = [
  { to: '/', label: '首页', icon: House, end: true },
  { to: '/gallery', label: '图库', icon: Images },
  { to: '/albums', label: '相册', icon: Album },
  { to: '/studio', label: '创作台', icon: Palette },
  { to: '/devices', label: '设备', icon: Frame },
  { to: '/ai', label: 'AI 助手', icon: Sparkles },
]

function NavRow({ item, onNavigate }: { item: NavItem; onNavigate?: () => void }) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      className={({ isActive }) =>
        cx(
          'group flex h-11 items-center gap-3 rounded-full px-3 text-[14px] transition-colors duration-200',
          isActive ? 'bg-chip font-medium text-ink' : 'text-muted hover:bg-chip/60 hover:text-ink',
        )
      }
    >
      {({ isActive }) => (
        <>
          <item.icon className={cx('size-[18px] shrink-0 transition-colors', isActive ? 'text-ink' : 'text-icon group-hover:text-ink')} strokeWidth={1.8} aria-hidden="true" />
          <span className="truncate">{item.label}</span>
          {item.to === '/ai' ? <span className="ml-auto rounded-full bg-primary/50 px-2 py-0.5 text-[10px] font-medium text-[#0c3c60]">Beta</span> : null}
        </>
      )}
    </NavLink>
  )
}

function RailContent({ onNavigate, onCollapse }: { onNavigate?: () => void; onCollapse?: () => void }) {
  const { user, quota } = useAuth()
  const isAdmin = user?.role === 'super_admin'
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 px-2">
        <Logo to="/" />
        {onCollapse ? (
          <IconButton label="收起侧栏" onClick={onCollapse} className="text-quiet">
            <PanelLeftClose className="size-5" aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>

      <div className="mt-5 px-1">
        <Link
          to="/gallery?upload=1"
          onClick={onNavigate}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary px-5 text-[14px] font-medium text-black shadow-[0_2px_10px_-3px_rgba(57,147,214,0.6)] transition-[background-color,transform] duration-200 hover:bg-primary-deep active:scale-[0.985]"
        >
          <Plus className="size-[18px]" strokeWidth={2.2} aria-hidden="true" />
          上传照片
        </Link>
      </div>

      <nav className="scroll-slim mt-6 min-h-0 flex-1 overflow-y-auto px-1" aria-label="主导航">
        <p className="px-3 pb-1.5 text-[11px] font-medium tracking-[0.08em] text-quiet">空间</p>
        <div className="flex flex-col gap-0.5">
          {workspaceNav.map((item) => (
            <NavRow key={item.to} item={item} onNavigate={onNavigate} />
          ))}
        </div>

        {isAdmin ? (
          <>
            <p className="mt-5 px-3 pb-1.5 text-[11px] font-medium tracking-[0.08em] text-quiet">管理</p>
            <NavRow item={{ to: '/admin', label: '管理后台', icon: Shield, adminOnly: true }} onNavigate={onNavigate} />
          </>
        ) : null}

        <p className="mt-5 px-3 pb-1.5 text-[11px] font-medium tracking-[0.08em] text-quiet">设备</p>
        <div className="flex flex-col gap-0.5">
          <NavRow item={{ to: '/pair', label: '配对新相框', icon: QrCode }} onNavigate={onNavigate} />
          <NavRow item={{ to: '/account', label: '账户与设置', icon: Settings }} onNavigate={onNavigate} />
        </div>
      </nav>

      <div className="mt-3 shrink-0 px-1">
        <div className="rounded-[24px] bg-canvas px-4 py-3.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12px] font-medium text-ink">存储空间</span>
            <Link to="/account" onClick={onNavigate} className="rounded-full px-1 text-[12px] text-link hover:underline">
              详情
            </Link>
          </div>
          <QuotaMeter quota={quota} />
        </div>

        <div className="mt-2 flex items-center gap-2 rounded-[24px] py-1.5 pr-1 pl-1.5">
          <Link to="/account" onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-full p-1 transition-colors hover:bg-chip">
            <Avatar name={user?.display_name} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-ink">{user?.display_name || '—'}</span>
              <span className="block truncate text-[11px] text-quiet">{isAdmin ? '超级管理员' : '成员'}</span>
            </span>
          </Link>
          <LogoutButton />
        </div>
      </div>
    </div>
  )
}

function LogoutButton({ compact = false }: { compact?: boolean }) {
  const { logout } = useAuth()
  return (
    <IconButton label="退出登录" onClick={() => void logout()} className={cx('text-quiet hover:text-ink', compact && 'shrink-0')}>
      <LogOut className="size-[18px]" aria-hidden="true" />
    </IconButton>
  )
}

function MobileDock({ onMore }: { onMore: () => void }) {
  const location = useLocation()
  const isActive = (to: string, end?: boolean) => (end ? location.pathname === to : location.pathname === to || location.pathname.startsWith(`${to}/`))
  return (
    <nav
      className="floating-bar fixed bottom-[max(10px,env(safe-area-inset-bottom))] left-1/2 z-40 flex w-[calc(100%-20px)] max-w-[430px] -translate-x-1/2 items-center justify-around rounded-full px-2 py-1.5 md:hidden"
      aria-label="底部导航"
    >
      <DockLink to="/" label="首页" icon={House} active={location.pathname === '/'} />
      <DockLink to="/gallery" label="图库" icon={Images} active={isActive('/gallery')} />
      <Link
        to="/gallery?upload=1"
        aria-label="上传照片"
        className="-mt-7 flex size-[56px] shrink-0 items-center justify-center rounded-full bg-primary text-black shadow-[0_10px_26px_-8px_rgba(57,147,214,0.9)] ring-4 ring-canvas transition-transform active:scale-95"
      >
        <Plus className="size-6" strokeWidth={2.2} aria-hidden="true" />
      </Link>
      <DockLink to="/devices" label="设备" icon={Frame} active={isActive('/devices')} />
      <button
        type="button"
        onClick={onMore}
        aria-label="更多"
        className="flex min-h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-full px-1 text-quiet"
      >
        <span className="flex h-7 w-11 items-center justify-center rounded-full">
          <MoreHorizontal className="size-[20px]" aria-hidden="true" />
        </span>
        <span className="text-[10.5px] leading-3.5">更多</span>
      </button>
    </nav>
  )
}

function DockLink({ to, label, icon: Icon, active }: { to: string; label: string; icon: LucideIcon; active: boolean }) {
  return (
    <Link
      to={to}
      aria-current={active ? 'page' : undefined}
      className={cx('flex min-h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-full px-1', active ? 'text-ink' : 'text-quiet')}
    >
      <span className={cx('flex h-7 w-11 items-center justify-center rounded-full transition-colors', active && 'bg-chip')}>
        <Icon className="size-[19px]" strokeWidth={active ? 2 : 1.8} aria-hidden="true" />
      </span>
      <span className={cx('text-[10.5px] leading-3.5', active && 'font-medium')}>{label}</span>
    </Link>
  )
}

export function Shell() {
  const { user, logout } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const isAdmin = user?.role === 'super_admin'
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('pp.rail.collapsed') === '1'
    } catch {
      return false
    }
  })
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const mainRef = useRef<HTMLElement>(null)

  const setRailCollapsed = useCallback((next: boolean) => {
    setCollapsed(next)
    try {
      window.localStorage.setItem('pp.rail.collapsed', next ? '1' : '0')
    } catch {
      // localStorage may be unavailable in private mode; the in-memory toggle still works.
    }
  }, [])

  useEffect(() => {
    setDrawerOpen(false)
    setMoreOpen(false)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [location.pathname])

  const moreLinks = useMemo(
    () =>
      [
        { to: '/studio', label: 'E6 创作台', desc: '调图、模板与实时预览', icon: Palette },
        { to: '/albums', label: '相册', desc: '整理并关联到相框', icon: Album },
        { to: '/ai', label: 'AI 助手', desc: '聊天、生成与任务', icon: Bot },
        { to: '/pair', label: '配对新相框', desc: '输入配对码或邀请链接', icon: QrCode },
        { to: '/account', label: '账户与设置', desc: '资料、接口与纪念日', icon: UserRound },
        ...(isAdmin ? [{ to: '/admin', label: '管理后台', desc: '用户、集成与运维', icon: Shield }] : []),
      ] as Array<{ to: string; label: string; desc: string; icon: LucideIcon }>,
    [isAdmin],
  )

  return (
    <div className="min-h-dvh bg-canvas">
      {/* Desktop rail (≥1280px) */}
      <aside
        className={cx(
          'fixed inset-y-0 left-0 z-40 hidden w-[288px] flex-col bg-surface px-4 pt-6 pb-4 shadow-[8px_0_40px_-30px_rgba(23,42,58,0.25)] transition-transform duration-300 xl:flex',
          collapsed && '-translate-x-full',
        )}
        aria-label="侧边导航"
      >
        <RailContent onCollapse={() => setRailCollapsed(true)} />
      </aside>

      {/* Tablet drawer (768–1279px) */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-[60] xl:hidden" role="dialog" aria-modal="true" aria-label="导航菜单">
          <button type="button" aria-label="关闭导航" className="dialog-backdrop absolute inset-0" onClick={() => setDrawerOpen(false)} />
          <aside className="relative flex h-full w-[288px] max-w-[86vw] flex-col bg-surface px-4 pt-6 pb-4 shadow-lift animate-fade-up">
            <RailContent onNavigate={() => setDrawerOpen(false)} onCollapse={() => setDrawerOpen(false)} />
          </aside>
        </div>
      ) : null}

      <div className={cx('flex min-h-dvh min-w-0 flex-col transition-[padding] duration-300', !collapsed && 'xl:pl-[288px]')}>
        {/* Top bar */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 bg-canvas/85 px-4 backdrop-blur-xl md:h-16 md:px-8 xl:px-10">
          <div className="flex min-w-0 items-center gap-2">
            {collapsed ? (
              <IconButton label="展开侧栏" onClick={() => setRailCollapsed(false)} className="hidden text-icon xl:inline-flex">
                <PanelLeftOpen className="size-5" aria-hidden="true" />
              </IconButton>
            ) : null}
            <div className="hidden md:block xl:hidden">
              <IconButton label="打开导航菜单" onClick={() => setDrawerOpen(true)} className="text-icon">
                <Menu className="size-5" aria-hidden="true" />
              </IconButton>
            </div>
            <Logo className="md:hidden" />
            <div className="hidden items-center gap-2 md:flex xl:hidden">
              <span className="text-[17px] font-[500] tracking-[-0.02em] text-ink">PhotoPainter</span>
            </div>
            <div className="hidden min-w-0 md:block xl:block">
              {!collapsed ? (
                <p className="hidden text-[13px] text-quiet xl:block">把喜欢的瞬间，留在看得见的相框里。</p>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 md:gap-2">
            <Link
              to="/pair"
              className="hidden h-10 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-link transition-colors hover:bg-[#eaf2fd] sm:inline-flex"
            >
              <QrCode className="size-4" aria-hidden="true" />
              配对新设备
            </Link>
            <Link
              to="/account"
              className="flex h-11 items-center gap-2 rounded-full pr-2 pl-1 transition-colors hover:bg-chip"
              aria-label="账户与设置"
            >
              <Avatar name={user?.display_name} size="sm" />
              <span className="hidden max-w-[120px] truncate text-[13px] font-medium text-ink sm:block">{user?.display_name || '账户'}</span>
              {isAdmin ? <Badge tone="sky" className="hidden sm:inline-flex">管理员</Badge> : null}
            </Link>
          </div>
        </header>

        <main ref={mainRef} className="mx-auto w-full min-w-0 max-w-[1340px] flex-1 px-4 pt-2 pb-32 md:px-8 md:pb-16 xl:px-10">
          <div key={location.pathname} className="animate-fade-up">
            <Outlet />
          </div>
        </main>

        <footer className="hidden px-8 pb-6 text-center text-[12px] text-quiet md:block xl:px-10">
          PhotoPainter · 自托管的六色墨水屏相框 · 你的照片只属于你
        </footer>
      </div>

      <MobileDock onMore={() => setMoreOpen(true)} />

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="更多" description="创作、配对与账户" size="sm">
        <div className="flex flex-col gap-1">
          <div className="mb-3 flex items-center gap-3 rounded-[24px] bg-canvas p-3">
            <Avatar name={user?.display_name} size="md" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[14px] font-medium text-ink">{user?.display_name}</p>
              <p className="truncate text-[12px] text-quiet">{user?.email}</p>
            </div>
            {isAdmin ? <Badge tone="sky">管理员</Badge> : null}
          </div>
          {moreLinks.map((item) => (
            <button
              key={item.to}
              type="button"
              onClick={() => {
                setMoreOpen(false)
                navigate(item.to)
              }}
              className="flex min-h-[56px] items-center gap-3 rounded-[22px] px-3 text-left transition-colors hover:bg-chip"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-chip">
                <item.icon className="size-[18px] text-ink" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[14px] font-medium text-ink">{item.label}</span>
                <span className="block truncate text-[12px] text-quiet">{item.desc}</span>
              </span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setMoreOpen(false)
              void logout()
            }}
            className="mt-2 flex min-h-[52px] items-center justify-center gap-2 rounded-full bg-danger-soft px-4 text-[14px] font-medium text-danger"
          >
            <LogOut className="size-4" aria-hidden="true" />
            退出登录
          </button>
        </div>
      </Modal>
    </div>
  )
}
