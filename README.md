# 开元听书 · kaiyuan-tingshu

自用的本地有声书库：**多库 / 增量扫描 / 标签解析 / 断点续播 / 三套配色**。后端是单个静态 Go 二进制，前端是内嵌的单页播放器，无外部依赖、不需要数据库服务，也不需要 Node 或 ffmpeg。

1.1.5 起后端用 Go 重写：纯 Go 解析 MP3 标签与逐帧时长，Docker 镜像约 11 MB，飞牛 fpk 安装包约 5–6 MB。

最初是给飞牛 fnOS 商店做的应用（fpk），这里放的是同一份代码的 **Docker 版**，任何有 Docker 的机器都能跑。

## 一键跑起来

```bash
docker run -d --name kaiyuan-tingshu \
  --restart unless-stopped \
  -p 10800:10530 \
  -v /vol1/1000/AudioBook:/media/audiobook \
  -v kaiyuan-tingshu-data:/app/data \
  -e TZ=Asia/Shanghai \
  ghcr.io/jkeebox/kaiyuan-tingshu:1.1.5
```

打开 `http://<你的NAS或服务器IP>:10800`，首次打开先设置访问密码。首次启动会自动建库「有声书」，把音频文件丢进宿主机的 `/vol1/1000/AudioBook`，点「增量扫描」就出现在剧集目录里。

支持格式：mp3 / flac / ogg / m4a / wav / opus / aac / ape / wma（标签与时长由 Go 直接解析，无需 ffmpeg）。

> 镜像为多架构清单（amd64 + arm64）：`ghcr.io/jkeebox/kaiyuan-tingshu:1.1.5` 同时适用于 Intel/AMD NAS、ARM NAS、Apple 芯片与树莓派类设备。飞牛商店包分 x86 与 ARM 两个安装包，版本号同为 1.1.5。

## docker compose

```yaml
services:
  kaiyuan-tingshu:
    image: ghcr.io/jkeebox/kaiyuan-tingshu:1.1.5
    container_name: kaiyuan-tingshu
    restart: unless-stopped
    ports:
      - "10800:10530"
    environment:
      TZ: Asia/Shanghai
      KY_DEFAULT_LIB: /media/audiobook
      KY_AUTO_SCAN: "1"
    volumes:
      - /vol1/1000/AudioBook:/media/audiobook
      - kaiyuan-tingshu-data:/app/data

volumes:
  kaiyuan-tingshu-data:
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `10530` | 监听端口 |
| `DATA_DIR` | `/app/data` | SQLite 库与数据目录（务必挂卷持久化） |
| `KY_DEFAULT_LIB` | 空 | 默认媒体库根目录（容器内路径） |
| `KY_AUTO_SCAN` | 空 | 设为 `1` 时启动后自动跑一次增量扫描 |
| `KY_AUTO_SCAN_MIN` | 空 | 兼容旧 compose：大于 0 时开启自动扫描并设置间隔分钟数 |
| `KY_SOCKET` | 空 | 飞牛 fnOS 网关用的 unix socket 路径；普通 Docker 不用设 |
| `KY_BASE` | 空 | 反代前缀，如 `/app/kaiyuan-tingshu`；挂在子路径下时设置 |
| `KY_HOST_LIB` | 空 | 只在界面上显示给用户看的宿主机目录，如 `/vol1/1000/AudioBook` |
| `KY_CFG_DIR` | `/app/cfg` | 应用内改目录时写入的配置目录 |

## 目录与数据

- 音频：你自己指定的宿主目录，挂到 `/media/audiobook`。
- 库文件：`/app/data/kaiyuan-tingshu.db`（SQLite），删掉它等于清空扫描记录，音频文件不受影响。
- 从 Node 版升级无需迁移：Go 版直接打开同一个数据库文件，旧库文件名（`kaiyuan-music.db` / `music-next.db`）也会自动改名沿用。

## 自己构建

```bash
git clone https://github.com/jkeebox/kaiyuan-tingshu.git
cd kaiyuan-tingshu
docker build --build-arg APPVER=1.1.5 -t kaiyuan-tingshu:local .
```

也可以直接用 Go 构建（CGO 关闭，纯静态）：

```bash
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.AppVersion=1.1.5" -o kaiyuan-tingshu .
```

## 说明

- 接口很朴素：`/api/libraries`、`/api/tracks`、`/api/scan`、`/api/play-state` 等，详见各 `.go` 文件。
- 界面是单文件 `web/index.html`，通过 `go:embed` 内嵌进二进制，无构建步骤、无 CDN 依赖，离线可用。

## 更新记录

### v1.1.5（2027-01-01）

方向调整：从「优先实现功能」转向「程序优化与轻应用结构」。

- **后端 Go 重写**：单个静态二进制，纯 Go 解析 MP3 标签与逐帧时长，去掉 Node 运行时与 ffmpeg。
- **体积大幅下降**：Docker 镜像从约 306 MB 降至约 11 MB，飞牛 fpk 从约 112 MB 降至约 5 MB（x86 5.1 MB / ARM 4.7 MB），全部代码约 5300 行。
- **响度增益真正生效**：0/3/6/9/12 dB 逐档实测净提升约 +3.0/+5.9/+8.5/+11.3 dB，输出峰值软限幅不超过满幅；增益只在播放链路实时计算，不改动 NAS 上的原文件。
- **锁屏自动降级**：音频图被系统挂起且无法恢复时自动切直通续播，回到前台自动恢复增益，不需要手动开关。
- **移除标准化副本第二音频目录**：播放一律使用原始文件，应用不再额外生成音频目录（`KY_NORM_ROOT` / `NORM_ROOT` 已废弃）。
- **外网/弱网更稳**：下一集预取在缓冲不足或弱网时自动让路；播放中转圈断流按原进度自动重连续播（最多 5 次、间隔退避），缓冲恢复后补做预取；「已加入离线缓存」按真实缓存状态显示。
- 界面、交互、播放、断点续播、访问密码与全部设置项保持不变；直接打开旧数据库，播放记录与曲目 ID 不丢。

### v1.1.4（2026-12-31）

- **列表跟随正在播放的集数**：播到第 259 集不会再停在第 1 集的页面，列表自动翻到当前集并高亮；列表与播放脱节时右下角出现「回到正在播放」，一点回到当前集。
- **误触切集可撤销**：切到别的集后 10 秒内提示「已切到第 N 集（x:xx 处可回）· 回到第 M 集」，点了原集原进度接上。
- **每集进度本机记忆**：手动切集、刷新页面、换入口都能接着上一处往下听。
- **选集「跳转」不再像没反应**：点击即收起抽屉并提示「正在跳转到第 N 集…」，按钮置灰防连点，请求 15 秒超时后明确提示失败。
- **集数输入框按库总集数封顶**：输入 9999 自动落到 499 并提示「本库最多 499 集」，越界不再被拒。
- **弱网/WebView 播不出声兜底**：响度增益建不起音频图时自动改直通播放，并带卡播看门狗（进度 16 秒不动先尝试恢复，仍不动则回直通）。
- **升级沿用旧库**：升级安装自动迁移旧库（`kaiyuan-music.db` / `music-next.db`），播放进度与曲目 ID 不丢。
