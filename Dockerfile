FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js billing.js carrier.js db.js ai.js leadpages.js ./
COPY public ./public
EXPOSE 3000
CMD ["node", "server.js"]
