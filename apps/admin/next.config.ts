import type { NextConfig } from 'next';
import { existsSync } from 'node:fs';

// Local runs read the repo-root .env, as the API does (API_URL, ADMIN_API_KEY). Variables already set win.
const ENV_FILE = '../../.env';
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const config: NextConfig = {
  poweredByHeader: false,
  // Keeps `next dev` from writing AGENTS.md files into the repo.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
