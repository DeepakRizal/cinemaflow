import { loadServerConfig } from './config.js';
import { buildCinemaFlowServer } from './server.js';

async function main() {
  const config = loadServerConfig();
  const { app } = await buildCinemaFlowServer({ config });

  await app.listen({
    host: config.host,
    port: config.port,
  });

  console.info(
    `[CinemaFlow Server] Listening on http://${config.host}:${config.port} (loopback only)`
  );
  console.info(
    `[CinemaFlow Server] Gemini API key: ${config.geminiApiKey ? 'Configured' : 'MISSING (set GEMINI_API_KEY in .env)'}`
  );
  console.info(
    `[CinemaFlow Server] Transcription model: ${config.transcriptionModel} (fallback: ${config.fallbackTranscriptionModel})`
  );
  console.info(
    `[CinemaFlow Server] Pairing token stored securely at: ${config.tokenFilePath}`
  );
}

main().catch((err) => {
  console.error('[CinemaFlow Server] Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});

