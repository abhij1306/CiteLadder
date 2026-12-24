import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createDatabase } from './db/database.ts';
import { listen } from './http/listen.ts';
import { drainInteractiveSlots } from './http/interactive-slots.ts';
import { drainWorkTurns } from './http/work-turns.ts';
import { getLogger } from './logging.ts';

const logger = getLogger('api');
const config = loadConfig();
const db = createDatabase(config);
const server = listen(
  createApp(config, db, { staticDir: process.env.STATIC_DIR?.trim() || undefined }).fetch,
  { hostname: config.host, port: config.port },
  {
    ready: (info) => logger.info('api_service_started', { host: config.host, port: info.port }),
  },
);

async function shutdown(signal: string): Promise<void> {
  logger.info('api_service_stopping', { signal });
  const settled = await Promise.all([drainInteractiveSlots(), drainWorkTurns()]);
  if (settled.includes(false)) logger.warning('api_service_interactive_work_unsettled', { signal });
  server.close(() => {
    db.destroy()
      .catch((error: unknown) => logger.exception('api_service_pool_close_failed', error))
      .finally(() => process.exit(0));
  });
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
