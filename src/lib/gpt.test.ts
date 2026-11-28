import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnalysisReport } from '../types.ts';
import {
  applyGptValidationToReport,
  getGptValidationStatus,
  validateAnalysisWithGpt,
} from './gpt.ts';

function buildSampleReport(): AnalysisReport {
  return {
    id: 'aurum-test-1',
    symbol: 'XAUUSD',
    language: 'en',
    createdAt: '2026-11-28T12:00:00.000Z',
    analysisStatus: 'completed',
    goldReferencePrice: 2650.5,
    goldDataFreshness: 'live',
    decision: 'BUY',
    signalStatus: 'ACTIVE',
    marketDirection: 'Bullish 1H continuation toward weekly high',
    chartInspections: [],
    analysis1H: {
      mainTrend: 'Bullish',
      marketStructure: 'Higher highs and higher lows',
      importantLevels: '2640 demand, 2675 liquidity',
      technicalObservations: 'Clean order flow',
    },
    analysis15M: {
      marketStructure: 'Bullish shift',
      liquidity: 'SSL swept below 2644',
      bosChochMss: 'BOS above 2648',
      fvgOrderBlocks: '15M FVG at 2647-2649',
      importantLevels: '2644 / 2668',
    },
    analysis5M: {
      entryConfirmation: '5M bullish engulfing out of 15M FVG',
      candlestickConfirmation: 'Bullish engulfing',
      entryZone: '2649.0 - 2651.0',
      setupValidity: 'Valid',
    },
    tradingPlan: {
      direction: 'BUY',
      entryZone: '2649.0 - 2651.0',
      entryPrice: 2650,
      stopLoss: 2643,
      takeProfit1: 2662,
      takeProfit2: 2668,
      takeProfit3: 2675,
      riskToRewardLabel: '1 : 1.71',
      riskToRewardRatio: 1.71,
      entryTimeframe: '5M',
      invalidationLevel: 'Close below 2643',
      invalidationPrice: 2643,
      plannedVsCurrentNote: 'Within $0.50 of GoldAPI spot',
      isEntryValidAtCurrentPrice: true,
    },
    technicalScores: {
      priceAction: 8,
      marketStructure: 8,
      volume: null,
      candlestickConfirmation: 8,
      multiTimeframeAlignment: 9,
      fundamentalContext: null,
      overallScore: 8.2,
      explanations: {
        priceAction: 'Strong bullish displacement',
        marketStructure: 'Aligned HTF/LTF',
        volume: 'N/A',
        candlestickConfirmation: 'Engulfing trigger',
        multiTimeframeAlignment: '1H/15M/5M aligned',
        fundamentalContext: 'N/A',
      },
    },
    fundamentalContext: {
      relevantEvents: 'FOMC minutes later today',
      newsImpact: 'Mixed / Volatile',
      usdContext: 'DXY consolidating',
      riskConditions: 'Watch US session open volatility',
      newsAvailable: true,
    },
    setupInvalidation: '15M close below 2643.00',
    detailedExplanation: {
      decisionReason: 'HTF bullish order flow with SSL sweep and 5M engulfing.',
      supportingConfirmations: '15M FVG fill + 5M MSS',
      timeframeAlignment: 'Aligned',
      invalidationConditions: 'Break below 2643',
      priceProximityCheck: 'Spot matches planned entry',
    },
    apifyContextUsed: false,
    validationOverrides: [],
  };
}

test('getGptValidationStatus parses server availability safely', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ configured: true, model: 'gpt-4o-mini' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  try {
    const status = await getGptValidationStatus();
    assert.deepEqual(status, { configured: true, model: 'gpt-4o-mini' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('validateAnalysisWithGpt retries transient 503 and returns structured validation', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('Gateway unavailable', { status: 503 });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        model: 'gpt-4o-mini',
        alignmentConfirmed: true,
        verificationNote: '1H/15M/5M structure aligns cleanly with 1:1.71 RR.',
        riskAdvisory: 'Reduce size ahead of FOMC release.',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await validateAnalysisWithGpt(buildSampleReport(), 'en');
    assert.equal(calls, 2);
    assert.equal(res.ok, true);
    assert.equal(res.alignmentConfirmed, true);
    assert.match(res.verificationNote, /1:1\.71 RR/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('applyGptValidationToReport merges validation note and risk advisory immutably', () => {
  const report = buildSampleReport();
  const updated = applyGptValidationToReport(
    report,
    {
      ok: true,
      configured: true,
      alignmentConfirmed: false,
      verificationNote: 'Entry sits close to intraday resistance.',
      riskAdvisory: 'Tighten risk ahead of CPI.',
    },
    'en'
  );

  assert.notEqual(updated, report);
  assert.match(
    updated.detailedExplanation.supportingConfirmations,
    /GPT Secondary Validation Caution: Entry sits close to intraday resistance\./
  );
  assert.match(updated.fundamentalContext.riskConditions, /Tighten risk ahead of CPI\./);
  assert.equal(
    report.detailedExplanation.supportingConfirmations,
    '15M FVG fill + 5M MSS'
  );
});
