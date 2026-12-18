# Apify Playwright + Node.js base image (includes Chromium)
FROM apify/actor-node-playwright-chrome:20

COPY package*.json ./
RUN npm install --include=dev

COPY . ./

CMD ["node", "src/main.js"]
