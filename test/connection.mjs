/**
 * Edition boot & recovery test (no database required).
 *
 * Phase A — auto-fallback: no saved connection + unreachable bundle URL must
 * boot into the BASIC edition (local file), answering /health with
 * mode:"basic", serving management routes normally, and 400-guiding the
 * vector surface.
 *
 * Phase B — advanced degraded: a page-saved but unreachable PostgreSQL target
 * must boot into ADVANCED-disconnected: management routes 503-guarded, the
 * /connection* surface stays open, and POST /storage/mode {mode:"basic"}
 * recovers the plugin into the basic edition without a restart.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const DIR_A = '/tmp/dsh-ir-editions/a'
const DIR_B = '/tmp/dsh-ir-editions/b'
rmSync(DIR_A, { recursive: true, force: true })
rmSync(DIR_B, { recursive: true, force: true })
mkdirSync(DIR_A, { recursive: true })
mkdirSync(DIR_B, { recursive: true })

const B = '/dsh-intent-recognition/api'
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1) } console.log('ok:', msg) }

const mod = await import('../lib/index.js')

const boot = async (configPath, databaseUrl) => {
  process.env.DSH_INTENT_RECOGNITION_CONFIG = configPath
  const routes = []
  const ctx = {
    webServer: { register(route) { routes.push(route); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    effect: () => {},
    get: () => undefined,
    on: () => {},
  }
  await mod.apply(ctx, {
    databaseUrl,
    embeddingDim: 8,
    autoMigrate: true,
    adminToken: '',
    registerTool: false,
    contributePrompt: false,
  })
  assert(routes.length === 1 && routes[0].path === B, 'plugin registers one route prefix')
  const call = async (method, path, body) => {
    const listeners = {}
    const req = { url: B + path, method, headers: {}, on(ev, cb) { listeners[ev] = cb } }
    const res = { writeHead(s) { this.status = s }, end(b) { this.body = b } }
    const p = routes[0].handler(req, res)
    for (let i = 0; i < 200 && listeners.end === undefined; i++) await new Promise(r => setTimeout(r, 5))
    if (body !== undefined) listeners.data?.(Buffer.from(JSON.stringify(body)))
    listeners.end?.()
    await p
    return { status: res.status, data: res.body ? JSON.parse(res.body) : {} }
  }
  return call
}

// ---------- Phase A: unreachable bundle URL -> basic edition ----------
{
  const call = await boot(`${DIR_A}/connection.json`, 'postgres://postgres@127.0.0.1:59998/nope')

  let r = await call('GET', '/health')
  assert(r.status === 200 && r.data.ok === true && r.data.mode === 'basic', 'boot falls back to basic edition when PG is absent')

  r = await call('GET', '/storage')
  assert(r.status === 200 && r.data.mode === 'basic' && r.data.vectorCapable === false, 'storage state reports basic edition')
  assert(typeof r.data.filePath === 'string' && r.data.filePath.includes('data.json'), 'storage state reports the local data file')

  r = await call('GET', '/scenarios')
  assert(r.status === 200 && Array.isArray(r.data.scenarios), 'management routes work in basic edition (no 503)')

  r = await call('GET', '/vector/overview')
  assert(r.status === 400 && typeof r.data.error === 'string' && r.data.error.includes('基础版'), 'vector surface answers a friendly 400 in basic edition')

  r = await call('POST', '/v1/predict', { query: 'hi' })
  assert(r.status === 401, 'inference route reachable in basic edition (401 auth, not 503)')

  r = await call('GET', '/connection')
  assert(r.status === 200 && r.data.connected === false, 'connection state readable in basic edition')

  r = await call('POST', '/connection/test', { host: '127.0.0.1', port: 59998, database: 'x', user: 'u', password: '' })
  assert(r.status === 400 && typeof r.data.error === 'string', 'connection test rejects unreachable target')

  r = await call('PUT', '/connection', { databaseUrl: 'mysql://u@127.0.0.1/x' })
  assert(r.status === 400, 'non-postgres URL rejected')
}

// ---------- Phase B: page-saved but unreachable PG -> advanced degraded ----------
{
  writeFileSync(`${DIR_B}/connection.json`, JSON.stringify({ databaseUrl: 'postgres://u@127.0.0.1:59998/x' }), { mode: 0o600 })
  const call = await boot(`${DIR_B}/connection.json`, 'postgres://postgres@127.0.0.1:59998/nope')

  let r = await call('GET', '/health')
  assert(r.status === 200 && r.data.ok === false && r.data.mode === 'advanced' && r.data.connected === false,
    'page-saved unreachable PG boots advanced-degraded')
  assert(typeof r.data.error === 'string' && r.data.error.length > 0, 'error message surfaced')

  r = await call('GET', '/scenarios')
  assert(r.status === 503, 'management routes 503-guarded while advanced-disconnected')

  r = await call('GET', '/connection')
  assert(r.status === 200 && r.data.source === 'page' && r.data.connected === false, 'connection state readable offline')
  assert(r.data.filePath === `${DIR_B}/connection.json`, 'config file path reported')

  r = await call('PUT', '/connection', { databaseUrl: 'postgres://u@127.0.0.1:59998/y' })
  assert(r.status === 400, 'update rejects unreachable target')

  // Recovery without a database: switch back to the basic edition.
  r = await call('POST', '/storage/mode', { mode: 'advanced' })
  assert(r.status === 400, 'storage/mode rejects "advanced" (upgrade goes through /connection)')

  r = await call('POST', '/storage/mode', { mode: 'basic' })
  assert(r.status === 200 && r.data.storage.mode === 'basic', 'downgrade to basic recovers the plugin without restart')

  r = await call('GET', '/scenarios')
  assert(r.status === 200, 'management routes work again after downgrade')
}

console.log('\nEDITION BOOT TEST OK')
process.exit(0)
