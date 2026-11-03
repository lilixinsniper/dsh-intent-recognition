/**
 * Storage edition manager: basic (local JSON file) vs advanced (PostgreSQL).
 *
 * Boot resolution (never throws — the management UI must always come up):
 *
 *   1. explicit basic choice (storage.json {mode:"basic"})  → basic
 *   2. page-saved connection (connection.json)              → advanced
 *   3. bundle-patch databaseUrl reachable                   → advanced
 *   4. otherwise                                            → basic
 *
 * Upgrade path: PUT /connection probes + saves the PostgreSQL target, then
 * upgrade() hot-swaps the active store and (by default) copies every local
 * scenario/intent/model/service into the database, preserving ids and API
 * keys. Downgrade path: POST /storage/mode {mode:"basic"} writes the explicit
 * basic choice and swaps back to the untouched local file; the page-saved
 * connection is kept so re-upgrading is one click.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import pg from 'pg'
import { IntentDb } from './db.ts'
import { HttpError } from './http.ts'
import { FileStore, StoreProxy, type Store } from './store.ts'

const { Pool } = pg

export type StorageMode = 'basic' | 'advanced'

export interface MigrationReport {
  scenarios: number
  intents: number
  models: number
  services: number
  /** Rows already present (or conflicting) in the target database. */
  skipped: number
}

export interface StorageState {
  mode: StorageMode
  connected: boolean
  /** Advanced + connected + pg-backed vector surface. */
  vectorCapable: boolean
  /** Advanced only: where the active PostgreSQL target came from. */
  source: 'page' | 'bundle' | null
  /** Masked postgres:// URL (password ***), advanced only. */
  databaseUrl: string | null
  /** Local JSON data file of the basic edition. */
  filePath: string
  /** True when the user explicitly chose the basic edition. */
  override: boolean
  /** Local data volume (upgrade preview); null when no local data exists. */
  local: { scenarios: number; intents: number; models: number; services: number } | null
  error?: string
}

// ---------------------------------------------------------------------------
// Paths & small file helpers (shared with connection.ts)
// ---------------------------------------------------------------------------

/** Absolute path of the page-saved connection file (per-OS config dir). */
export function configFilePath(): string {
  const fromEnv = process.env.DSH_INTENT_RECOGNITION_CONFIG
  if (fromEnv && fromEnv.trim() !== '') return fromEnv
  const home = homedir()
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME ?? join(home, '.config')
  return join(base, 'dsh-intent-recognition', 'connection.json')
}

/**
 * Sibling of the connection file: real installs keep the canonical names
 * (data.json / storage.json); tests redirect DSH_INTENT_RECOGNITION_CONFIG to
 * a custom path and get stem-scoped siblings so suites never share state.
 */
function siblingPath(name: string): string {
  const conn = configFilePath()
  const dir = dirname(conn)
  const base = basename(conn)
  if (base === 'connection.json') return join(dir, name)
  return join(dir, `${base.replace(/\.json$/i, '')}.${name}`)
}

/** Basic-edition JSON data file. */
export function dataFilePath(): string {
  return siblingPath('data.json')
}

/** Explicit edition choice file (currently only ever {mode:"basic"}). */
export function modeFilePath(): string {
  return siblingPath('storage.json')
}

export function readSavedConnection(filePath: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { databaseUrl?: unknown }
    return typeof raw.databaseUrl === 'string' && raw.databaseUrl.trim() !== '' ? raw.databaseUrl.trim() : null
  } catch {
    return null
  }
}

export function writeSavedConnection(filePath: string, databaseUrl: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ databaseUrl }, null, 2) + '\n', { mode: 0o600 })
}

export function clearSavedConnection(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch {
    /* best effort */
  }
}

function readModeOverride(): 'basic' | null {
  try {
    const raw = JSON.parse(readFileSync(modeFilePath(), 'utf8')) as { mode?: unknown }
    return raw.mode === 'basic' ? 'basic' : null
  } catch {
    return null
  }
}

function writeModeOverride(): void {
  const p = modeFilePath()
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify({ mode: 'basic' }, null, 2) + '\n', { mode: 0o600 })
}

function clearModeOverride(): void {
  try {
    if (existsSync(modeFilePath())) unlinkSync(modeFilePath())
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL probing / error wording (shared with connection.ts)
// ---------------------------------------------------------------------------

export function friendlyPgError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('ECONNREFUSED')) return `无法连接 PostgreSQL（连接被拒绝）——请确认服务已启动且地址端口正确：${msg}`
  if (msg.includes('ETIMEDOUT') || msg.includes('timeout')) return `连接 PostgreSQL 超时：${msg}`
  if (msg.includes('password authentication failed')) return `PostgreSQL 账号或密码错误：${msg}`
  if (msg.includes('does not exist')) return `数据库不存在（可先用 createdb 创建）：${msg}`
  return msg
}

/** Probe a candidate URL: connectivity + pgvector availability. Throws HttpError(400) on failure. */
export async function probeUrl(url: string): Promise<{ ok: true; latency_ms: number; pgvector: boolean }> {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 8000 })
  const t0 = Date.now()
  try {
    await pool.query('SELECT 1')
    const r = await pool.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return { ok: true, latency_ms: Date.now() - t0, pgvector: (r.rowCount ?? 0) > 0 }
  } catch (err) {
    throw new HttpError(400, friendlyPgError(err))
  } finally {
    await pool.end().catch(() => {})
  }
}

/** Mask the password of a postgres:// URL for display. */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.password !== '') u.password = '***'
    return u.toString()
  } catch {
    return url.replace(/(postgres(?:ql)?:\/\/[^:/?#]*:)[^@]*@/i, '$1***@')
  }
}

// ---------------------------------------------------------------------------
// Migration: basic (JSON) → advanced (PostgreSQL), ids preserved
// ---------------------------------------------------------------------------

async function copySnapshotToPg(db: IntentDb, snap: ReturnType<FileStore['snapshot']>): Promise<MigrationReport> {
  const report: MigrationReport = { scenarios: 0, intents: 0, models: 0, services: 0, skipped: 0 }
  const ins = async (sql: string, params: unknown[], counter: keyof MigrationReport): Promise<void> => {
    try {
      const r = await db.pool.query(sql, params)
      if ((r.rowCount ?? 0) > 0) (report[counter] as number)++
      else report.skipped++
    } catch {
      report.skipped++
    }
  }
  for (const s of snap.scenarios) {
    await ins(
      `INSERT INTO ir_scenarios (id, name, description, rule_config, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
      [s.id, s.name, s.description, JSON.stringify(s.rule_config ?? {}), s.created_at, s.updated_at],
      'scenarios',
    )
  }
  for (const i of snap.intents) {
    await ins(
      `INSERT INTO ir_intents (id, scenario_id, name, code, description, examples, keywords, blacklist, whitelist, route, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING`,
      [
        i.id, i.scenario_id, i.name, i.code, i.description,
        i.examples ?? [], i.keywords ?? [], i.blacklist ?? [], i.whitelist ?? [],
        JSON.stringify(i.route ?? { type: 'none', target: '' }), i.created_at, i.updated_at,
      ],
      'intents',
    )
  }
  for (const m of snap.models) {
    await ins(
      `INSERT INTO ir_models (id, kind, name, base_url, api_key, model, api_style, extra, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
      [m.id, m.kind, m.name, m.base_url, m.api_key, m.model, m.api_style, JSON.stringify(m.extra ?? {}), m.created_at, m.updated_at],
      'models',
    )
  }
  for (const s of snap.services) {
    await ins(
      `INSERT INTO ir_services (id, name, description, scenario_id, layers, models, status, route_mode, api_key, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
      [
        s.id, s.name, s.description, s.scenario_id,
        JSON.stringify(s.layers), JSON.stringify(s.models), s.status, s.route_mode, s.api_key,
        s.created_at, s.updated_at,
      ],
      'services',
    )
  }
  return report
}

// ---------------------------------------------------------------------------
// StorageManager
// ---------------------------------------------------------------------------

export interface StorageOptions {
  bundleUrl: string
  embeddingDim: number
  autoMigrate: boolean
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

export class StorageManager {
  private fileStore: FileStore | null = null
  private pgDb: IntentDb | null = null
  private active: Store | null = null
  private pgUrl: string | null = null
  private pgSource: 'page' | 'bundle' = 'bundle'
  private pgError: string | undefined

  /** Stable face handed to routes/engine/tools; the delegate swaps live. */
  readonly proxy: StoreProxy = new StoreProxy(() => {
    if (!this.active) throw new Error('dsh-intent-recognition storage used before init()')
    return this.active
  })

  mode: StorageMode = 'basic'

  constructor(private readonly opts: StorageOptions) {}

  get pg(): IntentDb | null {
    return this.pgDb
  }

  /** Synchronous live snapshot (raw URL included — server-side only). */
  snapshot(): {
    mode: StorageMode
    connected: boolean
    source: 'page' | 'bundle' | null
    databaseUrlRaw: string | null
    error?: string
  } {
    return {
      mode: this.mode,
      connected: this.active?.connected ?? false,
      source: this.mode === 'advanced' ? this.pgSource : null,
      databaseUrlRaw: this.pgUrl,
      ...(this.pgError !== undefined ? { error: this.pgError } : {}),
    }
  }

  /** Record a non-fatal advanced-edition warning (e.g. pgvector missing). */
  noteWarning(message: string): void {
    if (this.pgError === undefined) this.pgError = message
  }

  /** The database named was just dropped through the maintenance API. */
  handleDatabaseDropped(database: string): void {
    if (this.mode !== 'advanced' || this.pgUrl === null || !this.pgDb) return
    try {
      const current = decodeURIComponent(new URL(this.pgUrl).pathname.replace(/^\//, ''))
      if (current !== database) return
    } catch {
      return
    }
    this.pgDb.connected = false
    this.pgError = `当前使用的数据库 ${database} 已被删除，请重新配置连接或切回基础版`
  }

  private async ensureFileStore(): Promise<FileStore> {
    if (!this.fileStore) this.fileStore = await FileStore.open(dataFilePath())
    return this.fileStore
  }

  private async activateBasic(): Promise<void> {
    const store = await this.ensureFileStore()
    const prev = this.pgDb
    this.pgDb = null
    this.pgUrl = null
    this.pgError = undefined
    this.active = store
    this.mode = 'basic'
    if (prev) await prev.close().catch(() => {})
    this.opts.logger.info('dsh-intent-recognition: basic edition (local file storage at %s)', dataFilePath())
  }

  /** Activate PostgreSQL; connectivity/schema problems are recorded, not thrown. */
  private async activateAdvanced(url: string, source: 'page' | 'bundle'): Promise<void> {
    const next = new IntentDb({ databaseUrl: url, embeddingDim: this.opts.embeddingDim, autoMigrate: this.opts.autoMigrate })
    let error: string | undefined
    try {
      await next.pool.query('SELECT 1')
      next.connected = true
    } catch (err) {
      next.connected = false
      error = friendlyPgError(err)
    }
    if (next.connected && this.opts.autoMigrate) {
      try {
        await next.migrate()
      } catch (err) {
        error = `数据库已连接，但自动建表/迁移失败：${friendlyPgError(err)}`
      }
    }
    const prev = this.pgDb
    this.pgDb = next
    this.pgUrl = url
    this.pgSource = source
    this.pgError = error
    this.active = next
    this.mode = 'advanced'
    if (prev) await prev.close().catch(() => {})
    if (error) {
      this.opts.logger.warn('dsh-intent-recognition: advanced edition degraded (%s)', error)
    } else {
      this.opts.logger.info('dsh-intent-recognition: advanced edition (PostgreSQL %s)', maskUrl(url))
    }
  }

  /** Resolve the edition per the boot order documented above. Never throws. */
  async init(): Promise<void> {
    const filePath = configFilePath()
    if (readModeOverride() === 'basic') {
      await this.activateBasic()
      return
    }
    const saved = readSavedConnection(filePath)
    if (saved !== null) {
      await this.activateAdvanced(saved, 'page')
      return
    }
    try {
      await probeUrl(this.opts.bundleUrl)
      await this.activateAdvanced(this.opts.bundleUrl, 'bundle')
    } catch {
      await this.activateBasic()
      this.opts.logger.info('dsh-intent-recognition: no PostgreSQL configured — running in basic edition; configure one in the 数据库 tab to unlock vector retrieval')
    }
  }

  /**
   * Switch to PostgreSQL (probe + schema + optional local-data copy).
   * Throws on connection failure; the current edition stays untouched.
   */
  async upgrade(url: string, migrateData: boolean): Promise<MigrationReport | null> {
    const next = new IntentDb({ databaseUrl: url, embeddingDim: this.opts.embeddingDim, autoMigrate: false })
    try {
      await next.pool.query('SELECT 1')
    } catch (err) {
      await next.close().catch(() => {})
      throw new HttpError(400, friendlyPgError(err))
    }
    next.connected = true
    let schemaError: string | undefined
    if (this.opts.autoMigrate) {
      try {
        await next.migrate()
      } catch (err) {
        schemaError = `数据库已连接，但自动建表/迁移失败：${friendlyPgError(err)}`
        this.opts.logger.warn('dsh-intent-recognition: migrate failed after upgrade: %s', schemaError)
      }
    }
    let report: MigrationReport | null = null
    if (migrateData) {
      const local = await this.ensureFileStore()
      const counts = local.counts()
      if (counts.scenarios + counts.intents + counts.models + counts.services > 0) {
        report = await copySnapshotToPg(next, local.snapshot())
        this.opts.logger.info(
          'dsh-intent-recognition: migrated local data to PostgreSQL (scenarios=%d intents=%d models=%d services=%d skipped=%d)',
          report.scenarios, report.intents, report.models, report.services, report.skipped,
        )
      }
    }
    const prev = this.pgDb
    this.pgDb = next
    this.pgUrl = url
    this.pgSource = 'page'
    this.pgError = schemaError
    this.active = next
    this.mode = 'advanced'
    clearModeOverride()
    if (prev) await prev.close().catch(() => {})
    return report
  }

  /**
   * Switch back to the basic edition. The local file was never touched by the
   * advanced edition, so the user sees exactly the data they had before
   * upgrading. The page-saved connection is kept (the explicit basic choice
   * takes precedence at boot) so re-upgrading stays one click away.
   */
  async downgrade(): Promise<void> {
    writeModeOverride()
    await this.activateBasic()
  }

  /** Clear the page-saved connection and re-run auto resolution. */
  async resetToAuto(): Promise<void> {
    clearSavedConnection(configFilePath())
    if (readModeOverride() === 'basic') {
      await this.activateBasic()
      return
    }
    try {
      await probeUrl(this.opts.bundleUrl)
      await this.activateAdvanced(this.opts.bundleUrl, 'bundle')
    } catch {
      await this.activateBasic()
    }
  }

  /** Re-copy local data into the active PostgreSQL database (advanced only). */
  async migrateLocalToPg(): Promise<MigrationReport> {
    if (this.mode !== 'advanced' || !this.pgDb || !this.pgDb.connected) {
      throw new HttpError(400, '仅高级版（PostgreSQL 已连接）可执行迁移；请先在「数据库」页完成配置')
    }
    const local = await this.ensureFileStore()
    const report = await copySnapshotToPg(this.pgDb, local.snapshot())
    return report
  }

  /** Local data volume for the upgrade preview; null when no file exists. */
  private async localCounts(): Promise<StorageState['local']> {
    const store = await this.ensureFileStore()
    const counts = store.counts()
    if (counts.scenarios + counts.intents + counts.models + counts.services === 0 && !existsSync(dataFilePath())) return null
    return counts
  }

  async state(): Promise<StorageState> {
    const connected = this.active?.connected ?? false
    return {
      mode: this.mode,
      connected,
      vectorCapable: this.mode === 'advanced' && connected,
      source: this.mode === 'advanced' ? this.pgSource : null,
      databaseUrl: this.pgUrl !== null ? maskUrl(this.pgUrl) : null,
      filePath: dataFilePath(),
      override: readModeOverride() === 'basic',
      local: await this.localCounts(),
      ...(this.pgError !== undefined ? { error: this.pgError } : {}),
    }
  }

  async close(): Promise<void> {
    await this.pgDb?.close().catch(() => {})
    await this.fileStore?.close().catch(() => {})
  }
}
