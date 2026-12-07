FROM oven/bun:1.4.4-slim AS build
WORKDIR /build
COPY apps/cli ./apps/cli
COPY deploy ./deploy
ARG SPYRIA_VERSION=dev
RUN bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --minify \
    --define "process.env.SPYRIA_CLI_VERSION=\"$SPYRIA_VERSION\"" apps/cli/src/main.ts --outfile rootfs/usr/local/bin/spyria \
  && mkdir -p rootfs/release && cp deploy/compose.prod.yml rootfs/release/compose.yml \
  && cp deploy/bifrost.json deploy/Caddyfile rootfs/release/ && mkdir -m 1777 rootfs/state

FROM docker:29-cli AS docker

FROM ghcr.io/sigstore/cosign/cosign:v2.6.1 AS cosign

FROM ghcr.io/opentofu/opentofu:1.10.6 AS tofu

FROM gcr.io/distroless/cc-debian12:nonroot
ARG SPYRIA_IMAGES=
COPY --from=build /build/rootfs/ /
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu
ENV SPYRIA_IMAGES=${SPYRIA_IMAGES} HOME=/tmp DOCKER_CONFIG=/tmp/.docker
ENTRYPOINT ["/usr/local/bin/spyria"]
CMD ["updater"]
