import OpenAI from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { env } from '../env.js';

interface Provider {
  name: 'nvidia-primary' | 'nvidia-fallback';
  client: OpenAI;
  model: string;
}

function getProviders(): Provider[] {
  if (!env.nvidiaApiKey) {
    throw new Error('NVIDIA_API_KEY is not configured. Set NVIDIA_API_KEY in .env');
  }
  const client = new OpenAI({ apiKey: env.nvidiaApiKey, baseURL: env.nvidiaBaseUrl, timeout: 360_000 });
  const providers: Provider[] = [{ name: 'nvidia-primary', client, model: env.nvidiaModel }];
  if (env.nvidiaFallbackModel && env.nvidiaFallbackModel !== env.nvidiaModel) {
    providers.push({ name: 'nvidia-fallback', client, model: env.nvidiaFallbackModel });
  }
  return providers;
}

/** Query the Neon AI Gateway /v1/models catalog for this branch. */
export async function listGatewayModels(): Promise<{ configured: boolean; models?: any[]; error?: string }> {
  if (!env.neonAiGatewayToken || !env.neonAiGatewayBaseUrl) {
    return { configured: false, error: 'NEON_AI_GATEWAY_TOKEN or NEON_AI_GATEWAY_BASE_URL is not set' };
  }
  const url = `${env.neonAiGatewayBaseUrl.replace(/\/$/, '')}/v1/models`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.neonAiGatewayToken}` },
  });
  if (!res.ok) {
    return { configured: true, error: `HTTP ${res.status}: ${await res.text()}` };
  }
  const body = (await res.json()) as { data?: any[] };
  return { configured: true, models: body.data ?? [] };
}

/** Convert Responses-style tool schemas to OpenAI Chat Completions tool definitions. */
export function toChatTools(tools: any[]): ChatCompletionTool[] {
  const out: ChatCompletionTool[] = [];
  for (const t of tools) {
    if (!t || t.type !== 'function') continue;
    out.push({
      type: 'function',
      function: {
        name: t.name,
        description: t.description ?? '',
        parameters: t.parameters ?? { type: 'object', properties: {} },
      },
    });
  }
  return out;
}

function toChatContent(content: any): string | any[] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const parts: any[] = [];
  for (const c of content) {
    if (c?.type === 'input_text' || c?.type === 'output_text' || c?.type === 'text') {
      parts.push({ type: 'text', text: c.text ?? '' });
    } else if (c?.type === 'input_image' && c.image_url) {
      parts.push({ type: 'image_url', image_url: { url: c.image_url } });
    }
  }
  if (!parts.length) return '';
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
}

/** Convert stored Responses API `llm_items` into Chat Completions `messages`. */
export function toChatMessages(systemText: string, items: any[]): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: systemText }];
  let pendingToolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];

  const flushToolCalls = () => {
    if (!pendingToolCalls.length) return;
    messages.push({ role: 'assistant', content: null, tool_calls: pendingToolCalls });
    pendingToolCalls = [];
  };

  for (const it of items) {
    if (!it) continue;
    if (it.type === 'reasoning' || it.type === 'compaction') {
      if (it.type === 'compaction' && it.summary) {
        flushToolCalls();
        messages.push({ role: 'system', content: `[Compacted earlier conversation]\n${it.summary}` });
      }
      continue;
    }
    if (it.type === 'function_call') {
      pendingToolCalls.push({
        id: it.call_id,
        type: 'function',
        function: { name: it.name, arguments: typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {}) },
      });
      continue;
    }
    if (it.type === 'function_call_output') {
      flushToolCalls();
      const images: any[] = [];
      let text = '';
      if (typeof it.output === 'string') {
        text = it.output;
      } else if (Array.isArray(it.output)) {
        const textParts: string[] = [];
        for (const p of it.output) {
          if (p?.type === 'input_image' && p.image_url) {
            images.push({ type: 'image_url', image_url: { url: p.image_url } });
            textParts.push('[screenshot attached in next user message]');
          } else if (p?.text) {
            textParts.push(p.text);
          }
        }
        text = textParts.join('\n') || 'ok';
      } else {
        text = String(it.output ?? '');
      }
      messages.push({ role: 'tool', tool_call_id: it.call_id, content: text });
      if (images.length) {
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Current screen screenshot:' }, ...images] });
      }
      continue;
    }
    if (it.role === 'user' || it.role === 'assistant' || it.role === 'system') {
      flushToolCalls();
      messages.push({ role: it.role, content: toChatContent(it.content) } as ChatCompletionMessageParam);
    }
  }
  flushToolCalls();
  return messages;
}

/** Non-streaming chat completion with NVIDIA NIM primary and DeepSeek fallback. */
export async function chatCompletion(
  messages: ChatCompletionMessageParam[],
  opts: { signal?: AbortSignal; temperature?: number } = {},
): Promise<string> {
  const providers = getProviders();
  let lastErr: unknown;
  for (const p of providers) {
    try {
      const res = await p.client.chat.completions.create(
        { model: p.model, messages, temperature: opts.temperature },
        { signal: opts.signal },
      );
      return res.choices[0]?.message?.content ?? '';
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw e;
      console.warn(`[llm] ${p.name} (${p.model}) failed, trying fallback:`, (e as any)?.message ?? e);
    }
  }
  throw lastErr;
}

/** Streaming chat completion with NVIDIA NIM primary and DeepSeek fallback. */
export async function streamChatCompletion(
  messages: ChatCompletionMessageParam[],
  tools: ChatCompletionTool[],
  opts: { signal?: AbortSignal } = {},
) {
  const providers = getProviders();
  let lastErr: unknown;
  for (const p of providers) {
    try {
      const stream = await p.client.chat.completions.create(
        {
          model: p.model,
          messages,
          tools: tools.length ? tools : undefined,
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal: opts.signal },
      );
      return { stream, provider: p.name, model: p.model };
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw e;
      console.warn(`[llm] ${p.name} (${p.model}) stream failed, trying fallback:`, (e as any)?.message ?? e);
    }
  }
  throw lastErr;
}
