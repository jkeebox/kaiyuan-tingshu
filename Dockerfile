# syntax=docker/dockerfile:1
# 多阶段构建：纯静态 Go 二进制，最终镜像 FROM scratch，无 Node/ffmpeg 依赖
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
ARG TARGETOS TARGETARCH
ARG APPVER=dev
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
  -ldflags "-s -w -X main.AppVersion=$APPVER -X main.BuildID=$APPVER" \
  -o /kaiyuan-tingshu .

FROM scratch
LABEL org.opencontainers.image.title="kaiyuan-tingshu"
COPY --from=build /kaiyuan-tingshu /kaiyuan-tingshu
ENTRYPOINT ["/kaiyuan-tingshu"]
