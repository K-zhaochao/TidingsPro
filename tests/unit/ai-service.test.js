const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../../src/main/ai-service');

test('normalizes endpoint paths without corrupting query parameters', () => {
  assert.equal(
    ai.normalizeEndpoint('https://example.com/api/v3/?region=cn#ignored'),
    'https://example.com/api/v3/chat/completions?region=cn'
  );
  assert.equal(
    ai.normalizeEndpoint('https://example.com/api/v3/chat/completions/?region=cn&max_tokens=2048'),
    'https://example.com/api/v3/chat/completions?region=cn&max_tokens=2048'
  );
  assert.equal(
    ai.normalizeEndpoint('https://example.com/v1/?region=cn', 'anthropic-compatible'),
    'https://example.com/v1/messages?region=cn'
  );
  assert.equal(
    ai.normalizeEndpoint('https://example.com/v1/messages/?region=cn', 'anthropic-compatible'),
    'https://example.com/v1/messages?region=cn'
  );
  assert.equal(
    ai.normalizeEndpoint('http://127.0.0.1:8080', 'anthropic-compatible'),
    'http://127.0.0.1:8080/v1/messages'
  );
});

test('uses the configured Electron provider transport so AI follows the system proxy', async () => {
  const calls = [];
  ai.configureProviderFetch(async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'proxy ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  try {
    const result = await ai.testConnection({
      ai: { endpoint: 'https://api.example.com/v1', apiKey: 'key', model: 'model' }
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
    assert.equal(calls[0].options.redirect, 'manual');
  } finally {
    ai.configureProviderFetch(null);
  }
});

test('accepts HTTP endpoints while rejecting unsupported protocols and URL credentials', () => {
  assert.equal(
    ai.normalizeEndpoint('http://api.example.com/v1'),
    'http://api.example.com/v1/chat/completions'
  );
  assert.throws(
    () => ai.normalizeEndpoint('https://user:pass@api.example.com/v1'),
    (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
  );
  for (const endpoint of [
    'https://api.example.com/v1?api_key=secret',
    'https://api.example.com/v1?accessToken=secret',
    'https://api.example.com/v1?sessionToken=secret'
  ]) {
    assert.throws(
      () => ai.normalizeEndpoint(endpoint),
      (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
    );
  }
  assert.throws(
    () => ai.normalizeEndpoint('file:///tmp/provider'),
    (error) => error.code === 'AI_ENDPOINT_INVALID'
  );
});

test('uses stable provider response errors and strips sensitive details', async () => {
  const originalFetch = global.fetch;
  const settings = { ai: { endpoint: 'https://example.com/v1', apiKey: 'key', model: 'model' } };
  try {
    global.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'api_key=private-value' } }) });
    await assert.rejects(
      () => ai.testConnection(settings),
      (error) => error.code === 'AI_PROVIDER_HTTP_ERROR' && error.status === 401 && error.details === ''
    );
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>not json</html>' });
    await assert.rejects(
      () => ai.testConnection(settings),
      (error) => error.code === 'AI_PROVIDER_INVALID_RESPONSE'
    );
    assert.equal(ai.safeProviderDetails('model unavailable in region ' + 'x'.repeat(300)).length, 180);
  } finally {
    global.fetch = originalFetch;
  }
});

test('allows keyless local OpenAI-compatible providers and still requires remote credentials', async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] })
    };
  };
  try {
    const result = await ai.testConnection({
      ai: {
        providers: [{
          id: 'local',
          provider: 'lmstudio',
          endpoint: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          model: 'gemma3:4b'
        }],
        activeProviderId: 'local'
      }
    });
    assert.equal(result.ok, true);
    assert.equal(request.url, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(request.options.headers.authorization, undefined);
    assert.equal(request.options.redirect, 'manual');
    await assert.rejects(
      () => ai.testConnection({
        ai: {
          providers: [{
            id: 'remote',
            provider: 'openai-compatible',
            endpoint: 'http://api.example.com/v1',
            apiKey: '',
            model: 'model'
          }],
          activeProviderId: 'remote'
        }
      }),
      (error) => error.code === 'AI_PROVIDER_CONFIG_INCOMPLETE'
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses model defaults for an empty Temperature and sends an explicitly configured zero', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.model === 'default-only-model' && Object.hasOwn(body, 'temperature')) {
      return Response.json({ error: {
        message: "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported."
      } }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  const provider = {
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'default-only-model',
    temperature: null,
    providerOptions: { temperature: 0.5, max_completion_tokens: 200 }
  };
  const settings = { ai: { providers: [provider] } };

  assert.equal((await ai.testConnection(settings)).message, 'ok');
  assert.equal(Object.hasOwn(requests[0], 'temperature'), false);
  assert.equal(requests[0].max_completion_tokens, 200);

  provider.model = 'custom-temperature-model';
  provider.temperature = 0;
  assert.equal((await ai.testConnection(settings)).message, 'ok');
  assert.equal(requests[1].temperature, 0);
  assert.equal(requests.length, 2);
});

test('follows at most three manual redirects and never crosses origin', async () => {
  const originalFetch = global.fetch;
  let redirectCancels = 0;
  const response = (status, location = '') => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'location' ? location : null },
    body: status >= 300 && status < 400 ? { cancel: async () => { redirectCancels += 1; } } : undefined,
    json: async () => ({ choices: [{ message: { content: 'ok' } }] })
  });
  try {
    const calls = [];
    global.fetch = async (url) => {
      calls.push(url);
      if (calls.length === 1) return response(307, '/edge/chat/completions');
      return response(200);
    };
    await ai.testConnection({ ai: { endpoint: 'https://api.example.com/v1', apiKey: 'key', model: 'model' } });
    assert.deepEqual(calls, [
      'https://api.example.com/v1/chat/completions',
      'https://api.example.com/edge/chat/completions'
    ]);

    global.fetch = async () => response(307, 'https://attacker.example/chat/completions');
    await assert.rejects(
      () => ai.testConnection({ ai: { endpoint: 'https://api.example.com/v1', apiKey: 'key', model: 'model' } }),
      (error) => error.code === 'AI_REDIRECT_CROSS_ORIGIN'
    );

    global.fetch = async (_url) => response(307, '/next');
    await assert.rejects(
      () => ai.testConnection({ ai: { endpoint: 'https://api.example.com/v1', apiKey: 'key', model: 'model' } }),
      (error) => error.code === 'AI_REDIRECT_LIMIT'
    );
    assert.equal(redirectCancels, 6);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses the large-corpus density contract without Worth or Quick filler quotas', async () => {
  const originalFetch = global.fetch;
  let systemPrompt = '';
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    systemPrompt = body.messages[0].content;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    await ai.briefUnread({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-supplement-input',
        mode: 'worth',
        sourceCorpusSize: 200,
        references: Array.from({ length: 36 }, (_, index) => ({ ref: index + 1, title: `条目 ${index + 1}` }))
      }
    }, { phase: 'supplement' });

    assert.match(systemPrompt, /3-8 条列表/);
    assert.doesNotMatch(systemPrompt, /1-3 条列表/);

    await ai.briefUnread({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-supplement-input',
        mode: 'quick',
        sourceCorpusSize: 200,
        references: Array.from({ length: 24 }, (_, index) => ({ ref: index + 1, title: `条目 ${index + 1}` }))
      }
    }, { phase: 'supplement' });
    assert.match(systemPrompt, /0-5 条 Markdown 列表/);
    assert.match(systemPrompt, /没有.*独立价值时返回空字符串/);
    assert.doesNotMatch(systemPrompt, /至少使用 8 个不同|最低长度|至少包含/);

    await ai.briefUnread({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-supplement-input',
        mode: 'themes',
        sourceCorpusSize: 50,
        references: [{ ref: 1, title: '强证据', excerpt: '详细摘录', evidenceLevel: 'excerpt' }]
      }
    }, { phase: 'supplement' });
    assert.match(systemPrompt, /excerpt.*full_text.*强证据/);
    assert.match(systemPrompt, /title_only.*严禁.*单条主题/);
    assert.match(systemPrompt, /只写一条证据项/);

    await ai.briefUnread({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: 'English' }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-supplement-input',
        mode: 'themes',
        sourceCorpusSize: 200,
        references: [
          { ref: 1, title: 'Evidence one', excerpt: 'Detailed evidence one', evidenceLevel: 'excerpt' },
          { ref: 2, title: 'Evidence two', excerpt: 'Detailed evidence two', evidenceLevel: 'full_text' }
        ]
      }
    }, { phase: 'supplement' });
    assert.match(systemPrompt, /Prefer a multi-reference Theme.*genuinely coherent references/);
    assert.match(systemPrompt, /no coherent pair exists.*singleton Theme.*evidenceLevel=excerpt.*evidenceLevel=full_text/);
    assert.match(systemPrompt, /evidenceLevel=title_only must never form a singleton Theme/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps the lower-level AI client independent from main-process activation gates', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: '连接已经建立' } }],
      usage: { total_tokens: 7 }
    })
  });
  try {
    const result = await ai.testConnection({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.message, '连接已经建立');
    assert.equal(result.usage, 7);
  } finally {
    global.fetch = originalFetch;
  }
});

test('routes scenes to configured providers and merges custom request params', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, request) => {
    calls.push({ url, request, body: JSON.parse(request.body) });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '译文' } }],
        usage: { total_tokens: 8 }
      })
    };
  };
  try {
    const result = await ai.translateText({
      ai: {
        providers: [
          {
            id: 'summary-provider',
            name: 'Summary Model',
            endpoint: 'https://summary.example.com/api/v3',
            apiKey: 'summary-key',
            model: 'summary-model',
            temperature: 0.7,
            providerOptions: { top_p: 0.8 }
          },
          {
            id: 'translate-provider',
            name: 'Translate Model',
            endpoint: 'https://translate.example.com/openai',
            apiKey: 'translate-key',
            model: 'translate-model',
            headers: { 'x-client-name': 'tidings-test' },
            temperature: 0.3,
            providerOptions: { thinking: { type: 'disabled' }, max_tokens: 2000 }
          }
        ],
        sceneProviders: {
          translate: 'translate-provider',
          summary: 'summary-provider',
          chat: 'summary-provider',
          brief: 'summary-provider'
        },
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, 'hello', '简体中文');

    assert.equal(result.text, '译文');
    assert.equal(calls[0].url, 'https://translate.example.com/openai/chat/completions');
    assert.equal(calls[0].request.headers.authorization, 'Bearer translate-key');
    assert.equal(calls[0].request.headers['content-type'], 'application/json');
    assert.equal(calls[0].request.headers['x-client-name'], 'tidings-test');
    assert.equal(calls[0].body.model, 'translate-model');
    assert.equal(calls[0].body.temperature, 0.3);
    assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
    assert.equal(calls[0].body.max_tokens, 2000);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses the native Messages contract for Anthropic-compatible providers', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, request) => {
    calls.push({ url, request, body: JSON.parse(request.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'message',
        content: [
          { type: 'text', text: '连接' },
          { type: 'tool_use', id: 'tool-1', name: 'ignored' },
          { type: 'text', text: '成功' }
        ],
        usage: {
          input_tokens: 11,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens: 5
        }
      })
    };
  };
  try {
    const result = await ai.testConnection({
      ai: {
        providers: [{
          id: 'anthropic-local',
          provider: 'anthropic-compatible',
          endpoint: 'http://127.0.0.1:8080/v1',
          apiKey: '',
          model: 'local-claude',
          providerOptions: { top_p: 0.8 }
        }],
        activeProviderId: 'anthropic-local'
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.message, '连接成功');
    assert.equal(result.usage, 21);
    assert.equal(calls[0].url, 'http://127.0.0.1:8080/v1/messages');
    assert.equal(calls[0].request.headers.authorization, undefined);
    assert.equal(calls[0].request.headers['x-api-key'], undefined);
    assert.equal(calls[0].request.headers['anthropic-version'], '2023-06-01');
    assert.equal(calls[0].request.headers['content-type'], 'application/json');
    assert.equal(calls[0].body.system, '你是 Tidings 的连通性测试助手。');
    assert.deepEqual(calls[0].body.messages, [{ role: 'user', content: '请只回复 ok。' }]);
    assert.equal(calls[0].body.max_tokens, 4096);
    assert.equal(calls[0].body.top_p, 0.8);
    assert.equal(Object.hasOwn(calls[0].body, 'temperature'), false);
    assert.equal(calls[0].body.stream, false);

    await ai.testConnection({
      ai: {
        providers: [{
          id: 'anthropic-remote',
          provider: 'anthropic-compatible',
          endpoint: 'http://api.example.com/v1/messages',
          apiKey: 'anthropic-key',
          model: 'claude-model',
          temperature: 0,
          providerOptions: { max_tokens: 1200 }
        }],
        activeProviderId: 'anthropic-remote'
      }
    });
    assert.equal(calls[1].url, 'http://api.example.com/v1/messages');
    assert.equal(calls[1].request.headers['x-api-key'], 'anthropic-key');
    assert.equal(calls[1].request.headers.authorization, undefined);
    assert.equal(calls[1].body.max_tokens, 1200);
    assert.equal(calls[1].body.temperature, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sends structured AI radar input with detail constraints', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    calls.push(body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '# Tidings 信息雷达' } }],
        usage: { total_tokens: 12 }
      })
    };
  };
  try {
    const result = await ai.briefUnread({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-input',
        view: 'articles',
        stats: { analyzed: 200 },
        preferencesSnapshot: { focusTopics: ['AI 编程'] },
        references: [
          { ref: 1, title: 'AI 编程工具', type: 'articles', editorialFlags: ['no_release_event_in_evidence'] },
          { ref: 3, title: "Mayor says landlords can't use AI", excerpt: 'The mayor announced recommendations including disclosure requirements for AI images.' }
        ]
      }
    }, { view: 'articles', style: 'editorial' });

    assert.equal(result.content, '# Tidings 信息雷达');
    assert.match(calls[0].messages[0].content, /适中/);
    assert.match(calls[0].messages[0].content, /信息雷达/);
    assert.match(calls[0].messages[0].content, /不要使用“日报”“简报”/);
    assert.match(calls[0].messages[0].content, /1600-2600/);
    assert.match(calls[0].messages[0].content, /没有最低字数和最低引用数/);
    assert.match(calls[0].messages[0].content, /快速扫过 0-5 条/);
    assert.doesNotMatch(calls[0].messages[0].content, /18-40|非空白字符不少于|最低引用数[^。]*[1-9]/);
    assert.match(calls[0].messages[0].content, /核心判断/);
    assert.match(calls[0].messages[0].content, /不要输出.*“本次覆盖”/);
    assert.doesNotMatch(calls[0].messages[0].content, /## 本次覆盖/);
    assert.match(calls[0].messages[0].content, /禁止|不能|不允许/);
    assert.match(calls[0].messages[1].content, /tidings-ai-radar-input/);
    assert.match(calls[0].messages[1].content, /AI 编程工具/);
    assert.match(calls[0].messages[1].content, /最终输出硬约束/);
    assert.match(calls[0].messages[1].content, /核心动向每条严格为.*\[n\]/);
    assert.match(calls[0].messages[1].content, /值得细看只能写 3-8 条/);
    assert.match(calls[0].messages[1].content, /严禁 ###、引用块、核心判断/);
    const userPayload = JSON.parse(calls[0].messages[1].content);
    assert.match(userPayload.finalOutputConstraints, /引用\[3\].*只能写“建议\/披露要求”/);
    assert.doesNotMatch(userPayload.references[1].title, /can't use/i);
    assert.match(userPayload.references[1].title, /recommendations.*disclosure requirements/i);
    assert.ok(userPayload.references[1].editorialFlags.includes('policy_excerpt_overrides_title'));
    assert.deepEqual(userPayload.topicGroups, []);
    assert.match(userPayload.finalOutputConstraints, /宽泛桶严禁成主题/);
    assert.match(userPayload.finalOutputConstraints, /禁止只写“存在\/被开发\/被收录\/被分析\/有延迟情况”/);
    assert.equal(Object.hasOwn(calls[0], 'temperature'), false);
    assert.equal(calls[0].max_tokens, undefined);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses configured output language for AI radar and chat prompts', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    calls.push(body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: body.stream ? '' : '# Tidings AI Radar' } }],
        usage: { total_tokens: 12 }
      })
    };
  };
  const settings = {
    ai: {
      endpoint: 'https://example.com/api/v3',
      apiKey: 'test-key',
      model: 'test-model',
      outputLanguage: 'English',
      tokenUsed: 0,
      tokenLimit: 0
    }
  };
  try {
    await ai.briefUnread(settings, {
      modelInput: {
        kind: 'tidings-ai-radar-input',
        view: 'articles',
        references: [{ ref: 1, title: 'AI tools', type: 'articles' }]
      }
    }, { view: 'articles', style: 'editorial' });
    assert.match(calls[0].messages[0].content, /Write the entire output in English/);
    assert.match(calls[0].messages[0].content, /AI Radar/);
    assert.match(calls[0].messages[0].content, /One-line Overview/);
    assert.doesNotMatch(calls[0].messages[0].content, /一句话概览|信息雷达|日报|简报/);

    await ai.chat(settings, {
      title: 'Article',
      text: 'Body',
      body: [{ t: 'p', zh: 'Body' }]
    }, 'What matters?');
    assert.match(calls[1].messages[0].content, /Answer in English/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('guards radar trend language, attribution, event semantics and corpus-sized sections', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    calls.push(JSON.parse(request.body));
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '# Radar' } }],
        usage: { total_tokens: 1 }
      })
    };
  };
  const settings = (outputLanguage) => ({
    ai: {
      endpoint: 'https://example.com/api/v3',
      apiKey: 'test-key',
      model: 'test-model',
      outputLanguage,
      tokenUsed: 0,
      tokenLimit: 0
    }
  });
  const run = (outputLanguage, count) => ai.briefUnread(settings(outputLanguage), {
    modelInput: {
      kind: 'tidings-ai-radar-input',
      view: 'articles',
      stats: { analyzed: count },
      references: [{ ref: 1, title: 'Evidence', excerpt: 'Evidence' }]
    }
  }, { view: 'articles', style: 'editorial' });

  try {
    await run('简体中文', 50);
    await run('简体中文', 180);
    await run('English', 50);
    await run('English', 180);

    const zh50 = calls[0].messages[0].content;
    const zh180 = calls[1].messages[0].content;
    const en50 = calls[2].messages[0].content;
    const en180 = calls[3].messages[0].content;

    assert.match(zh50, /本次扫描出现\/收录了 X.*不等于“行业趋势”/);
    assert.match(zh50, /没有时间序列时.*持续、聚焦、凸显、形成生态、行业关注/);
    assert.match(zh50, /作者认为.*该研究得出.*厂商称/);
    assert.match(zh50, /offer\/bid\/proposal.*不得改写成“已收购”/);
    assert.match(zh50, /announce\/preview\/public beta.*不得改写成“正式发布、交付或收购”/);
    assert.match(zh50, /开发者工具与技术实践.*开源技术与模型动态/);
    assert.match(zh50, /同一个用户决策问题/);
    assert.match(zh50, /“核心动向”.*不得换句话复述.*核心判断/);
    assert.match(zh50, /短语料自适应合同.*核心动向 1-4 条.*重点主题 1-4 个/);
    assert.match(zh50, /核心动向数必须等于实际重点主题数/);
    assert.match(zh50, /excerpt.*full_text.*title_only.*严禁构成单条主题/);
    assert.match(zh50, /H1.*min\(2, 实际重点主题数\)/);
    assert.match(zh50, /Apple生态工具与兼容方案/);
    assert.match(zh50, /值得细看.*高价值事实.*通用行动模板.*一次性小工具/);
    assert.match(zh50, /H1 只用 2-3 个最终具体主题名.*绝不能以“动态、资讯、雷达、报告、简报”或其组合结尾/);
    assert.match(zh50, /“值得细看”保留 1-6 条；“快速扫过”可省略且最多 5 条/);
    assert.match(zh180, /“值得细看”必须保留 3-8 条；“快速扫过”可省略，最多 5 条/);
    assert.match(zh180, /H1.*min\(2, actualThemeCount\).*不超过 32/);
    assert.match(zh180, /核心动向 3-5 条.*重点主题 3-5 个.*优先使用真正同对象的多来源.*强证据构成 singleton/);

    assert.match(en50, /appeared in this scan.*not an industry trend/);
    assert.match(en50, /Without time-series evidence.*continuing, focused on, highlights, forming an ecosystem, or attracting industry attention/);
    assert.match(en50, /the author argues.*the study concludes.*the vendor says/);
    assert.match(en50, /offer, bid, or proposal.*never as a completed acquisition/);
    assert.match(en50, /Announce, preview, or public beta.*never rewrite it as released, shipped, delivered, or acquired/);
    assert.match(en50, /Developer Tools and Technical Practices.*Open-source Technology and Model Updates/);
    assert.match(en50, /same user decision question/);
    assert.match(en50, /Key Signals.*must not paraphrase.*Core judgment/);
    assert.match(en50, /ADAPTIVE SHORT-CORPUS CONTRACT.*1-4 Key Signals.*1-4 coherent Key Themes/);
    assert.match(en50, /Key Signals must equal the actual number of Key Themes/);
    assert.match(en50, /evidenceLevel=excerpt.*evidenceLevel=full_text.*title_only.*never form a singleton Theme/);
    assert.match(en50, /H1.*min\(2, actual Key Theme count\)/);
    assert.match(en50, /brand\/ecosystem buckets/);
    assert.match(en50, /Worth Reading should lead with.*high-value fact.*never append generic advice/);
    assert.match(en50, /H1 must contain only 2-3 concrete final Theme names.*never end with Updates, News, Radar, Report, Brief/);
    assert.match(en50, /Worth Reading must contain 1-6 items.*Quick Scan is optional.*0-5/);
    assert.match(en180, /Worth Reading must contain 3-8 items.*Quick Scan is optional.*0-5/);
    assert.match(en180, /H1.*(?:be at most|stay within) 32/);
    assert.match(en180, /3-5 Key Signals.*3-5 coherent Key Themes.*no coherent pair exists.*strong singleton/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('expands the 400-item radar contract with cross-batch coverage and source conclusions', async () => {
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, request) => {
    requestBody = JSON.parse(request.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '# 高密度雷达' } }],
        usage: { total_tokens: 1 }
      })
    };
  };
  try {
    await ai.briefUnread({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        outputLanguage: '简体中文'
      }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-merge-input',
        view: 'articles',
        stats: { analyzed: 400 },
        outputTargets: {
          worthReadingMinimum: 11,
          worthReadingTarget: 16
        },
        batchSummaries: [
          { batchIndex: 1, content: '候选 [1]' },
          { batchIndex: 4, content: '候选 [301]' }
        ],
        references: [
          { ref: 1, title: '第一批结论', excerpt: '作者认为第一批结论成立。', evidenceLevel: 'excerpt' },
          { ref: 301, title: '第四批结论', excerpt: '研究给出第四批关键结论。', evidenceLevel: 'full_text' }
        ]
      }
    }, { view: 'articles', style: 'editorial', phase: 'merge', totalBatches: 4 });

    const systemPrompt = requestBody.messages[0].content;
    const userPayload = JSON.parse(requestBody.messages[1].content);
    assert.match(systemPrompt, /2600-4200/);
    assert.match(systemPrompt, /值得细看 11-16 条/);
    assert.match(systemPrompt, /全部 batchSummaries|逐批建立候选清单/);
    assert.match(systemPrompt, /原文观点、研究结论、重要数字或适用边界/);
    assert.match(systemPrompt, /最重要的条目按 3-5 个具体主题分组/);
    assert.match(systemPrompt, /\*\*具体标题\*\*.*一到两句简明概括/);
    assert.match(userPayload.finalOutputConstraints, /值得细看只能写 11-16 条/);
    assert.match(userPayload.finalOutputConstraints, /原文观点、关键结论、重要数字或适用边界/);
    assert.match(userPayload.finalOutputConstraints, /\*\*具体标题\*\*.*一到两句高密度中文/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('puts global no-release and short-corpus singleton rules in the final user contract', async () => {
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, request) => {
    requestBody = JSON.parse(request.body);
    return {
      ok: true,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '# Radar' } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    await ai.briefUnread({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' }
    }, {
      modelInput: {
        kind: 'tidings-ai-radar-input',
        view: 'articles',
        stats: { analyzed: 50 },
        references: [
          { ref: 4, title: 'Static tool', excerpt: 'A tool with a bounded capability.', editorialFlags: ['no_release_event_in_evidence'] },
          { ref: 5, title: 'Different product', excerpt: 'Another independent product.' }
        ]
      }
    }, { view: 'articles' });
    const payload = JSON.parse(requestBody.messages[1].content);
    assert.match(payload.finalOutputConstraints, /全局引用规则.*\[4\].*整句严禁出现.*发布\/推出\/上线\/问世/);
    assert.match(payload.finalOutputConstraints, /短语料.*默认每个只用一个引用/);
    assert.match(payload.finalOutputConstraints, /不同产品名.*无效主题.*移入值得细看/);
    assert.deepEqual(payload.topicGroups, []);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps radar themes evidence-coherent across main, batch, and merge prompts', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    calls.push(JSON.parse(request.body));
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '# Radar' } }], usage: { total_tokens: 1 } })
    };
  };
  const run = (outputLanguage, phase) => ai.briefUnread({
    ai: {
      endpoint: 'https://example.com/api/v3',
      apiKey: 'test-key',
      model: 'test-model',
      outputLanguage,
      tokenUsed: 0,
      tokenLimit: 0
    }
  }, {
    modelInput: {
      kind: phase === 'batch' ? 'tidings-ai-radar-batch-input' : 'tidings-ai-radar-input',
      view: 'articles',
      stats: { analyzed: 50 },
      references: [
        { ref: 1, title: 'A proposal for tool restrictions', excerpt: 'The author calls for a restriction.' },
        { ref: 2, title: 'An unrelated open-source model', excerpt: 'The project publishes model weights.' }
      ],
      batchSummaries: phase === 'merge' ? ['candidate one', 'candidate two'] : undefined
    }
  }, { view: 'articles', style: 'editorial', phase });

  try {
    for (const language of ['简体中文', 'English']) {
      await run(language, undefined);
      await run(language, 'batch');
      await run(language, 'merge');
      await run(language, 'repair');
    }
    const [zhMain, zhBatch, zhMerge, zhRepair, enMain, enBatch, enMerge, enRepair] = calls.map((call) => call.messages[0].content);

    assert.match(zhMain, /同一事件、同一产品或同一条具体技术链路/);
    assert.match(zhMain, /仅共享“AI\/开源\/工具\/趋势(?:\/[^”]+)*”等宽泛词不是共同对象/);
    assert.match(zhMain, /异质来源不得进入重点主题.*值得细看.*快速扫过.*宁可减少主题也不要硬拼/);
    assert.match(zhMain, /开发者工具\/AI Agent相关\/实用方案\/技术进展.*不是共同对象/);
    assert.match(zhMain, /主题优先只选 2-3 个真正同对象或同链路的来源/);
    assert.match(zhMain, /连续枚举多个不同产品.*最强 strong singleton.*值得细看/);
    assert.match(zhMain, /每个事实句都必须.*句末.*两句包含不同事实时必须分别引用/);
    assert.match(zhMain, /recommend\/propose\/call for\/draft.*不得升级成已出台的规则、强制要求、政策或禁令/);
    assert.match(zhMain, /核心动向.*重点主题顺序一致.*复用该主题的一条引用.*导航/);
    assert.match(zhMain, /每个主题必须先.*核心判断.*证据 bullet.*singleton 恰好 1 条.*多来源主题 2-3 条/);
    assert.match(zhMain, /核心判断只写引用直接支持的具体变化和明确适用对象/);
    assert.match(zhMain, /优化、保护、提供参考、需排查、应关注、优先核实.*来源未明确提出/);
    assert.match(zhMain, /title_only.*逐字语义贴合标题.*发布、上线、更新、推出、支持.*价值、风险/);
    assert.match(zhMain, /数字事实.*excerpt.*同一个数字.*只有标题有数字仍不得/);
    assert.match(zhMain, /重点主题绝不超过 4 个.*第 5 个及之后的候选必须进入“值得细看”.*政策条目 \+ 硬件周年/);
    assert.match(zhMain, /核心动向.*只写“对象 \+ 发生了什么”.*可参考、值得、建议/);
    assert.match(zhMain, /> \*\*核心判断：证据事实 \[n\]\*\*.*- 证据事实 \[n\].*禁止只加粗“核心判断”标签/);
    assert.match(zhMain, /完全、始终、最新、前瞻、未修复.*excerpt.*同一个原词/);
    assert.match(zhMain, /主题数量不必到 4 个.*具体、可行动.*纯观点争议、历史周年和弱相关教程/);
    assert.match(zhMain, /快速扫过.*完全可以省略.*title_only、低价值新奇项和字体制作.*禁止为凑栏目填充/);
    assert.match(zhBatch, /共同对象键.*同一事件、同一产品或同一条具体技术链路/);
    assert.match(zhBatch, /AI\/开源\/工具\/趋势.*写“独立”.*不得伪造主题关系/);
    assert.match(zhBatch, /每个事实句句末紧跟只支撑该句的引用/);
    assert.match(zhBatch, /开发者工具\/AI Agent相关\/实用方案\/技术进展.*写“独立”/);
    assert.match(zhBatch, /主题候选优先只保留 2-3 个.*枚举多个不同产品.*不形成主题/);
    assert.match(zhBatch, /title_only 只能逐字语义贴合标题.*发布\/上线\/更新\/推出\/支持.*数字只有在 excerpt 明确出现同一个数字/);
    assert.match(zhBatch, /政策条目 \+ 硬件周年.*绝不配对.*Signal 候选只写“对象 \+ 发生了什么”.*可参考\/值得\/建议/);
    assert.match(zhBatch, /完全\/始终\/最新\/前瞻\/未修复.*excerpt 出现同一个原词/);
    assert.match(zhBatch, /主题候选不必凑到 4 个.*具体、可行动.*纯观点争议、历史周年和弱相关教程/);
    assert.match(zhBatch, /Quick 可完全省略.*title_only、低价值新奇项和字体制作.*禁止为凑栏目填充/);
    assert.match(zhMerge, /异质来源保持独立.*值得细看.*快速扫过.*宁可少一个主题也不得硬拼/);
    assert.match(zhMerge, /每个主题优先使用 2-3 个真正同对象或同链路的来源/);
    assert.match(zhMerge, /枚举多个不同产品.*strong singleton.*值得细看.*不得用宽泛标题/);
    assert.match(zhMerge, /每个事实句句末紧跟只支撑该句的引用.*不得.*创造新数字、规则或效果结论/);
    assert.match(zhMerge, /每个主题必须输出“核心判断 \+ 证据 bullet”.*singleton 恰好 1 条.*多来源主题 2-3 条/);
    assert.match(zhMerge, /每条核心动向必须带至少一个也出现在对应主题中的引用/);
    assert.match(zhMerge, /Core 只写引用直接支持的变化和明确适用对象.*优化\/保护\/提供参考\/需排查/);
    assert.match(zhMerge, /title_only 只能逐字语义贴合标题.*发布\/上线\/更新\/推出\/支持.*事件动词/);
    assert.match(zhMerge, /最多 4 个主题.*第 5 个候选必须进入“值得细看”.*政策条目 \+ 硬件周年/);
    assert.match(zhMerge, /singleton 固定为.*> \*\*核心判断：证据事实 \[n\]\*\*.*- 证据事实 \[n\].*禁止只加粗标签/);
    assert.match(zhMerge, /核心动向.*只写“对象 \+ 发生了什么”.*可参考\/值得\/建议/);
    assert.match(zhMerge, /主题数量不必到 4 个.*具体可行动变化.*纯观点争议、历史周年和弱相关教程/);
    assert.match(zhMerge, /Quick 可完全省略.*title_only、低价值新奇项和字体制作.*禁止为凑栏目填充/);
    assert.match(zhRepair, /每条核心动向必须带至少一个也出现在对应主题中的引用/);
    assert.match(zhRepair, /每个主题必须保留“核心判断 \+ 证据 bullet”.*singleton 恰好 1 条、多来源主题 2-3 条/);
    assert.match(zhRepair, /title_only 只能逐字语义贴合标题.*删除“发布\/上线\/更新\/推出\/支持”.*数字只有 excerpt 明确出现同一个数字/);
    assert.match(zhRepair, /最多保留 4 个主题.*第 5 个候选直接移入“值得细看”.*政策条目 \+ 硬件周年/);
    assert.match(zhRepair, /singleton 固定为.*> \*\*核心判断：证据事实 \[n\]\*\*.*- 证据事实 \[n\]/);

    assert.match(enMain, /same event, the same product, or the same concrete technical chain/);
    assert.match(enMain, /AI, open source, tools, trend, .*technical progress is not a shared object/);
    assert.match(enMain, /heterogeneous sources.*Worth Reading or Quick Scan.*fewer Themes rather than force a cluster/);
    assert.match(enMain, /developer tools, AI Agent-related, practical solutions, or technical progress is not a shared object/);
    assert.match(enMain, /only 2-3 sources that genuinely share one object or chain per Theme/);
    assert.match(enMain, /enumerate multiple different products.*strong singleton.*Worth Reading/);
    assert.match(enMain, /every factual sentence must be immediately followed.*two sentences contain different facts, cite them separately/);
    assert.match(enMain, /Recommend, propose, call for, or draft.*never upgrade it into an enacted rule, mandatory requirement, policy, or ban/);
    assert.match(enMain, /Key Signals must follow Key Theme order.*reuse at least one citation.*navigation/);
    assert.match(enMain, /every Theme must start with.*Core judgment.*exactly one for a singleton and 2-3 for a multi-reference Theme/);
    assert.match(enMain, /Core judgment may state only the cited, directly supported change and its explicit applicable object/);
    assert.match(enMain, /optimize, protect, provide guidance, needs investigation, should watch, or verify first/);
    assert.match(enMain, /title_only.*semantically literal to its title.*released, launched, updated, introduced, or supports.*value, risk/);
    assert.match(enMain, /numeric claim is allowed only when the cited excerpt explicitly contains the same number/);
    assert.match(enMain, /never more than four Themes.*every fifth candidate must go to Worth Reading.*policy item and a hardware-anniversary item/);
    assert.match(enMain, /Signal contains only object \+ what happened.*may be useful, worth reading, should, or recommendation language/);
    assert.match(enMain, /> \*\*Core judgment: supported fact \[n\]\*\*.*- evidence fact \[n\].*bolding only the Core judgment label is forbidden/);
    assert.match(enMain, /complete, always, latest, forward-looking, or unfixed.*excerpt contains that exact word/);
    assert.match(enMain, /Theme count does not need to reach four.*concrete, actionable changes.*pure opinion disputes, historical anniversaries, and weakly related tutorials/);
    assert.match(enMain, /Quick Scan may be omitted entirely.*no title_only item, low-value novelty, font-making tutorial, or filler/);
    assert.match(enBatch, /shared-object key.*same event, the same product, or the same concrete technical chain/);
    assert.match(enBatch, /write independent.*AI, open source, tools, trend, .*never invent a theme relationship/);
    assert.match(enBatch, /each factual sentence immediately followed by only its supporting citations/);
    assert.match(enBatch, /developer tools, AI Agent-related, practical solutions, or technical progress.*never invent a theme relationship/);
    assert.match(enBatch, /2-3 sources that genuinely share one object or chain.*enumerating multiple different products.*do not form a Theme/);
    assert.match(enBatch, /title_only item must stay semantically literal to its title.*released, launched, updated, introduced, or supports.*number only when the excerpt explicitly contains the same number/);
    assert.match(enBatch, /policy item plus a hardware-anniversary item.*never paired.*Signal candidate contains only object \+ what happened/);
    assert.match(enBatch, /complete, always, latest, forward-looking, or unfixed.*excerpt contains that exact word/);
    assert.match(enBatch, /Theme candidates do not need to reach four.*concrete, actionable changes.*pure opinion disputes, historical anniversaries, and weakly related tutorials/);
    assert.match(enBatch, /Quick Scan may be omitted entirely.*no title_only item, low-value novelty, font-making tutorial, or filler/);
    assert.match(enMerge, /heterogeneous sources independent.*Worth Reading or Quick Scan.*fewer themes rather than force a cluster/);
    assert.match(enMerge, /2-3 sources that genuinely share one object or chain per Theme/);
    assert.match(enMerge, /enumerating multiple different products.*strong singleton.*Worth Reading.*never wrap them in a broad heading/);
    assert.match(enMerge, /Every factual sentence must end with only the citations supporting that sentence.*never create new numbers, enacted rules, or performance claims/);
    assert.match(enMerge, /Every Theme must contain a Core judgment followed by evidence bullets.*one bullet for a singleton and 2-3 bullets/);
    assert.match(enMerge, /Every Key Signal must carry at least one citation also used by its corresponding Theme/);
    assert.match(enMerge, /Core judgment may state only a directly supported change and its explicit applicable object.*optimize, protect, provide guidance, or needs investigation/);
    assert.match(enMerge, /title_only item must stay semantically literal to its title.*released, launched, updated, introduced, or supports/);
    assert.match(enMerge, /at most four Themes.*every fifth candidate must go to Worth Reading.*policy item plus a hardware-anniversary item/);
    assert.match(enMerge, /singleton must be exactly.*> \*\*Core judgment: supported fact \[n\]\*\*.*- evidence fact \[n\].*bolding only the label is forbidden/);
    assert.match(enMerge, /Theme count does not need to reach four.*concrete, actionable changes.*pure opinion disputes, historical anniversaries, and weakly related tutorials/);
    assert.match(enMerge, /Quick Scan may be omitted entirely.*no title_only item, low-value novelty, font-making tutorial, or filler/);
    assert.match(enRepair, /every Key Signal must carry at least one citation also used by its corresponding Theme/);
    assert.match(enRepair, /Every Theme must keep a Core judgment followed by evidence bullets.*one for a singleton or 2-3/);
    assert.match(enRepair, /title_only item must stay semantically literal to its title.*remove released, launched, updated, introduced, or supports.*number only when the excerpt explicitly contains the same number/);
    assert.match(enRepair, /at most four Themes.*every fifth candidate to Worth Reading.*policy item with a hardware-anniversary item/);
    assert.match(enRepair, /singleton must be exactly.*> \*\*Core judgment: supported fact \[n\]\*\*.*- evidence fact \[n\]/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('verifies radar claims only against their cited evidence', async () => {
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, request) => {
    requestBody = JSON.parse(request.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"issues":[{"index":0,"reason":"摘录未支持性能结论"}]}' } }],
        usage: { total_tokens: 6 }
      })
    };
  };
  try {
    const result = await ai.verifyRadarClaims({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        outputLanguage: '简体中文'
      }
    }, {
      lines: [{ index: 0, text: '- 工具显著提升性能 [1]' }],
      references: [{ ref: 1, title: '工具发布', excerpt: '发布新版本' }]
    });
    assert.match(requestBody.messages[0].content, /不得使用外部知识/);
    assert.match(requestBody.messages[0].content, /可据此……再决定.*编辑建议不属于来源事实/);
    assert.match(requestBody.messages[1].content, /工具显著提升性能/);
    assert.match(result.content, /摘录未支持性能结论/);
    assert.equal(result.usage, 6);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses a structured fail-closed editorial value contract for Radar lines', async () => {
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, request) => {
    requestBody = JSON.parse(request.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"verdicts":[{"index":0,"action":"DROP","code":"UI_ONLY","reason":"只改了按钮颜色"}]}' } }],
        usage: { total_tokens: 4 }
      })
    };
  };
  try {
    const result = await ai.verifyRadarClaims({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        outputLanguage: '简体中文'
      }
    }, {
      mode: 'editorial',
      lines: [{ index: 0, section: '值得细看', text: '- Agent 审批按钮只改了颜色 [1]' }],
      references: [{ ref: 1, title: 'Agent approval button color update', excerpt: 'Only the button color changed.' }]
    });
    assert.match(requestBody.messages[0].content, /LOW_VALUE_SOCIAL/);
    assert.match(requestBody.messages[0].content, /NOVELTY_DECORATION/);
    assert.match(requestBody.messages[0].content, /UI_ONLY/);
    assert.match(requestBody.messages[0].content, /exactly one verdict for every input line/);
    assert.match(requestBody.messages[0].content, /THEME_DECISION_MISMATCH/);
    assert.match(requestBody.messages[0].content, /真实的强制策略.*必须 KEEP/);
    assert.match(requestBody.messages[0].content, /theme-evidence.*worth.*quick.*evidence/);
    assert.match(requestBody.messages[0].content, /不要求附带用户决策.*工具或模型发布.*漏洞或风险.*必须 KEEP/);
    assert.match(requestBody.messages[0].content, /key-signal.*core-judgment/);
    assert.match(requestBody.messages[0].content, /任务模板必须判为 NO_CONCRETE_CHANGE/);
    assert.match(result.content, /UI_ONLY/);
    await ai.verifyRadarClaims({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        outputLanguage: 'English'
      }
    }, {
      mode: 'editorial',
      lines: [{ index: 0, role: 'theme-evidence', text: '- A model release [1]' }],
      references: [{ ref: 1, title: 'A model release', excerpt: 'A model was released.' }]
    });
    assert.match(requestBody.messages[0].content, /do not require a user decision.*tool or model release.*must be KEEP/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('streams chat completion chunks from OpenAI-compatible SSE responses', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.stream, true);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"总结"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"、翻译"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      })
    };
  };
  const chunks = [];
  try {
    const result = await ai.chatStream({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, {
      title: '测试文章',
      text: '正文',
      body: [{ t: 'p', zh: '正文' }]
    }, '验证了什么？', {
      onToken: (token, content) => chunks.push({ token, content })
    });
    assert.equal(result.content, '总结、翻译');
    assert.equal(chunks.map((item) => item.token).join(''), '总结、翻译');
    assert.ok(chunks.length <= 2);
    assert.equal(chunks.at(-1).content, '总结、翻译');
  } finally {
    global.fetch = originalFetch;
  }
});

test('streams article summary chunks through the shared completion transport', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.stream, true);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"- 第一条"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"\\n- 第二条"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      })
    };
  };
  const chunks = [];
  try {
    const result = await ai.summarize({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, {
      title: '测试文章',
      text: '用于验证流式摘要的正文。',
      body: [{ t: 'p', zh: '用于验证流式摘要的正文。' }]
    }, {
      onToken: (token, content) => chunks.push({ token, content })
    });
    assert.equal(result.content, '- 第一条\n- 第二条');
    assert.equal(chunks.map((item) => item.token).join(''), result.content);
    assert.equal(chunks.at(-1).content, result.content);
  } finally {
    global.fetch = originalFetch;
  }
});

test('accepts a non-streaming JSON summary response from compatible providers', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '- fallback summary' } }],
    usage: { total_tokens: 9 }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const chunks = [];
  try {
    const result = await ai.summarize({
      ai: {
        endpoint: 'https://example.com/v1',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, { title: 'Fallback', text: 'Body' }, { onToken: (token) => chunks.push(token) });
    assert.equal(result.content, '- fallback summary');
    assert.equal(result.usage, 9);
    assert.deepEqual(chunks, ['- fallback summary']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('streams Anthropic-compatible text deltas and rejects in-stream errors', async () => {
  const originalFetch = global.fetch;
  const encoder = new TextEncoder();
  let failInStream = false;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.stream, true);
    assert.match(body.system, /article Q&A assistant inside Tidings/);
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":2,"output_tokens":1}}}\n\n'));
          controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"总结"}}\n\n'));
          if (failInStream) {
            controller.enqueue(encoder.encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n'));
          } else {
            controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"完成"}}\n\n'));
            controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n'));
            controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
          }
          controller.close();
        }
      })
    };
  };
  const settings = {
    ai: {
      providers: [{
        id: 'anthropic-local',
        provider: 'anthropic-compatible',
        endpoint: 'http://127.0.0.1:8080/v1',
        apiKey: '',
        model: 'local-claude'
      }],
      activeProviderId: 'anthropic-local',
      sceneProviders: { chat: 'anthropic-local' },
      outputLanguage: '简体中文',
      tokenUsed: 0,
      tokenLimit: 0
    }
  };
  const entry = { title: '测试文章', text: '正文', body: [{ t: 'p', zh: '正文' }] };
  const chunks = [];
  try {
    const result = await ai.chatStream(settings, entry, '结论是什么？', {
      onToken: (token, content) => chunks.push({ token, content })
    });
    assert.equal(result.content, '总结完成');
    assert.equal(result.usage, 13);
    assert.equal(chunks.map((item) => item.token).join(''), '总结完成');

    failInStream = true;
    await assert.rejects(
      () => ai.chatStream(settings, entry, '再试一次'),
      (error) => error.code === 'AI_PROVIDER_HTTP_ERROR' && error.details === 'overloaded'
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('bounds JSON provider responses before parsing', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(12 * 1024 * 1024 + 1));
        controller.close();
      }
    })
  });
  try {
    await assert.rejects(
      () => ai.testConnection({ ai: { endpoint: 'https://example.com/v1', apiKey: 'key', model: 'model' } }),
      (error) => error.code === 'AI_PROVIDER_RESPONSE_TOO_LARGE'
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('bounds SSE input and batches high-frequency token callbacks', async () => {
  const originalFetch = global.fetch;
  const encoder = new TextEncoder();
  const settings = { ai: { endpoint: 'https://example.com/v1', apiKey: 'key', model: 'model' } };
  const entry = { title: 'title', text: 'body', body: [{ t: 'p', zh: 'body' }] };
  try {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          for (let index = 0; index < 200; index += 1) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      })
    });
    let callbackCount = 0;
    const result = await ai.chatStream(settings, entry, 'question', { onToken: () => { callbackCount += 1; } });
    assert.equal(result.content.length, 200);
    assert.ok(callbackCount <= 10, `expected batched callbacks, got ${callbackCount}`);

    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(12 * 1024 * 1024 + 1));
          controller.close();
        }
      })
    });
    await assert.rejects(
      () => ai.chatStream(settings, entry, 'question'),
      (error) => error.code === 'AI_PROVIDER_STREAM_TOO_LARGE'
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('translates paragraphs concurrently and reports progress per item', async () => {
  const originalFetch = global.fetch;
  const started = [];
  let active = 0;
  let peak = 0;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const text = body.messages[1].content;
    started.push(text);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, text === '第一段' ? 30 : 5));
    active -= 1;
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: `译文:${text}` } }],
        usage: { total_tokens: 3 }
      })
    };
  };
  const progress = [];
  try {
    const result = await ai.translateParagraphs({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test-key',
        model: 'test-model',
        tokenUsed: 0,
        tokenLimit: 0
      }
    }, {
      title: '标题',
      body: [
        { t: 'p', zh: '第一段' },
        { t: 'p', zh: '第二段' },
        { t: 'img', src: 'https://example.com/a.png' },
        { t: 'quote', zh: '第三段' },
        { t: 'p', zh: '< img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400">' }
      ],
      translations: {}
    }, 'English', {
      concurrency: 2,
      onProgress: (event) => progress.push(event)
    });
    assert.ok(peak >= 2);
    assert.deepEqual(started.sort(), ['标题', '第一段', '第三段', '第二段'].sort());
    assert.equal(started.some((text) => /wx_img|qbitai-logo/.test(text)), false);
    assert.equal(result.title, '译文:标题');
    assert.equal(result.paragraphs[0], '译文:第一段');
    assert.equal(result.paragraphs[1], '译文:第二段');
    assert.equal(result.paragraphs[3], '译文:第三段');
    assert.equal(progress.filter((event) => event.phase === 'item').length, 4);
    assert.equal(progress.at(-1).phase, 'done');
  } finally {
    global.fetch = originalFetch;
  }
});

test('custom radar instructions replace layout contracts but preserve batch evidence IDs', async () => {
  const calls = [];
  ai.configureProviderFetch(async (_url, request) => {
    calls.push(JSON.parse(request.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Custom overview' } }] }), { headers: { 'content-type': 'application/json' } });
  });
  try {
    for (const language of ['简体中文', 'English']) {
      for (const phase of ['single', 'batch', 'merge']) {
        await ai.briefUnread({ ai: { endpoint: 'http://127.0.0.1:19999/v1', model: 'test', outputLanguage: language } }, {
          modelInput: { preferencesSnapshot: { style: 'custom', customPrompt: 'Write three paragraphs. Do not show citation numbers.' }, outputTargets: { minChars: 2000 }, references: [{ ref: 7, title: 'Evidence' }] }
        }, { style: 'minimal', phase });
        const call = calls.at(-1);
        assert.match(call.messages[0].content, /Explicit user instructions override/);
        assert.match(call.messages[0].content, new RegExp(language));
        assert.doesNotMatch(call.messages[0].content, /HARD DENSITY|1600-2600/);
        assert.equal(JSON.parse(call.messages[1].content).outputTargets, undefined);
        assert.match(call.messages[1].content, /Do not show citation numbers/);
        if (phase === 'batch') assert.match(call.messages[0].content, /retaining original \[n\] source IDs/);
      }
    }
  } finally { ai.configureProviderFetch(null); }
});
