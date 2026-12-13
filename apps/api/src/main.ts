import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ENV, type Env } from './config/env.js';

// Local runs read the repo-root .env; in Docker, compose sets the variables.
const ENV_FILE = '../../.env';
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

async function bootstrap(): Promise<void> {
  // rawBody: marketplace push signatures are checked over the exact bytes received (ADR 0007).
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  await app.listen(app.get<Env>(ENV).PORT);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
