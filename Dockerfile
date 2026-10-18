# Bot remoto de LicitAI: navegador Chromium + bot, sin la app web.
# Se conecta a la web por HTTPS (WEB_URL + BOT_TOKEN). Ver BOT-REMOTO.md.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    TZ=America/Santiago \
    DATA_DIR=/data \
    HEADLESS=true \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY package.json package-lock.json ./
# Dependencias + Chromium con las librerías del sistema que necesita (la versión exacta de playwright del package-lock)
RUN npm ci --omit=dev \
 && npx playwright install --with-deps chromium \
 && apt-get install -y --no-install-recommends tzdata \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && mkdir -p /data && chown node:node /data

COPY src ./src

USER node
VOLUME /data
CMD ["node", "src/bot-remoto.js"]
