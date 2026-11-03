/**
 * Storage abstraction for dsh-intent-recognition.
 *
 * Two editions share one Store contract:
 *
 *   basic    — FileStore: everything lives in a local JSON file inside the
 *              per-user config dir. Zero setup, works out of the box. The
 *              vector (layer-2) surface is unavailable in this edition
 *              (pgvector requires PostgreSQL).
 *   advanced — IntentDb (PostgreSQL + pgvector), the full feature set.
 *
 * Callers (routes / engine / tools) hold a single StoreProxy whose delegate
 * swaps when the edition changes, so a basic→advanced upgrade never requires
 * rebuilding the router or the engine.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { HttpError } from './http.ts'
import type { IntentRow, ModelKind, ModelRow, ScenarioRow, ServiceRow } from './types.ts'

/** Uniform message for every vector feature touched in the basic edition. */
export const BASIC_VECTOR_MESSAGE =
  '当前为基础版（本地文件存储），不包含向量检索功能。如需使用层2 向量检索与向量实验室，请到「数据库」页配置 PostgreSQL 升级为高级版——已有配置会自动迁移，无需重建。'

export interface EmbeddingOverviewRow {
  scenario_id: string
  scenario_name: string
  intents: number
  examples: number
  chunks: number
  embedded_intents: number
  models: string[]
  last_built_at: string | null
}

export interface EmbeddingChunkRow {
  intent_id: string
  intent_code: string
  intent_name: string
  example: string
  dims: number
  model_id: string | null
  model_name: string | null
  created_at: string
}

export interface SimilarHit {
  intent_id: string
  example: string
  score: number
}

/** The complete data-access surface shared by both editions. */
export interface Store {
  readonly kind: 'pg' | 'file'
  /** False only for a disconnected advanced (PostgreSQL) store. */
  readonly connected: boolean
  /** True when layer-2 vector retrieval is backed by pgvector. */
  readonly vectorCapable: boolean

  listScenarios(): Promise<ScenarioRow[]>
  getScenario(id: string): Promise<ScenarioRow | null>
  createScenario(input: { name: string; description?: string; rule_config?: ScenarioRow['rule_config'] }): Promise<ScenarioRow>
  updateScenario(id: string, input: Partial<{ name: string; description: string; rule_config: ScenarioRow['rule_config'] }>): Promise<ScenarioRow | null>
  deleteScenario(id: string): Promise<boolean>

  listIntents(scenarioId: string): Promise<IntentRow[]>
  getIntent(id: string): Promise<IntentRow | null>
  createIntent(scenarioId: string, input: Partial<IntentRow>): Promise<IntentRow>
  updateIntent(id: string, input: Partial<IntentRow>): Promise<IntentRow | null>
  deleteIntent(id: string): Promise<boolean>
  replaceIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number>
  upsertIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number>

  listModels(kind?: ModelKind): Promise<ModelRow[]>
  getModel(id: string): Promise<ModelRow | null>
  createModel(input: Partial<ModelRow> & { kind: ModelKind }): Promise<ModelRow>
  updateModel(id: string, input: Partial<ModelRow>): Promise<ModelRow | null>
  deleteModel(id: string): Promise<boolean>

  listServices(): Promise<ServiceRow[]>
  getService(id: string): Promise<ServiceRow | null>
  getServiceByKey(apiKey: string): Promise<ServiceRow | null>
  createService(input: {
    name: string
    description?: string
    scenario_id: string
    layers: ServiceRow['layers']
    models: ServiceRow['models']
    route_mode?: ServiceRow['route_mode']
    api_key: string
  }): Promise<ServiceRow>
  updateService(
    id: string,
    input: Partial<Pick<ServiceRow, 'name' | 'description' | 'scenario_id' | 'layers' | 'models' | 'status' | 'route_mode'>>,
  ): Promise<ServiceRow | null>
  deleteService(id: string): Promise<boolean>

  logPredict(serviceId: string, query: string, result: unknown, matchedLayer: string | null, latencyMs: number): Promise<void>
  listLogs(serviceId: string, limit?: number): Promise<Array<Record<string, unknown>>>

  embeddingCount(scenarioId: string): Promise<number>
  rebuildIntentEmbeddings(intentId: string, examples: string[], embed: (texts: string[]) => Promise<number[][]>, modelId?: string): Promise<number>
  embeddingOverview(): Promise<EmbeddingOverviewRow[]>
  listEmbeddingChunks(scenarioId: string, opts: { intentId?: string; limit: number; offset: number }): Promise<{ total: number; rows: EmbeddingChunkRow[] }>
  deleteEmbeddingChunk(intentId: string, example: string): Promise<boolean>
  searchSimilar(scenarioId: string, vector: number[], limit: number): Promise<SimilarHit[]>

  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// FileStore — the basic edition: one JSON document in the user config dir.
// ---------------------------------------------------------------------------

export interface FileLogRow {
  id: number
  service_id: string
  query: string
  result: unknown
  matched_layer: string | null
  latency_ms: number
  created_at: string
}

export interface FileData {
  version: 1
  scenarios: ScenarioRow[]
  intents: IntentRow[]
  models: ModelRow[]
  services: ServiceRow[]
  logs: FileLogRow[]
  logSeq: number
}

const emptyData = (): FileData => ({
  version: 1,
  scenarios: [],
  intents: [],
  models: [],
  services: [],
  logs: [],
  logSeq: 0,
})

/** Keep the local log bounded; prediction logs are diagnostic, not archive. */
const MAX_LOGS = 1000

const nowIso = (): string => new Date().toISOString()

export class FileStore implements Store {
  readonly kind = 'file' as const
  readonly connected = true
  readonly vectorCapable = false

  private data: FileData = emptyData()
  /** Serializes persist() calls so writes never interleave. */
  private writing: Promise<void> = Promise.resolve()

  private constructor(readonly filePath: string) {}

  /** Load the JSON file (or start empty when absent/corrupt). Never throws. */
  static async open(filePath: string): Promise<FileStore> {
    const store = new FileStore(filePath)
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<FileData>
      if (raw && typeof raw === 'object') {
        store.data = {
          version: 1,
          scenarios: Array.isArray(raw.scenarios) ? raw.scenarios : [],
          intents: Array.isArray(raw.intents) ? raw.intents : [],
          models: Array.isArray(raw.models) ? raw.models : [],
          services: Array.isArray(raw.services) ? raw.services : [],
          logs: Array.isArray(raw.logs) ? raw.logs : [],
          logSeq: typeof raw.logSeq === 'number' ? raw.logSeq : 0,
        }
      }
    } catch {
      /* missing or unreadable file: start with an empty store */
    }
    return store
  }

  /** Entity counts, used by the storage-state endpoint and upgrade preview. */
  counts(): { scenarios: number; intents: number; models: number; services: number } {
    return {
      scenarios: this.data.scenarios.length,
      intents: this.data.intents.length,
      models: this.data.models.length,
      services: this.data.services.length,
    }
  }

  /** Deep-copied snapshot for the basic→advanced migration. */
  snapshot(): FileData {
    return JSON.parse(JSON.stringify(this.data)) as FileData
  }

  /** Atomic persist: serialize to a temp file, then rename over the target. */
  private persist(): Promise<void> {
    const text = JSON.stringify(this.data, null, 2) + '\n'
    this.writing = this.writing.then(() => {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.tmp`
      writeFileSync(tmp, text, { mode: 0o600 })
      renameSync(tmp, this.filePath)
    })
    return this.writing
  }

  async close(): Promise<void> {
    await this.writing
  }

  // ---- scenarios ---------------------------------------------------------
  async listScenarios(): Promise<ScenarioRow[]> {
    return [...this.data.scenarios].sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  async getScenario(id: string): Promise<ScenarioRow | null> {
    return this.data.scenarios.find(s => s.id === id) ?? null
  }

  async createScenario(input: { name: string; description?: string; rule_config?: ScenarioRow['rule_config'] }): Promise<ScenarioRow> {
    if (this.data.scenarios.some(s => s.name === input.name)) {
      throw new HttpError(409, `场景名称「${input.name}」已存在`)
    }
    const row: ScenarioRow = {
      id: randomUUID(),
      name: input.name,
      description: input.description ?? '',
      rule_config: input.rule_config ?? {},
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    this.data.scenarios.push(row)
    await this.persist()
    return row
  }

  async updateScenario(id: string, input: Partial<{ name: string; description: string; rule_config: ScenarioRow['rule_config'] }>): Promise<ScenarioRow | null> {
    const row = this.data.scenarios.find(s => s.id === id)
    if (!row) return null
    if (input.name !== undefined && input.name !== row.name && this.data.scenarios.some(s => s.name === input.name)) {
      throw new HttpError(409, `场景名称「${input.name}」已存在`)
    }
    if (input.name !== undefined) row.name = input.name
    if (input.description !== undefined) row.description = input.description
    if (input.rule_config !== undefined) row.rule_config = input.rule_config
    row.updated_at = nowIso()
    await this.persist()
    return row
  }

  async deleteScenario(id: string): Promise<boolean> {
    const before = this.data.scenarios.length
    this.data.scenarios = this.data.scenarios.filter(s => s.id !== id)
    if (this.data.scenarios.length === before) return false
    // Cascade, mirroring the PostgreSQL foreign keys: intents, services, logs.
    this.data.intents = this.data.intents.filter(i => i.scenario_id !== id)
    const removedServices = new Set(this.data.services.filter(s => s.scenario_id === id).map(s => s.id))
    this.data.services = this.data.services.filter(s => s.scenario_id !== id)
    this.data.logs = this.data.logs.filter(l => !removedServices.has(l.service_id))
    await this.persist()
    return true
  }

  // ---- intents -----------------------------------------------------------
  async listIntents(scenarioId: string): Promise<IntentRow[]> {
    return this.data.intents
      .filter(i => i.scenario_id === scenarioId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  async getIntent(id: string): Promise<IntentRow | null> {
    return this.data.intents.find(i => i.id === id) ?? null
  }

  private assertIntentCodeFree(scenarioId: string, code: string, exceptId?: string): void {
    const clash = this.data.intents.find(i => i.scenario_id === scenarioId && i.code === code && i.id !== exceptId)
    if (clash) throw new HttpError(409, `意图编码「${code}」在该场景中已存在`)
  }

  async createIntent(scenarioId: string, input: Partial<IntentRow>): Promise<IntentRow> {
    const code = input.code ?? ''
    this.assertIntentCodeFree(scenarioId, code)
    const row: IntentRow = {
      id: randomUUID(),
      scenario_id: scenarioId,
      name: input.name ?? '',
      code,
      description: input.description ?? '',
      examples: input.examples ?? [],
      keywords: input.keywords ?? [],
      blacklist: input.blacklist ?? [],
      whitelist: input.whitelist ?? [],
      route: input.route ?? { type: 'none', target: '' },
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    this.data.intents.push(row)
    await this.persist()
    return row
  }

  async updateIntent(id: string, input: Partial<IntentRow>): Promise<IntentRow | null> {
    const row = this.data.intents.find(i => i.id === id)
    if (!row) return null
    if (input.code !== undefined) this.assertIntentCodeFree(row.scenario_id, input.code, id)
    for (const f of ['name', 'code', 'description', 'examples', 'keywords', 'blacklist', 'whitelist', 'route'] as const) {
      if (input[f] !== undefined) (row as unknown as Record<string, unknown>)[f] = input[f]
    }
    row.updated_at = nowIso()
    await this.persist()
    return row
  }

  async deleteIntent(id: string): Promise<boolean> {
    const before = this.data.intents.length
    this.data.intents = this.data.intents.filter(i => i.id !== id)
    const changed = this.data.intents.length !== before
    if (changed) await this.persist()
    return changed
  }

  async replaceIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number> {
    this.data.intents = this.data.intents.filter(i => i.scenario_id !== scenarioId)
    const seen = new Set<string>()
    let n = 0
    for (const it of intents) {
      const code = it.code ?? ''
      if (seen.has(code)) throw new HttpError(409, `导入文件内意图编码「${code}」重复`)
      seen.add(code)
      this.data.intents.push({
        id: randomUUID(),
        scenario_id: scenarioId,
        name: it.name ?? '',
        code,
        description: it.description ?? '',
        examples: it.examples ?? [],
        keywords: it.keywords ?? [],
        blacklist: it.blacklist ?? [],
        whitelist: it.whitelist ?? [],
        route: it.route ?? { type: 'none', target: '' },
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      n++
    }
    await this.persist()
    return n
  }

  async upsertIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number> {
    let n = 0
    for (const it of intents) {
      const code = it.code ?? ''
      const existing = this.data.intents.find(i => i.scenario_id === scenarioId && i.code === code)
      if (existing) {
        for (const f of ['name', 'description', 'examples', 'keywords', 'blacklist', 'whitelist', 'route'] as const) {
          if (it[f] !== undefined) (existing as unknown as Record<string, unknown>)[f] = it[f]
        }
        existing.updated_at = nowIso()
      } else {
        this.data.intents.push({
          id: randomUUID(),
          scenario_id: scenarioId,
          name: it.name ?? '',
          code,
          description: it.description ?? '',
          examples: it.examples ?? [],
          keywords: it.keywords ?? [],
          blacklist: it.blacklist ?? [],
          whitelist: it.whitelist ?? [],
          route: it.route ?? { type: 'none', target: '' },
          created_at: nowIso(),
          updated_at: nowIso(),
        })
      }
      n++
    }
    await this.persist()
    return n
  }

  // ---- models ------------------------------------------------------------
  async listModels(kind?: ModelKind): Promise<ModelRow[]> {
    return this.data.models
      .filter(m => kind === undefined || m.kind === kind)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.created_at.localeCompare(b.created_at))
  }

  async getModel(id: string): Promise<ModelRow | null> {
    return this.data.models.find(m => m.id === id) ?? null
  }

  async createModel(input: Partial<ModelRow> & { kind: ModelKind }): Promise<ModelRow> {
    const name = input.name ?? ''
    if (this.data.models.some(m => m.kind === input.kind && m.name === name)) {
      throw new HttpError(409, `${input.kind} 类型的模型「${name}」已存在`)
    }
    const row: ModelRow = {
      id: randomUUID(),
      kind: input.kind,
      name,
      base_url: input.base_url ?? '',
      api_key: input.api_key ?? '',
      model: input.model ?? '',
      api_style: input.api_style ?? 'openai',
      extra: input.extra ?? {},
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    this.data.models.push(row)
    await this.persist()
    return row
  }

  async updateModel(id: string, input: Partial<ModelRow>): Promise<ModelRow | null> {
    const row = this.data.models.find(m => m.id === id)
    if (!row) return null
    if (input.name !== undefined && input.name !== row.name && this.data.models.some(m => m.kind === row.kind && m.name === input.name)) {
      throw new HttpError(409, `${row.kind} 类型的模型「${input.name}」已存在`)
    }
    for (const f of ['name', 'base_url', 'api_key', 'model', 'api_style', 'extra'] as const) {
      if (input[f] !== undefined) (row as unknown as Record<string, unknown>)[f] = input[f]
    }
    row.updated_at = nowIso()
    await this.persist()
    return row
  }

  async deleteModel(id: string): Promise<boolean> {
    const before = this.data.models.length
    this.data.models = this.data.models.filter(m => m.id !== id)
    const changed = this.data.models.length !== before
    if (changed) await this.persist()
    return changed
  }

  // ---- services ----------------------------------------------------------
  async listServices(): Promise<ServiceRow[]> {
    return [...this.data.services].sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  async getService(id: string): Promise<ServiceRow | null> {
    return this.data.services.find(s => s.id === id) ?? null
  }

  async getServiceByKey(apiKey: string): Promise<ServiceRow | null> {
    return this.data.services.find(s => s.api_key === apiKey) ?? null
  }

  async createService(input: {
    name: string
    description?: string
    scenario_id: string
    layers: ServiceRow['layers']
    models: ServiceRow['models']
    route_mode?: ServiceRow['route_mode']
    api_key: string
  }): Promise<ServiceRow> {
    if (this.data.services.some(s => s.name === input.name)) {
      throw new HttpError(409, `服务名称「${input.name}」已存在`)
    }
    const row: ServiceRow = {
      id: randomUUID(),
      name: input.name,
      description: input.description ?? '',
      scenario_id: input.scenario_id,
      layers: input.layers,
      models: input.models,
      status: 'stopped',
      route_mode: input.route_mode ?? 'auto',
      api_key: input.api_key,
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    this.data.services.push(row)
    await this.persist()
    return row
  }

  async updateService(
    id: string,
    input: Partial<Pick<ServiceRow, 'name' | 'description' | 'scenario_id' | 'layers' | 'models' | 'status' | 'route_mode'>>,
  ): Promise<ServiceRow | null> {
    const row = this.data.services.find(s => s.id === id)
    if (!row) return null
    if (input.name !== undefined && input.name !== row.name && this.data.services.some(s => s.name === input.name)) {
      throw new HttpError(409, `服务名称「${input.name}」已存在`)
    }
    for (const f of ['name', 'description', 'scenario_id', 'layers', 'models', 'status', 'route_mode'] as const) {
      if (input[f] !== undefined) (row as unknown as Record<string, unknown>)[f] = input[f]
    }
    row.updated_at = nowIso()
    await this.persist()
    return row
  }

  async deleteService(id: string): Promise<boolean> {
    const before = this.data.services.length
    this.data.services = this.data.services.filter(s => s.id !== id)
    if (this.data.services.length === before) return false
    this.data.logs = this.data.logs.filter(l => l.service_id !== id)
    await this.persist()
    return true
  }

  // ---- logs --------------------------------------------------------------
  async logPredict(serviceId: string, query: string, result: unknown, matchedLayer: string | null, latencyMs: number): Promise<void> {
    this.data.logs.push({
      id: ++this.data.logSeq,
      service_id: serviceId,
      query,
      result,
      matched_layer: matchedLayer,
      latency_ms: latencyMs,
      created_at: nowIso(),
    })
    if (this.data.logs.length > MAX_LOGS) this.data.logs = this.data.logs.slice(-MAX_LOGS)
    await this.persist()
  }

  async listLogs(serviceId: string, limit = 50): Promise<Array<Record<string, unknown>>> {
    return this.data.logs
      .filter(l => l.service_id === serviceId)
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map(l => ({ ...l }) as unknown as Record<string, unknown>)
  }

  // ---- vector surface: unavailable in the basic edition -------------------
  async embeddingCount(_scenarioId: string): Promise<number> {
    return 0
  }

  async rebuildIntentEmbeddings(): Promise<number> {
    throw new HttpError(400, BASIC_VECTOR_MESSAGE)
  }

  async embeddingOverview(): Promise<EmbeddingOverviewRow[]> {
    return []
  }

  async listEmbeddingChunks(): Promise<{ total: number; rows: EmbeddingChunkRow[] }> {
    return { total: 0, rows: [] }
  }

  async deleteEmbeddingChunk(): Promise<boolean> {
    throw new HttpError(400, BASIC_VECTOR_MESSAGE)
  }

  async searchSimilar(): Promise<SimilarHit[]> {
    throw new HttpError(400, BASIC_VECTOR_MESSAGE)
  }
}

// ---------------------------------------------------------------------------
// StoreProxy — stable face whose delegate swaps on edition change.
// ---------------------------------------------------------------------------

/**
 * Every method forwards to the currently active store. Callers keep one
 * instance for the plugin lifetime; the StorageManager swaps the delegate
 * when the user upgrades (basic → advanced) or downgrades.
 */
export class StoreProxy implements Store {
  constructor(private readonly resolve: () => Store) {}

  private get target(): Store {
    return this.resolve()
  }

  get kind(): 'pg' | 'file' { return this.target.kind }
  get connected(): boolean { return this.target.connected }
  get vectorCapable(): boolean { return this.target.vectorCapable }

  listScenarios(): Promise<ScenarioRow[]> { return this.target.listScenarios() }
  getScenario(id: string): Promise<ScenarioRow | null> { return this.target.getScenario(id) }
  createScenario(input: { name: string; description?: string; rule_config?: ScenarioRow['rule_config'] }): Promise<ScenarioRow> { return this.target.createScenario(input) }
  updateScenario(id: string, input: Partial<{ name: string; description: string; rule_config: ScenarioRow['rule_config'] }>): Promise<ScenarioRow | null> { return this.target.updateScenario(id, input) }
  deleteScenario(id: string): Promise<boolean> { return this.target.deleteScenario(id) }

  listIntents(scenarioId: string): Promise<IntentRow[]> { return this.target.listIntents(scenarioId) }
  getIntent(id: string): Promise<IntentRow | null> { return this.target.getIntent(id) }
  createIntent(scenarioId: string, input: Partial<IntentRow>): Promise<IntentRow> { return this.target.createIntent(scenarioId, input) }
  updateIntent(id: string, input: Partial<IntentRow>): Promise<IntentRow | null> { return this.target.updateIntent(id, input) }
  deleteIntent(id: string): Promise<boolean> { return this.target.deleteIntent(id) }
  replaceIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number> { return this.target.replaceIntents(scenarioId, intents) }
  upsertIntents(scenarioId: string, intents: Array<Partial<IntentRow>>): Promise<number> { return this.target.upsertIntents(scenarioId, intents) }

  listModels(kind?: ModelKind): Promise<ModelRow[]> { return this.target.listModels(kind) }
  getModel(id: string): Promise<ModelRow | null> { return this.target.getModel(id) }
  createModel(input: Partial<ModelRow> & { kind: ModelKind }): Promise<ModelRow> { return this.target.createModel(input) }
  updateModel(id: string, input: Partial<ModelRow>): Promise<ModelRow | null> { return this.target.updateModel(id, input) }
  deleteModel(id: string): Promise<boolean> { return this.target.deleteModel(id) }

  listServices(): Promise<ServiceRow[]> { return this.target.listServices() }
  getService(id: string): Promise<ServiceRow | null> { return this.target.getService(id) }
  getServiceByKey(apiKey: string): Promise<ServiceRow | null> { return this.target.getServiceByKey(apiKey) }
  createService(input: {
    name: string
    description?: string
    scenario_id: string
    layers: ServiceRow['layers']
    models: ServiceRow['models']
    route_mode?: ServiceRow['route_mode']
    api_key: string
  }): Promise<ServiceRow> { return this.target.createService(input) }
  updateService(
    id: string,
    input: Partial<Pick<ServiceRow, 'name' | 'description' | 'scenario_id' | 'layers' | 'models' | 'status' | 'route_mode'>>,
  ): Promise<ServiceRow | null> { return this.target.updateService(id, input) }
  deleteService(id: string): Promise<boolean> { return this.target.deleteService(id) }

  logPredict(serviceId: string, query: string, result: unknown, matchedLayer: string | null, latencyMs: number): Promise<void> {
    return this.target.logPredict(serviceId, query, result, matchedLayer, latencyMs)
  }
  listLogs(serviceId: string, limit?: number): Promise<Array<Record<string, unknown>>> { return this.target.listLogs(serviceId, limit) }

  embeddingCount(scenarioId: string): Promise<number> { return this.target.embeddingCount(scenarioId) }
  rebuildIntentEmbeddings(intentId: string, examples: string[], embed: (texts: string[]) => Promise<number[][]>, modelId?: string): Promise<number> {
    return this.target.rebuildIntentEmbeddings(intentId, examples, embed, modelId)
  }
  embeddingOverview(): Promise<EmbeddingOverviewRow[]> { return this.target.embeddingOverview() }
  listEmbeddingChunks(scenarioId: string, opts: { intentId?: string; limit: number; offset: number }): Promise<{ total: number; rows: EmbeddingChunkRow[] }> {
    return this.target.listEmbeddingChunks(scenarioId, opts)
  }
  deleteEmbeddingChunk(intentId: string, example: string): Promise<boolean> { return this.target.deleteEmbeddingChunk(intentId, example) }
  searchSimilar(scenarioId: string, vector: number[], limit: number): Promise<SimilarHit[]> { return this.target.searchSimilar(scenarioId, vector, limit) }

  close(): Promise<void> { return this.target.close() }
}
