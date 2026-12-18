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
    roleTitleFa: 'متخصص ارشد تکنیکال، فاندامنتال و بهینه‌سازی ورود/خروج و SL',
    roleTitleEn: 'Lead Technical, Fundamental & Optimal Entry/SL/Exit Vision Analyst',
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
    roleTitleFa: 'متخصص بینایی SMC، فاندامنتال و تعیین ورود/حد ضرر/خروج',
    roleTitleEn: 'SMC, Macro & Precision Entry/SL/TP Chart Vision Specialist',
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
    roleTitleFa: 'متخصص چندتایم‌فریمی تکنیکال و فاندامنتال و یافتن نقطه ورود/خروج',
    roleTitleEn: 'Multi-Timeframe Technical, Fundamental & Entry/SL/Exit Analyst',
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
    roleTitleFa: 'اسکوت تکنیکال و کندل‌شناسی 5M برای بهترین نقطه ورود و استاپ',
    roleTitleEn: '5M Price Action & Candle Scout for Optimal Entry & Stop Loss',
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
    roleTitleFa: 'استراتژیست ارشد تکنیکال و فاندامنتال (بهترین ورود، استاپ و خروج)',
    roleTitleEn: 'Senior Technical & Fundamental Optimal Entry/SL/Exit Strategist',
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
    roleTitleFa: 'ممیز استدلال SMC، اخبار فاندامنتال و نقاط بهینه ورود/استاپ/خروج',
    roleTitleEn: 'SMC, Fundamental & Optimal Entry/SL/Exit Reasoning Auditor',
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
    roleTitleFa: 'تحلیلگر کمی دقت بهترین نقطه ورود، استاپ لاس، حد سود و نسبت RR',
    roleTitleEn: 'Quantitative Optimal Entry, Stop Loss, Take Profit & RR Specialist',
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
    roleTitleFa: 'متخصص سریع مومنتوم تکنیکال، ریسک فاندامنتال و سطوح ورود و خروج',
    roleTitleEn: 'Fast Technical, Fundamental Risk & Entry/SL/Exit Reviewer',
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
    roleTitleFa: 'دستیار فوق‌سریع ترجمه اخبار فاندامنتال و خلاصه‌سازی فارسی',
    roleTitleEn: 'Ultra-Fast Fundamental News Translation & Executive Summary Helper',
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

export function parseOptionalPriceLevel(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? +raw.toFixed(2) : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[$,\s]/g, '');
    if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) && num > 0 ? +num.toFixed(2) : null;
  }
  return null;
}

function sanitizeJsonStringsAndQuotes(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let unclosedStringStartedAt = -1;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        unclosedStringStartedAt = out.length;
      }
      out += ch;
      continue;
    }

    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      out += ch;
      continue;
    }

    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }

    if (ch === '"') {
      // Determine whether this quote closes the JSON string or is an unescaped inner quote
      let j = i + 1;
      let sawNewline = false;
      while (j < raw.length && /[ \t\r\n]/.test(raw[j])) {
        if (raw[j] === '\n' || raw[j] === '\r') sawNewline = true;
        j++;
      }
      const nextCh = j < raw.length ? raw[j] : '';
      const looksLikeNextPropertyKey =
        sawNewline &&
        nextCh === '"' &&
        /^"[^"\n\\]{1,80}"\s*:/.test(raw.slice(j, j + 120));

      if (
        j >= raw.length ||
        nextCh === ':' ||
        nextCh === ',' ||
        nextCh === '}' ||
        nextCh === ']' ||
        looksLikeNextPropertyKey
      ) {
        inString = false;
        unclosedStringStartedAt = -1;
        out += '"';
      } else {
        out += '\\"';
      }
      continue;
    }

    out += ch;
  }

  if (inString && unclosedStringStartedAt >= 0) {
    if (out.endsWith('\\')) {
      out = out.slice(0, -1);
    }
    out += '"';
  }
  return out;
}

export function repairMalformedJsonText(raw: string): string {
  const s = sanitizeJsonStringsAndQuotes(raw.trim());
  const stack: Array<'{' | '['> = [];
  let out = '';
  let lastToken:
    | 'start'
    | 'open_brace'
    | 'open_bracket'
    | 'close'
    | 'colon'
    | 'comma'
    | 'key'
    | 'value' = 'start';
  let lastKeyStartOutIdx = -1;
  let lastCommaOutIdx = -1;

  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/[ \t\r\n]/.test(ch)) {
      out += ch;
      i++;
      continue;
    }

    if (ch === ',' || ch === ':') {
      if (ch === ',') {
        if (lastToken === 'value' || lastToken === 'close') {
          lastCommaOutIdx = out.length;
          out += ',';
          lastToken = 'comma';
        }
      } else {
        out += ':';
        lastToken = 'colon';
      }
      i++;
      continue;
    }

    if (ch === '}' || ch === ']') {
      // Remove dangling incomplete key if object ended right after a key without ':'
      if (lastToken === 'key' && lastKeyStartOutIdx >= 0) {
        out = out.slice(0, lastKeyStartOutIdx);
        lastToken = out.trimEnd().endsWith(',') ? 'comma' : 'open_brace';
      }
      if (lastToken === 'colon') {
        out += 'null';
        lastToken = 'value';
      }
      if (lastToken === 'comma' || out.trimEnd().endsWith(',')) {
        const idx = out.lastIndexOf(',');
        if (idx >= 0) {
          out = out.slice(0, idx) + out.slice(idx + 1);
        }
      }
      out += ch;
      if (stack.length > 0) stack.pop();
      lastToken = 'close';
      lastKeyStartOutIdx = -1;
      lastCommaOutIdx = -1;
      i++;
      continue;
    }

    // Starting a new key or value: insert missing comma if previous sibling value completed
    if (lastToken === 'value' || lastToken === 'close') {
      out += ',';
      lastCommaOutIdx = out.length - 1;
      lastToken = 'comma';
    }

    if (ch === '{' || ch === '[') {
      out += ch;
      stack.push(ch);
      lastToken = ch === '{' ? 'open_brace' : 'open_bracket';
      lastKeyStartOutIdx = -1;
      lastCommaOutIdx = -1;
      i++;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < s.length) {
        if (escaped) {
          escaped = false;
        } else if (s[j] === '\\') {
          escaped = true;
        } else if (s[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      const tokenStr = s.slice(i, j);
      let k = j;
      while (k < s.length && /[ \t\r\n]/.test(s[k])) k++;
      const isObjectKey = stack[stack.length - 1] === '{' && s[k] === ':';

      if (isObjectKey) {
        lastKeyStartOutIdx = out.length;
        out += tokenStr;
        lastToken = 'key';
      } else {
        out += tokenStr;
        lastToken = 'value';
      }
      i = j;
      continue;
    }

    // Primitive value (number, true, false, null) or unexpected token
    const rest = s.slice(i);
    const primMatch = rest.match(/^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\b/);
    if (primMatch) {
      out += primMatch[0];
      lastToken = 'value';
      i += primMatch[0].length;
      continue;
    }

    // Skip stray unexpected punctuation/characters outside strings
    i++;
  }

  // Close any truncated trailing structure cleanly
  if (lastToken === 'key' && lastKeyStartOutIdx >= 0) {
    out = out.slice(0, lastKeyStartOutIdx);
    lastToken = out.trimEnd().endsWith(',') ? 'comma' : 'open_brace';
  }
  if (lastToken === 'colon') {
    out += 'null';
    lastToken = 'value';
  }
  if (lastToken === 'comma' || out.trimEnd().endsWith(',')) {
    const idx = out.lastIndexOf(',');
    if (idx >= 0) {
      out = out.slice(0, idx) + out.slice(idx + 1);
    }
  }
  if (lastCommaOutIdx === -999) {
    // keep variable live cleanly without unused warning
  }
  while (stack.length > 0) {
    const open = stack.pop();
    out += open === '{' ? '}' : ']';
  }
  return out;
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
  if (firstBrace >= 0) {
    const slice =
      lastBrace > firstBrace
        ? cleaned.slice(firstBrace, lastBrace + 1)
        : cleaned.slice(firstBrace);
    try {
      const parsed = JSON.parse(slice);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to deterministic JSON repair for minor LLM syntax slips or truncation
    }

    const repaired = repairMalformedJsonText(cleaned.slice(firstBrace));
    const parsedRepaired = JSON.parse(repaired);
    if (parsedRepaired && typeof parsedRepaired === 'object' && !Array.isArray(parsedRepaired)) {
      return parsedRepaired as Record<string, unknown>;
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
