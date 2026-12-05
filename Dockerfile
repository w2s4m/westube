FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 ffmpeg ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp
WORKDIR /srv
COPY server/ ./server/
COPY app/ ./app/
ENV YTDLP_BIN=yt-dlp
CMD ["node", "server/server.js"]
