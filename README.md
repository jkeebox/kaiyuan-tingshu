# 开元听书 · kaiyuan-tingshu

自用的本地有声书库：**多库 / 增量扫描 / ID3 标签解析 / 断点续播 / 三套配色**，一个 Node 服务 + 一个单页播放器，没有外部依赖，不需要数据库服务。

最初是给飞牛 fnOS 商店做的应用（fpk），这里放的是同一份代码的 **Docker 版**，任何有 Docker 的机器都能跑。

## 一键跑起来

```bash
docker run -d --name kaiyuan-tingshu \
  --restart unless-stopped \
  -p 10800:10530 \
  -v /vol1/1000/AudioBook:/media/audiobook \
  -v kaiyuan-tingshu-data:/app/data \
  -e TZ=Asia/Shanghai \
  ghcr.io/jkeebox/kaiyuan-tingshu:1.1.4
```

打开 `http://<你的NAS或服务器IP>:10800` 即可。首次启动会自动建库「有声书」，把音频文件丢进宿主机的 `/vol1/1000/AudioBook`，点「增量扫描」就出现在剧集目录里。

支持格式：mp3 / flac / ogg / m4a / wav / opus / aac / ape / wma（容器内已装 ffmpeg，用于读取时长与内嵌标签）。

> 镜像分架构：`ghcr.io/jkeebox/kaiyuan-tingshu:1.1.4` 为 amd64（Intel/AMD NAS、普通服务器），`ghcr.io/jkeebox/kaiyuan-tingshu:1.1.4-arm64` 为 arm64（ARM 架构 NAS、Apple 芯片、树莓派类设备）。飞牛商店包同样分 x86 与 ARM 两个安装包，版本号同为 1.1.4。

## docker compose

```yaml
services:
  kaiyuan-tingshu:
    image: ghcr.io/jkeebox/kaiyuan-tingshu:1.1.4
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
| `DATA_DIR` | `/app/data` | SQLite 库与配置目录（务必挂卷持久化） |
| `KY_DEFAULT_LIB` | `/media/audiobook` | 默认媒体库根目录（容器内路径） |
| `KY_AUTO_SCAN` | 空 | 设为 `1` 时启动后自动跑一次增量扫描 |
| `KY_SOCKET` | 空 | 飞牛 fnOS 网关用的 unix socket 路径；普通 Docker 不用设 |
| `KY_BASE` | 空 | 反代前缀，如 `/app/kaiyuan-tingshu`；挂在子路径下时设置 |
| `KY_HOST_LIB` | 空 | 只在界面上显示给用户看的宿主机目录，如 `/vol1/1000/AudioBook` |
| `KY_CFG_DIR` | `/app/cfg` | 应用内改目录时写入的覆盖配置目录 |

## 目录与数据

- 音频：你自己指定的宿主目录，挂到 `/media/audiobook`。
- 库文件：`/app/data`（`library.db` 等），删掉它等于清空扫描记录，音频文件不受影响。

## 自己构建

```bash
git clone https://github.com/jkeebox/kaiyuan-tingshu.git
cd kaiyuan-tingshu
docker build -t kaiyuan-tingshu:local .
```

## 说明

- 本项目代码来自作者自用需求（上下班路上听书），接口很朴素：`/api/libraries`、`/api/tracks`、`/api/scan`、`/api/play-state` 等，详见 `src/server.mjs`。
- 界面是单文件 `web/index.html`，无构建步骤、无 CDN 依赖，离线可用。

## 更新记录

### v1.1.4（2026-12-31）

- **列表跟随正在播放的集数**：播到第 259 集不会再停在第 1 集的页面，列表自动翻到当前集并高亮；列表与播放脱节时右下角出现「回到正在播放」，一点回到当前集。
- **误触切集可撤销**：切到别的集后 10 秒内提示「已切到第 N 集（x:xx 处可回）· 回到第 M 集」，点了原集原进度接上。
- **每集进度本机记忆**：手动切集、刷新页面、换入口都能接着上一处往下听。
- **选集「跳转」不再像没反应**：点击即收起抽屉并提示「正在跳转到第 N 集…」，按钮置灰防连点，请求 15 秒超时后明确提示失败。
- **集数输入框按库总集数封顶**：输入 9999 自动落到 499 并提示「本库最多 499 集」，越界不再被拒。
- **弱网/WebView 播不出声兜底**：响度增益建不起音频图时自动改直通播放，并带卡播看门狗（进度 16 秒不动先尝试恢复，仍不动则回直通）。
- **升级沿用旧库**：数据库文件名改为 `kaiyuan-tingshu.db`，升级安装自动迁移旧库（`kaiyuan-music.db` / `music-next.db`），播放进度与曲目 ID 不丢。

### v1.1.3（2026-12-31）

- **接口前缀不再靠页面路径猜**：新增服务端注入 + 运行时探测（把候选前缀逐个打 `/api/ver`，第一个回 JSON 的即真前缀）。飞牛网关 `/app/<应用>/`、桌面图标转发 `/app/link-<应用>/`、Docker 面板的代理路径三种入口都能正确取数；登录页同样自适应，登录按钮不再打空。
- **响度增益 0–12 dB**（Web Audio 增益 + 限幅，只提播放端电平，不动原文件）；听书不再比音乐小一截。
- **音源切换**：响度标准化副本 / 原始未处理，没有标准化副本时自动隐藏该按钮；离线缓存与预取都跟随所选音源。
- **下一章预取**：切歌前把下一集备好，`ended`/片尾跳过时同步换源，章节之间零等待。
- **无用户手势不起播**：恢复进度、页面唤醒都不会自动出声，需一次点击解锁；`mediaSession` 的 `play` 处理器同样先查手势。
- **锁屏继续播放开关**：开启后跳过网页增益链路，减少手机 WebView 锁屏断音。
- **前端版本自检**：`/api/ver` 返回页面 build 号，脚本更新后自动重载一次，不必手动刷新。
- 服务端新增 `GET /api/ver`（公开，供前缀探测与版本自检）与可选 `KY_NORM_ROOT`（标准化副本目录，不设则全部播原始音源）；其余鉴权与单网关入口策略不变。

### v1.1.2（2026-12-30）

- 定时自动扫描：按 `settings` 的 `auto_scan_enabled / auto_scan_interval_min / auto_scan_mode`（默认开启、30 分钟、增量）自动把新放进库目录的文件入库；打包版首次启动会把它置为开启，用户在设置里关掉后不会被重启覆盖。
- 「增量扫描」也会检测文件是否还在：删除或改名的剧集直接标为「失效」，不再留下点了播不出的幽灵条目（此前只有「一致性校验」做失效检测）。
- 「继续收听」卡片显示真实断点：刚打开或暂停后重开时不再恒显示 `0:00`，播放中也会跟着走。
- 界面版本号改为读取 `package.json`，不再写死「2.0」。

### v1.1.1（2026-12-30）

- 修复网关子路径下「页面能开、按钮全哑」：应用被平台网关挂在 `/app/<应用名>/` 前缀下时，前端按当前页面的目录前缀拼接所有接口地址（`/api/...`、音频流地址、诊断上报），并做幂等处理——转发层已经带过一次前缀的地址不会再被拼第二次；端口直连与网关入口两种方式都能正常取数与播放。
- 服务端同时兼容带前缀的请求（剥掉 `/app/<应用名>` 再按原路由处理），便于反代或转发层不改写路径时也能工作。

### v1.1.0（2026-12-30）

- 锁屏 / 后台继续播放：播放时申请屏幕唤醒锁（Wake Lock），听书期间屏幕不自动熄灭；接入 Media Session（曲目信息、上一集/下一集/暂停/快进快退），锁屏或切到后台后音频继续播放，锁屏界面可直接控制，暂停或播完自动释放唤醒锁。
- 安卓/鸿蒙浏览器若把网页音频接入 Web Audio 增益链路，锁屏时系统会挂起 AudioContext 导致断音；Docker 版默认不做网页增益（可用服务端标准化音源），飞牛商店版不提供网页增益，因此锁屏可继续播放。

