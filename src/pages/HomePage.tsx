import { ArrowLeft, ArrowRight, Layers, ShieldCheck, TrendingUp } from 'lucide-react';
import type { AppPage, GoldMarketData, Language } from '../types.ts';
import { getT } from '../i18n/translations.ts';
import { GoldSphereHero3D } from '../components/GoldSphereHero3D.tsx';
import { LiveGoldWidget } from '../components/LiveGoldWidget.tsx';

interface HomePageProps {
  language: Language;
  market: GoldMarketData | null;
  marketLoading: boolean;
  onRefreshMarket: () => void;
  onNavigate: (page: AppPage) => void;
  defer3D?: boolean;
}

export function HomePage({
  language,
  market,
  marketLoading,
  onRefreshMarket,
  onNavigate,
  defer3D = false,
}: HomePageProps) {
  const t = getT(language);
  const ArrowIcon = language === 'fa' ? ArrowLeft : ArrowRight;

  return (
    <div className="space-y-6 sm:space-y-10">
      {/* Cinematic Hero with 3D Metallic Golden Sphere */}
      <section className="aurum-glass-strong rounded-2xl p-4 sm:p-7 lg:p-9 relative overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 sm:gap-6 lg:gap-8 items-start lg:items-center">
          <div className="lg:col-span-6 space-y-2.5 sm:space-y-4 z-10 order-last lg:order-first">
            <p className="aurum-fade-in text-xs font-medium tracking-wide text-[#D4AF37]">
              {t.hero.eyebrow}
            </p>
            <h1 className="aurum-fade-in aurum-fade-delay-1 text-3xl sm:text-5xl lg:text-6xl font-bold tracking-tight aurum-gold-gradient-text font-display-serif">
              {t.hero.title}
            </h1>
            <p className="aurum-fade-in aurum-fade-delay-2 text-lg sm:text-2xl font-semibold text-[#F5F2EB] leading-snug">
              {t.hero.slogan}
            </p>
            <p className="aurum-fade-in aurum-fade-delay-2 text-xs sm:text-sm font-medium text-[#F3E5AB]">
              {t.hero.secondarySlogan}
            </p>
            <p className="aurum-fade-in aurum-fade-delay-3 text-xs sm:text-base text-[#9A9891] leading-relaxed max-w-xl">
              {t.hero.description}
            </p>

            <div className="aurum-fade-in aurum-fade-delay-4 flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => onNavigate('analysis')}
                className="aurum-gold-btn inline-flex items-center gap-2 px-5 sm:px-6 py-2.5 sm:py-3 rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0"
              >
                <span>{t.hero.primaryCta}</span>
                <ArrowIcon className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('dashboard')}
                className="inline-flex items-center gap-2 px-5 sm:px-6 py-2.5 sm:py-3 rounded-xl text-xs sm:text-sm font-medium border border-[#D4AF37]/30 text-[#F3E5AB] hover:bg-[#D4AF37]/10 transition-colors whitespace-nowrap shrink-0"
              >
                <span>{t.hero.secondaryCta}</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-6 order-first lg:order-last -mt-1 sm:mt-0">
            <GoldSphereHero3D suspended={defer3D} />
          </div>
        </div>
      </section>

      {/* Live GoldAPI Reference Widget */}
      <div className="aurum-fade-in aurum-fade-delay-2">
        <LiveGoldWidget
          language={language}
          market={market}
          loading={marketLoading}
          onRefresh={onRefreshMarket}
        />
      </div>

      {/* Multi-Timeframe Methodology */}
      <section className="space-y-6">
        <div className="aurum-fade-in aurum-fade-delay-2 max-w-2xl space-y-2">
          <h2 className="text-2xl font-bold text-[#F5F2EB]">{t.hero.capabilitiesTitle}</h2>
          <p className="text-sm text-[#9A9891] leading-relaxed">{t.hero.capabilitiesSubtitle}</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          <article className="aurum-fade-in aurum-fade-delay-2 aurum-glass rounded-xl p-6 space-y-3">
            <div className="flex items-center justify-between text-xs text-[#D4AF37] font-mono-num">
              <span>01 · 1H</span>
              <TrendingUp className="w-4 h-4" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F2EB]">{t.hero.cap1Title}</h3>
            <p className="text-sm text-[#9A9891] leading-relaxed">{t.hero.cap1Desc}</p>
          </article>

          <article className="aurum-fade-in aurum-fade-delay-3 aurum-glass rounded-xl p-6 space-y-3">
            <div className="flex items-center justify-between text-xs text-[#D4AF37] font-mono-num">
              <span>02 · 15M</span>
              <Layers className="w-4 h-4" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F2EB]">{t.hero.cap2Title}</h3>
            <p className="text-sm text-[#9A9891] leading-relaxed">{t.hero.cap2Desc}</p>
          </article>

          <article className="aurum-fade-in aurum-fade-delay-4 aurum-glass rounded-xl p-6 space-y-3">
            <div className="flex items-center justify-between text-xs text-[#D4AF37] font-mono-num">
              <span>03 · 5M</span>
              <ShieldCheck className="w-4 h-4" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F2EB]">{t.hero.cap3Title}</h3>
            <p className="text-sm text-[#9A9891] leading-relaxed">{t.hero.cap3Desc}</p>
          </article>
        </div>
      </section>
    </div>
  );
}
