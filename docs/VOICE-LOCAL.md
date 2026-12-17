# 用本机模型说话（不要云端钥匙）

这份说明给想知道「怎么让这块仪表盘用我自己电脑上的模型听我说话、回我话」的人。上游仓库没有这一档，是本 fork 加的（工单 #3）。

## 三步上手

1. 确认本机模型服务在跑：`lsof -iTCP:8001 -sTCP:LISTEN -n | tail -1`
   你会看到一行 `python3 ... 127.0.0.1:8001 (LISTEN)`，说明模型服务活着。
2. 在 `.env` 里写一行开关：`GEV_LOCAL_VOICE_URL=http://127.0.0.1:8001`
   （用 Docker 跑的写 `http://host.docker.internal:8001`，容器里的 127.0.0.1 是容器自己）
   成功长什么样：打开 http://localhost:4173/api/local-voice/status ，返回里有 `"configured":true`。
3. 打开页面，按右下角麦克风说话。这台机器上跑的独立版默认就是 `Local`，不用再选
   （12-17 改的：没手动选过时优先本机；你一旦在设置里选过别家，就照你选的记着）。
   成功长什么样：卡片显示 `AI AGENT LISTENING`，说完停顿后它念出答案。

## 说话时机器里发生了什么

```mermaid
flowchart LR
  M[你的麦克风] --> A[应用的小服务器]
  A --> S[听写模型<br/>Qwen3-ASR]
  S --> T[字＋地图工具清单]
  T --> Q[问答模型<br/>Qwen3-Omni]
  Q --> V[配音模型<br/>Qwen3-TTS]
  V --> E[扬声器]
```

看图三句话：录音先交给听写模型变成字，字带着「能调哪些地图功能」的清单交给问答模型。问答模型要么直接答，要么先要一张图或一批航班数据再答。答案交给配音模型念出来，全程不联网、不出这台机器。

## 什么时候升级成整场对话

```mermaid
flowchart TD
  S[按下麦克风] --> C{全能模型<br/>已在内存里?}
  C -- 是 --> F[整场对话:一条一直开着的通道<br/>你随时能打断它]
  C -- 否 --> H[一来一回:你说完它才说]
  F -- 模型被卸载 --> H
```

看图三句话：状态口会提前告诉页面全能模型在不在内存里，在就直接走整场对话。不在就走一来一回的稳妥路子，功能一样只是不能打断。模型被自动卸载后会自动退回一来一回，不用你管。

## 常见问题

| 症状 | 原因 | 怎么办 |
| --- | --- | --- |
| 菜单里没有 Local 这一项 | `.env` 里没写 `GEV_LOCAL_VOICE_URL`，或写完没重启开发服务器 | 补那一行，重启（改 `.env` 必须重启才生效） |
| 状态口报 `local model is unreachable` | 容器里把地址写成了 `127.0.0.1` | 改成 `http://host.docker.internal:8001` |
| 状态口报 `... is not loaded yet` | 路是通的，模型还没被叫起来 | 先按一次麦克风，或去 oMLX 窗口把它加载上 |
| 配音是英文腔调念中文 | 音色与模型不搭 | 改 `.env` 的 `GEV_LOCAL_TTS_VOICE`（默认 `serena`） |
| 回答慢到十几秒 | 第一次要把模型从磁盘搬进内存 | 只有第一次慢；后续同一模型几秒内回 |
| 说完没反应，卡片写着 `VOICE UNAVAILABLE` | 浏览器没给麦克风权限 | 地址栏左边把麦克风设成允许，刷新 |
| 卡片写「此请求所需步骤过多」 | 本机模型一句话只点一个工具，问得又宽（要镜头又要情况），八次用完还没说完 | 一次只问一件事；12-17 起本机这条额外带了两句约束（够用就停、别重复点同一个工具），实测同一句「把镜头拉到成田机场说说异常」从九轮不收口变成两轮说完 |
| 你说中文，它用英文回答 | 给模型的说明书是英文写的，本机模型照着说明书的语言答 | 12-17 起本机的请求末尾加了一句「用对方最后那句话的语言回答，这段要被念出来」；实测同一个问题从 `fly_to_location("Tokyo Narita Airport")` 变成 `fly_to_location("成田机场")`，回答也是中文 |

## 内存账（本机实测）

| 模型 | 干什么 | 磁盘 |
| --- | --- | --- |
| Qwen3-ASR-1.7B-8bit | 听写 | 约 2 GB |
| Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit | 配音 | 约 1 GB |
| Qwen3-Omni-30B-A3B-Instruct-4bit | 问答＋整场对话 | 约 18 GB |

本机聊天岗的权重有 101 GB，内存空闲不足三成时别把它设成问答模型（改 `GEV_LOCAL_CHAT_MODEL` 就能换）。

## 追平上游时会撞哪里

只有两处：`server/standalone/vite.config.js` 里那一行 `localVoicePlugin()`，和提供方菜单里的 `Local` 一项。其余全在独立新文件里（`server/standalone/local-voice*.js`、`src/voice/local*.js`），上游不会动它们。

## 细节去哪查

- 工单：`tankerwng2/gods-eye-view` #3（含实测数字与测试用例清单）
- 代码：`server/standalone/local-voice.js`（四条口＋一条长连接）、`src/voice/localSession.js`（页面这一侧的会话）
- 包边界名册：`scripts/package-boundaries.json`（新文件必须登记，否则 `npm run check:boundaries` 会红）
