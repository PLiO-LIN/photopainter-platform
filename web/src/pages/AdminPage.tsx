import { Link, useSearchParams } from 'react-router-dom'
import { Cpu, Database, LayoutDashboard, LockKeyhole, PlugZap, ScrollText, Settings2, ShieldCheck, Users } from 'lucide-react'
import { PageHeader, Tabs } from '../components/ui'
import { AdminOverview } from '../components/admin/AdminOverview'
import { AdminUsers } from '../components/admin/AdminUsers'
import { AdminAudit } from '../components/admin/AdminAudit'
import { AdminIntegrations } from '../components/admin/AdminIntegrations'
import { AdminFirmware } from '../components/admin/AdminFirmware'
import { AdminContent } from '../components/admin/AdminContent'
import { AdminSettings } from '../components/admin/AdminSettings'
import { useAuth } from '../context/AuthContext'
import { useDocumentTitle } from '../lib/hooks'

type AdminTab = 'overview' | 'users' | 'audit' | 'integrations' | 'firmware' | 'content' | 'settings'

const TABS: Array<{ id: AdminTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: '总览', icon: LayoutDashboard },
  { id: 'users', label: '用户与邀请', icon: Users },
  { id: 'audit', label: '告警与审计', icon: ScrollText },
  { id: 'integrations', label: 'AI 集成', icon: PlugZap },
  { id: 'firmware', label: '固件 OTA', icon: Cpu },
  { id: 'content', label: '素材与存储', icon: Database },
  { id: 'settings', label: '系统设置', icon: Settings2 },
]

export default function AdminPage() {
  useDocumentTitle('管理后台')
  const { user } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const raw = searchParams.get('tab') || 'overview'
  const tab: AdminTab = TABS.some((t) => t.id === raw) ? (raw as AdminTab) : 'overview'
  const setTab = (next: AdminTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'overview') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  if (!user) return null
  if (user.role !== 'super_admin') {
    return (
      <div className="mx-auto flex max-w-[640px] flex-col items-center rounded-card-lg bg-surface px-6 py-12 text-center shadow-soft">
        <span className="flex size-16 items-center justify-center rounded-full bg-warn-soft text-warn">
          <LockKeyhole className="size-7" strokeWidth={1.5} aria-hidden="true" />
        </span>
        <h1 className="mt-4 text-[22px] leading-8 font-[430] text-ink">需要超级管理员权限</h1>
        <p className="mx-auto mt-2 max-w-[46ch] text-[13px] leading-6 text-muted">
          管理后台只对拥有 <span className="font-mono text-[12px]">super_admin</span> 角色的账号开放。当前登录账号是普通用户；即使能打开这个网址，管理接口也会拒绝请求（403）。
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Link to="/" className="inline-flex h-10 items-center rounded-full bg-primary px-5 text-[13px] font-medium text-black transition-colors hover:bg-primary-deep">
            返回首页
          </Link>
          <Link to="/account" className="inline-flex h-10 items-center rounded-full bg-chip px-5 text-[13px] font-medium text-ink transition-colors hover:bg-chip-strong">
            账户与设置
          </Link>
        </div>
        <p className="mt-4 text-[11px] text-quiet">如果你认为这是配置错误，请联系平台管理员调整你的账号角色。</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5 md:gap-6">
      <PageHeader
        eyebrow="ADMIN CONSOLE"
        title="管理后台"
        subtitle="平台级运营与治理：用户与邀请码、设备告警与审计日志、AI 服务集成、固件 OTA 与灰度、公共素材与存储后端，以及系统默认设置。所有写操作都需要超级管理员会话并写入审计日志。"
        icon={ShieldCheck}
      />
      <div className="scroll-slim -mx-1 overflow-x-auto px-1 pb-1">
        <Tabs items={TABS} value={tab} onChange={setTab} ariaLabel="管理后台分区" className="min-w-max" />
      </div>
      {tab === 'overview' ? <AdminOverview onNavigate={(next) => setTab(next)} /> : null}
      {tab === 'users' ? <AdminUsers /> : null}
      {tab === 'audit' ? <AdminAudit /> : null}
      {tab === 'integrations' ? <AdminIntegrations /> : null}
      {tab === 'firmware' ? <AdminFirmware /> : null}
      {tab === 'content' ? <AdminContent /> : null}
      {tab === 'settings' ? <AdminSettings /> : null}
    </div>
  )
}
