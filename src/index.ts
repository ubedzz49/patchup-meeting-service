import { buildApp, liveKitFromEnv } from "./app.js";
import { aiFromEnv } from "./ai/providers.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { logger } from "./logger.js";

if (!process.env.INTERNAL_SERVICE_TOKEN) {
  logger.fatal("INTERNAL_SERVICE_TOKEN is not set, refusing to start");
  process.exit(1);
}
const db = buildDbPool();
await runMigrations(db);
const ai = aiFromEnv();
const app = buildApp(db, liveKitFromEnv(), ai);
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 4003) });

// AI notes for finished sittings, one small batch every 30 seconds (off unless AI_NOTES=on)
if (ai) {
  // in-process, so a long transcription is never cut off by an HTTP timeout
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    app
      .inject({ method: "POST", url: "/internal/ai-notes/run", headers: { "x-internal-token": process.env.INTERNAL_SERVICE_TOKEN ?? "" }, payload: {} })
      .catch((err) => logger.warn({ err: err.message }, "ai notes sweep failed"))
      .finally(() => (busy = false));
  }, 30_000).unref();
  logger.info("ai notes on");
}
