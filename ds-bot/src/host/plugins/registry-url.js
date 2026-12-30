// Default plugin registry URL and offline fallback snapshot for DS Bot's plugin panel.
// The URL can be overridden via DS_BOT_PLUGIN_REGISTRY for self-hosted registries or testing.

export const DEFAULT_PLUGIN_REGISTRY_URL = 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json'

export function defaultRegistryUrl(env = process.env) {
  const override = String(env?.DS_BOT_PLUGIN_REGISTRY ?? '').trim()
  return override || DEFAULT_PLUGIN_REGISTRY_URL
}

// Offline snapshot of curated DS Bot ecosystem plugins from Fei-Craft/ds-bot-plugins
// used when offline or before the official registry has been fetched. Built-in Bot
// Browser ships out of the box, so no external Playwright/CDP MCP browser presets
// are bundled by default.
export const BUNDLED_PLUGIN_CATALOG = Object.freeze([
  Object.freeze({
    id: 'dsh:dsbot-starboard',
    name: 'Starboard',
    description: 'A live DS Bot collaboration board for DeepSeek Harness: active tasks, private delegations, waiting relationships, and native Bot avatars.',
    author: 'HEKI111',
    version: '0.2.4',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'collaboration', 'dashboard', 'starboard'],
    toolPrefixes: [],
    install: {
      packageName: 'dsbot-starboard',
      spec: 'dsbot-starboard@0.2.4',
    },
    homepage: 'https://github.com/HEKI111/dsbot-starboard',
    repository: 'https://github.com/HEKI111/dsbot-starboard',
    locales: {
      zh: {
        name: 'Starboard',
        description: 'DS Bot 实时协作星图：展示活跃任务、私聊委派、等待关系和原生 Bot 形象。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:ds-headbot',
    name: 'DS Headbot',
    description: 'Multi-team manager for DeepSeek Harness and DS Bot: run and manage multiple independent DSH + DS Bot instances with audited team communication and Feishu support.',
    author: 'idaydayup2023',
    version: '0.4.33',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'multi-team', 'manager', 'feishu'],
    toolPrefixes: [],
    install: {
      packageName: 'ds-headbot',
      spec: 'github:idaydayup2023/ds-headbot#71dea84e40ecac69d0891d91700b39528ed9083d',
    },
    homepage: 'https://github.com/idaydayup2023/ds-headbot',
    repository: 'https://github.com/idaydayup2023/ds-headbot',
    locales: {
      zh: {
        name: 'DS Headbot',
        description: '基于同一 DSH 环境管理多个并行 DS Bot 团队实例的上层管理插件，支持跨团队审计通信与飞书接入。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsh-enhance',
    name: 'DSH Enhance',
    description: 'Markdown themes, select-text annotations with pins, file and link context menus, and dual-app UI enhancements for DeepSeek Harness and DS Bot.',
    author: 'laughmaker',
    version: '0.4.3',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsh-plugin', 'markdown', 'annotation', 'ui', 'sidebar'],
    toolPrefixes: [],
    install: {
      packageName: 'dsh-enhance',
      spec: 'dsh-enhance@0.4.3',
    },
    homepage: 'https://github.com/laughmaker/dsh-enhance',
    repository: 'https://github.com/laughmaker/dsh-enhance',
    locales: {
      zh: {
        name: 'DSH Enhance',
        description: '为 DeepSeek Harness 与 DS Bot 提供 Markdown 排版主题、划词批注、文件与链接菜单及双端界面增强。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsh-reflex',
    name: 'DSH Reflex',
    description: 'Layered reflex arc for DS Bot: low-cost L0 fact collection and L1 local decision scoring that wakes L2 Bots only when attention is needed.',
    author: 'onesmash',
    version: '0.12.0',
    category: 'tools',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsh-plugin', 'reflex', 'watchdog', 'event-driven', 'wake'],
    toolPrefixes: [],
    install: {
      packageName: 'dsh-reflex',
      spec: 'dsh-reflex@0.12.0',
    },
    homepage: 'https://github.com/onesmash/dsh-reflex',
    repository: 'https://github.com/onesmash/dsh-reflex',
    locales: {
      zh: {
        name: 'DSH Reflex',
        description: '为 DS Bot 增加三层反射弧：低开销 L0 事实采集与 L1 本地决策打分，仅在值得关注时唤醒 L2 Bot。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsbot-channel',
    name: 'DSBot Channel',
    description: 'Message gateway plugin for DS Bot that bridges events from external platforms into a Bot and routes replies back to the source conversation.',
    author: 'zerodegress',
    version: '0.7.1',
    category: 'tools',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'channel', 'gateway', 'messaging'],
    toolPrefixes: [],
    install: {
      packageName: 'dsbot-channel',
      spec: 'dsbot-channel@0.7.1',
    },
    homepage: 'https://github.com/zerodegress/dsbot-channel',
    repository: 'https://github.com/zerodegress/dsbot-channel',
    locales: {
      zh: {
        name: 'DSBot Channel',
        description: 'DS Bot 消息网关插件：将多外部平台消息事件接入 Bot，并将回复精准路由回原会话。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsh-mnemon',
    name: 'DSH Mnemon',
    description: 'Composable, view-based memory system for DeepSeek Harness and DS Bot with local runtime memory, project documents, pluggable memory spaces, and self-evolving skills.',
    author: 'omdsh-dev',
    version: '0.5.72',
    category: 'data',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['memory', 'dsh-plugin', 'mnemon', 'context', 'knowledge', 'skills'],
    toolPrefixes: [],
    install: {
      packageName: 'dsh-mnemon',
      spec: 'dsh-mnemon@0.5.72',
    },
    homepage: 'https://github.com/omdsh-dev/dsh-mnemon',
    repository: 'https://github.com/omdsh-dev/dsh-mnemon',
    locales: {
      zh: {
        name: 'DSH Mnemon',
        description: '面向 DeepSeek Harness 与 DS Bot 的可组合分层记忆系统，开箱提供本地运行时记忆、项目档案、可插拔记忆空间与自进化技能。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:everos-dsh-plugin',
    name: 'EverOS Memory',
    description: 'Automatic cross-session Markdown-native memory for DeepSeek Harness with pre-step recall and turn capture. Requires a local EverOS service (uv tool install everos && everos init).',
    author: 'EverMind-AI',
    version: '0.2.0',
    category: 'data',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['memory', 'dsh-plugin', 'everos', 'context', 'markdown'],
    toolPrefixes: [],
    install: {
      packageName: '@everos-ai/dsh-plugin',
      spec: '@everos-ai/dsh-plugin@0.2.0',
    },
    homepage: 'https://github.com/EverMind-AI/plugins/tree/main/dsh',
    repository: 'https://github.com/EverMind-AI/plugins',
    locales: {
      zh: {
        name: 'EverOS 记忆',
        description: '面向 DeepSeek Harness 的跨会话 Markdown 原生自动记忆插件，支持每轮前自动召回与回合捕获。需先在本地安装并初始化 EverOS 服务（uv tool install everos && everos init）。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:nowledge-mem-deepseek-harness',
    name: 'Nowledge Mem (nmem)',
    description: 'Cross-tool graph-augmented memory layer for DeepSeek Harness with startup context, prompt-time recall, MCP memory tools, and turn-end thread capture. Requires local nmem CLI and Nowledge Mem service (or remote NMEM_MCP_URL).',
    author: 'Nowledge Labs',
    version: '0.2.6',
    category: 'data',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['memory', 'dsh-plugin', 'nmem', 'nowledge-mem', 'knowledge-graph', 'mcp'],
    toolPrefixes: [],
    install: {
      packageName: 'nowledge-mem-deepseek-harness',
      spec: 'github:nowledge-co/nowledge-mem-deepseek-harness#38e82312c02b9e7a84f90ec558621a0a0f814c6c',
    },
    homepage: 'https://mem.nowledge.co/docs/integrations/deepseek-harness',
    repository: 'https://github.com/nowledge-co/nowledge-mem-deepseek-harness',
    locales: {
      zh: {
        name: 'Nowledge Mem (nmem)',
        description: '跨工具知识图谱记忆层插件，提供会话启动上下文注入、提问时记忆召回、MCP 记忆工具与回合结束线程捕获。需先安装本地 nmem CLI 与 Nowledge Mem 服务（或配置远程 NMEM_MCP_URL）。',
      },
    },
  }),
])
