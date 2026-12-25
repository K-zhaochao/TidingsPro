const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService, prepareRadarDeliveryMarkdown, radarQualityGate } = require('../../src/main/app-service');


function configureRadar(service) {
  service.store.updateSettings({
    ai: {
      endpoint: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'test-model',
      outputLanguage: '简体中文'
    },
    brief: {
      autoGenerateEnabled: true,
      dailyTime: '09:00',
      style: 'editorial',
      forumCommentEnhancement: false
    }
  });
  const disclosure = service.getAiProviderDisclosure('brief');
  service.grantAiProviderConsent({ scene: 'brief', fingerprint: disclosure.fingerprint });
  const feed = service.store.upsertFeed({
    category: '技术',
    title: 'Daily Radar Test',
    xmlUrl: 'https://example.com/feed.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'daily-radar-entry',
    title: 'A concrete engineering change',
    sourceTitle: 'Daily Radar Test',
    type: 'articles',
    link: 'https://example.com/post',
    publishedAt: new Date().toISOString(),
    summary: 'The release documents a concrete compatibility boundary and a verified migration step.',
    text: 'The release documents a concrete compatibility boundary and a verified migration step.'
  }]);
}

function aiResponse(markdown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content: markdown } }],
      usage: { total_tokens: 7 }
    })
  };
}

test('delivery normalization removes unsafe event hype and maps every signal to its theme without another AI call', () => {
  const references = [
    {
      ref: 1,
      title: 'Deepsec – static security analyzer for Python',
      excerpt: 'Deepsec inspects Python code for security risks.',
      editorialFlags: ['no_release_event_in_evidence']
    },
    {
      ref: 2,
      title: 'Traceforce runtime monitoring',
      excerpt: 'Traceforce monitors AI application connections.',
      editorialFlags: ['no_release_event_in_evidence']
    },
    {
      ref: 3,
      title: 'Mayor announces AI image disclosure recommendations',
      excerpt: 'The mayor announced recommendations including disclosure requirements for AI images.',
      editorialFlags: ['announcement_only_not_launched']
    }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# 安全工具发布与政策上线',
    '## 核心动向',
    '1. Traceforce运行监控 [2]',
    '2. Deepsec推出静态分析能力 [1]',
    '## 重点主题',
    '### 静态分析',
    '> **核心判断：Deepsec推出静态分析能力 [1]**',
    '- Deepsec推出静态分析能力 [1]',
    '### 运行监控',
    '> **核心判断：Traceforce监控AI应用连接 [2]**',
    '- Traceforce监控AI应用连接 [2]',
    '### AI图像政策上线',
    '> **核心判断：市长推出AI图像披露新规 [3]**',
    '- 市长上线AI图像披露新规 [3]',
    '## 值得细看',
    '- Deepsec显著解决Python安全问题 [1]'
  ].join('\n'), references, '简体中文');

  assert.doesNotMatch(normalized, /推出|上线|显著解决/);
  assert.match(normalized, /^1\..*\[1\]$/m);
  assert.match(normalized, /^2\..*\[2\]$/m);
  assert.match(normalized, /^3\..*\[3\]$/m);
  assert.match(normalized, /^### AI 图像披露建议$/mi);
  assert.match(normalized, /Deepsec是否值得接入，关键看检测覆盖、误报与集成边界/);
  assert.match(normalized, /AI 图像披露建议的适用对象与政策状态仍需核实/);
  assert.doesNotMatch(normalized, /房产广告/);
  assert.doesNotMatch(normalized, /^## 值得细看\s*$/m);
  const signalBody = normalized.match(/## 核心动向\n([\s\S]*?)\n## 重点主题/)?.[1] || '';
  assert.equal((signalBody.match(/\[1\]/g) || []).length, 1);
  assert.equal((signalBody.match(/\[2\]/g) || []).length, 1);
  assert.equal((signalBody.match(/\[3\]/g) || []).length, 1);
});

test('delivery normalization keeps singleton navigation concise and drops title-only Worth noise', () => {
  const references = [
    {
      ref: 1,
      title: 'Running Qwen3.6-35B-A3B on Apple Silicon with 16 GB memory',
      excerpt: 'The report records local inference on a 16 GB Apple Silicon machine.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'Gleam Is Now on Tangled',
      excerpt: '',
      evidenceLevel: 'title_only'
    },
    {
      ref: 3,
      title: 'Deepsec',
      excerpt: 'A security harness for finding vulnerabilities in your codebase.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 4,
      title: 'Harness Engineering',
      excerpt: 'A field guide and agent context bundle for agent engineering.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 5,
      title: 'CISA Field Guide for Ransomware Incident Response',
      excerpt: 'The guide covers containment, credential rotation, recovery, and reporting.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 6,
      title: 'LLM Evaluation Field Guide',
      excerpt: 'Benchmark design, hallucination measurement, and regression-testing procedures for production models.',
      evidenceLevel: 'excerpt'
    }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# Apple Silicon适配的大模型运行方案',
    '## 核心动向',
    '1. Qwen可在16GB设备运行 [1]',
    '## 重点主题',
    '### Apple Silicon适配的大模型运行方案',
    '> **核心判断：Qwen可在16GB设备运行 [1]**',
    '- Qwen可在16GB设备运行 [1]',
    '## 值得细看',
    '- Gleam Is Now on Tangled [2]',
    '- Deepsec [3]',
    '- Qwen给出本机推理配置 [1]'
  ].join('\n'), references, '简体中文');

  assert.match(normalized, /^### Qwen3\.6-35B-A3B 本机推理$/m);
  assert.match(normalized, /^1\. Qwen3\.6-35B-A3B 本机推理 \[1\]$/m);
  assert.match(normalized, /^> \*\*核心判断：Qwen3\.6-35B-A3B是否适合本机部署，关键看内存、存储与吞吐边界 \[1\]\*\*$/m);
  assert.doesNotMatch(normalized, /Gleam Is Now on Tangled/);
  assert.doesNotMatch(normalized, /^- Deepsec \[3\]$/m);
  assert.equal((normalized.match(/Qwen可在16GB设备运行/g) || []).length, 1);

  const localized = prepareRadarDeliveryMarkdown([
    '# Harness Engineering',
    '## 核心动向',
    '1. Harness Engineering [4]',
    '## 重点主题',
    '### Harness Engineering',
    '> **核心判断：Harness Engineering收录Agent工程资料 [4]**',
    '- Harness Engineering收录Agent工程资料 [4]'
  ].join('\n'), [references[3]], '简体中文');
  assert.match(localized, /^### Harness Engineering Agent能力$/m);
  assert.match(localized, /^1\. Harness Engineering Agent能力 \[4\]$/m);

  const pruned = prepareRadarDeliveryMarkdown([
    '# 安全工具与工程资料',
    '## 核心动向',
    '1. Deepsec [3]',
    '2. Harness Engineering [4]',
    '3. CISA勒索事件响应指南 [5]',
    '4. LLM生产评测指南 [6]',
    '## 重点主题',
    '### Deepsec',
    '> **核心判断：Deepsec检查Python代码漏洞 [3]**',
    '- Deepsec检查Python代码漏洞 [3]',
    '### Harness Engineering',
    '> **核心判断：Harness Engineering收录Agent工程资料 [4]**',
    '- Harness Engineering收录anthology、field guide和agent context bundle [4]',
    '### CISA勒索事件响应指南',
    '> **核心判断：CISA指南覆盖遏制、凭证轮换与恢复 [5]**',
    '- CISA指南覆盖遏制、凭证轮换、恢复和报告 [5]',
    '### LLM生产评测指南',
    '> **核心判断：LLM评测需覆盖幻觉指标与生产回归 [6]**',
    '- 指南包含benchmark设计、幻觉度量和生产回归测试 [6]'
  ].join('\n'), references.slice(2), '简体中文');
  assert.doesNotMatch(pruned, /Harness Engineering/);
  assert.match(pruned, /CISA勒索事件响应指南/);
  assert.match(pruned, /LLM生产评测指南/);
  assert.equal((pruned.match(/^### /gm) || []).length, 3);
  assert.equal((pruned.match(/^\d+\. /gm) || []).length, 3);
});

test('delivery decisions stay grounded for policy, WebRTC, and speculative hardware evidence', () => {
  const references = [
    {
      ref: 1,
      title: 'Mayor announces new recommendations for tenants',
      excerpt: 'The recommendations include disclosure requirements for AI images in real-estate listings.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'Browser P2P file transfer with WebRTC',
      excerpt: 'A peer-to-peer browser file-transfer tool implemented with WebRTC.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 3,
      title: 'AMD GFX1250 references appear in LLVM commits',
      excerpt: 'The identifiers in LLVM commits are treated as speculation, not official specifications.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 4,
      title: 'A visual catalog of classic Mac designs',
      excerpt: 'A vintage Mac visual catalog.',
      evidenceLevel: 'excerpt'
    }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# 政策、传输与硬件线索',
    '## 核心动向',
    '1. 房产广告披露建议 [1]',
    '2. WebRTC文件传输 [2]',
    '3. AMD GFX1250线索 [3]',
    '## 重点主题',
    '### 房产广告披露建议',
    '> **核心判断：房产广告披露建议 [1]**',
    '- 新建议包含AI图像披露要求 [1]',
    '### WebRTC文件传输',
    '> **核心判断：WebRTC文件传输 [2]**',
    '- 浏览器工具使用WebRTC点对点传输文件 [2]',
    '### AMD GFX1250硬件线索',
    '> **核心判断：AMD GFX1250硬件线索 [3]**',
    '- LLVM提交出现AMD GFX1250标识 [3]',
    '## 值得细看',
    '- 经典Mac视觉目录 [4]'
  ].join('\n'), references, '简体中文');

  assert.match(normalized, /^### 房产广告 AI 披露建议$/m);
  assert.match(normalized, /房产广告 AI 披露建议的适用对象与政策状态仍需核实/);
  assert.match(normalized, /采用价值取决于跨浏览器兼容与大文件稳定性/);
  assert.match(normalized, /AMD GFX1250只能作为硬件路线线索，不等同于正式规格/);
  assert.doesNotMatch(normalized, /经典Mac视觉目录/);
});

test('delivery collapses broad mixed themes to one strong cited object without a review call', () => {
  const references = [
    {
      ref: 1,
      title: 'Launch HN: Traceforce runtime monitoring',
      excerpt: 'Traceforce monitors AI application connections.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'Local model runner',
      excerpt: 'The runner executes a local model with a documented memory boundary.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 3,
      title: 'Voice agent toolkit',
      excerpt: 'The toolkit connects a voice interface to an agent workflow.',
      evidenceLevel: 'excerpt'
    }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# AI Agent工具功能拓展',
    '## 核心动向',
    '1. AI Agent工具功能拓展 [1] [2] [3]',
    '## 重点主题',
    '### AI Agent工具生态扩展',
    '> **核心判断：多类AI Agent工具扩展了能力边界 [1] [2] [3]**',
    '- Traceforce监控AI应用连接 [1]',
    '- 本地模型运行器记录内存边界 [2]',
    '- 语音工具连接Agent工作流 [3]'
  ].join('\n'), references, '简体中文');

  assert.match(normalized, /^### Traceforce 部署边界$/m);
  assert.match(normalized, /^1\. Traceforce 部署边界 \[1\]$/m);
  assert.match(normalized, /部署与回滚边界 \[1\]/);
  assert.doesNotMatch(normalized, /AI Agent工具生态扩展|本地模型运行器|语音工具/);
});

test('delivery replaces a title-only mixed theme with one unused full-evidence source', () => {
  const references = [
    { ref: 1, title: 'Claude Code Deletes Your Context History from Your Device After 30 Days', excerpt: '', evidenceLevel: 'title_only' },
    { ref: 2, title: 'Claude Code has a hardcoded instruction telling Opus 5 not to use subagents', excerpt: '', evidenceLevel: 'title_only' },
    { ref: 3, title: 'Claude Code Cut Their System Prompt by 80%. Does That Work for Small Models Too?', excerpt: '', evidenceLevel: 'title_only' },
    {
      ref: 4,
      title: 'Jack Dorsey launches Buzz to combine team chat, AI agents and Git hosting',
      excerpt: 'Hacker News 热度 376，评论 212。Buzz combines team chat, AI agents, and Git hosting.',
      evidenceLevel: 'excerpt'
    }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# Claude Code功能调整',
    '## 核心动向',
    '1. Claude Code功能调整 [1] [2] [3]',
    '## 重点主题',
    '### Claude Code功能调整',
    '> **核心判断：Claude Code同时调整历史、子代理和系统提示 [1] [2] [3]**',
    '- Claude Code会在30天后删除本地历史 [1]',
    '- Claude Code限制一个模型使用子代理 [2]',
    '- Claude Code压缩系统提示 [3]'
  ].join('\n'), references, '简体中文');

  assert.match(normalized, /^### .*Buzz.*$/m);
  assert.match(normalized, /^1\. .*Buzz.*\[4\]$/m);
  assert.match(normalized, /\[4\]/);
  assert.doesNotMatch(normalized, /\[(?:1|2|3)\]|历史|子代理|系统提示/);
});

test('delivery keeps the PyPI 14-day publishing rule out of model-deployment advice', () => {
  const reference = {
    ref: 1,
    title: 'PyPI Blog: Releases now reject new files after 14 days',
    excerpt: 'PyPI rejects uploads to releases older than 14 days. The policy followed compromised packages including LiteLLM, and its API semantics are not standardized.',
    evidenceLevel: 'excerpt'
  };
  const normalized = prepareRadarDeliveryMarkdown([
    '# PyPI安全政策更新',
    '## 核心动向',
    '1. PyPI安全政策更新 [1]',
    '## 重点主题',
    '### PyPI安全政策更新',
    '> **核心判断：now是否适合本机部署，关键看内存、存储与吞吐边界 [1]**',
    '- PyPI拒绝向超过14天的版本上传新文件，相关API语义尚未标准化 [1]'
  ].join('\n'), [reference], '简体中文');

  assert.match(normalized, /发布团队应先核实 PyPI 14 天上传限制、受影响版本与 API 语义/);
  assert.doesNotMatch(normalized, /本机部署|内存、存储与吞吐/);
});

test('delivery attributes a vendor-sourced world-first model claim', () => {
  const reference = {
    ref: 39,
    title: 'Kimi-K3 Releases on HuggingFace 7/27',
    excerpt: "K3 is the world's first open 3T-class model, designed for long-horizon coding, knowledge work, and reasoning.",
    evidenceLevel: 'excerpt'
  };
  const normalized = prepareRadarDeliveryMarkdown([
    '# Kimi-K3模型',
    '## 值得细看',
    '- **Kimi-K3：3T级开源大模型**：Moonshot AI的Kimi-K3是全球首个3T级开源前沿模型，面向长周期编码、知识工作与推理场景 [39]'
  ].join('\n'), [reference], '简体中文');
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references: [reference]
  }, normalized);

  assert.match(normalized, /\*\*Kimi-K3：3T级开源大模型\*\*：项目方称/);
  assert.deepEqual(gate?.overconfidentEffectClaims || [], []);
});

test('delivery rewrites an unsupported breakthrough heading from its single source', () => {
  const reference = {
    ref: 124,
    title: 'Running a 28.9M parameter LLM on an $8 microcontroller',
    excerpt: 'The article documents memory and runtime constraints for a microcontroller deployment.',
    evidenceLevel: 'excerpt'
  };
  const normalized = prepareRadarDeliveryMarkdown([
    '# 开源大模型边缘部署技术突破',
    '## 核心动向',
    '1. 开源大模型边缘部署技术突破 [124]',
    '## 重点主题',
    '### 开源大模型边缘部署技术突破',
    '> **核心判断：应核实部署边界 [124]**',
    '- Running a 28.9M parameter LLM on an $8 microcontroller [124]'
  ].join('\n'), [reference], '简体中文');

  assert.doesNotMatch(normalized.match(/^#.+$/m)?.[0] || '', /突破/);
  assert.doesNotMatch(normalized.match(/^###.+$/m)?.[0] || '', /突破/);
});

test('delivery removes an unsupported Apple Vision Pro open-test event', () => {
  const reference = {
    ref: 6,
    title: 'Show HN: 3D music visualization on Apple Vision Pro',
    excerpt: 'Try it here using a preview invite and provide feedback on music-reactive experiences.',
    evidenceLevel: 'excerpt',
    editorialFlags: ['no_release_event_in_evidence']
  };
  const normalized = prepareRadarDeliveryMarkdown([
    '# Apple Vision Pro应用',
    '## 值得细看',
    '- **Apple Vision Pro 3D音乐可视化应用**：开放测试，支持音乐响应式体验，用户可反馈需求 [6]'
  ].join('\n'), [reference], '简体中文');
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references: [reference]
  }, normalized);

  assert.match(normalized, /Apple Vision Pro 应用提供 3D 音乐可视化体验/);
  assert.doesNotMatch(normalized, /开放测试/);
  assert.deepEqual(gate?.unsupportedEventClaims || [], []);
});

test('delivery removes an unsupported unfixed status while preserving the cited duration', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# TP-Link Kasa安全记录',
    '## 值得细看',
    '- TP-Link Kasa摄像头存在6年未修复的未认证UDP泄露GPS漏洞 [1]'
  ].join('\n'), [{
    ref: 1,
    title: 'TP-Link Kasa cameras leaked home GPS via unauthenticated UDP for 6 years',
    excerpt: 'Independent IoT security research and vulnerability disclosure.',
    evidenceLevel: 'excerpt'
  }], '简体中文');

  assert.match(normalized, /持续 6 年/);
  assert.doesNotMatch(normalized, /未修复/);
});

test('delivery keeps coding agents out of model inference and preserves hyphenated product names', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# 工具与安全边界',
    '## 核心动向',
    '1. Juggler coding agent [1]',
    '2. TP-Link Kasa安全漏洞 [2]',
    '3. Qwen3.6本机推理 [4]',
    '4. 开源AI模型Soofi S [5]',
    '## 重点主题',
    '### Juggler coding agent',
    '> **核心判断：Juggler coding agent [1]**',
    '- Juggler采用Finder式多列界面并支持分支会话 [1]',
    '### TP-Link Kasa安全漏洞',
    '> **核心判断：TP-Link Kasa安全漏洞 [2]**',
    '- Kasa EC71通过未认证UDP传输GPS数据 [2]',
    '### Qwen3.6本机推理',
    '> **核心判断：Qwen3.6本机推理 [4]**',
    '- Qwen3.6在16 GB M1 Pro上使用SSD流式MoE推理 [4]',
    '### 开源AI模型Soofi S',
    '> **核心判断：Soofi是否适合本机部署，关键看内存、存储与吞吐边界 [5]**',
    '- S报告性能/资源边界变化 [5]',
    '## 值得细看',
    '- BambooGrid – Open-source web UI for power grid modeling and power flow [3]'
  ].join('\n'), [
    {
      ref: 1,
      title: 'Show HN: Juggler – an open-source GUI coding agent',
      excerpt: 'Juggler is an AI code agent with a Finder-style UI and tool approvals.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'TP-Link Kasa cameras leaked home GPS via unauthenticated UDP for 6 years',
      excerpt: 'Independent IoT security research and vulnerability disclosure.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 3,
      title: 'BambooGrid – Open-source web UI for power grid modeling and power flow',
      excerpt: 'Open-source web UI for power grid modeling and power flow.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 4,
      title: 'Show HN: Qwen3.6-35B-A3B on a 16 GB M1 Pro with SSD-streamed MoE',
      excerpt: 'The inference engine also includes tool calling and a coding agent.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 5,
      title: 'German AI consortium releases Soofi S, an open 30B model that tops benchmarks',
      excerpt: '',
      evidenceLevel: 'title_only'
    }
  ], '简体中文');

  assert.match(normalized, /^### Juggler Agent能力$/m);
  assert.match(normalized, /Juggler是否值得接入，关键看工具权限与模型兼容性 \[1\]/);
  assert.doesNotMatch(normalized, /Juggler 本机推理|Juggler是否适合本机部署/);
  assert.match(normalized, /^### TP-Link Kasa安全漏洞$/m);
  assert.match(normalized, /TP-Link Kasa的修复优先级取决于影响范围与可用缓解措施 \[2\]/);
  assert.doesNotMatch(normalized, /核心判断：TP的修复优先级/);
  assert.match(normalized, /^### Qwen3.6本机推理$/m);
  assert.match(normalized, /Qwen3.6-35B-A3B \/ 16 GB M1 Pro是否适合本机部署，关键看内存、存储与吞吐边界 \[4\]/);
  assert.doesNotMatch(normalized, /Soofi|\[5\]/);
  assert.doesNotMatch(normalized, /BambooGrid|Open-source web UI/);
});

test('delivery rewrites single-source marketing copy to a grounded LM Studio fact', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# LM Studio Bionic',
    '## 核心动向',
    '1. LM Studio Bionic [1]',
    '## 重点主题',
    '### LM Studio Bionic',
    '> **核心判断：使用者应先核实LM Studio Bionic的数据范围与隐私边界 [1]**',
    '- 该工具可用于编码、研究及文件处理等任务，用户可选择本地模型或云端模型处理复杂任务，且不会将用户数据用于训练 [1]'
  ].join('\n'), [{
    ref: 1,
    title: 'LM Studio introduces Bionic for open models',
    excerpt: 'Bionic supports local or cloud models and states zero data retention.',
    evidenceLevel: 'excerpt'
  }], '简体中文');

  assert.match(normalized, /LM Studio Bionic支持本地或云端模型，并声明其数据留存边界 \[1\]/);
  assert.doesNotMatch(normalized, /处理复杂任务/);
});

test('delivery localizes an English singleton and keeps the model plus hardware object', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# On-chain与本机推理',
    '## 核心动向',
    '1. On-chain Agent能力 [1]',
    '2. GB M1 Pro 本机推理 [2]',
    '## 重点主题',
    '### On-chain Agent能力',
    '> **核心判断：On-chain Agent能力 [1]**',
    '- On-chain bond market where the issuers are AI agents [1]',
    '### GB M1 Pro 本机推理',
    '> **核心判断：GB M1 Pro 本机推理 [2]**',
    '- Qwen3.6-35B-A3B在16 GB M1 Pro上运行SSD流式MoE推理 [2]'
  ].join('\n'), [
    {
      ref: 1,
      title: 'On-chain bond market where the issuers are AI agents',
      excerpt: 'On-chain bond market where the issuers are AI agents.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'Show HN: Qwen3.6-35B-A3B on a 16 GB M1 Pro with SSD-streamed MoE',
      excerpt: 'The project records SSD-streamed inference on a 16 GB M1 Pro.',
      evidenceLevel: 'excerpt'
    }
  ], '简体中文');

  assert.match(normalized, /链上债券市场由 AI Agent 作为发行方 \[1\]/);
  assert.doesNotMatch(normalized, /where the issuers are/);
  assert.match(normalized, /^### Qwen3\.6-35B-A3B \/ 16 GB M1 Pro 本机推理$/m);
});

test('delivery gives Libretto a concrete Playwright heading instead of a generic boundary', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# Libretto PR 关键边界',
    '## 核心动向',
    '1. Libretto PR 关键边界 [1]',
    '## 重点主题',
    '### Libretto PR 关键边界',
    '> **核心判断：Libretto PR agents适用范围待核实 [1]**',
    '- Libretto PR agents可自动修复Playwright脚本并创建GitHub PR [1]'
  ].join('\n'), [{
    ref: 1,
    title: 'Libretto PR agents automatically repair Playwright scripts',
    excerpt: 'A TypeScript library creates GitHub PRs to repair failing Playwright scripts.',
    evidenceLevel: 'excerpt'
  }], '简体中文');

  assert.match(normalized, /^### Libretto PR agents 自动修复 Playwright$/m);
  assert.doesNotMatch(normalized, /Libretto PR 关键边界/);
});

test('delivery keeps the HN product name and localizes an English Worth line', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# AI安全工具',
    '## 核心动向',
    '1. YC S26安全边界 [1]',
    '## 重点主题',
    '### YC S26安全边界',
    '> **核心判断：YC S26是否值得接入 [1]**',
    '- Traceforce provides security monitoring [1]',
    '## 值得细看',
    '- iMessage is the best interface, so I built TypeScript SDK for it [2]'
  ].join('\n'), [
    {
      ref: 1,
      title: 'Launch HN: Traceforce (YC S26) – Company-wide security monitoring for AI apps',
      excerpt: 'Traceforce provides visibility and runtime security monitoring for AI apps.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 2,
      title: 'iMessage is the best interface, so I built TypeScript SDK for it',
      excerpt: 'The project provides a TypeScript SDK for building iMessage integrations.',
      evidenceLevel: 'excerpt'
    }
  ], '简体中文');

  assert.match(normalized, /^### Traceforce 安全边界$/m);
  assert.match(normalized, /^1\. Traceforce 安全边界 \[1\]$/m);
  assert.doesNotMatch(normalized, /YC S26是否值得接入|iMessage is the best interface/);
  assert.match(normalized, /iMessage.*TypeScript SDK.*\[2\]/);
});

test('delivery replaces a duplicate model-family theme with a high-value different family', () => {
  const references = [
    { ref: 1, title: 'Qwen3.8 local model inference', excerpt: 'Qwen3.8 records a local inference configuration.', evidenceLevel: 'excerpt' },
    { ref: 2, title: 'Qwen3.6 on Apple Silicon', excerpt: 'Qwen3.6 runs on a 16 GB M1 Pro with SSD-streamed MoE.', evidenceLevel: 'excerpt' },
    { ref: 3, title: 'Launch HN: Traceforce (YC S26) – Security monitoring for AI apps', excerpt: 'Traceforce provides runtime security monitoring and vulnerability detection.', evidenceLevel: 'excerpt' },
    { ref: 4, title: 'Libretto PR agents for Playwright repair', excerpt: 'Libretto PR agents repair Playwright failures.', evidenceLevel: 'excerpt' }
  ];
  const normalized = prepareRadarDeliveryMarkdown([
    '# 模型与安全工具',
    '## 核心动向',
    '1. Libretto PR agents [4]',
    '2. Qwen3.8 本机推理 [1]',
    '3. Qwen3.6 本机推理 [2]',
    '## 重点主题',
    '### Libretto PR agents 自动修复 Playwright',
    '> **核心判断：核实Libretto PR适用边界 [4]**',
    '- Libretto PR agents修复Playwright失败 [4]',
    '### Qwen3.8 本机推理',
    '> **核心判断：核实Qwen3.8运行边界 [1]**',
    '- Qwen3.8记录本机推理配置 [1]',
    '### Qwen3.6 本机推理',
    '> **核心判断：核实Qwen3.6运行边界 [2]**',
    '- Qwen3.6在Apple Silicon运行 [2]',
    '## 值得细看',
    '- Traceforce提供AI应用安全监控与漏洞检测 [3]'
  ].join('\n'), references, '简体中文');

  assert.equal((normalized.match(/^### Qwen/gm) || []).length, 1);
  assert.match(normalized, /^### Traceforce 安全边界$/m);
  assert.doesNotMatch(normalized.match(/## 值得细看[\s\S]*/)?.[0] || '', /Traceforce/);
});

test('delivery rebuilds a missing core when multi-source evidence shares one decision topic', () => {
  const normalized = prepareRadarDeliveryMarkdown([
    '# AI安全工具',
    '## 核心动向',
    '1. SafeAI static risk analyzer [1] [2]',
    '## 重点主题',
    '### SafeAI – Open-Source Static AI Risk Analyzer for AI Agents',
    'SafeAI – Open-Source Static AI Risk Analyzer for AI Agents [2]',
    '- Traceforce提供AI应用运行时风险检测 [1]',
    '- SafeAI提供AI Agent静态风险分析 [2]'
  ].join('\n'), [
    { ref: 1, title: 'Launch HN: Traceforce – Security monitoring for AI apps', excerpt: 'Runtime security monitoring and vulnerability detection for AI apps.', evidenceLevel: 'excerpt' },
    { ref: 2, title: 'SafeAI – Open-Source Static AI Risk Analyzer for AI Agents', excerpt: 'Static security analysis for AI agents.', evidenceLevel: 'excerpt' }
  ], '简体中文');

  assert.match(normalized, /^### Traceforce与SafeAI 安全检测对比$/m);
  assert.match(normalized, /^> \*\*核心判断：Traceforce与SafeAI的公开能力边界不同，安全团队应对照检测覆盖、误报与集成范围安排评估顺序 \[1\] \[2\]\*\*$/m);
  assert.doesNotMatch(normalized, /^SafeAI – Open-Source/m);
  assert.equal((normalized.match(/^[-*]\s+/gm) || []).length, 2);
});

test('runtime defaults to delivery mode, makes one model request, and never rejects editorial structure', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return aiResponse([
      '# 工程边界',
      '## 核心动向',
      '1. **兼容边界已记录**',
      '## 重点主题',
      '### 兼容边界',
      '> **核心判断：兼容边界已记录 [1]**',
      '- 兼容边界已记录 [1]',
      '[不安全链接](javascript:alert(1))'
    ].join('\n'));
  };
  try {
    const service = new TidingsService(fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-delivery-radar-')));
    await service.init();
    configureRadar(service);
    const result = await service.generateUnreadBrief({
      view: 'articles',
      generationTrigger: 'manual',
      qualityMode: 'release'
    });

    assert.equal(calls, 1);
    assert.equal(result.brief.promptInput.qualityMode, 'delivery');
    assert.equal(result.brief.promptInput.qualityPassed, null);
    assert.equal(result.brief.read, true);
    assert.match(result.brief.markdown, /\[1\]/);
    assert.match(result.brief.markdown, /^1\. 兼容边界 \[1\]$/m);
    assert.doesNotMatch(result.brief.markdown, /\[99\]|javascript:/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('scheduled generation creates unread all and article radars once per local day', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return aiResponse('# 工程边界\n\n## 核心动向\n1. **兼容边界已记录** [1]');
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-scheduled-radar-'));
    const service = new TidingsService(dir);
    await service.init();
    configureRadar(service);
    service.store.updateSettings({ data: { radarHistoryLimit: 1 } });
    const now = new Date();
    now.setHours(10, 0, 0, 0);

    const first = await service.runScheduledRadarIfDue({ now, views: ['all', 'articles'] });
    assert.deepEqual(first.results.map((item) => item.status), ['generated', 'generated']);
    assert.equal(calls, 2);
    assert.equal(service.data.briefs.filter((brief) => brief.generationTrigger === 'scheduled').length, 1);
    assert.ok(service.data.briefs.filter((brief) => brief.generationTrigger === 'scheduled').every((brief) => brief.read === false));
    assert.equal(service.store.hasScheduledRadarSuccess(first.dateKey, 'all'), true);
    assert.equal(service.store.hasScheduledRadarSuccess(first.dateKey, 'articles'), true);

    const reloaded = new TidingsService(dir);
    await reloaded.init();
    const second = await reloaded.runScheduledRadarIfDue({ now, views: ['all', 'articles'] });
    assert.deepEqual(second.results.map((item) => item.status), ['already-generated', 'already-generated']);
    assert.equal(calls, 2);

    const brief = reloaded.data.briefs.find((item) => item.view === 'articles');
    assert.equal(reloaded.buildSnapshot().articles.articles.items[0].unread, true);
    reloaded.markRead(brief.id, true);
    assert.equal(reloaded.data.briefs.find((item) => item.id === brief.id).read, true);
    assert.equal(reloaded.buildSnapshot().articles.articles.items[0].unread, false);
  } finally {
    global.fetch = originalFetch;
  }
});


test('scheduled generation rejects an unavailable AI provider before scanning unread entries', async () => {
  const service = new TidingsService(fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-scheduled-radar-provider-')));
  await service.init();
  service.store.updateSettings({ brief: { autoGenerateEnabled: true, dailyTime: '09:00' } });
  Object.defineProperty(service.data, 'entries', {
    configurable: true,
    get() {
      throw new Error('scheduled Radar scanned entries before validating its provider');
    }
  });
  const now = new Date();
  now.setHours(10, 0, 0, 0);

  const result = await service.runScheduledRadarIfDue({ now, views: ['articles'] });

  assert.equal(result.ok, false);
  assert.equal(result.retryNeeded, true);
  assert.deepEqual(result.results, [{
    view: 'articles',
    status: 'failed',
    code: 'AI_PROVIDER_DISABLED'
  }]);
});

test('does not join or mark a manual generation as scheduled success', async () => {
  const service = new TidingsService(fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-identity-')));
  await service.init();
  configureRadar(service);
  let releaseManual;
  service.generateUnreadBriefOnce = () => new Promise((resolve) => { releaseManual = resolve; });

  const manual = service.generateUnreadBrief({ view: 'articles' });
  await Promise.resolve();
  const now = new Date();
  now.setHours(10, 0, 0, 0);
  const scheduled = await service.runScheduledRadarIfDue({ now, views: ['articles'] });

  assert.equal(scheduled.retryNeeded, true);
  assert.equal(scheduled.results[0].status, 'failed');
  assert.equal(scheduled.results[0].code, 'RADAR_GENERATION_BUSY');
  assert.equal(service.store.hasScheduledRadarSuccess(scheduled.dateKey, 'articles'), false);

  releaseManual({ brief: { id: 'manual-brief', generationTrigger: 'manual' }, usage: 0 });
  await manual;
  assert.equal(service.store.hasScheduledRadarSuccess(scheduled.dateKey, 'articles'), false);
});
