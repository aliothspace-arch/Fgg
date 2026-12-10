import { useCallback, useEffect, useRef, useState } from 'react';
import type { TranslatorStageController } from '../three/translatorStage';
import {
  base64Pcm16ToFloat32,
  computePcmRms,
  float32ToPcm16Base64,
} from '../utils/audioWaveMath';
import { detectSpokenLanguage, type SpokenLanguage } from '../utils/languageDetect';

export type TranslatorStatus = 'idle' | 'connecting' | 'listening' | 'error';

export interface TranslatorCaptions {
  heardText: string;
  translatedText: string;
  sourceLang: SpokenLanguage | null;
  targetLang: SpokenLanguage | null;
}

function downsampleTo16k(input: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === 16000) return input;
  const ratio = sourceRate / 16000;
  const targetLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    const count = Math.max(1, end - start);
    for (let j = start; j < end; j++) {
      sum += input[j];
    }
    out[i] = sum / count;
  }
  return out;
}

export function useLiveTranslator(
  stageRef: React.RefObject<TranslatorStageController | null>,
) {
  const [status, setStatus] = useState<TranslatorStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeLang, setActiveLang] = useState<SpokenLanguage | null>(null);
  const [speakingLang, setSpeakingLang] = useState<SpokenLanguage | null>(null);
  const [isTranslatorSpeaking, setIsTranslatorSpeaking] = useState(false);
  const [captions, setCaptions] = useState<TranslatorCaptions>({
    heardText: '',
    translatedText: '',
    sourceLang: null,
    targetLang: null,
  });

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextStartTimeRef = useRef<number>(0);
  const meterTimerRef = useRef<number | null>(null);

  const isSpeakingRef = useRef(false);
  const echoCooldownUntilRef = useRef(0);
  const activeLangRef = useRef<SpokenLanguage | null>(null);
  const speakingLangRef = useRef<SpokenLanguage | null>(null);
  const turnStartRef = useRef(true);

  const stopOutputPlayback = useCallback(() => {
    for (const node of activeSourcesRef.current) {
      try {
        node.stop();
      } catch {
        // Ignore already stopped
      }
    }
    activeSourcesRef.current.clear();
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    }
    isSpeakingRef.current = false;
    setIsTranslatorSpeaking(false);
    stageRef.current?.setVisualState({
      isTranslatorSpeaking: false,
      outputEnergy: 0,
    });
  }, [stageRef]);

  const stopSession = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }

    stopOutputPlayback();

    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    if (inputCtxRef.current) {
      void inputCtxRef.current.close();
      inputCtxRef.current = null;
    }
    if (outputCtxRef.current) {
      void outputCtxRef.current.close();
      outputCtxRef.current = null;
    }
    outputAnalyserRef.current = null;

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }

    activeLangRef.current = null;
    speakingLangRef.current = null;
    setActiveLang(null);
    setStatus('idle');
    stageRef.current?.setVisualState({
      isActiveSession: false,
      activeLang: null,
      speakingLang: null,
      inputEnergy: 0,
      outputEnergy: 0,
      isTranslatorSpeaking: false,
    });
  }, [stageRef, stopOutputPlayback]);

  const startSession = useCallback(async () => {
    if (status === 'connecting' || status === 'listening') return;
    setErrorMessage(null);
    setStatus('connecting');
    setCaptions({
      heardText: '',
      translatedText: '',
      sourceLang: null,
      targetLang: null,
    });

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Tu navegador no admite acceso al micrófono.');
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      mediaStreamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      inputCtxRef.current = inputCtx;

      const outputCtx = new AudioContext({ sampleRate: 24000 });
      outputCtxRef.current = outputCtx;
      nextStartTimeRef.current = outputCtx.currentTime;

      const analyser = outputCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.connect(outputCtx.destination);
      outputAnalyserRef.current = analyser;

      const outputSampleBuf = new Float32Array(analyser.fftSize);
      meterTimerRef.current = window.setInterval(() => {
        if (!outputAnalyserRef.current) return;
        if (!isSpeakingRef.current) {
          stageRef.current?.setVisualState({ outputEnergy: 0 });
          return;
        }
        outputAnalyserRef.current.getFloatTimeDomainData(outputSampleBuf);
        const outRms = computePcmRms(outputSampleBuf, 0.004);
        stageRef.current?.setVisualState({
          outputEnergy: outRms,
          isTranslatorSpeaking: true,
          speakingLang: speakingLangRef.current,
        });
      }, 33);

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/live`);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type: string;
            message?: string;
            text?: string;
            fullText?: string;
            detectedLang?: SpokenLanguage | null;
            sourceLang?: SpokenLanguage | null;
            targetLang?: SpokenLanguage | null;
            audio?: string;
          };

          if (msg.type === 'ready') {
            setStatus('listening');
            stageRef.current?.setVisualState({ isActiveSession: true });
            return;
          }

          if (msg.type === 'error') {
            setErrorMessage(msg.message || 'Error en el servicio de traducción.');
            stopSession();
            setStatus('error');
            return;
          }

          if (msg.type === 'closed') {
            stopSession();
            return;
          }

          if (msg.type === 'interrupted') {
            stopOutputPlayback();
            return;
          }

          if (msg.type === 'inputTranscript' && msg.text) {
            const incomingChunk = msg.text;
            const full = msg.fullText ?? incomingChunk;
            const lang =
              msg.detectedLang ??
              detectSpokenLanguage(full, activeLangRef.current);

            if (lang) {
              activeLangRef.current = lang;
              setActiveLang(lang);
              stageRef.current?.setVisualState({ activeLang: lang });
            }

            setCaptions((prev) => {
              const resetPrev = turnStartRef.current;
              turnStartRef.current = false;
              return {
                heardText: msg.fullText ?? (resetPrev ? incomingChunk : prev.heardText + incomingChunk),
                translatedText: resetPrev ? '' : prev.translatedText,
                sourceLang: lang ?? prev.sourceLang,
                targetLang: lang ? (lang === 'es' ? 'en' : 'es') : prev.targetLang,
              };
            });
            return;
          }

          if (msg.type === 'outputTranscript' && msg.text) {
            const target =
              msg.targetLang ??
              detectSpokenLanguage(msg.text) ??
              (activeLangRef.current === 'es' ? 'en' : 'es');
            const source = msg.sourceLang ?? (target === 'es' ? 'en' : 'es');

            speakingLangRef.current = target;
            setSpeakingLang(target);
            if (!activeLangRef.current) {
              activeLangRef.current = source;
              setActiveLang(source);
            }
            stageRef.current?.setVisualState({
              activeLang: activeLangRef.current,
              speakingLang: target,
            });

            setCaptions((prev) => ({
              ...prev,
              sourceLang: prev.sourceLang ?? source,
              targetLang: target,
              translatedText: prev.translatedText + msg.text,
            }));
            return;
          }

          if (msg.type === 'audio' && msg.audio && outputCtxRef.current && outputAnalyserRef.current) {
            const ctx = outputCtxRef.current;
            if (ctx.state === 'suspended') {
              void ctx.resume();
            }
            const samples = base64Pcm16ToFloat32(msg.audio);
            if (samples.length === 0) return;

            const audioBuffer = ctx.createBuffer(1, samples.length, 24000);
            audioBuffer.getChannelData(0).set(samples);

            const bufSource = ctx.createBufferSource();
            bufSource.buffer = audioBuffer;
            bufSource.connect(outputAnalyserRef.current);

            const now = ctx.currentTime;
            const startAt = Math.max(now + 0.01, nextStartTimeRef.current);
            nextStartTimeRef.current = startAt + audioBuffer.duration;

            isSpeakingRef.current = true;
            setIsTranslatorSpeaking(true);
            if (msg.sourceLang && !speakingLangRef.current) {
              const target = msg.sourceLang === 'es' ? 'en' : 'es';
              speakingLangRef.current = target;
              setSpeakingLang(target);
            }
            stageRef.current?.setVisualState({
              isTranslatorSpeaking: true,
              speakingLang: speakingLangRef.current,
            });

            activeSourcesRef.current.add(bufSource);
            bufSource.onended = () => {
              activeSourcesRef.current.delete(bufSource);
              if (activeSourcesRef.current.size === 0) {
                isSpeakingRef.current = false;
                echoCooldownUntilRef.current = performance.now() + 260;
                speakingLangRef.current = null;
                setSpeakingLang(null);
                setIsTranslatorSpeaking(false);
                stageRef.current?.setVisualState({
                  isTranslatorSpeaking: false,
                  outputEnergy: 0,
                  speakingLang: null,
                });
              }
            };
            bufSource.start(startAt);
            return;
          }

          if (msg.type === 'turnComplete') {
            turnStartRef.current = true;
            activeLangRef.current = null;
            setActiveLang(null);
            stageRef.current?.setVisualState({ activeLang: null });
          }
        } catch {
          // Ignore invalid JSON frames
        }
      };

      ws.onerror = () => {
        setErrorMessage('No se pudo conectar con el servidor de traducción en vivo.');
        stopSession();
        setStatus('error');
      };

      const sourceNode = inputCtx.createMediaStreamSource(stream);
      sourceNodeRef.current = sourceNode;

      // Capture mic audio in 2048-sample frames (~128ms at 16kHz) for low latency
      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        const raw = e.inputBuffer.getChannelData(0);
        const pcm16k = downsampleTo16k(raw, inputCtx.sampleRate);
        const rms = computePcmRms(pcm16k, 0.01);

        // Echo-loop prevention: do not feed the translator's own loudspeaker output back to Gemini
        const inCooldown = performance.now() < echoCooldownUntilRef.current;
        const canTransmit = !isSpeakingRef.current && !inCooldown;

        stageRef.current?.setVisualState({
          inputEnergy: canTransmit ? rms : 0,
        });

        if (canTransmit && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ audio: float32ToPcm16Base64(pcm16k) }));
        }
      };

      sourceNode.connect(processor);
      processor.connect(inputCtx.destination);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Permiso de micrófono requerido para iniciar la traducción.';
      setErrorMessage(msg);
      stopSession();
      setStatus('error');
    }
  }, [stageRef, status, stopOutputPlayback, stopSession]);

  const toggleSession = useCallback(() => {
    if (status === 'listening' || status === 'connecting') {
      stopSession();
    } else {
      void startSession();
    }
  }, [startSession, status, stopSession]);

  useEffect(() => {
    return () => {
      stopSession();
    };
  }, [stopSession]);

  return {
    status,
    errorMessage,
    activeLang,
    speakingLang,
    isTranslatorSpeaking,
    captions,
    toggleSession,
    clearError: () => setErrorMessage(null),
  };
}
