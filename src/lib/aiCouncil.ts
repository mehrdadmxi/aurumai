import type {
  AiCouncilConsensusLevel,
  AiCouncilMemberVerdict,
  AiCouncilSpecialistRole,
  AiCouncilSummary,
  AiCouncilVerdictStance,
  SignalDecision,
} from '../types.ts';

export type CloudflareModelCategory = 'vision' | 'technical_council' | 'fast_helper';

export interface CloudflareSpecialistModelSpec {
  key: string;
  modelId: string;
  displayName: string;
  contextLabel: string;
  category: CloudflareModelCategory;
  role: AiCouncilSpecialistRole;
  roleTitleFa: string;
  roleTitleEn: string;
  priority: number;
  supportsImages: boolean;
  maxImagesPerCall: number;
}

/**
 * Exact 9 free Cloudflare Workers AI models shown in the user's screenshot,
 * assigned by capability to Chart Vision Analysis and Entry-Point Technical Council roles.
 */
export const CLOUDFLARE_FREE_SPECIALIST_MODELS: readonly CloudflareSpecialistModelSpec[] = [
  {
    key: 'gemma-4-26b-vision',
    modelId: '@cf/google/gemma-4-26b-a4b-it',
    displayName: 'Gemma 4 26B Vision',
    contextLabel: '256K · Vision',
    category: 'vision',
    role: 'chart_vision',
    roleTitleFa: 'متخصص ارشد آنالیز عکس چارت و سطوح کلیدی',
    roleTitleEn: 'Lead Multimodal Chart & Entry Zone Vision Analyst',
    priority: 1,
    supportsImages: true,
    maxImagesPerCall: 3,
  },
  {
    key: 'qwen-3.8-27b-vision',
    modelId: '@cf/qwen/qwen3.8-27b',
    displayName: 'Qwen 3.8 27B Vision',
    contextLabel: '64K · Vision',
    category: 'vision',
    role: 'chart_vision',
    roleTitleFa: 'متخصص بینایی ساختار SMC و نقدینگی روی چارت',
    roleTitleEn: 'SMC Structure & Liquidity Chart Vision Specialist',
    priority: 2,
    supportsImages: true,
    maxImagesPerCall: 3,
  },
  {
    key: 'llama-4-scout-17b-vision',
    modelId: '@cf/meta/llama-4-scout-17b-16e-instruct',
    displayName: 'Llama 4 Scout 17B Vision',
    contextLabel: '128K · Vision',
    category: 'vision',
    role: 'chart_vision',
    roleTitleFa: 'متخصص پشتیبان تحلیل چندتایم‌فریمی چارت',
    roleTitleEn: 'Multi-Timeframe Multimodal Chart Vision Backup',
    priority: 3,
    supportsImages: true,
    maxImagesPerCall: 3,
  },
  {
    key: 'moondream-3.1-vision',
    modelId: '@cf/moondream/moondream3.1-9B-A2B',
    displayName: 'Moondream 3.1 Vision',
    contextLabel: 'Vision · 9B MoE',
    category: 'vision',
    role: 'pattern_scout',
    roleTitleFa: 'اسکوت سریع محور قیمت، کندل و الگوهای 5M',
    roleTitleEn: 'Fast 5M Candlestick, Axis & Pattern Visual Scout',
    priority: 4,
    supportsImages: true,
    maxImagesPerCall: 1,
  },
  {
    key: 'llama-3.3-70b-fast',
    modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    displayName: 'Llama 3.3 70B Fast',
    contextLabel: '128K',
    category: 'technical_council',
    role: 'htf_strategist',
    roleTitleFa: 'استراتژیست ارشد تایم‌فریم بالا و هم‌راستایی روند',
    roleTitleEn: 'Senior HTF Trend & Macro Alignment Strategist',
    priority: 1,
    supportsImages: false,
    maxImagesPerCall: 0,
  },
  {
    key: 'gpt-oss-20b-reasoning',
    modelId: '@cf/openai/gpt-oss-20b',
    displayName: 'GPT-OSS 20B',
    contextLabel: '128K · Reasoning',
    category: 'technical_council',
    role: 'smc_reasoning',
    roleTitleFa: 'ممیز استدلال SMC، نقدینگی و شرایط ابطال ستاپ',
    roleTitleEn: 'SMC Logic, Liquidity & Invalidation Reasoning Auditor',
    priority: 2,
    supportsImages: false,
    maxImagesPerCall: 0,
  },
  {
    key: 'qwen-2.5-coder-32b',
    modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
    displayName: 'Qwen 2.5 Coder 32B',
    contextLabel: '32K',
    category: 'technical_council',
    role: 'quant_rr',
    roleTitleFa: 'تحلیلگر کمی دقت اعداد ورود، حد ضرر و نسبت RR',
    roleTitleEn: 'Quantitative Entry / SL / TP & Risk-to-Reward Auditor',
    priority: 3,
    supportsImages: false,
    maxImagesPerCall: 0,
  },
  {
    key: 'glm-4.7-flash',
    modelId: '@cf/zai-org/glm-4.7-flash',
    displayName: 'GLM 4.7 Flash',
    contextLabel: '128K · Fast',
    category: 'technical_council',
    role: 'fast_technical',
    roleTitleFa: 'بازبین سریع مومنتوم، نوسانات و ریسک لحظه‌ای',
    roleTitleEn: 'Fast Technical Momentum & Volatility Risk Reviewer',
    priority: 4,
    supportsImages: false,
    maxImagesPerCall: 0,
  },
  {
    key: 'llama-3.1-8b-ultra-fast',
    modelId: '@cf/meta/llama-3.1-8b-instruct-fast',
    displayName: 'Llama 3.1 8B Ultra-Fast',
    contextLabel: '128K',
    category: 'fast_helper',
    role: 'fast_technical',
    roleTitleFa: 'دستیار فوق‌سریع ترجمه اخبار و خلاصه‌سازی فارسی',
    roleTitleEn: 'Ultra-Fast News Translation & Executive Summary Helper',
    priority: 5,
    supportsImages: false,
    maxImagesPerCall: 0,
  },
];

export const CLOUDFLARE_VISION_CASCADE = CLOUDFLARE_FREE_SPECIALIST_MODELS.filter(
  (m) => m.category === 'vision' && m.maxImagesPerCall >= 3
).sort((a, b) => a.priority - b.priority);

export const CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS = CLOUDFLARE_FREE_SPECIALIST_MODELS.filter(
  (m) => m.category === 'technical_council'
).sort((a, b) => a.priority - b.priority);

export function getCloudflareSpecialistByModelId(
  modelId: string
): CloudflareSpecialistModelSpec | undefined {
  return CLOUDFLARE_FREE_SPECIALIST_MODELS.find((m) => m.modelId === modelId);
}

export function normalizeCouncilStance(raw: unknown): AiCouncilVerdictStance {
  const str = String(raw || '')
    .trim()
    .toUpperCase();
  if (
    str === 'APPROVE' ||
    str === 'CONFIRM' ||
    str === 'CONFIRMED' ||
    str === 'BUY' ||
    str === 'SELL' ||
    str === 'AGREE' ||
    str === 'VALID'
  ) {
    return 'APPROVE';
  }
  if (
    str === 'REJECT' ||
    str === 'OPPOSE' ||
    str === 'DISAGREE' ||
    str === 'INVALID' ||
    str === 'AVOID' ||
    str === 'NO TRADE'
  ) {
    return 'REJECT';
  }
  return 'CAUTION';
}

export function clampConfidence(raw: unknown, fallback = 70): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const normalized = num > 0 && num <= 1 ? num * 100 : num;
  return Math.max(5, Math.min(99, Math.round(normalized)));
}

export function extractJsonObjectFromModelText(raw: string): Record<string, unknown> {
  const withoutThoughts = raw
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '');

  const cleaned = withoutThoughts
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fall back to balanced brace extraction below
  }

  // Scan top-level balanced {...} blocks in reverse preference (or valid JSON candidates)
  let inString = false;
  let escaped = false;
  let depth = 0;
  let startIdx = -1;
  const candidates: string[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && startIdx >= 0) {
        candidates.push(cleaned.slice(startIdx, i + 1));
        startIdx = -1;
      }
    }
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try earlier candidate
    }
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = cleaned.slice(firstBrace, lastBrace + 1);
    const parsed = JSON.parse(slice);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }

  throw new Error('Model response did not contain a valid JSON object.');
}

export function synthesizeAiCouncilVerdicts(params: {
  entryDirection: SignalDecision;
  visionPrimaryModel: string;
  verdicts: AiCouncilMemberVerdict[];
}): AiCouncilSummary {
  const { entryDirection, visionPrimaryModel, verdicts } = params;
  const totalModels = verdicts.length;
  const approveCount = verdicts.filter((v) => v.stance === 'APPROVE').length;
  const cautionCount = verdicts.filter((v) => v.stance === 'CAUTION').length;
  const rejectCount = verdicts.filter((v) => v.stance === 'REJECT').length;

  const consensusPercent =
    totalModels > 0
      ? Math.round(((approveCount + cautionCount * 0.5) / totalModels) * 100)
      : 0;

  let consensusLevel: AiCouncilConsensusLevel = 'SPLIT';
  if (totalModels === 0) {
    consensusLevel = 'SPLIT';
  } else if (rejectCount > approveCount && rejectCount >= Math.ceil(totalModels / 2)) {
    consensusLevel = 'OPPOSE';
  } else if (approveCount / totalModels >= 0.65 && rejectCount === 0) {
    consensusLevel = 'STRONG_CONFIRM';
  } else if (approveCount >= rejectCount && consensusPercent >= 55) {
    consensusLevel = 'CAUTIOUS_CONFIRM';
  } else {
    consensusLevel = 'SPLIT';
  }

  const dirFa = entryDirection === 'BUY' ? 'خرید (BUY)' : entryDirection === 'SELL' ? 'فروش (SELL)' : 'عدم معامله';

  const headlineFaMap: Record<AiCouncilConsensusLevel, string> = {
    STRONG_CONFIRM: `اجماع قوی شورا (${approveCount} از ${totalModels} مدل موافق ${dirFa})`,
    CAUTIOUS_CONFIRM: `تایید محتاطانه شورا (${approveCount} موافق · ${cautionCount} احتیاط از ${totalModels} مدل)`,
    SPLIT: `اختلاف نظر بین متخصصان (${approveCount} موافق · ${cautionCount} احتیاط · ${rejectCount} مخالف)`,
    OPPOSE: `هشدار شورا: مخالفت اکثریت (${rejectCount} از ${totalModels} مدل مخالف ورود)`,
  };

  const headlineEnMap: Record<AiCouncilConsensusLevel, string> = {
    STRONG_CONFIRM: `Strong Council Consensus (${approveCount}/${totalModels} Confirm ${entryDirection})`,
    CAUTIOUS_CONFIRM: `Cautious Confirmation (${approveCount} Approve · ${cautionCount} Caution of ${totalModels})`,
    SPLIT: `Split Technical Opinion (${approveCount} Approve · ${cautionCount} Caution · ${rejectCount} Reject)`,
    OPPOSE: `Council Warning: Majority Opposition (${rejectCount}/${totalModels} Reject Entry)`,
  };

  const avgConfidence =
    totalModels > 0
      ? Math.round(verdicts.reduce((sum, v) => sum + v.confidence, 0) / totalModels)
      : 0;

  const topRisk = verdicts.find((v) => v.stance !== 'APPROVE' && v.keyRisk.trim())?.keyRisk ||
    verdicts.find((v) => v.keyRisk.trim())?.keyRisk ||
    '';

  const synthesisNoteFa =
    totalModels === 0
      ? 'هیچ مدل کمکی برای همفکری نقطه ورود در دسترس نبود.'
      : `همفکری ${totalModels} مدل تخصصی (چارت و تکنیکال) برای ستاپ ${dirFa} با میانگین اطمینان ${avgConfidence}% و امتیاز اجماع ${consensusPercent}% انجام شد.${
          topRisk ? ` ریسک کلیدی برجسته‌شده: ${topRisk}` : ''
        }`;

  const synthesisNoteEn =
    totalModels === 0
      ? 'No auxiliary specialist models responded for this entry-point council.'
      : `${totalModels} chart-vision & technical specialists deliberated on the ${entryDirection} setup (${avgConfidence}% avg confidence, ${consensusPercent}% consensus score).${
          topRisk ? ` Highlighted risk: ${topRisk}` : ''
        }`;

  return {
    triggered: entryDirection !== 'NO TRADE' && totalModels > 0,
    entryDirection,
    visionPrimaryModel,
    consensusLevel,
    approveCount,
    cautionCount,
    rejectCount,
    totalModels,
    consensusPercent,
    headlineFa: headlineFaMap[consensusLevel],
    headlineEn: headlineEnMap[consensusLevel],
    synthesisNoteFa,
    synthesisNoteEn,
    verdicts,
  };
}
