# The skill's backend, compiled ahead of time: `bun compile` type-checks the TypeScript sources and
# turns them into one native executable, which uses less memory and starts faster than running the
# sources on Bun's JIT. Dokploy builds this on stein-cloud from the repo, so the executable is built
# for the host it runs on; the Cloudflare Tunnel reaches it through Traefik.
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock ./
# Dev dependencies too: the compiler type-checks with @types/bun.
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN bun compile src/server.ts --outfile /app/server

# alpine 3.24.4, the release oven/bun:1.5.0-alpine is built on. The executable links musl and the
# C++ runtime, so those two libraries come from the build image, with no package install.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
COPY --from=build /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/
RUN adduser -D -H -u 1000 skill
# NODE_ENV is fixed to production in the executable at build time.
ENV PORT=8080
COPY --from=build /app/server /usr/local/bin/alexa-biblia-jw
USER skill
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
CMD ["alexa-biblia-jw"]
