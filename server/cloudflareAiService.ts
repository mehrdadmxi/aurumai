import type {
  AiCouncilMemberVerdict,
  Language,
  NewsItem,
  TimeframeSlot,
} from '../src/types.ts';
import {
  CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS,
  CLOUDFLARE_FREE_SPECIALIST_MODELS,
  CLOUDFLARE_VISION_CASCADE,
  clampConfidence,
  extractJsonObjectFromModelText,
  normalizeCouncilStance,
  parseOptionalPriceLevel,
} from '../src/lib/aiCouncil.ts';
import { maskSecret } from '../src/lib/tradingRules.ts';
import { getAiBinding, getEnvVar } from './env.ts';
import {
  getFreeAiApiKeys,
  getFreeAiModelName,
  synthesizeReportJsonWithFreeAi,
} from './openaiService.ts';

type ChatMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    >;

interface CloudflareChatMessage {
  role: 'system' | 'user';
  content: ChatMessageContent;
}

export interface CloudflareAiSummary {
  configured: boolean;
  mode: 'binding' | 'rest' | 'none';
  maskedDisplay: string;
  modelCount: number;
}

export function getCloudflareAccountId(): string {
  return (getEnvVar('CLOUDFLARE_ACCOUNT_ID') || getEnvVar('CF_ACCOUNT_ID') || '').trim();
}

export function getCloudflareApiToken(): string {
  return (
    getEnvVar('CLOUDFLARE_API_TOKEN') ||
    getEnvVar('CF_API_TOKEN') ||
    getEnvVar('CLOUDFLARE_AI_TOKEN') ||
    ''
  ).trim();
}

export function hasCloudflareAiAccess(): boolean {
  if (getAiBinding()) return true;
  return Boolean(getCloudflareAccountId() && getCloudflareApiToken());
}

export function getCloudflareAiMaskedSummary(): CloudflareAiSummary {
  const binding = getAiBinding();
  if (binding) {
    return {
      configured: true,
      mode: 'binding',
      maskedDisplay: `Workers AI Binding (env.AI) · ${CLOUDFLARE_FREE_SPECIALIST_MODELS.length} Free Models`,
      modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
    };
  }
  const accountId = getCloudflareAccountId();
  const token = getCloudflareApiToken();
  if (accountId && token) {
    return {
      configured: true,
      mode: 'rest',
      maskedDisplay: `${maskSecret(accountId)} / ${maskSecret(token)} · ${CLOUDFLARE_FREE_SPECIALIST_MODELS.length} Free Models`,
      modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
    };
  }
  return {
    configured: false,
    mode: 'none',
    maskedDisplay: 'Not configured (enable Pages AI binding or CF_ACCOUNT_ID + CF_API_TOKEN)',
    modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
  };
}


export function extractTextFromCloudflareResponse(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim();
  if (!payload || typeof payload !== 'object') return '';

  const extractChoice = (choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>) => {
    const msg = Array.isArray(choices) ? choices[0]?.message : undefined;
    if (typeof msg?.content === 'string' && msg.content.trim()) return msg.content.trim();
    if (Array.isArray(msg?.content)) {
      const parts: string[] = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: unknown; text?: unknown };
        if (b.type === 'thinking' || b.type === 'reasoning') continue;
        if (typeof b.text === 'string' && b.text.trim()) {
          parts.push(b.text.trim());
        }
      }
      if (parts.length > 0) return parts.join('\n');
    }
    if (typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      return msg.reasoning_content.trim();
    }
    return '';
  };

  const extractResponsesOutput = (output: unknown): string => {
    if (!Array.isArray(output)) return '';
    for (let i = output.length - 1; i >= 0; i--) {
      const entry = output[i] as {
        type?: unknown;
        content?: Array<{ type?: unknown; text?: unknown }> | string;
        text?: unknown;
      };
      if (typeof entry?.text === 'string' && entry.text.trim()) return entry.text.trim();
      if (typeof entry?.content === 'string' && entry.content.trim()) return entry.content.trim();
      if (Array.isArray(entry?.content)) {
        for (const part of entry.content) {
          if (typeof part?.text === 'string' && part.text.trim()) {
            return part.text.trim();
          }
        }
      }
    }
    return '';
  };

  const obj = payload as Record<string, unknown>;
  const rootChoice = extractChoice(
    obj.choices as Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> | undefined
  );
  if (rootChoice) return rootChoice;
  const rootOutput = extractResponsesOutput(obj.output);
  if (rootOutput) return rootOutput;
  if (typeof obj.response === 'string' && obj.response.trim()) return obj.response.trim();
  if (typeof obj.output_text === 'string' && obj.output_text.trim()) return obj.output_text.trim();
  if (typeof obj.description === 'string' && obj.description.trim()) return obj.description.trim();
  if (typeof obj.answer === 'string' && obj.answer.trim()) return obj.answer.trim();

  const nested = obj.result;
  if (nested && typeof nested === 'object') {
    const inner = nested as Record<string, unknown>;
    const innerChoice = extractChoice(
      inner.choices as Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> | undefined
    );
    if (innerChoice) return innerChoice;
    const innerOutput = extractResponsesOutput(inner.output);
    if (innerOutput) return innerOutput;
    if (typeof inner.response === 'string' && inner.response.trim()) return inner.response.trim();
    if (typeof inner.output_text === 'string' && inner.output_text.trim()) return inner.output_text.trim();
    if (typeof inner.description === 'string' && inner.description.trim()) return inner.description.trim();
    if (typeof inner.answer === 'string' && inner.answer.trim()) return inner.answer.trim();
  }

  return '';
}

function isReadableStreamLike(val: unknown): val is ReadableStream<Uint8Array> {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as { getReader?: unknown }).getReader === 'function'
  );
}

function isThinkingModel(modelId: string): boolean {
  return (
    modelId === '@cf/google/gemma-4-26b-a4b-it' ||
    modelId === '@cf/qwen/qwen3.8-27b' ||
    modelId === '@cf/zai-org/glm-4.7-flash'
  );
}

export function extractSseDeltaFromEventData(dataStr: string): { content: string; reasoning: string } {
  const trimmed = dataStr.trim();
  if (!trimmed || trimmed === '[DONE]') return { content: '', reasoning: '' };
  try {
    const parsed = JSON.parse(trimmed) as {
      response?: unknown;
      output_text?: unknown;
      text?: unknown;
      choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
    };
    if (typeof parsed.response === 'string') {
      return { content: parsed.response, reasoning: '' };
    }
    if (typeof parsed.output_text === 'string') {
      return { content: parsed.output_text, reasoning: '' };
    }
    if (typeof parsed.text === 'string') {
      return { content: parsed.text, reasoning: '' };
    }
    const delta = parsed.choices?.[0]?.delta;
    const reasoningText =
      typeof delta?.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta?.reasoning === 'string'
          ? delta.reasoning
          : '';
    return {
      content: typeof delta?.content === 'string' ? delta.content : '',
      reasoning: reasoningText,
    };
  } catch {
    return { content: '', reasoning: '' };
  }
}

async function readCloudflareSseStream(
  stream: ReadableStream<Uint8Array>,
  modelId: string,
  totalTimeoutMs: number,
  interChunkIdleMs = 12_000
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const startedAt = Date.now();
  let buffer = '';
  let contentOut = '';
  let reasoningOut = '';

  const processLine = (line: string) => {
    const clean = line.trim();
    if (!clean.startsWith('data:')) return;
    const payload = clean.slice(5).trim();
    const { content, reasoning } = extractSseDeltaFromEventData(payload);
    if (content) contentOut += content;
    if (reasoning) reasoningOut += reasoning;
  };

  try {
    while (true) {
      const remainingTotal = totalTimeoutMs - (Date.now() - startedAt);
      if (remainingTotal <= 0) {
        if (contentOut.trim() || reasoningOut.trim()) break;
        throw new Error(`Cloudflare AI stream timed out (${modelId})`);
      }
      // Allow the full remaining timeout for the first chunk (multimodal prefill),
      // then enforce interChunkIdleMs once chunks have begun arriving.
      const hasReceivedAnyChunk = Boolean(contentOut || reasoningOut);
      const stepTimeout = hasReceivedAnyChunk
        ? Math.min(interChunkIdleMs, remainingTotal)
        : remainingTotal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let readRes: ReadableStreamReadResult<Uint8Array>;
      try {
        readRes = await Promise.race([
          reader.read().finally(() => {
            if (timer) clearTimeout(timer);
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Cloudflare AI stream timed out (${modelId})`)),
              stepTimeout
            );
          }),
        ]);
      } catch (stepErr) {
        if (contentOut.trim()) {
          break;
        }
        throw stepErr;
      }

      if (readRes.done) {
        buffer += decoder.decode();
        for (const line of buffer.split(/\r?\n/)) {
          processLine(line);
        }
        break;
      }

      buffer += decoder.decode(readRes.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const finalText = contentOut.trim() || reasoningOut.trim();
  if (!finalText) {
    throw new Error(`Cloudflare AI stream returned empty output (${modelId}).`);
  }
  return finalText;
}

function resolveRestBaseUrl(accountId: string): string {
  const gateway = (getEnvVar('CLOUDFLARE_AI_GATEWAY_URL') || '').trim().replace(/\/+$/, '');
  if (gateway) return gateway;
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai`;
}

async function runCloudflareModelText(params: {
  modelId: string;
  messages: CloudflareChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  disableThinking?: boolean;
  preferStream?: boolean;
  moondreamImageDataUrl?: string;
  moondreamPrompt?: string;
}): Promise<string> {
  const timeoutMs = params.timeoutMs ?? 14_000;
  const temperature = params.temperature ?? 0.2;
  const maxTokens = params.maxTokens ?? 1200;
  const disableThinking = params.disableThinking ?? true;
  const binding = getAiBinding();
  const thinkingKwargs =
    disableThinking && isThinkingModel(params.modelId)
      ? { chat_template_kwargs: { enable_thinking: false } }
      : {};

  let bindingError: unknown = null;
  if (binding) {
    const runWithTimeout = async (inputPayload: Record<string, unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const raw = await Promise.race([
          binding.run(params.modelId, inputPayload).finally(() => {
            if (timer) clearTimeout(timer);
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Cloudflare AI binding timed out (${params.modelId})`)),
              timeoutMs
            );
          }),
        ]);
        if (isReadableStreamLike(raw)) {
          return await readCloudflareSseStream(raw, params.modelId, timeoutMs, 12_000);
        }
        return extractTextFromCloudflareResponse(raw);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      if (params.moondreamImageDataUrl && params.moondreamPrompt) {
        try {
          const text = await runWithTimeout({
            task: 'query',
            image: params.moondreamImageDataUrl,
            question: params.moondreamPrompt,
            reasoning: false,
            max_tokens: maxTokens,
            stream: false,
          });
          if (text) return text;
        } catch (mdErr) {
          const mdMsg = mdErr instanceof Error ? mdErr.message : '';
          if (/timed out/i.test(mdMsg)) throw mdErr;
          // Fall back to standard chat/messages interface below if schema differs
        }
      }

      if (params.modelId === '@cf/openai/gpt-oss-20b') {
        try {
          const text = await runWithTimeout({
            input: params.messages,
          });
          if (text) return text;
        } catch (gptOssErr) {
          const msg = gptOssErr instanceof Error ? gptOssErr.message : '';
          if (/timed out/i.test(msg)) throw gptOssErr;
        }
      }

      const executeChatAttempt = async (withThinkingKwargs: boolean, withStream: boolean) => {
        const payload: Record<string, unknown> = {
          messages: params.messages,
          temperature,
          max_tokens: maxTokens,
          ...(withStream ? { stream: true } : {}),
          ...(withThinkingKwargs ? thinkingKwargs : {}),
        };
        return runWithTimeout(payload);
      };

      const wantStream = Boolean(params.preferStream);
      const hasKwargs = Object.keys(thinkingKwargs).length > 0;

      try {
        const text = await executeChatAttempt(hasKwargs, wantStream);
        if (text) return text;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || '');
        if (/timed out/i.test(msg)) {
          throw err;
        }
        if (params.modelId.includes('llama') && /agree|license|accept/i.test(msg)) {
          await runWithTimeout({ prompt: 'agree' }).catch(() => undefined);
          const retryText = await executeChatAttempt(hasKwargs, false);
          if (retryText) return retryText;
        }
        if (hasKwargs || wantStream) {
          const fallbackText = await executeChatAttempt(false, false);
          if (fallbackText) return fallbackText;
        }
        throw err;
      }

      throw new Error(`Cloudflare AI binding returned empty output for ${params.modelId}.`);
    } catch (err) {
      bindingError = err;
      // If REST API credentials are also configured, allow falling through to REST API below
      if (!(getCloudflareAccountId() && getCloudflareApiToken())) {
        throw err;
      }
    }
  }

  const accountId = getCloudflareAccountId();
  const apiToken = getCloudflareApiToken();
  if (!accountId || !apiToken) {
    if (bindingError instanceof Error) throw bindingError;
    throw Object.assign(
      new Error(
        'Cloudflare Workers AI is not configured (missing env.AI binding or CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN).'
      ),
      { code: 'CLOUDFLARE_AI_NOT_CONFIGURED' }
    );
  }

  const base = resolveRestBaseUrl(accountId);

  // Try native Cloudflare Workers AI /run/{modelId} schema first for Moondream 3.1
  if (params.moondreamImageDataUrl && params.moondreamPrompt) {
    try {
      const runEndpoint = `${base}/run/${params.modelId}`;
      const nativeRes = await fetch(runEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify({
          task: 'query',
          image: params.moondreamImageDataUrl,
          question: params.moondreamPrompt,
          reasoning: false,
          max_tokens: maxTokens,
        }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, 8_000)),
      });
      if (nativeRes.ok) {
        const nativeJson = await nativeRes.json();
        const text = extractTextFromCloudflareResponse(nativeJson);
        if (text) return text;
      }
    } catch {
      // Fall back to OpenAI-compatible endpoint below
    }
  }

  // @cf/openai/gpt-oss-20b uses Responses API ({ input: ... }) on /v1/responses or /run
  if (params.modelId === '@cf/openai/gpt-oss-20b') {
    const responsesEndpoint = base.endsWith('/v1')
      ? `${base}/responses`
      : `${base}/v1/responses`;
    try {
      const respRes = await fetch(responsesEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify({
          model: params.modelId,
          input: params.messages,
          reasoning: { effort: 'low' },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (respRes.ok) {
        const rawBody = await respRes.text().catch(() => '');
        const parsed = JSON.parse(rawBody);
        const text = extractTextFromCloudflareResponse(parsed);
        if (text) return text;
      }
    } catch {
      // Fall back to /v1/chat/completions or /run below
    }
  }

  const compatEndpoint = base.endsWith('/v1')
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;

  const res = await fetch(compatEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      model: params.modelId,
      messages: params.messages,
      temperature,
      max_tokens: maxTokens,
      ...thinkingKwargs,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.ok) {
    const rawBody = await res.text().catch(() => '');
    try {
      const json = JSON.parse(rawBody);
      const text = extractTextFromCloudflareResponse(json);
      if (text) return text;
    } catch {
      if (rawBody.trim()) return rawBody.trim();
    }
    throw new Error(`Cloudflare AI (${params.modelId}) returned empty response body.`);
  }

  const errPreview = await res.text().catch(() => '');

  // If /v1/chat/completions rejects schema/model (400/404/422), try native /run/{modelId}
  if (!base.endsWith('/v1') && (res.status === 400 || res.status === 404 || res.status === 422)) {
    try {
      const runEndpoint = `${base}/run/${params.modelId}`;
      const runPayload =
        params.modelId === '@cf/openai/gpt-oss-20b'
          ? { input: params.messages }
          : { messages: params.messages, temperature, max_tokens: maxTokens, ...thinkingKwargs };
      const runRes = await fetch(runEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify(runPayload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (runRes.ok) {
        const runJson = await runRes.json();
        const text = extractTextFromCloudflareResponse(runJson);
        if (text) return text;
      }
    } catch {
      // Preserve primary compat error below
    }
  }

  throw new Error(
    `Cloudflare AI (${params.modelId}) returned HTTP ${res.status}: ${errPreview.slice(0, 220)}`
  );
}

export async function probeCloudflareAi(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const startedAt = Date.now();
  if (!hasCloudflareAiAccess()) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: 'Cloudflare AI binding / CLOUDFLARE_API_TOKEN is not configured.',
    };
  }
  try {
    const modelId = '@cf/meta/llama-3.1-8b-instruct-fast';
    const text = await runCloudflareModelText({
      modelId,
      messages: [{ role: 'user', content: 'Reply OK' }],
      temperature: 0,
      maxTokens: 12,
      timeoutMs: 7_000,
    });
    return {
      ok: Boolean(text.trim()),
      latencyMs: Date.now() - startedAt,
      message: text.trim()
        ? `Workers AI connected (${modelId})`
        : 'Cloudflare Workers AI returned empty response.',
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: err instanceof Error ? err.message : 'Cloudflare Workers AI probe failed.',
    };
  }
}

export function isDegenerateModelText(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length < 12) return true;

  // Detect known Persian tokenizer hallucination/nonsense artifacts from small English VLMs
  if (/(?:آزمایش‌های\s+(?:ازدواج|کله|استخوان)|استخوان‌های\s+ازدواج)/.test(cleaned)) {
    return true;
  }

  // Detect token repetition loops (e.g. "از استفاده از استفاده از استفاده...")
  const tokens = cleaned.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length >= 12) {
    const bigramCounts = new Map<string, number>();
    for (let i = 0; i < tokens.length - 1; i++) {
      const bg = `${tokens[i]} ${tokens[i + 1]}`;
      const nextCount = (bigramCounts.get(bg) || 0) + 1;
      bigramCounts.set(bg, nextCount);
      if (nextCount >= 4) return true;
    }
    const uniqueRatio = new Set(tokens).size / tokens.length;
    if (tokens.length >= 18 && uniqueRatio < 0.42) {
      return true;
    }
  }
  return false;
}

export async function scoutChartWithMoondream(params: {
  chart5mDataUrl: string;
}): Promise<string> {
  const moondreamModel = '@cf/moondream/moondream3.1-9B-A2B';
  const prompt =
    'Inspect this XAUUSD 5M trading chart screenshot. Read the current price region on the right price axis, note recent candle direction (bullish/bearish engulfing, rejection wicks, sweep), and list any visible indicators. Keep under 60 words in plain English.';
  try {
    const note = await runCloudflareModelText({
      modelId: moondreamModel,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: params.chart5mDataUrl } },
          ],
        },
      ],
      temperature: 0.1,
      maxTokens: 160,
      timeoutMs: 4_500,
      moondreamImageDataUrl: params.chart5mDataUrl,
      moondreamPrompt: prompt,
    });
    return isDegenerateModelText(note) ? '' : note.trim();
  } catch {
    return '';
  }
}

const REPORT_JSON_SHAPE_GUIDE = `{
  "finalDecision": "BUY" | "SELL" | "NO TRADE",
  "marketDirection": "string",
  "chartInspections": [{ "timeframeSlot": "1H" | "15M" | "5M", "isFinancialChart": true, "detectedSymbol": "XAUUSD", "isXauusdOrGold": true, "detectedTimeframe": "1H", "matchesSelectedSlot": true, "isReadable": true, "priceAxisVisible": true, "timeAxisVisible": true, "visibleIndicators": [], "appearsIncompleteOrStale": false, "extractedCurrentPrice": null, "notes": "string" }],
  "analysis1H": { "mainTrend": "", "marketStructure": "", "importantLevels": "", "technicalObservations": "" },
  "analysis15M": { "marketStructure": "", "liquidity": "", "bosChochMss": "", "fvgOrderBlocks": "", "importantLevels": "" },
  "analysis5M": { "entryConfirmation": "", "candlestickConfirmation": "", "entryZone": "", "setupValidity": "" },
  "tradingPlan": { "entryZone": "", "entryPrice": null, "stopLoss": null, "takeProfit1": null, "takeProfit2": null, "takeProfit3": null, "entryTimeframe": "5M", "invalidationLevel": "", "invalidationPrice": null, "plannedVsCurrentNote": "" },
  "scores": { "priceAction": 7, "marketStructure": 7, "volume": null, "candlestickConfirmation": 7, "multiTimeframeAlignment": 7, "fundamentalContext": null, "explanations": { "priceAction": "", "marketStructure": "", "volume": "", "candlestickConfirmation": "", "multiTimeframeAlignment": "", "fundamentalContext": "" } },
  "fundamentalContext": { "relevantEvents": "", "newsImpact": "", "usdContext": "", "riskConditions": "" },
  "setupInvalidation": "",
  "detailedExplanation": { "decisionReason": "", "supportingConfirmations": "", "timeframeAlignment": "", "invalidationConditions": "", "priceProximityCheck": "" }
}`;

async function inspectSingleChartWithCandidates(params: {
  chart: { timeframe: TimeframeSlot; mimeType: string; dataUrl: string };
  candidates: Array<{ modelId: string; displayName: string; timeoutMs: number }>;
}): Promise<{ timeframe: TimeframeSlot; modelId: string; summary: string }> {
  const prompt = `Inspect this single ${params.chart.timeframe} trading chart screenshot accurately.
Verify whether it is a financial candlestick/bar chart with readable price numbers on the right axis.
Extract exact numeric details:
1) Current/latest price value on the right axis + highest swing high & lowest swing low prices visible.
2) Market structure: directional trend, BOS/CHoCH/MSS levels, BSL/SSL liquidity sweeps, FVG/OB price zones.
3) Recent candle pattern (engulfing, rejection wick, displacement) and candidate Entry, Stop Loss, and TP1/TP2/TP3 price levels if 5M/15M.
4) Visible symbol name or indicators.
Keep the answer factual, number-focused, and concise (under 135 words).`;

  const errors: string[] = [];
  for (const candidate of params.candidates) {
    const isMoondream = candidate.modelId === '@cf/moondream/moondream3.1-9B-A2B';
    try {
      const summary = await runCloudflareModelText({
        modelId: candidate.modelId,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: params.chart.dataUrl } },
            ],
          },
        ],
        temperature: 0.1,
        maxTokens: 340,
        timeoutMs: candidate.timeoutMs,
        disableThinking: true,
        preferStream: !isMoondream,
        ...(isMoondream
          ? { moondreamImageDataUrl: params.chart.dataUrl, moondreamPrompt: prompt }
          : {}),
      });
      if (summary.trim()) {
        return { timeframe: params.chart.timeframe, modelId: candidate.modelId, summary: summary.trim() };
      }
    } catch (err) {
      errors.push(`${candidate.displayName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`${params.chart.timeframe} vision failed (${errors.join(' | ')})`);
}

async function analyzeChartsViaSingleImageMapReduce(params: {
  charts: Array<{ timeframe: TimeframeSlot; mimeType: string; dataUrl: string }>;
  systemInstruction: string;
  userPrompt: string;
}): Promise<{ parsedRaw: Record<string, unknown>; modelId: string; moondreamScoutNote: string }> {
  const chart1H = params.charts.find((c) => c.timeframe === '1H');
  const chart15M = params.charts.find((c) => c.timeframe === '15M');
  const chart5M = params.charts.find((c) => c.timeframe === '5M');

  const slotTasks: Array<Promise<{ timeframe: TimeframeSlot; modelId: string; summary: string }>> = [];

  if (chart1H) {
    slotTasks.push(
      inspectSingleChartWithCandidates({
        chart: chart1H,
        candidates: [
          { modelId: '@cf/google/gemma-4-26b-a4b-it', displayName: 'Gemma 4 26B Vision', timeoutMs: 11_000 },
          { modelId: '@cf/meta/llama-4-scout-17b-16e-instruct', displayName: 'Llama 4 Scout 17B Vision', timeoutMs: 10_000 },
          { modelId: '@cf/moondream/moondream3.1-9B-A2B', displayName: 'Moondream 3.1 Vision', timeoutMs: 8_000 },
        ],
      })
    );
  }
  if (chart15M) {
    slotTasks.push(
      inspectSingleChartWithCandidates({
        chart: chart15M,
        candidates: [
          { modelId: '@cf/qwen/qwen3.8-27b', displayName: 'Qwen 3.8 27B Vision', timeoutMs: 11_000 },
          { modelId: '@cf/meta/llama-4-scout-17b-16e-instruct', displayName: 'Llama 4 Scout 17B Vision', timeoutMs: 10_000 },
          { modelId: '@cf/moondream/moondream3.1-9B-A2B', displayName: 'Moondream 3.1 Vision', timeoutMs: 8_000 },
        ],
      })
    );
  }
  if (chart5M) {
    slotTasks.push(
      inspectSingleChartWithCandidates({
        chart: chart5M,
        candidates: [
          { modelId: '@cf/meta/llama-4-scout-17b-16e-instruct', displayName: 'Llama 4 Scout 17B Vision', timeoutMs: 10_000 },
          { modelId: '@cf/moondream/moondream3.1-9B-A2B', displayName: 'Moondream 3.1 Vision', timeoutMs: 8_000 },
          { modelId: '@cf/google/gemma-4-26b-a4b-it', displayName: 'Gemma 4 26B Vision', timeoutMs: 11_000 },
        ],
      })
    );
  }

  const settled = await Promise.allSettled(slotTasks);
  const readings: Array<{ timeframe: TimeframeSlot; modelId: string; summary: string }> = [];
  const slotErrors: string[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      readings.push(item.value);
    } else {
      slotErrors.push(item.reason instanceof Error ? item.reason.message : String(item.reason));
    }
  }

  if (readings.length === 0) {
    throw new Error(slotErrors.join(' | '));
  }

  const visualFindingsText = readings
    .map((r) => `=== ${r.timeframe} Chart Visual Extraction (${r.modelId}) ===\n${r.summary}`)
    .join('\n\n');

  const compactSynthSystem =
    'You are Aurum AI, an institutional XAUUSD Technical & Fundamental trading analyst. Synthesize the extracted 1H, 15M, and 5M chart readings together with the macro news/USD context into a single valid JSON object matching the schema. Optimize the best structural Entry, Stop Loss, and Take Profit (Exit TP1-TP3) levels whenever a readable directional edge with RR >= 1.5 exists (BUY: SL < entry < TP1 <= TP2 <= TP3; SELL: SL > entry > TP1 >= TP2 >= TP3). If returning NO TRADE, detailedExplanation.decisionReason and setupInvalidation MUST clearly state the exact technical and fundamental reasons why no trade was taken and what confirmation is required next. Keep each text field crisp (1-2 sentences). Output ONLY strict valid JSON.';

  const compactUserContext = params.userPrompt.slice(0, 1800);
  const synthUserPrompt = `${compactUserContext}

Verified Single-Chart Visual Extractions:
${visualFindingsText}

Return ONLY a single valid JSON object (no markdown fences) matching:
${REPORT_JSON_SHAPE_GUIDE}`;

  const primarySynthModels: Array<{ modelId: string; timeoutMs: number; preferStream: boolean }> = [
    { modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', timeoutMs: 11_500, preferStream: true },
    { modelId: '@cf/meta/llama-3.1-8b-instruct-fast', timeoutMs: 8_500, preferStream: false },
  ];

  const synthErrors: string[] = [];
  for (const synth of primarySynthModels) {
    try {
      const rawJson = await runCloudflareModelText({
        modelId: synth.modelId,
        messages: [
          { role: 'system', content: compactSynthSystem },
          { role: 'user', content: synthUserPrompt },
        ],
        temperature: 0.15,
        maxTokens: 1850,
        timeoutMs: synth.timeoutMs,
        disableThinking: true,
        preferStream: synth.preferStream,
      });
      const parsedRaw = extractJsonObjectFromModelText(rawJson);
      const reading5m = readings.find((r) => r.timeframe === '5M');
      return {
        parsedRaw,
        modelId: `${readings[0].modelId} + ${synth.modelId}`,
        moondreamScoutNote: reading5m?.modelId.includes('moondream') ? reading5m.summary : '',
      };
    } catch (err) {
      synthErrors.push(`${synth.modelId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Parallel backup synthesis race when both primary Cloudflare text synthesizers fail
  const backupSynthModels: Array<{ modelId: string; timeoutMs: number }> = [
    { modelId: '@cf/zai-org/glm-4.7-flash', timeoutMs: 10_000 },
    { modelId: '@cf/qwen/qwen2.5-coder-32b-instruct', timeoutMs: 10_000 },
  ];

  const backupTasks: Array<Promise<{ parsedRaw: Record<string, unknown>; synthModelId: string }>> =
    backupSynthModels.map((synth) =>
      runCloudflareModelText({
        modelId: synth.modelId,
        messages: [
          { role: 'system', content: compactSynthSystem },
          { role: 'user', content: synthUserPrompt },
        ],
        temperature: 0.15,
        maxTokens: 1850,
        timeoutMs: synth.timeoutMs,
        disableThinking: true,
        preferStream: false,
      }).then((rawJson) => ({
        parsedRaw: extractJsonObjectFromModelText(rawJson),
        synthModelId: synth.modelId,
      }))
    );

  if (getFreeAiApiKeys().length > 0) {
    backupTasks.push(
      synthesizeReportJsonWithFreeAi({
        systemPrompt: compactSynthSystem,
        userPrompt: synthUserPrompt,
        timeoutMs: 11_000,
      }).then((parsedRaw) => ({
        parsedRaw,
        synthModelId: `FreeAI(${getFreeAiModelName()})`,
      }))
    );
  }

  try {
    const winner = await Promise.any(backupTasks);
    const reading5m = readings.find((r) => r.timeframe === '5M');
    return {
      parsedRaw: winner.parsedRaw,
      modelId: `${readings[0].modelId} + ${winner.synthModelId}`,
      moondreamScoutNote: reading5m?.modelId.includes('moondream') ? reading5m.summary : '',
    };
  } catch (aggErr) {
    const aggReasons =
      aggErr instanceof AggregateError
        ? aggErr.errors.map((e) => (e instanceof Error ? e.message : String(e)))
        : [aggErr instanceof Error ? aggErr.message : String(aggErr)];
    synthErrors.push(...aggReasons);
  }

  throw new Error(`Synthesis failed after visual scan (${synthErrors.join(' | ')})`);
}

export async function analyzeChartsWithCloudflareVision(params: {
  charts: Array<{ timeframe: TimeframeSlot; mimeType: string; dataUrl: string }>;
  systemInstruction: string;
  userPrompt: string;
  onModelSuccess?: (modelId: string) => void;
  onModelError?: (modelId: string, error: string) => void;
}): Promise<{ parsedRaw: Record<string, unknown>; modelId: string; moondreamScoutNote: string }> {
  const contentParts: Exclude<ChatMessageContent, string> = [];
  for (const chart of params.charts) {
    contentParts.push({ type: 'text', text: `Chart (${chart.timeframe}):` });
    contentParts.push({
      type: 'image_url',
      image_url: { url: chart.dataUrl },
    });
  }
  contentParts.push({
    type: 'text',
    text: `${params.userPrompt}

Keep all JSON text values concise (1-2 crisp sentences each). Return ONLY a single valid JSON object (no markdown fences) matching:
${REPORT_JSON_SHAPE_GUIDE}`,
  });

  // Tier 1: Try the primary multi-chart Vision model once cleanly; if 3-image prefill exceeds latency budget,
  // pivot immediately to Parallel Single-Image Map-Reduce instead of wasting extra time on sequential 3-image retries.
  const primarySpec = CLOUDFLARE_VISION_CASCADE.find(
    (m) => m.modelId === '@cf/google/gemma-4-26b-a4b-it'
  );
  const fastCombinedSpecs = primarySpec ? [primarySpec] : [];

  const modelErrors: string[] = [];
  for (const spec of fastCombinedSpecs) {
    try {
      const rawText = await runCloudflareModelText({
        modelId: spec.modelId,
        messages: [
          { role: 'system', content: params.systemInstruction },
          { role: 'user', content: contentParts },
        ],
        temperature: 0.15,
        maxTokens: 1850,
        timeoutMs: 16_000,
        disableThinking: true,
        preferStream: true,
      });
      const parsedRaw = extractJsonObjectFromModelText(rawText);
      params.onModelSuccess?.(spec.modelId);
      return {
        parsedRaw,
        modelId: spec.modelId,
        moondreamScoutNote: '',
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      modelErrors.push(`${spec.displayName}: ${errMsg}`);
      params.onModelError?.(spec.modelId, errMsg);
    }
  }

  // Tier 2: Parallel Single-Image Map-Reduce (1 image per specialist + Llama 3.3 70B / parallel backup synthesis)
  try {
    const mapReduceResult = await analyzeChartsViaSingleImageMapReduce({
      charts: params.charts,
      systemInstruction: params.systemInstruction,
      userPrompt: params.userPrompt,
    });
    params.onModelSuccess?.(mapReduceResult.modelId);
    return mapReduceResult;
  } catch (mapErr) {
    const mapErrMsg = mapErr instanceof Error ? mapErr.message : String(mapErr);
    modelErrors.push(`Per-Chart Vision Map-Reduce: ${mapErrMsg}`);
    params.onModelError?.('cloudflare-vision-mapreduce', mapErrMsg);
  }

  throw new Error(
    modelErrors.length > 0
      ? `Cloudflare Vision specialists failed (${modelErrors.join(' | ')})`
      : 'All Cloudflare Vision specialists failed to analyze the charts.'
  );
}

export async function runCloudflareEntryCouncil(params: {
  language: Language;
  primaryVisionModelId: string;
  charts: Array<{ timeframe: TimeframeSlot; dataUrl: string }>;
  decision: 'BUY' | 'SELL';
  marketDirection: string;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  rrRatio: number | null;
  goldReferencePrice: number | null;
  analysis1H: string;
  analysis15M: string;
  analysis5M: string;
  newsSummary: string;
  onVerdict?: (verdict: AiCouncilMemberVerdict) => void;
  onModelError?: (modelId: string, error: string) => void;
}): Promise<AiCouncilMemberVerdict[]> {
  if (!hasCloudflareAiAccess()) {
    return [];
  }

  const langInstruction =
    params.language === 'fa'
      ? 'Write summary and keyRisk in concise, professional Persian (Farsi) trading terminology (max 2 sentences each), combining Technical structure + Fundamental news impact to evaluate/refine optimal Entry, Stop Loss, and Take Profit (Exit).'
      : 'Write summary and keyRisk in concise institutional English trading terminology (max 2 sentences each), combining Technical structure + Fundamental news impact to evaluate/refine optimal Entry, Stop Loss, and Take Profit (Exit).';

  const setupBrief = `XAUUSD Setup Requiring Specialist Technical + Fundamental Deliberation & Optimal Entry/SL/Exit Review:
- Proposed Signal: ${params.decision}
- Market Direction: ${params.marketDirection}
- Proposed Levels: Entry=${params.entryPrice ?? 'N/A'} | SL=${params.stopLoss ?? 'N/A'} | TP1=${params.takeProfit1 ?? 'N/A'}, TP2=${params.takeProfit2 ?? 'N/A'}, TP3=${params.takeProfit3 ?? 'N/A'} (RR=${params.rrRatio ? params.rrRatio.toFixed(2) : 'N/A'})
- Live GoldAPI Reference: ${params.goldReferencePrice ?? 'Unavailable'}
- 1H Bias: ${params.analysis1H}
- 15M Structure: ${params.analysis15M}
- 5M Trigger: ${params.analysis5M}
- Macro & Fundamental News: ${params.newsSummary}

Task: Acting as a Technical + Fundamental specialist, assess whether the proposed Entry, Stop Loss, and Exit (TP1) are optimal based on the analysis, state your refined optimal Entry/SL/TP1 in the numeric fields (or confirm the proposed ones), and explain any technical or fundamental risk.
${langInstruction}
Return ONLY valid JSON: {"stance":"APPROVE"|"CAUTION"|"REJECT","confidence":0-100,"summary":"...","keyRisk":"...","recommendedEntry":number|null,"recommendedStopLoss":number|null,"recommendedTakeProfit":number|null}`;

  const chart1H = params.charts.find((c) => c.timeframe === '1H');
  const chart15M = params.charts.find((c) => c.timeframe === '15M');
  const chart5M = params.charts.find((c) => c.timeframe === '5M');

  const tasks: Array<Promise<AiCouncilMemberVerdict | null>> = [];

  // 1. Visual Specialists on Entry Setup (excluding the exact CF model if it already served as primary)
  const visionCandidates = CLOUDFLARE_VISION_CASCADE.slice(0, 2).filter(
    (spec) => spec.modelId !== params.primaryVisionModelId
  );

  for (const spec of visionCandidates) {
    const selectedCharts =
      spec.modelId === '@cf/google/gemma-4-26b-a4b-it'
        ? [chart15M, chart5M].filter((c): c is { timeframe: TimeframeSlot; dataUrl: string } => Boolean(c))
        : [chart1H, chart15M].filter((c): c is { timeframe: TimeframeSlot; dataUrl: string } => Boolean(c));

    if (selectedCharts.length === 0) continue;

    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const userContent: Exclude<ChatMessageContent, string> = [];
          for (const ch of selectedCharts) {
            userContent.push({ type: 'text', text: `${ch.timeframe} Chart:` });
            userContent.push({
              type: 'image_url',
              image_url: { url: ch.dataUrl },
            });
          }
          userContent.push({
            type: 'text',
            text: `You are ${spec.displayName}, serving as ${spec.roleTitleEn}. Visually combine chart structure with macro/fundamental context to verify or refine the best Entry (${params.entryPrice ?? 'N/A'}), Stop Loss (${params.stopLoss ?? 'N/A'}), and Take Profit (${params.takeProfit1 ?? 'N/A'}) for this ${params.decision} setup.\n\n${setupBrief}`,
          });

          const raw = await runCloudflareModelText({
            modelId: spec.modelId,
            messages: [
              {
                role: 'system',
                content:
                  'You are a specialist XAUUSD Technical, Fundamental & Chart Vision Strategist in a multi-AI council focused on optimal Entry, Stop Loss, and Exit targets. Output ONLY strict JSON.',
              },
              { role: 'user', content: userContent },
            ],
            temperature: 0.15,
            maxTokens: 650,
            timeoutMs: 7_500,
          });
          const parsed = extractJsonObjectFromModelText(raw);
          const recommendedEntry = parseOptionalPriceLevel(parsed.recommendedEntry);
          const recommendedStopLoss = parseOptionalPriceLevel(parsed.recommendedStopLoss);
          const recommendedTakeProfit = parseOptionalPriceLevel(parsed.recommendedTakeProfit);
          const verdict: AiCouncilMemberVerdict = {
            id: spec.key,
            modelId: spec.modelId,
            displayName: spec.displayName,
            provider: 'CloudflareAI',
            role: spec.role,
            roleTitleFa: spec.roleTitleFa,
            roleTitleEn: spec.roleTitleEn,
            stance: normalizeCouncilStance(parsed.stance),
            confidence: clampConfidence(parsed.confidence, 76),
            summary: String(parsed.summary || '').trim(),
            keyRisk: String(parsed.keyRisk || '').trim(),
            ...(recommendedEntry !== null ? { recommendedEntry } : {}),
            ...(recommendedStopLoss !== null ? { recommendedStopLoss } : {}),
            ...(recommendedTakeProfit !== null ? { recommendedTakeProfit } : {}),
            latencyMs: Date.now() - start,
          };
          params.onVerdict?.(verdict);
          return verdict;
        } catch (err) {
          params.onModelError?.(
            spec.modelId,
            err instanceof Error ? err.message : 'Vision council check failed.'
          );
          return null;
        }
      })()
    );
  }

  // 2. Moondream 3.1 Vision 5M Visual Pattern Scout
  // Moondream 3.1 is an English-focused VLM: always query it in concise English, reject loops/hallucinations,
  // then evaluate & translate its factual 5M chart observation into the requested language via Llama 3.1 8B Fast.
  const moondreamSpec = CLOUDFLARE_FREE_SPECIALIST_MODELS.find(
    (m) => m.key === 'moondream-3.1-vision'
  );
  if (moondreamSpec && chart5M) {
    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const prompt = `Look at this 5M XAUUSD candlestick chart around price ${
            params.entryPrice ?? 'current price'
          }. In 2 short factual English sentences, describe: 1) visible price level on the right axis, recent candle direction, wicks, or support/resistance near ${
            params.entryPrice ?? 'current price'
          } and SL ${params.stopLoss ?? 'N/A'}; 2) whether visible 5M price action supports ${params.decision} entry or suggests a tighter Entry/SL/TP.`;
          const rawText = await runCloudflareModelText({
            modelId: moondreamSpec.modelId,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: chart5M.dataUrl } },
                ],
              },
            ],
            temperature: 0.1,
            maxTokens: 160,
            timeoutMs: 6_000,
            moondreamImageDataUrl: chart5M.dataUrl,
            moondreamPrompt: prompt,
          });

          let stance = normalizeCouncilStance('CAUTION');
          let confidence = 72;
          let summary = '';
          let keyRisk = '';
          let recommendedEntry: number | null = null;
          let recommendedStopLoss: number | null = null;
          let recommendedTakeProfit: number | null = null;
          let parsedDirectly = false;

          try {
            const parsed = extractJsonObjectFromModelText(rawText);
            const candidateSummary = String(parsed.summary || '').trim();
            if (candidateSummary && !isDegenerateModelText(candidateSummary)) {
              stance = normalizeCouncilStance(parsed.stance);
              confidence = clampConfidence(parsed.confidence, 74);
              summary = candidateSummary;
              keyRisk = String(parsed.keyRisk || '').trim();
              recommendedEntry = parseOptionalPriceLevel(parsed.recommendedEntry);
              recommendedStopLoss = parseOptionalPriceLevel(parsed.recommendedStopLoss);
              recommendedTakeProfit = parseOptionalPriceLevel(parsed.recommendedTakeProfit);
              parsedDirectly = true;
            }
          } catch {
            // Normal Moondream plain-text visual description path below
          }

          if (!parsedDirectly) {
            const englishObservation = rawText.replace(/\s+/g, ' ').trim();
            if (isDegenerateModelText(englishObservation)) {
              return null;
            }

            try {
              const evalRaw = await runCloudflareModelText({
                modelId: '@cf/meta/llama-3.1-8b-instruct-fast',
                messages: [
                  {
                    role: 'system',
                    content:
                      'You convert a 5M XAUUSD visual chart observation from Moondream 3.1 Vision into a structured Technical + Fundamental Entry-Point Council verdict focused on optimal Entry, SL, and TP. Output ONLY valid JSON.',
                  },
                  {
                    role: 'user',
                    content: `Proposed Trade: ${params.decision} XAUUSD | Entry: ${params.entryPrice ?? 'N/A'} | SL: ${params.stopLoss ?? 'N/A'} | TP1: ${params.takeProfit1 ?? 'N/A'}
Macro News: ${params.newsSummary}
Moondream 5M Visual Observation (English): "${englishObservation}"

${langInstruction}
Return ONLY valid JSON: {"stance":"APPROVE"|"CAUTION"|"REJECT","confidence":55-92,"summary":"<concise 1-2 sentence 5M technical+fundamental & entry/SL summary>","keyRisk":"<concise 1-sentence risk note>","recommendedEntry":number|null,"recommendedStopLoss":number|null,"recommendedTakeProfit":number|null}`,
                  },
                ],
                temperature: 0.1,
                maxTokens: 380,
                timeoutMs: 4_500,
              });
              const evaluated = extractJsonObjectFromModelText(evalRaw);
              const evalSummary = String(evaluated.summary || '').trim();
              if (evalSummary && !isDegenerateModelText(evalSummary)) {
                stance = normalizeCouncilStance(evaluated.stance);
                confidence = clampConfidence(evaluated.confidence, 72);
                summary = evalSummary;
                keyRisk = String(evaluated.keyRisk || '').trim();
                recommendedEntry = parseOptionalPriceLevel(evaluated.recommendedEntry);
                recommendedStopLoss = parseOptionalPriceLevel(evaluated.recommendedStopLoss);
                recommendedTakeProfit = parseOptionalPriceLevel(evaluated.recommendedTakeProfit);
              }
            } catch {
              // Fallback only if target language is English so we never emit broken/raw text into Persian UI
              if (params.language === 'en') {
                const lower = englishObservation.toLowerCase();
                if (
                  (params.decision === 'BUY' && /(bullish|support|engulfing|upward|higher low|bounce)/.test(lower) && !/(bearish|resistance|oppos|rejects buy)/.test(lower)) ||
                  (params.decision === 'SELL' && /(bearish|resistance|engulfing|downward|lower high|drop)/.test(lower) && !/(bullish|support|oppos|rejects sell)/.test(lower))
                ) {
                  stance = 'APPROVE';
                  confidence = 75;
                } else if (
                  (params.decision === 'BUY' && /(bearish|resistance|breakdown|oppos|conflict)/.test(lower)) ||
                  (params.decision === 'SELL' && /(bullish|support|breakout|oppos|conflict)/.test(lower))
                ) {
                  stance = 'REJECT';
                  confidence = 70;
                }
                summary = englishObservation;
              }
            }
          }

          if (!summary.trim() || isDegenerateModelText(summary)) return null;
          const verdict: AiCouncilMemberVerdict = {
            id: moondreamSpec.key,
            modelId: moondreamSpec.modelId,
            displayName: moondreamSpec.displayName,
            provider: 'CloudflareAI',
            role: moondreamSpec.role,
            roleTitleFa: moondreamSpec.roleTitleFa,
            roleTitleEn: moondreamSpec.roleTitleEn,
            stance,
            confidence,
            summary: summary.slice(0, 260),
            keyRisk: keyRisk.slice(0, 200),
            ...(recommendedEntry !== null ? { recommendedEntry } : {}),
            ...(recommendedStopLoss !== null ? { recommendedStopLoss } : {}),
            ...(recommendedTakeProfit !== null ? { recommendedTakeProfit } : {}),
            latencyMs: Date.now() - start,
          };
          params.onVerdict?.(verdict);
          return verdict;
        } catch (err) {
          params.onModelError?.(
            moondreamSpec.modelId,
            err instanceof Error ? err.message : 'Moondream scout check failed.'
          );
          return null;
        }
      })()
    );
  }

  // 3. Dedicated Technical, Fundamental, SMC Reasoning & Quantitative Entry/SL/TP Specialists
  for (const spec of CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS) {
    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const raw = await runCloudflareModelText({
            modelId: spec.modelId,
            messages: [
              {
                role: 'system',
                content: `You are ${spec.displayName}, serving on Aurum AI's XAUUSD Council as: ${spec.roleTitleEn}. Integrate BOTH multi-timeframe technical structure AND fundamental macro news to evaluate and refine the best Entry, Stop Loss, and Exit (TP1) levels. Return ONLY valid JSON.`,
              },
              {
                role: 'user',
                content: setupBrief,
              },
            ],
            temperature: 0.15,
            maxTokens: 750,
            timeoutMs: 7_000,
          });
          const parsed = extractJsonObjectFromModelText(raw);
          const summary = String(parsed.summary || '').trim();
          if (!summary) return null;
          const recommendedEntry = parseOptionalPriceLevel(parsed.recommendedEntry);
          const recommendedStopLoss = parseOptionalPriceLevel(parsed.recommendedStopLoss);
          const recommendedTakeProfit = parseOptionalPriceLevel(parsed.recommendedTakeProfit);
          const verdict: AiCouncilMemberVerdict = {
            id: spec.key,
            modelId: spec.modelId,
            displayName: spec.displayName,
            provider: 'CloudflareAI',
            role: spec.role,
            roleTitleFa: spec.roleTitleFa,
            roleTitleEn: spec.roleTitleEn,
            stance: normalizeCouncilStance(parsed.stance),
            confidence: clampConfidence(parsed.confidence, 75),
            summary,
            keyRisk: String(parsed.keyRisk || '').trim(),
            ...(recommendedEntry !== null ? { recommendedEntry } : {}),
            ...(recommendedStopLoss !== null ? { recommendedStopLoss } : {}),
            ...(recommendedTakeProfit !== null ? { recommendedTakeProfit } : {}),
            latencyMs: Date.now() - start,
          };
          params.onVerdict?.(verdict);
          return verdict;
        } catch (err) {
          params.onModelError?.(
            spec.modelId,
            err instanceof Error ? err.message : 'Technical council check failed.'
          );
          return null;
        }
      })()
    );
  }

  const settled = await Promise.allSettled(tasks);
  const verdicts: AiCouncilMemberVerdict[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled' && res.value) {
      verdicts.push(res.value);
    }
  }
  return verdicts;
}

export async function translateNewsWithCloudflareFast(
  items: NewsItem[]
): Promise<Array<{ id: string; headlineFa: string; summaryFa?: string }>> {
  if (items.length === 0 || !hasCloudflareAiAccess()) return [];

  const inputPayload = items.map((item, idx) => ({
    id: String(idx + 1),
    realId: item.id,
    headline: item.headline,
    ...(item.summary ? { summary: item.summary.slice(0, 150) } : {}),
  }));

  const models = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/zai-org/glm-4.7-flash'];
  for (const modelId of models) {
    try {
      const raw = await runCloudflareModelText({
        modelId,
        messages: [
          {
            role: 'system',
            content:
              'You are a professional financial translator specializing in Gold (XAUUSD), Federal Reserve, inflation, and macroeconomics. Translate each English item into natural fluent Persian (Farsi), keeping tickers (XAUUSD, FOMC, CPI, PCE, NFP, DXY, Fed) intact. Return ONLY valid JSON: {"translations":[{"id":"1","headlineFa":"...","summaryFa":"..."}]}.',
          },
          {
            role: 'user',
            content: `Translate:\n${JSON.stringify(
              inputPayload.map(({ id, headline, summary }) => ({ id, headline, summary }))
            )}`,
          },
        ],
        temperature: 0.1,
        maxTokens: 1500,
        timeoutMs: 8_000,
      });

      const parsed = extractJsonObjectFromModelText(raw) as {
        translations?: Array<{ id?: string | number; headlineFa?: string; summaryFa?: string }>;
      };
      if (!Array.isArray(parsed.translations)) continue;

      const byShortId = new Map(inputPayload.map((p) => [p.id, p.realId]));
      const out: Array<{ id: string; headlineFa: string; summaryFa?: string }> = [];
      for (let i = 0; i < parsed.translations.length; i++) {
        const entry = parsed.translations[i];
        const shortId =
          entry?.id !== undefined && entry?.id !== null ? String(entry.id).trim() : String(i + 1);
        const realId = byShortId.get(shortId) || inputPayload[i]?.realId;
        const headlineFa = entry?.headlineFa?.trim();
        if (realId && headlineFa) {
          out.push({
            id: realId,
            headlineFa,
            ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
          });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // Try next fast model
    }
  }

  return [];
}
