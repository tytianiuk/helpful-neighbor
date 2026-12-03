import { buildApp } from './app.js';
import { env } from './config/env.js';
import { closePool } from './shared/database/pool.js';
import { closeRedis } from './shared/redis/client.js';
import { closeS3 } from './shared/s3/client.js';

async function main(): Promise<void> {
  const app = await buildApp();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`Отримано ${signal}, коректне завершення...`);
    try {
      await app.close();
      await closePool();
      await closeRedis();
      closeS3();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Помилка під час завершення');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
  } catch (err) {
    app.log.error({ err }, 'Не вдалося запустити сервер');
    process.exit(1);
  }
}

void main();
