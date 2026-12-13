# Built from the repo root: docker compose --profile full up --build
FROM node:22-alpine
RUN npm install --global pnpm@12.15.0
WORKDIR /repo

# Dependencies first, so code changes reuse the cached install.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/admin/package.json apps/admin/
COPY apps/api/package.json apps/api/prisma.config.ts apps/api/
COPY apps/api/prisma apps/api/prisma
RUN pnpm install --frozen-lockfile --filter api

COPY apps/api apps/api
RUN pnpm --filter api build && pnpm install --frozen-lockfile --filter api --prod

WORKDIR /repo/apps/api
USER node
EXPOSE 3000
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && node dist/main.js"]
