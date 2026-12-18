import dotenv from 'dotenv';
dotenv.config();
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import {
  extractAdminTokenFromHeaders,
  issueAdminSessionToken,
  verifyAdminCredentials,
  verifyAdminSessionToken,
} from './src/lib/adminAuth.ts';
import { retryWithBackoff, TransientHttpStatusError } from './src/lib/retry.ts';
import { filterXauusdTradingViewUrls } from './src/lib/tradingRules.ts';
import type { AdminOverviewPayload, Language } from './src/types.ts';
import { getApifyStatus, runApifySupplementarySync } from './server/apifyService.ts';
import { runLiveApiDiagnostics } from './server/apiDiagnostics.ts';
import { runtimeStore } from './server/config.ts';
import { runMultiTimeframeAnalysis, type UploadedChartInput } from './server/geminiAnalysis.ts';
import { getGeminiPoolMaskedSummary } from './server/geminiPool.ts';
import { fetchGoldReferencePrice, getSessionGoldTicks } from './server/goldApi.ts';
import { fetchMacroGoldNews } from './server/newsService.ts';
import {
  type BackupAiProvider,
  getFreeAiPoolMaskedSummary,
  getGptApiKeys,
  getGptPoolMaskedSummary,
  getModelNameForProvider,
  reviewAnalysisWithGpt,
} from './server/openaiService.ts';
import { getCloudflareAiMaskedSummary } from './server/cloudflareAiService.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveListenPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  if (process.env.NGINX_PORT && process.env.PORT === process.env.NGINX_PORT) {
    const appPort = Number(process.env.DEFAULT_APP_PORT);
    if (Number.isFinite(appPort) && appPort > 0) return appPort;
  }
  return Number(process.env.PORT) || 3000;
}

const PORT = resolveListenPort();

// Simple in-memory request throttler per IP
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function throttleMiddleware(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (rateLimitBuckets.size > 1000) {
      for (const [bucketKey, entry] of rateLimitBuckets.entries()) {
        if (now > entry.resetAt) {
          rateLimitBuckets.delete(bucketKey);
        }
      }
    }
    const key = `${req.path}:${req.ip || 'local'}`;
    const bucket = rateLimitBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (bucket.count >= maxRequests) {
      res.status(429).json({
        error: 'Too many requests. Please wait briefly before retrying.',
        code: 'RATE_LIMITED',
      });
      return;
    }
    bucket.count += 1;
    next();
  };
}

function getAdminEnv() {
  return {
    ADMIN_USERNAME: process.env.ADMIN_USERNAME,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_SECRET: process.env.ADMIN_SECRET,
  };
}

async function adminGuard(req: Request, res: Response, next: NextFunction) {
  const token = extractAdminTokenFromHeaders(req.headers as Record<string, string | undefined>);
  const verified = await verifyAdminSessionToken(token, getAdminEnv());
  if (!verified.valid) {
    res.status(401).json({
      error: 'Admin authorization required. Please sign in with valid admin credentials.',
      code: 'ADMIN_UNAUTHORIZED',
    });
    return;
  }
  next();
}

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-real-ip',
]);

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

function resolveFirebaseProxyUpstream(): string {
  const explicit = (process.env.FIREBASE_AUTH_UPSTREAM || '').trim();
  if (explicit) {
    return explicit.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
  try {
    const raw = fs.readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8');
    const cfg = JSON.parse(raw) as { projectId?: string; authDomain?: string };
    const authDomain = (cfg.authDomain || '').trim();
    if (authDomain.endsWith('.firebaseapp.com') || authDomain.endsWith('.web.app')) {
      return authDomain;
    }
    if (cfg.projectId) {
      return `${cfg.projectId}.firebaseapp.com`;
    }
  } catch {
    // Fallback below
  }
  return 'aurumai-8f355.firebaseapp.com';
}

function resolveRequestOrigin(req: Request): string {
  const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const proto = forwardedProto || req.protocol || 'https';
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || req.get('host') || `127.0.0.1:${PORT}`;
  return `${proto}://${host}`;
}

function rewriteGoogleProxyScript(
  script: string,
  origin: string,
  mode: 'firebase-auth' | 'gapi'
): string {
  if (mode === 'gapi') {
    return script.replace(/https:\/\/apis\.google\.com/g, `${origin}/__/gapi`);
  }
  return script
    .replace(
      /https:\/\/www\.googleapis\.com\/identitytoolkit\//g,
      `${origin}/__/gapis/identitytoolkit/`
    )
    .replace(/https:\/\/identitytoolkit\.googleapis\.com\//g, `${origin}/__/idtk/`)
    .replace(/https:\/\/securetoken\.googleapis\.com\//g, `${origin}/__/stkn/`)
    .replace(/https:\/\/apis\.google\.com/g, `${origin}/__/gapi`);
}

function readRawRequestBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function proxyUpstreamRequest(
  req: Request,
  res: Response,
  targetUrl: URL,
  scriptRewriteMode?: 'firebase-auth' | 'gapi',
  errorLabel = 'upstream service'
): Promise<void> {
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (!value || HOP_BY_HOP_REQ_HEADERS.has(key.toLowerCase())) continue;
      headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const rawBody = hasBody ? await readRawRequestBody(req) : undefined;
    const isIdempotentMethod = req.method === 'GET' || req.method === 'HEAD';

    const { upstreamRes, buffer } = await retryWithBackoff(
      async () => {
        const response = await fetch(targetUrl.toString(), {
          method: req.method,
          headers,
          body: rawBody && rawBody.length > 0 ? new Uint8Array(rawBody) : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          throw new TransientHttpStatusError(
            `${errorLabel} returned HTTP ${response.status}`,
            response.status
          );
        }
        const payloadBuffer = Buffer.from(await response.arrayBuffer());
        return { upstreamRes: response, buffer: payloadBuffer };
      },
      {
        maxAttempts: isIdempotentMethod ? 3 : 2,
        baseDelayMs: 220,
        maxDelayMs: 1200,
        operationName: `proxy:${errorLabel}`,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          console.warn(
            `[auth-proxy] Retrying ${req.method} ${req.path} -> ${errorLabel} (attempt ${attempt}/${maxAttempts}, delay ${delayMs}ms):`,
            error instanceof Error ? error.message : String(error)
          );
        },
      }
    );

    res.status(upstreamRes.status);
    const setCookies =
      typeof upstreamRes.headers.getSetCookie === 'function'
        ? upstreamRes.headers.getSetCookie()
        : [];
    for (const [key, value] of upstreamRes.headers.entries()) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_RES_HEADERS.has(lower) || (lower === 'set-cookie' && setCookies.length > 0)) {
        continue;
      }
      res.setHeader(key, value);
    }
    if (setCookies.length > 0) {
      res.setHeader('Set-Cookie', setCookies);
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    }

    if (scriptRewriteMode && contentType.includes('javascript')) {
      const rewritten = rewriteGoogleProxyScript(
        buffer.toString('utf8'),
        resolveRequestOrigin(req),
        scriptRewriteMode
      );
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Vary', 'Host, X-Forwarded-Host, X-Forwarded-Proto');
      res.send(rewritten);
      return;
    }

    res.send(buffer);
  } catch (error) {
    if (error instanceof TransientHttpStatusError) {
      console.error(
        `Proxy gateway error (${errorLabel}) [${req.method} ${req.path}]: HTTP ${error.status}`
      );
      res.status(error.status).send(`Bad Gateway: ${errorLabel} returned HTTP ${error.status}.`);
      return;
    }
    console.error(
      `Proxy error (${errorLabel}) [${req.method} ${req.path}]:`,
      error instanceof Error ? error.message : error
    );
    res.status(502).send(`Bad Gateway: failed to reach ${errorLabel}.`);
  }
}

async function proxyFirestoreStreamRequest(
  req: Request,
  res: Response,
  targetUrl: URL
): Promise<void> {
  const abortController = new AbortController();
  const timeoutTimer = setTimeout(() => abortController.abort(), 90_000);
  const onClientClose = () => {
    if (!res.writableFinished) {
      abortController.abort();
    }
  };
  res.on('close', onClientClose);

  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (!value || HOP_BY_HOP_REQ_HEADERS.has(lower) || lower === 'cookie') continue;
      headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const rawBody = hasBody ? await readRawRequestBody(req) : undefined;
    const isIdempotentMethod = req.method === 'GET' || req.method === 'HEAD';

    const upstreamRes = await retryWithBackoff(
      async () => {
        const response = await fetch(targetUrl.toString(), {
          method: req.method,
          headers,
          body: rawBody && rawBody.length > 0 ? new Uint8Array(rawBody) : undefined,
          redirect: 'manual',
          signal: abortController.signal,
        });
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          await response.arrayBuffer().catch(() => undefined);
          throw new TransientHttpStatusError(
            `Cloud Firestore returned HTTP ${response.status}`,
            response.status
          );
        }
        return response;
      },
      {
        maxAttempts: isIdempotentMethod ? 3 : 2,
        baseDelayMs: 250,
        maxDelayMs: 1200,
        operationName: 'proxy:firestore',
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          console.warn(
            `[firestore-proxy] Retrying ${req.method} ${req.path} (attempt ${attempt}/${maxAttempts}, delay ${delayMs}ms):`,
            error instanceof Error ? error.message : String(error)
          );
        },
      }
    );

    if (res.writableEnded || res.destroyed) return;

    res.status(upstreamRes.status);
    for (const [key, value] of upstreamRes.headers.entries()) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_RES_HEADERS.has(lower) || lower === 'set-cookie') continue;
      res.setHeader(key, value);
    }
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    if (!upstreamRes.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream);
    await new Promise<void>((resolve) => {
      nodeStream.on('error', (streamErr) => {
        if (!abortController.signal.aborted) {
          console.warn(
            '[firestore-proxy] Upstream stream ended with error:',
            streamErr instanceof Error ? streamErr.message : String(streamErr)
          );
        }
        if (!res.writableEnded) res.end();
        resolve();
      });
      res.on('error', () => {
        nodeStream.destroy();
        resolve();
      });
      res.on('close', () => {
        nodeStream.destroy();
        resolve();
      });
      nodeStream.on('end', () => resolve());
      nodeStream.pipe(res);
    });
  } catch (error) {
    if (abortController.signal.aborted && (res.writableEnded || res.destroyed)) {
      return;
    }
    if (!res.headersSent) {
      if (error instanceof TransientHttpStatusError) {
        res.status(error.status).json({
          error: {
            code: error.status,
            status: 'UNAVAILABLE',
            message: `Cloud Firestore proxy upstream returned HTTP ${error.status}.`,
          },
        });
      } else {
        console.error(
          `Firestore proxy error [${req.method} ${req.path}]:`,
          error instanceof Error ? error.message : error
        );
        res.status(502).json({
          error: {
            code: 502,
            status: 'UNAVAILABLE',
            message: 'Bad Gateway: failed to reach Cloud Firestore upstream.',
          },
        });
      }
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timeoutTimer);
    res.off('close', onClientClose);
  }
}

export async function createExpressApp(options?: { mountVite?: boolean }) {
  const app = express();
  app.set('trust proxy', 1);
  const firebaseProxyUpstream = resolveFirebaseProxyUpstream();

  app.use((_req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    next();
  });

  // Same-origin Firebase Auth & Hosting helper proxy (avoids direct *.firebaseapp.com timeouts)
  app.all(['/__/auth', '/__/auth/*', '/__/firebase', '/__/firebase/*'], async (req, res) => {
    try {
      const targetUrl = new URL(req.originalUrl, `https://${firebaseProxyUpstream}`);
      const scriptMode = req.path.startsWith('/__/auth') ? 'firebase-auth' : undefined;
      await proxyUpstreamRequest(req, res, targetUrl, scriptMode, 'Firebase auth helper upstream');
    } catch {
      res.status(400).send('Bad Request: invalid Firebase proxy path.');
    }
  });

  // Same-origin proxies for Google Auth REST & GAPI endpoints used by Firebase Auth SDK & helper scripts
  const googleAuthEndpointProxies: Array<{
    prefix: string;
    upstreamOrigin: string;
    label: string;
    scriptRewriteMode?: 'gapi';
  }> = [
    {
      prefix: '/__/idtk',
      upstreamOrigin: 'https://identitytoolkit.googleapis.com',
      label: 'Google Identity Toolkit API',
    },
    {
      prefix: '/__/stkn',
      upstreamOrigin: 'https://securetoken.googleapis.com',
      label: 'Google Secure Token API',
    },
    {
      prefix: '/__/gapis',
      upstreamOrigin: 'https://www.googleapis.com',
      label: 'Google APIs Identity Endpoint',
    },
    {
      prefix: '/__/gapi',
      upstreamOrigin: 'https://apis.google.com',
      label: 'Google API Loader',
      scriptRewriteMode: 'gapi',
    },
  ];

  for (const proxyCfg of googleAuthEndpointProxies) {
    app.all([proxyCfg.prefix, `${proxyCfg.prefix}/*`], async (req, res) => {
      try {
        const strippedPath = req.originalUrl.slice(proxyCfg.prefix.length) || '/';
        const targetUrl = new URL(strippedPath, proxyCfg.upstreamOrigin);
        await proxyUpstreamRequest(
          req,
          res,
          targetUrl,
          proxyCfg.scriptRewriteMode,
          proxyCfg.label
        );
      } catch {
        res.status(400).send(`Bad Request: invalid proxy path for ${proxyCfg.label}.`);
      }
    });
  }

  // Same-origin streaming proxy for Cloud Firestore WebChannel & REST endpoints
  app.all(['/__/firestore', '/__/firestore/*'], async (req, res) => {
    try {
      const strippedPath = req.originalUrl.slice('/__/firestore'.length) || '/';
      const targetUrl = new URL(strippedPath, 'https://firestore.googleapis.com');
      await proxyFirestoreStreamRequest(req, res, targetUrl);
    } catch {
      res.status(400).json({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Bad Request: invalid Firestore proxy path.',
        },
      });
    }
  });

  app.use(express.json({ limit: '48mb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    next();
  });

  // Health Check
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'Aurum AI',
      timestamp: new Date().toISOString(),
    });
  });

  // Live GoldAPI Reference Price
  app.get('/api/market/gold', throttleMiddleware(30, 60_000), async (req, res, next) => {
    try {
      const forceRefresh = req.query.refresh === '1';
      const data = await fetchGoldReferencePrice(forceRefresh);
      res.json({
        market: data,
        sessionTicks: getSessionGoldTicks(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Apify TradingView XAUUSD Status
  app.get('/api/market/apify', (_req, res) => {
    res.json(getApifyStatus());
  });

  // Economic News Adapter
  app.get('/api/news', throttleMiddleware(20, 60_000), async (req, res, next) => {
    try {
      const lang: Language = req.query.lang === 'en' ? 'en' : 'fa';
      const forceRefresh = req.query.refresh === '1';
      const feed = await fetchMacroGoldNews(lang, forceRefresh);
      res.json(feed);
    } catch (err) {
      next(err);
    }
  });

  // Quota & Subscription Status
  app.get('/api/subscription/status', (req, res) => {
    const clientKey = req.header('x-client-id')?.trim() || req.ip || 'web-client';
    const tier = runtimeStore.config.vipOverrideEnabled ? 'VIP' : 'FREE';
    const dailyLimit =
      tier === 'VIP' ? runtimeStore.config.vipDailyQuota : runtimeStore.config.freeDailyQuota;
    const usedToday = runtimeStore.getClientUsage(clientKey);
    res.json({
      tier,
      dailyLimit,
      usedToday,
      remainingToday: Math.max(0, dailyLimit - usedToday),
      config: runtimeStore.config,
    });
  });

  // Main Multi-Timeframe AI Analysis Endpoint (NDJSON streaming stages)
  app.post('/api/analyze', throttleMiddleware(10, 60_000), async (req, res) => {
    const clientKey = req.header('x-client-id')?.trim() || req.ip || 'web-client';
    const tier = runtimeStore.config.vipOverrideEnabled ? 'VIP' : 'FREE';
    const dailyLimit =
      tier === 'VIP' ? runtimeStore.config.vipDailyQuota : runtimeStore.config.freeDailyQuota;
    const usedToday = runtimeStore.getClientUsage(clientKey);

    if (usedToday >= dailyLimit) {
      res.status(429).json({
        error: `Daily analysis quota reached (${usedToday}/${dailyLimit} for ${tier} plan).`,
        code: 'QUOTA_EXCEEDED',
      });
      return;
    }

    const body = req.body as {
      charts?: UploadedChartInput[];
      language?: Language;
      skipGptReview?: boolean;
    };

    const language: Language = body?.language === 'en' ? 'en' : 'fa';
    const charts = body?.charts || [];
    const skipGptReview = Boolean(body?.skipGptReview);

    // Stream NDJSON stages so frontend shows real backend progress
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
      }
    });

    const writeEvent = (payload: Record<string, unknown>) => {
      if (!clientClosed && !res.writableEnded) {
        res.write(`${JSON.stringify(payload)}\n`);
      }
    };

    // Keep proxy / Cloud Run HTTP stream alive during multi-image Gemini inference
    const heartbeat = setInterval(() => {
      if (!clientClosed && !res.writableEnded) {
        res.write('\n');
      }
    }, 5000);

    try {
      const report = await runMultiTimeframeAnalysis({
        charts,
        language,
        skipGptReview,
        callbacks: {
          onStage: (stage, totalStages, stageKey, message) => {
            writeEvent({
              type: 'stage',
              stage,
              totalStages,
              stageKey,
              message,
            });
          },
        },
      });

      runtimeStore.incrementClientUsage(clientKey);
      writeEvent({ type: 'complete', report });
      if (!res.writableEnded) res.end();
    } catch (err) {
      const errObj = err as { message?: string; code?: string };
      writeEvent({
        type: 'error',
        error: errObj?.message || 'Unexpected error during AI analysis.',
        errorCode: errObj?.code || 'ANALYSIS_FAILED',
      });
      if (!res.writableEnded) res.end();
    } finally {
      clearInterval(heartbeat);
    }
  });

  // Safe GPT, Gemini & Cloudflare Specialist AI Status Endpoint (no API keys exposed)
  app.get('/api/analyze/gpt-status', (_req, res) => {
    const summary = getGptPoolMaskedSummary();
    const freeAiSummary = getFreeAiPoolMaskedSummary();
    const cfSummary = getCloudflareAiMaskedSummary();
    const geminiSummary = getGeminiPoolMaskedSummary();
    res.json({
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
  });

  app.post('/api/analyze/gpt-validate', throttleMiddleware(15, 60_000), async (req, res) => {
    const body = (req.body || {}) as {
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
    };

    if (!body.report || typeof body.report !== 'object' || !body.report.decision) {
      res.status(400).json({
        error: 'Valid analysis report payload is required for GPT secondary validation.',
        code: 'INVALID_REQUEST',
      });
      return;
    }

    if (getGptApiKeys().length === 0) {
      res.json({
        ok: false,
        configured: false,
        alignmentConfirmed: false,
        verificationNote: '',
        riskAdvisory: '',
        error: 'Backup AI service (OpenAI / Genspark / ExperientialLabs / FreeAI) is not configured in server secrets.',
      });
      return;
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
      res.json({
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
      res.json({
        ok: false,
        configured: true,
        model: getGptPoolMaskedSummary().model,
        alignmentConfirmed: false,
        verificationNote: '',
        riskAdvisory: '',
        error: msg,
      });
    }
  });

  // Admin Authentication & Protected Admin Endpoints (no raw secrets ever returned!)
  app.post('/api/admin/login', throttleMiddleware(15, 60_000), async (req, res) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const env = getAdminEnv();
    const ok = await verifyAdminCredentials(username, password, env);
    if (!ok) {
      res.status(401).json({
        error: 'Invalid admin username or password.',
        code: 'INVALID_ADMIN_CREDENTIALS',
      });
      return;
    }
    const session = await issueAdminSessionToken(username, env);
    res.json({
      ok: true,
      username,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  app.get('/api/admin/overview', adminGuard, (_req, res) => {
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
    res.json(payload);
  });

  app.post('/api/admin/config', adminGuard, (req, res) => {
    const body = req.body as Partial<typeof runtimeStore.config>;
    if (typeof body.freeDailyQuota === 'number' && body.freeDailyQuota >= 1 && body.freeDailyQuota <= 100) {
      runtimeStore.config.freeDailyQuota = Math.floor(body.freeDailyQuota);
    }
    if (typeof body.vipDailyQuota === 'number' && body.vipDailyQuota >= 1 && body.vipDailyQuota <= 500) {
      runtimeStore.config.vipDailyQuota = Math.floor(body.vipDailyQuota);
    }
    if (typeof body.goldCacheSeconds === 'number' && body.goldCacheSeconds >= 15 && body.goldCacheSeconds <= 3600) {
      runtimeStore.config.goldCacheSeconds = Math.floor(body.goldCacheSeconds);
    }
    if (typeof body.vipOverrideEnabled === 'boolean') {
      runtimeStore.config.vipOverrideEnabled = body.vipOverrideEnabled;
    }
    res.json({ ok: true, config: runtimeStore.config });
  });

  app.post('/api/admin/apify/sync', adminGuard, async (_req, res, next) => {
    try {
      const status = await runApifySupplementarySync();
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/apis/check', adminGuard, throttleMiddleware(10, 60_000), async (_req, res, next) => {
    try {
      const report = await runLiveApiDiagnostics();
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/apify/urls', adminGuard, (req, res) => {
    const { rawJson } = req.body as { rawJson?: unknown };
    let parsed: unknown = rawJson;
    if (typeof rawJson === 'string') {
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        res.status(400).json({ error: 'Invalid JSON payload provided.' });
        return;
      }
    }
    const filtered = filterXauusdTradingViewUrls(parsed);
    if (filtered.length === 0) {
      res.status(400).json({
        error: 'No valid XAUUSD / TVC:GOLD TradingView URLs found in the uploaded JSON (BTCUSD URLs are ignored).',
      });
      return;
    }
    runtimeStore.xauusdSources = filtered;
    res.json({
      ok: true,
      count: filtered.length,
      xauusdSources: filtered,
    });
  });

  // Ensure API body-parser / payload errors return structured JSON instead of HTML
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (!err) {
      next();
      return;
    }
    const errObj = err as { type?: string; status?: number; message?: string };
    if (errObj.type === 'entity.too.large' || errObj.status === 413) {
      res.status(413).json({
        error: 'Uploaded images exceed the maximum request size limit.',
        code: 'PAYLOAD_TOO_LARGE',
      });
      return;
    }
    if (err instanceof SyntaxError || errObj.type === 'entity.parse.failed') {
      res.status(400).json({
        error: 'Malformed JSON request payload.',
        code: 'INVALID_JSON',
      });
      return;
    }
    res.status(errObj.status || 500).json({
      error: errObj.message || 'Internal server error.',
      code: 'INTERNAL_ERROR',
    });
  });

  // Return structured JSON 404 for unknown /api/* routes before SPA fallback
  app.all('/api/*', (_req, res) => {
    res.status(404).json({
      error: 'API endpoint not found.',
      code: 'API_NOT_FOUND',
    });
  });

  // Public legal pages and downloadable 120x120 brand logo for OAuth Branding setup
  app.get(['/privacy', '/privacy/'], (_req, res) => {
    res.sendFile(path.resolve(__dirname, 'public', 'privacy', 'index.html'));
  });
  app.get(['/terms', '/terms/'], (_req, res) => {
    res.sendFile(path.resolve(__dirname, 'public', 'terms', 'index.html'));
  });
  app.get('/download-logo', (_req, res) => {
    res.download(path.resolve(__dirname, 'public', 'aurum-logo-120.png'), 'aurum-logo-120.png');
  });

  // Mount Vite middleware in development or serve built dist in production
  const distDir = path.resolve(__dirname, 'dist');
  const distIndexPath = path.join(distDir, 'index.html');
  const isRunningUnderTsx = process.execArgv.some((arg) => arg.includes('tsx'));
  const isStartLifecycle = process.env.npm_lifecycle_event === 'start';
  const isProductionRuntime =
    process.env.NODE_ENV === 'production' ||
    isStartLifecycle ||
    (!isRunningUnderTsx && fs.existsSync(distIndexPath));
  const shouldMountVite = options?.mountVite ?? !isProductionRuntime;
  if (shouldMountVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (!fs.existsSync(distIndexPath)) {
        res.status(503).send('Production bundle not built yet. Run "npm run build" first.');
        return;
      }
      res.sendFile(distIndexPath);
    });
  }

  return app;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  createExpressApp()
    .then((app) => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`Aurum AI server listening on http://0.0.0.0:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start Aurum AI server:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
