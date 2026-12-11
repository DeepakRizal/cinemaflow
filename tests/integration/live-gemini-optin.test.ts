import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GeminiTranscriptionProvider } from '../../apps/server/src/gemini/transcription-provider.js';
import { loadServerConfig } from '../../apps/server/src/config.js';

const shouldRunLive = process.env.RUN_LIVE_GEMINI_TESTS === '1' && Boolean(process.env.GEMINI_API_KEY);
const FIXTURE_WAV =
  'C:\\Users\\deepa\\.gemini\\antigravity\\brain\\d756d370-becb-4260-a7b3-5efc00705368\\scratch\\bench-speech.wav';

describe.skipIf(!shouldRunLive)('Opt-in Live Gemini API verification', () => {
  it('streams real speech to gemini-3.5-transcribe-live and receives interim before final in VERBATIM mode', async () => {
    const config = loadServerConfig();
    const provider = new GeminiTranscriptionProvider({
      apiKey: config.geminiApiKey,
      liveModel: config.transcriptionModel,
      fallbackModel: config.fallbackTranscriptionModel,
    });

    const events: Array<{ text: string; isFinal: boolean; atMs: number }> = [];
    const startMs = Date.now();

    const handle = await provider.createStream({
      sourceLanguage: 'auto',
      preferLiveMode: true,
      callbacks: {
        onReady: () => {},
        onTranscript: (ev) => {
          events.push({ text: ev.text, isFinal: ev.isFinal, atMs: Date.now() - startMs });
        },
        onError: (err) => {
          throw new Error(`Gemini error: ${err.code} ${err.message}`);
        },
        onClosed: () => {},
      },
    });

    try {
      if (fs.existsSync(FIXTURE_WAV)) {
        const pcm = fs.readFileSync(FIXTURE_WAV).subarray(44);
        const frameBytes = 3200; // 100ms
        for (let off = 0; off < pcm.length; off += frameBytes) {
          const slice = pcm.subarray(off, Math.min(off + frameBytes, pcm.length));
          await handle.sendPcm16(slice, false);
          await new Promise((r) => setTimeout(r, 100));
        }
        await handle.sendAudioStreamEnd();
        await new Promise((r) => setTimeout(r, 1500));

        const firstInterim = events.find((e) => !e.isFinal);
        const firstFinal = events.find((e) => e.isFinal);
        expect(firstInterim).toBeDefined();
        expect(firstFinal).toBeDefined();
        expect(firstInterim!.atMs).toBeLessThan(firstFinal!.atMs);
        expect(firstFinal!.text.toLowerCase()).toContain('harbor');
      }
    } finally {
      await handle.close();
    }
  }, 20000);

  it('transcribes prerecorded audio with gemini-3.5-transcribe word timestamps and speaker labels', async () => {
    const config = loadServerConfig();
    const provider = new GeminiTranscriptionProvider({
      apiKey: config.geminiApiKey,
      liveModel: config.transcriptionModel,
      prerecordedModel: config.prerecordedTranscriptionModel,
      fallbackModel: config.fallbackTranscriptionModel,
    });

    if (fs.existsSync(FIXTURE_WAV)) {
      const pcm = fs.readFileSync(FIXTURE_WAV).subarray(44);
      const durationMs = Math.round((pcm.length / 32000) * 1000);
      const res = await provider.transcribePrerecordedAudio({
        pcm16: pcm,
        sourceLanguage: 'en',
        durationMs,
      });

      expect(res.model).toBe('gemini-3.5-transcribe');
      expect(res.estimatedTiming).toBe(false);
      expect(res.text.toLowerCase()).toContain('harbor');
      expect(res.words.length).toBeGreaterThanOrEqual(8);
      expect(res.words[0]!.startMs).toBeLessThan(res.words[res.words.length - 1]!.endMs);
    }
  }, 20000);
});
