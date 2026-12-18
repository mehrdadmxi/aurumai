import type { AnalysisReport, Language } from '../types.ts';
import { synthesizeAiCouncilVerdicts } from './aiCouncil.ts';
import { retryWithBackoff, TransientHttpStatusError } from './retry.ts';

export interface GptValidationStatus {
  configured: boolean;
  model: string;
  cloudflareAiConfigured?: boolean;
  cloudflareAiMode?: 'binding' | 'rest' | 'none';
  cloudflareModelCount?: number;
  geminiConfigured?: boolean;
  geminiHealthyKeys?: number;
  geminiTotalKeys?: number;
  geminiStatusReason?: 'ready' | 'missing_env' | 'auth_blocked' | 'quota_cooldown' | 'transient_error';
  freeAiConfigured?: boolean;
  freeAiModel?: string;
}

export interface GptValidationResponse {
  ok: boolean;
  configured: boolean;
  provider?: string;
  model?: string;
  alignmentConfirmed: boolean;
  verificationNote: string;
  riskAdvisory: string;
  error?: string;
}

export async function getGptValidationStatus(): Promise<GptValidationStatus> {
  try {
    const res = await retryWithBackoff(
      async () => {
        const response = await fetch('/api/analyze/gpt-status');
        if (response.status >= 500 || response.status === 429) {
          throw new TransientHttpStatusError(
            `GPT status endpoint returned HTTP ${response.status}`,
            response.status
          );
        }
        return response;
      },
      {
        maxAttempts: 2,
        baseDelayMs: 250,
        operationName: 'gpt-status',
      }
    );

    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return { configured: false, model: 'gpt-4o-mini' };
    }

    const payload = (await res.json()) as Partial<GptValidationStatus>;
    return {
      configured: Boolean(payload.configured),
      model: typeof payload.model === 'string' && payload.model.trim() ? payload.model : 'gpt-4o-mini',
      ...(typeof payload.cloudflareAiConfigured === 'boolean'
        ? { cloudflareAiConfigured: payload.cloudflareAiConfigured }
        : {}),
      ...(payload.cloudflareAiMode !== undefined
        ? { cloudflareAiMode: payload.cloudflareAiMode }
        : {}),
      ...(typeof payload.cloudflareModelCount === 'number'
        ? { cloudflareModelCount: payload.cloudflareModelCount }
        : {}),
      ...(typeof payload.geminiConfigured === 'boolean'
        ? { geminiConfigured: payload.geminiConfigured }
        : {}),
      ...(typeof payload.geminiHealthyKeys === 'number'
        ? { geminiHealthyKeys: payload.geminiHealthyKeys }
        : {}),
      ...(typeof payload.geminiTotalKeys === 'number'
        ? { geminiTotalKeys: payload.geminiTotalKeys }
        : {}),
      ...(typeof payload.geminiStatusReason === 'string'
        ? { geminiStatusReason: payload.geminiStatusReason }
        : {}),
      ...(typeof payload.freeAiConfigured === 'boolean'
        ? { freeAiConfigured: payload.freeAiConfigured }
        : {}),
      ...(typeof payload.freeAiModel === 'string' && payload.freeAiModel.trim()
        ? { freeAiModel: payload.freeAiModel.trim() }
        : {}),
    };
  } catch {
    return { configured: false, model: 'gpt-4o-mini' };
  }
}

export async function validateAnalysisWithGpt(
  report: AnalysisReport,
  language: Language
): Promise<GptValidationResponse> {
  const payloadBody = JSON.stringify({
    language,
    report: {
      decision: report.decision,
      marketDirection: report.marketDirection,
      goldReferencePrice: report.goldReferencePrice,
      tradingPlan: {
        entryPrice: report.tradingPlan.entryPrice,
        stopLoss: report.tradingPlan.stopLoss,
        takeProfit1: report.tradingPlan.takeProfit1,
        riskToRewardRatio: report.tradingPlan.riskToRewardRatio,
      },
      analysis1H: { mainTrend: report.analysis1H.mainTrend },
      analysis15M: { bosChochMss: report.analysis15M.bosChochMss },
      analysis5M: { entryConfirmation: report.analysis5M.entryConfirmation },
      fundamentalContext: { relevantEvents: report.fundamentalContext.relevantEvents },
    },
  });

  const res = await retryWithBackoff(
    async () => {
      const response = await fetch('/api/analyze/gpt-validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payloadBody,
      });
      if (response.status === 429 || response.status >= 500) {
        throw new TransientHttpStatusError(
          `GPT validation endpoint returned HTTP ${response.status}`,
          response.status
        );
      }
      return response;
    },
    {
      maxAttempts: 2,
      baseDelayMs: 400,
      operationName: 'gpt-secondary-validation',
    }
  );

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return {
      ok: false,
      configured: false,
      alignmentConfirmed: false,
      verificationNote: '',
      riskAdvisory: '',
      error: `Unexpected non-JSON response (HTTP ${res.status})`,
    };
  }

  const data = (await res.json()) as Partial<GptValidationResponse>;
  return {
    ok: Boolean(data.ok),
    configured: Boolean(data.configured),
    model: typeof data.model === 'string' ? data.model : undefined,
    alignmentConfirmed: Boolean(data.alignmentConfirmed),
    verificationNote: typeof data.verificationNote === 'string' ? data.verificationNote.trim() : '',
    riskAdvisory: typeof data.riskAdvisory === 'string' ? data.riskAdvisory.trim() : '',
    error: typeof data.error === 'string' ? data.error : undefined,
  };
}

export function applyGptValidationToReport(
  report: AnalysisReport,
  validation: GptValidationResponse,
  language: Language
): AnalysisReport {
  if (!validation.ok || (!validation.verificationNote && !validation.riskAdvisory)) {
    return report;
  }

  const prefix =
    language === 'fa'
      ? validation.alignmentConfirmed
        ? 'تاییدیه ثانویه GPT:'
        : 'هشدار ریسک ثانویه GPT:'
      : validation.alignmentConfirmed
        ? 'GPT Secondary Validation Confirmed:'
        : 'GPT Secondary Validation Caution:';

  const formattedNote = validation.verificationNote
    ? `${prefix} ${validation.verificationNote}`
    : '';

  const prevConfirmations = report.detailedExplanation.supportingConfirmations.trim();
  const nextConfirmations = formattedNote
    ? prevConfirmations && !prevConfirmations.includes(formattedNote)
      ? `${prevConfirmations}\n\n${formattedNote}`
      : prevConfirmations || formattedNote
    : prevConfirmations;

  const prevRisk = report.fundamentalContext.riskConditions.trim();
  const nextRisk = validation.riskAdvisory
    ? prevRisk && !prevRisk.includes(validation.riskAdvisory)
      ? `${prevRisk}\n${validation.riskAdvisory}`
      : prevRisk || validation.riskAdvisory
    : prevRisk;

  const providerLabel = validation.provider || 'GPT';
  const modelLabel = validation.model || 'gpt-4o-mini';
  let nextAiCouncil = report.aiCouncil;
  if (report.decision !== 'NO TRADE' && validation.verificationNote) {
    const cloudProvider: 'GPT' | 'Genspark' | 'ExperientialLabs' | 'FreeAI' =
      providerLabel === 'Genspark'
        ? 'Genspark'
        : providerLabel === 'ExperientialLabs'
          ? 'ExperientialLabs'
          : providerLabel === 'FreeAI'
            ? 'FreeAI'
            : 'GPT';
    const existingVerdicts = report.aiCouncil?.verdicts ?? [];
    const filteredVerdicts = existingVerdicts.filter((v) => !v.id.startsWith('cloud-gpt') && v.provider !== cloudProvider);
    const updatedVerdicts = [
      ...filteredVerdicts,
      {
        id: `cloud-${cloudProvider.toLowerCase()}`,
        modelId: modelLabel,
        displayName: `${providerLabel} (${modelLabel})`,
        provider: cloudProvider,
        role: 'cloud_auditor' as const,
        roleTitleFa: 'ممیز ارشد هوش مصنوعی ابری و مدیریت ریسک',
        roleTitleEn: 'Senior Cloud AI & Risk Auditor',
        stance: validation.alignmentConfirmed ? ('APPROVE' as const) : ('CAUTION' as const),
        confidence: validation.alignmentConfirmed ? 84 : 62,
        summary: validation.verificationNote,
        keyRisk: validation.riskAdvisory || '',
      },
    ];
    nextAiCouncil = synthesizeAiCouncilVerdicts({
      entryDirection: report.decision,
      visionPrimaryModel: report.visionProvider || 'gemini-3.5-flash-lite',
      verdicts: updatedVerdicts,
    });
  }

  return {
    ...report,
    fundamentalContext: {
      ...report.fundamentalContext,
      riskConditions: nextRisk,
    },
    detailedExplanation: {
      ...report.detailedExplanation,
      supportingConfirmations: nextConfirmations,
    },
    ...(nextAiCouncil ? { aiCouncil: nextAiCouncil } : {}),
  };
}
