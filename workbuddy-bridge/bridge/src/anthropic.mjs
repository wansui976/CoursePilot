// Optional Anthropic-compatible surface: /v1/messages → OpenAI upstream → Anthropic SSE.
// Anthropic-shaped clients work end to end; the OpenAI path stays primary (§8.4).
import { randomUUID } from 'node:crypto';

import { BodyError, classifyTransportError, classifyUpstreamError, prepareChatBody } from './upstream.mjs';
import { createSseScanner, drainWithAbort, estimateTokens, guardRequest, isDonePayload, parseSseLine } from './openai.mjs';
import { corsHeadersFor } from './auth.mjs';

const DEFAULT_MAX_TOKENS = 4096;

/** Anthropic request → OpenAI chat request. `system` becomes a leading system message. */
export function toOpenAiBody(input) {
  const messages = [];
  const systemText =
    typeof input?.system === 'string'
      ? input.system
      : Array.isArray(input?.system)
        ? input.system.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
        : '';
  if (systemText.trim()) messages.push({ role: 'system', content: systemText });

  for (const m of Array.isArray(input?.messages) ? input.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    let content = '';
    const toolUses = [];
    const toolResults = [];

    if (typeof m.content === 'string') {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (typeof block?.text === 'string') content += block.text;
        else if (block?.type === 'tool_use') {
          toolUses.push({
            id: block.id ?? `toolu_${randomUUID()}`,
            type: 'function',
            function: { name: block.name ?? '', arguments: JSON.stringify(block.input ?? {}) },
          });
        } else if (block?.type === 'tool_result') {
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id ?? '',
            content: Array.isArray(block.content)
              ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('')
              : typeof block.content === 'string'
                ? block.content
                : '',
          });
        }
      }
    }

    for (const tr of toolResults) messages.push(tr);
    if (content !== '' || toolUses.length > 0) {
      const msg = { role, content };
      if (toolUses.length > 0) msg.tool_calls = toolUses;
      messages.push(msg);
    }
  }

  const tools = (Array.isArray(input?.tools) ? input.tools : [])
    .map((t) => {
      if (!t || typeof t !== 'object') return null;
      const name = t.name ?? t?.function?.name;
      if (!name) return null;
      return {
        type: 'function',
        function: {
          name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.input_schema ?? t.parameters ?? { type: 'object', properties: {} },
        },
      };
    })
    .filter(Boolean);

  const out = {
    model: input?.model,
    messages,
    max_tokens: Number(input?.max_tokens ?? DEFAULT_MAX_TOKENS) || DEFAULT_MAX_TOKENS,
  };
  if (tools.length > 0) {
    out.tools = tools;
    out.tool_choice = input?.tool_choice?.type === 'any' ? 'required' : 'auto';
  }
  if (typeof input?.temperature === 'number') out.temperature = input.temperature;
  if (typeof input?.top_p === 'number') out.top_p = input.top_p;
  if (Array.isArray(input?.stop_sequences) && input.stop_sequences.length > 0) out.stop = input.stop_sequences;
  return out;
}

/** OpenAI usage → Anthropic usage (input/output tokens only; extras kept in x_workbuddy). */
export function toAnthropicUsage(usage, fallback = {}) {
  if (!usage) {
    return { input_tokens: fallback.prompt ?? 0, output_tokens: fallback.completion ?? 0 };
  }
  return {
    input_tokens: Number(usage.prompt_tokens ?? 0),
    output_tokens: Number(usage.completion_tokens ?? 0),
    ...(usage.x_workbuddy ? { x_workbuddy: usage.x_workbuddy } : {}),
  };
}

export function createAnthropicService(runtime) {
  const { credentials, config, log } = runtime;

  function sse(res, event, data) {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  async function messages(req, res, bridge) {
    const { readJsonBody, sendJson, openUpstream } = bridge;

    // Same concurrency + budget gate as the OpenAI surface. Without it this route is a
    // free way past maxInflight and the credits budget (H2).
    const gate = await guardRequest(runtime, { log });
    if (!gate.ok) {
      const err = gate.body?.error ?? {};
      sendJson(res, gate.status, {
        type: 'error',
        error: { type: err.type ?? 'api_error', message: err.message ?? 'bridge busy' },
      });
      return;
    }

    // The reserved slot is returned on every exit path, after the relay unwinds.
    let slotHeld = true;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      gate.release();
    };

    try {
      let raw;
      try {
        raw = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err?.status ?? 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: '请求体不是合法 JSON' },
        });
        return;
      }
      if (!credentials?.present) {
        sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'WorkBuddy 凭据缺失：vault 无 accessToken' } });
        return;
      }

      let body;
      try {
        body = prepareChatBody(toOpenAiBody(raw), { systemPreamble: config.systemPreamble, log });
      } catch (err) {
        sendJson(res, 400, {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: String(err?.message ?? err),
            ...(err instanceof BodyError && err.param ? { param: err.param } : {}),
          },
        });
        return;
      }

      const model = String(body.model ?? raw?.model ?? 'default');
      // Anthropic's Messages API also defaults stream to false. Callers that omit the flag
      // want one message object, not an event stream.
      const wantsStream = raw?.stream === true;
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);

      const totalMs = config.upstream?.timeoutMs ?? 300000;
      let timedOut = false;
      const totalTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('bridge_upstream_timeout'));
      }, totalMs);
      totalTimer.unref?.();

      let opened;
      try {
        opened = await openUpstream(runtime, { body, model, signal: controller.signal });
      } catch (err) {
        res.off('close', onClose);
        clearTimeout(totalTimer);
        throw err;
      }

      if (!opened.ok) {
        res.off('close', onClose);
        clearTimeout(totalTimer);
        if (opened.aborted) {
          if (timedOut && !res.writableEnded) {
            sendJson(res, 504, {
              type: 'error',
              error: { type: 'timeout_error', message: `上游 ${Math.round(totalMs / 1000)}s 内无响应` },
            });
          }
          return;
        }
        const upstream = opened.body?.error ?? {};
        sendJson(res, opened.status ?? 502, {
          type: 'error',
          error: { type: upstream.type ?? 'api_error', message: upstream.message ?? 'upstream error' },
          x_workbuddy: opened.body?.x_workbuddy ?? null,
        });
        return;
      }

      try {
        if (wantsStream) await relayAnthropicStream({ res, upstreamRes: opened.res, model, controller, promptEstimate: opened.promptEstimate });
        else await aggregateAnthropic({ res, upstreamRes: opened.res, model, promptEstimate: opened.promptEstimate, sendJson });
      } catch (err) {
        log?.warn?.('anthropic_relay_failed', { error: String(err?.message ?? err), model });
        if (!res.headersSent) {
          const classified = classifyTransportError(err);
          sendJson(res, classified.status, {
            type: 'error',
            error: { type: 'api_error', message: classified.body?.error?.message ?? '上游连接中断' },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      } finally {
        res.off('close', onClose);
        clearTimeout(totalTimer);
      }
    } finally {
      releaseSlot();
    }
  }

  /** message_start → content_block_start → content_block_delta → message_delta → message_stop */
  async function relayAnthropicStream({ res, upstreamRes, model, controller, promptEstimate = 0 }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeadersFor(res.req, config.cors),
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    let textIndex = -1;
    let started = false;
    let usage = null;
    let finishReason = null;
    let content = '';

    const startMessage = () => {
      if (started) return;
      started = true;
      sse(res, 'message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: Number(usage?.prompt_tokens ?? promptEstimate ?? 0), output_tokens: 0 },
        },
      });
      sse(res, 'ping', { type: 'ping' });
    };

    const handleLine = (line) => {
      const parsed = parseSseLine(line);
      if (parsed.kind !== 'data' || isDonePayload(parsed.payload)) return;
      let j;
      try {
        j = JSON.parse(parsed.payload);
      } catch {
        return;
      }
      if (j?.usage) usage = j.usage;
      const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
      if (!choice) return;

      startMessage();
      const text = choice.delta?.content;
      if (typeof text === 'string' && text !== '') {
        if (textIndex < 0) {
          textIndex = 0;
          sse(res, 'content_block_start', { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } });
        }
        content += text;
        sse(res, 'content_block_delta', { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text } });
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    const scanner = createSseScanner();
    const decoder = new TextDecoder('utf-8');
    let broken = null;
    try {
      for await (const chunk of upstreamRes.body) {
        if (res.writableEnded) {
          controller.abort();
          break;
        }
        scanner.push(decoder.decode(chunk, { stream: true }), handleLine);
        await drainWithAbort(res, controller.signal);
        if (controller.signal.aborted) break;
      }
      scanner.push(decoder.decode(), handleLine);
      scanner.flush(handleLine);
    } catch (err) {
      broken = err;
      log?.warn?.('anthropic_stream_broken', { error: String(err?.message ?? err), model });
    } finally {
      startMessage();
      if (textIndex >= 0) sse(res, 'content_block_stop', { type: 'content_block_stop', index: textIndex });
      if (broken) sse(res, 'error', { type: 'error', error: { type: 'api_error', message: 'upstream_aborted' } });
      sse(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: broken ? 'end_turn' : finishReason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null },
        usage: toAnthropicUsage(usage, { prompt: promptEstimate, completion: estimateTokens(content) }),
      });
      sse(res, 'message_stop', { type: 'message_stop' });
      if (!res.writableEnded) res.end();
    }
  }

  async function aggregateAnthropic({ res, upstreamRes, model, promptEstimate = 0, sendJson }) {
    const scanner = createSseScanner();
    const decoder = new TextDecoder('utf-8');
    let content = '';
    let usage = null;
    let finishReason = null;

    const handleLine = (line) => {
      const parsed = parseSseLine(line);
      if (parsed.kind !== 'data' || isDonePayload(parsed.payload)) return;
      let j;
      try {
        j = JSON.parse(parsed.payload);
      } catch {
        return;
      }
      if (j?.usage) usage = j.usage;
      const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
      if (!choice) return;
      if (typeof choice.delta?.content === 'string') content += choice.delta.content;
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    for await (const chunk of upstreamRes.body) scanner.push(decoder.decode(chunk, { stream: true }), handleLine);
    scanner.push(decoder.decode(), handleLine);
    scanner.flush(handleLine);

    sendJson(res, 200, {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: content }],
      stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn',
      stop_sequence: null,
      usage: toAnthropicUsage(usage, { prompt: promptEstimate, completion: estimateTokens(content) }),
    });
  }

  return { messages, toOpenAiBody, toAnthropicUsage };
}
