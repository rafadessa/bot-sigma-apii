FROM node:20-slim

# Instala dependências do sistema e o Xvfb (Display Virtual para rodar Chromium com headless: false)
RUN apt-get update && apt-get install -y \
    xvfb \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install

# Instala o binário do Playwright Chromium
RUN npx playwright install chromium

COPY . .

# Comando de arranque com Xvfb ativo na porta de display :99
CMD ["sh", "-c", "Xvfb :99 -screen 0 1280x800x24 & export DISPLAY=:99 && npm start"]
