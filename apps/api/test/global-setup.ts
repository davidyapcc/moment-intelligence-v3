import { execFileSync } from 'node:child_process';
import { useTestDatabase } from './test-env.js';

/** Once per run: bring esim_test up to the latest migration. */
export default function setup(): void {
  useTestDatabase();
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { stdio: 'inherit', env: process.env });
}
