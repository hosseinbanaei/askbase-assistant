FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY migrations ./migrations
COPY web ./web
COPY sample-kb ./sample-kb
ENV NODE_ENV=production DATA_DIR=/data PORT=8790
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8790
HEALTHCHECK CMD node -e "fetch('http://localhost:8790/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.ts"]
