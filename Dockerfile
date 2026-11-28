# Pin the Node.js version so builds are reproducible. Bump deliberately for security releases.
ARG NODE_VERSION=26.13.1
# Pin pnpm too: newer releases fail installs on unapproved dependency build scripts.
ARG PNPM_VERSION=10.28.0
# Bun compiles the command line client. Keep in step with .github/workflows/tests.yml.
ARG BUN_VERSION=1.4.4

# Stage 1: Dependencies
FROM node:${NODE_VERSION}-alpine AS deps
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
# Need all dependencies for build
RUN pnpm install --frozen-lockfile

# Stage 2: Builder
FROM node:${NODE_VERSION}-alpine AS builder
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Builds the self-contained Nitro server output into .output
RUN pnpm build

# Stage 3: Command line client, compiled into one executable.
# It runs on the build machine and cross-compiles for the image's architecture,
# so Bun never has to run under emulation when building the arm64 image. The
# dependencies come from the deps stage, which installed the WebRTC addon for
# the image's architecture.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-alpine AS cli
ARG TARGETARCH
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY cli ./cli
COPY src ./src
COPY scripts/build-cli.mjs ./scripts/build-cli.mjs
RUN case "$TARGETARCH" in \
      amd64) arch=x64 ;; \
      arm64) arch=arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && bun scripts/build-cli.mjs --target "bun-linux-${arch}-musl"

# Stage 4: Runner
FROM node:${NODE_VERSION}-alpine AS runner
WORKDIR /app

ENV NODE_ENV production
ENV PORT 3000

# Only copy the Nitro output (it bundles its server dependencies and public assets)
COPY --from=builder /app/.output ./.output
# The command line client: `docker exec <container> filepizza send ...`
COPY --from=cli /app/dist/filepizza /usr/local/bin/filepizza

USER node
EXPOSE 3000
# Uses the Nitro server
CMD ["node", ".output/server/index.mjs"]
