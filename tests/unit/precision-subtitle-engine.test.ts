import { describe, expect, it } from 'vitest';
import {
  SubtitleSyncEngine,
  buildMediaIdentityKey,
  buildNetflixTimedCues,
  mergeCoveredRanges,
  mergeOverlappingWords,
  parseGeminiOffsetMs,
  type SubtitleCue,
  type WordTiming,
} from '@cinemaflow/shared';
import { buildCinemaFlowServer } from '../../apps/server/src/server.js';
import { loadServerConfig } from '../../apps/server/src/config.js';
import type { TranscriptionProvider } from '../../apps/server/src/gemini/transcription-provider.js';

describe('Precision Netflix Cue Builder & Media Sync Engine', () => {
  it('parses Gemini proto offsets and builds non-overlapping Netflix-compliant speaker-aware cues', () => {
    expect(parseGeminiOffsetMs('0.100s')).toBe(100);
    expect(parseGeminiOffsetMs('2s')).toBe(2000);
    expect(parseGeminiOffsetMs('invalid')).toBeNull();

    const words: WordTiming[] = [
      { text: 'We', startMs: 1600, endMs: 1700, speaker: 'spk:0' },
      { text: 'have', startMs: 1700, endMs: 1900, speaker: 'spk:0' },
      { text: 'to', startMs: 1900, endMs: 2000, speaker: 'spk:0' },
      { text: 'leave', startMs: 2000, endMs: 2300, speaker: 'spk:0' },
      { text: 'tonight.', startMs: 2300, endMs: 2700, speaker: 'spk:0' },
      // Speaker change shortly afterward
      { text: 'Wait!', startMs: 2950, endMs: 3150, speaker: 'spk:1' },
      // Longer sentence exceeding 1 line that must wrap cleanly <= 2 lines
      { text: 'If', startMs: 5000, endMs: 5150, speaker: 'spk:1' },
      { text: 'nobody', startMs: 5150, endMs: 5450, speaker: 'spk:1' },
      { text: 'answers', startMs: 5450, endMs: 5800, speaker: 'spk:1' },
      { text: 'the', startMs: 5800, endMs: 5900, speaker: 'spk:1' },
      { text: 'door', startMs: 5900, endMs: 6200, speaker: 'spk:1' },
      { text: 'before', startMs: 6200, endMs: 6500, speaker: 'spk:1' },
      { text: 'midnight,', startMs: 6500, endMs: 6900, speaker: 'spk:1' },
      { text: 'call', startMs: 7100, endMs: 7300, speaker: 'spk:1' },
      { text: 'me', startMs: 7300, endMs: 7450, speaker: 'spk:1' },
      { text: 'immediately.', startMs: 7450, endMs: 8000, speaker: 'spk:1' },
    ];

    const cues = buildNetflixTimedCues({
      words,
      mediaKey: 'movie-A',
      audioTrackId: 'en:0',
      mediaDurationMs: 12000,
      language: 'en',
      source: 'gemini_transcribe',
    });

    expect(cues.length).toBeGreaterThanOrEqual(3);
    expect(cues[0]!.text).toBe('We have to leave tonight.');
    expect(cues[0]!.speaker).toBe('spk:0');
    expect(cues[0]!.startMs).toBe(1600);

    // Speaker 1 "Wait!" respects min exposure (~833ms) without overlapping previous or next cue
    expect(cues[1]!.text).toBe('Wait!');
    expect(cues[1]!.speaker).toBe('spk:1');
    expect(cues[1]!.endMs - cues[1]!.startMs).toBeGreaterThanOrEqual(833);
    expect(cues[1]!.startMs - cues[0]!.endMs).toBeGreaterThanOrEqual(80);
    expect(cues[2]!.startMs - cues[1]!.endMs).toBeGreaterThanOrEqual(80);

    for (const cue of cues) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      expect(cue.endMs - cue.startMs).toBeLessThanOrEqual(7000);
      expect(cue.endMs).toBeLessThanOrEqual(12000);
    }
  });

  it('deduplicates repeated words across overlapping chunk boundaries seamlessly', () => {
    const chunk1Words: WordTiming[] = [
      { text: 'The', startMs: 28000, endMs: 28200 },
      { text: 'train', startMs: 28200, endMs: 28600 },
      { text: 'leaves', startMs: 28600, endMs: 29100 },
      { text: 'at', startMs: 29100, endMs: 29300 },
    ];
    // Chunk 2 started at 28500 (1.5s overlap padding) and repeated "leaves at"
    const chunk2Words: WordTiming[] = [
      { text: 'leaves', startMs: 28650, endMs: 29100 },
      { text: 'at', startMs: 29120, endMs: 29350 },
      { text: 'midnight', startMs: 29350, endMs: 29900 },
      { text: 'sharp.', startMs: 29900, endMs: 30400 },
    ];

    const merged = mergeOverlappingWords(chunk1Words, chunk2Words, 30000);
    expect(merged.map((w) => w.text).join(' ')).toBe('The train leaves at midnight sharp.');
  });

  it('computes strict media cache identity stripping ephemeral tokens and separating versions/cuts', () => {
    const urlA1 = buildMediaIdentityKey({
      src: 'https://cdn.example.com/movies/film.mp4?token=abc123&expires=9999',
      durationMs: 5400120,
      audioTrackId: 'en:0',
    });
    const urlA2 = buildMediaIdentityKey({
      src: 'https://cdn.example.com/movies/film.mp4?token=xyz999&expires=1111',
      durationMs: 5400140,
      audioTrackId: 'en:0',
    });
    const urlDifferentCut = buildMediaIdentityKey({
      src: 'https://cdn.example.com/movies/film.mp4?token=xyz999',
      durationMs: 6120000,
      audioTrackId: 'en:0',
    });
    const urlDifferentAudio = buildMediaIdentityKey({
      src: 'https://cdn.example.com/movies/film.mp4',
      durationMs: 5400120,
      audioTrackId: 'es:1',
    });

    expect(urlA1).toBe(urlA2);
    expect(urlA1).not.toBe(urlDifferentCut);
    expect(urlA1).not.toBe(urlDifferentAudio);

    expect(
      mergeCoveredRanges(
        [
          [0, 30000],
          [29000, 60000],
        ],
        [90000, 120000]
      )
    ).toEqual([
      [0, 60000],
      [90000, 120000],
    ]);
  });

  it('delivers zero-flicker immutable cue synchronization across play, pause, seek, and speed changes', () => {
    const sync = new SubtitleSyncEngine({ syncMode: 'precision' });
    sync.startSession('sess-prec');

    const cues: SubtitleCue[] = [
      {
        id: 'c1',
        mediaKey: 'm1',
        audioTrackId: 'default',
        startMs: 5000,
        endMs: 7500,
        text: 'I never thought you would come back.',
        lines: ['I never thought you would come back.'],
        language: 'en',
        estimatedTiming: false,
        source: 'gemini_transcribe',
      },
      {
        id: 'c2',
        mediaKey: 'm1',
        audioTrackId: 'default',
        startMs: 12000,
        endMs: 14500,
        text: 'Here we are again.',
        lines: ['Here we are again.'],
        language: 'en',
        estimatedTiming: false,
        source: 'gemini_transcribe',
      },
    ];
    sync.ingestPrecisionCues(cues);

    // Before cue 1 start -> silent
    sync.updatePlayback({ isPlaying: true, mediaTimeMs: 4900, playbackRate: 1, generation: 0 }, 1000);
    expect(sync.getVisibleCue(1000)).toBeNull();

    // At exact cue 1 onset -> immutable full sentence shown immediately
    sync.updatePlayback({ isPlaying: true, mediaTimeMs: 5020, playbackRate: 1, generation: 0 }, 1120);
    expect(sync.getVisibleCue(1120)?.text).toBe('I never thought you would come back.');

    // Pausing mid-cue keeps exact caption visible indefinitely
    sync.updatePlayback({ isPlaying: false, mediaTimeMs: 6200, playbackRate: 1, generation: 0 }, 5000);
    expect(sync.getVisibleCue(15000)?.text).toBe('I never thought you would come back.');

    // Silent gap between cues -> clears cleanly
    sync.updatePlayback({ isPlaying: true, mediaTimeMs: 9000, playbackRate: 1.5, generation: 0 }, 16000);
    expect(sync.getVisibleCue(16000)).toBeNull();

    // Seeking directly into cue 2 shows cue 2 immediately without stale cue 1
    sync.onSeek(12500, true);
    sync.updatePlayback({ isPlaying: true, mediaTimeMs: 12500, playbackRate: 1.5, generation: 1 }, 16100);
    expect(sync.getVisibleCue(16100)?.text).toBe('Here we are again.');

    // Zero interim revisions in precision mode
    expect(sync.getStabilityMetrics().textRevisionCount).toBe(0);
  });

  it('serves /api/transcribe-segment with word timestamps -> Netflix cues and /api/translate-cues', async () => {
    const mockProvider: TranscriptionProvider = {
      async createStream() {
        throw new Error('Live stream should not be used by prerecorded endpoint');
      },
      async transcribePrerecordedAudio() {
        return {
          model: 'gemini-3.5-transcribe',
          estimatedTiming: false,
          inputTokens: 750,
          outputTokens: 18,
          processingMs: 1200,
          text: 'Follow the harbor lights tonight.',
          words: [
            { text: 'Follow', startMs: 400, endMs: 700, speaker: 'spk:0' },
            { text: 'the', startMs: 700, endMs: 850, speaker: 'spk:0' },
            { text: 'harbor', startMs: 850, endMs: 1200, speaker: 'spk:0' },
            { text: 'lights', startMs: 1200, endMs: 1600, speaker: 'spk:0' },
            { text: 'tonight.', startMs: 1600, endMs: 2100, speaker: 'spk:0' },
          ],
        };
      },
    };

    const cfg = loadServerConfig({ port: 47899, allowTestOrigin: true });
    const { app } = await buildCinemaFlowServer({
      config: cfg,
      transcriptionProvider: mockProvider,
      translationProvider: {
        async translateSegment({ text }) {
          return { translatedText: `[ES] ${text}`, inputTokens: 12, outputTokens: 8 };
        },
      },
      pairingToken: 'test-prec-token-1234567890abcdef',
    });

    try {
      const pcm = Buffer.alloc(32000); // 1s silence buffer
      const res = await app.inject({
        method: 'POST',
        url: '/api/transcribe-segment',
        headers: {
          authorization: 'Bearer test-prec-token-1234567890abcdef',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        },
        payload: {
          chunkStartMs: 10000,
          durationMs: 5000,
          mediaDurationMs: 60000,
          mediaKey: 'http://example.com/movie.mp4#dur=60000',
          audioTrackId: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          maxLines: 2,
          pcm16Base64: pcm.toString('base64'),
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        ok: boolean;
        model: string;
        cues: SubtitleCue[];
        words: WordTiming[];
      };
      expect(body.ok).toBe(true);
      expect(body.model).toBe('gemini-3.5-transcribe');
      expect(body.words[0]?.startMs).toBe(10400);
      expect(body.cues[0]?.text).toBe('Follow the harbor lights tonight.');
      expect(body.cues[0]?.startMs).toBe(10400);

      const trRes = await app.inject({
        method: 'POST',
        url: '/api/translate-cues',
        headers: {
          authorization: 'Bearer test-prec-token-1234567890abcdef',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        },
        payload: {
          cues: body.cues.map((c) => ({ id: c.id, text: c.text, language: 'en' })),
          sourceLanguage: 'en',
          targetLanguage: 'es',
        },
      });
      expect(trRes.statusCode).toBe(200);
      const trBody = trRes.json() as { translations: Array<{ id: string; translatedText: string }> };
      expect(trBody.translations[0]?.translatedText).toBe('[ES] Follow the harbor lights tonight.');
    } finally {
      await app.close();
    }
  });
});
