# Imagens do espelho oficial no Amazon ECR Public, sem o limite de downloads do Docker Hub (BE-133).

# ---- build: compila o TypeScript ----
FROM public.ecr.aws/docker/library/node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- deps: só dependências de produção ----
FROM public.ecr.aws/docker/library/node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime ----
FROM public.ecr.aws/docker/library/node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node migrations ./migrations
# BE-142: a imagem leva a configuração da própria versão, e o deploy.sh a copia para o servidor.
COPY deploy ./deploy
COPY docker/init.sql ./deploy/init.sql
# Commit da versão, mostrado no /health. Por último, para não invalidar o cache das camadas acima.
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3000
# BE-008: o /health responde em ~1 s mesmo com o banco fora (503), então 3 s de timeout bastam.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/health" || exit 1
CMD ["node", "dist/server.js"]
