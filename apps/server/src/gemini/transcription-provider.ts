import {
  AudioTranscriptionConfigMode,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
  GEMINI_LIVE_SAMPLE_RATE,
  LIVE_SESSION_RENEWAL_MS,
  SUPPORTED_LANGUAGES,
  TRANSCRIPTION_SYSTEM_PROMPT,
  VAD_PREFIX_PADDING_MS,
  VAD_SILENCE_DURATION_MS,
  parseGeminiOffsetMs,
  sanitizeSubtitleText,
  type WordTiming,
} from '@cinemaflow/shared';
import { z } from 'zod';

export interface TranscriptEventPayload {
  text: string;
  isFinal: boolean;
  detectedLanguage?: string;
  speakerLabel?: string;
  startOffsetMs?: number;
  endOffsetMs?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface TranscriptionCallbacks {
  onReady: (info: { mode: 'live' | 'chunked'; model: string }) => void;
  onTranscript: (event: TranscriptEventPayload) => void;
  onError: (err: {
    code:
      | 'MISSING_API_KEY'
      | 'INVALID_API_KEY'
      | 'MODEL_UNAVAILABLE'
      | 'RATE_LIMITED'
      | 'QUOTA_EXHAUSTED'
      | 'NETWORK_ERROR'
      | 'SESSION_ERROR';
    message: string;
    recoverable: boolean;
  }) => void;
  onClosed: (reason: string) => void;
}

export interface TranscriptionStreamHandle {
  sendPcm16(pcm16: Buffer, isSilent: boolean): Promise<void>;
  sendAudioStreamEnd(): Promise<void>;
  updateLanguage(sourceLanguage: string): void;
  close(): Promise<void>;
}

export interface LookaheadSegmentResult {
  startOffsetMs: number;
  endOffsetMs: number;
  text: string;
  detectedLanguage?: string;
}

export interface PrerecordedWordResult {
  words: WordTiming[];
  text: string;
  model: string;
  estimatedTiming: boolean;
  inputTokens: number;
  outputTokens: number;
  processingMs: number;
}

export interface TranscriptionProvider {
  createStream(params: {
    sourceLanguage: string;
    preferLiveMode: boolean;
    callbacks: TranscriptionCallbacks;
  }): Promise<TranscriptionStreamHandle>;

  transcribePrerecordedAudio?(params: {
    pcm16: Buffer;
    sourceLanguage: string;
    durationMs: number;
    signal?: AbortSignal;
  }): Promise<PrerecordedWordResult>;

  transcribeLookaheadSegment?(params: {
    pcm16: Buffer;
    sourceLanguage: string;
    durationMs: number;
  }): Promise<{
    segments: LookaheadSegmentResult[];
    inputTokens: number;
    outputTokens: number;
  }>;
}

const LookaheadResponseSchema = z.object({
  segments: z
    .array(
      z.object({
        startMs: z.number().nonnegative(),
        endMs: z.number().nonnegative(),
        text: z.string(),
        language: z.string().optional(),
      })
    )
    .default([]),
});

export function classifyGeminiError(err: unknown): {
  code:
    | 'INVALID_API_KEY'
    | 'MODEL_UNAVAILABLE'
    | 'RATE_LIMITED'
    | 'QUOTA_EXHAUSTED'
    | 'NETWORK_ERROR'
    | 'SESSION_ERROR';
  message: string;
  recoverable: boolean;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('permission_denied')
  ) {
    return {
      code: 'INVALID_API_KEY',
      message: 'Your Google Gemini API key was rejected. Verify GEMINI_API_KEY in .env.',
      recoverable: false,
    };
  }

  if (lower.includes('quota') || lower.includes('billing') || lower.includes('resource_exhausted')) {
    return {
      code: 'QUOTA_EXHAUSTED',
      message: 'Gemini API quota or billing limit reached for this project.',
      recoverable: false,
    };
  }

  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests')) {
    return {
      code: 'RATE_LIMITED',
      message: 'Gemini API rate limit reached. Slowing down requests.',
      recoverable: true,
    };
  }

  if (
    lower.includes('not found') ||
    lower.includes('404') ||
    lower.includes('not supported') ||
    lower.includes('unsupported model') ||
    (lower.includes('model') && lower.includes('unavailable'))
  ) {
    return {
      code: 'MODEL_UNAVAILABLE',
      message: 'Configured Gemini transcription model is unavailable for this API key.',
      recoverable: false,
    };
  }

  if (
    lower.includes('enotfound') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('network') ||
    lower.includes('fetch failed')
  ) {
    return {
      code: 'NETWORK_ERROR',
      message: 'Network error communicating with Google Gemini API.',
      recoverable: true,
    };
  }

  return {
    code: 'SESSION_ERROR',
    message: 'Gemini transcription session encountered an unexpected error.',
    recoverable: true,
  };
}

function toBcp47List(sourceLanguage: string): string[] | undefined {
  if (!sourceLanguage || sourceLanguage === 'auto') return undefined;
  const match = SUPPORTED_LANGUAGES.find(
    (l) => l.code === sourceLanguage || l.bcp47.toLowerCase() === sourceLanguage.toLowerCase()
  );
  if (match && match.bcp47) return [match.bcp47];
  return [sourceLanguage];
}

function parseProtoDurationMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /^([0-9]+(?:\.[0-9]+)?)s$/i.exec(raw.trim());
  if (!match) return undefined;
  const secs = Number.parseFloat(match[1] ?? '');
  return Number.isFinite(secs) ? Math.round(secs * 1000) : undefined;
}

export function buildWavFromPcm16(pcmData: Buffer, sampleRate = GEMINI_LIVE_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

export class GeminiTranscriptionProvider implements TranscriptionProvider {
  private readonly apiKey: string;
  private readonly liveModel: string;
  private readonly prerecordedModel: string;
  private readonly fallbackModel: string;

  constructor(params: {
    apiKey: string;
    liveModel: string;
    prerecordedModel?: string;
    fallbackModel: string;
  }) {
    this.apiKey = params.apiKey;
    this.liveModel = params.liveModel;
    this.prerecordedModel = params.prerecordedModel ?? DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL;
    this.fallbackModel = params.fallbackModel;
  }

  public async createStream(params: {
    sourceLanguage: string;
    preferLiveMode: boolean;
    callbacks: TranscriptionCallbacks;
  }): Promise<TranscriptionStreamHandle> {
    if (!this.apiKey) {
      params.callbacks.onError({
        code: 'MISSING_API_KEY',
        message: 'GEMINI_API_KEY is not configured in the local server .env file.',
        recoverable: false,
      });
      throw new Error('Missing GEMINI_API_KEY');
    }

    if (params.preferLiveMode) {
      try {
        return await this.startLiveSession(params.sourceLanguage, params.callbacks);
      } catch (err) {
        const classified = classifyGeminiError(err);
        if (classified.code === 'INVALID_API_KEY' || classified.code === 'QUOTA_EXHAUSTED') {
          params.callbacks.onError(classified);
          throw err;
        }
        if (classified.code === 'MODEL_UNAVAILABLE') {
          return this.startChunkedSession(params.sourceLanguage, params.callbacks);
        }
        params.callbacks.onError(classified);
        throw err;
      }
    }

    return this.startChunkedSession(params.sourceLanguage, params.callbacks);
  }

  /**
   * Transcribes a bounded prerecorded audio segment via Gemini's Interactions API
   * (`gemini-3.5-transcribe`) returning genuine word-level timestamps and speaker labels.
   */
  public async transcribePrerecordedAudio(params: {
    pcm16: Buffer;
    sourceLanguage: string;
    durationMs: number;
    signal?: AbortSignal;
  }): Promise<PrerecordedWordResult> {
    const startWall = Date.now();
    if (!this.apiKey || params.pcm16.length === 0) {
      return {
        words: [],
        text: '',
        model: this.prerecordedModel,
        estimatedTiming: false,
        inputTokens: 0,
        outputTokens: 0,
        processingMs: 0,
      };
    }

    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });
    const wav = buildWavFromPcm16(params.pcm16, GEMINI_LIVE_SAMPLE_RATE);
    const languageCodes = toBcp47List(params.sourceLanguage);

    for (let attempt = 0; attempt < 2; attempt++) {
      if (params.signal?.aborted) {
        throw new Error('Aborted');
      }
      try {
        const interaction = await ai.interactions.create(
          {
            model: this.prerecordedModel,
            input: [
              {
                type: 'audio',
                data: wav.toString('base64'),
                mime_type: 'audio/wav',
              },
            ],
            generation_config: {
              transcription_config: {
                mode: {
                  type: 'verbatim',
                  diarization_mode: 'speaker',
                  timestamp_granularities: ['word'],
                },
                ...(languageCodes ? { language_codes: languageCodes } : {}),
              },
            },
          },
          params.signal ? { signal: params.signal } : undefined
        );

        const words: WordTiming[] = [];
        for (const step of interaction.steps ?? []) {
          if (!('content' in step) || !Array.isArray(step.content)) continue;
          for (const content of step.content) {
            if (!('annotations' in content) || !Array.isArray(content.annotations)) continue;
            for (const ann of content.annotations) {
              if (ann && 'type' in ann && ann.type === 'word_info' && ann.text) {
                const startMs = parseGeminiOffsetMs(ann.start_offset);
                const endMs = parseGeminiOffsetMs(ann.end_offset);
                if (startMs !== null && endMs !== null) {
                  const clean = sanitizeSubtitleText(ann.text);
                  if (clean) {
                    words.push({
                      text: clean,
                      startMs: Math.min(params.durationMs, startMs),
                      endMs: Math.min(params.durationMs, Math.max(startMs + 40, endMs)),
                      speaker: ann.speaker,
                    });
                  }
                }
              }
            }
          }
        }

        const fullText = sanitizeSubtitleText(interaction.output_text ?? '');
        const inputTokens =
          interaction.usage?.total_input_tokens ??
          Math.round((params.durationMs / 1000) * 25);
        const outputTokens =
          interaction.usage?.total_output_tokens ?? Math.max(1, Math.ceil(fullText.length / 4));

        return {
          words,
          text: fullText,
          model: interaction.model ?? this.prerecordedModel,
          estimatedTiming: words.length === 0 && fullText.length > 0,
          inputTokens,
          outputTokens,
          processingMs: Date.now() - startWall,
        };
      } catch (err) {
        const classified = classifyGeminiError(err);
        if (classified.code === 'MODEL_UNAVAILABLE') {
          break;
        }
        if (!classified.recoverable || attempt === 1) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }

    // Fallback to segment generateContent only if gemini-3.5-transcribe is unavailable for this key
    const fallback = await this.transcribeLookaheadSegment({
      pcm16: params.pcm16,
      sourceLanguage: params.sourceLanguage,
      durationMs: params.durationMs,
    });
    const fallbackWords: WordTiming[] = [];
    for (const seg of fallback.segments) {
      const tokens = seg.text.split(/\s+/).filter(Boolean);
      const span = Math.max(200, seg.endOffsetMs - seg.startOffsetMs);
      tokens.forEach((tok, idx) => {
        const wStart = Math.round(seg.startOffsetMs + (idx / Math.max(1, tokens.length)) * span);
        const wEnd = Math.round(seg.startOffsetMs + ((idx + 1) / Math.max(1, tokens.length)) * span);
        fallbackWords.push({ text: tok, startMs: wStart, endMs: Math.max(wStart + 40, wEnd) });
      });
    }
    return {
      words: fallbackWords,
      text: fallback.segments.map((s) => s.text).join(' '),
      model: this.fallbackModel,
      estimatedTiming: true,
      inputTokens: fallback.inputTokens,
      outputTokens: fallback.outputTokens,
      processingMs: Date.now() - startWall,
    };
  }

  public async transcribeLookaheadSegment(params: {
    pcm16: Buffer;
    sourceLanguage: string;
    durationMs: number;
  }): Promise<{
    segments: LookaheadSegmentResult[];
    inputTokens: number;
    outputTokens: number;
  }> {
    if (!this.apiKey || params.pcm16.length === 0) {
      return { segments: [], inputTokens: 0, outputTokens: 0 };
    }

    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const wav = buildWavFromPcm16(params.pcm16, GEMINI_LIVE_SAMPLE_RATE);
    const langHint =
      params.sourceLanguage && params.sourceLanguage !== 'auto'
        ? ` Spoken language hint: ${params.sourceLanguage}.`
        : '';

    const response = await ai.models.generateContent({
      model: this.fallbackModel,
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: wav.toString('base64'),
              },
            },
            {
              text: `${TRANSCRIPTION_SYSTEM_PROMPT}${langHint} Return JSON matching {"segments":[{"startMs":number,"endMs":number,"text":string,"language":string}]} where startMs and endMs are milliseconds within [0, ${Math.round(params.durationMs)}] for each short readable subtitle phrase. If there is no speech, return {"segments":[]}.`,
            },
          ],
        },
      ],
      config: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    });

    const rawText = response.text ?? '{}';
    let parsedJson: unknown = {};
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      parsedJson = {};
    }

    const parsed = LookaheadResponseSchema.safeParse(parsedJson);
    const segments: LookaheadSegmentResult[] = [];
    if (parsed.success) {
      for (const s of parsed.data.segments) {
        const clean = sanitizeSubtitleText(s.text);
        if (!clean) continue;
        segments.push({
          startOffsetMs: Math.max(0, Math.min(params.durationMs, Math.round(s.startMs))),
          endOffsetMs: Math.max(
            Math.round(s.startMs) + 400,
            Math.min(params.durationMs, Math.round(s.endMs))
          ),
          text: clean,
          detectedLanguage: s.language,
        });
      }
    }

    return {
      segments,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
    };
  }

  private async startLiveSession(
    initialLanguage: string,
    callbacks: TranscriptionCallbacks
  ): Promise<TranscriptionStreamHandle> {
    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });

    let closed = false;
    let sourceLanguage = initialLanguage;
    let session: Session | null = null;
    let setupComplete = false;
    let renewalTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let renewing = false;
    let resumptionHandle: string | undefined;
    let accumulatedFallbackBuffer = '';
    const pendingPreSetupFrames: Buffer[] = [];

    const connectInternal = async (): Promise<void> => {
      if (closed) return;
      const isDedicatedTranscribeModel = this.liveModel.includes('transcribe');
      const languageCodes = toBcp47List(sourceLanguage);

      setupComplete = false;
      let resolveSetup: (() => void) | null = null;
      const setupPromise = new Promise<void>((resolve) => {
        resolveSetup = resolve;
      });

      const newSession = await ai.live.connect({
        model: this.liveModel,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: {
            mode: AudioTranscriptionConfigMode.VERBATIM,
            ...(languageCodes ? { languageCodes } : {}),
          },
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              prefixPaddingMs: VAD_PREFIX_PADDING_MS,
              silenceDurationMs: VAD_SILENCE_DURATION_MS,
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
            },
          },
          contextWindowCompression: { slidingWindow: {} },
          ...(resumptionHandle ? { sessionResumption: { handle: resumptionHandle } } : {}),
          ...(!isDedicatedTranscribeModel
            ? { systemInstruction: TRANSCRIPTION_SYSTEM_PROMPT }
            : {}),
        },
        callbacks: {
          onopen: () => {
            // Wait for setupComplete before declaring ready and streaming audio
          },
          onmessage: (msg: LiveServerMessage) => {
            if (closed) return;

            if (msg.setupComplete && !setupComplete) {
              setupComplete = true;
              reconnectAttempts = 0;
              resolveSetup?.();
              callbacks.onReady({ mode: 'live', model: this.liveModel });
              // Flush any small pre-setup frames captured during handshake
              while (pendingPreSetupFrames.length > 0 && session) {
                const buf = pendingPreSetupFrames.shift();
                if (buf) {
                  session.sendRealtimeInput({
                    audio: {
                      data: buf.toString('base64'),
                      mimeType: `audio/pcm;rate=${GEMINI_LIVE_SAMPLE_RATE}`,
                    },
                  });
                }
              }
            }

            if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
              resumptionHandle = msg.sessionResumptionUpdate.newHandle;
            }

            if (msg.goAway) {
              void renewSession();
            }

            const inputTokens = msg.usageMetadata?.promptTokenCount;
            const outputTokens = msg.usageMetadata?.responseTokenCount;
            const sc = msg.serverContent;
            if (!sc) return;

            // 1. Low-latency provisional hypothesis emitted while actor is still speaking
            if (sc.interimInputTranscription?.text) {
              const cleanInterim = sanitizeSubtitleText(sc.interimInputTranscription.text);
              if (cleanInterim) {
                callbacks.onTranscript({
                  text: cleanInterim,
                  isFinal: false,
                  detectedLanguage: sc.interimInputTranscription.languageCode,
                  speakerLabel: sc.interimInputTranscription.speakerLabel,
                  inputTokens,
                  outputTokens,
                });
              }
            }

            // 2. Finalized VERBATIM utterance emitted at speech endpoint
            if (sc.inputTranscription?.text) {
              const cleanFinal = sanitizeSubtitleText(sc.inputTranscription.text);
              if (cleanFinal) {
                accumulatedFallbackBuffer = '';
                callbacks.onTranscript({
                  text: cleanFinal,
                  isFinal: true,
                  detectedLanguage: sc.inputTranscription.languageCode,
                  speakerLabel: sc.inputTranscription.speakerLabel,
                  startOffsetMs: parseProtoDurationMs(sc.inputTranscription.startOffset),
                  endOffsetMs: parseProtoDurationMs(sc.inputTranscription.endOffset),
                  inputTokens,
                  outputTokens,
                });
                return;
              }
            }

            // 3. Fallback if a general Live model outputs text via modelTurn
            if (msg.text) {
              const clean = sanitizeSubtitleText(msg.text);
              if (clean) {
                accumulatedFallbackBuffer = accumulatedFallbackBuffer
                  ? `${accumulatedFallbackBuffer} ${clean}`
                  : clean;
                callbacks.onTranscript({
                  text: accumulatedFallbackBuffer,
                  isFinal: Boolean(sc.turnComplete),
                  inputTokens,
                  outputTokens,
                });
                if (sc.turnComplete) {
                  accumulatedFallbackBuffer = '';
                }
              }
            } else if (sc.turnComplete && accumulatedFallbackBuffer) {
              callbacks.onTranscript({
                text: accumulatedFallbackBuffer,
                isFinal: true,
                inputTokens,
                outputTokens,
              });
              accumulatedFallbackBuffer = '';
            }
          },
          onerror: (ev) => {
            if (closed) return;
            const classified = classifyGeminiError(ev?.message ?? 'Live session error');
            callbacks.onError(classified);
          },
          onclose: (ev) => {
            if (closed || session !== newSession) return;
            if (ev?.reason && /not found|unsupported|permission|invalid api key/i.test(ev.reason)) {
              callbacks.onError(classifyGeminiError(ev.reason));
              return;
            }

            callbacks.onClosed(ev?.reason || 'Live session closed');
            if (renewing || reconnectAttempts >= 5) {
              if (reconnectAttempts >= 5) {
                callbacks.onError({
                  code: 'NETWORK_ERROR',
                  message: 'Gemini Live session disconnected repeatedly.',
                  recoverable: true,
                });
              }
              return;
            }

            // If a resumption handle triggered a close right away, drop it before retrying
            if (!setupComplete) {
              resumptionHandle = undefined;
            }
            reconnectAttempts += 1;
            const delayMs = Math.min(5000, 400 * Math.pow(2, reconnectAttempts - 1));
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              void renewSession();
            }, delayMs);
          },
        },
      });

      const oldSession = session;
      session = newSession;
      if (oldSession) {
        try {
          oldSession.close();
        } catch {
          // ignore
        }
      }

      // Wait briefly for setupComplete (max 4s) so callers never send audio before setup
      await Promise.race([
        setupPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);

      if (!setupComplete && !closed) {
        setupComplete = true;
        callbacks.onReady({ mode: 'live', model: this.liveModel });
      }

      if (renewalTimer) clearTimeout(renewalTimer);
      renewalTimer = setTimeout(() => {
        void renewSession();
      }, LIVE_SESSION_RENEWAL_MS);
    };

    const renewSession = async () => {
      if (closed || renewing) return;
      renewing = true;
      try {
        await connectInternal();
      } catch (err) {
        callbacks.onError(classifyGeminiError(err));
      } finally {
        renewing = false;
      }
    };

    await connectInternal();

    return {
      sendPcm16: async (pcm16: Buffer) => {
        if (closed || !session) return;
        if (!setupComplete) {
          if (pendingPreSetupFrames.length < 15) {
            pendingPreSetupFrames.push(pcm16);
          }
          return;
        }
        session.sendRealtimeInput({
          audio: {
            data: pcm16.toString('base64'),
            mimeType: `audio/pcm;rate=${GEMINI_LIVE_SAMPLE_RATE}`,
          },
        });
      },
      sendAudioStreamEnd: async () => {
        if (closed || !session || !setupComplete) return;
        session.sendRealtimeInput({ audioStreamEnd: true });
      },
      updateLanguage: (nextLang: string) => {
        if (nextLang !== sourceLanguage) {
          sourceLanguage = nextLang;
          void renewSession();
        }
      },
      close: async () => {
        closed = true;
        pendingPreSetupFrames.length = 0;
        if (renewalTimer) {
          clearTimeout(renewalTimer);
          renewalTimer = null;
        }
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (session) {
          try {
            session.sendRealtimeInput({ audioStreamEnd: true });
          } catch {
            // ignore
          }
          try {
            session.close();
          } catch {
            // ignore
          }
          session = null;
        }
      },
    };
  }

  private async startChunkedSession(
    initialLanguage: string,
    callbacks: TranscriptionCallbacks
  ): Promise<TranscriptionStreamHandle> {
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    let closed = false;
    let sourceLanguage = initialLanguage;
    let bufferedChunks: Buffer[] = [];
    let bufferedBytes = 0;
    let nonSilentChunks = 0;
    let processing = false;

    const CHUNK_TARGET_BYTES = GEMINI_LIVE_SAMPLE_RATE * 2 * 2; // 2s chunk on silence boundary
    const MAX_CHUNK_BYTES = GEMINI_LIVE_SAMPLE_RATE * 2 * 4;

    callbacks.onReady({ mode: 'chunked', model: this.fallbackModel });

    const flushChunk = async () => {
      if (closed || processing || bufferedBytes === 0) return;
      if (nonSilentChunks === 0) {
        bufferedChunks = [];
        bufferedBytes = 0;
        return;
      }

      processing = true;
      const pcm = Buffer.concat(bufferedChunks);
      bufferedChunks = [];
      bufferedBytes = 0;
      nonSilentChunks = 0;

      try {
        const wav = buildWavFromPcm16(pcm, GEMINI_LIVE_SAMPLE_RATE);
        const langHint =
          sourceLanguage && sourceLanguage !== 'auto'
            ? ` Spoken language hint: ${sourceLanguage}.`
            : '';
        const response = await ai.models.generateContent({
          model: this.fallbackModel,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/wav',
                    data: wav.toString('base64'),
                  },
                },
                {
                  text: `Transcribe the spoken dialogue in this audio clip accurately.${langHint} Return only the spoken dialogue text, or an empty string if there is only music/silence.`,
                },
              ],
            },
          ],
          config: {
            systemInstruction: TRANSCRIPTION_SYSTEM_PROMPT,
            temperature: 0.1,
          },
        });

        if (closed) return;
        const clean = sanitizeSubtitleText(response.text ?? '');
        if (clean && !/^(\[music\]|\[silence\]|none|n\/a)$/i.test(clean)) {
          callbacks.onTranscript({
            text: clean,
            isFinal: true,
            inputTokens: response.usageMetadata?.promptTokenCount,
            outputTokens: response.usageMetadata?.candidatesTokenCount,
          });
        }
      } catch (err) {
        if (!closed) {
          callbacks.onError(classifyGeminiError(err));
        }
      } finally {
        processing = false;
      }
    };

    return {
      sendPcm16: async (pcm16: Buffer, isSilent: boolean) => {
        if (closed) return;
        bufferedChunks.push(pcm16);
        bufferedBytes += pcm16.length;
        if (!isSilent) nonSilentChunks += 1;

        if (bufferedBytes >= MAX_CHUNK_BYTES || (bufferedBytes >= CHUNK_TARGET_BYTES && isSilent)) {
          void flushChunk();
        }
      },
      sendAudioStreamEnd: async () => {
        void flushChunk();
      },
      updateLanguage: (nextLang: string) => {
        sourceLanguage = nextLang;
      },
      close: async () => {
        closed = true;
        bufferedChunks = [];
        bufferedBytes = 0;
      },
    };
  }
}
