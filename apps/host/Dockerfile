FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
RUN bun build --compile --minify src/main.ts --outfile rootfs/usr/local/bin/spyria-host && mkdir -m 1777 rootfs/state \
  && install -D -m 644 /etc/ssl/certs/ca-certificates.crt rootfs/etc/ssl/certs/ca-certificates.crt

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
ARG SPYRIA_IMAGES= SPYRIA_VERSION=
COPY --from=build /build/rootfs/ /
ENV SPYRIA_IMAGES=${SPYRIA_IMAGES} SPYRIA_VERSION=${SPYRIA_VERSION}
USER 65532
ENTRYPOINT ["/usr/local/bin/spyria-host"]
