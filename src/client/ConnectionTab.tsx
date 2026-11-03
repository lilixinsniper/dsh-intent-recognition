/**
 * 数据库 / 存储版本页：
 * - 基础版（本地 JSON 文件）：展示数据文件位置与数据量；下方 PostgreSQL
 *   表单即「升级为高级版」入口，保存时默认把本地数据自动迁移进数据库；
 * - 高级版（PostgreSQL）：页面化连接配置，测试 → 保存 → 热切换，全程无需
 *   重启插件；可一键切回基础版（本地数据保持升级前的状态）。
 */
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { Field, Modal, Toggle } from './components.tsx'

interface ConnectionState {
  configured: boolean
  connected: boolean
  source: 'page' | 'bundle'
  databaseUrl: string
  fields: { host: string; port: number; database: string; user: string; password: string; ssl: boolean }
  error?: string
  filePath: string
}

interface StorageState {
  mode: 'basic' | 'advanced'
  connected: boolean
  vectorCapable: boolean
  source: 'page' | 'bundle' | null
  databaseUrl: string | null
  filePath: string
  override: boolean
  local: { scenarios: number; intents: number; models: number; services: number } | null
  error?: string
}

interface MigrationReport {
  scenarios: number
  intents: number
  models: number
  services: number
  skipped: number
}

interface FormFields {
  host: string
  port: string
  database: string
  user: string
  password: string
  ssl: boolean
}

const emptyForm: FormFields = { host: '127.0.0.1', port: '5432', database: 'dsh_intent', user: 'postgres', password: '', ssl: false }

const SOURCE_LABEL: Record<ConnectionState['source'], string> = {
  page: '页面配置（本文件优先）',
  bundle: '插件补丁 cordis.patch.yml',
}

const migrationText = (m: MigrationReport): string =>
  `已迁移本地数据：场景 ${m.scenarios}、意图 ${m.intents}、模型 ${m.models}、服务 ${m.services}` +
  (m.skipped > 0 ? `（${m.skipped} 条因目标库已存在同名/同码记录而跳过）` : '')

export function ConnectionTab(props: { onChanged: () => void }) {
  const [state, setState] = useState<ConnectionState | null>(null)
  const [storage, setStorage] = useState<StorageState | null>(null)
  const [form, setForm] = useState<FormFields>({ ...emptyForm })
  const [rawMode, setRawMode] = useState(false)
  const [rawUrl, setRawUrl] = useState('')
  const [migrateLocal, setMigrateLocal] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<'' | 'test' | 'save' | 'db'>('')
  const [dropOpen, setDropOpen] = useState(false)
  const [dropConfirm, setDropConfirm] = useState('')

  const basic = storage?.mode === 'basic'
  const localCount = storage?.local
    ? storage.local.scenarios + storage.local.intents + storage.local.models + storage.local.services
    : 0

  const reload = async () => {
    const [s, st] = await Promise.all([
      api.get<ConnectionState>('/connection'),
      api.get<StorageState>('/storage'),
    ])
    setState(s)
    setStorage(st)
    setForm({
      host: s.fields.host,
      port: String(s.fields.port),
      database: s.fields.database,
      user: s.fields.user,
      password: s.fields.password,
      ssl: s.fields.ssl,
    })
    setRawUrl(s.databaseUrl)
  }
  useEffect(() => {
    reload().catch(e => setError(e.message))
  }, [])

  const payload = () =>
    rawMode
      ? { databaseUrl: rawUrl }
      : { host: form.host, port: Number(form.port) || 5432, database: form.database, user: form.user, password: form.password, ssl: form.ssl }

  const run = (kind: 'test' | 'save' | 'db', fn: () => Promise<void>) => {
    setBusy(kind)
    setError('')
    setNotice('')
    fn()
      .catch(e => setError(e.message))
      .finally(() => setBusy(''))
  }

  const doTest = () =>
    run('test', async () => {
      const d = await api.post<{ latency_ms: number; pgvector: boolean }>('/connection/test', payload())
      setNotice(
        d.pgvector
          ? `连接成功（${d.latency_ms}ms），pgvector 扩展可用`
          : `连接成功（${d.latency_ms}ms）；但该实例未安装 pgvector 扩展，层2 向量检索不可用`,
      )
    })

  const doSave = () =>
    run('save', async () => {
      const d = await api.put<{ connection: ConnectionState; migration: MigrationReport | null }>(
        '/connection',
        { ...payload(), migrate: migrateLocal },
      )
      await reload()
      props.onChanged()
      setNotice(
        d.migration
          ? `已保存并切换为高级版（PostgreSQL），即时生效。${migrationText(d.migration)}。请到「向量检索」页重建向量后启用层2。`
          : '已保存并切换到新连接，即时生效（无需重启插件或桌面端）',
      )
    })

  const doReset = () =>
    run('save', async () => {
      await api.del('/connection')
      await reload()
      props.onChanged()
      setNotice('已清除页面配置，回退到自动判定（插件补丁连接串不可用时为基础版）')
    })

  const doDowngrade = () =>
    run('save', async () => {
      await api.post('/storage/mode', { mode: 'basic' })
      await reload()
      props.onChanged()
      setNotice('已切回基础版（本地文件存储）。数据库中的数据仍保留在 PostgreSQL 中，重新保存连接即可回到高级版。')
    })

  const doMigrate = () =>
    run('save', async () => {
      const d = await api.post<{ migration: MigrationReport }>('/storage/migrate')
      await reload()
      setNotice(`迁移完成：${migrationText(d.migration)}`)
    })

  /** 删除确认目标库名（表单模式取表单，连接串模式从 URL 解析）。 */
  const dropTarget = rawMode
    ? (() => { try { return decodeURIComponent(rawUrl.split('?')[0].split('/').pop() ?? '') } catch { return rawUrl.split('?')[0].split('/').pop() ?? '' } })()
    : form.database.trim()

  const doDbCheck = () =>
    run('db', async () => {
      const d = await api.post<{ database: string; exists: boolean }>('/connection/database/check', payload())
      setNotice(d.exists ? `数据库 ${d.database} 存在，可直接「测试并保存」` : `数据库 ${d.database} 不存在，可点击下方「创建数据库」一键创建`)
    })

  const doDbCreate = () =>
    run('db', async () => {
      const d = await api.post<{ database: string; vector: boolean; tables: boolean }>('/connection/database/create', payload())
      await reload()
      setNotice(
        `数据库 ${d.database} 已创建` +
          (d.vector ? '，pgvector 扩展已启用' : '；但 pgvector 扩展安装失败（需实例支持 pgvector，层2 暂不可用）') +
          (d.tables ? '，表结构已初始化完成，可直接「测试并保存」切换使用' : '；表结构初始化失败，保存切换时会自动重试'),
      )
    })

  const doDbDrop = () =>
    run('db', async () => {
      const d = await api.post<{ database: string }>('/connection/database/drop', { ...payload(), confirm: dropConfirm.trim() })
      setDropOpen(false)
      setDropConfirm('')
      await reload()
      props.onChanged()
      setNotice(`数据库 ${d.database} 已删除`)
    })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {error && <div className="ir-error">{error}</div>}
      {notice && <div className="ir-ok">{notice}</div>}

      <div className="ir-card pad">
        <div className="ir-card-title">
          <span>存储版本</span>
          {storage && (
            <span className={`ir-badge ${basic ? 'on' : storage.connected ? 'running' : 'err'}`}>
              {basic ? '● 基础版 · 本地存储' : storage.connected ? '● 高级版 · 已连接' : '● 高级版 · 数据库未连接'}
            </span>
          )}
        </div>
        {storage ? (
          <>
            {basic ? (
              <div className="ir-muted" style={{ marginTop: 8, lineHeight: 1.9 }}>
                所有配置（场景 / 意图 / 模型 / 服务）保存在本机文件，开箱即用、无需数据库。
                <br />
                数据文件：<code>{storage.filePath}</code>
                {storage.local && (
                  <>
                    <br />
                    本地数据量：场景 {storage.local.scenarios} · 意图 {storage.local.intents} · 模型 {storage.local.models} · 服务 {storage.local.services}
                  </>
                )}
                <br />
                基础版不包含层2 向量检索（依赖 pgvector）。在下方填写 PostgreSQL 连接并保存，即可升级为高级版
                {localCount > 0 ? '——本地数据会自动迁移，无需重建' : ''}。
              </div>
            ) : (
              <dl className="ir-kv" style={{ marginTop: 8 }}>
                <dt>配置来源</dt>
                <dd>{state ? SOURCE_LABEL[state.source] : '—'}</dd>
                <dt>连接串</dt>
                <dd>
                  <code>{state?.databaseUrl ?? '—'}</code>
                </dd>
                <dt>配置文件</dt>
                <dd>
                  <code>{state?.filePath ?? '—'}</code>
                </dd>
                {(state?.error || storage.error) && (
                  <>
                    <dt>状态信息</dt>
                    <dd className={storage.connected ? '' : 'ir-error'}>{state?.error ?? storage.error}</dd>
                  </>
                )}
              </dl>
            )}
            {!basic && (
              <div className="ir-toolbar" style={{ marginTop: 10 }}>
                {localCount > 0 && (
                  <button className="ir-btn" disabled={busy !== '' || !storage.connected} onClick={doMigrate}
                    title="把本地文件中的场景/意图/模型/服务复制进当前数据库（已存在的记录自动跳过）">
                    迁移本地数据到此数据库
                  </button>
                )}
                <button className="ir-btn danger" disabled={busy !== ''}
                  onClick={() => {
                    if (confirm('切回基础版（本地文件存储）？\n\n本地数据保持升级前的状态；PostgreSQL 中的数据不会被删除，重新保存连接即可回到高级版。')) doDowngrade()
                  }}>
                  切回基础版
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="ir-muted" style={{ marginTop: 8 }}>
            正在读取存储状态…
          </div>
        )}
      </div>

      <div className="ir-card pad">
        <div className="ir-card-title">
          <span>{basic ? '升级为高级版（PostgreSQL 连接配置）' : '连接配置'}</span>
          <button className="ir-btn" onClick={() => setRawMode(!rawMode)}>
            {rawMode ? '切换为表单填写' : '切换为连接串填写'}
          </button>
        </div>
        <div style={{ marginTop: 12 }}>
          {rawMode ? (
            <Field label="PostgreSQL 连接串" hint="postgres://用户:密码@主机:端口/数据库；密码填 *** 表示沿用当前已保存的密码">
              <input
                className="ir-input"
                style={{ fontFamily: 'monospace' }}
                value={rawUrl}
                onChange={e => setRawUrl(e.target.value)}
                placeholder="postgres://postgres:postgres@127.0.0.1:5432/dsh_intent"
              />
            </Field>
          ) : (
            <>
              <div className="ir-grid2">
                <Field label="主机地址">
                  <input className="ir-input" value={form.host} onChange={e => setForm({ ...form, host: e.target.value })} placeholder="127.0.0.1" />
                </Field>
                <Field label="端口">
                  <input className="ir-input" value={form.port} onChange={e => setForm({ ...form, port: e.target.value })} placeholder="5432" />
                </Field>
                <Field label="数据库名" hint="库不存在时可用下方「数据库维护」一键检查/创建">
                  <input className="ir-input" value={form.database} onChange={e => setForm({ ...form, database: e.target.value })} placeholder="dsh_intent" />
                </Field>
                <Field label="用户名">
                  <input className="ir-input" value={form.user} onChange={e => setForm({ ...form, user: e.target.value })} placeholder="postgres" />
                </Field>
              </div>
              <Field label="密码" hint={form.password === '***' ? '显示 *** 表示已保存，重新输入才会覆盖' : '可留空'}>
                <input className="ir-input" type="password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
              </Field>
              <Toggle checked={form.ssl} onChange={v => setForm({ ...form, ssl: v })} label="使用 SSL 连接（sslmode=require）" />
            </>
          )}
          {basic && localCount > 0 && (
            <div style={{ marginTop: 8 }}>
              <Toggle
                checked={migrateLocal}
                onChange={setMigrateLocal}
                label={`保存后自动迁移本地数据（场景 ${storage?.local?.scenarios ?? 0} · 意图 ${storage?.local?.intents ?? 0} · 模型 ${storage?.local?.models ?? 0} · 服务 ${storage?.local?.services ?? 0}）到 PostgreSQL`}
              />
            </div>
          )}
        </div>
        <div className="ir-toolbar" style={{ marginTop: 12 }}>
          <button className="ir-btn" disabled={busy !== ''} onClick={doTest}>
            {busy === 'test' ? '测试中…' : '测试连接'}
          </button>
          <button className="ir-btn primary" disabled={busy !== ''} onClick={doSave}>
            {busy === 'save' ? '保存中…' : basic ? '测试并保存（升级为高级版）' : '测试并保存'}
          </button>
          {state?.source === 'page' && !basic && (
            <button
              className="ir-btn danger"
              disabled={busy !== ''}
              onClick={() => {
                if (confirm('清除页面保存的数据库配置，回退到自动判定？')) doReset()
              }}
            >
              清除页面配置
            </button>
          )}
        </div>
      </div>

      <div className="ir-card pad">
        <div className="ir-card-title">
          <span>数据库维护</span>
        </div>
        <div className="ir-muted" style={{ margin: '6px 0' }}>
          按上方表单（或连接串）指向的服务器与账号操作数据库：检查库是否存在、一键建库（自动启用 pgvector 并初始化全部表结构）、删除库。即使尚未升级/连接也可用——连上服务器但库不存在时，正是用这里先建库再保存。
        </div>
        <div className="ir-toolbar">
          <button className="ir-btn" disabled={busy !== ''} onClick={doDbCheck}>检查数据库</button>
          <button className="ir-btn primary" disabled={busy !== ''} onClick={doDbCreate}>
            {busy === 'db' ? '执行中…' : '创建数据库'}
          </button>
          <button className="ir-btn danger" disabled={busy !== ''}
            onClick={() => { setDropConfirm(''); setDropOpen(true) }}>
            删除数据库
          </button>
        </div>
      </div>

      {dropOpen && (
        <Modal title="删除数据库（高危操作）" onClose={() => setDropOpen(false)}
          footer={<>
            <button className="ir-btn" onClick={() => setDropOpen(false)}>取消</button>
            <button className="ir-btn danger" disabled={busy !== '' || dropTarget === '' || dropConfirm.trim() !== dropTarget}
              onClick={doDbDrop}>
              {busy === 'db' ? '删除中…' : '确认删除'}
            </button>
          </>}>
          <div className="ir-error" style={{ lineHeight: 1.8 }}>
            <b>请谨慎操作：删除数据库将清空其中全部意图、服务、向量与日志数据，且不可恢复！</b>
            <br />将按上方{rawMode ? '连接串' : '表单'}指向的服务器，删除数据库「<code>{dropTarget || '（未识别）'}</code>」。
            若删除的正是当前正在使用的库，插件会立即断开（基础版本地数据不受影响）。
          </div>
          <Field label={`请输入数据库名「${dropTarget}」以确认删除`}>
            <input className="ir-input" value={dropConfirm} onChange={e => setDropConfirm(e.target.value)}
              placeholder={dropTarget} />
          </Field>
        </Modal>
      )}

      <div className="ir-card pad">
        <div className="ir-card-title">
          <span>使用说明</span>
        </div>
        <div className="ir-muted" style={{ marginTop: 8, lineHeight: 1.9 }}>
          1. 基础版与高级版可以随时切换：升级保存连接即生效，本地数据默认自动迁移；切回基础版不删除数据库中的数据。
          <br />
          2. 高级版数据库需要安装 pgvector 扩展（层2 向量检索依赖）；没有现成实例时可用插件包内的 docker-compose.yml 一键启动。
          <br />
          3. 配置生效优先级：显式切回基础版 &gt; 本页面保存的配置 &gt; cordis.patch.yml 补丁 &gt; 自动判定（不可达即基础版）。保存后即时热切换，无需重启。
          <br />
          4. 修改连接后向量维度不变（仍为本插件初始化时的 embeddingDim）；如需变更维度，请调整补丁中的 embeddingDim 并重建向量。
          <br />
          5. 自动建表始终开启：「创建数据库」会一次性完成建库 + pgvector 扩展 + ir_* 表与索引；手动 createdb 的库在「测试并保存」切换时也会自动补建。
          <br />
          6. 「删除数据库」为高危操作，需输入库名二次确认；系统库（postgres/template*）不允许操作。若删的是当前在用的库，高级版会断开并等待重新配置。
        </div>
      </div>
    </div>
  )
}
