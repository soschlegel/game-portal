FROM node:24-alpine
RUN apk add --no-cache git tar && mkdir /data && chown node:node /data
WORKDIR /app
COPY package.json games.json ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production NODE_NO_WARNINGS=1 DATA_DIR=/data PORT=8080 DROP_ROOT=1
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "src/server.js"]
