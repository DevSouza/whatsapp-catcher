FROM node:24-alpine

LABEL org.opencontainers.image.title="whatsapp-catcher" \
      org.opencontainers.image.description="Simulador leve da WhatsApp Cloud API para desenvolvimento local (estilo mailcatcher)" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY package.json ./
COPY src ./src
# diretório do estado persistido (monte um volume aqui; WACATCH_DATA_FILE=/data/state.json)
RUN mkdir -p /data && chown node:node /data
ENV PORT=4004 HOST=0.0.0.0 NODE_ENV=production
EXPOSE 4004
USER node
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:4004/_admin/health || exit 1
CMD ["node", "src/index.js"]
