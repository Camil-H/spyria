FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build
WORKDIR /build
COPY apps/cli ./apps/cli
COPY deploy ./deploy
ARG SPYRIA_VERSION=dev
RUN bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --minify \
    --define "process.env.SPYRIA_CLI_VERSION=\"$SPYRIA_VERSION\"" apps/cli/src/main.ts --outfile rootfs/usr/local/bin/spyria \
  && mkdir -p rootfs/release && cp deploy/compose.prod.yml rootfs/release/compose.yml \
  && cp deploy/bifrost.json deploy/Caddyfile rootfs/release/ && mkdir -m 1777 rootfs/state

FROM docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker

FROM ghcr.io/sigstore/cosign/cosign:v2.6.1@sha256:68839b7f13dac5a6744a5d8818e984dd39183374e37855c19e14d623d9bc9037 AS cosign

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
ARG SPYRIA_IMAGES=
COPY --from=build /build/rootfs/ /
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
COPY --from=ghcr.io/opentofu/opentofu:1.10.6@sha256:879a73a0ee45132abf1b26583e3ab3a1e5443157a13b460114578d13dbe40b6e /usr/local/bin/tofu /usr/local/bin/tofu
ENV SPYRIA_IMAGES=${SPYRIA_IMAGES} HOME=/tmp DOCKER_CONFIG=/tmp/.docker
ENTRYPOINT ["/usr/local/bin/spyria"]
CMD ["updater"]
