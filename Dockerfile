FROM node:22-alpine
# ffprobe：标签解析用（真实时长 / 标题 / 作者 / 专辑 / 音轨号）
RUN apk add --no-cache ffmpeg tzdata
ENV TZ=Asia/Shanghai
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
ENV DATA_DIR=/app/data PORT=10530
EXPOSE 10530
CMD ["node", "src/server.mjs"]
