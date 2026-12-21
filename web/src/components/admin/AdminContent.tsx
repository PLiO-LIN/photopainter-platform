import { useMemo, useState, type FormEvent } from 'react'
import { Ban, CheckCircle2, Database, FolderOpen, HardDrive, Image as ImageIcon, Plus, RefreshCw, ShieldCheck, Trash2, UploadCloud } from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, Modal, SectionHeader, Select, ToggleRow } from '../ui'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { fmtBytes, fmtDateTime } from '../../lib/format'
import { useAsync } from '../../lib/hooks'

interface Material {
  id: string
  name: string
  kind: string
  object_id: string | null
  source_url: string | null
  license: string
  attribution: string
  enabled: boolean
  metadata: Record<string, unknown>
  created_at: string
  updated_at: string
}
interface StorageBackend {
  id: string
  name: string
  kind: string
  config: Record<string, unknown>
  is_active: boolean
  has_secret: boolean
  active_bytes: number
  object_count: number
  created_at: string
  updated_at: string
}

const MATERIAL_KINDS: Array<{ value: string; label: string }> = [
  { value: 'image', label: 'image · 图片素材' },
  { value: 'template', label: 'template · 模板' },
  { value: 'font', label: 'font · 字体' },
  { value: 'quote', label: 'quote · 语录' },
  { value: 'texture', label: 'texture · 纹理' },
  { value: 'other', label: 'other · 其他' },
]
const MATERIAL_KIND_LABEL: Record<string, string> = Object.fromEntries(MATERIAL_KINDS.map((k) => [k.value, k.label.split(' · ')[1]]))

export function AdminContent() {
  const toast = useToast()
  const confirm = useConfirm()

  // public materials
  const materialsQ = useAsync((signal) => api.get<{ items: Material[] }>('/admin/public-materials', { signal }), 'admin-materials')
  const materials = useMemo(() => materialsQ.data?.items ?? [], [materialsQ.data])
  const [mOpen, setMOpen] = useState(false)
  const [mName, setMName] = useState('')
  const [mKind, setMKind] = useState('image')
  const [mUrl, setMUrl] = useState('')
  const [mLicense, setMLicense] = useState('')
  const [mAttr, setMAttr] = useState('')
  const [mEnabled, setMEnabled] = useState(true)
  const [mSaving, setMSaving] = useState(false)
  const [mError, setMError] = useState<string | null>(null)
  const [mBusy, setMBusy] = useState<string | null>(null)

  function openMaterial() {
    setMName('')
    setMKind('image')
    setMUrl('')
    setMLicense('')
    setMAttr('')
    setMEnabled(true)
    setMError(null)
    setMOpen(true)
  }

  async function createMaterial(e: FormEvent) {
    e.preventDefault()
    if (mSaving) return
    if (!mName.trim()) {
      setMError('请填写素材名称。')
      return
    }
    const url = mUrl.trim()
    if (url && !/^https?:\/\//i.test(url)) {
      setMError('来源地址必须以 http:// 或 https:// 开头；没有来源可以留空。')
      return
    }
    setMSaving(true)
    setMError(null)
    try {
      await api.post<Material>('/admin/public-materials', {
        name: mName.trim(),
        kind: mKind,
        source_url: url || null,
        license: mLicense.trim(),
        attribution: mAttr.trim(),
        enabled: mEnabled,
        metadata: {},
      })
      toast.success('公共素材已添加', '来源、许可与署名信息会随素材一起记录。')
      setMOpen(false)
      materialsQ.reload()
    } catch (err) {
      setMError(errorMessage(err))
    } finally {
      setMSaving(false)
    }
  }

  async function disableMaterial(m: Material) {
    if (mBusy) return
    const ok = await confirm({
      title: `停用公共素材「${m.name}」？`,
      message: '素材会从可用列表中下架，但记录仍保留用于审计与署名追溯（这是软删除，没有硬删除接口）。',
      confirmLabel: '停用素材',
      tone: 'danger',
    })
    if (!ok) return
    setMBusy(m.id)
    try {
      await api.delete(`/admin/public-materials/${m.id}`)
      toast.success('素材已停用')
      materialsQ.reload()
    } catch (err) {
      toast.error('停用失败', errorMessage(err))
    } finally {
      setMBusy(null)
    }
  }

  // storage
  const storageQ = useAsync((signal) => api.get<{ items: StorageBackend[] }>('/admin/storage-backends', { signal }), 'admin-storage')
  const backends = useMemo(() => storageQ.data?.items ?? [], [storageQ.data])
  const [bOpen, setBOpen] = useState(false)
  const [bName, setBName] = useState('')
  const [bKind, setBKind] = useState<'local' | 'cos'>('local')
  const [bRoot, setBRoot] = useState('')
  const [bBucket, setBBucket] = useState('')
  const [bRegion, setBRegion] = useState('')
  const [bSecretId, setBSecretId] = useState('')
  const [bSecretKey, setBSecretKey] = useState('')
  const [bActive, setBActive] = useState(false)
  const [bSaving, setBSaving] = useState(false)
  const [bError, setBError] = useState<string | null>(null)
  const [bBusy, setBBusy] = useState<string | null>(null)
  const [bResults, setBResults] = useState<Record<string, { ok: boolean; message: string }>>({})

  function openBackend() {
    setBName('')
    setBKind('local')
    setBRoot('')
    setBBucket('')
    setBRegion('')
    setBSecretId('')
    setBSecretKey('')
    setBActive(false)
    setBError(null)
    setBOpen(true)
  }

  async function createBackend(e: FormEvent) {
    e.preventDefault()
    if (bSaving) return
    if (!bName.trim()) {
      setBError('请填写存储后端名称。')
      return
    }
    let config: Record<string, string> = {}
    let secret: Record<string, string> | undefined
    if (bKind === 'local') {
      if (bRoot.trim()) config = { root: bRoot.trim() }
    } else {
      if (!bBucket.trim() || !bRegion.trim()) {
        setBError('COS 存储需要填写 Bucket 与 Region。')
        return
      }
      if (!bSecretId.trim() || !bSecretKey.trim()) {
        setBError('COS 存储需要填写 SecretId 与 SecretKey（密钥加密保存，之后不再显示）。')
        return
      }
      config = { bucket: bBucket.trim(), region: bRegion.trim() }
      secret = { secret_id: bSecretId.trim(), secret_key: bSecretKey.trim() }
    }
    setBSaving(true)
    setBError(null)
    try {
      await api.post<StorageBackend>('/admin/storage-backends', {
        name: bName.trim(),
        kind: bKind,
        config,
        ...(secret ? { secret } : {}),
        is_active: bActive,
      })
      toast.success('存储后端已添加', bActive ? '已切换为当前活跃后端；新上传的媒体会写入它。' : '新后端已保存但未启用；可稍后点「设为当前」。')
      setBOpen(false)
      storageQ.reload()
    } catch (err) {
      setBError(errorMessage(err))
    } finally {
      setBSaving(false)
    }
  }

  async function activateBackend(b: StorageBackend) {
    if (bBusy) return
    if (b.kind === 'cos' && !b.has_secret) {
      toast.error('无法启用', '这个 COS 后端没有保存密钥，无法用于读写。')
      return
    }
    const ok = await confirm({
      title: `将「${b.name}」设为当前存储？`,
      message: '只影响之后的新上传与读取路由；已有对象仍留在原后端，需要该后端保持可用才能读取历史媒体。请确认新后端的读写探测已通过。',
      confirmLabel: '设为当前后端',
    })
    if (!ok) return
    setBBusy(b.id)
    try {
      await api.patch<StorageBackend>(`/admin/storage-backends/${b.id}`, { is_active: true })
      toast.success('已切换当前存储后端', `之后的新对象会写入「${b.name}」。`)
      storageQ.reload()
    } catch (err) {
      toast.error('切换失败', errorMessage(err))
    } finally {
      setBBusy(null)
    }
  }

  async function testBackend(b: StorageBackend) {
    if (bBusy) return
    setBBusy(b.id)
    try {
      const res = await api.post<{ ok: boolean; kind: string; message: string }>(`/admin/storage-backends/${b.id}/test`)
      setBResults((prev) => ({ ...prev, [b.id]: { ok: !!res.ok, message: res.message || (res.ok ? '读写探测成功' : '读写探测失败') } }))
      toast[res.ok ? 'success' : 'error']('存储探测' + (res.ok ? '成功' : '失败'), res.message || undefined)
    } catch (err) {
      const msg = errorMessage(err)
      setBResults((prev) => ({ ...prev, [b.id]: { ok: false, message: msg } }))
      toast.error('存储探测失败', msg)
    } finally {
      setBBusy(null)
    }
  }

  function refresh() {
    materialsQ.reload()
    storageQ.reload()
  }

  return (
    <div className="flex flex-col gap-4">
      {/* public materials */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <ImageIcon className="size-4.5 text-icon" aria-hidden="true" />
              公共素材
            </span>
          }
          subtitle="平台提供的公共图片、模板、字体、语录与纹理素材及其来源、许可与署名。停用是软删除：记录保留用于审计与署名追溯，不会从数据库彻底删除。"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={refresh} loading={(materialsQ.loading || storageQ.loading) && !!(materialsQ.data || storageQ.data)}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
              <Button variant="primary" size="sm" onClick={openMaterial}>
                <Plus className="size-4" aria-hidden="true" />
                添加素材
              </Button>
            </div>
          }
        />
        {materialsQ.loading && !materialsQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            <div className="skeleton h-16 rounded-[20px]" />
            <div className="skeleton h-16 rounded-[20px]" />
          </div>
        ) : materialsQ.error && !materialsQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={materialsQ.error} onRetry={materialsQ.reload} title="公共素材没有加载出来" />
          </div>
        ) : materials.length === 0 ? (
          <p className="mt-4 rounded-[20px] bg-canvas px-4 py-6 text-center text-[13px] text-muted">还没有公共素材。添加素材时请如实填写来源、许可与署名；来源地址会经过 SSRF 安全校验。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            {materials.map((m) => (
              <div key={m.id} className={`flex flex-wrap items-start gap-3 rounded-[20px] bg-canvas px-3.5 py-3 ${m.enabled ? '' : 'opacity-70'}`}>
                <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                  <FolderOpen className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-[200px] flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                    {m.name}
                    <Badge tone="sky">{MATERIAL_KIND_LABEL[m.kind] || m.kind}</Badge>
                    {m.enabled ? <Badge tone="success" dot>启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                  </p>
                  {m.source_url ? (
                    <p className="mt-1 text-[11px] leading-4 break-all">
                      <span className="text-quiet">来源：</span>
                      <a href={m.source_url} target="_blank" rel="noreferrer noopener" className="text-link hover:underline">
                        {m.source_url}
                      </a>
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-quiet">未登记来源地址</p>
                  )}
                  <p className="mt-1 text-[11px] leading-4 text-muted">
                    许可：{m.license || '未填写'} · 署名：{m.attribution || '未填写'}
                    {m.object_id ? ` · 对象 ${m.object_id.slice(0, 10)}…` : ''}
                  </p>
                  <p className="mt-0.5 text-[11px] text-quiet">
                    创建于 {fmtDateTime(m.created_at)} · 更新于 {fmtDateTime(m.updated_at)}
                  </p>
                </div>
                {m.enabled ? (
                  <Button variant="ghost" size="sm" onClick={() => void disableMaterial(m)} loading={mBusy === m.id}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    停用
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
        {materialsQ.error && materialsQ.data ? <p className="mt-2 text-[12px] text-warn">刷新素材失败：{errorMessage(materialsQ.error)}</p> : null}
      </section>

      {/* storage backends */}
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <Database className="size-4.5 text-icon" aria-hidden="true" />
              存储后端
            </span>
          }
          subtitle="管理媒体对象的存储位置：本地磁盘或腾讯云 COS。同一时刻只有一个活跃后端；新上传写入活跃后端，历史对象仍从对象记录所关联的后端读取。切换前请先做读写探测。"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={storageQ.reload} loading={storageQ.loading && !!storageQ.data}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
              <Button variant="primary" size="sm" onClick={openBackend}>
                <Plus className="size-4" aria-hidden="true" />
                添加存储后端
              </Button>
            </div>
          }
        />
        {storageQ.loading && !storageQ.data ? (
          <div className="mt-4 flex flex-col gap-2">
            <div className="skeleton h-20 rounded-[20px]" />
            <div className="skeleton h-20 rounded-[20px]" />
          </div>
        ) : storageQ.error && !storageQ.data ? (
          <div className="mt-4">
            <ErrorState compact error={storageQ.error} onRetry={storageQ.reload} title="存储后端没有加载出来" />
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {backends.map((b) => {
              const res = bResults[b.id]
              const maskedConfig = Object.entries(b.config || {}).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
              return (
                <div key={b.id} className="rounded-[22px] bg-canvas px-3.5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                      {b.kind === 'cos' ? <UploadCloud className="size-4" aria-hidden="true" /> : <HardDrive className="size-4" aria-hidden="true" />}
                    </span>
                    <div className="min-w-[200px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        {b.name}
                        <Badge tone={b.kind === 'cos' ? 'sky' : 'neutral'}>{b.kind === 'cos' ? '腾讯云 COS' : '本地磁盘 local'}</Badge>
                        {b.is_active ? <Badge tone="success" dot>当前活跃</Badge> : <Badge tone="neutral">未启用</Badge>}
                        {b.kind === 'cos' ? b.has_secret ? <Badge tone="info">已保存密钥</Badge> : <Badge tone="warn">缺少密钥</Badge> : null}
                      </p>
                      <p className="mt-1 text-[11px] leading-4 break-all text-muted">
                        配置：{maskedConfig.length > 0 ? maskedConfig.map(([k, v]) => `${k}=${String(v)}`).join(' · ') : '默认配置（由服务端决定根目录）'}
                      </p>
                      <p className="mt-0.5 text-[11px] text-quiet">
                        对象 {b.object_count} 个 · 已用 {fmtBytes(b.active_bytes)} · 创建于 {fmtDateTime(b.created_at)}
                      </p>
                      {res ? (
                        <p className={`mt-2 rounded-[14px] px-3 py-2 text-[11px] leading-4 ${res.ok ? 'bg-success-soft text-success' : 'bg-danger-soft text-danger'}`}>
                          {res.ok ? <CheckCircle2 className="mr-1 inline size-3.5" aria-hidden="true" /> : <Ban className="mr-1 inline size-3.5" aria-hidden="true" />}
                          {res.message}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => void testBackend(b)} loading={bBusy === b.id}>
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                        读写探测
                      </Button>
                      {!b.is_active ? (
                        <Button variant="primary" size="sm" onClick={() => void activateBackend(b)} disabled={bBusy !== null}>
                          设为当前
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {storageQ.error && storageQ.data ? <p className="mt-2 text-[12px] text-warn">刷新存储后端失败：{errorMessage(storageQ.error)}</p> : null}
        <InlineNotice tone="info" className="mt-4" title="切换存储前请注意">
          请先对目标后端执行「读写探测」。COS 需要提供 Bucket、Region 与一对有读写权限的 SecretId / SecretKey；密钥加密保存，接口只返回掩码，不会回显明文。不要在没有验证历史对象可读性的情况下随意停用原后端。存储后端没有硬删除接口；本页只支持新增、读写探测与切换活跃后端。
        </InlineNotice>
      </section>

      {/* material modal */}
      <Modal
        open={mOpen}
        onClose={() => setMOpen(false)}
        title="添加公共素材"
        description="登记素材的名称、类型、来源、许可与署名。平台不会自动下载来源地址的内容；素材实体的上传与授权由内容运营在对应流程中管理。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMOpen(false)} disabled={mSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="material-form" loading={mSaving}>
              添加素材
            </Button>
          </>
        }
      >
        <form id="material-form" onSubmit={createMaterial} className="flex flex-col gap-4">
          {mError ? (
            <InlineNotice tone="danger" title="素材没有添加成功">
              {mError}
            </InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="名称" htmlFor="material-name" required>
              <Input id="material-name" value={mName} onChange={(e) => setMName(e.target.value)} maxLength={120} placeholder="例如：晨雾山景 · 公共图片" autoFocus data-autofocus />
            </Field>
            <Field label="类型" htmlFor="material-kind">
              <Select id="material-kind" value={mKind} onChange={(e) => setMKind(e.target.value)}>
                {MATERIAL_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="来源地址（可选）" htmlFor="material-url" hint="必须为 http(s) 公共地址；内部地址与不安全的 URL 会被服务端拒绝。">
            <Input id="material-url" value={mUrl} onChange={(e) => setMUrl(e.target.value)} placeholder="https://example.com/asset" inputMode="url" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="许可（可选）" htmlFor="material-license" hint="例如 CC0、CC BY 4.0、平台自有。">
              <Input id="material-license" value={mLicense} onChange={(e) => setMLicense(e.target.value)} maxLength={160} placeholder="例如 CC BY 4.0" />
            </Field>
            <Field label="署名（可选）" htmlFor="material-attr" hint="创作者或版权方名称，展示素材时使用。">
              <Input id="material-attr" value={mAttr} onChange={(e) => setMAttr(e.target.value)} maxLength={240} placeholder="例如 摄影：张晨" />
            </Field>
          </div>
          <div className="rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="添加后立即启用" description="关闭则先保存为停用状态，之后本页没有重新启用入口，请谨慎。" checked={mEnabled} onChange={setMEnabled} />
          </div>
        </form>
      </Modal>

      {/* storage modal */}
      <Modal
        open={bOpen}
        onClose={() => setBOpen(false)}
        title="添加存储后端"
        description="本地磁盘用于单机部署；腾讯云 COS 用于对象存储。名称必须唯一。保存后可点「读写探测」验证配置。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setBOpen(false)} disabled={bSaving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="storage-form" loading={bSaving}>
              添加存储后端
            </Button>
          </>
        }
      >
        <form id="storage-form" onSubmit={createBackend} className="flex flex-col gap-4">
          {bError ? (
            <InlineNotice tone="danger" title="存储后端没有添加成功">
              {bError}
            </InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="名称" htmlFor="backend-name" hint="唯一，最多 80 字。" required>
              <Input id="backend-name" value={bName} onChange={(e) => setBName(e.target.value)} maxLength={80} placeholder="例如：本地主存储 / COS 归档" autoFocus data-autofocus />
            </Field>
            <Field label="类型" htmlFor="backend-kind" hint="创建后类型不可更改。">
              <Select id="backend-kind" value={bKind} onChange={(e) => setBKind(e.target.value as 'local' | 'cos')}>
                <option value="local">本地磁盘（local）</option>
                <option value="cos">腾讯云 COS（cos）</option>
              </Select>
            </Field>
          </div>
          {bKind === 'local' ? (
            <Field label="根目录（可选）" htmlFor="backend-root" hint="服务器上用于存放对象文件的绝对路径；留空则沿用当前活跃后端的根目录（首次部署由服务端数据目录决定）。">
              <Input id="backend-root" value={bRoot} onChange={(e) => setBRoot(e.target.value)} placeholder="留空使用默认根目录" className="font-mono text-[12px]" />
            </Field>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Bucket" htmlFor="backend-bucket" hint="COS 存储桶名称，含 APPID 后缀。" required>
                  <Input id="backend-bucket" value={bBucket} onChange={(e) => setBBucket(e.target.value)} placeholder="photopainter-1250000000" />
                </Field>
                <Field label="Region" htmlFor="backend-region" hint="例如 ap-shanghai。" required>
                  <Input id="backend-region" value={bRegion} onChange={(e) => setBRegion(e.target.value)} placeholder="ap-shanghai" />
                </Field>
                <Field label="SecretId" htmlFor="backend-sid" required>
                  <Input id="backend-sid" value={bSecretId} onChange={(e) => setBSecretId(e.target.value)} autoComplete="off" />
                </Field>
                <Field label="SecretKey" htmlFor="backend-skey" hint="加密保存，之后只显示掩码；页面无法回显明文。" required>
                  <Input id="backend-skey" type="password" value={bSecretKey} onChange={(e) => setBSecretKey(e.target.value)} autoComplete="new-password" />
                </Field>
              </div>
              <InlineNotice tone="warn">COS 会真实写入与读取对象。请确认服务端可以访问该存储桶、密钥具备 GetObject / PutObject / DeleteObject 权限，并先在测试环境验证。</InlineNotice>
            </>
          )}
          <div className="rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="添加后设为当前活跃后端" description="开启后，之后的新上传会写入这个后端。切换前建议先完成读写探测；若这是该类型的第一个本地后端，服务端也会自动启用它。" checked={bActive} onChange={setBActive} />
          </div>
        </form>
      </Modal>
    </div>
  )
}
