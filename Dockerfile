# LicitAI en Docker. La misma imagen sirve para la app web y para el bot remoto:
#   bot (por defecto): node src/bot-remoto.js   ·   web: node src/server.js
# Ver BOT-REMOTO.md y docker-compose.yml.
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
 && apt-get install -y --no-install-recommends tzdata xvfb \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && mkdir -p /data && chown node:node /data

# Código, interfaz y marca de la copia del cliente (marca/, si existe)
COPY . .

USER node
VOLUME /data
CMD ["node", "src/bot-remoto.js"]
