FROM node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server ./server
COPY public ./public

RUN mkdir -p /media

ENV PORT=3000
ENV MEDIA_ROOT=/media
ENV NODE_ENV=production

EXPOSE 3000

CMD ["node", "server/index.js"]
