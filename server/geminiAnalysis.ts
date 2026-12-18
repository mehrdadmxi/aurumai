import { ThinkingLevel, Type } from '@google/genai/web';
import type {
  AiCouncilMemberVerdict,
  AnalysisReport,
  ChartInspectionResult,
  GoldMarketData,
  Language,
  NewsFeedState,
  SignalDecision,
  TimeframeSlot,
} from '../src/types.ts';
import {
  clampConfidence,
  extractJsonObjectFromModelText,
  normalizeCouncilStance,
  parseOptionalPriceLevel,
  synthesizeAiCouncilVerdicts,
} from '../src/lib/aiCouncil.ts';
import {
  calculateOverallTechnicalScore,
  classifyGeminiRetryAction,
  evaluateSignalValidity,
  formatGeminiErrorMessage,
  isExplicitNonGoldSymbol,
  localizeValidationOverrides,
  validateImageFileMeta,
} from '../src/lib/tradingRules.ts';
import { runtimeStore } from './config.ts';
import { getEnvVar } from './env.ts';
import {
  executeWithGeminiKeyPool,
  getGeminiApiKeys,
  getGeminiPoolMaskedSummary,
  isGeminiModelUnsupported,
} from './geminiPool.ts';
import {
  type BackupAiProvider,
  getExperientialLabsApiKeys,
  getFreeAiApiKeys,
  getGensparkApiKeys,
  getModelNameForProvider,
  getOpenAiOnlyKeys,
  reviewAnalysisWithGpt,
} from './openaiService.ts';
import {
  analyzeChartsWithCloudflareVision,
  hasCloudflareAiAccess,
  runCloudflareEntryCouncil,
} from './cloudflareAiService.ts';
import { fetchGoldReferencePrice } from './goldApi.ts';
import { getApifyStatus, runApifySupplementarySync } from './apifyService.ts';
import { fetchMacroGoldNews } from './newsService.ts';

export interface UploadedChartInput {
  timeframe: TimeframeSlot;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  base64: string;
  confirmedTimeframe?: boolean;
}

export interface AnalyzeWorkflowCallbacks {
  onStage: (stage: number, totalStages: number, stageKey: string, message: string) => void;
}

const GEMINI_SYSTEM_INSTRUCTION = `You are Aurum AI, an institutional-grade XAUUSD (Gold) integrated Technical & Fundamental trading analyst and Execution Strategist.
Your primary objective is to examine THREE chart screenshots together (1H, 15M, and 5M) alongside live GoldAPI pricing and macroeconomic news context to find the **best, highest-probability Entry, Stop Loss (SL), and progressive Take Profit / Exit (TP1, TP2, TP3) levels** ("BUY" or "SELL") whenever a valid setup (>= 1:1.5 Risk-to-Reward) exists, OR clearly explain why NO TRADE should be taken when structure/macro conditions fail.

OPERATING RULES:
1. Practical Chart Inspection:
   - Determine whether each image is a financial candlestick/bar/line chart with a readable price scale.
   - Trust the user's slot assignment (1H, 15M, 5M) even if TradingView's top-left symbol/timeframe badge is cropped, abbreviated (e.g., 60/15/5/H1/M15/M5), or partially hidden.
   - Only mark isXauusdOrGold = false if the screenshot EXPLICITLY shows a different non-Gold symbol (such as BTCUSD, ETHUSD, EURUSD, NAS100, US30). If the ticker label is cropped or unclear, assume XAUUSD as submitted.
   - If an image is NOT a financial chart (e.g., blank photo, meme, text document) or has NO readable price numbers anywhere on the chart, set finalDecision to "NO TRADE".

2. Integrated Technical + Fundamental Synthesis & Optimal Entry / SL / Exit:
   - 1H Chart: Identify dominant macro trend, major swing highs/lows, supply/demand zones, and liquidity pools.
   - 15M Chart: Map BOS, CHoCH, MSS, liquidity sweeps (BSL/SSL, EQH/EQL), FVGs, and Order Blocks.
   - 5M Chart: Pinpoint the most optimal Entry Price/Zone (limit pullback into OB/FVG or confirmed breakout/rejection), the tightest logical Stop Loss beyond invalidation/liquidity sweep, and optimal Exit levels (TP1 conservative liquidity target >= 1:1.5 RR, TP2 structural target, TP3 extended target).
   - Fundamental Integration: Cross-check visible macro headlines, USD/DXY pressure, Treasury yields, and upcoming Fed/CPI/NFP event risk to validate direction, refine SL buffer against news spikes, or filter risky setups.
   - IMPORTANT: A retracement/pullback on 15M or 5M against the 1H trend is NORMAL in real markets (creating discount buys in a bullish 1H trend or premium sells in a bearish 1H trend). Do NOT treat a normal pullback as a "conflict" requiring NO TRADE—instead, align the trade with the higher-probability structure and place Entry at the optimal reaction level.

3. Strict Evidence & Non-Fabrication Rules:
   - ONLY cite indicators that are visibly rendered on the screenshots (e.g., EMA, RSI, MACD). If none are shown, analyze pure price action and structure.
   - If Volume is NOT visible on the charts, set volumeScore to null (N/A).
   - If News data is marked unavailable in the prompt context, set fundamentalScore to null (N/A) and note news is unavailable.
   - Read prices directly from the visible chart price axis on the screenshots. Never invent prices detached from the uploaded charts.

4. Signal Construction & Mandatory NO TRADE Reason Rule:
   - Return exactly one primary decision: "BUY", "SELL", or "NO TRADE".
   - Actively provide a "BUY" or "SELL" plan with optimal Entry, Stop Loss, and Exit (TP1, TP2, TP3) whenever a directional edge and >= 1:1.5 Risk-to-Reward setup exist on the screenshots.
   - Whenever finalDecision is "NO TRADE", you MUST explicitly state the concrete technical AND fundamental causes in BOTH marketDirection AND detailedExplanation.decisionReason (e.g., choppy directionless range across 15M/5M, counter-trend 5M without CHoCH/engulfing confirmation, SL distance breaking 1:1.5 RR, missing readable price scale, or high-impact Fed/CPI event volatility), AND state in setupInvalidation / analysis5M.setupValidity what specific confirmation or breakout would make a trade valid next.
   - Analyze based on the uploaded charts' own price scale even if the GoldAPI live price differs (the user may be testing historical, replay, or broker/futures Gold charts). Note any price gap vs GoldAPI in plannedVsCurrentNote without forcing NO TRADE.
   - Always ensure numeric Entry, Stop Loss, TP1, TP2, and TP3 satisfy Risk-to-Reward >= 1.5 at TP1 (and preferably 1.8–2.5+):
     - For BUY: stopLoss < entryPrice < takeProfit1 <= takeProfit2 <= takeProfit3.
     - For SELL: stopLoss > entryPrice > takeProfit1 >= takeProfit2 >= takeProfit3.`;

const ANALYSIS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    finalDecision: {
      type: Type.STRING,
      description: 'Must be exactly one of: "BUY", "SELL", or "NO TRADE".',
    },
    marketDirection: {
      type: Type.STRING,
      description: 'Concise summary of overall XAUUSD market direction.',
    },
    chartInspections: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          timeframeSlot: { type: Type.STRING },
          isFinancialChart: { type: Type.BOOLEAN },
          detectedSymbol: { type: Type.STRING },
          isXauusdOrGold: { type: Type.BOOLEAN },
          detectedTimeframe: { type: Type.STRING },
          matchesSelectedSlot: { type: Type.BOOLEAN },
          isReadable: { type: Type.BOOLEAN },
          priceAxisVisible: { type: Type.BOOLEAN },
          timeAxisVisible: { type: Type.BOOLEAN },
          visibleIndicators: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          appearsIncompleteOrStale: { type: Type.BOOLEAN },
          extractedCurrentPrice: { type: Type.NUMBER, nullable: true },
          notes: { type: Type.STRING },
        },
        required: [
          'timeframeSlot',
          'isFinancialChart',
          'detectedSymbol',
          'isXauusdOrGold',
          'detectedTimeframe',
          'matchesSelectedSlot',
          'isReadable',
          'priceAxisVisible',
          'timeAxisVisible',
          'visibleIndicators',
          'appearsIncompleteOrStale',
          'notes',
        ],
      },
    },
    analysis1H: {
      type: Type.OBJECT,
      properties: {
        mainTrend: { type: Type.STRING },
        marketStructure: { type: Type.STRING },
        importantLevels: { type: Type.STRING },
        technicalObservations: { type: Type.STRING },
      },
      required: ['mainTrend', 'marketStructure', 'importantLevels', 'technicalObservations'],
    },
    analysis15M: {
      type: Type.OBJECT,
      properties: {
        marketStructure: { type: Type.STRING },
        liquidity: { type: Type.STRING },
        bosChochMss: { type: Type.STRING },
        fvgOrderBlocks: { type: Type.STRING },
        importantLevels: { type: Type.STRING },
      },
      required: [
        'marketStructure',
        'liquidity',
        'bosChochMss',
        'fvgOrderBlocks',
        'importantLevels',
      ],
    },
    analysis5M: {
      type: Type.OBJECT,
      properties: {
        entryConfirmation: { type: Type.STRING },
        candlestickConfirmation: { type: Type.STRING },
        entryZone: { type: Type.STRING },
        setupValidity: { type: Type.STRING },
      },
      required: [
        'entryConfirmation',
        'candlestickConfirmation',
        'entryZone',
        'setupValidity',
      ],
    },
    tradingPlan: {
      type: Type.OBJECT,
      properties: {
        entryZone: { type: Type.STRING },
        entryPrice: { type: Type.NUMBER, nullable: true },
        stopLoss: { type: Type.NUMBER, nullable: true },
        takeProfit1: { type: Type.NUMBER, nullable: true },
        takeProfit2: { type: Type.NUMBER, nullable: true },
        takeProfit3: { type: Type.NUMBER, nullable: true },
        entryTimeframe: { type: Type.STRING },
        invalidationLevel: { type: Type.STRING },
        invalidationPrice: { type: Type.NUMBER, nullable: true },
        plannedVsCurrentNote: { type: Type.STRING },
      },
      required: ['entryZone', 'entryTimeframe', 'invalidationLevel', 'plannedVsCurrentNote'],
    },
    scores: {
      type: Type.OBJECT,
      properties: {
        priceAction: { type: Type.NUMBER, nullable: true },
        marketStructure: { type: Type.NUMBER, nullable: true },
        volume: { type: Type.NUMBER, nullable: true },
        candlestickConfirmation: { type: Type.NUMBER, nullable: true },
        multiTimeframeAlignment: { type: Type.NUMBER, nullable: true },
        fundamentalContext: { type: Type.NUMBER, nullable: true },
        explanations: {
          type: Type.OBJECT,
          properties: {
            priceAction: { type: Type.STRING },
            marketStructure: { type: Type.STRING },
            volume: { type: Type.STRING },
            candlestickConfirmation: { type: Type.STRING },
            multiTimeframeAlignment: { type: Type.STRING },
            fundamentalContext: { type: Type.STRING },
          },
          required: [
            'priceAction',
            'marketStructure',
            'volume',
            'candlestickConfirmation',
            'multiTimeframeAlignment',
            'fundamentalContext',
          ],
        },
      },
      required: ['explanations'],
    },
    fundamentalContext: {
      type: Type.OBJECT,
      properties: {
        relevantEvents: { type: Type.STRING },
        newsImpact: { type: Type.STRING },
        usdContext: { type: Type.STRING },
        riskConditions: { type: Type.STRING },
      },
      required: ['relevantEvents', 'newsImpact', 'usdContext', 'riskConditions'],
    },
    setupInvalidation: { type: Type.STRING },
    detailedExplanation: {
      type: Type.OBJECT,
      properties: {
        decisionReason: { type: Type.STRING },
        supportingConfirmations: { type: Type.STRING },
        timeframeAlignment: { type: Type.STRING },
        invalidationConditions: { type: Type.STRING },
        priceProximityCheck: { type: Type.STRING },
      },
      required: [
        'decisionReason',
        'supportingConfirmations',
        'timeframeAlignment',
        'invalidationConditions',
        'priceProximityCheck',
      ],
    },
  },
  required: [
    'finalDecision',
    'marketDirection',
    'chartInspections',
    'analysis1H',
    'analysis15M',
    'analysis5M',
    'tradingPlan',
    'scores',
    'fundamentalContext',
    'setupInvalidation',
    'detailedExplanation',
  ],
};

function stripDataUrlPrefix(base64: string): string {
  const idx = base64.indexOf(',');
  return idx >= 0 ? base64.slice(idx + 1) : base64;
}

function normalizeDecision(raw: string | undefined): SignalDecision {
  const upper = (raw || '').trim().toUpperCase();
  if (upper === 'BUY') return 'BUY';
  if (upper === 'SELL') return 'SELL';
  return 'NO TRADE';
}

export async function runMultiTimeframeAnalysis(params: {
  charts: UploadedChartInput[];
  language: Language;
  callbacks: AnalyzeWorkflowCallbacks;
  skipGptReview?: boolean;
}): Promise<AnalysisReport> {
  const { charts, language, callbacks } = params;
  const totalStages = 7;
  const randomBytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(randomBytes);
  const randomSuffix = Array.from(randomBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const analysisId = `aurum-${Date.now()}-${randomSuffix}`;

  // STAGE 1: Validate all three uploaded chart images
  callbacks.onStage(
    1,
    totalStages,
    'validating_charts',
    language === 'fa'
      ? 'در حال اعتبارسنجی تصاویر آپلودشده (1H, 15M, 5M)...'
      : 'Validating uploaded 1H, 15M, and 5M charts...'
  );

  if (!Array.isArray(charts) || charts.length !== 3) {
    throw Object.assign(new Error('Exactly three charts (1H, 15M, 5M) are required.'), {
      code: 'MISSING_IMAGES',
    });
  }

  const slotMap = new Map<TimeframeSlot, UploadedChartInput>();
  for (const chart of charts) {
    if (!['1H', '15M', '5M'].includes(chart.timeframe)) {
      throw Object.assign(new Error(`Invalid timeframe slot: ${chart.timeframe}`), {
        code: 'INVALID_TIMEFRAME',
      });
    }
    const check = validateImageFileMeta({
      mimeType: chart.mimeType,
      sizeBytes: chart.sizeBytes,
      base64: chart.base64,
    });
    if (!check.valid) {
      throw Object.assign(new Error(check.errorMessage || 'Invalid chart image.'), {
        code: check.errorCode || 'INVALID_IMAGE',
      });
    }
    slotMap.set(chart.timeframe, chart);
  }

  const chart1H = slotMap.get('1H');
  const chart15M = slotMap.get('15M');
  const chart5M = slotMap.get('5M');
  if (!chart1H || !chart15M || !chart5M) {
    throw Object.assign(new Error('All three distinct timeframes (1H, 15M, 5M) are required.'), {
      code: 'MISSING_IMAGES',
    });
  }

  const geminiKeys = getGeminiApiKeys();
  const hasGemini = geminiKeys.length > 0;
  const hasHealthyGemini =
    hasGemini &&
    (['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-2.5-flash'] as const).some(
      (m) => !isGeminiModelUnsupported(m) && getGeminiPoolMaskedSummary(m).healthyKeys > 0
    );
  const hasCloudGpt =
    getOpenAiOnlyKeys().length > 0 ||
    getGensparkApiKeys().length > 0 ||
    getExperientialLabsApiKeys().length > 0;
  const hasFreeAi = getFreeAiApiKeys().length > 0;
  const hasCloudflareAi = hasCloudflareAiAccess();

  if (!hasGemini && !hasCloudflareAi) {
    runtimeStore.recordApiError(
      'Gemini',
      'No AI Vision provider configured (missing GEMINI_API_KEY and Cloudflare Workers AI).',
      'disconnected'
    );
    throw Object.assign(
      new Error(
        'AI Vision service is not configured (missing GEMINI_API_KEY or Cloudflare Workers AI).'
      ),
      { code: 'GEMINI_NOT_CONFIGURED' }
    );
  }

  // STAGE 2: Read 1H directional context
  callbacks.onStage(
    2,
    totalStages,
    'reading_1h',
    language === 'fa'
      ? 'در حال بررسی ساختار تایم‌فریم 1H و جهت اصلی بازار...'
      : 'Reading 1H chart and establishing macro directional context...'
  );

  // STAGE 3: Prepare 15M structure + macro/news references
  callbacks.onStage(
    3,
    totalStages,
    'analyzing_15m',
    language === 'fa'
      ? 'در حال آماده‌سازی ساختار بازار 15M، نقدینگی و اخبار اقتصادی...'
      : 'Preparing 15M market structure, liquidity, and macro context...'
  );

  const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  };

  const fallbackGoldData: GoldMarketData = {
    symbol: 'XAUUSD',
    price: null,
    prevClose: null,
    open: null,
    high: null,
    low: null,
    change: null,
    changePercent: null,
    bid: null,
    ask: null,
    timestamp: null,
    fetchedAt: null,
    source: 'GoldAPI (goldapi.io)',
    isCached: false,
    isStale: true,
    status: 'error',
    error: 'Timed out waiting for live gold reference price.',
    disclaimer: 'GoldAPI spot price is a reference market price and not the exact executable price of every broker.',
  };

  const marketauxKey = getEnvVar('MARKETAUX_API_KEY')?.trim() || '';
  const newsKey = getEnvVar('NEWS_API_KEY')?.trim() || '';
  const fallbackNews: NewsFeedState = {
    providerConfigured: Boolean(marketauxKey || newsKey),
    providerName: marketauxKey ? 'Marketaux' : newsKey.startsWith('pub_') ? 'NewsData.io' : 'NewsAPI',
    status: 'disconnected',
    lastFetchedAt: null,
    error: 'Timed out waiting for news feed.',
    items: [],
  };

  const currentApify = getApifyStatus();

  // STAGE 4: Check Live Gold Reference Price + News + Apify
  callbacks.onStage(
    4,
    totalStages,
    'checking_gold_price',
    language === 'fa'
      ? 'در حال استعلام قیمت لحظه‌ای مرجع طلا و بررسی اخبار اقتصادی...'
      : 'Checking live GoldAPI XAUUSD reference price and economic context...'
  );

  const [goldData, newsState, apifyState]: [GoldMarketData, NewsFeedState, ReturnType<typeof getApifyStatus>] =
    await Promise.all([
      withTimeout(fetchGoldReferencePrice(false), 3_500, fallbackGoldData),
      withTimeout(fetchMacroGoldNews('en'), 2_800, fallbackNews),
      currentApify.configured && !currentApify.lastSyncedAt
        ? withTimeout(runApifySupplementarySync(), 2_800, currentApify)
        : Promise.resolve(currentApify),
    ]);

  const goldContextText =
    goldData.price !== null
      ? `GoldAPI XAUUSD Reference Price: $${goldData.price} USD (Data freshness: ${
          goldData.isStale ? 'CACHED/STALE' : goldData.isCached ? 'CACHED (recent)' : 'LIVE'
        }, fetchedAt: ${goldData.fetchedAt}, High: ${goldData.high ?? 'N/A'}, Low: ${
          goldData.low ?? 'N/A'
        }, Daily Change: ${goldData.changePercent ?? 'N/A'}%).`
      : `GoldAPI XAUUSD Reference Price: UNAVAILABLE (${goldData.error || 'Service disconnected'}). State clearly that live reference price verification could not be completed.`;

  const newsContextText =
    newsState.providerConfigured && newsState.items.length > 0
      ? `Recent Economic/Gold News Items (${newsState.items.length}):\n` +
        newsState.items
          .slice(0, 6)
          .map(
            (n) =>
              `- [${n.category} | Impact: ${n.goldImpact}${n.isDelayed ? ' | DELAYED' : ''}] ${
                n.headline
              } (${n.source}, ${n.publishedAt})`
          )
          .join('\n')
      : 'Economic News Provider: NOT CONFIGURED / UNAVAILABLE. You MUST state that news data is currently unavailable and set scores.fundamentalContext to null.';

  const apifyContextText = apifyState.supplementarySummary
    ? `Supplementary TradingView (Apify Actor ${apifyState.actorId}): ${apifyState.supplementarySummary}`
    : `Supplementary TradingView (Apify Actor ${apifyState.actorId}): Unavailable or not run; rely on the three uploaded charts and GoldAPI.`;

  const outputLanguageInstruction =
    language === 'fa'
      ? 'Respond with ALL descriptive text fields written in fluent, professional Persian (Farsi) financial terminology (e.g., روند صعودی/نزولی، شکست ساختار BOS، تغییر کاراکتر CHoCH، گپ ارزش منصفانه FVG، بلاک سفارش OB، حد ضرر، حد سود). Keep finalDecision strictly as "BUY", "SELL", or "NO TRADE".'
      : 'Respond with ALL descriptive text fields written in crisp, institutional English financial terminology. Keep finalDecision strictly as "BUY", "SELL", or "NO TRADE".';

  const userPrompt = `Analyze these THREE XAUUSD chart screenshots together in strict multi-timeframe order:
- Image 1 is user-confirmed as 1H (Main Market Direction).
- Image 2 is user-confirmed as 15M (Market Structure & Liquidity).
- Image 3 is user-confirmed as 5M (Entry Confirmation).

Current Timestamp: ${new Date().toISOString()}
${goldContextText}
${newsContextText}
${apifyContextText}

${outputLanguageInstruction}

Execution Checklist:
- First verify the images are financial price charts with visible price numbers (do NOT reject cropped charts if the ticker or timeframe text is not shown, unless a different symbol like BTCUSD/EURUSD is explicitly visible).
- Synthesize BOTH technical structure (1H bias + 15M structure/liquidity + 5M trigger) AND fundamental news/USD context to find the best Entry, Stop Loss, and Exit (TP1, TP2, TP3) levels whenever a valid setup exists.
- Read Entry, Stop Loss, TP1, TP2, and TP3 strictly from the price scale visible on the uploaded screenshots, ensuring RR >= 1.5 at TP1.
- If the decision is "NO TRADE", clearly explain the exact technical AND fundamental reasons why no trade should be entered in detailedExplanation.decisionReason and state what confirmation would trigger a valid setup next.
- Mention any difference between the screenshot's current price and the GoldAPI reference price (${
    goldData.price ?? 'UNAVAILABLE'
  }) in plannedVsCurrentNote, WITHOUT rejecting valid historical, replay, or broker-offset charts as NO TRADE.`;

  // STAGE 5: Evaluate technical confirmations, RR, and chart structure
  callbacks.onStage(
    5,
    totalStages,
    'evaluating_confirmations',
    language === 'fa'
      ? 'در حال ارزیابی تاییدیه‌های تکنیکال چارت‌ها و بررسی نسبت ریسک به ریوارد (RR)...'
      : 'Evaluating technical confirmations across all charts and Risk-to-Reward (RR)...'
  );

  const toDataUrl = (chart: UploadedChartInput) =>
    chart.base64.startsWith('data:')
      ? chart.base64
      : `data:${chart.mimeType};base64,${chart.base64}`;

  let parsedRaw: Record<string, unknown>;
  let usedGeminiPrimary = false;
  let primaryVisionLabel = 'gemini-3.5-flash-lite';
  let moondreamScoutNote = '';
  let lastTerminalProvider: 'Gemini' | 'CloudflareAI' = 'Gemini';

  try {
    const sharedParts = [
      {
        text: 'Chart 1 (Confirmed Slot: 1H - Main Market Direction):',
      },
      {
        inlineData: {
          mimeType: chart1H.mimeType,
          data: stripDataUrlPrefix(chart1H.base64),
        },
      },
      {
        text: 'Chart 2 (Confirmed Slot: 15M - Market Structure & Liquidity):',
      },
      {
        inlineData: {
          mimeType: chart15M.mimeType,
          data: stripDataUrlPrefix(chart15M.base64),
        },
      },
      {
        text: 'Chart 3 (Confirmed Slot: 5M - Entry Confirmation):',
      },
      {
        inlineData: {
          mimeType: chart5M.mimeType,
          data: stripDataUrlPrefix(chart5M.base64),
        },
      },
      {
        text: userPrompt,
      },
    ];

    const runWithModel = (
      model: string,
      thinkingLevel: ThinkingLevel | undefined,
      timeoutMs: number,
      extra?: { maxTotalMs?: number; maxTransientAttempts?: number }
    ) =>
      executeWithGeminiKeyPool(
        (ai, { abortSignal }) =>
          ai.models.generateContent({
            model,
            contents: { parts: sharedParts },
            config: {
              systemInstruction: GEMINI_SYSTEM_INSTRUCTION,
              ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
              responseMimeType: 'application/json',
              responseSchema: ANALYSIS_RESPONSE_SCHEMA,
              ...(abortSignal ? { abortSignal } : {}),
            },
          }),
        {
          modelScope: model,
          timeoutMs,
          ...extra,
        }
      );

    const singleKeyWithFallback = hasCloudflareAi && geminiKeys.length <= 1;
    const GEMINI_VISION_CASCADE: Array<{
      model: string;
      thinkingLevel?: ThinkingLevel;
      timeoutMs: number;
      maxTotalMs: number;
      maxTransientAttempts: number;
    }> = [
      {
        model: 'gemini-3.5-flash-lite',
        thinkingLevel: ThinkingLevel.MINIMAL,
        timeoutMs: hasCloudflareAi ? 9_000 : 12_000,
        maxTotalMs: hasCloudflareAi ? 11_000 : 20_000,
        maxTransientAttempts: singleKeyWithFallback ? 1 : 2,
      },
      {
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
        timeoutMs: hasCloudflareAi ? 10_000 : 14_000,
        maxTotalMs: hasCloudflareAi ? 12_000 : 22_000,
        maxTransientAttempts: singleKeyWithFallback ? 1 : 2,
      },
      {
        model: 'gemini-2.5-flash',
        timeoutMs: hasCloudflareAi ? 12_000 : 15_000,
        maxTotalMs: hasCloudflareAi ? 14_000 : 22_000,
        maxTransientAttempts: singleKeyWithFallback ? 1 : 2,
      },
    ];

    let geminiFailure: unknown = null;
    let parsedFromGemini: Record<string, unknown> | null = null;
    const GEMINI_CASCADE_DEADLINE_MS = 20_000;

    // Skip Gemini immediately when all keys are already blocked/quota-cooled and free Cloudflare models are ready
    if (hasHealthyGemini || (hasGemini && !hasCloudflareAi)) {
      try {
        let response: Awaited<ReturnType<typeof runWithModel>> | null = null;
        let usedGemModel = GEMINI_VISION_CASCADE[0].model;
        let lastCascadeError: unknown = null;
        const cascadeStartedAt = Date.now();

        for (const spec of GEMINI_VISION_CASCADE) {
          if (isGeminiModelUnsupported(spec.model)) {
            continue;
          }
          const cascadeElapsed = Date.now() - cascadeStartedAt;
          if (hasCloudflareAi && cascadeElapsed >= GEMINI_CASCADE_DEADLINE_MS) {
            break;
          }
          const remainingCascadeMs = hasCloudflareAi
            ? Math.max(4_000, GEMINI_CASCADE_DEADLINE_MS - cascadeElapsed)
            : spec.timeoutMs;
          const modelTimeoutMs = hasCloudflareAi
            ? Math.min(spec.timeoutMs, remainingCascadeMs)
            : spec.timeoutMs;
          const modelMaxTotalMs = hasCloudflareAi
            ? Math.min(spec.maxTotalMs, remainingCascadeMs)
            : spec.maxTotalMs;

          usedGemModel = spec.model;
          try {
            response = await runWithModel(spec.model, spec.thinkingLevel, modelTimeoutMs, {
              maxTotalMs: modelMaxTotalMs,
              maxTransientAttempts: spec.maxTransientAttempts,
            });
            break;
          } catch (modelErr) {
            lastCascadeError = modelErr;
            const msg = modelErr instanceof Error ? modelErr.message : String(modelErr || '');
            const lower = msg.toLowerCase();
            if (
              lower.includes('payload size exceeds') ||
              lower.includes('unable to process input image') ||
              lower.includes('gemini_not_configured')
            ) {
              throw modelErr;
            }
            const action = classifyGeminiRetryAction(msg);
            if (action === 'rotate_auth') {
              if (hasCloudflareAi) break;
              throw modelErr;
            }
            if (hasCloudflareAi && getGeminiPoolMaskedSummary().healthyKeys === 0) {
              // Hand over immediately when pool has no remaining healthy keys across all cascade models
              break;
            }
          }
        }

        if (!response) {
          throw lastCascadeError || new Error('Gemini Vision failed across available keys/models.');
        }

        const jsonText = (response.text ?? '').trim();
        if (!jsonText) {
          throw new Error('Gemini returned an empty analysis response.');
        }
        parsedFromGemini = extractJsonObjectFromModelText(jsonText);
        primaryVisionLabel = usedGemModel;
        usedGeminiPrimary = true;
        runtimeStore.recordApiSuccess('Gemini');
      } catch (gemErr) {
        geminiFailure = gemErr;
        const gemMsg = gemErr instanceof Error ? gemErr.message : 'Gemini Vision request failed.';
        runtimeStore.recordApiError('Gemini', formatGeminiErrorMessage(gemMsg, language), 'error');
      }
    }

    if (parsedFromGemini) {
      parsedRaw = parsedFromGemini;
    } else if (hasCloudflareAi) {
      lastTerminalProvider = 'CloudflareAI';
      callbacks.onStage(
        5,
        totalStages,
        'evaluating_confirmations',
        language === 'fa'
          ? 'در حال ارزیابی تاییدیه‌های تکنیکال چارت‌ها با مدل‌های Cloudflare Vision (Gemma 4 26B / Qwen 3.8 27B / Llama 4 Scout / Moondream 3.1)...'
          : 'Evaluating chart confirmations with Cloudflare Vision specialists (Gemma 4 26B / Qwen 3.8 27B / Llama 4 Scout / Moondream 3.1)...'
      );
      const cfResult = await analyzeChartsWithCloudflareVision({
        charts: [
          { timeframe: '1H', mimeType: chart1H.mimeType, dataUrl: toDataUrl(chart1H) },
          { timeframe: '15M', mimeType: chart15M.mimeType, dataUrl: toDataUrl(chart15M) },
          { timeframe: '5M', mimeType: chart5M.mimeType, dataUrl: toDataUrl(chart5M) },
        ],
        systemInstruction: GEMINI_SYSTEM_INSTRUCTION,
        userPrompt,
        onModelSuccess: () => {
          runtimeStore.recordApiSuccess('CloudflareAI');
        },
        onModelError: (modelId, msg) => {
          runtimeStore.recordApiError('CloudflareAI', `${modelId}: ${msg}`, 'error');
        },
      });
      parsedRaw = cfResult.parsedRaw;
      primaryVisionLabel = cfResult.modelId;
      moondreamScoutNote = cfResult.moondreamScoutNote;
    } else {
      throw geminiFailure || new Error('Gemini Vision failed and free Cloudflare Vision fallback is not configured.');
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'AI Vision request failed.';
    const friendly =
      lastTerminalProvider === 'Gemini'
        ? formatGeminiErrorMessage(rawMsg, language)
        : language === 'fa'
          ? `خطا در اجرای تحلیل با مدل‌های رایگان Cloudflare AI: ${rawMsg}`
          : `Free Cloudflare AI Vision analysis error: ${rawMsg}`;
    runtimeStore.addAnalysisLog({
      id: analysisId,
      createdAt: new Date().toISOString(),
      decision: 'NO TRADE',
      status: 'failed',
      error: friendly,
      goldReferencePrice: goldData.price,
    });
    throw Object.assign(new Error(friendly), {
      code: lastTerminalProvider === 'Gemini' ? 'GEMINI_ERROR' : 'CLOUDFLARE_AI_ERROR',
    });
  }

  // Extract structured fields safely
  const rawDecision = normalizeDecision(parsedRaw.finalDecision as string | undefined);
  const inspections = Array.isArray(parsedRaw.chartInspections)
    ? (parsedRaw.chartInspections as ChartInspectionResult[])
    : [];

  const rawPlan = (parsedRaw.tradingPlan || {}) as Record<string, unknown>;
  const numOrNull = (val: unknown): number | null =>
    typeof val === 'number' && Number.isFinite(val) ? val : null;

  const entryPrice = numOrNull(rawPlan.entryPrice);
  const stopLoss = numOrNull(rawPlan.stopLoss);
  const takeProfit1 = numOrNull(rawPlan.takeProfit1);
  const takeProfit2 = numOrNull(rawPlan.takeProfit2);
  const takeProfit3 = numOrNull(rawPlan.takeProfit3);
  const invalidationPrice = numOrNull(rawPlan.invalidationPrice);

  const validationOverrides: string[] = [];
  for (const insp of inspections) {
    if (insp.isFinancialChart === false) {
      validationOverrides.push(
        `Slot ${insp.timeframeSlot}: Uploaded image was not recognized as a financial chart.`
      );
    } else if (
      insp.isReadable === false &&
      insp.priceAxisVisible === false &&
      entryPrice === null
    ) {
      validationOverrides.push(
        `Slot ${insp.timeframeSlot}: Chart image has no readable price axis.`
      );
    }
    if (insp.isXauusdOrGold === false && isExplicitNonGoldSymbol(insp.detectedSymbol)) {
      validationOverrides.push(
        `Slot ${insp.timeframeSlot}: Detected symbol (${insp.detectedSymbol}) is not XAUUSD / Gold.`
      );
    }
  }

  const chart5MInspection = inspections.find((i) => i.timeframeSlot === '5M');
  const chartPrice =
    chart5MInspection?.extractedCurrentPrice ??
    inspections.find((i) => typeof i.extractedCurrentPrice === 'number')?.extractedCurrentPrice ??
    null;

  const validity = evaluateSignalValidity({
    decision: validationOverrides.length > 0 ? 'NO TRADE' : rawDecision,
    entryPrice,
    stopLoss,
    tp1: takeProfit1,
    tp2: takeProfit2,
    tp3: takeProfit3,
    referencePrice: goldData.price,
    chartPrice,
  });

  validationOverrides.push(...validity.overrideReasons);

  const finalDecision: SignalDecision =
    validationOverrides.length > 0 ? 'NO TRADE' : validity.finalDecision;

  // Calculate technical scores without treating N/A as 0
  const rawScores = (parsedRaw.scores || {}) as Record<string, unknown>;
  const rawExplanations = (rawScores.explanations || {}) as Record<string, string>;

  const scoreFields = {
    priceAction: numOrNull(rawScores.priceAction),
    marketStructure: numOrNull(rawScores.marketStructure),
    volume: numOrNull(rawScores.volume),
    candlestickConfirmation: numOrNull(rawScores.candlestickConfirmation),
    multiTimeframeAlignment: numOrNull(rawScores.multiTimeframeAlignment),
    fundamentalContext: newsState.providerConfigured ? numOrNull(rawScores.fundamentalContext) : null,
  };

  const overallScore = calculateOverallTechnicalScore(scoreFields);

  // STAGE 6: Present / finalize 5M entry setup & signal AFTER technical confirmations & RR evaluation
  callbacks.onStage(
    6,
    totalStages,
    'finding_5m_entry',
    finalDecision !== 'NO TRADE'
      ? language === 'fa'
        ? 'تاییدیه‌های تکنیکال و RR تایید شدند؛ در حال تثبیت ستاپ ورود 5M و ارائه سیگنال...'
        : 'Technical confirmations & RR verified; finalizing 5M entry setup & signal...'
      : language === 'fa'
        ? 'ارزیابی تاییدیه‌های تکنیکال تکمیل شد؛ بررسی نهایی ستاپ 5M و تصمیم عدم معامله...'
        : 'Technical confirmations complete; finalizing 5M setup check (NO TRADE)...'
  );

  // STAGE 7: Entry-Point Council (with working GPT only inside council) + Final Report
  callbacks.onStage(
    7,
    totalStages,
    'generating_report',
    language === 'fa'
      ? 'در حال تدوین گزارش نهایی تحلیل چندتایم‌فریمی Aurum AI...'
      : 'Compiling final Aurum AI multi-timeframe trading report...'
  );

  const a1h = (parsedRaw.analysis1H || {}) as Record<string, string>;
  const a15m = (parsedRaw.analysis15M || {}) as Record<string, string>;
  const a5m = (parsedRaw.analysis5M || {}) as Record<string, string>;
  const fund = (parsedRaw.fundamentalContext || {}) as Record<string, string>;
  const expl = (parsedRaw.detailedExplanation || {}) as Record<string, string>;

  const councilVerdicts: AiCouncilMemberVerdict[] = [];

  const runCloudGptCouncilMember = async (): Promise<void> => {
    if (!hasCloudGpt || finalDecision === 'NO TRADE') return;
    let reviewProvider = 'GPT' as BackupAiProvider;
    const start = Date.now();
    try {
      const review = await reviewAnalysisWithGpt({
        language,
        decision: finalDecision,
        marketDirection: String(parsedRaw.marketDirection || ''),
        entryPrice,
        stopLoss,
        takeProfit1,
        rrRatio: validity.rrRatio,
        goldReferencePrice: goldData.price,
        newsSummary:
          newsState.items.length > 0
            ? newsState.items
                .slice(0, 3)
                .map((n) => `${n.headline} (${n.goldImpact})`)
                .join(' | ')
            : 'Unavailable',
        timeframeSummary: `1H: ${String(a1h.mainTrend || '')} | 15M: ${String(a15m.bosChochMss || '')} | 5M: ${String(a5m.entryConfirmation || '')}`,
        excludeProviders: ['FreeAI'],
        callbacks: {
          onProviderSuccess: (provider) => {
            reviewProvider = provider;
            runtimeStore.recordApiSuccess(provider);
          },
          onProviderError: (provider, message) => {
            runtimeStore.recordApiError(provider, message, 'error');
          },
        },
      });

      const providerLabel =
        reviewProvider === 'Genspark'
          ? 'Genspark'
          : reviewProvider === 'ExperientialLabs'
            ? 'ExperientialLabs'
            : 'GPT';

      if (review.verificationNote) {
        councilVerdicts.push({
          id: `cloud-${reviewProvider.toLowerCase()}`,
          modelId: getModelNameForProvider(reviewProvider),
          displayName: `${providerLabel} (${getModelNameForProvider(reviewProvider)})`,
          provider: reviewProvider,
          role: 'cloud_auditor',
          roleTitleFa: 'متخصص تحلیل تکنیکال، فاندامنتال و بهینه‌سازی ورود/استاپ/خروج',
          roleTitleEn: 'Senior Technical, Fundamental & Optimal Entry/SL/Exit Auditor',
          stance: review.alignmentConfirmed ? 'APPROVE' : 'CAUTION',
          confidence: review.alignmentConfirmed ? 84 : 62,
          summary: review.verificationNote,
          keyRisk: review.riskAdvisory || '',
          ...(review.recommendedEntry != null ? { recommendedEntry: review.recommendedEntry } : {}),
          ...(review.recommendedStopLoss != null
            ? { recommendedStopLoss: review.recommendedStopLoss }
            : {}),
          ...(review.recommendedTakeProfit != null
            ? { recommendedTakeProfit: review.recommendedTakeProfit }
            : {}),
          latencyMs: Date.now() - start,
        });
      }
    } catch {
      // GPT service participates silently inside the council only when working.
    }
  };

  const runFreeAiCouncilMember = async (): Promise<void> => {
    if (!hasFreeAi || finalDecision === 'NO TRADE') return;
    const start = Date.now();
    try {
      const review = await reviewAnalysisWithGpt({
        language,
        decision: finalDecision,
        marketDirection: String(parsedRaw.marketDirection || ''),
        entryPrice,
        stopLoss,
        takeProfit1,
        rrRatio: validity.rrRatio,
        goldReferencePrice: goldData.price,
        newsSummary:
          newsState.items.length > 0
            ? newsState.items
                .slice(0, 3)
                .map((n) => `${n.headline} (${n.goldImpact})`)
                .join(' | ')
            : 'Unavailable',
        timeframeSummary: `1H: ${String(a1h.mainTrend || '')} | 15M: ${String(a15m.bosChochMss || '')} | 5M: ${String(a5m.entryConfirmation || '')}`,
        includeProviders: ['FreeAI'],
        callbacks: {
          onProviderSuccess: (provider) => {
            runtimeStore.recordApiSuccess(provider);
          },
          onProviderError: (provider, message) => {
            runtimeStore.recordApiError(provider, message, 'error');
          },
        },
      });

      const freeAiModel = getModelNameForProvider('FreeAI');
      if (review.verificationNote) {
        councilVerdicts.push({
          id: 'cloud-freeai',
          modelId: freeAiModel,
          displayName: `FreeAI (${freeAiModel})`,
          provider: 'FreeAI',
          role: 'cloud_auditor',
          roleTitleFa: 'متخصص تحلیل تکنیکال، فاندامنتال و ورود/خروج (FreeAI)',
          roleTitleEn: 'Technical, Fundamental & Entry/SL/Exit Specialist (FreeAI)',
          stance: review.alignmentConfirmed ? 'APPROVE' : 'CAUTION',
          confidence: review.alignmentConfirmed ? 82 : 62,
          summary: review.verificationNote,
          keyRisk: review.riskAdvisory || '',
          ...(review.recommendedEntry != null ? { recommendedEntry: review.recommendedEntry } : {}),
          ...(review.recommendedStopLoss != null
            ? { recommendedStopLoss: review.recommendedStopLoss }
            : {}),
          ...(review.recommendedTakeProfit != null
            ? { recommendedTakeProfit: review.recommendedTakeProfit }
            : {}),
          latencyMs: Date.now() - start,
        });
      }
    } catch {
      // FreeAI participates silently inside the Entry-Point Council only when working.
    }
  };

  const runGeminiCouncilAuditor = async (): Promise<void> => {
    if (
      usedGeminiPrimary ||
      getGeminiPoolMaskedSummary('gemini-3.5-flash-lite').healthyKeys === 0 ||
      finalDecision === 'NO TRADE'
    ) {
      return;
    }
    const start = Date.now();
    try {
      const gemNewsBrief =
        newsState.items.length > 0
          ? newsState.items
              .slice(0, 3)
              .map((n) => `${n.headline} (${n.goldImpact})`)
              .join(' | ')
          : 'Unavailable';
      const gemPrompt = `${
        language === 'fa'
          ? 'Write summary and keyRisk concisely in Persian (Farsi) trading terminology, integrating BOTH technical structure AND fundamental news impact to verify/optimize the best Entry, Stop Loss, and Exit (TP1).'
          : 'Write summary and keyRisk concisely in English trading terminology, integrating BOTH technical structure AND fundamental news impact to verify/optimize the best Entry, Stop Loss, and Exit (TP1).'
      }
Acting as a senior XAUUSD Technical + Fundamental Strategist, evaluate XAUUSD ${finalDecision}:
- Proposed Entry=${entryPrice ?? 'N/A'}, SL=${stopLoss ?? 'N/A'}, TP1=${takeProfit1 ?? 'N/A'}, RR=${validity.rrRatio?.toFixed(2) ?? 'N/A'}
- 1H: ${String(a1h.mainTrend || '')}
- 15M: ${String(a15m.bosChochMss || '')}
- 5M: ${String(a5m.entryConfirmation || '')}
- Macro & Fundamental News: ${gemNewsBrief}
Return ONLY valid JSON: {"stance":"APPROVE"|"CAUTION"|"REJECT","confidence":0-100,"summary":"...","keyRisk":"...","recommendedEntry":number|null,"recommendedStopLoss":number|null,"recommendedTakeProfit":number|null}`;

      const councilModels: Array<{ model: string; thinkingLevel?: ThinkingLevel }> = [
        { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
        { model: 'gemini-2.5-flash' },
      ];
      let gemRes: { text?: string } | null = null;
      let usedCouncilModel = 'gemini-3.5-flash-lite';
      for (const cm of councilModels) {
        try {
          usedCouncilModel = cm.model;
          gemRes = await executeWithGeminiKeyPool(
            (ai, { abortSignal }) =>
              ai.models.generateContent({
                model: cm.model,
                contents: gemPrompt,
                config: {
                  ...(cm.thinkingLevel ? { thinkingConfig: { thinkingLevel: cm.thinkingLevel } } : {}),
                  responseMimeType: 'application/json',
                  ...(abortSignal ? { abortSignal } : {}),
                },
              }),
            { modelScope: cm.model, timeoutMs: 8_000, maxTotalMs: 9_000 }
          );
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (classifyGeminiRetryAction(msg) === 'rotate_auth') throw err;
        }
      }
      if (!gemRes) return;
      const parsedGem = extractJsonObjectFromModelText(gemRes.text ?? '');
      const summary = String(parsedGem.summary || '').trim();
      if (summary) {
        runtimeStore.recordApiSuccess('Gemini');
        const recommendedEntry = parseOptionalPriceLevel(parsedGem.recommendedEntry);
        const recommendedStopLoss = parseOptionalPriceLevel(parsedGem.recommendedStopLoss);
        const recommendedTakeProfit = parseOptionalPriceLevel(parsedGem.recommendedTakeProfit);
        councilVerdicts.push({
          id: 'cloud-gemini',
          modelId: usedCouncilModel,
          displayName:
            usedCouncilModel === 'gemini-2.5-flash'
              ? 'Gemini 2.5 Flash'
              : usedCouncilModel === 'gemini-4-hydrogen'
                ? 'Gemini 4 Flash'
                : 'Gemini 3.5 Flash Lite',
          provider: 'Gemini',
          role: 'cloud_auditor',
          roleTitleFa: 'متخصص تحلیل تکنیکال، فاندامنتال و نقطه ورود (Gemini)',
          roleTitleEn: 'Technical, Fundamental & Optimal Entry Strategist (Gemini)',
          stance: normalizeCouncilStance(parsedGem.stance),
          confidence: clampConfidence(parsedGem.confidence, 82),
          summary,
          keyRisk: String(parsedGem.keyRisk || '').trim(),
          ...(recommendedEntry !== null ? { recommendedEntry } : {}),
          ...(recommendedStopLoss !== null ? { recommendedStopLoss } : {}),
          ...(recommendedTakeProfit !== null ? { recommendedTakeProfit } : {}),
          latencyMs: Date.now() - start,
        });
      }
    } catch {
      // Optional council auditor
    }
  };

  const pushCouncilVerdict = (verdict: AiCouncilMemberVerdict) => {
    if (!councilVerdicts.some((v) => v.id === verdict.id)) {
      councilVerdicts.push(verdict);
    }
  };

  if (
    finalDecision !== 'NO TRADE' &&
    (hasCloudflareAi ||
      hasCloudGpt ||
      hasFreeAi ||
      (!usedGeminiPrimary && getGeminiPoolMaskedSummary('gemini-3.5-flash-lite').healthyKeys > 0))
  ) {
    callbacks.onStage(
      7,
      totalStages,
      'entry_council',
      language === 'fa'
        ? 'نقطه ورود شناسایی شد! در حال همفکری تخصصی هوش مصنوعی‌های چارت و تکنیکال (Gemma 4، Qwen 3.8، Moondream 3.1، Llama 3.3 70B، GPT-OSS 20B، Qwen 2.5 32B، GLM 4.7)...'
        : 'Entry setup found! Convening specialist Chart & Technical AI Council (Gemma 4, Qwen 3.8, Moondream 3.1, Llama 3.3 70B, GPT-OSS 20B, Qwen 2.5 32B, GLM 4.7)...'
    );

    let cfRecordedSuccess = false;
    await withTimeout(
      Promise.allSettled([
        hasCloudflareAi
          ? runCloudflareEntryCouncil({
              language,
              primaryVisionModelId: primaryVisionLabel,
              charts: [
                { timeframe: '1H', dataUrl: toDataUrl(chart1H) },
                { timeframe: '15M', dataUrl: toDataUrl(chart15M) },
                { timeframe: '5M', dataUrl: toDataUrl(chart5M) },
              ],
              decision: finalDecision,
              marketDirection: String(parsedRaw.marketDirection || ''),
              entryPrice,
              stopLoss,
              takeProfit1,
              takeProfit2,
              takeProfit3,
              rrRatio: validity.rrRatio,
              goldReferencePrice: goldData.price,
              analysis1H: `${String(a1h.mainTrend || '')} | ${String(a1h.marketStructure || '')}`,
              analysis15M: `${String(a15m.marketStructure || '')} | ${String(a15m.bosChochMss || '')}`,
              analysis5M: `${String(a5m.entryConfirmation || '')} | ${String(a5m.candlestickConfirmation || '')}`,
              newsSummary:
                newsState.items.length > 0
                  ? newsState.items
                      .slice(0, 3)
                      .map((n) => `${n.headline} (${n.goldImpact})`)
                      .join(' | ')
                  : 'Unavailable',
              onVerdict: (verdict) => {
                if (!cfRecordedSuccess) {
                  cfRecordedSuccess = true;
                  runtimeStore.recordApiSuccess('CloudflareAI');
                }
                pushCouncilVerdict(verdict);
              },
              onModelError: (modelId, message) => {
                runtimeStore.recordApiError('CloudflareAI', `${modelId}: ${message}`, 'error');
              },
            })
          : Promise.resolve([]),
        runCloudGptCouncilMember(),
        runFreeAiCouncilMember(),
        runGeminiCouncilAuditor(),
      ]).then(() => true),
      9_500,
      false
    );
  }

  const aiCouncil =
    finalDecision !== 'NO TRADE' && councilVerdicts.length > 0
      ? synthesizeAiCouncilVerdicts({
          entryDirection: finalDecision,
          visionPrimaryModel: primaryVisionLabel,
          verdicts: councilVerdicts,
        })
      : undefined;

  const freshness: 'live' | 'cached' | 'unavailable' =
    goldData.price === null ? 'unavailable' : goldData.isCached ? 'cached' : 'live';

  const localizedOverrides = localizeValidationOverrides(validationOverrides, language);
  const overrideNotice =
    localizedOverrides.length > 0
      ? (language === 'fa'
          ? 'دلیل عدم ورود به معامله (تاییدنشده توسط قوانین مدیریت ریسک): '
          : 'Deterministic Validation Engine enforced NO TRADE: ') +
        localizedOverrides.join(' | ')
      : '';

  const rawDecisionReason = String(expl.decisionReason || '').trim();
  const syntheticNoTradeFallback = [
    String(parsedRaw.marketDirection || '').trim(),
    String(a5m.setupValidity || '').trim(),
    String(fund.riskConditions || '').trim(),
    String(parsedRaw.setupInvalidation || '').trim(),
  ]
    .filter(Boolean)
    .join(' — ');

  const defaultNoTradeReason =
    language === 'fa'
      ? 'در تایم‌فریم‌های بررسی‌شده، هم‌راستایی کامل تکنیکال و فاندامنتال یا ستاپ ورود با نسبت ریسک به ریوارد حداقل 1:1.5 تایید نشد؛ بنابراین برای حفظ سرمایه تصمیم عدم معامله (NO TRADE) صادر شد.'
      : 'Technical multi-timeframe structure and fundamental risk did not yield a qualifying setup with at least 1:1.5 Risk-to-Reward, so capital preservation requires NO TRADE.';

  const resolvedDecisionReason =
    finalDecision === 'NO TRADE'
      ? [overrideNotice, rawDecisionReason || syntheticNoTradeFallback || defaultNoTradeReason]
          .filter(Boolean)
          .join('\n\n')
      : overrideNotice
        ? `${overrideNotice}\n\n${rawDecisionReason}`
        : rawDecisionReason;

  const noTradeReasonSummary =
    finalDecision === 'NO TRADE' ? resolvedDecisionReason : undefined;

  const report: AnalysisReport = {
    id: analysisId,
    symbol: 'XAUUSD',
    language,
    createdAt: new Date().toISOString(),
    analysisStatus: validationOverrides.some((v) => v.includes('not recognized') || v.includes('not XAUUSD'))
      ? 'rejected'
      : 'completed',
    goldReferencePrice: goldData.price,
    goldDataFreshness: freshness,
    decision: finalDecision,
    ...(noTradeReasonSummary ? { noTradeReason: noTradeReasonSummary } : {}),
    signalStatus: finalDecision === 'NO TRADE' ? 'UNVERIFIED' : 'ACTIVE',
    marketDirection: String(parsedRaw.marketDirection || 'Neutral / Unclear'),
    chartInspections: inspections,
    analysis1H: {
      mainTrend: String(a1h.mainTrend || ''),
      marketStructure: String(a1h.marketStructure || ''),
      importantLevels: String(a1h.importantLevels || ''),
      technicalObservations: String(a1h.technicalObservations || ''),
    },
    analysis15M: {
      marketStructure: String(a15m.marketStructure || ''),
      liquidity: String(a15m.liquidity || ''),
      bosChochMss: String(a15m.bosChochMss || ''),
      fvgOrderBlocks: String(a15m.fvgOrderBlocks || ''),
      importantLevels: String(a15m.importantLevels || ''),
    },
    analysis5M: {
      entryConfirmation: String(a5m.entryConfirmation || ''),
      candlestickConfirmation: String(a5m.candlestickConfirmation || ''),
      entryZone: String(a5m.entryZone || ''),
      setupValidity: String(a5m.setupValidity || ''),
    },
    tradingPlan: {
      direction: finalDecision,
      entryZone: String(rawPlan.entryZone || (finalDecision === 'NO TRADE' ? 'N/A' : '')),
      entryPrice: finalDecision === 'NO TRADE' ? null : entryPrice,
      stopLoss: finalDecision === 'NO TRADE' ? null : stopLoss,
      takeProfit1: finalDecision === 'NO TRADE' ? null : takeProfit1,
      takeProfit2: finalDecision === 'NO TRADE' ? null : takeProfit2,
      takeProfit3: finalDecision === 'NO TRADE' ? null : takeProfit3,
      riskToRewardLabel:
        finalDecision === 'NO TRADE' || validity.rrRatio === null
          ? 'N/A'
          : `1 : ${validity.rrRatio.toFixed(2)}`,
      riskToRewardRatio: finalDecision === 'NO TRADE' ? null : validity.rrRatio,
      entryTimeframe: String(rawPlan.entryTimeframe || '5M'),
      invalidationLevel: String(rawPlan.invalidationLevel || ''),
      invalidationPrice,
      plannedVsCurrentNote: String(rawPlan.plannedVsCurrentNote || ''),
      isEntryValidAtCurrentPrice:
        finalDecision !== 'NO TRADE' && validity.isEntryValidAtCurrentPrice,
    },
    technicalScores: {
      ...scoreFields,
      overallScore,
      explanations: {
        priceAction: String(rawExplanations.priceAction || ''),
        marketStructure: String(rawExplanations.marketStructure || ''),
        volume: String(rawExplanations.volume || 'Volume unavailable on screenshots (N/A).'),
        candlestickConfirmation: String(rawExplanations.candlestickConfirmation || ''),
        multiTimeframeAlignment: String(rawExplanations.multiTimeframeAlignment || ''),
        fundamentalContext: newsState.providerConfigured
          ? String(rawExplanations.fundamentalContext || '')
          : language === 'fa'
            ? 'داده اخبار اقتصادی در دسترس نیست (N/A).'
            : 'News provider not configured (N/A).',
      },
    },
    fundamentalContext: {
      relevantEvents: newsState.providerConfigured
        ? String(fund.relevantEvents || '')
        : language === 'fa'
          ? 'در حال حاضر داده اخبار اقتصادی در دسترس نیست.'
          : 'News data is currently unavailable.',
      newsImpact: newsState.providerConfigured ? String(fund.newsImpact || '') : 'N/A',
      usdContext: String(fund.usdContext || (newsState.providerConfigured ? '' : 'N/A')),
      riskConditions: String(fund.riskConditions || ''),
      newsAvailable: newsState.providerConfigured && newsState.items.length > 0,
    },
    setupInvalidation: String(parsedRaw.setupInvalidation || ''),
    detailedExplanation: {
      decisionReason: resolvedDecisionReason,
      supportingConfirmations: [
        String(expl.supportingConfirmations || '').trim(),
        moondreamScoutNote
          ? `${
              language === 'fa' ? 'بررسی بصری Moondream 3.1 (5M):' : 'Moondream 3.1 Visual Check (5M):'
            } ${moondreamScoutNote}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      timeframeAlignment: String(expl.timeframeAlignment || ''),
      invalidationConditions: String(expl.invalidationConditions || ''),
      priceProximityCheck: String(expl.priceProximityCheck || ''),
    },
    apifyContextUsed: Boolean(apifyState.lastRunItemsCount > 0),
    validationOverrides,
    visionProvider: primaryVisionLabel,
    ...(aiCouncil ? { aiCouncil } : {}),
  };

  runtimeStore.addAnalysisLog({
    id: report.id,
    createdAt: report.createdAt,
    decision: report.decision,
    status: report.analysisStatus,
    goldReferencePrice: report.goldReferencePrice,
  });

  return report;
}
