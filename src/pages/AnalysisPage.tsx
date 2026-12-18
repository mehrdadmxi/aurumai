import type { ChangeEvent, DragEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BrainCircuit,
  CheckCircle2,
  Eye,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { CLOUDFLARE_FREE_SPECIALIST_MODELS } from '../lib/aiCouncil.ts';
import type {
  AnalysisReport,
  AnalysisStageEvent,
  ChartUploadSlot,
  Language,
  TimeframeSlot,
} from '../types.ts';
import { getT } from '../i18n/translations.ts';
import { getGptValidationStatus, type GptValidationStatus } from '../lib/gpt.ts';
import {
  formatClientNetworkError,
  parseNdjsonChunk,
  validateImageFileMeta,
} from '../lib/tradingRules.ts';
import { optimizeChartImageFile } from '../lib/imageOptimizer.ts';
import { getClientId } from '../lib/storage.ts';

interface AnalysisPageProps {
  language: Language;
  onAnalysisComplete: (report: AnalysisReport) => void;
}

const SLOTS: TimeframeSlot[] = ['1H', '15M', '5M'];

export function AnalysisPage({ language, onAnalysisComplete }: AnalysisPageProps) {
  const t = getT(language).analysis;

  const [charts, setCharts] = useState<Record<TimeframeSlot, ChartUploadSlot | null>>({
    '1H': null,
    '15M': null,
    '5M': null,
  });
  const [slotErrors, setSlotErrors] = useState<Record<TimeframeSlot, string | null>>({
    '1H': null,
    '15M': null,
    '5M': null,
  });
  const [optimizingSlots, setOptimizingSlots] = useState<Record<TimeframeSlot, boolean>>({
    '1H': false,
    '15M': false,
    '5M': false,
  });
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [activeStage, setActiveStage] = useState(0);
  const [stageMessage, setStageMessage] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [gptStatus, setGptStatus] = useState<GptValidationStatus>({
    configured: false,
    model: 'gpt-4o-mini',
  });

  useEffect(() => {
    let cancelled = false;
    void getGptValidationStatus().then((status) => {
      if (!cancelled) {
        setGptStatus(status);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const fileInputs = {
    '1H': useRef<HTMLInputElement | null>(null),
    '15M': useRef<HTMLInputElement | null>(null),
    '5M': useRef<HTMLInputElement | null>(null),
  };

  const slotMeta: Record<TimeframeSlot, { title: string; sub: string }> = {
    '1H': { title: t.slot1Title, sub: t.slot1Sub },
    '15M': { title: t.slot2Title, sub: t.slot2Sub },
    '5M': { title: t.slot3Title, sub: t.slot3Sub },
  };

  const handleFile = async (slot: TimeframeSlot, file: File) => {
    setSubmitError(null);
    const validation = validateImageFileMeta({
      mimeType: file.type,
      sizeBytes: file.size,
    });

    if (!validation.valid) {
      setSlotErrors((prev) => ({
        ...prev,
        [slot]: validation.errorMessage || t.invalidStatus,
      }));
      return;
    }

    setOptimizingSlots((prev) => ({ ...prev, [slot]: true }));
    setSlotErrors((prev) => ({ ...prev, [slot]: null }));

    try {
      const optimized = await optimizeChartImageFile(file);
      setCharts((prev) => ({
        ...prev,
        [slot]: {
          timeframe: slot,
          fileName: optimized.fileName,
          mimeType: optimized.mimeType,
          sizeBytes: optimized.sizeBytes,
          base64: optimized.base64,
          previewUrl: optimized.base64,
          uploadedAt: new Date().toISOString(),
          validation: { valid: true },
        },
      }));
    } catch {
      setSlotErrors((prev) => ({
        ...prev,
        [slot]:
          language === 'fa'
            ? 'خواندن تصویر ناموفق بود. لطفاً تصویر معتبر PNG یا JPG انتخاب کنید.'
            : 'Failed to read image file. Please select a valid PNG or JPG image.',
      }));
    } finally {
      setOptimizingSlots((prev) => ({ ...prev, [slot]: false }));
    }
  };

  const onInputChange = (slot: TimeframeSlot) => (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void handleFile(slot, file);
    e.target.value = '';
  };

  const onDrop = (slot: TimeframeSlot) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFile(slot, file);
  };

  const removeSlot = (slot: TimeframeSlot) => {
    setSubmitError(null);
    setSlotErrors((prev) => ({ ...prev, [slot]: null }));
    setCharts((prev) => ({ ...prev, [slot]: null }));
  };

  const isOptimizingAny = SLOTS.some((s) => optimizingSlots[s]);
  const allReady = SLOTS.every((s) => charts[s] !== null && charts[s]!.validation.valid);

  const handleAnalyze = async () => {
    if (isOptimizingAny) {
      return;
    }
    if (!allReady) {
      setSubmitError(t.missingThreeError);
      return;
    }

    setSubmitError(null);
    setIsAnalyzing(true);
    setActiveStage(1);
    setStageMessage(t.stages[0]);

    let payloadBytes = 0;

    try {
      const payload = {
        language,
        charts: SLOTS.map((slot) => {
          const c = charts[slot]!;
          return {
            timeframe: c.timeframe,
            fileName: c.fileName,
            mimeType: c.mimeType,
            sizeBytes: c.sizeBytes,
            base64: c.base64,
          };
        }),
      };

      const bodyString = JSON.stringify(payload);
      payloadBytes = new Blob([bodyString]).size;

      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': getClientId(),
        },
        body: bodyString,
      });

      if (!res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const errJson = (await res.json()) as { error?: string };
          throw new Error(errJson.error || `Request failed with status ${res.status}`);
        }
        const rawText = await res.text().catch(() => '');
        if (res.status === 413) {
          throw new Error(
            language === 'fa'
              ? 'حجم مجموع تصاویر از سقف مجاز سرور بیشتر است. لطفاً تصاویر با حجم کمتر انتخاب کنید.'
              : 'Uploaded images exceed the server request size limit (HTTP 413).'
          );
        }
        throw new Error(
          rawText && rawText.length < 200 && !rawText.trim().startsWith('<')
            ? rawText
            : language === 'fa'
              ? `خطای سرور هنگام پردازش تحلیل (کد وضعیت ${res.status}).`
              : `Server returned HTTP ${res.status} while processing analysis.`
        );
      }

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        throw new Error(
          language === 'fa'
            ? 'مسیر /api/analyze پاسخ نامعتبر HTML برگرداند. لطفاً از فعال بودن سرور Node (server.ts) اطمینان حاصل کنید.'
            : '/api/analyze returned HTML instead of API stream. Please verify the Node backend server (server.ts) is running.'
        );
      }

      if (!res.body) {
        throw new Error(
          language === 'fa'
            ? 'پاسخ جریانی سرور در دسترس نیست.'
            : 'Streaming response unavailable.'
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalReport: AnalysisReport | null = null;

      const handleParsedEvents = (events: AnalysisStageEvent[]) => {
        for (const evt of events) {
          if (evt.type === 'stage' && evt.stage) {
            setActiveStage(evt.stage);
            if (evt.message) setStageMessage(evt.message);
          } else if (evt.type === 'error') {
            throw new Error(evt.error || 'Analysis failed.');
          } else if (evt.type === 'complete' && evt.report) {
            finalReport = evt.report;
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          const flushed = parseNdjsonChunk<AnalysisStageEvent>(
            buffer,
            decoder.decode(),
            true
          );
          handleParsedEvents(flushed.events);
          break;
        }
        const chunkText = decoder.decode(value, { stream: true });
        const parsed = parseNdjsonChunk<AnalysisStageEvent>(buffer, chunkText, false);
        buffer = parsed.remainingBuffer;
        handleParsedEvents(parsed.events);
      }

      if (!finalReport) {
        throw new Error(
          language === 'fa'
            ? 'تحلیل بدون دریافت گزارش نهایی متوقف شد. لطفاً دوباره تلاش کنید.'
            : 'Analysis completed without a valid report payload.'
        );
      }

      onAnalysisComplete(finalReport);
    } catch (err) {
      setSubmitError(formatClientNetworkError(err, language, { payloadBytes }));
    } finally {
      setIsAnalyzing(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="space-y-2 max-w-3xl">
        <h1 className="text-2xl sm:text-3xl font-bold text-[#F5F2EB]">{t.pageTitle}</h1>
        <p className="text-sm text-[#9A9891] leading-relaxed">{t.pageSubtitle}</p>
      </div>

      {/* Three Upload Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {SLOTS.map((slot) => {
          const item = charts[slot];
          const errMsg = slotErrors[slot];
          const meta = slotMeta[slot];

          return (
            <section
              key={slot}
              data-testid={`upload-card-${slot}`}
              className="aurum-glass rounded-xl p-5 flex flex-col justify-between space-y-4"
            >
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-base font-semibold text-[#F3E5AB]">{meta.title}</h2>
                  <span className="font-mono-num text-xs font-bold text-[#D4AF37]">{slot}</span>
                </div>
                <p className="text-xs text-[#9A9891]">{meta.sub}</p>
                <div className="flex items-center gap-2 text-xs pt-1 text-[#9A9891]">
                  <span>{item ? t.uploadedStatus : t.waitingStatus}</span>
                  <span aria-hidden="true">·</span>
                  <span className={item ? 'text-emerald-400' : 'text-[#9A9891]'}>
                    {errMsg ? t.invalidStatus : item ? t.validStatus : '—'}
                  </span>
                </div>
              </div>

              <input
                ref={fileInputs[slot]}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label={`${meta.title} file input`}
                onChange={onInputChange(slot)}
              />

              {optimizingSlots[slot] ? (
                <div className="border border-dashed border-[#D4AF37]/40 rounded-xl p-6 text-center space-y-2 bg-black/30">
                  <Loader2 className="w-6 h-6 text-[#D4AF37] animate-spin mx-auto" />
                  <p className="text-xs text-[#F3E5AB]">
                    {language === 'fa'
                      ? 'در حال بهینه‌سازی تصویر چارت...'
                      : 'Optimizing chart screenshot...'}
                  </p>
                </div>
              ) : item ? (
                <div className="space-y-3">
                  <div className="relative rounded-lg overflow-hidden border border-white/10 bg-black aspect-video">
                    <img
                      src={item.previewUrl}
                      alt={`${slot} XAUUSD Chart Preview`}
                      className="w-full h-full object-contain"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-[#9A9891]">
                    <span className="truncate max-w-[180px]">{item.fileName}</span>
                    <span className="font-mono-num shrink-0">
                      {(item.sizeBytes / (1024 * 1024)).toFixed(2)} MB
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputs[slot].current?.click()}
                      disabled={isAnalyzing}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-[#D4AF37]/30 text-[#F3E5AB] hover:bg-[#D4AF37]/10 transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{t.replaceBtn}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeSlot(slot)}
                      disabled={isAnalyzing}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-rose-500/30 text-rose-300 hover:bg-rose-950/40 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t.removeBtn}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={onDrop(slot)}
                  className="border border-dashed border-[#D4AF37]/35 rounded-xl p-6 text-center space-y-3 hover:border-[#D4AF37]/70 transition-colors bg-black/30"
                >
                  <Upload className="w-7 h-7 text-[#D4AF37] mx-auto" />
                  <p className="text-xs text-[#F5F2EB]">{t.dropzonePrompt}</p>
                  <p className="text-[11px] text-[#9A9891]">{t.formatLimit}</p>
                  <button
                    type="button"
                    onClick={() => fileInputs[slot].current?.click()}
                    disabled={isAnalyzing}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium border border-[#D4AF37]/40 text-[#F3E5AB] hover:bg-[#D4AF37]/15 transition-colors"
                  >
                    {t.uploadBtn}
                  </button>
                </div>
              )}

              {errMsg && (
                <div className="p-3 rounded-lg bg-rose-950/40 border border-rose-500/30 text-xs text-rose-200 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{errMsg}</span>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Error Message */}
      {submitError && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-950/45 border border-rose-500/40 text-sm text-rose-200 flex items-start gap-3"
        >
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5 text-rose-400" />
          <span>{submitError}</span>
        </div>
      )}

      {/* Multi-Stage Real Backend Progress */}
      {isAnalyzing && (
        <section className="aurum-glass-strong rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Loader2 className="w-5 h-5 text-[#D4AF37] animate-spin" />
              <span className="text-sm font-semibold text-[#F3E5AB]">{stageMessage}</span>
            </div>
            <span className="font-mono-num text-xs text-[#9A9891]">{activeStage} / 7</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2.5">
            {t.stages.map((label, idx) => {
              const stageNum = idx + 1;
              const isDone = activeStage > stageNum;
              const isCurrent = activeStage === stageNum;
              return (
                <div
                  key={label}
                  className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                    isCurrent
                      ? 'border-[#D4AF37]/60 bg-[#D4AF37]/10 text-[#F3E5AB]'
                      : isDone
                        ? 'border-emerald-500/30 bg-emerald-950/20 text-emerald-300'
                        : 'border-white/10 bg-white/[0.02] text-[#9A9891]'
                  }`}
                >
                  <div className="flex items-center justify-between font-mono-num">
                    <span>0{stageNum}</span>
                    {isDone && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
                  </div>
                  <div className="leading-snug">{label}</div>
                </div>
              );
            })}
          </div>
          <p className="text-xs text-[#9A9891]">{t.pipelineNote}</p>
        </section>
      )}

      {/* Cloudflare Free Specialist Vision & Entry-Point Council Roster */}
      <section className="aurum-glass rounded-xl p-5 border border-[#D4AF37]/20 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BrainCircuit className="w-4 h-4 text-[#D4AF37]" />
            <h2 className="text-sm font-semibold text-[#F3E5AB]">{t.specialistsTitle}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {typeof gptStatus.geminiConfigured === 'boolean' && (() => {
              const isHealthy = gptStatus.geminiConfigured && (gptStatus.geminiHealthyKeys ?? 0) > 0;
              const reason = gptStatus.geminiStatusReason;
              const isMissing = !gptStatus.geminiConfigured || reason === 'missing_env';
              const hasCfBackup = Boolean(gptStatus.cloudflareAiConfigured);
              const badgeClass = isHealthy
                ? 'border-emerald-500/35 bg-emerald-950/35 text-emerald-300'
                : isMissing && !hasCfBackup
                  ? 'border-rose-500/35 bg-rose-950/35 text-rose-300'
                  : 'border-amber-500/35 bg-amber-950/25 text-amber-300';

              const label = isHealthy
                ? language === 'fa'
                  ? `Gemini Vision فعال (${gptStatus.geminiHealthyKeys}/${gptStatus.geminiTotalKeys})`
                  : `Gemini Vision Ready (${gptStatus.geminiHealthyKeys}/${gptStatus.geminiTotalKeys})`
                : isMissing
                  ? hasCfBackup
                    ? language === 'fa'
                      ? 'Gemini تنظیم نشده (تحلیل با Cloudflare فعال)'
                      : 'Gemini unset on server (Cloudflare Vision active)'
                    : language === 'fa'
                      ? 'Gemini: کلید در سرور یافت نشد (یا نیاز به Redeploy)'
                      : 'Gemini: Key missing in env (or needs Redeploy)'
                  : reason === 'auth_blocked'
                    ? language === 'fa'
                      ? 'Gemini: خطای احراز هویت کلید (جایگزینی خودکار Cloudflare فعال)'
                      : 'Gemini: Key auth failed (Cloudflare fallback active)'
                    : language === 'fa'
                      ? 'Gemini: سهمیه/محدودیت موقت (جایگزینی خودکار Cloudflare فعال)'
                      : 'Gemini: Quota/cooldown (Cloudflare fallback active)';

              const tooltip = isHealthy
                ? undefined
                : isMissing
                  ? language === 'fa'
                    ? 'برای اعمال GEMINI_API_KEY در Cloudflare Pages، متغیر را در Settings > Variables and Secrets (هر دو بخش Production و Preview) ذخیره کرده و حتماً یک دیپلوی جدید (New deployment / Push جدید، نه Retry روی نسخه قدیمی) اجرا کنید.'
                    : 'To apply GEMINI_API_KEY on Cloudflare Pages, save it under Settings > Variables and Secrets (both Production & Preview) and trigger a fresh deployment (new push/build, not Retry on an old snapshot).'
                  : undefined;

              return (
                <span
                  title={tooltip}
                  className={`text-[11px] font-medium px-2.5 py-0.5 rounded-md border ${badgeClass}`}
                >
                  {label}
                </span>
              );
            })()}
            <span
              className={`text-[11px] font-medium px-2.5 py-0.5 rounded-md border ${
                gptStatus.cloudflareAiConfigured
                  ? 'border-emerald-500/35 bg-emerald-950/35 text-emerald-300'
                  : 'border-[#D4AF37]/25 bg-[#D4AF37]/10 text-[#F3E5AB]'
              }`}
            >
              {gptStatus.cloudflareAiConfigured ? t.specialistsActiveBadge : t.specialistsStandbyBadge}
            </span>
          </div>
        </div>

        <p className="text-xs text-[#9A9891] leading-relaxed">{t.specialistsDesc}</p>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-lg border border-white/10 bg-black/30 p-3.5 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#F5F2EB]">
              <Eye className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span>{t.specialistsVisionLabel}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {CLOUDFLARE_FREE_SPECIALIST_MODELS.filter((m) => m.category === 'vision').map((m) => (
                <div
                  key={m.key}
                  className="p-2.5 rounded-lg border border-white/10 bg-white/[0.02] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#F3E5AB] truncate">
                      {m.displayName}
                    </span>
                    <span dir="ltr" className="text-[10px] font-mono-num text-[#9A9891] shrink-0">
                      {m.contextLabel}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#9A9891] leading-snug">
                    {language === 'fa' ? m.roleTitleFa : m.roleTitleEn}
                  </p>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-white/10 bg-black/30 p-3.5 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#F5F2EB]">
              <BrainCircuit className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span>{t.specialistsCouncilLabel}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {CLOUDFLARE_FREE_SPECIALIST_MODELS.filter((m) => m.category !== 'vision').map((m) => (
                <div
                  key={m.key}
                  className="p-2.5 rounded-lg border border-white/10 bg-white/[0.02] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#F3E5AB] truncate">
                      {m.displayName}
                    </span>
                    <span dir="ltr" className="text-[10px] font-mono-num text-[#9A9891] shrink-0">
                      {m.contextLabel}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#9A9891] leading-snug">
                    {language === 'fa' ? m.roleTitleFa : m.roleTitleEn}
                  </p>
                </div>
              ))}
              {gptStatus.freeAiConfigured && (
                <div className="p-2.5 rounded-lg border border-emerald-500/25 bg-emerald-950/20 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#F3E5AB] truncate">
                      FreeAI Reasoning
                    </span>
                    <span dir="ltr" className="text-[10px] font-mono-num text-emerald-300 shrink-0">
                      {gptStatus.freeAiModel || 'auto/coding:free'}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#9A9891] leading-snug">
                    {language === 'fa'
                      ? 'ممیز استدلال و منطق ستاپ (شورای همفکری)'
                      : 'Setup Logic & Risk Auditor (Entry Council)'}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Primary Analyze Submit */}
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={handleAnalyze}
          disabled={isAnalyzing || isOptimizingAny}
          className="aurum-gold-btn px-7 py-3.5 rounded-xl text-sm font-bold whitespace-nowrap disabled:opacity-60"
        >
          {isAnalyzing ? t.analyzingBtn : t.submitBtn}
        </button>
      </div>
    </div>
  );
}
