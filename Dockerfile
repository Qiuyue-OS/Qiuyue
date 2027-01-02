FROM node:24-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY sdk/ ./sdk/
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
COPY packages/ ./packages/
COPY scripts/ ./scripts/
COPY test/compiled-prompts.test.mjs ./test/compiled-prompts.test.mjs
RUN npm run build && npm run test:built-prompts && npm run build:apps

# The SDK is already compiled. The root postinstall needs the dev-only TypeScript compiler.
RUN npm ci --omit=dev --ignore-scripts && npm run test:built-prompts

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ARG INSTALL_FFMPEG=1
RUN if [ "$INSTALL_FFMPEG" = "1" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ffmpeg \
      && rm -rf /var/lib/apt/lists/*; \
    fi
RUN install -d -m 0700 -o node -g node /data /run/qiuyue-vault

COPY --chown=node:node --from=builder /app/node_modules/ ./node_modules/
COPY --chown=node:node --from=builder /app/sdk/app-sdk/package.json /app/sdk/app-sdk/LICENSE /app/sdk/app-sdk/README.md ./sdk/app-sdk/
COPY --chown=node:node --from=builder /app/sdk/app-sdk/dist/ ./sdk/app-sdk/dist/
COPY --chown=node:node --from=builder /app/dist/ ./dist/
COPY --chown=node:node --from=builder /app/output/apps/ /app/bundled-apps/
COPY --chown=node:node package.json config.example.json credentials.example.json persona.example*.md LICENSE THIRD_PARTY_NOTICES.md ./

ENV NODE_ENV=production \
    QIUYUE_BUNDLED_APPS_DIR=/app/bundled-apps
USER node
EXPOSE 8848
ENTRYPOINT ["node", "dist/cli.js"]
