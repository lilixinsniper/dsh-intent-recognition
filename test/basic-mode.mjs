/**
 * Basic-edition lifecycle test.
 *
 * Boots with an unreachable bundle URL so the plugin runs in the basic
 * edition (local JSON file), then walks the whole story a first-time user
 * lives through:
 *
 *   1. CRUD + predict + logs + Excel roundtrip, all without a database
 *   2. vector surface answers friendly 400s
 *   3. data persists across a plugin reload (same config dir)
 *   4. upgrade: saving a PostgreSQL connection flips to the advanced edition
 *      and migrates every local scenario/intent/model/service (ids preserved)
 *   5. re-migration is idempotent (ON CONFLICT skips)
 *   6. downgrade: switching back to basic reveals the untouched local data,
 *      and the explicit choice survives another reload
 *
 * Requires the sandbox PostgreSQL (127.0.0.1:54329); uses a dedicated
 * database (dsh_intent_basic) so other suites are never touched.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import pg from 'pg'

const DIR = '/tmp/dsh-ir-editions/basic'
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })
process.env.DSH_INTENT_RECOGNITION_CONFIG = `${DIR}/connection.json`

const B = '/dsh-intent-recognition/api'
const PG_BASE = 'postgres://postgres@127.0.0.1:54329'
const PG_DB = 'dsh_intent_basic'
const PG_URL = `${PG_BASE}/${PG_DB}`

const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1) } console.log('ok:', msg) }

// Fresh target database for the upgrade half.
{
  const pool = new pg.Pool({ connectionString: `${PG_BASE}/postgres` })
  await pool.query(`DROP DATABASE IF EXISTS ${PG_DB} WITH (FORCE)`)
  await pool.query(`CREATE DATABASE ${PG_DB}`)
  await pool.end()
}

const mod = await import('../lib/index.js')

const boot = async () => {
  const routes = []
  const ctx = {
    webServer: { register(route) { routes.push(route); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    effect: () => {},
    get: () => undefined,
    on: () => {},
  }
  await mod.apply(ctx, {
    databaseUrl: 'postgres://postgres@127.0.0.1:59998/nope', // unreachable -> basic
    embeddingDim: 8,
    autoMigrate: true,
    adminToken: '',
    registerTool: false,
    contributePrompt: false,
  })
  const call = async (method, path, body, headers = {}) => {
    const listeners = {}
    const req = { url: B + path, method, headers, on(ev, cb) { listeners[ev] = cb } }
    const res = { writeHead(s, h) { this.status = s; this.headers = h ?? {} }, end(b) { this.body = b } }
    const p = routes[0].handler(req, res)
    for (let i = 0; i < 200 && listeners.end === undefined; i++) await new Promise(r => setTimeout(r, 5))
    if (body !== undefined) listeners.data?.(Buffer.from(JSON.stringify(body)))
    listeners.end?.()
    await p
    let data = {}
    try { data = JSON.parse(res.body.toString()) } catch { /* binary body (xlsx) */ }
    return { status: res.status, headers: res.headers, raw: res.body, data }
  }
  return call
}

let call = await boot()

// ---------- 1. basic-edition CRUD + predict ----------
let r = await call('GET', '/health')
assert(r.status === 200 && r.data.mode === 'basic' && r.data.ok === true, 'boots into basic edition')

r = await call('POST', '/scenarios', {
  name: '客服场景', description: '基础版场景',
  rule_config: { greeting_keywords: ['你好'], exit_keywords: [], command_patterns: [] },
})
assert(r.status === 201, 'create scenario (basic)')
const sid = r.data.scenario.id

r = await call('POST', `/scenarios/${sid}/intents`, {
  name: '查询余额', code: 'query_balance', description: '查询账户余额',
  examples: ['余额还有多少'], keywords: ['余额'], blacklist: [], whitelist: [],
  route: { type: 'none', target: '' },
})
assert(r.status === 201, 'create intent (basic)')
const intentId = r.data.intent.id

r = await call('POST', `/scenarios/${sid}/intents`, {
  name: '查询余额', code: 'query_balance', description: '', examples: [], keywords: [], blacklist: [], whitelist: [],
  route: { type: 'none', target: '' },
})
assert(r.status === 409, 'duplicate intent code rejected with 409 (basic)')

r = await call('POST', '/models', {
  kind: 'jev', name: 'mock-jev', base_url: 'http://127.0.0.1:9/jev', model: 'mock', api_style: 'http', extra: {},
})
assert(r.status === 201 && r.data.model.api_key === '', 'create model (basic)')
const jevId = r.data.model.id

r = await call('POST', '/services', {
  name: '客服服务', description: '', scenario_id: sid,
  layers: { l1: { enabled: true, confidence: 0.99 }, l2: { enabled: true }, l3: { enabled: true }, l4: { enabled: true }, l5: { enabled: true } },
  models: { embedding: null, jev: jevId, finetune: null, llm: null },
  route_mode: 'auto',
})
assert(r.status === 201 && r.data.service.api_key.startsWith('ir_'), 'create service (basic)')
const svcId = r.data.service.id
const apiKey = r.data.service.api_key

r = await call('POST', `/services/${svcId}/start`)
assert(r.status === 200 && r.data.service.status === 'running', 'start service (basic)')

// L1 keyword hit — the pipeline works end to end without any database.
r = await call('POST', `/services/${svcId}/predict`, { query: '帮我查一下余额' })
assert(r.status === 200 && r.data.intent?.code === 'query_balance' && r.data.matched_layer === 'l1', 'predict hits L1 in basic edition')

// Miss: L2 must report the basic-edition skip in its trace instead of failing.
r = await call('POST', `/services/${svcId}/predict`, { query: '今天天气真不错' })
assert(r.status === 200 && r.data.intent === null, 'unmatched query returns null intent')
const l2 = r.data.trace.find(t => t.layer === 'l2')
assert(l2 && l2.enabled === false && String(l2.detail.reason).includes('basic edition'), 'L2 trace explains the basic-edition skip')

// External inference with the service API key.
r = await call('POST', '/v1/predict', { query: '余额呢' }, { authorization: `Bearer ${apiKey}` })
assert(r.status === 200 && r.data.intent?.code === 'query_balance', 'v1/predict works in basic edition')

r = await call('GET', `/services/${svcId}/logs`)
assert(r.status === 200 && r.data.logs.length >= 2, 'predict logs recorded locally')

// ---------- 2. vector surface -> friendly 400 ----------
r = await call('POST', '/vector/test', { scenario_id: sid, query: 'x' })
assert(r.status === 400 && r.data.error.includes('基础版'), 'vector/test guided in basic edition')
r = await call('POST', `/scenarios/${sid}/embeddings/rebuild`, { model_id: jevId })
assert(r.status === 400 && r.data.error.includes('基础版'), 'embeddings/rebuild guided in basic edition')

// ---------- 3. Excel roundtrip + local file persistence ----------
r = await call('GET', `/scenarios/${sid}/intents/export`)
assert(r.status === 200 && Buffer.isBuffer(r.raw) && r.raw.length > 500, 'excel export works in basic edition')
const xlsxB64 = Buffer.from(r.raw).toString('base64')
r = await call('POST', `/scenarios/${sid}/intents/import`, { file_base64: xlsxB64, mode: 'merge' })
assert(r.status === 200 && r.data.imported === 1, 'excel import (merge) works in basic edition')

const dataFile = `${DIR}/data.json`
assert(existsSync(dataFile) && readFileSync(dataFile, 'utf8').includes('查询余额'), 'local JSON data file written')

// Reload (fresh plugin instance, same config dir): data must survive.
call = await boot()
r = await call('GET', '/health')
assert(r.data.mode === 'basic', 'still basic after reload')
r = await call('GET', '/scenarios')
assert(r.status === 200 && r.data.scenarios.some(s => s.id === sid), 'local data persists across reload')

// ---------- 4. upgrade to advanced with automatic migration ----------
r = await call('PUT', '/connection', { databaseUrl: PG_URL })
assert(r.status === 200 && r.data.connection.connected === true, 'upgrade: connection saved and hot-swapped')
assert(r.data.migration !== null, 'upgrade reports a migration')
assert(
  r.data.migration.scenarios === 1 && r.data.migration.intents === 1 && r.data.migration.models === 1 && r.data.migration.services === 1,
  `migration copied every entity (got ${JSON.stringify(r.data.migration)})`,
)

r = await call('GET', '/health')
assert(r.data.mode === 'advanced' && r.data.ok === true, 'advanced edition active after upgrade')

r = await call('GET', '/scenarios')
assert(r.data.scenarios.some(s => s.id === sid), 'migrated scenario keeps its id')
r = await call('GET', '/services')
assert(r.data.services.some(s => s.id === svcId && s.api_key === apiKey), 'migrated service keeps id and api_key')

// The pipeline still works against PostgreSQL with the migrated rows.
r = await call('POST', `/services/${svcId}/predict`, { query: '查余额' })
assert(r.status === 200 && r.data.intent?.code === 'query_balance', 'predict works post-upgrade')

// Cross-check the database directly.
{
  const pool = new pg.Pool({ connectionString: PG_URL })
  const q = await pool.query('SELECT code FROM ir_intents WHERE scenario_id = $1', [sid])
  assert(q.rows.length === 1 && q.rows[0].code === 'query_balance', 'migrated intent present in PostgreSQL')
  await pool.end()
}

// ---------- 5. idempotent re-migration ----------
r = await call('POST', '/storage/migrate')
assert(r.status === 200 && r.data.migration.skipped >= 4, 're-migration skips existing rows (idempotent)')

// ---------- 6. downgrade back to the untouched local data ----------
r = await call('POST', `/scenarios/${sid}/intents`, {
  name: '高级版专属', code: 'adv_only', description: '', examples: [], keywords: [], blacklist: [], whitelist: [],
  route: { type: 'none', target: '' },
})
assert(r.status === 201, 'create advanced-only intent')

r = await call('POST', '/storage/mode', { mode: 'basic' })
assert(r.status === 200 && r.data.storage.mode === 'basic', 'downgrade to basic')
r = await call('GET', '/scenarios')
assert(r.data.scenarios.some(s => s.id === sid), 'local scenario visible again after downgrade')
r = await call('GET', `/scenarios/${sid}/intents`)
assert(r.data.intents.length === 1 && r.data.intents[0].id === intentId, 'local intents untouched by the advanced stay')

// Explicit basic choice survives another reload (even though a connection file exists).
call = await boot()
r = await call('GET', '/health')
assert(r.data.mode === 'basic', 'explicit basic choice survives reload')
r = await call('GET', '/scenarios')
assert(r.data.scenarios.some(s => s.id === sid), 'local data intact after final reload')

console.log('\nBASIC EDITION LIFECYCLE TEST OK')
process.exit(0)
