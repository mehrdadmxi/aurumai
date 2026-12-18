import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS,
  CLOUDFLARE_FREE_SPECIALIST_MODELS,
  CLOUDFLARE_VISION_CASCADE,
  clampConfidence,
  extractJsonObjectFromModelText,
  normalizeCouncilStance,
  parseOptionalPriceLevel,
  synthesizeAiCouncilVerdicts,
} from './aiCouncil.ts';
import { formatReportAsText } from './reportFormatter.ts';
import type { AiCouncilMemberVerdict, AnalysisReport } from '../types.ts';

test('CLOUDFLARE_FREE_SPECIALIST_MODELS maps all 9 screenshot models into distinct roles', () => {
  assert.equal(CLOUDFLARE_FREE_SPECIALIST_MODELS.length, 9);
  const modelIds = new Set(CLOUDFLARE_FREE_SPECIALIST_MODELS.map((m) => m.modelId));
  assert.equal(modelIds.size, 9);

  assert.deepEqual(
    CLOUDFLARE_VISION_CASCADE.map((m) => m.modelId),
    [
      '@cf/google/gemma-4-26b-a4b-it',
      '@cf/qwen/qwen3.8-27b',
      '@cf/meta/llama-4-scout-17b-16e-instruct',
    ]
  );

  assert.deepEqual(
    CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS.map((m) => m.modelId),
    [
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@cf/openai/gpt-oss-20b',
      '@cf/qwen/qwen2.5-coder-32b-instruct',
      '@cf/zai-org/glm-4.7-flash',
    ]
  );

  assert.ok(
    CLOUDFLARE_FREE_SPECIALIST_MODELS.some(
      (m) => m.modelId === '@cf/moondream/moondream3.1-9B-A2B' && m.supportsImages
    )
  );
  assert.ok(
    CLOUDFLARE_FREE_SPECIALIST_MODELS.some(
      (m) => m.modelId === '@cf/meta/llama-3.1-8b-instruct-fast' && m.category === 'fast_helper'
    )
  );
});

test('normalizeCouncilStance, clampConfidence, and extractJsonObjectFromModelText handle messy outputs', () => {
  assert.equal(normalizeCouncilStance('confirm'), 'APPROVE');
  assert.equal(normalizeCouncilStance('REJECT'), 'REJECT');
  assert.equal(normalizeCouncilStance('unsure'), 'CAUTION');

  assert.equal(clampConfidence(0.84), 84);
  assert.equal(clampConfidence(92), 92);
  assert.equal(clampConfidence(150), 99);
  assert.equal(clampConfidence('bad', 65), 65);

  const parsed = extractJsonObjectFromModelText(
    'Here is my review:\n```json\n{"stance":"APPROVE","confidence":88,"summary":"Aligned 1H/15M/5M"}\n```\nDone.'
  );
  assert.equal(parsed.stance, 'APPROVE');
  assert.equal(parsed.confidence, 88);
});

test('synthesizeAiCouncilVerdicts computes STRONG_CONFIRM, SPLIT, and OPPOSE consensus accurately', () => {
  const mkVerdict = (
    id: string,
    stance: AiCouncilMemberVerdict['stance'],
    confidence = 82,
    keyRisk = ''
  ): AiCouncilMemberVerdict => ({
    id,
    modelId: id,
    displayName: id,
    provider: 'CloudflareAI',
    role: 'smc_reasoning',
    roleTitleFa: 'ممیز',
    roleTitleEn: 'Auditor',
    stance,
    confidence,
    summary: `Summary for ${id}`,
    keyRisk,
  });

  const strong = synthesizeAiCouncilVerdicts({
    entryDirection: 'BUY',
    visionPrimaryModel: 'gemini-3.5-flash-lite',
    verdicts: [
      mkVerdict('gemma4', 'APPROVE', 88, 'Watch NY open spread'),
      mkVerdict('llama70b', 'APPROVE', 85),
      mkVerdict('gptoss20b', 'APPROVE', 80),
      mkVerdict('glm47', 'CAUTION', 70, 'Minor 5M resistance'),
    ],
  });
  assert.equal(strong.triggered, true);
  assert.equal(strong.consensusLevel, 'STRONG_CONFIRM');
  assert.equal(strong.approveCount, 3);
  assert.equal(strong.cautionCount, 1);
  assert.equal(strong.rejectCount, 0);
  assert.equal(strong.consensusPercent, 88);
  assert.match(strong.headlineFa, /اجماع قوی شورا/);
  assert.match(strong.synthesisNoteEn, /Minor 5M resistance/);

  const opposed = synthesizeAiCouncilVerdicts({
    entryDirection: 'SELL',
    visionPrimaryModel: 'gemma-4-26b',
    verdicts: [
      mkVerdict('m1', 'REJECT', 80, 'Bullish 1H OB directly below'),
      mkVerdict('m2', 'REJECT', 78),
      mkVerdict('m3', 'CAUTION', 60),
    ],
  });
  assert.equal(opposed.consensusLevel, 'OPPOSE');
  assert.equal(opposed.rejectCount, 2);
  assert.match(opposed.headlineEn, /Majority Opposition/);

  const split = synthesizeAiCouncilVerdicts({
    entryDirection: 'BUY',
    visionPrimaryModel: 'gemini',
    verdicts: [mkVerdict('m1', 'APPROVE', 80), mkVerdict('m2', 'REJECT', 75)],
  });
  assert.equal(split.consensusLevel, 'SPLIT');
});

test('extractJsonObjectFromModelText repairs missing commas, unescaped quotes, trailing commas, and truncated JSON', () => {
  // 1. Missing comma at line break + unescaped inner quotes + trailing comma (Gemma 4 real-world failure pattern)
  const malformedGemmaLike = `{
    "finalDecision": "SELL",
    "marketDirection": "روند نزولی با الگوی "سقف پایین‌تر" در چارت",
    "analysis1H": {
      "mainTrend": "نزولی قوی"
      "marketStructure": "شکست ساختار BOS زیر 3630",
      "importantLevels": "3645 / 3620",
      "technicalObservations": "واکنش به عرضه 1H",
    },
    "tradingPlan": {
      "entryPrice": 3635.5
      "stopLoss": 3644.0,
      "takeProfit1": 3618.0,
    }
  }`;
  const recovered1 = extractJsonObjectFromModelText(malformedGemmaLike);
  assert.equal(recovered1.finalDecision, 'SELL');
  assert.match(String(recovered1.marketDirection), /سقف پایین/);
  assert.equal(
    (recovered1.analysis1H as { marketStructure?: string }).marketStructure,
    'شکست ساختار BOS زیر 3630'
  );
  assert.equal((recovered1.tradingPlan as { entryPrice?: number }).entryPrice, 3635.5);
  assert.equal((recovered1.tradingPlan as { stopLoss?: number }).stopLoss, 3644);

  // 2. Truncated output cut off mid-string near max_tokens
  const truncated = `{
    "finalDecision": "BUY",
    "marketDirection": "Bullish XAUUSD",
    "tradingPlan": {
      "entryPrice": 3632,
      "stopLoss": 3624,
      "takeProfit1": 3648,
      "plannedVsCurrentNote": "قیمت چارت در محدوده تقاضا`;
  const recovered2 = extractJsonObjectFromModelText(truncated);
  assert.equal(recovered2.finalDecision, 'BUY');
  assert.equal((recovered2.tradingPlan as { entryPrice?: number }).entryPrice, 3632);
  assert.equal((recovered2.tradingPlan as { takeProfit1?: number }).takeProfit1, 3648);
});

test('parseOptionalPriceLevel and formatReportAsText handle optimal council levels and NO TRADE rationale', () => {
  assert.equal(parseOptionalPriceLevel(3632.556), 3632.56);
  assert.equal(parseOptionalPriceLevel('$3,640.5'), 3640.5);
  assert.equal(parseOptionalPriceLevel('N/A'), null);
  assert.equal(parseOptionalPriceLevel(0), null);
  assert.equal(parseOptionalPriceLevel(-10), null);
  assert.equal(parseOptionalPriceLevel(null), null);

  const sampleNoTrade: AnalysisReport = {
    id: 'test-notrade-1',
    symbol: 'XAUUSD',
    language: 'fa',
    createdAt: '2026-12-18T08:00:00.000Z',
    analysisStatus: 'completed',
    goldReferencePrice: 3635,
    goldDataFreshness: 'live',
    decision: 'NO TRADE',
    noTradeReason: 'بازار در محدوده رنج است و تاییدیه ورود در 5M ثبت نشد.',
    signalStatus: 'UNVERIFIED',
    marketDirection: 'خنثی / رنج',
    chartInspections: [],
    analysis1H: { mainTrend: 'رنج', marketStructure: 'خنثی', importantLevels: '3620-3650', technicalObservations: 'بدون شکست' },
    analysis15M: { marketStructure: 'رنج', liquidity: 'بدون هانت', bosChochMss: 'ندارد', fvgOrderBlocks: 'ندارد', importantLevels: '3635' },
    analysis5M: { entryConfirmation: 'ندارد', candlestickConfirmation: 'تضعیف مومنتوم', entryZone: 'N/A', setupValidity: 'نیازمند شکست 3650' },
    tradingPlan: {
      direction: 'NO TRADE',
      entryZone: 'N/A',
      entryPrice: null,
      stopLoss: null,
      takeProfit1: null,
      takeProfit2: null,
      takeProfit3: null,
      riskToRewardLabel: 'N/A',
      riskToRewardRatio: null,
      entryTimeframe: '5M',
      invalidationLevel: 'N/A',
      invalidationPrice: null,
      plannedVsCurrentNote: 'نیاز به صبر',
      isEntryValidAtCurrentPrice: false,
    },
    technicalScores: {
      priceAction: 5,
      marketStructure: 4,
      volume: null,
      candlestickConfirmation: 4,
      multiTimeframeAlignment: 4,
      fundamentalContext: 6,
      overallScore: 4.6,
      explanations: {
        priceAction: 'رنج',
        marketStructure: 'خنثی',
        volume: 'N/A',
        candlestickConfirmation: 'بدون الگو',
        multiTimeframeAlignment: 'عدم هم‌راستایی',
        fundamentalContext: 'انتظار برای خبر',
      },
    },
    fundamentalContext: {
      relevantEvents: 'CPI پیش رو',
      newsImpact: 'نوسانی',
      usdContext: 'ثابت',
      riskConditions: 'ریسک بالای اسپایک خبری',
      newsAvailable: true,
    },
    setupInvalidation: 'منتظر شکست سقف 3650 یا کف 3620 بمانید.',
    detailedExplanation: {
      decisionReason: 'بازار در محدوده رنج است و تاییدیه ورود در 5M ثبت نشد.',
      supportingConfirmations: 'ندارد',
      timeframeAlignment: 'تضاد 15M و 5M',
      invalidationConditions: 'ندارد',
      priceProximityCheck: 'خنثی',
    },
    apifyContextUsed: false,
    validationOverrides: [],
    aiCouncil: {
      triggered: true,
      entryDirection: 'BUY',
      visionPrimaryModel: 'gemini',
      consensusLevel: 'STRONG_CONFIRM',
      approveCount: 1,
      cautionCount: 0,
      rejectCount: 0,
      totalModels: 1,
      consensusPercent: 100,
      headlineFa: 'اجماع',
      headlineEn: 'Consensus',
      synthesisNoteFa: 'نکته',
      synthesisNoteEn: 'Note',
      verdicts: [
        {
          id: 'llama70b',
          modelId: 'llama-3.3-70b',
          displayName: 'Llama 3.3 70B',
          provider: 'CloudflareAI',
          role: 'htf_strategist',
          roleTitleFa: 'استراتژیست',
          roleTitleEn: 'Strategist',
          stance: 'APPROVE',
          confidence: 88,
          summary: 'ورود بهینه تایید شد',
          keyRisk: 'خبر CPI',
          recommendedEntry: 3630,
          recommendedStopLoss: 3622,
          recommendedTakeProfit: 3648,
        },
      ],
    },
  };

  const textFa = formatReportAsText(sampleNoTrade);
  assert.match(textFa, /علت عدم معامله: بازار در محدوده رنج است/);
  assert.match(textFa, /\[ورود: 3630\.00 \| استاپ: 3622\.00 \| خروج: 3648\.00\]/);
});


