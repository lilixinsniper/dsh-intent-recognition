/** zh/en copy dictionaries for the settings section. */

export const zh = {
  nav: '意图识别',
  panel: '意图识别',
  title: '意图识别',
  intro: '五层意图识别流水线：规则硬过滤 → 向量检索 → Jev 概率精判 → 轻量微调 → LLM 结构化兜底。基础版（本地存储）开箱即用，高级版（PostgreSQL + pgvector）解锁向量检索。',
  tabIntents: '意图管理',
  tabModels: '模型配置',
  tabServices: '服务管理',
  tabVector: '向量检索',
  tabConnection: '数据库',
}

export const en = {
  nav: 'Intent Recognition',
  panel: 'Intent Recognition',
  title: 'Intent Recognition',
  intro: 'Five-layer intent pipeline: rule filter → vector retrieval → Jev scoring → fine-tuned arbitration → LLM structured fallback. Basic edition (local storage) works out of the box; the advanced edition (PostgreSQL + pgvector) unlocks vector retrieval.',
  tabIntents: 'Intents',
  tabModels: 'Models',
  tabServices: 'Services',
  tabVector: 'Vector Lab',
  tabConnection: 'Database',
}
