FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
# Supabase pooler memakai CA internal Supabase. Tanpa CA ini, verifikasi TLS
# penuh gagal dengan SELF_SIGNED_CERT_IN_CHAIN. Sertifikat ini publik.
ENV NODE_EXTRA_CA_CERTS=/app/certs/supabase-root-2021.crt
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node certs ./certs
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
