/**
 * Panel root: page header + segmented tabs over the five management pages.
 *
 * Tab order follows the setup flow: 意图管理 → 模型配置 → 服务管理（即可用）
 * → 向量检索（高级版）→ 数据库（存储与版本）. The basic edition (local file
 * storage) shows an intro banner, locks the vector lab behind an upgrade
 * explainer, and guides first-run users with a three-step onboarding strip.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from './api.ts'
import { ConnectionTab } from './ConnectionTab.tsx'
import { IntentsTab } from './IntentsTab.tsx'
import { ModelsTab } from './ModelsTab.tsx'
import { ServicesTab } from './ServicesTab.tsx'
import { VectorTab } from './VectorTab.tsx'

type Tab = 'intents' | 'models' | 'services' | 'vector' | 'connection'

export interface AppProps {
  t: (key: string) => string
}

interface Health {
  ok: boolean
  connected: boolean
  mode?: 'basic' | 'advanced'
  vector?: boolean
  source?: string
  error?: string
}

const BANNER_KEY = 'ir-basic-banner-dismissed'

export function App({ t }: AppProps) {
  const [tab, setTab] = useState<Tab>('intents')
  const [health, setHealth] = useState<Health | null>(null)
  const [serviceCount, setServiceCount] = useState<number | null>(null)
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    try { return localStorage.getItem(BANNER_KEY) === '1' } catch { return false }
  })

  const refreshHealth = useCallback(() => {
    api
      .get<Health>('/health')
      .then(h => {
        setHealth(h)
        if (h.connected) {
          api.get<{ services: unknown[] }>('/services')
            .then(d => setServiceCount(d.services.length))
            .catch(() => {})
        }
      })
      .catch(() => setHealth({ ok: false, connected: false, error: '后端接口不可达' }))
  }, [])
  useEffect(refreshHealth, [refreshHealth])

  const basic = health?.mode === 'basic'
  const advancedDown = health !== null && health.mode === 'advanced' && !health.connected

  const badge = health === null ? null : basic ? (
    <span className="ir-badge on" title="数据保存在本机配置文件，开箱即用；不含层2 向量检索">
      ● 基础版 · 本地存储
    </span>
  ) : health.connected ? (
    <span className="ir-badge running" title={health.error}>
      ● 高级版 · 数据库已连接
    </span>
  ) : (
    <span className="ir-badge err" title={health.error}>
      ● 数据库未连接
    </span>
  )

  return (
    <div className="ir-page">
      <header className="ir-page-header">
        <div className="ir-page-heading">
          <h2 className="ir-page-title">{t('title')}</h2>
          <p className="ir-page-sub">{t('intro')}</p>
        </div>
        {badge}
      </header>

      {advancedDown && tab !== 'connection' && (
        <div className="ir-banner err">
          <span>
            PostgreSQL 未连接{health?.error ? `：${health.error}` : ''}
            。高级版数据保存在数据库中，修复连接后自动恢复；也可以到「数据库」页切回基础版（本地数据不受影响）。
          </span>
          <button className="ir-btn" onClick={() => setTab('connection')}>
            去处理
          </button>
        </div>
      )}

      {basic && !bannerDismissed && (
        <div className="ir-banner info">
          <span>
            当前为<b>基础版</b>：配置保存在本机文件，开箱即用，无需数据库。基础版不包含层2 向量检索（依赖
            PostgreSQL + pgvector）；需要时到「数据库」页保存一个 PostgreSQL 连接即可升级为高级版，
            <b>已有配置会自动迁移，无需重建</b>。
          </span>
          <button className="ir-btn" onClick={() => setTab('connection')}>
            了解升级
          </button>
          <button
            className="ir-btn"
            onClick={() => {
              setBannerDismissed(true)
              try { localStorage.setItem(BANNER_KEY, '1') } catch { /* ignore */ }
            }}
          >
            知道了
          </button>
        </div>
      )}

      {health?.connected && serviceCount === 0 && (
        <div className="ir-card pad ir-guide">
          <div className="ir-card-title">
            <span>快速上手：三步即可使用</span>
          </div>
          <div className="ir-steps">
            <div className="ir-step">
              <span className="ir-step-no">1</span>
              <div>
                <b>意图管理</b>
                <div className="ir-muted">创建业务场景，添加意图（名称 / 编码 / 示例 / 关键词），支持 Excel 批量导入</div>
                <button className="ir-link" onClick={() => setTab('intents')}>去配置意图 →</button>
              </div>
            </div>
            <div className="ir-step">
              <span className="ir-step-no">2</span>
              <div>
                <b>模型配置</b>
                <div className="ir-muted">添加 Jev（层3）/ LLM（层5）等模型；Jev 扩展配置可一键 AI 生成</div>
                <button className="ir-link" onClick={() => setTab('models')}>去添加模型 →</button>
              </div>
            </div>
            <div className="ir-step">
              <span className="ir-step-no">3</span>
              <div>
                <b>服务管理</b>
                <div className="ir-muted">创建服务并点「运行」：Agent 对话自动识别意图并执行路由，也可走 API 调用</div>
                <button className="ir-link" onClick={() => setTab('services')}>去创建服务 →</button>
              </div>
            </div>
          </div>
        </div>
      )}

      <nav className="ir-tabs">
        {(['intents', 'models', 'services', 'vector', 'connection'] as const).map(k => (
          <button key={k} className={`ir-tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {t(k === 'intents' ? 'tabIntents' : k === 'models' ? 'tabModels' : k === 'services' ? 'tabServices' : k === 'vector' ? 'tabVector' : 'tabConnection')}
            {k === 'vector' && basic ? ' 🔒' : ''}
          </button>
        ))}
      </nav>

      {tab === 'intents' && <IntentsTab mode={health?.mode ?? 'advanced'} />}
      {tab === 'models' && <ModelsTab mode={health?.mode ?? 'advanced'} />}
      {tab === 'services' && <ServicesTab mode={health?.mode ?? 'advanced'} />}
      {tab === 'vector' && <VectorTab basic={basic} onUpgrade={() => setTab('connection')} />}
      {tab === 'connection' && <ConnectionTab onChanged={refreshHealth} />}
    </div>
  )
}
