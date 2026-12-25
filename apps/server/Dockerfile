FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS web
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile && VITE_ZERO_URL=/zero bun run --cwd apps/web build

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production && rm -rf /root/.bun/install/cache
COPY --from=web /app/apps/web/dist apps/web/dist
ARG SPYRIA_AGENT_IMAGE= SPYRIA_VERSION= SPYRIA_IMAGES=
ENV SPYRIA_ENV=production SPYRIA_WEB_DIST=/app/apps/web/dist PORT=3000 \
  SPYRIA_AGENT_IMAGE=${SPYRIA_AGENT_IMAGE} SPYRIA_VERSION=${SPYRIA_VERSION} SPYRIA_IMAGES=${SPYRIA_IMAGES}
USER bun
EXPOSE 3000
CMD ["bun", "apps/server/src/index.ts"]
