/**
 * Model providers people can use with an API key: the big three, the main
 * Chinese platforms, aggregators, local models, and any OpenAI-compatible
 * endpoint. Model ids move fast, so a default here is a starting point:
 * `setup` lists the provider's live models, and a call whose model is gone
 * picks a current one from the provider's list (see http.ts).
 */

export type ApiStyle = 'anthropic' | 'openai' | 'gemini';

export interface Preset {
  id: string;
  label: string;
  group: 'global' | 'cn' | 'more';
  style: ApiStyle;
  /** API root; for openai style, the part before /chat/completions. */
  baseUrl: string;
  /** Environment variables that may hold the key, checked in order. */
  envKeys: string[];
  /** Null: no dependable default, `setup` asks. */
  defaultModel: string | null;
  /** When the configured model is gone: preferred ids from the live list, best first. */
  prefer: RegExp[];
  /** Model ids in the live list that can't do this job (embeddings, images, audio…). */
  skip?: RegExp;
  /** openai style: try response_format json_schema first, else json_object straight away. */
  jsonSchema?: boolean;
  /** openai style: name of the output limit field. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  maxTokens: number;
  /** Where to get a key. */
  keyUrl: string;
  /** Local servers need no key. */
  noKey?: boolean;
  /** Custom endpoints: base URL comes from config. */
  needsBaseUrl?: boolean;
}

const NOT_CHAT = /embed|embedding|whisper|tts|audio|speech|image|dall|vision-only|moderation|realtime|transcribe|search|rerank|ocr|video|seedream|seedance|wan|cogview|cogvideo|live/i;

export const PRESETS: Preset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    group: 'global',
    style: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    envKeys: ['ANTHROPIC_API_KEY'],
    defaultModel: 'claude-opus-5-5',
    prefer: [/^claude-opus-\d/, /^claude-sonnet-\d/],
    maxTokens: 16000,
    keyUrl: 'https://platform.claude.com/settings/keys',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    group: 'global',
    style: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    envKeys: ['OPENAI_API_KEY'],
    defaultModel: 'gpt-5.5',
    prefer: [/^gpt-\d+(\.\d+)?$/, /^gpt-\d+(\.\d+)?-[a-z]+$/, /^o\d/],
    skip: /mini|nano|codex|oss|instruct|chat-latest|-\d{4}-\d{2}-\d{2}/i,
    jsonSchema: true,
    maxTokensField: 'max_completion_tokens',
    maxTokens: 16000,
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    group: 'global',
    style: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    envKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    defaultModel: 'gemini-3.8-flash',
    prefer: [/^gemini-\d+(\.\d+)?-pro$/, /^gemini-\d+(\.\d+)?-flash$/, /^gemini-[a-z0-9.-]+$/],
    skip: /lite|tts|image|live|embedding|aqa|preview-\d|exp/i,
    maxTokens: 16000,
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 深度求索',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://api.deepseek.com',
    envKeys: ['DEEPSEEK_API_KEY'],
    defaultModel: 'deepseek-v4-pro',
    prefer: [/^deepseek-v\d+(\.\d+)?-pro$/, /^deepseek-v\d/, /^deepseek-chat$/],
    maxTokens: 8192,
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'doubao',
    label: '豆包（火山方舟）',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    envKeys: ['ARK_API_KEY'],
    defaultModel: 'doubao-seed-1-6-251015',
    prefer: [/^doubao-seed-\d[\d-]*$/, /^doubao-[a-z0-9.-]*pro/, /^doubao-/, /^deepseek-v\d/],
    skip: /vision|thinking-vision|embedding|seedream|seedance|seededit|1-5-lite|lite/i,
    jsonSchema: true,
    maxTokens: 16000,
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
  },
  {
    id: 'qwen',
    label: '通义千问（阿里云百炼）',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKeys: ['DASHSCOPE_API_KEY'],
    defaultModel: 'qwen-plus',
    prefer: [/^qwen-max$/, /^qwen-plus$/, /^qwen\d[\d.]*-max$/, /^qwen/],
    skip: /vl|audio|omni|coder|math|mt-|tts|asr|embedding|image|turbo|flash/i,
    jsonSchema: true,
    maxTokens: 8192,
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
  },
  {
    id: 'kimi',
    label: 'Kimi（月之暗面）',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    envKeys: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    defaultModel: 'kimi-latest',
    prefer: [/^kimi-k\d[\d.]*(-pro)?$/, /^kimi-latest$/, /^kimi-/, /^moonshot-v1-128k$/],
    skip: /vision|highspeed|turbo|preview-\d/i,
    maxTokens: 8192,
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    envKeys: ['ZHIPUAI_API_KEY', 'ZHIPU_API_KEY', 'BIGMODEL_API_KEY'],
    defaultModel: 'glm-4.6',
    prefer: [/^glm-\d+(\.\d+)?$/, /^glm-\d/],
    skip: /flash|air|v$|vision|4v|voice|cogview|cogvideo|embedding|realtime/i,
    maxTokens: 8192,
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://api.minimaxi.com/v1',
    envKeys: ['MINIMAX_API_KEY'],
    defaultModel: 'MiniMax-M2',
    prefer: [/^MiniMax-M\d+(\.\d+)?$/i, /^MiniMax-/i],
    skip: /speech|video|image|music|hailuo|flash/i,
    maxTokens: 8192,
    keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  },
  {
    id: 'hunyuan',
    label: '腾讯混元',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    envKeys: ['HUNYUAN_API_KEY'],
    defaultModel: 'hunyuan-turbos-latest',
    prefer: [/^hunyuan-t\d.*latest$/, /^hunyuan-turbos-latest$/, /^hunyuan-/],
    skip: /vision|embedding|image|role|translation|code|lite|functioncall/i,
    maxTokens: 8192,
    keyUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
  },
  {
    id: 'qianfan',
    label: '百度文心（千帆）',
    group: 'cn',
    style: 'openai',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    envKeys: ['QIANFAN_API_KEY'],
    defaultModel: null,
    prefer: [/^ernie-x?\d[\d.]*-turbo/, /^ernie-x?\d/, /^ernie-/],
    skip: /vl|vision|speed|lite|tiny|char|embedding|irag|image/i,
    maxTokens: 8192,
    keyUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    group: 'more',
    style: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    envKeys: ['SILICONFLOW_API_KEY'],
    defaultModel: null,
    prefer: [/^deepseek-ai\/DeepSeek-V\d/i, /^Qwen\/Qwen\d.*-Instruct/i, /^moonshotai\//i, /^zai-org\/GLM/i],
    skip: NOT_CHAT,
    maxTokens: 8192,
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: 'more',
    style: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKeys: ['OPENROUTER_API_KEY'],
    defaultModel: null,
    prefer: [/^anthropic\/claude-opus/, /^openai\/gpt-\d/, /^google\/gemini-.*-pro/, /^deepseek\//],
    skip: NOT_CHAT,
    jsonSchema: true,
    maxTokens: 16000,
    keyUrl: 'https://openrouter.ai/settings/keys',
  },
  {
    id: 'ollama',
    label: 'Ollama（本机模型）',
    group: 'more',
    style: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    envKeys: [],
    defaultModel: null,
    prefer: [/qwen/i, /deepseek/i, /llama/i, /./],
    skip: /embed/i,
    jsonSchema: true,
    maxTokens: 8192,
    keyUrl: 'https://ollama.com/download',
    noKey: true,
  },
  {
    id: 'custom',
    label: '其他 OpenAI 兼容接口',
    group: 'more',
    style: 'openai',
    baseUrl: '',
    envKeys: ['OPENAI_COMPATIBLE_API_KEY'],
    defaultModel: null,
    prefer: [/./],
    skip: NOT_CHAT,
    maxTokens: 8192,
    keyUrl: '',
    needsBaseUrl: true,
  },
];

export const GROUP_LABEL: Record<Preset['group'], string> = { global: '国外', cn: '国内', more: '聚合、本机与自定义' };

export function presetOf(id: string): Preset | null {
  return PRESETS.find((p) => p.id === id) ?? null;
}

/** Best model in a live list for this preset: the first `prefer` pattern that matches, newest-looking id first. */
export function pickModel(preset: Preset, ids: string[]): string | null {
  const usable = ids.filter((id) => !(preset.skip ?? NOT_CHAT).test(id));
  const byVersion = (a: string, b: string) => b.localeCompare(a, 'en', { numeric: true });
  for (const re of preset.prefer) {
    const hit = usable.filter((id) => re.test(id)).sort(byVersion);
    if (hit[0]) return hit[0];
  }
  return usable.sort(byVersion)[0] ?? null;
}
