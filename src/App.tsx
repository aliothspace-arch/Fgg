import { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, Mic, MicOff, AlertCircle } from 'lucide-react';
import {
  mountTranslatorStage,
  type TranslatorStageController,
} from './three/translatorStage';
import { useLiveTranslator } from './hooks/useLiveTranslator';

export default function App() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasMountRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<TranslatorStageController | null>(null);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [webglLost, setWebglLost] = useState(false);

  const {
    status,
    errorMessage,
    activeLang,
    speakingLang,
    isTranslatorSpeaking,
    captions,
    toggleSession,
    clearError,
  } = useLiveTranslator(stageRef);

  const esHighlighted = activeLang === 'es' || (isTranslatorSpeaking && speakingLang === 'es');
  const enHighlighted = activeLang === 'en' || (isTranslatorSpeaking && speakingLang === 'en');

  // Mount Three.js 3D Translator + Lateral Soundwaves once
  useEffect(() => {
    const container = canvasMountRef.current;
    if (!container) return;

    const controller = mountTranslatorStage(container, setWebglLost);
    stageRef.current = controller;

    return () => {
      controller.dispose();
      stageRef.current = null;
    };
  }, []);

  // Sync native fullscreen state when user presses Esc
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        setIsFullscreen(false);
      } else {
        const target = rootRef.current ?? document.documentElement;
        if (target.requestFullscreen) {
          await target.requestFullscreen();
          setIsFullscreen(true);
        } else {
          setIsFullscreen((prev) => !prev);
        }
      }
    } catch {
      // Graceful fallback when running inside a restricted iframe
      setIsFullscreen((prev) => !prev);
    }
  }, []);

  const isListening = status === 'listening';
  const isConnecting = status === 'connecting';

  const statusLabel = isConnecting
    ? 'Conectando…'
    : isListening
      ? isTranslatorSpeaking
        ? 'Traduciendo'
        : 'Escuchando'
      : 'Iniciar traducción';

  return (
    <main
      ref={rootRef}
      data-status={status}
      data-active-lang={activeLang ?? 'none'}
      className="relative w-screen h-screen overflow-hidden bg-[#070a12] text-slate-100 select-none"
    >
      {/* Full-bleed Three.js 3D Stage (unobstructed center) */}
      <div
        ref={canvasMountRef}
        data-testid="translator-stage"
        className="absolute inset-0 w-full h-full"
      />

      {webglLost && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#070a12]/95 px-6 text-center">
          <p className="text-sm text-slate-300">
            El contexto gráfico 3D se está recuperando. Recarga la página si persiste.
          </p>
        </div>
      )}

      {/* Top Overlay: Minimal Title Left + Fullscreen Button Right (Zero Selectors) */}
      <header className="pointer-events-none absolute top-0 left-0 right-0 z-10 flex items-center justify-between gap-8 px-6 py-5 sm:px-8">
        <div className="flex items-baseline gap-3">
          <h1 className="font-display text-lg sm:text-xl font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
            Intérprete Kui
          </h1>
          <span className="hidden sm:inline text-xs font-medium text-slate-400 whitespace-nowrap shrink-0">
            Español · English
          </span>
        </div>

        <button
          type="button"
          onClick={handleToggleFullscreen}
          aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
          aria-pressed={isFullscreen}
          className="pointer-events-auto inline-flex items-center gap-2 rounded-xl border border-slate-700/80 bg-[#0d1322]/90 px-4 py-2.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:bg-[#151e34] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 min-h-[40px] whitespace-nowrap shrink-0 cursor-pointer"
        >
          {isFullscreen ? (
            <>
              <Minimize2 className="h-4 w-4 text-sky-300" aria-hidden="true" />
              <span>Salir</span>
            </>
          ) : (
            <>
              <Maximize2 className="h-4 w-4 text-sky-300" aria-hidden="true" />
              <span>Pantalla completa</span>
            </>
          )}
        </button>
      </header>

      {/* Lateral Acoustic Wave Channel Labels (Left = Español, Right = English) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-20 [@media(min-height:560px)]:bottom-28 z-10 flex items-center justify-between px-6 sm:px-14 md:px-20"
      >
        <div className="flex flex-col items-start gap-0.5">
          <span
            className={`font-display text-sm sm:text-base font-medium tracking-wide transition-colors duration-200 ${
              esHighlighted ? 'text-amber-300' : 'text-slate-200'
            }`}
          >
            Español
          </span>
          <span className="text-xs text-slate-300/80">
            {esHighlighted
              ? isTranslatorSpeaking && speakingLang === 'es'
                ? 'Traduciendo'
                : 'Hablando'
              : 'Canal izquierdo'}
          </span>
        </div>

        <div className="flex flex-col items-end gap-0.5 text-right">
          <span
            className={`font-display text-sm sm:text-base font-medium tracking-wide transition-colors duration-200 ${
              enHighlighted ? 'text-sky-300' : 'text-slate-200'
            }`}
          >
            English
          </span>
          <span className="text-xs text-slate-300/80">
            {enHighlighted
              ? isTranslatorSpeaking && speakingLang === 'en'
                ? 'Translating'
                : 'Speaking'
              : 'Right channel'}
          </span>
        </div>
      </div>

      {/* Live Bilingual Transcript Ribbon (only visible during active speech/translation) */}
      {(captions.heardText || captions.translatedText) && (
        <section
          aria-live="polite"
          className="pointer-events-none absolute bottom-20 [@media(min-height:560px)]:bottom-24 left-1/2 z-10 w-[min(640px,88vw)] -translate-x-1/2 rounded-2xl border border-slate-800/90 bg-[#0b101d]/92 px-5 py-3 text-center"
        >
          {captions.heardText && (
            <p className="text-xs text-slate-400 truncate">
              {captions.heardText}
            </p>
          )}
          {captions.translatedText && (
            <p className="mt-1 text-sm sm:text-base font-medium text-slate-100 leading-snug">
              {captions.translatedText}
            </p>
          )}
        </section>
      )}

      {/* Error Banner (Microphone / API Key) */}
      {errorMessage && (
        <div
          role="alert"
          className="absolute bottom-20 [@media(min-height:560px)]:bottom-24 left-1/2 z-20 flex w-[min(520px,90vw)] -translate-x-1/2 items-center justify-between gap-4 rounded-xl border border-rose-500/40 bg-[#1a0f16]/95 px-4 py-3 text-xs text-rose-200"
        >
          <div className="flex items-center gap-2.5">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            className="rounded-lg px-2.5 py-1 text-xs font-medium text-rose-200 hover:bg-rose-500/20 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      )}

      {/* Single Primary Bottom Control Dock (Zero Selectors) */}
      <footer className="pointer-events-none absolute bottom-3 [@media(min-height:560px)]:bottom-6 left-1/2 z-10 -translate-x-1/2">
        <button
          type="button"
          onClick={toggleSession}
          disabled={isConnecting}
          aria-label={isListening ? 'Detener traducción' : 'Iniciar traducción'}
          aria-pressed={isListening}
          className={`pointer-events-auto inline-flex items-center gap-3 rounded-2xl border px-6 py-2.5 [@media(min-height:560px)]:px-7 [@media(min-height:560px)]:py-3.5 text-sm font-semibold tracking-tight transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 min-h-[44px] [@media(min-height:560px)]:min-h-[48px] whitespace-nowrap cursor-pointer ${
            isListening
              ? 'border-sky-400/70 bg-[#0e2238]/95 text-sky-100 hover:bg-[#132d4a]'
              : 'border-slate-700/90 bg-[#0f172a]/95 text-slate-100 hover:border-slate-500 hover:bg-[#17233d]'
          } disabled:opacity-60 disabled:cursor-wait`}
        >
          {isListening ? (
            <MicOff className="h-4 w-4 text-sky-300" aria-hidden="true" />
          ) : (
            <Mic className="h-4 w-4 text-amber-300" aria-hidden="true" />
          )}
          <span>{statusLabel}</span>
        </button>
      </footer>
    </main>
  );
}
