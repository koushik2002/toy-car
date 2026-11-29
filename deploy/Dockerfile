FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY public ./public
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production
ENV PORT=3001
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends nginx ca-certificates util-linux \
    && rm -rf /var/lib/apt/lists/* && rm -f /etc/nginx/sites-enabled/default
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node server ./server
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/start-container.sh /usr/local/bin/start-tiny-kars
COPY --from=build /app/dist/ /usr/share/nginx/html/
EXPOSE 8080
CMD ["bash", "/usr/local/bin/start-tiny-kars"]
