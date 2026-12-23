import type { ChatMessage, ChatOptions, LlmConfig, ToolCall } from './llm';

export type Protocol = 'chat' | 'responses' | 'anthropic' | 'gemini';
type Json = Record<string, any>;
type Params = Pick<LlmConfig, 'baseUrl' | 'apiKey' | 'protocol'>;

export function auth(cfg: Params): Record<string, string> {
  switch (cfg.protocol) {
    case 'anthropic': return { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' };
    case 'gemini': return { 'x-goog-api-key': cfg.apiKey };
    default: return { Authorization: 'Bearer ' + cfg.apiKey };
  }
}

export function root(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models\/[^/]+:streamGenerateContent(?:\?alt=sse)?)$/i, '');
}

function args(call: ToolCall) {
  try { return JSON.parse(call.function.arguments || '{}'); } catch { return {}; }
}

function textOf(m: ChatMessage): string {
  return typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.type === 'text' ? p.text : '').join('\n');
}

function parts(m: ChatMessage, protocol: Protocol): Json[] {
  const list = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content ?? [];
  return list.filter((p) => p.type !== 'text' || !!p.text).map((p) => {
    if (p.type === 'text') return protocol === 'gemini' ? { text: p.text } :
      { type: protocol === 'responses' ? (m.role === 'assistant' ? 'output_text' : 'input_text') : 'text', text: p.text };
    const url = p.image_url.url;
    if (protocol === 'responses') return { type: 'input_image', image_url: url };
    const match = /^data:([^;,]+);base64,/.exec(url);
    if (!match) throw new Error('该协议只支持本地图片');
    const data = url.slice(match[0].length);
    return protocol === 'gemini' ? { inlineData: { mimeType: match[1], data } } :
      { type: 'image', source: { type: 'base64', media_type: match[1], data } };
  });
}

export function nativeRequest(cfg: LlmConfig, messages: ChatMessage[], opts: ChatOptions) {
  const protocol = cfg.protocol!;
  const base = root(cfg.baseUrl);
  const tools = opts.tools?.map((t) => t.function) ?? [];
  const system = messages.filter((m) => m.role === 'system').map(textOf).join('\n\n');
  const history = messages.filter((m) => m.role !== 'system');
  if (protocol === 'responses') {
    const input: Json[] = [];
    for (const m of history) {
      if (m.role === 'tool') {
        input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: textOf(m) });
        continue;
      }
      if (m.nativeModel === cfg.model && m.nativeProtocol === protocol && m.nativeReasoning) input.push(...m.nativeReasoning);
      const content = parts(m, protocol);
      if (content.length) input.push({ role: m.role, content: typeof m.content === 'string' ? m.content : content });
      for (const call of m.tool_calls ?? []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
    const effort = cfg.extraBody?.reasoning_effort ?? ((cfg.extraBody?.thinking as Json)?.type === 'disabled' ? 'none' : undefined);
    const deepseek = /(^|\.)deepseek\.com$/i.test(new URL(base).hostname);
    const body = {
      model: cfg.model, instructions: system || undefined, input, stream: true, store: false,
      ...(effort ? { reasoning: { effort } } : {}),
      ...(!deepseek && /^(gpt-[5-9]|o\d)/i.test(cfg.model) ? { include: ['reasoning.encrypted_content'] } : {}),
      ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', ...t, strict: false })) } : {}),
    };
    return { url: base + '/responses', body };
  }

  const gemini = protocol === 'gemini';
  const turns: Json[] = [];
  const names = new Map<string, string>();
  for (const m of history) {
    const role = m.role === 'assistant' ? (gemini ? 'model' : 'assistant') : 'user';
    const blocks = parts(m, protocol);
    if (m.role === 'tool') {
      const id = m.tool_call_id!;
      const result = gemini ? { functionResponse: { name: names.get(id) ?? id, response: { result: textOf(m) } } }
        : { type: 'tool_result', tool_use_id: id, content: textOf(m) };
      blocks.splice(0, blocks.length, result);
    }
    for (const call of m.tool_calls ?? []) {
      const { name } = call.function;
      names.set(call.id, name);
      const signature = m.nativeModel === cfg.model && m.nativeProtocol === protocol ? call.thoughtSignature : undefined;
      blocks.push(gemini ? { functionCall: { name, args: args(call) }, ...(signature ? { thoughtSignature: signature } : {}) }
        : { type: 'tool_use', id: call.id, name, input: args(call) });
    }
    if (!blocks.length) continue;
    const k = gemini ? 'parts' : 'content';
    const last = turns[turns.length - 1];
    if (last?.role === role) last[k].push(...blocks);
    else turns.push({ role, [k]: blocks });
  }
  if (gemini) {
    const id = encodeURIComponent(cfg.model.replace(/^models\//, ''));
    return { url: base + '/models/' + id + ':streamGenerateContent?alt=sse', body: {
      contents: turns, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(tools.length ? { tools: [{ functionDeclarations: tools.map(({ name, description, parameters }) =>
        ({ name, description, parametersJsonSchema: parameters })) }] } : {}),
    } };
  }
  return { url: base + '/messages', body: {
    model: cfg.model, stream: true, max_tokens: 8192, system: system || undefined, messages: turns,
    ...(tools.length ? { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) } : {}),
  } };
}

// Convert each wire event to the same delta stream consumed by the existing agent loop.
export class NativeStream {
  readonly signatures = new Map<number, string>();
  readonly reasoning: Json[] = [];
  private count = 0;
  private hasText = false;
  private usage: Json = {};
  private responseCalls = new Map<number, Json>();
  private finished = false;
  constructor(private protocol: Protocol, private emit: (chunk: Json) => void) {}

  private delta(delta: Json, finish?: string) {
    if (delta.content) this.hasText = true;
    this.emit({ choices: [{ delta, finish_reason: finish }], usage: this.usage });
  }
  private tool(index: number, id: string, name: string, input: string) {
    this.delta({ tool_calls: [{ index, id, function: { name, arguments: input } }] });
  }
  private tokens(u?: Json) {
    if (!u) return;
    const cached = u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cachedContentTokenCount ?? 0;
    if (u.input_tokens != null || u.promptTokenCount != null) {
      this.usage.prompt_tokens = (u.input_tokens ?? u.promptTokenCount) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      this.usage.prompt_cache_hit_tokens = cached;
    }
    if (u.output_tokens != null || u.candidatesTokenCount != null) this.usage.completion_tokens = (u.output_tokens ?? u.candidatesTokenCount) + (u.thoughtsTokenCount ?? 0);
    this.emit({ usage: this.usage });
  }
  private item(index: number, item: Json) {
    if (item.type === 'function_call') this.responseCalls.set(index, item);
    if (item.type === 'reasoning' && (item.encrypted_content || item.content?.length)) this.reasoning.push(item);
  }
  apply(j: Json) {
    if (j.error || j.type === 'response.failed' || j.type === 'error') throw new Error(j.error?.message ?? j.response?.error?.message ?? '模型返回错误');
    if (this.protocol === 'anthropic') {
      const reason = j.delta?.stop_reason ?? j.stop_reason;
      if (reason === 'max_tokens' || reason === 'pause_turn') throw new Error('Claude 返回未完成：' + reason);
      this.tokens(j.message?.usage ?? j.usage);
      const b = j.content_block;
      if (b?.type === 'tool_use') this.tool(j.index, b.id, b.name, Object.keys(b.input ?? {}).length ? JSON.stringify(b.input) : '');
      if (b?.type === 'text' && b.text) this.delta({ content: b.text });
      const d = j.delta;
      if (d?.type === 'text_delta') this.delta({ content: d.text });
      if (d?.type === 'input_json_delta') this.tool(j.index, '', '', d.partial_json);
      if (j.type === 'message' || j.type === 'message_stop') {
        for (const block of j.content ?? []) {
          if (block.type === 'text') this.delta({ content: block.text });
          if (block.type === 'tool_use') this.tool(this.count++, block.id, block.name, JSON.stringify(block.input));
        }
        this.finished = true;
        this.delta({}, j.stop_reason ?? 'stop');
      }
      return;
    }
    if (this.protocol === 'gemini') {
      this.tokens(j.usageMetadata);
      const c = j.candidates?.[0];
      if (j.promptFeedback?.blockReason) throw new Error('Gemini 拒绝请求：' + j.promptFeedback.blockReason);
      for (const part of c?.content?.parts ?? []) {
        if (part.text && !part.thought) this.delta({ content: part.text });
        if (part.functionCall) {
          const i = this.count++;
          const f = part.functionCall;
          if (part.thoughtSignature) this.signatures.set(i, part.thoughtSignature);
          this.tool(i, f.id ?? 'gemini_' + Date.now() + '_' + i, f.name, JSON.stringify(f.args ?? {}));
        }
      }
      if (c?.finishReason) {
        if (c.finishReason !== 'STOP') throw new Error('Gemini 返回未完成：' + c.finishReason);
        this.finished = true;
        this.delta({}, c.finishReason);
      }
      return;
    }
    if (j.type === 'response.output_text.delta') this.delta({ content: j.delta });
    if (j.type === 'response.output_item.added' && j.item?.type === 'function_call') this.item(j.output_index, j.item);
    if (j.type === 'response.function_call_arguments.delta') {
      const call = this.responseCalls.get(j.output_index);
      if (call) call.arguments = (call.arguments ?? '') + j.delta;
    }
    if (j.type === 'response.output_item.done') this.item(j.output_index, j.item);
    if (j.type === 'response.incomplete' || j.status === 'incomplete' || j.status === 'failed') throw new Error('Responses 返回未完成，请检查模型和输出限制');
    if (j.type === 'response.completed' || Array.isArray(j.output)) {
      const res = j.response ?? j;
      this.tokens(res.usage);
      const streamed = this.hasText;
      if (res.output?.length) {
        this.reasoning.length = 0;
        if (res.output.some((item: Json) => item.type === 'function_call')) this.responseCalls.clear();
      }
      for (const [i, item] of (res.output ?? []).entries()) {
        this.item(i, item);
        if (!streamed && item.type === 'message') for (const p of item.content ?? []) {
          if (p.text || p.refusal) this.delta({ content: p.text ?? p.refusal });
        }
      }
      for (const x of this.responseCalls.values()) this.tool(this.count++, x.call_id, x.name, x.arguments);
      this.finished = true;
      this.delta({}, this.count ? 'tool_calls' : 'stop');
    }
  }
  checkComplete() {
    if (!this.finished) throw new Error('模型响应中断，已停止执行未完成的操作');
  }
}
