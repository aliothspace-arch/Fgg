import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
  Type,
} from '@google/genai';
import { detectSpokenLanguage, type SpokenLanguage } from './src/utils/languageDetect.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const FEMALE_VOICE_NAME = 'Kore';

const INTERPRETER_SYSTEM_INSTRUCTION = [
  'You are a strict, real-time simultaneous bilingual voice interpreter between Spanish and English.',
  'ABSOLUTE RULES:',
  '1. NEVER answer questions, NEVER hold a conversation, NEVER greet, NEVER explain, and NEVER add commentary or prefixes.',
  '2. Your sole task is to translate what you hear verbatim and naturally:',
  '   - If the speaker speaks Spanish, output ONLY the natural English translation.',
  '   - If the speaker speaks English, output ONLY the natural Spanish translation.',
  '3. If the speaker asks a question (for example "How are you?" or "¿Qué hora es?"), translate the question itself ("¿Cómo estás?" or "What time is it?")—NEVER answer it.',
  '4. If you only hear noise, breathing, or silence, produce no output.',
].join('\n');

function createClients() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const headers = { 'User-Agent': 'aistudio-build' };

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers },
  });

  const liveAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers },
  });

  const ttsAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers },
  });

  return { ai, liveAi, ttsAi };
}

const clients = createClients();

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      aiConfigured: Boolean(process.env.GEMINI_API_KEY),
      voice: FEMALE_VOICE_NAME,
    });
  });

  app.get('/models/avatar.glb', (_req, res) => {
    const modelPath = path.resolve(__dirname, 'cute character 3d model.glb');
    res.type('model/gltf-binary');
    res.sendFile(modelPath);
  });

  // Fallback unary audio/text translation + single female voice synthesis endpoint
  app.post('/api/translate-utterance', async (req, res) => {
    if (!clients) {
      res.status(500).json({
        error: 'No se encontró GEMINI_API_KEY. Configura la clave en Settings > Secrets.',
      });
      return;
    }

    try {
      const { audioBase64, mimeType, text } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        text?: string;
      };

      let sourceText = (text ?? '').trim();

      if (!sourceText && audioBase64) {
        const transcriptRes = await clients.ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'audio/webm',
                  data: audioBase64,
                },
              },
              {
                text: 'Transcribe verbatim only the spoken Spanish or English words. Output nothing else. If silence or noise, return empty.',
              },
            ],
          },
        });
        sourceText = (transcriptRes.text ?? '').trim();
      }

      if (!sourceText) {
        res.json({ sourceText: '', translatedText: '', sourceLang: null, audioBase64: null });
        return;
      }

      const translationRes = await clients.ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: sourceText,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: INTERPRETER_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              sourceLang: {
                type: Type.STRING,
                description: 'Detected spoken language code: "es" or "en".',
              },
              translation: {
                type: Type.STRING,
                description: 'Verbatim natural translation into the opposite language.',
              },
            },
            required: ['sourceLang', 'translation'],
          },
        },
      });

      const parsed = JSON.parse((translationRes.text ?? '{}').trim()) as {
        sourceLang?: string;
        translation?: string;
      };

      const detectedLang: SpokenLanguage =
        parsed.sourceLang === 'es' || parsed.sourceLang === 'en'
          ? parsed.sourceLang
          : detectSpokenLanguage(sourceText) ?? 'es';
      const translatedText = (parsed.translation ?? '').trim();

      if (!translatedText) {
        res.json({ sourceText, translatedText: '', sourceLang: detectedLang, audioBase64: null });
        return;
      }

      const ttsRes = await clients.ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: translatedText,
                speechMetadata: {
                  style: 'Clear, warm, natural bilingual interpreter',
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: FEMALE_VOICE_NAME },
            },
          },
        },
      });

      const wavBase64 =
        ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data ?? null;

      res.json({
        sourceText,
        translatedText,
        sourceLang: detectedLang,
        targetLang: detectedLang === 'es' ? 'en' : 'es',
        audioBase64: wavBase64,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Translation failed';
      res.status(500).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const urlPath = request.url?.split('?')[0];
    if (urlPath === '/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', async (clientWs: WebSocket) => {
    if (!clients) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: 'Falta GEMINI_API_KEY en Settings > Secrets para iniciar la traducción en vivo.',
        }),
      );
      clientWs.close();
      return;
    }

    let liveSession: Awaited<ReturnType<typeof clients.liveAi.live.connect>> | null = null;
    let isClosed = false;
    let activeTurnInputLang: SpokenLanguage | null = null;
    let accumulatedInputText = '';

    const safeSend = (payload: Record<string, unknown>) => {
      if (!isClosed && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    try {
      liveSession = await clients.liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: FEMALE_VOICE_NAME },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: INTERPRETER_SYSTEM_INSTRUCTION,
        },
        callbacks: {
          onopen: () => {
            safeSend({ type: 'ready' });
          },
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (!content) return;

            if (content.inputTranscription?.text) {
              accumulatedInputText += content.inputTranscription.text;
              const detected = detectSpokenLanguage(
                accumulatedInputText,
                activeTurnInputLang,
              );
              if (detected) activeTurnInputLang = detected;
              safeSend({
                type: 'inputTranscript',
                text: content.inputTranscription.text,
                fullText: accumulatedInputText.trim(),
                detectedLang: activeTurnInputLang,
              });
            }

            if (content.outputTranscription?.text) {
              const outLang = detectSpokenLanguage(content.outputTranscription.text);
              const inferredSource: SpokenLanguage | null =
                activeTurnInputLang ??
                (outLang ? (outLang === 'es' ? 'en' : 'es') : null);
              safeSend({
                type: 'outputTranscript',
                text: content.outputTranscription.text,
                sourceLang: inferredSource,
                targetLang: outLang ?? (inferredSource === 'es' ? 'en' : 'es'),
              });
            }

            for (const part of content.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                safeSend({
                  type: 'audio',
                  audio: part.inlineData.data,
                  sourceLang: activeTurnInputLang,
                });
              }
            }

            if (content.interrupted) {
              safeSend({ type: 'interrupted' });
            }

            if (content.turnComplete) {
              safeSend({ type: 'turnComplete' });
              accumulatedInputText = '';
              activeTurnInputLang = null;
            }
          },
          onerror: (event: ErrorEvent) => {
            safeSend({
              type: 'error',
              message: event?.message || 'Error de conexión con Gemini Live.',
            });
          },
          onclose: () => {
            if (!isClosed) {
              safeSend({ type: 'closed' });
            }
          },
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo conectar al servicio de voz.';
      safeSend({ type: 'error', message: msg });
      clientWs.close();
      return;
    }

    clientWs.on('message', (raw) => {
      if (isClosed || !liveSession) return;
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; audio?: string };
        if (msg.audio) {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.audio,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    clientWs.on('close', () => {
      isClosed = true;
      try {
        liveSession?.close();
      } catch {
        // Already closed
      }
      liveSession = null;
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
