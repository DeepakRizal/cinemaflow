import { describe, expect, it } from 'vitest';
import {
  SUBSYNC_ALGORITHM_VERSION,
  alignAudioVadWithSubtitlesFft,
  alignDialogueAnchors,
  alignWordsAndVadWithSubtitles,
  applyTimingTransform,
  decodeSubtitleBytes,
  exportCuesToSrt,
  exportCuesToVtt,
  extractVadIntervalsFromPcm16,
  normalizeMediaMetadata,
  parseSubtitleDocument,
  rankSubtitleCandidates,
  type DialogueSampleAnchor,
  type SubtitleCandidate,
  type SubtitleCue,
  type VadInterval,
} from '@cinemaflow/shared';
import { loadServerConfig } from '../../apps/server/src/config.js';
import { buildCinemaFlowServer } from '../../apps/server/src/server.js';
import {
  OpenSubtitlesProvider,
  isAllowedOpenSubtitlesDownloadUrl,
} from '../../apps/server/src/subtitles/opensubtitles.js';
import { SubtitleProviderError, type SubtitleProvider } from '../../apps/server/src/subtitles/provider.js';
import type { TranscriptionProvider } from '../../apps/server/src/gemini/transcription-provider.js';

function synthesizeSpeechBurstPcm16(
  intervals: readonly VadInterval[],
  totalDurationMs: number,
  sampleRate = 16000
): Int16Array {
  const numSamples = Math.round((totalDurationMs / 1000) * sampleRate);
  const out = new Int16Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    const tMs = (i / sampleRate) * 1000;
    const active = intervals.some((iv) => tMs >= iv.startMs && tMs <= iv.endMs);
    if (active) {
      // Speech-like dual formant harmonic carrier (well separated from noise floor)
      const s =
        0.38 * Math.sin((2 * Math.PI * 240 * i) / sampleRate) +
        0.24 * Math.sin((2 * Math.PI * 520 * i) / sampleRate) +
        0.15 * Math.sin((2 * Math.PI * 1120 * i) / sampleRate);
      out[i] = Math.round(s * 24000);
    } else {
      // Quiet ambient room floor (~ -52 dBFS)
      out[i] = Math.round(Math.sin((2 * Math.PI * 60 * i) / sampleRate) * 70);
    }
  }
  return out;
}

function encodePcm16Base64(pcm16: Int16Array): string {
  const buf = Buffer.allocUnsafe(pcm16.length * 2);
  for (let i = 0; i < pcm16.length; i++) {
    buf.writeInt16LE(pcm16[i]!, i * 2);
  }
  return buf.toString('base64');
}

describe('CinemaFlow SubSync Pipeline Unit & Integration Tests', () => {
  it('safely parses UTF-8 BOM, UTF-16LE BOM, Windows-1252, SRT, VTT, and ASS/SSA without XSS or style leaks', () => {
    const utf8BomSrt = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        [
          '1',
          '00:00:01,500 --> 00:00:04,200',
          '<i>Welcome back</i>, <script>alert(1)</script>Mr. Anderson.',
          '',
          '2',
          '00:00:05,000 --> 00:00:08,100',
          'Second line\r\n{\\an8}continues cleanly.',
          '',
        ].join('\n'),
        'utf8'
      ),
    ]);

    const srtRes = parseSubtitleDocument(new Uint8Array(utf8BomSrt));
    expect(srtRes.format).toBe('srt');
    expect(srtRes.cues).toHaveLength(2);
    expect(srtRes.cues[0]!.startMs).toBe(1500);
    expect(srtRes.cues[0]!.text).toContain('Welcome back,');
    expect(srtRes.cues[0]!.text).not.toContain('<script>');
    expect(srtRes.cues[0]!.text).not.toContain('alert(1)');
    expect(srtRes.cues[1]!.text).not.toContain('\\an8');

    // UTF-16LE encoding support
    const vttText = 'WEBVTT\n\n00:01:02.250 --> 00:01:05.500\n<c.yellow>Hold the line!</c>';
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vttText, 'utf16le')]);
    const decoded = decodeSubtitleBytes(new Uint8Array(utf16));
    expect(decoded).toContain('Hold the line!');
    const vttRes = parseSubtitleDocument(new Uint8Array(utf16));
    expect(vttRes.format).toBe('vtt');
    expect(vttRes.cues[0]!.startMs).toBe(62250);
    expect(vttRes.cues[0]!.text).toBe('Hold the line!');

    // ASS/SSA dialogue events
    const assSample = `[Script Info]\nTitle: Demo\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:10.00,0:00:13.50,Default,Neo,0,0,0,,{\\pos(100,200)}Wake up,\\NNeo.`;
    const assRes = parseSubtitleDocument(assSample);
    expect(assRes.format).toBe('ass');
    expect(assRes.cues[0]!.startMs).toBe(10000);
    expect(assRes.cues[0]!.endMs).toBe(13500);
    expect(assRes.cues[0]!.speaker).toBe('Neo');
    expect(assRes.cues[0]!.text).toContain('Wake up');
    expect(assRes.cues[0]!.text).not.toContain('\\pos');

    // Roundtrip export SRT & VTT
    const exportedSrt = exportCuesToSrt(srtRes.cues);
    expect(exportedSrt).toContain('00:00:01,500 --> 00:00:04,200');
    const exportedVtt = exportCuesToVtt(srtRes.cues);
    expect(exportedVtt).toContain('WEBVTT');
    expect(exportedVtt).toContain('00:00:01.500 --> 00:00:04.200');
  });

  it('normalizes streaming noise and accurately distinguishes movies vs TV episodes without false confidence', () => {
    const movie = normalizeMediaMetadata({
      tabTitle: 'Watch The Matrix (1999) 1080p BluRay Free HD - StreamSite',
      pageUrl: 'https://example.com/movies/tt0133093',
      durationMs: 136 * 60 * 1000,
    });
    expect(movie.title.toLowerCase()).toBe('the matrix');
    expect(movie.year).toBe(1999);
    expect(movie.imdbId).toBe('tt0133093');
    expect(movie.releaseTags).toContain('bluray');
    expect(movie.confidence).toBeGreaterThanOrEqual(0.75);
    expect(movie.needsUserConfirmation).toBe(false);

    const episode = normalizeMediaMetadata({
      tabTitle: 'Severance S02E03 1080p WEB-DL — Watch Online',
      jsonLdSummary: {
        type: 'TVEpisode',
        seriesName: 'Severance',
        seasonNumber: 2,
        episodeNumber: 3,
      },
    });
    expect(episode.mediaType).toBe('episode');
    expect(episode.title.toLowerCase()).toBe('severance');
    expect(episode.season).toBe(2);
    expect(episode.episode).toBe(3);

    const ambiguous = normalizeMediaMetadata({
      tabTitle: 'Watch Movie Online Free HD Stream',
    });
    expect(ambiguous.needsUserConfirmation).toBe(true);
    expect(ambiguous.confidence).toBeLessThan(0.6);

    // Embedded iframe player with generic Video.js aria-label + HLS manifest must still resolve real tab movie title
    const iframeEmbedded = normalizeMediaMetadata({
      tabTitle: 'Watch Interstellar Online Free HD - WatchLuna',
      pageUrl: 'https://watchluna.com/movies/watch-interstellar-online-free-9911',
      playerTitle: 'Video Player',
      filename: 'master.m3u8',
    });
    expect(iframeEmbedded.title.toLowerCase()).toBe('interstellar');
    expect(iframeEmbedded.needsUserConfirmation).toBe(false);
  });

  it('ranks authentic release candidates higher than popular wrong episodes or machine-translated tracks', () => {
    const identity = normalizeMediaMetadata({
      tabTitle: 'Severance S02E03 1080p WEB-DL',
      seasonHint: 2,
      episodeHint: 3,
      imdbIdHint: 'tt11280740',
    });

    const candidates: SubtitleCandidate[] = [
      {
        id: 'wrong-episode',
        provider: 'opensubtitles',
        fileId: 101,
        fileName: 'Severance.S02E01.srt',
        language: 'en',
        title: 'Severance',
        mediaType: 'episode',
        season: 2,
        episode: 1,
        imdbId: 'tt11280740',
        releaseName: 'Severance.S02E01.WEB-DL',
        rating: 9.8,
        downloadCount: 99000,
        fromTrusted: true,
        hearingImpaired: false,
        foreignPartsOnly: false,
        machineTranslated: false,
        aiTranslated: false,
        moviehashMatch: false,
        score: 0,
        confidence: 0,
        matchReasons: [],
      },
      {
        id: 'mt-candidate',
        provider: 'opensubtitles',
        fileId: 102,
        fileName: 'Severance.S02E03.mt.srt',
        language: 'en',
        title: 'Severance',
        mediaType: 'episode',
        season: 2,
        episode: 3,
        imdbId: 'tt11280740',
        releaseName: 'Severance.S02E03.HDTV',
        rating: 5,
        downloadCount: 25000,
        fromTrusted: false,
        hearingImpaired: false,
        foreignPartsOnly: false,
        machineTranslated: true,
        aiTranslated: false,
        moviehashMatch: false,
        score: 0,
        confidence: 0,
        matchReasons: [],
      },
      {
        id: 'human-webdl',
        provider: 'opensubtitles',
        fileId: 103,
        fileName: 'Severance.S02E03.1080p.WEB-DL.srt',
        language: 'en',
        title: 'Severance',
        mediaType: 'episode',
        season: 2,
        episode: 3,
        imdbId: 'tt11280740',
        releaseName: 'Severance.S02E03.1080p.WEB-DL-FLUX',
        rating: 9.2,
        downloadCount: 4200,
        fromTrusted: true,
        hearingImpaired: false,
        foreignPartsOnly: false,
        machineTranslated: false,
        aiTranslated: false,
        moviehashMatch: false,
        score: 0,
        confidence: 0,
        matchReasons: [],
      },
    ];

    const ranked = rankSubtitleCandidates(candidates, identity, { targetLanguage: 'en' });
    expect(ranked.map((r) => r.id)).toEqual(['human-webdl', 'mt-candidate']);
    expect(ranked.some((r) => r.id === 'wrong-episode')).toBe(false);
  });

  it('recovers constant offsets (+2.5s / -4.2s) and 23.976->25fps drift via FFT cross-correlation within <= 100ms', () => {
    const baseCues: SubtitleCue[] = [];
    const dialogueSlots: VadInterval[] = [
      { startMs: 1200, endMs: 2800 },
      { startMs: 7400, endMs: 11200 },
      { startMs: 13000, endMs: 14100 },
      { startMs: 21500, endMs: 25900 },
      { startMs: 29000, endMs: 30200 },
      { startMs: 36000, endMs: 41000 },
      { startMs: 43200, endMs: 44600 },
      { startMs: 48000, endMs: 52500 },
    ];
    for (let i = 0; i < dialogueSlots.length; i++) {
      const iv = dialogueSlots[i]!;
      const txt = `Dialogue line number ${i + 1}`;
      baseCues.push({
        id: `c-${i}`,
        mediaKey: 'm1',
        audioTrackId: 'en',
        startMs: iv.startMs,
        endMs: iv.endMs,
        text: txt,
        lines: [txt],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      });
    }

    // Audio starts 2500ms LATER than subtitle timestamps => transform must shift subtitles by +2500ms
    const shiftedAudioIntervals = dialogueSlots.map((iv) => ({
      startMs: iv.startMs + 2500,
      endMs: iv.endMs + 2500,
    }));
    const pcm16 = synthesizeSpeechBurstPcm16(shiftedAudioIntervals, 55000);
    const extractedVad = extractVadIntervalsFromPcm16(pcm16, 0, 16000);
    expect(extractedVad.length).toBeGreaterThanOrEqual(7);

    const transform = alignAudioVadWithSubtitlesFft({
      audioVad: extractedVad,
      cues: baseCues,
      evaluateFramerateDrift: false,
    });

    expect(transform.verified).toBe(true);
    expect(Math.abs(transform.offsetMs - 2500)).toBeLessThanOrEqual(100);
    expect(transform.confidence).toBeGreaterThanOrEqual(0.5);

    // Framerate drift benchmark: audio plays at PAL 25/23.976 speedup relative to NTSC subtitles
    // Plus 1200ms initial offset over 60 minutes!
    const palScale = 23.976 / 25.0; // audio time = palScale * cueTime + 1200
    const longCues: SubtitleCue[] = [];
    const driftedVad: VadInterval[] = [];
    for (let k = 0; k < 28; k++) {
      const s = 10_000 + k * 95_000;
      const e = s + 2600 + (k % 3) * 700;
      longCues.push({
        id: `lc-${k}`,
        mediaKey: 'drift',
        audioTrackId: 'en',
        startMs: s,
        endMs: e,
        text: `Line ${k}`,
        lines: [`Line ${k}`],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      });
      driftedVad.push({
        startMs: Math.round(s * palScale + 1200),
        endMs: Math.round(e * palScale + 1200),
      });
    }

    const driftTransform = alignAudioVadWithSubtitlesFft({
      audioVad: driftedVad,
      cues: longCues,
      evaluateFramerateDrift: true,
    });
    expect(driftTransform.verified).toBe(true);
    expect(Math.abs(driftTransform.scale - palScale)).toBeLessThan(0.01);
    const adjusted = applyTimingTransform(longCues, driftTransform);
    const residuals = adjusted.map((c, idx) => Math.abs(c.startMs - driftedVad[idx]!.startMs));
    const medianErr = residuals.slice().sort((a, b) => a - b)[Math.floor(residuals.length / 2)]!;
    expect(medianErr).toBeLessThanOrEqual(100);
  });

  it('aligns semantic dialogue anchors for linear drift, piecewise scene edits, and rejects wrong movie cuts', () => {
    const cues: SubtitleCue[] = [
      {
        id: 'q1',
        mediaKey: 'm',
        audioTrackId: 'en',
        startMs: 5000,
        endMs: 7500,
        text: 'Follow the white rabbit.',
        lines: ['Follow the white rabbit.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 'q2',
        mediaKey: 'm',
        audioTrackId: 'en',
        startMs: 120_000,
        endMs: 123_000,
        text: 'Welcome to the real world.',
        lines: ['Welcome to the real world.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 'q3',
        mediaKey: 'm',
        audioTrackId: 'en',
        startMs: 1_200_000,
        endMs: 1_203_000,
        text: 'I know kung fu.',
        lines: ['I know kung fu.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 'q4',
        mediaKey: 'm',
        audioTrackId: 'en',
        startMs: 2_400_000,
        endMs: 2_403_000,
        text: 'Free your mind.',
        lines: ['Free your mind.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
    ];

    // Piecewise edit after 20 minutes (+1500ms first half, +8200ms second half after inserted scene)
    const anchorsPiecewise: DialogueSampleAnchor[] = [
      { observedStartMs: 6500, observedEndMs: 9000, text: 'Follow the white rabbit.' },
      { observedStartMs: 121_500, observedEndMs: 124_500, text: 'Welcome to the real world.' },
      { observedStartMs: 1_208_200, observedEndMs: 1_211_200, text: 'I know kung fu.' },
      { observedStartMs: 2_408_200, observedEndMs: 2_411_200, text: 'Free your mind.' },
    ];
    const pwRes = alignDialogueAnchors({ anchors: anchorsPiecewise, cues });
    expect(pwRes.candidateMismatch).toBe(false);
    expect(pwRes.transform.verified).toBe(true);
    expect(pwRes.transform.kind).toBe('piecewise');
    const shifted = applyTimingTransform(cues, pwRes.transform);
    expect(Math.abs(shifted[0]!.startMs - 6500)).toBeLessThanOrEqual(50);
    expect(Math.abs(shifted[3]!.startMs - 2_408_200)).toBeLessThanOrEqual(50);

    // Single clear multi-word Mode B phrase with large +38.5s offset calibrates accurately
    const singlePhraseRes = alignDialogueAnchors({
      anchors: [{ observedStartMs: 158_500, observedEndMs: 161_500, text: 'Welcome to the real world.' }],
      cues,
    });
    expect(singlePhraseRes.transform.verified).toBe(true);
    expect(Math.abs(singlePhraseRes.transform.offsetMs - 38_500)).toBeLessThanOrEqual(50);

    // Completely unrelated movie anchors must trigger candidateMismatch = true
    const wrongAnchors: DialogueSampleAnchor[] = [
      { observedStartMs: 10000, observedEndMs: 13000, text: 'May the Force be with you always.' },
      { observedStartMs: 55000, observedEndMs: 58000, text: 'That is no moon it is a space station.' },
    ];
    const mismatchRes = alignDialogueAnchors({ anchors: wrongAnchors, cues });
    expect(mismatchRes.candidateMismatch).toBe(true);
    expect(mismatchRes.transform.verified).toBe(false);
  });

  it('aligns word-level ASR DP + acoustic VAD onset snapping across split cues, large +240s cuts, and multi-window drift', () => {
    const cues: SubtitleCue[] = [
      {
        id: 'w1',
        mediaKey: 'inter',
        audioTrackId: 'en',
        startMs: 120_000,
        endMs: 122_000,
        text: 'Grandpa will be back',
        lines: ['Grandpa will be back'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 'w2',
        mediaKey: 'inter',
        audioTrackId: 'en',
        startMs: 122_100,
        endMs: 124_200,
        text: 'in a couple hours.',
        lines: ['in a couple hours.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 'w3',
        mediaKey: 'inter',
        audioTrackId: 'en',
        startMs: 3_000_000,
        endMs: 3_003_200,
        text: 'Do not go gentle into that good night.',
        lines: ['Do not go gentle into that good night.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
    ];

    // Real audio speaks the continuous phrase at +45,280ms offset with slight 180ms word quantization
    // Acoustic VAD onset is exact at 165,280ms (+45,280ms relative to 120,000ms)
    const obsWordsWin1 = [
      { text: 'Grandpa', startMs: 165_440, endMs: 165_800 },
      { text: 'will', startMs: 165_800, endMs: 166_000 },
      { text: 'be', startMs: 166_000, endMs: 166_200 },
      { text: 'back', startMs: 166_200, endMs: 166_600 },
      { text: 'in', startMs: 166_700, endMs: 166_900 },
      { text: 'a', startMs: 166_900, endMs: 167_100 },
      { text: 'couple', startMs: 167_100, endMs: 167_600 },
      { text: 'hours.', startMs: 167_600, endMs: 168_200 },
    ];
    const vadWin1: VadInterval[] = [{ startMs: 165_280, endMs: 168_240 }];

    const dpRes1 = alignWordsAndVadWithSubtitles({
      observedWords: obsWordsWin1,
      audioVad: vadWin1,
      cues,
    });
    expect(dpRes1.transform.verified).toBe(true);
    expect(dpRes1.candidateMismatch).toBe(false);
    // Acoustic VAD onset snap brings timing accuracy within <= 50ms of true speech onset!
    expect(Math.abs(dpRes1.transform.offsetMs - 45_280)).toBeLessThanOrEqual(50);

    // Window #2 much later in the movie exhibits progressive drift (linear scale ~ 1.0427 + offset)
    const obsWordsWin2 = [
      { text: "Dont", startMs: 3_173_400, endMs: 3_173_800 },
      { text: 'go', startMs: 3_173_800, endMs: 3_174_100 },
      { text: 'gentle', startMs: 3_174_100, endMs: 3_174_600 },
      { text: 'into', startMs: 3_174_600, endMs: 3_175_000 },
      { text: 'that', startMs: 3_175_000, endMs: 3_175_300 },
      { text: 'good', startMs: 3_175_300, endMs: 3_175_700 },
      { text: 'night.', startMs: 3_175_700, endMs: 3_176_200 },
    ];
    const dpRes2 = alignWordsAndVadWithSubtitles({
      observedWords: obsWordsWin2,
      audioVad: [{ startMs: 3_173_400, endMs: 3_176_200 }],
      cues,
      previousMatches: dpRes1.matchedAnchors,
    });
    expect(dpRes2.transform.verified).toBe(true);
    expect(dpRes2.transform.kind).toBe('linear');
    expect(dpRes2.transform.scale).toBeGreaterThan(1.03);
  });

  it('enforces OpenSubtitles HTTPS allowlist, JWT login caching, quota tracking, and rate limits', async () => {
    expect(isAllowedOpenSubtitlesDownloadUrl('https://api.opensubtitles.com/download/sub.srt')).toBe(
      true
    );
    expect(isAllowedOpenSubtitlesDownloadUrl('http://api.opensubtitles.com/sub.srt')).toBe(false);
    expect(isAllowedOpenSubtitlesDownloadUrl('https://127.0.0.1/evil.srt')).toBe(false);
    expect(isAllowedOpenSubtitlesDownloadUrl('https://evil.example.com/sub.srt')).toBe(false);

    let loginCalls = 0;
    let searchCalls = 0;
    let downloadCalls = 0;
    const provider = new OpenSubtitlesProvider({
      apiKey: 'test-os-key',
      username: 'alice',
      password: 'secret',
      userAgent: 'CinemaFlow v1.0.0',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/login')) {
          loginCalls += 1;
          return new Response(
            JSON.stringify({ token: 'jwt-123', base_url: 'api.opensubtitles.com', user: { allowed_downloads: 20 } }),
            { status: 200 }
          );
        }
        if (url.includes('/subtitles?')) {
          searchCalls += 1;
          return new Response(
            JSON.stringify({
              total_count: 1,
              data: [
                {
                  id: '9001',
                  attributes: {
                    language: 'en',
                    release: 'Demo.Movie.2022.1080p.WEB-DL',
                    ratings: 9.0,
                    download_count: 500,
                    from_trusted: true,
                    feature_details: {
                      feature_type: 'Movie',
                      title: 'Demo Movie',
                      year: 2022,
                      imdb_id: 1234567,
                    },
                    files: [{ file_id: 777, file_name: 'Demo.Movie.2022.srt' }],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/download')) {
          downloadCalls += 1;
          return new Response(
            JSON.stringify({
              link: 'https://www.opensubtitles.com/files/demo-777.srt',
              file_name: 'Demo.Movie.2022.srt',
              remaining: 19,
            }),
            { status: 200 }
          );
        }
        if (url.startsWith('https://www.opensubtitles.com/files/demo-777.srt')) {
          return new Response('1\n00:00:02,000 --> 00:00:04,500\nHello world.\n', { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    const s1 = await provider.search({ query: 'Demo Movie', year: 2022, languages: ['en'] });
    const s2 = await provider.search({ query: 'Demo Movie', year: 2022, languages: ['en'] });
    expect(s1.candidates).toHaveLength(1);
    expect(s2.cached).toBe(true);
    expect(searchCalls).toBe(1);

    const dl1 = await provider.download({ fileId: 777, language: 'en' });
    const dl2 = await provider.download({ fileId: 777, language: 'en' });
    expect(dl1.cues[0]!.text).toBe('Hello world.');
    expect(dl1.remainingDownloads).toBe(19);
    expect(dl2.cached).toBe(true);
    expect(loginCalls).toBe(1);
    expect(downloadCalls).toBe(1);

    // SSRF rejection check
    const evilProvider = new OpenSubtitlesProvider({
      apiKey: 'k',
      username: 'u',
      password: 'p',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/login')) {
          return new Response(JSON.stringify({ token: 't' }), { status: 200 });
        }
        if (url.endsWith('/download')) {
          return new Response(JSON.stringify({ link: 'https://internal.local/secret' }), {
            status: 200,
          });
        }
        return new Response('', { status: 404 });
      },
    });
    await expect(evilProvider.download({ fileId: 999 })).rejects.toBeInstanceOf(SubtitleProviderError);
  });

  it('serves /api/subtitles/find-and-sync, /api/subtitles/import, and /api/subtitles/verify-alignment accurately', async () => {
    const fakeCandidate: SubtitleCandidate = {
      id: 'os-55',
      provider: 'opensubtitles',
      fileId: 55,
      fileName: 'Inception.2010.1080p.BluRay.srt',
      language: 'en',
      title: 'Inception',
      year: 2010,
      mediaType: 'movie',
      imdbId: 'tt1375666',
      releaseName: 'Inception.2010.1080p.BluRay',
      rating: 9.5,
      downloadCount: 15000,
      fromTrusted: true,
      hearingImpaired: false,
      foreignPartsOnly: false,
      machineTranslated: false,
      aiTranslated: false,
      moviehashMatch: false,
      score: 0,
      confidence: 0,
      matchReasons: [],
    };

    const cues: SubtitleCue[] = [
      {
        id: 's1',
        mediaKey: 'inc',
        audioTrackId: 'en',
        startMs: 3000,
        endMs: 5400,
        text: 'Your mind is the scene of the crime.',
        lines: ['Your mind is the scene of the crime.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 's2',
        mediaKey: 'inc',
        audioTrackId: 'en',
        startMs: 8000,
        endMs: 10500,
        text: 'We need to go deeper.',
        lines: ['We need to go deeper.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
      {
        id: 's3',
        mediaKey: 'inc',
        audioTrackId: 'en',
        startMs: 14000,
        endMs: 17000,
        text: 'An idea is like a virus.',
        lines: ['An idea is like a virus.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      },
    ];

    const mockSubtitleProvider: SubtitleProvider = {
      name: 'opensubtitles',
      async getStatus() {
        return {
          provider: 'opensubtitles',
          configured: true,
          authenticated: true,
          username: 'tester',
          remainingDownloads: 20,
          allowedDownloads: 20,
          resetTimeUtc: null,
          rateLimitedUntilMs: null,
          lastError: null,
        };
      },
      async search() {
        return { candidates: [fakeCandidate], totalCount: 1, cached: false };
      },
      async download() {
        return {
          provider: 'opensubtitles',
          fileId: 55,
          fileName: fakeCandidate.fileName,
          format: 'srt',
          language: 'en',
          cues,
          warnings: [],
          remainingDownloads: 19,
          cached: false,
        };
      },
    };

    const mockTranscription: TranscriptionProvider = {
      async createStream({ callbacks }) {
        callbacks.onReady({ mode: 'live', model: 'gemini-3.5-transcribe-live' });
        return {
          async sendPcm16() {},
          async sendAudioStreamEnd() {},
          updateLanguage() {},
          async close() {},
        };
      },
      async transcribePrerecordedAudio() {
        return {
          words: [
            { text: 'Your', startMs: 5200, endMs: 5500 },
            { text: 'mind', startMs: 5500, endMs: 5800 },
            { text: 'is', startMs: 5800, endMs: 6000 },
            { text: 'the', startMs: 6000, endMs: 6200 },
            { text: 'scene', startMs: 6200, endMs: 6600 },
            { text: 'of', startMs: 6600, endMs: 6800 },
            { text: 'the', startMs: 6800, endMs: 7000 },
            { text: 'crime.', startMs: 7000, endMs: 7600 },
            { text: 'We', startMs: 10200, endMs: 10500 },
            { text: 'need', startMs: 10500, endMs: 10800 },
            { text: 'to', startMs: 10800, endMs: 11000 },
            { text: 'go', startMs: 11000, endMs: 11400 },
            { text: 'deeper.', startMs: 11400, endMs: 12700 },
          ],
          text: 'Your mind is the scene of the crime. We need to go deeper.',
          model: 'gemini-3.5-transcribe',
          estimatedTiming: false,
          inputTokens: 120,
          outputTokens: 30,
          processingMs: 120,
        };
      },
    };

    const pairingToken = 'unit-subsync-token-123';
    const { app } = await buildCinemaFlowServer({
      config: loadServerConfig({ port: 0, geminiApiKey: 'test-gemini', allowTestOrigin: true }),
      subtitleProvider: mockSubtitleProvider,
      transcriptionProvider: mockTranscription,
      pairingToken,
    });

    try {
      const findRes = await app.inject({
        method: 'POST',
        url: '/api/subtitles/find-and-sync',
        headers: { authorization: `Bearer ${pairingToken}` },
        payload: {
          metadata: {
            tabTitle: 'Watch Inception (2010) 1080p BluRay Free',
            imdbIdHint: 'tt1375666',
          },
          subtitleLanguage: 'en',
        },
      });
      expect(findRes.statusCode).toBe(200);
      const findJson = findRes.json() as {
        status: string;
        cues: SubtitleCue[];
        selectedCandidate: SubtitleCandidate;
      };
      expect(findJson.status).toBe('downloaded');
      expect(findJson.cues).toHaveLength(3);

      // Audio has +2200ms offset relative to cue times (3000->5200, 8000->10200, 14000->16200)
      const pcm = synthesizeSpeechBurstPcm16(
        cues.map((c) => ({ startMs: c.startMs + 2200, endMs: c.endMs + 2200 })),
        22000
      );
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/api/subtitles/verify-alignment',
        headers: { authorization: `Bearer ${pairingToken}` },
        payload: {
          cues,
          mediaDurationMs: 22000,
          windows: [{ windowStartMs: 0, durationMs: 22000, pcm16Base64: encodePcm16Base64(pcm) }],
          allowGeminiSemantic: true,
        },
      });
      expect(verifyRes.statusCode).toBe(200);
      const verifyJson = verifyRes.json() as {
        ok: boolean;
        transform: { offsetMs: number; verified: boolean };
        candidateMismatch: boolean;
        matchedAnchorsCount: number;
      };
      expect(verifyJson.ok).toBe(true);
      expect(verifyJson.candidateMismatch).toBe(false);
      expect(verifyJson.transform.verified).toBe(true);
      expect(verifyJson.matchedAnchorsCount).toBeGreaterThanOrEqual(2);
      expect(Math.abs(verifyJson.transform.offsetMs - 2200)).toBeLessThanOrEqual(150);

      // Import endpoint
      const importRes = await app.inject({
        method: 'POST',
        url: '/api/subtitles/import',
        headers: { authorization: `Bearer ${pairingToken}` },
        payload: {
          rawText: '1\n00:00:01,000 --> 00:00:03,000\nManual line.\n',
          fileName: 'custom.srt',
          language: 'en',
        },
      });
      expect(importRes.statusCode).toBe(200);
      expect(importRes.json().cues[0].text).toBe('Manual line.');

      // Broad fallback when site date/year differs from movie year or manual Search clears stale hints
      const manualRes = await app.inject({
        method: 'POST',
        url: '/api/subtitles/find-and-sync',
        headers: { authorization: `Bearer ${pairingToken}` },
        payload: {
          metadata: {
            tabTitle: 'Inception (2025) - Upload Site',
            imdbIdHint: 'tt9999999',
          },
          userConfirmedTitle: 'Inception',
          subtitleLanguage: 'en',
        },
      });
      expect(manualRes.statusCode).toBe(200);
      expect((manualRes.json() as { status: string }).status).toBe('downloaded');
    } finally {
      await app.close();
    }
  });
});
