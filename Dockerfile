FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/examples ./examples
COPY server.mjs README.md ./
ENV NODE_ENV=production
ENV PORT=3010
EXPOSE 3010
CMD ["node", "--max-old-space-size=3072", "server.mjs"]
