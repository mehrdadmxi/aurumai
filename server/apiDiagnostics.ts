import { GoogleGenAI, ThinkingLevel } from '@google/genai/web';
import type { ApiHealthSummary } from '../src/types.ts';
import {
  classifyGeminiRetryAction,
  isLikelyMarketauxKey,
  parseApiKeyPool,
  resolveApifyToken,
} from '../src/lib/tradingRules.ts';
import { getApifyStatus } from './apifyService.ts';
import { hasCloudflareAiAccess, probeCloudflareAi } from './cloudflareAiService.ts';
import { runtimeStore } from './config.ts';
import { getEnvVar } from './env.ts';
import {
  clearGeminiKeyCooldown,
  getGeminiApiKeys,
  getGeminiPoolMaskedSummary,
  markGeminiKeyAuthBlocked,
} from './geminiPool.ts';
import { fetchGoldReferencePrice } from './goldApi.ts';
import { fetchMacroGoldNews } from './newsService.ts';
import {
  type BackupAiProvider,
  discoverAvailableModelAlias,
  getExperientialLabsApiKeys,
  getExperientialLabsModelName,
  getFreeAiApiKeys,
  getFreeAiModelName,
  getGensparkApiKeys,
  getGensparkModelName,
  getGptModelName,
  getOpenAiOnlyKeys,
  resolveExperientialLabsBaseUrl,
  resolveFreeAiBaseUrl,
  resolveGensparkBaseUrls,
  resolveGptBaseUrl,
} from './openaiService.ts';

export interface LiveApiProbeResult {
  name: ApiHealthSummary['name'];
  ok: boolean;
  configured: boolean;
  status: ApiHealthSummary['status'];
  latencyMs: number;
  detail: string;
}

export interface LiveApiDiagnosticsReport {
  checkedAt: string;
  anyAiReady: boolean;
  results: LiveApiProbeResult[];
  apis: ApiHealthSummary[];
}

function redactPossibleKey(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, 'AIza••••')
    .replace(/sk-[0-9A-Za-z_-]{12,}/g, 'sk-••••')
    .replace(/fai_[0-9A-Za-z_-]{10,}/g, 'fai_••••')
    .replace(/api_token=[^&\s]+/gi, 'api_token=••••')
    .slice(0, 220);
}

async function probeGeminiKeys(): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    const detail = 'GEMINI_API_KEY / GEMINI_API_KEYS is not configured in server secrets.';
    runtimeStore.recordApiError('Gemini', detail, 'disconnected');
    return {
      name: 'Gemini',
      ok: false,
      configured: false,
      status: 'disconnected',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  }

  const probeModels: Array<{ model: string; thinkingLevel?: ThinkingLevel }> = [
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-2.5-flash' },
  ];

  const perKeyChecks = await Promise.all(
    keys.map(async (apiKey, index) => {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      let lastError = 'Empty response';
      let lastAction: 'ok' | 'rotate_auth' | 'rotate_cooldown' | 'retry_transient' | 'fatal' = 'fatal';

      for (const candidate of probeModels) {
        try {
          const res = await ai.models.generateContent({
            model: candidate.model,
            contents: 'Reply OK',
            config: {
              ...(candidate.thinkingLevel ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } } : {}),
              abortSignal: AbortSignal.timeout(7_000),
            },
          });
          if ((res.text ?? '').trim()) {
            clearGeminiKeyCooldown(apiKey, candidate.model);
            clearGeminiKeyCooldown(apiKey, 'gemini-3.5-flash-lite');
            return { index, ok: true, model: candidate.model, error: '', action: 'ok' as const };
          }
          lastError = 'Empty response';
        } catch (err) {
          const rawMsg = err instanceof Error ? `${err.name} ${err.message}` : String(err || '');
          const action = classifyGeminiRetryAction(rawMsg);
          lastAction = action;
          lastError = redactPossibleKey(rawMsg);
          if (action === 'rotate_auth') {
            markGeminiKeyAuthBlocked(apiKey, 'auth');
            break;
          }
          if (action !== 'fatal' && !/404|not_found|not found|unsupported/i.test(rawMsg)) {
            break;
          }
        }
      }

      return { index, ok: false, model: '', error: lastError, action: lastAction };
    })
  );

  const firstHealthy = perKeyChecks.find((c) => c.ok);
  const healthyCount = perKeyChecks.filter((c) => c.ok).length;
  const authInvalidCount = perKeyChecks.filter((c) => c.action === 'rotate_auth').length;
  const poolSummary = getGeminiPoolMaskedSummary('gemini-3.5-flash-lite');

  if (healthyCount > 0) {
    runtimeStore.recordApiSuccess('Gemini');
    const detailParts = [
      `${healthyCount}/${poolSummary.totalKeys} keys active (${firstHealthy?.model || 'gemini-3.5-flash-lite'})`,
    ];
    if (authInvalidCount > 0) {
      detailParts.push(`${authInvalidCount} key(s) invalid and skipped automatically`);
    }
    return {
      name: 'Gemini',
      ok: true,
      configured: true,
      status: 'connected',
      latencyMs: Date.now() - startedAt,
      detail: detailParts.join(' · '),
    };
  }

  const firstErr = perKeyChecks[0]?.error || 'All Gemini keys failed live probe.';
  runtimeStore.recordApiError('Gemini', firstErr, 'error');
  return {
    name: 'Gemini',
    ok: false,
    configured: true,
    status: 'error',
    latencyMs: Date.now() - startedAt,
    detail: `0/${keys.length} keys healthy: ${firstErr}`,
  };
}

async function probeOpenAiCompatibleProvider(
  provider: BackupAiProvider
): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  const keys =
    provider === 'GPT'
      ? getOpenAiOnlyKeys()
      : provider === 'Genspark'
        ? getGensparkApiKeys()
        : provider === 'FreeAI'
          ? getFreeAiApiKeys()
          : getExperientialLabsApiKeys();

  if (keys.length === 0) {
    const envName =
      provider === 'GPT'
        ? 'OPENAI_API_KEY'
        : provider === 'Genspark'
          ? 'GENSPARK_API_KEY'
          : provider === 'FreeAI'
            ? 'FREEAI_API_KEY'
            : 'EXPERIENTIALLABS_API_KEY';
    const detail = `${envName} is not configured in environment secrets.`;
    runtimeStore.recordApiError(provider, detail, 'disconnected');
    return {
      name: provider,
      ok: false,
      configured: false,
      status: 'disconnected',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  }

  const baseUrls =
    provider === 'GPT'
      ? [resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'))]
      : provider === 'Genspark'
        ? resolveGensparkBaseUrls(getEnvVar('GENSPARK_BASE_URL'))
        : provider === 'FreeAI'
          ? [resolveFreeAiBaseUrl(getEnvVar('FREEAI_BASE_URL'))]
          : [
              resolveExperientialLabsBaseUrl(
                getEnvVar('EXPERIENTIALLABS_BASE_URL') || getEnvVar('EXPLABS_BASE_URL')
              ),
            ];

  const preferredModel =
    provider === 'GPT'
      ? getGptModelName()
      : provider === 'Genspark'
        ? getGensparkModelName()
        : provider === 'FreeAI'
          ? getFreeAiModelName()
          : getExperientialLabsModelName();

  let lastError = `${provider} connection check failed.`;
  const probeMaxTokens = provider === 'FreeAI' ? 250 : 5;
  const probeTimeoutMs = provider === 'FreeAI' ? 18_000 : 6_000;
  for (const apiKey of keys) {
    for (const baseUrl of baseUrls) {
      let activeModel = preferredModel;
      try {
        const discovery = await discoverAvailableModelAlias({
          baseUrl,
          apiKey,
          preferredModel,
          timeoutMs: 4_500,
        });
        if (discovery.selectedModel) {
          activeModel = discovery.selectedModel;
        }

        const chatRes = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: activeModel,
            messages: [{ role: 'user', content: 'OK' }],
            max_tokens: probeMaxTokens,
          }),
          signal: AbortSignal.timeout(probeTimeoutMs),
        });
        if (chatRes.ok) {
          runtimeStore.recordApiSuccess(provider);
          return {
            name: provider,
            ok: true,
            configured: true,
            status: 'connected',
            latencyMs: Date.now() - startedAt,
            detail: `${provider} connected (${activeModel})`,
          };
        }
        const chatErr = redactPossibleKey(await chatRes.text().catch(() => ''));
        lastError = `${provider} returned HTTP ${chatRes.status}${chatErr ? `: ${chatErr}` : ''}`;
      } catch (err) {
        lastError = redactPossibleKey(err instanceof Error ? err.message : String(err));
      }
    }
  }

  runtimeStore.recordApiError(provider, lastError, 'error');
  return {
    name: provider,
    ok: false,
    configured: true,
    status: 'error',
    latencyMs: Date.now() - startedAt,
    detail: lastError,
  };
}

async function probeCloudflare(): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  if (!hasCloudflareAiAccess()) {
    const detail = 'Cloudflare AI binding / CLOUDFLARE_API_TOKEN is not configured.';
    runtimeStore.recordApiError('CloudflareAI', detail, 'disconnected');
    return {
      name: 'CloudflareAI',
      ok: false,
      configured: false,
      status: 'disconnected',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  }
  const res = await probeCloudflareAi();
  if (res.ok) {
    runtimeStore.recordApiSuccess('CloudflareAI');
  } else {
    runtimeStore.recordApiError('CloudflareAI', res.message, 'error');
  }
  return {
    name: 'CloudflareAI',
    ok: res.ok,
    configured: true,
    status: res.ok ? 'connected' : 'error',
    latencyMs: res.latencyMs,
    detail: res.message,
  };
}

async function probeGold(): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  const gold = await fetchGoldReferencePrice(true);
  const ok = gold.price !== null && gold.status === 'connected';
  return {
    name: 'GoldAPI',
    ok,
    configured: true,
    status: ok ? 'connected' : 'error',
    latencyMs: Date.now() - startedAt,
    detail: ok
      ? `${gold.source}: $${gold.price}`
      : gold.error || 'Live gold reference feed unavailable.',
  };
}

async function probeNews(): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  const rawNewsApiKey = (getEnvVar('NEWS_API_KEY') || '').trim();
  const cleanNewsKey = rawNewsApiKey === 'MY_NEWS_API_KEY' ? '' : rawNewsApiKey;
  const inlineMarketaux = isLikelyMarketauxKey(cleanNewsKey) ? cleanNewsKey : '';
  const marketauxTokens = parseApiKeyPool(
    getEnvVar('MARKETAUX_API_KEY'),
    [getEnvVar('MARKETAUX_API_KEYS'), inlineMarketaux].filter(Boolean).join(',')
  );

  let marketauxNote = '';
  if (marketauxTokens.length > 0) {
    try {
      const mxRes = await fetch(
        `https://api.marketaux.com/v1/news/all?api_token=${encodeURIComponent(
          marketauxTokens[0]
        )}&search=Gold&language=en&limit=1`,
        { signal: AbortSignal.timeout(4_500) }
      );
      if (!mxRes.ok) {
        marketauxNote = `Marketaux token returned HTTP ${mxRes.status}; `;
      }
    } catch {
      marketauxNote = 'Marketaux probe timed out; ';
    }
  }

  const feed = await fetchMacroGoldNews('en', true);
  const ok = feed.status === 'connected' && feed.items.length > 0;
  return {
    name: 'NewsAPI',
    ok,
    configured: feed.providerConfigured,
    status: ok ? 'connected' : 'error',
    latencyMs: Date.now() - startedAt,
    detail: ok
      ? `${marketauxNote}${feed.providerName}: ${feed.items.length} live headlines`
      : `${marketauxNote}${feed.error || 'News feed unavailable.'}`,
  };
}

async function probeApify(): Promise<LiveApiProbeResult> {
  const startedAt = Date.now();
  const token = resolveApifyToken(getEnvVar('APIFY_API_TOKEN'), getEnvVar('GOLDAPI_API_KEY'));
  if (!token) {
    const detail = 'APIFY_API_TOKEN is not configured in environment secrets.';
    runtimeStore.recordApiError('Apify', detail, 'disconnected');
    return {
      name: 'Apify',
      ok: false,
      configured: false,
      status: 'disconnected',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  }
  const apifyStatus = getApifyStatus();
  try {
    const res = await fetch(`https://api.apify.com/v2/acts/${encodeURIComponent(apifyStatus.actorId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) {
      runtimeStore.recordApiSuccess('Apify');
      return {
        name: 'Apify',
        ok: true,
        configured: true,
        status: 'connected',
        latencyMs: Date.now() - startedAt,
        detail: `Actor ${apifyStatus.actorId} reachable`,
      };
    }
    const detail = `Apify returned HTTP ${res.status}`;
    runtimeStore.recordApiError('Apify', detail, 'error');
    return {
      name: 'Apify',
      ok: false,
      configured: true,
      status: 'error',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  } catch (err) {
    const detail = redactPossibleKey(err instanceof Error ? err.message : 'Apify check failed.');
    runtimeStore.recordApiError('Apify', detail, 'error');
    return {
      name: 'Apify',
      ok: false,
      configured: true,
      status: 'error',
      latencyMs: Date.now() - startedAt,
      detail,
    };
  }
}

export async function runLiveApiDiagnostics(): Promise<LiveApiDiagnosticsReport> {
  const results = await Promise.all([
    probeGold(),
    probeApify(),
    probeGeminiKeys(),
    probeOpenAiCompatibleProvider('GPT'),
    probeOpenAiCompatibleProvider('Genspark'),
    probeOpenAiCompatibleProvider('ExperientialLabs'),
    probeOpenAiCompatibleProvider('FreeAI'),
    probeCloudflare(),
    probeNews(),
  ]);

  const anyAiReady = results.some(
    (r) =>
      r.ok &&
      (r.name === 'Gemini' ||
        r.name === 'GPT' ||
        r.name === 'Genspark' ||
        r.name === 'ExperientialLabs' ||
        r.name === 'FreeAI' ||
        r.name === 'CloudflareAI')
  );

  return {
    checkedAt: new Date().toISOString(),
    anyAiReady,
    results,
    apis: runtimeStore.getApiHealthSummaries(),
  };
}
