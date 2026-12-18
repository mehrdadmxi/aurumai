import {
  extractAdminTokenFromHeaders,
  issueAdminSessionToken,
  verifyAdminCredentials,
  verifyAdminSessionToken,
  type AdminEnvLike,
} from '../../src/lib/adminAuth.ts';
import { filterXauusdTradingViewUrls } from '../../src/lib/tradingRules.ts';
import type { AdminOverviewPayload, Language } from '../../src/types.ts';
import { getApifyStatus, runApifySupplementarySync } from '../../server/apifyService.ts';
import { runLiveApiDiagnostics } from '../../server/apiDiagnostics.ts';
import { runtimeStore } from '../../server/config.ts';
import {
  captureRequestEnvSnapshot,
  getEnvVar,
  runWithCapturedEnv,
  runWithRequestEnv,
} from '../../server/env.ts';
import { runMultiTimeframeAnalysis, type UploadedChartInput } from '../../server/geminiAnalysis.ts';
import { getGeminiPoolMaskedSummary } from '../../server/geminiPool.ts';
import { fetchGoldReferencePrice, getSessionGoldTicks } from '../../server/goldApi.ts';
import { fetchMacroGoldNews } from '../../server/newsService.ts';
import {
  type BackupAiProvider,
  getFreeAiPoolMaskedSummary,
  getGptApiKeys,
  getGptPoolMaskedSummary,
  getModelNameForProvider,
  reviewAnalysisWithGpt,
} from '../../server/openaiService.ts';
import { getCloudflareAiMaskedSummary } from '../../server/cloudflareAiService.ts';
import type { PagesContext, PagesEnv } from '../_shared/types.ts';

const MAX_JSON_BYTES = 48 * 1024 * 1024;
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      ...(extraHeaders || {}),
    },
  });
}

function checkRateLimit(request: Request, pathname: string, maxRequests: number, windowMs: number): Response | null {
  const now = Date.now();
  if (rateLimitBuckets.size > 1000) {
    for (const [bucketKey, entry] of rateLimitBuckets.entries()) {
      if (now > entry.resetAt) {
        rateLimitBuckets.delete(bucketKey);
      }
    }
  }
  const clientIp =
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'edge';
  const key = `${pathname}:${clientIp}`;
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (bucket.count >= maxRequests) {
    return jsonResponse(
      {
        error: 'Too many requests. Please wait briefly before retrying.',
        code: 'RATE_LIMITED',
      },
      429
    );
  }
  bucket.count += 1;
  return null;
}

function getAdminEnv(env?: PagesEnv): AdminEnvLike {
  return {
    ADMIN_USERNAME:
      (typeof env?.ADMIN_USERNAME === 'string' ? env.ADMIN_USERNAME : undefined) ??
      getEnvVar('ADMIN_USERNAME'),
    ADMIN_PASSWORD:
      (typeof env?.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : undefined) ??
      getEnvVar('ADMIN_PASSWORD'),
    ADMIN_SECRET:
      (typeof env?.ADMIN_SECRET === 'string' ? env.ADMIN_SECRET : undefined) ??
      getEnvVar('ADMIN_SECRET'),
  };
}

async function requireAdminAuth(request: Request, env?: PagesEnv): Promise<Response | null> {
  const token = extractAdminTokenFromHeaders(request.headers);
  const verified = await verifyAdminSessionToken(token, getAdminEnv(env));
  if (!verified.valid) {
    return jsonResponse(
      {
        error: 'Admin authorization required. Please sign in with valid admin credentials.',
        code: 'ADMIN_UNAUTHORIZED',
      },
      401
    );
  }
  return null;
}

class RequestJsonError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readJsonBody<T>(request: Request): Promise<T> {
  const declaredLen = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BYTES) {
    throw new RequestJsonError(
      'Uploaded images exceed the maximum request size limit.',
      413,
      'PAYLOAD_TOO_LARGE'
    );
  }
  const raw = await request.text();
  if (raw.length > MAX_JSON_BYTES) {
    throw new RequestJsonError(
      'Uploaded images exceed the maximum request size limit.',
      413,
      'PAYLOAD_TOO_LARGE'
    );
  }
  if (!raw.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new RequestJsonError('Malformed JSON request payload.', 400, 'INVALID_JSON');
  }
}

function resolveClientKey(request: Request): string {
  return (
    request.headers.get('x-client-id')?.trim() ||
    request.headers.get('cf-connecting-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'web-client'
  );
}

export async function handleApiRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  return runWithRequestEnv(env, async () => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

  try {
    if (method === 'GET' && path === '/api/health') {
      return jsonResponse({
        ok: true,
        service: 'Aurum AI',
        runtime: 'cloudflare-pages',
        timestamp: new Date().toISOString(),
      });
    }

    if (method === 'GET' && path === '/api/market/gold') {
      const limited = checkRateLimit(request, path, 30, 60_000);
      if (limited) return limited;
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const data = await fetchGoldReferencePrice(forceRefresh);
      return jsonResponse({
        market: data,
        sessionTicks: getSessionGoldTicks(),
      });
    }

    if (method === 'GET' && path === '/api/market/apify') {
      return jsonResponse(getApifyStatus());
    }

    if (method === 'GET' && path === '/api/news') {
      const limited = checkRateLimit(request, path, 20, 60_000);
      if (limited) return limited;
      const lang: Language = url.searchParams.get('lang') === 'en' ? 'en' : 'fa';
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const feed = await fetchMacroGoldNews(lang, forceRefresh);
      return jsonResponse(feed);
    }

    if (method === 'GET' && path === '/api/subscription/status') {
      const clientKey = resolveClientKey(request);
      const tier = runtimeStore.config.vipOverrideEnabled ? 'VIP' : 'FREE';
      const dailyLimit =
        tier === 'VIP' ? runtimeStore.config.vipDailyQuota : runtimeStore.config.freeDailyQuota;
      const usedToday = runtimeStore.getClientUsage(clientKey);
      return jsonResponse({
        tier,
        dailyLimit,
        usedToday,
        remainingToday: Math.max(0, dailyLimit - usedToday),
        config: runtimeStore.config,
      });
    }

    if (method === 'POST' && path === '/api/analyze') {
      const limited = checkRateLimit(request, path, 10, 60_000);
      if (limited) return limited;

      const clientKey = resolveClientKey(request);
      const tier = runtimeStore.config.vipOverrideEnabled ? 'VIP' : 'FREE';
      const dailyLimit =
        tier === 'VIP' ? runtimeStore.config.vipDailyQuota : runtimeStore.config.freeDailyQuota;
      const usedToday = runtimeStore.getClientUsage(clientKey);

      if (usedToday >= dailyLimit) {
        return jsonResponse(
          {
            error: `Daily analysis quota reached (${usedToday}/${dailyLimit} for ${tier} plan).`,
            code: 'QUOTA_EXCEEDED',
          },
          429
        );
      }

      const body = await readJsonBody<{
        charts?: UploadedChartInput[];
        language?: Language;
        skipGptReview?: boolean;
      }>(request);

      const language: Language = body?.language === 'en' ? 'en' : 'fa';
      const charts = body?.charts || [];
      const skipGptReview = Boolean(body?.skipGptReview);

      const envSnapshot = captureRequestEnvSnapshot();
      const encoder = new TextEncoder();
      let streamClosed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          const writeLine = (line: string) => {
            if (streamClosed) return;
            try {
              controller.enqueue(encoder.encode(line));
            } catch {
              streamClosed = true;
            }
          };

          heartbeat = setInterval(() => {
            writeLine('\n');
          }, 5000);

          void runWithCapturedEnv(envSnapshot, async () => {
            try {
              const report = await runMultiTimeframeAnalysis({
                charts,
                language,
                skipGptReview,
                callbacks: {
                  onStage: (stage, totalStages, stageKey, message) => {
                    writeLine(
                      `${JSON.stringify({
                        type: 'stage',
                        stage,
                        totalStages,
                        stageKey,
                        message,
                      })}\n`
                    );
                  },
                },
              });

              runtimeStore.incrementClientUsage(clientKey);
              writeLine(`${JSON.stringify({ type: 'complete', report })}\n`);
            } catch (err) {
              const errObj = err as { message?: string; code?: string };
              writeLine(
                `${JSON.stringify({
                  type: 'error',
                  error: errObj?.message || 'Unexpected error during AI analysis.',
                  errorCode: errObj?.code || 'ANALYSIS_FAILED',
                })}\n`
              );
            } finally {
              if (heartbeat) clearInterval(heartbeat);
              if (!streamClosed) {
                streamClosed = true;
                try {
                  controller.close();
                } catch {
                  // Stream already closed/cancelled
                }
              }
            }
          });
        },
        cancel() {
          streamClosed = true;
          if (heartbeat) clearInterval(heartbeat);
        },
      });

      return withSecurityHeaders(
        new Response(readable, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
          },
        })
      );
    }

    if (method === 'GET' && path === '/api/analyze/gpt-status') {
      const summary = getGptPoolMaskedSummary();
      const freeAiSummary = getFreeAiPoolMaskedSummary();
      const cfSummary = getCloudflareAiMaskedSummary();
      const geminiSummary = getGeminiPoolMaskedSummary();
      return jsonResponse({
        configured: summary.configured,
        model: summary.model,
        freeAiConfigured: freeAiSummary.configured,
        freeAiModel: freeAiSummary.model,
        cloudflareAiConfigured: cfSummary.configured,
        cloudflareAiMode: cfSummary.mode,
        cloudflareModelCount: cfSummary.modelCount,
        geminiConfigured: geminiSummary.configured,
        geminiHealthyKeys: geminiSummary.healthyKeys,
        geminiTotalKeys: geminiSummary.totalKeys,
        geminiStatusReason: geminiSummary.statusReason,
      });
    }

    if (method === 'POST' && path === '/api/analyze/gpt-validate') {
      const limited = checkRateLimit(request, path, 15, 60_000);
      if (limited) return limited;

      const body = await readJsonBody<{
        language?: Language;
        report?: {
          decision?: string;
          marketDirection?: string;
          goldReferencePrice?: number | null;
          tradingPlan?: {
            entryPrice?: number | null;
            stopLoss?: number | null;
            takeProfit1?: number | null;
            riskToRewardRatio?: number | null;
          };
          analysis1H?: { mainTrend?: string };
          analysis15M?: { bosChochMss?: string };
          analysis5M?: { entryConfirmation?: string };
          fundamentalContext?: { relevantEvents?: string };
        };
      }>(request);

      if (!body.report || typeof body.report !== 'object' || !body.report.decision) {
        return jsonResponse(
          {
            error: 'Valid analysis report payload is required for GPT secondary validation.',
            code: 'INVALID_REQUEST',
          },
          400
        );
      }

      if (getGptApiKeys().length === 0) {
        return jsonResponse({
          ok: false,
          configured: false,
          alignmentConfirmed: false,
          verificationNote: '',
          riskAdvisory: '',
          error: 'Backup AI service (OpenAI / Genspark / ExperientialLabs / FreeAI) is not configured in server secrets.',
        });
      }

      const language: Language = body.language === 'en' ? 'en' : 'fa';
      const plan = body.report.tradingPlan || {};
      const numOrNull = (val: unknown): number | null =>
        typeof val === 'number' && Number.isFinite(val) ? val : null;

      let usedProvider = 'GPT' as BackupAiProvider;
      try {
        const review = await reviewAnalysisWithGpt({
          language,
          decision: String(body.report.decision || 'NO TRADE'),
          marketDirection: String(body.report.marketDirection || ''),
          entryPrice: numOrNull(plan.entryPrice),
          stopLoss: numOrNull(plan.stopLoss),
          takeProfit1: numOrNull(plan.takeProfit1),
          rrRatio: numOrNull(plan.riskToRewardRatio),
          goldReferencePrice: numOrNull(body.report.goldReferencePrice),
          newsSummary: String(body.report.fundamentalContext?.relevantEvents || 'Unavailable').slice(0, 400),
          timeframeSummary: `1H: ${String(body.report.analysis1H?.mainTrend || '')} | 15M: ${String(body.report.analysis15M?.bosChochMss || '')} | 5M: ${String(body.report.analysis5M?.entryConfirmation || '')}`,
          callbacks: {
            onProviderSuccess: (provider) => {
              usedProvider = provider;
              runtimeStore.recordApiSuccess(provider);
            },
            onProviderError: (provider, message) => {
              runtimeStore.recordApiError(provider, message, 'error');
            },
          },
        });
        return jsonResponse({
          ok: true,
          configured: true,
          provider: usedProvider,
          model: getModelNameForProvider(usedProvider),
          alignmentConfirmed: review.alignmentConfirmed,
          verificationNote: review.verificationNote,
          riskAdvisory: review.riskAdvisory,
        });
      } catch (gptErr) {
        const msg = gptErr instanceof Error ? gptErr.message : 'Backup AI secondary validation failed.';
        return jsonResponse({
          ok: false,
          configured: true,
          model: getGptPoolMaskedSummary().model,
          alignmentConfirmed: false,
          verificationNote: '',
          riskAdvisory: '',
          error: msg,
        });
      }
    }

    if (method === 'POST' && path === '/api/admin/login') {
      const limited = checkRateLimit(request, path, 15, 60_000);
      if (limited) return limited;

      const body = await readJsonBody<{ username?: string; password?: string }>(request);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const adminEnv = getAdminEnv(env);
      const ok = await verifyAdminCredentials(username, password, adminEnv);
      if (!ok) {
        return jsonResponse(
          {
            error: 'Invalid admin username or password.',
            code: 'INVALID_ADMIN_CREDENTIALS',
          },
          401
        );
      }
      const session = await issueAdminSessionToken(username, adminEnv);
      return jsonResponse({
        ok: true,
        username,
        token: session.token,
        expiresAt: session.expiresAt,
      });
    }

    if (method === 'GET' && path === '/api/admin/overview') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;

      const logs = runtimeStore.analysisLogs;
      const payload: AdminOverviewPayload = {
        persistentAuthConfigured: runtimeStore.config.persistentBackendConfigured,
        stats: {
          totalRegisteredUsers: null,
          activeVipUsers: null,
          totalAnalyses: logs.length,
          successfulAnalyses: logs.filter((l) => l.status === 'completed').length,
          failedAnalyses: logs.filter((l) => l.status === 'failed' || l.status === 'rejected').length,
        },
        apis: runtimeStore.getApiHealthSummaries(),
        recentAnalyses: logs.slice(0, 25),
        config: runtimeStore.config,
      };
      return jsonResponse(payload);
    }

    if (method === 'POST' && path === '/api/admin/config') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;

      const body = await readJsonBody<Partial<typeof runtimeStore.config>>(request);
      if (
        typeof body.freeDailyQuota === 'number' &&
        body.freeDailyQuota >= 1 &&
        body.freeDailyQuota <= 100
      ) {
        runtimeStore.config.freeDailyQuota = Math.floor(body.freeDailyQuota);
      }
      if (
        typeof body.vipDailyQuota === 'number' &&
        body.vipDailyQuota >= 1 &&
        body.vipDailyQuota <= 500
      ) {
        runtimeStore.config.vipDailyQuota = Math.floor(body.vipDailyQuota);
      }
      if (
        typeof body.goldCacheSeconds === 'number' &&
        body.goldCacheSeconds >= 15 &&
        body.goldCacheSeconds <= 3600
      ) {
        runtimeStore.config.goldCacheSeconds = Math.floor(body.goldCacheSeconds);
      }
      if (typeof body.vipOverrideEnabled === 'boolean') {
        runtimeStore.config.vipOverrideEnabled = body.vipOverrideEnabled;
      }
      return jsonResponse({ ok: true, config: runtimeStore.config });
    }

    if (method === 'POST' && path === '/api/admin/apify/sync') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;

      const status = await runApifySupplementarySync();
      return jsonResponse(status);
    }

    if (method === 'POST' && path === '/api/admin/apis/check') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;
      const limited = checkRateLimit(request, path, 10, 60_000);
      if (limited) return limited;

      const report = await runLiveApiDiagnostics();
      return jsonResponse(report);
    }

    if (method === 'POST' && path === '/api/admin/apify/urls') {
      const authError = await requireAdminAuth(request, env);
      if (authError) return authError;

      const { rawJson } = await readJsonBody<{ rawJson?: unknown }>(request);
      let parsed: unknown = rawJson;
      if (typeof rawJson === 'string') {
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          return jsonResponse({ error: 'Invalid JSON payload provided.' }, 400);
        }
      }
      const filtered = filterXauusdTradingViewUrls(parsed);
      if (filtered.length === 0) {
        return jsonResponse(
          {
            error:
              'No valid XAUUSD / TVC:GOLD TradingView URLs found in the uploaded JSON (BTCUSD URLs are ignored).',
          },
          400
        );
      }
      runtimeStore.xauusdSources = filtered;
      return jsonResponse({
        ok: true,
        count: filtered.length,
        xauusdSources: filtered,
      });
    }

    return jsonResponse(
      {
        error: 'API endpoint not found.',
        code: 'API_NOT_FOUND',
      },
      404
    );
  } catch (err) {
    if (err instanceof RequestJsonError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    return jsonResponse(
      {
        error: err instanceof Error ? err.message : 'Internal server error.',
        code: 'INTERNAL_ERROR',
      },
      500
    );
  }
  });
}

export async function onRequest(context: PagesContext): Promise<Response> {
  return handleApiRequest(context);
}
