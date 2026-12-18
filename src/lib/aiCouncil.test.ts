import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS,
  CLOUDFLARE_FREE_SPECIALIST_MODELS,
  CLOUDFLARE_VISION_CASCADE,
  clampConfidence,
  extractJsonObjectFromModelText,
  normalizeCouncilStance,
  synthesizeAiCouncilVerdicts,
} from './aiCouncil.ts';
import type { AiCouncilMemberVerdict } from '../types.ts';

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

