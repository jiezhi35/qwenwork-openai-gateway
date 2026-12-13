# QwenWork -> OpenAI 兼容网关

> v1.1.1 — IPv4/IPv6 双栈监听；修复「改了 config 还是只监听 IPv4」的问题。

> 把「千问办公 QwenWorkCN」的模型服务反向代理成本机标准 OpenAI 端口。
> 零依赖（只要 Node 18+），Windows / macOS / Linux 同源可跑。

```
GET  /v1/models               17 个模型
POST /v1/chat/completions     OpenAI 原生 + SSE
POST /v1/messages             Anthropic 原生透传
POST /v1/responses            OpenAI Responses 透传
GET  /v1/balance              账号余额
```

把「千问办公 QwenWorkCN」（阿里千问办公会员套餐）背后的模型服务，
包装成一个本机常驻的标准 OpenAI HTTP 端口。任何支持自定义 OpenAI base_url 的
客户端都能直接接进来：Cherry Studio / ChatBox / LobeChat / OpenWebUI / Cline /
Roo / Continue / Dify / LangChain / OpenAI SDK ...

## 平台支持

| 平台 | 网关本体 | 宿主凭据（auth-v2.dat）自动解密 |
|---|---|---|
| Windows | ✅ | ✅ DPAPI 自动解 |
| macOS | ✅ | ⚠️ 需手动提供 masterkey.hex |
| Linux | ✅ | ⚠️ 需手动提供 masterkey.hex |

网关本体是纯 Node，任何平台都能跑。自动解密那一步依赖 Windows DPAPI
（`ProtectedData.Unprotect` + Electron safeStorage 的 `os_crypt.encrypted_key`），
非 Windows 平台把解出的主密钥（64 位 hex）写进本目录 `masterkey.hex` 即可，
后续逻辑完全一样。

## 监听地址与双栈（v1.1.1 新增）

Node 在 Windows 上 `server.listen(port, '0.0.0.0')` **只绑 IPv4**，IPv6 完全连不上
（`netstat` 里只有 `0.0.0.0:18200`，没有 `[::]:18200`）。v1.1.1 起改成：

| config.listen | 实际 bind | 结果 |
|---|---|---|
| `"0.0.0.0"` / `"*"` / `"::"` / `"[::]"` | `::` | **IPv4 + IPv6 双栈**（Windows/Linux 均如此） |
| 同上但 `"ipv6": false` | `0.0.0.0` | 只绑 IPv4 |
| 具体地址如 `"192.168.10.20"` | 原样 | 只绑该地址 |

`::` 绑不上时（`EAFNOSUPPORT` / `EADDRNOTAVAIL` / `EPROTONOSUPPORT`）自动回退 `0.0.0.0`，不会崩。

启动横幅会打印所有可用地址：

```
  bind     : :::18200  (IPv4 + IPv6 双栈)
  base_url : http://0.0.0.0:18200/v1
    - LAN    http://192.168.10.20:18200/v1
    - IPv6   http://[2409:8a20:56d3:410:...]:18200/v1
  api_key  : sk-qwenwork-...
```

日志里也有对应字段：`{"listen":"0.0.0.0:18200","bindHost":"::","dualStack":true}`

验证双栈是否真的通了：

```bash
curl -s http://127.0.0.1:18200/healthz   # IPv4 回环
curl -s http://[::1]:18200/healthz       # IPv6 回环
curl -s http://<局域网IP>:18200/healthz   # 局域网
```

三个都 200 才算真通。只有前两个通 = 防火墙拦了（Windows 上 `Public` profile 默认开启且无放行规则，把网卡改成 `Private` 或加一条 `New-NetFirewallRule -DisplayName "QwenWork GW 18200" -Direction Inbound -LocalPort 18200 -Protocol TCP -Action Allow`）。

## 一句话接入

```
base_url : http://127.0.0.1:18200/v1       （本机）
            http://<局域网IP>:18200/v1     （局域网其他设备）
            http://[<IPv6地址>]:18200/v1   （IPv6，v1.1.1 起支持）
api_key  : <首次启动自动生成的 apiKey>
model    : flash | pro | qwen4-max | deepseek-flash | glm-5.4 | kimi-k3.1-pro ...（17 个，见下）
```

## 原理（为什么能白嫖）

QwenWorkCN 客户端本身并不持有模型 API key，它每次开对话前会拿自己的登录态
去网关换一把 2 小时有效的临时 MaaS token，再用这把 token 打 api9.qwenwork.cn。
本网关照抄这条链路，全程不需要启动客户端：

1. 解 `%APPDATA%\QwenWorkCN\auth-v2.dat`（Electron safeStorage，AES-256-GCM，
   主密钥由 DPAPI 从同目录 `Local State` 的 `os_crypt.encrypted_key` 解出，
   解出后落到本目录 `masterkey.hex` 缓存，换机器/换密码后删掉重取即可）
   → 得到宿主登录 JWT（默认 7 天有效）
2. `POST https://gateway.qwenwork.cn/api/desktop-sessions`（Bearer 宿主 JWT）
   → 返回 `{access_token, base_url:"https://api9.qwenwork.cn", ttl_ms:7200000}`
3. 用这把临时 token 打 `{base_url}/v1/chat/completions`、`/v1/messages`、
   `/v1/responses`（这三条在本机实测都 200；`/v1/models`、`/v1/embeddings`、
   `/v1/messages/count_tokens` 上游没有，由本网关本地实现）
4. token 到期前自动重签；遇到 401/403 也会立即重签并重试一次。

宿主登录态本身由客户端负责续期（7 天窗口）。客户端长时间不打开、refreshToken
也过期后，需要重新打开一次 QwenWorkCN 扫码登录——网关不用改，重新读文件即可。

## 端点清单

| 方法 | 路径 | 说明 |
|---|---|---|
| GET  | `/healthz`、`/` | 健康检查，返回上游 base_url、token 到期时间、模型数 |
| GET  | `/v1/models`、`/models` | OpenAI 模型列表（含 context_window / capabilities） |
| GET  | `/v1/models/{id}` | 单个模型 |
| POST | `/v1/chat/completions` | OpenAI Chat Completions，支持 `stream:true`（SSE）、`tools`/`tool_choice`/`response_format`、`reasoning_content` 透传 |
| POST | `/chat/completions` | 同上（免 /v1 前缀） |
| POST | `/v1/completions` | legacy completions，按 chat 语义转发 |
| POST | `/v1/messages` | Anthropic Messages 原生透传（qwen4-max / minimax-m4 / minimax-m3.1-flash 原生走这条） |
| POST | `/v1/responses` | OpenAI Responses 原生透传 |
| POST | `/v1/messages/count_tokens` | 本地估算（CJK 1 字≈1 token，其它 ≈4 字符 1 token） |
| GET  | `/v1/balance` | 账号余额（人民币元），来自 `/api/v1/adapter/user/balance` |
| GET  | `/v1/dashboard/billing/subscription` | 同上，伪装成 OpenAI 计费接口，供只认它的客户端读额度 |
| POST | `/v1/embeddings` | 上游没有，返回 404 not_supported |

CORS 已全开，浏览器端直连也行。

## 可用模型（实时从 `/api/desktop/chat-modes` 拉取，缓存 6 小时）

`flash`（标准，默认，会员限免）、`pro`（高级）、`qwen4-max`、`qwen3.8-max-preview`、
`qwen3.8-flash`、`minimax-m4`、`step-5`、`glm-5.4`、`ling-3.1-flash`、
`deepseek-flash`(DeepSeek-V4.1-Flash)、`deepseek-v4-pro`、`glm-5.3`、`glm-5.3-flash`、
`kimi-k3.1-pro`、`minimax-m3.1-flash`、`lite`（内部轻量，标题/判题）、`omni`（OCR/多模态）

全部 1M 上下文，多数支持推理与视觉（`is_reasoning` / `is_vl` 见 `/v1/models`）。

### 别名

客户端里写死 `gpt-4o`、`claude-sonnet-4`、`gemini-2.5-flash` 这类名字也能跑，
网关会按 `config.json` 的 `modelAliases` 映射：

| 客户端写的 | 实际打到 |
|---|---|
| gpt-4o / gpt-4.1 / o1 / o3 | pro |
| gpt-4o-mini / gpt-4.1-mini / o4-mini | flash |
| claude-3-5-sonnet / claude-sonnet-4 | qwen4-max |
| claude-3-5-haiku | flash |
| gemini-2.5-pro | qwen3.8-max-preview |
| gemini-2.5-flash | qwen3.8-flash |
| deepseek-chat | deepseek-flash |
| deepseek-reasoner | deepseek-v4-pro |
| glm-4 | glm-5.3 |
| kimi | kimi-k3.1-pro |

前缀 `qwenwork/`、`qwen/`、`openai/`、`anthropic/` 会被自动剥掉。
认不出的名字一律落到 `defaultModel`（默认 flash）。

## 启停

```
双击 start-hidden.vbs     后台启动（无窗口）
双击 start.bat            前台启动（有日志窗口，调试用）
双击 stop.bat             停止
双击 install-autostart.bat  加入开机自启
双击 uninstall-autostart.bat 取消开机自启
```

跨平台：`node server.mjs` 直接跑即可（start.bat / stop.bat 那套只对 Windows 有效）。

**改完 config.json 必须重启进程** —— 配置在启动时读一次存进内存，改文件不会热加载。

日志：`logs/proxy.log`（每次请求一行，含耗时/字节数）
自检：`node selftest.mjs`（全端点）、`node acceptance.mjs`（验收表格）

## config.json

```jsonc
{
  "listen": "0.0.0.0",          // "0.0.0.0" / "*" / "::" 都表示全网卡（默认双栈）；写具体 IP 则只绑那个地址
  "ipv6": true,                 // false = 只绑 IPv4 单栈（listen 为 0.0.0.0/*/:: 时生效）
  "port": 18200,
  "apiKey": "<首次启动自动生成的 apiKey>",  // 客户端填这个；首次启动自动生成
  "requireClientKey": true,     // false = 谁都能连（仅限本机时无所谓）
  "defaultModel": "flash",
  "mapUnknownModelToDefault": true,
  "modelCacheHours": 6,
  "modelAliases": { "...": "..." },
  // appDir 不填 = 自动探测：%APPDATA%\QwenWorkCN / ~/Library/Application Support/QwenWorkCN / ~/.config/QwenWorkCN
  "gateway": "https://gateway.qwenwork.cn",
  "mintPath": "/api/desktop-sessions",
  "baseUrlFallback": "https://api9.qwenwork.cn",
  "autoRefresh": true,          // 凭据自动续期总开关；false = 完全不碰 auth-v2.dat
  "oauthTokenPaths": ["/auth/oauth/token", "/oauth2/token"],  // 续期端点，按顺序试，第一个成功且能 mint 就用
  "upstream": { "x-mm-client-request-source": "qwenwork_desktop", "x-mm-device-type": "windows", "User-Agent": "QwenWorkCN/2.4.7" }
}
```

改完重启生效。

## 凭据自动续期（v1.1.0 起）

宿主登录态写在 `%APPDATA%\QwenWorkCN\auth-v2.dat`，里面的 access_token 只有 **7 天**，
过期就整条链路 401。网关做了三层兜底：

| 层 | 触发条件 | 行为 |
|---|---|---|
| **预续期** | 每次 mint 前发现 host token 剩余 < 30 分钟 | 先换新 token 再 mint，请求无感 |
| **401 兜底** | mint 返回 401/403 | 立刻续期 + 重试一次 mint；再失败就报错，不无限重试 |
| **手动** | `POST /admin/refresh` | 强制续期，返回新旧两个过期时间 |

续期细节：
- 打 `endpoints.oauthOrigin + /auth/oauth/token`（**不是** `/oauth2/token` —— 后者返回的 token `aud` 为空，mint 会 401）
- body：`grant_type=refresh_token&refresh_token=<rt>&client_id=qwenwork-desktop-app`
- **拿到的新票必须能 mint 才算成功**：网关会先用它打一次 `/api/desktop-sessions`，201 才写盘；否则换下一个端点
- Ory 的 refresh_token **单次轮换**：响应里的新 refresh_token 立刻用 AES-256-GCM 加回 `auth-v2.dat`（原 nonce 换新，其余字段一字不动）
- 写盘走「临时文件 + rename」原子替换，不会写出半个文件
- 并发用 `auth-refresh.lock` 互斥，避免网关和桌面客户端同时续期把票踢废

看当前还剩多久：

```bash
curl -s http://127.0.0.1:18200/healthz
# {..."host_expires_at":"2026-12-14T11:56:35.210Z","host_remaining_hours":116.6,"auto_refresh":true}
```

强制续一次：

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" http://127.0.0.1:18200/admin/refresh
# {"ok":true,"host_expires_at":"...","upstream_expires_at":"..."}
```

关掉续期（不让网关碰 auth-v2.dat）：config.json 里 `"autoRefresh": false`。

## 账号现状

具体额度 / 余额随账号套餐变化，网关会把实时值透传出来：

```bash
curl -H "Authorization: Bearer $API_KEY" http://127.0.0.1:18200/v1/balance
# {"object":"balance","balance":<你的余额>,"currency":"CNY","admission":{...},"raw":{...}}
```

`/api/v2/quota/usage` 对部分套餐返回 503 `QUOTA_UNAVAILABLE`
（`unsupported_for_compatibility_mapping`），那种情况下看不到月度用量明细，
只能用 `/v1/balance` 看余额。


## 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `mint HTTP 401` | 宿主 refreshToken 已废（被别的程序换走过）→ 打开一次 QwenWorkCN 重新登录；其余情况网关会自动续期 |
| `mint rejected, trying oauth refresh` 后仍然 401 | refreshToken 已彻底失效，只能重登一次客户端 |
| `all refresh endpoints failed` | 日志里逐端点写了原因；`invalid_grant` = refreshToken 废了，要重登 |
| 续期后客户端要求重新登录 | refreshToken 是单次轮换的，网关已写回 auth-v2.dat，正常不会互相踢；同时开两个网关会撞锁 |
| `master key extract failed` | `masterkey.hex` 失效，删掉它再启动（会重跑 DPAPI） |
| 全部模型 429 | 套餐限流或当日免费额度用尽 |
| `claude`/`gemini` 返回空 content | 思考占了 max_tokens，把 max_tokens 调大（≥256） |
| 模型列表是旧的 | 删 `models.cache.json` 或改 `modelCacheHours` |
| 改了 config 还是不监听 0.0.0.0 | ①进程没重启（配置只在启动时读一次）；②IPv6 连不上 = 用了 `0.0.0.0` 单栈绑，v1.1.1 起自动转 `::` 双栈；③`netstat -an \| findstr :18200` 看有没有 `[::]:18200 LISTENING` |
| 局域网连不上但本机通 | Windows 防火墙：`Get-NetFirewallProfile\|select Name,Enabled`，Public profile 开着且无放行规则；`New-NetFirewallRule -DisplayName "QwenWork GW 18200" -Direction Inbound -LocalPort 18200 -Protocol TCP -Action Allow` |
| `EADDRINUSE` | 端口被占：`Get-NetTCPConnection -LocalPort 18200\|select OwningProcess`，先跑 stop.bat |

## 目录结构

```
server.mjs              网关主程序（零依赖，只吃 Node 内置模块）
config.example.json     配置模板（复制成 config.json 后首次启动自动填 apiKey）
package.json            npm 元信息（node >=18，type=module）
selftest.mjs            全端点自检：11 项，跑通即网关健康
acceptance.mjs          多模型并发验收表格（含 429 重试）
start.bat / start-hidden.vbs / stop.bat       Windows 启停
install-autostart.bat / uninstall-autostart.bat   Windows 开机自启
LICENSE                 MIT
.gitignore              忽略 config.json / masterkey.hex / logs/
```

运行时生成（已被 .gitignore 忽略，不进仓库）：
`config.json`（含 apiKey）、`masterkey.hex`（DPAPI 解出的主密钥缓存）、
`models.cache.json`（模型目录 6h 缓存）、`logs/proxy.log`、
`auth-refresh.lock`（续期互斥锁，正常用完即删，残留超过 60 秒会自动忽略）。

## 快速开始

```bash
node server.mjs          # 首次启动自动生成 config.json 和 apiKey
node selftest.mjs        # 另开一个终端，验证 11 项全绿
```

Windows 上双击 `start-hidden.vbs` 即可后台常驻。

## 客户端接入示例

### OpenAI Python SDK

```python
from openai import OpenAI
c = OpenAI(base_url="http://127.0.0.1:18200/v1", api_key="<首次启动自动生成的 apiKey>")
r = c.chat.completions.create(model="deepseek-flash", messages=[{"role":"user","content":"你好"}])
print(r.choices[0].message.content)
# 流式
for ch in c.chat.completions.create(model="flash", messages=[{"role":"user","content":"数到5"}], stream=True):
    print(ch.choices[0].delta.content or "", end="")
```

### OpenAI Node SDK

```js
import OpenAI from 'openai';
const c = new OpenAI({ baseURL: 'http://127.0.0.1:18200/v1', apiKey: '<首次启动自动生成的 apiKey>' });
const r = await c.chat.completions.create({ model: 'glm-5.4', messages: [{ role: 'user', content: '你好' }] });
console.log(r.choices[0].message.content);
```

### curl

```bash
curl http://127.0.0.1:18200/v1/chat/completions ^
  -H "Authorization: Bearer <首次启动自动生成的 apiKey>" ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"flash\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

### Anthropic 客户端（Claude Code / 原生 SDK）

把 `ANTHROPIC_BASE_URL` 指到 `http://127.0.0.1:18200`、`ANTHROPIC_AUTH_TOKEN` 填 apiKey，
走 `/v1/messages`（已原生透传，含 thinking 块与 SSE 事件）。模型写 `qwen4-max`
（原生 anthropic 通道）或任意 OpenAI 模型（网关按同一路径转发）。

### GUI 客户端

- **Cherry Studio**：设置 → 模型服务 → 添加 → 类型 OpenAI，API 地址 `http://127.0.0.1:18200`，密钥填 apiKey，点「管理」拉模型列表
- **ChatBox**：设置 → 模型提供方 → OpenAI API 兼容，API 域名 `http://127.0.0.1:18200/v1`
- **LobeChat / OpenWebUI**：OpenAI 兼容，Base URL 同上，模型 ID 手填或拉取
- **Cline / Roo Code / Continue**：Provider 选 OpenAI Compatible，Base URL `http://127.0.0.1:18200/v1`

## 思考（reasoning）行为

上游默认强制开思考，短 `max_tokens` 会把额度全烧在 `reasoning_content` 上、
`content` 返回空。网关做了三件事：

1. `max_tokens < autoNoThinkBelow`（默认 256）时自动补 `reasoning_effort:"none"`
   → 实测 950ms 出正文，思考 0 字
2. 客户端显式传的 `reasoning_effort` / `reasoning:{effort}` / `thinking:{type}` 一律尊重
   （`thinking:{type:"disabled"}` 映射成 `none`，`enabled` 映射成 `high`）
3. 上游 429/502/503/504 自动退避重试 `retryOn429` 次（默认 2，800ms/1600ms）

想强制一直思考就把 `autoNoThinkBelow` 设成 0，或客户端自己传 `reasoning_effort:"high"`。
思考内容仍在 `message.reasoning_content` 里返回（OpenAI 扩展字段，不认识的客户端会忽略）。


## 接到任意 OpenAI 兼容宿主

只要宿主支持「自定义 OpenAI base_url」，填三样：

```
base_url = http://127.0.0.1:18200/v1
api_key  = <你的 config.json 里的 apiKey>
model    = flash   （或下表任意一个）
```

以 DeepSeek Harness（dsh）的 `llm-pi-ai` provider 为例，往
`~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `config.providers` 里加：

```yaml
      qwenwork:
        displayName: QwenWork(千问办公)
        apiKeyEnv: QWENWORK_PROXY_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:18200/v1
        models:
          - id: flash
            contextWindow: 1000000
          - id: pro
            contextWindow: 1000000
          - id: qwen4-max
            contextWindow: 1000000
```

key 写到 `~/.dsh/.credentials.yaml`：

```yaml
QWENWORK_PROXY_KEY: 'sk-qwenwork-你的key'
```

改完重启宿主，模型选择器里就会出现这一组。

同理适用于 Cherry Studio / ChatBox / LobeChat / OpenWebUI / Cline / Roo /
Continue / Dify / LangChain / 任何 OpenAI SDK —— 都只是填 base_url + key。
