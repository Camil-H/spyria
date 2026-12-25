FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN [ "$(npm config get min-release-age-exclude)" != undefined ] \
  || { echo "npm $(npm --version) has no min-release-age-exclude: harness installs need npm 11.17 or later" >&2; exit 1; }
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates poppler-utils \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libx11-6 libxcb1 libxext6 libpango-1.0-0 libcairo2 \
  libasound2 fonts-liberation fonts-noto-color-emoji fonts-wqy-zenhei xvfb \
  && rm -rf /var/lib/apt/lists/*
COPY pi/package.json pi/package-lock.json /usr/local/lib/spyria/pi/
RUN npm ci --omit=dev --prefix /usr/local/lib/spyria/pi && npm cache clean --force \
  && ln -s /usr/local/lib/spyria/pi/node_modules/.bin/pi /usr/local/bin/pi
RUN userdel -r node 2>/dev/null; groupadd -g 10001 spyria && useradd -u 10001 -g 10001 -m -d /home/spyria spyria \
  && mkdir -p /workspace/project /home/spyria/.claude /home/spyria/.codex /harnesses /var/cache/spyria /var/lib/spyria/snapshot /var/lib/spyria/browser \
  && chown -R 10001:10001 /workspace /home/spyria /harnesses /var/cache/spyria /var/lib/spyria/snapshot /var/lib/spyria/browser
COPY browser/package.json browser/package-lock.json browser/screenshot.mjs browser/browser.mjs browser/browser-session.mjs \
  browser/network-policy.mjs browser/output-lines.mjs /usr/local/lib/spyria/browser/
RUN npm ci --omit=dev --prefix /usr/local/lib/spyria/browser && npm cache clean --force \
  && node /usr/local/lib/spyria/browser/screenshot.mjs install
COPY dist/spyria-agent /usr/local/bin/spyria-agent
COPY pi/*.ts /usr/local/lib/spyria/pi/
COPY skills /usr/local/lib/spyria/skills
COPY src/spyria-command.ts /usr/local/lib/spyria/spyria-command.ts
RUN printf '#!/bin/sh\nexec node /usr/local/lib/spyria/spyria-command.ts "$@"\n' > /usr/local/bin/spyria && chmod 755 /usr/local/bin/spyria
ARG SPYRIA_VERSION=
ENV SPYRIA_VERSION=${SPYRIA_VERSION}
WORKDIR /workspace/project
EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/spyria-agent"]
