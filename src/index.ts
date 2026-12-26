import { buildApp, liveKitFromEnv } from "./app.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { logger } from "./logger.js";

if (!process.env.INTERNAL_SERVICE_TOKEN) {
  logger.fatal("INTERNAL_SERVICE_TOKEN is not set, refusing to start");
  process.exit(1);
}
const db = buildDbPool();
await runMigrations(db);
const app = buildApp(db, liveKitFromEnv());
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 4003) });
