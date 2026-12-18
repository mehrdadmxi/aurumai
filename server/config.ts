import type {
  ApiConnectionStatus,
  ApiHealthSummary,
  ApifySourceEntry,
  SignalDecision,
  SystemConfig,
} from '../src/types.ts';
import { DEFAULT_XAUUSD_SOURCES, maskSecret, resolveApifyToken } from '../src/lib/tradingRules.ts';
import { getEnvVar } from './env.ts';
import { getGeminiPoolMaskedSummary } from './geminiPool.ts';
import {
  getExperientialLabsPoolMaskedSummary,
  getFreeAiPoolMaskedSummary,
  getGensparkPoolMaskedSummary,
  getOpenAiPoolMaskedSummary,
} from './openaiService.ts';
import { getCloudflareAiMaskedSummary } from './cloudflareAiService.ts';

export interface ApiTelemetryEntry {
  status: ApiConnectionStatus;
  lastSuccessfulRequest: string | null;
  lastError: string | null;
}

export interface AnalysisLogEntry {
  id: string;
  createdAt: string;
  decision: SignalDecision;
  status: 'completed' | 'rejected' | 'failed';
  error?: string;
  goldReferencePrice: number | null;
}

const SECRET_PLACEHOLDERS = new Set([
  'MY_GEMINI_API_KEY',
  'MY_GOLDAPI_API_KEY',
  'MY_APIFY_API_TOKEN',
  'MY_NEWS_API_KEY',
  'MY_MARKETAUX_API_KEY',
]);

function readConfiguredSecret(raw?: string): string {
  const val = (raw || '').trim();
  return val && !SECRET_PLACEHOLDERS.has(val.toUpperCase()) ? val : '';
}

function readConfiguredNewsSecret(): string {
  return (
    readConfiguredSecret(getEnvVar('MARKETAUX_API_KEY')) ||
    readConfiguredSecret(getEnvVar('MARKETAUX_API_KEYS')) ||
    readConfiguredSecret(getEnvVar('NEWS_API_KEY'))
  );
}

class RuntimeStore {
  config: SystemConfig = {
    freeDailyQuota: 3,
    vipDailyQuota: 25,
    goldCacheSeconds: 60,
    supportedLanguages: ['fa', 'en'],
    vipOverrideEnabled: false,
    persistentBackendConfigured: true,
  };

  xauusdSources: ApifySourceEntry[] = [...DEFAULT_XAUUSD_SOURCES];

  telemetry: Record<
    | 'GoldAPI'
    | 'Apify'
    | 'Gemini'
    | 'GPT'
    | 'Genspark'
    | 'ExperientialLabs'
    | 'FreeAI'
    | 'CloudflareAI'
    | 'NewsAPI',
    ApiTelemetryEntry
  > = {
    GoldAPI: {
      status: 'disconnected',
      lastSuccessfulRequest: null,
      lastError: readConfiguredSecret(getEnvVar('GOLDAPI_API_KEY'))
        ? null
        : 'GOLDAPI_API_KEY is not configured in environment secrets.',
    },
    Apify: {
      status: 'disconnected',
      lastSuccessfulRequest: null,
      lastError: resolveApifyToken(getEnvVar('APIFY_API_TOKEN'), getEnvVar('GOLDAPI_API_KEY'))
        ? null
        : 'APIFY_API_TOKEN is not configured in environment secrets.',
    },
    Gemini: {
      status: getGeminiPoolMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getGeminiPoolMaskedSummary().configured
        ? null
        : 'GEMINI_API_KEY is not configured in environment secrets.',
    },
    GPT: {
      status: getOpenAiPoolMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getOpenAiPoolMaskedSummary().configured
        ? null
        : 'OPENAI_API_KEY is not configured in environment secrets.',
    },
    Genspark: {
      status: getGensparkPoolMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getGensparkPoolMaskedSummary().configured
        ? null
        : 'GENSPARK_API_KEY is not configured in environment secrets.',
    },
    ExperientialLabs: {
      status: getExperientialLabsPoolMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getExperientialLabsPoolMaskedSummary().configured
        ? null
        : 'EXPERIENTIALLABS_API_KEY is not configured in environment secrets.',
    },
    FreeAI: {
      status: getFreeAiPoolMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getFreeAiPoolMaskedSummary().configured
        ? null
        : 'FREEAI_API_KEY is not configured in environment secrets.',
    },
    CloudflareAI: {
      status: getCloudflareAiMaskedSummary().configured ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: getCloudflareAiMaskedSummary().configured
        ? null
        : 'Cloudflare AI binding / CLOUDFLARE_API_TOKEN is not configured.',
    },
    NewsAPI: {
      status: readConfiguredNewsSecret() ? 'connected' : 'disconnected',
      lastSuccessfulRequest: null,
      lastError: readConfiguredNewsSecret()
        ? null
        : 'MARKETAUX_API_KEY / NEWS_API_KEY is not configured.',
    },
  };

  analysisLogs: AnalysisLogEntry[] = [];
  dailyUsageByClient: Map<string, { date: string; count: number }> = new Map();

  recordApiSuccess(
    name:
      | 'GoldAPI'
      | 'Apify'
      | 'Gemini'
      | 'GPT'
      | 'Genspark'
      | 'ExperientialLabs'
      | 'FreeAI'
      | 'CloudflareAI'
      | 'NewsAPI'
  ) {
    this.telemetry[name] = {
      status: 'connected',
      lastSuccessfulRequest: new Date().toISOString(),
      lastError: null,
    };
  }

  recordApiError(
    name:
      | 'GoldAPI'
      | 'Apify'
      | 'Gemini'
      | 'GPT'
      | 'Genspark'
      | 'ExperientialLabs'
      | 'FreeAI'
      | 'CloudflareAI'
      | 'NewsAPI',
    error: string,
    status: ApiConnectionStatus = 'error'
  ) {
    this.telemetry[name] = {
      ...this.telemetry[name],
      status,
      lastError: error,
    };
  }

  addAnalysisLog(entry: AnalysisLogEntry) {
    this.analysisLogs.unshift(entry);
    if (this.analysisLogs.length > 100) {
      this.analysisLogs.length = 100;
    }
  }

  getTodayDateKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  getClientUsage(clientKey: string): number {
    const today = this.getTodayDateKey();
    const record = this.dailyUsageByClient.get(clientKey);
    if (!record || record.date !== today) return 0;
    return record.count;
  }

  incrementClientUsage(clientKey: string): number {
    const today = this.getTodayDateKey();
    const current = this.getClientUsage(clientKey);
    const next = current + 1;
    this.dailyUsageByClient.set(clientKey, { date: today, count: next });
    return next;
  }

  getApiHealthSummaries(): ApiHealthSummary[] {
    const geminiSummary = getGeminiPoolMaskedSummary();
    const openAiSummary = getOpenAiPoolMaskedSummary();
    const gensparkSummary = getGensparkPoolMaskedSummary();
    const xplSummary = getExperientialLabsPoolMaskedSummary();
    const freeAiSummary = getFreeAiPoolMaskedSummary();
    const cfSummary = getCloudflareAiMaskedSummary();
    const keyMap: Record<'GoldAPI' | 'Apify' | 'NewsAPI', string> = {
      GoldAPI: readConfiguredSecret(getEnvVar('GOLDAPI_API_KEY')) || 'XAUS_SPOT_LIVE',
      Apify: resolveApifyToken(getEnvVar('APIFY_API_TOKEN'), getEnvVar('GOLDAPI_API_KEY')),
      NewsAPI: readConfiguredNewsSecret(),
    };

    return (
      [
        'GoldAPI',
        'Apify',
        'Gemini',
        'GPT',
        'Genspark',
        'ExperientialLabs',
        'FreeAI',
        'CloudflareAI',
        'NewsAPI',
      ] as const
    ).map((name) => {
      const t = this.telemetry[name];
      if (name === 'CloudflareAI') {
        return {
          name,
          configured: cfSummary.configured,
          maskedKey: cfSummary.maskedDisplay,
          status: cfSummary.configured ? (t.status === 'disconnected' ? 'connected' : t.status) : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: cfSummary.configured
            ? t.lastError === 'Cloudflare AI binding / CLOUDFLARE_API_TOKEN is not configured.'
              ? null
              : t.lastError
            : t.lastError || 'Cloudflare Workers AI is not configured.',
        };
      }
      if (name === 'Gemini') {
        return {
          name,
          configured: geminiSummary.configured,
          maskedKey: geminiSummary.maskedDisplay,
          status: geminiSummary.configured ? (t.status === 'disconnected' ? 'connected' : t.status) : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: geminiSummary.configured
            ? t.lastError === 'GEMINI_API_KEY is not configured in environment secrets.'
              ? null
              : t.lastError
            : t.lastError || 'Gemini secret is not configured.',
        };
      }
      if (name === 'GPT') {
        return {
          name,
          configured: openAiSummary.configured,
          maskedKey: openAiSummary.maskedDisplay,
          status: openAiSummary.configured ? (t.status === 'disconnected' ? 'connected' : t.status) : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: openAiSummary.configured
            ? t.lastError === 'OPENAI_API_KEY is not configured in environment secrets.'
              ? null
              : t.lastError
            : t.lastError || 'GPT secret is not configured.',
        };
      }
      if (name === 'Genspark') {
        return {
          name,
          configured: gensparkSummary.configured,
          maskedKey: gensparkSummary.maskedDisplay,
          status: gensparkSummary.configured ? (t.status === 'disconnected' ? 'connected' : t.status) : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: gensparkSummary.configured
            ? t.lastError === 'GENSPARK_API_KEY is not configured in environment secrets.'
              ? null
              : t.lastError
            : t.lastError || 'Genspark secret is not configured.',
        };
      }
      if (name === 'ExperientialLabs') {
        return {
          name,
          configured: xplSummary.configured,
          maskedKey: xplSummary.maskedDisplay,
          status: xplSummary.configured ? (t.status === 'disconnected' ? 'connected' : t.status) : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: xplSummary.configured
            ? t.lastError === 'EXPERIENTIALLABS_API_KEY is not configured in environment secrets.'
              ? null
              : t.lastError
            : t.lastError || 'ExperientialLabs secret is not configured.',
        };
      }
      if (name === 'FreeAI') {
        return {
          name,
          configured: freeAiSummary.configured,
          maskedKey: freeAiSummary.maskedDisplay,
          status: freeAiSummary.configured
            ? t.status === 'disconnected'
              ? 'connected'
              : t.status
            : 'disconnected',
          lastSuccessfulRequest: t.lastSuccessfulRequest,
          lastError: freeAiSummary.configured
            ? t.lastError === 'FREEAI_API_KEY is not configured in environment secrets.'
              ? null
              : t.lastError
            : t.lastError || 'FreeAI secret is not configured.',
        };
      }
      const secret = keyMap[name];
      const hasLiveKeylessNews = name === 'NewsAPI' && !secret && t.status === 'connected';
      const configured = Boolean((secret && secret.trim().length > 0) || hasLiveKeylessNews);
      const envName = name === 'GoldAPI' ? 'GOLDAPI_API_KEY' : name === 'Apify' ? 'APIFY_API_TOKEN' : 'NEWS_API_KEY';
      const defaultMissingMsg =
        name === 'NewsAPI'
          ? 'MARKETAUX_API_KEY / NEWS_API_KEY is not configured.'
          : `${envName} is not configured in environment secrets.`;
      return {
        name,
        configured,
        maskedKey:
          name === 'GoldAPI' && secret === 'XAUS_SPOT_LIVE'
            ? 'XAUS.com (Keyless Spot)'
            : hasLiveKeylessNews
              ? 'Multi-Source Live RSS'
              : maskSecret(secret),
        status: configured ? t.status : 'disconnected',
        lastSuccessfulRequest: t.lastSuccessfulRequest,
        lastError: configured
          ? t.lastError === defaultMissingMsg
            ? null
            : t.lastError
          : t.lastError || `${name} secret is not configured.`,
      };
    });
  }
}

export const runtimeStore = new RuntimeStore();
