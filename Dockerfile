FROM node:22-alpine

LABEL org.opencontainers.image.source="https://github.com/midicowbell/steam-card-farmer"

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app
USER node
VOLUME ["/app/data"]

CMD ["node", "src/index.js"]
