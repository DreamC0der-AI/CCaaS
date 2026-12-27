# The chat demo as an image of its own, for a server (deploy/updater). To try it on your own
# machine none is needed: compose.yaml mounts this folder into a plain Node image.
FROM node:22-alpine
ENV NODE_ENV=production CHAT_HOST=0.0.0.0 CHAT_PORT=8790 CHAT_DATA_DIR=/data
WORKDIR /app
COPY application.json *.mjs ./
COPY public ./public
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8790
VOLUME /data
CMD ["node", "server.mjs"]
