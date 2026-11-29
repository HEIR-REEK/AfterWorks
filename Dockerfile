# AfterWorks — production image for any container host (Render, Fly, Railway, a VPS).
#
# Multi-stage so the runtime carries the traced server and its static files, not the toolchain.
# The same `npm run build` used in CI produces the artifact, so what is tested is what ships.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# `--include=dev` because the build needs the toolchain (typescript, tailwind, next itself).
RUN npm ci --include=dev

FROM node:22-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# `.next/standalone` is what the runtime runs; the default `next build` output is not.
ENV NEXT_OUTPUT_STANDALONE=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
# Run unprivileged. The image is disposable, so there is no state to preserve.
RUN addgroup -g 1001 -S nodejs && adduser -S nextjs -u 1001

# The traced server, plus the two directories `next build` deliberately leaves out of it. The start
# script copies them into place for `node .next/standalone/server.js`; they are copied here as well so
# the image is complete even if it is started directly.
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./.next/standalone
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public
COPY --from=build --chown=nextjs:nodejs /app/scripts/start-standalone.mjs ./scripts/start-standalone.mjs
COPY --from=build --chown=nextjs:nodejs /app/package.json ./package.json

USER nextjs
EXPOSE 3000
# `r.ok` is deliberately not required: /api/health answers 503 when a dependency is degraded (no
# Firebase credentials in a fresh container, for example), and a container that is up but degraded is
# still up. What this must catch is "the process is not serving" — a refused connection or a timeout.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(()=>process.exit(0)).catch(()=>process.exit(1))"
CMD ["node", "scripts/start-standalone.mjs"]
