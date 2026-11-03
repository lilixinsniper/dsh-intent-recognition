/**
 * Page-managed PostgreSQL connection (advanced edition).
 *
 * The connection string cannot live in the database itself, so the
 * configuration saved from the web UI is persisted to a per-user JSON file.
 * Resolution priority (see storage.ts for the full edition boot order):
 *
 *   page-saved file  >  cordis.patch.yml `databaseUrl`  >  basic edition
 *
 * The manager never throws at plugin load: when the target is unreachable the
 * plugin still boots (the sidebar panel renders), management routes answer
 * 503, and /health + /connection* + /storage* stay available so the UI can
 * fix the connection, or fall back to the basic edition, without a restart.
 */
import pg, { type Pool as PgPool } from 'pg'
import { HttpError } from './http.ts'
import {
  clearSavedConnection,
  configFilePath,
  friendlyPgError,
  maskUrl,
  probeUrl,
  readSavedConnection,
  writeSavedConnection,
  type MigrationReport,
  type StorageManager,
} from './storage.ts'

const { Pool } = pg

// Re-export kept for existing importers; the canonical home is storage.ts.
export { configFilePath }

export interface ConnectionFields {
  host: string
  port: number
  database: string
  user: string
  /** Masked ('***') in GET responses; '***' in PUT means "keep current". */
  password: string
  ssl: boolean
}

export interface ConnectionState {
  /** A connection target exists (advanced edition active or page-saved). */
  configured: boolean
  /** Last probe succeeded. */
  connected: boolean
  /** Where the active target came from: page-saved file or bundle patch. */
  source: 'page' | 'bundle'
  /** Masked postgres:// URL (password replaced by ***). */
  databaseUrl: string
  /** Parsed fields for pre-filling the form (password masked). */
  fields: ConnectionFields
  /** Last connection / migration problem, if any. */
  error?: string
  /** Absolute path of the page-saved config file. */
  filePath: string
}

export interface ConnectionUpdateResult {
  connection: ConnectionState
  /** Local-data copy report when the save ran a basic → advanced upgrade. */
  migration: MigrationReport | null
}

export interface ConnectionManager {
  /** Resolve the initial edition (delegates to the StorageManager). Never throws. */
  init(): Promise<void>
  state(): ConnectionState
  /** Probe a candidate target without saving (for the "测试连接" button). */
  test(body: unknown): Promise<{ ok: true; latency_ms: number; pgvector: boolean }>
  /**
   * Probe, persist and hot-swap to the target. Throws HttpError on failure;
   * the current edition and data stay untouched.
   */
  update(body: unknown): Promise<ConnectionUpdateResult>
  /** Remove the page-saved file and re-run auto resolution. */
  reset(): Promise<ConnectionUpdateResult>
  /** Check whether the database named by the candidate target exists on that server. */
  databaseInfo(body: unknown): Promise<{ database: string; exists: boolean }>
  /** Create the database on the target server, install pgvector and initialize all tables. */
  databaseCreate(body: unknown): Promise<{ database: string; created: boolean; vector: boolean; tables: boolean }>
  /** Drop the database (requires body.confirm === database name). */
  databaseDrop(body: unknown): Promise<{ database: string; dropped: boolean }>
}

export interface ConnectionManagerDeps {
  bundleUrl: string
  storage: StorageManager
  autoMigrate: boolean
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  /** Build a throwaway migrator bound to another database URL (used after CREATE DATABASE). */
  makeMigrator: (url: string) => { migrate(): Promise<void>; close(): Promise<void> }
}

function passwordOf(url: string): string {
  try {
    return new URL(url).password
  } catch {
    return ''
  }
}

/** Replace an asterisk-masked password in a user-supplied URL with the current one. */
function inheritPassword(url: string, currentUrl: string): string {
  try {
    const u = new URL(url)
    if (u.password.includes('***')) u.password = passwordOf(currentUrl)
    return u.toString()
  } catch {
    throw new HttpError(400, '连接串格式不正确，应为 postgres://user:password@host:port/database')
  }
}

function buildUrl(f: ConnectionFields): string {
  const user = encodeURIComponent(f.user)
  const auth = f.password !== '' ? `${user}:${encodeURIComponent(f.password)}@` : `${user}@`
  const query = f.ssl ? '?sslmode=require' : ''
  return `postgres://${auth}${f.host}:${f.port}/${encodeURIComponent(f.database)}${query}`
}

function fieldsFromUrl(url: string): ConnectionFields {
  const fallback: ConnectionFields = { host: '127.0.0.1', port: 5432, database: 'dsh_intent', user: 'postgres', password: '', ssl: false }
  try {
    const u = new URL(url)
    return {
      host: u.hostname || fallback.host,
      port: Number(u.port) || 5432,
      database: decodeURIComponent(u.pathname.replace(/^\//, '')) || fallback.database,
      user: decodeURIComponent(u.username) || fallback.user,
      password: u.password !== '' ? '***' : '',
      ssl: ['require', 'verify-ca', 'verify-full'].includes(u.searchParams.get('sslmode') ?? ''),
    }
  } catch {
    return fallback
  }
}

/** Normalize the PUT/test body (structured fields or a raw URL) into a connection string. */
function urlFromBody(body: unknown, currentUrl: string): string {
  const src = (body ?? {}) as Record<string, unknown>
  if (typeof src.databaseUrl === 'string' && src.databaseUrl.trim() !== '') {
    const url = src.databaseUrl.trim()
    if (!/^postgres(ql)?:\/\//i.test(url)) throw new HttpError(400, '连接串须以 postgres:// 开头')
    return inheritPassword(url, currentUrl)
  }
  const host = typeof src.host === 'string' ? src.host.trim() : ''
  if (host === '') throw new HttpError(400, '缺少主机地址 host（或直接提供 databaseUrl）')
  const portRaw = Number(src.port)
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const safeDecode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
  let password = str(src.password)
  if (password === '***') password = safeDecode(passwordOf(currentUrl))
  return buildUrl({
    host,
    port: Number.isFinite(portRaw) && portRaw > 0 ? Math.floor(portRaw) : 5432,
    database: str(src.database) || 'dsh_intent',
    user: str(src.user) || 'postgres',
    password,
    ssl: src.ssl === true,
  })
}

/** System databases that must never be created/dropped from the page. */
const FORBIDDEN_DATABASES = new Set(['postgres', 'template0', 'template1'])

/** Database name (last URL path segment, decoded). */
function databaseNameOf(url: string): string {
  const u = new URL(url)
  const name = safeDecodeName(u.pathname.replace(/^\//, ''))
  if (name === '') throw new HttpError(400, '连接串中缺少数据库名')
  return name
}

function safeDecodeName(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** Same server/credentials, but pointed at the `postgres` maintenance database. */
function maintenanceUrl(url: string): string {
  const u = new URL(url)
  u.pathname = '/postgres'
  return u.toString()
}

/** Double-quote a SQL identifier (database names are not parameterizable in DDL). */
function quoteIdent(name: string): string {
  if (name.length === 0 || name.length > 63) throw new HttpError(400, '数据库名长度须为 1~63 字符')
  return `"${name.replace(/"/g, '""')}"`
}

/** Run a function against a scratch pool on the given URL. */
async function withPool<T>(url: string, fn: (pool: PgPool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 8000 })
  try {
    return await fn(pool)
  } finally {
    await pool.end().catch(() => {})
  }
}

export function createConnectionManager(deps: ConnectionManagerDeps): ConnectionManager {
  const { bundleUrl, storage } = deps
  const filePath = configFilePath()

  /** The URL form fields/test fall back to: active target, else bundle patch. */
  const currentUrl = (): string => storage.snapshot().databaseUrlRaw ?? bundleUrl

  const manager: ConnectionManager = {
    async init() {
      await storage.init()
    },

    state(): ConnectionState {
      const snap = storage.snapshot()
      const url = snap.databaseUrlRaw ?? bundleUrl
      return {
        configured: snap.mode === 'advanced' || readSavedConnection(filePath) !== null,
        connected: snap.mode === 'advanced' && snap.connected,
        source: snap.source ?? 'bundle',
        databaseUrl: maskUrl(url),
        fields: fieldsFromUrl(url),
        ...(snap.error !== undefined ? { error: snap.error } : {}),
        filePath,
      }
    },

    async test(body) {
      return probeUrl(urlFromBody(body, currentUrl()))
    },

    async update(body) {
      const url = urlFromBody(body, currentUrl())
      const probeResult = await probeUrl(url) // throws 400; current edition untouched
      try {
        writeSavedConnection(filePath, url)
      } catch (err) {
        throw new HttpError(500, `连接正常，但配置保存失败（${friendlyPgError(err)}）。可通过环境变量 DSH_INTENT_RECOGNITION_CONFIG 指定可写的配置文件路径`)
      }
      const migrateData = ((body ?? {}) as Record<string, unknown>).migrate !== false
      const migration = await storage.upgrade(url, migrateData)
      if (!probeResult.pgvector) storage.noteWarning('数据库已连接，但未安装 pgvector 扩展（层2 向量检索不可用）')
      return { connection: manager.state(), migration }
    },

    async reset() {
      await storage.resetToAuto()
      return { connection: manager.state(), migration: null }
    },

    async databaseInfo(body) {
      const url = urlFromBody(body, currentUrl())
      const database = databaseNameOf(url)
      return withPool(maintenanceUrl(url), async pool => {
        const r = await pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])
        return { database, exists: (r.rowCount ?? 0) > 0 }
      }).catch(err => { throw new HttpError(400, friendlyPgError(err)) })
    },

    async databaseCreate(body) {
      const url = urlFromBody(body, currentUrl())
      const database = databaseNameOf(url)
      if (FORBIDDEN_DATABASES.has(database)) throw new HttpError(400, `不允许操作系统库 ${database}`)
      // 1) create the database (idempotent-ish: existing db -> friendly error)
      try {
        await withPool(maintenanceUrl(url), pool => pool.query(`CREATE DATABASE ${quoteIdent(database)}`))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('already exists')) throw new HttpError(409, `数据库 ${database} 已存在，无需创建`)
        throw new HttpError(400, friendlyPgError(err))
      }
      // 2) pgvector extension inside the new database
      let vector = true
      try {
        await withPool(url, pool => pool.query('CREATE EXTENSION IF NOT EXISTS vector'))
      } catch (err) {
        vector = false
        deps.logger.warn('dsh-intent-recognition: CREATE EXTENSION vector failed on %s: %s', database, friendlyPgError(err))
      }
      // 3) initialize all plugin tables in one go
      let tables = true
      try {
        const migrator = deps.makeMigrator(url)
        try {
          await migrator.migrate()
        } finally {
          await migrator.close()
        }
      } catch (err) {
        tables = false
        deps.logger.warn('dsh-intent-recognition: init tables failed on %s: %s', database, friendlyPgError(err))
      }
      return { database, created: true, vector, tables }
    },

    async databaseDrop(body) {
      const url = urlFromBody(body, currentUrl())
      const database = databaseNameOf(url)
      if (FORBIDDEN_DATABASES.has(database)) throw new HttpError(400, `不允许操作系统库 ${database}`)
      const confirm = (body as Record<string, unknown> | undefined)?.confirm
      if (confirm !== database) throw new HttpError(400, '请在 confirm 字段中完整填写要删除的数据库名以确认')
      try {
        // FORCE 终止残留连接（PG13+）；数据库不存在则报 404
        await withPool(maintenanceUrl(url), pool => pool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`))
      } catch (err) {
        throw new HttpError(400, friendlyPgError(err))
      }
      storage.handleDatabaseDropped(database)
      return { database, dropped: true }
    },
  }
  return manager
}
