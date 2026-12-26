(() => {
  const icon = (name) => `icons/${name}.svg`;
  window.TIDINGS_PROVIDER_CATALOG = [
    { value: 'openai-compatible', group: 'featured', endpoint: '', model: '', icon: '' },
    { value: 'anthropic-compatible', group: 'featured', endpoint: '', model: '', icon: '' },
    { value: 'openai', group: 'featured', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', icon: icon('openai') },
    { value: 'deepseek', group: 'featured', mainland: true, aliases: '深度求索', endpoint: 'https://api.deepseek.com', model: 'deepseek-chat', icon: icon('deepseek-color') },
    { value: 'gemini', group: 'featured', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', icon: icon('gemini-color') },
    { value: 'anthropic', group: 'featured', endpoint: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6', icon: icon('claude-color') },
    { value: 'xai', group: 'featured', endpoint: 'https://api.x.ai/v1', model: 'grok-4-fast', icon: icon('grok') },
    { value: 'azure', group: 'featured', endpoint: 'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1', model: 'YOUR-DEPLOYMENT-NAME', icon: icon('azure-color') },
    { value: 'bedrock', group: 'featured', endpoint: 'https://bedrock-mantle.us-east-1.api.aws/v1', model: 'openai.gpt-oss-120b', icon: icon('bedrock-color') },
    { value: 'lmstudio', group: 'featured', endpoint: 'http://127.0.0.1:1234/v1', model: '', icon: icon('lmstudio') },

    { value: 'groq', group: 'global', endpoint: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant', icon: icon('groq') },
    { value: 'deepinfra', group: 'global', endpoint: 'https://api.deepinfra.com/v1', model: 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo', icon: icon('deepinfra-color') },
    { value: 'mistral', group: 'global', endpoint: 'https://api.mistral.ai/v1', model: 'mistral-small-latest', icon: icon('mistral-color') },
    { value: 'together', group: 'global', endpoint: 'https://api.together.xyz/v1', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', icon: icon('together-color') },
    { value: 'fireworks', group: 'global', endpoint: 'https://api.fireworks.ai/inference/v1', model: 'accounts/fireworks/models/llama-v3p1-8b-instruct', icon: icon('fireworks-color') },
    { value: 'cerebras', group: 'global', endpoint: 'https://api.cerebras.ai/v1', model: 'llama3.1-8b', icon: icon('cerebras-color') },
    { value: 'perplexity', group: 'global', endpoint: 'https://api.perplexity.ai', model: 'sonar', icon: icon('perplexity-color') },
    { value: 'vercel', group: 'global', endpoint: 'https://api.v0.dev/v1', model: 'v0-1.5-md', icon: icon('vercel') },
    { value: 'ollama', group: 'global', endpoint: 'http://127.0.0.1:11434/v1', model: 'gemma3:4b', icon: icon('ollama') },
    { value: 'huggingface', group: 'global', endpoint: 'https://router.huggingface.co/v1', model: 'meta-llama/Llama-3.1-8B-Instruct', icon: icon('huggingface-color') },

    { value: 'doubao', group: 'china', aliases: '豆包 字节跳动 火山方舟 volcengine ark', endpoint: 'https://ark.cn-beijing.volces.com/api/v3', model: '', icon: '' },
    { value: 'zhipu', group: 'china', aliases: '智谱 清言 bigmodel zai glm', endpoint: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-flash', icon: '' },
    { value: 'hunyuan', group: 'china', aliases: '腾讯混元 tencent', endpoint: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-latest', icon: '' },
    { value: 'moonshot-cn', group: 'china', aliases: '月之暗面 kimi', endpoint: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5', icon: icon('moonshot') },

    { value: 'alibaba', group: 'asia', mainland: true, aliases: '通义千问 百炼 qwen', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', icon: icon('bailian-color') },
    { value: 'moonshot', group: 'asia', endpoint: 'https://api.moonshot.ai/v1', model: 'kimi-k2-turbo', icon: icon('moonshot') },
    { value: 'atlascloud', group: 'asia', endpoint: 'https://api.atlascloud.ai/v1', model: 'deepseek-ai/DeepSeek-V3', icon: icon('atlascloud') },
    { value: 'openrouter', group: 'asia', endpoint: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b', icon: icon('openrouter-color') },
    { value: 'minimax', group: 'asia', endpoint: 'https://api.minimax.io/v1', model: 'MiniMax-M2.7', icon: icon('minimax-color') },
    { value: 'siliconflow', group: 'asia', mainland: true, aliases: '硅基流动', endpoint: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-Next-80B-A3B-Instruct', icon: icon('siliconcloud-color') },
    { value: 'tensdaq', group: 'asia', endpoint: 'https://tensdaq-api.x-aio.com/v1', model: 'Qwen3-30B-A3B-Instruct-2507', icon: '' }
  ];
})();
