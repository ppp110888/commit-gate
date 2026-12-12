FROM node:24-alpine

WORKDIR /app

# 魔搭 Docker 创空间要求服务监听 7860；本地可用 PORT 覆盖。
ENV PORT=7860

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public
COPY data/dataset.json ./data/dataset.json

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" > /dev/null || exit 1

CMD ["npx", "tsx", "src/server/main.ts"]
