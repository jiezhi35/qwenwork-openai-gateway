# QwenWork -> OpenAI 兼容网关

> **这是脱敏导出包。** 里面的 apiKey、面板密码、本机路径都已清空：
> - `config.json` 的 `apiKey` 与 `adminPassword` 为空，**首次启动会自动生成**并在控制台打印，也会写回 config.json；
> - 账号登录态不包含在内，需要自己装一次 QwenWorkCN 客户端扫码登录，或直接用面板的「网页登录 / 扫码登录」；
> - 启动脚本用 `%~dp0` 相对路径，解压到任意目录都能跑，只要 PATH 里有 `node`（18+）。


把「千问办公 QwenWorkCN」（阿里 qwen-office-basic 会员套餐）背后的模型服务，
包装成一个本机常驻的标准 OpenAI HTTP 端口。任何支持自定义 OpenAI base_url 的
客户端都能直接接进来：Cherry Studio / ChatBox / LobeChat / OpenWebUI / Cline /
Roo / Continue / Dify / LangChain / OpenAI SDK ...

## 一句话接入

```
base_url : http://127.0.0.1:18200/v1
api_key  : sk-qwenwork-<首次启动自动生成>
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
双击 .\start-hidden.vbs     后台启动（无窗口）
双击 .\start.bat            前台启动（有日志窗口，调试用）
双击 .\stop.bat             停止
双击 .\install-autostart.bat  加入开机自启
双击 .\uninstall-autostart.bat 取消开机自启
```

日志：`.\logs\proxy.log`（每次请求一行，含耗时/字节数）
自检：`node selftest.mjs`、`node t6.mjs`（别名）

## config.json

```jsonc
{
  "listen": "127.0.0.1",        // 想给局域网用改成 "0.0.0.0"
  "port": 18200,
  "apiKey": "sk-qwenwork-<首次启动自动生成>",  // 客户端填这个；首次启动自动生成
  "requireClientKey": true,     // false = 谁都能连（仅限本机时无所谓）
  "defaultModel": "flash",
  "mapUnknownModelToDefault": true,
  "modelCacheHours": 6,
  "modelAliases": { "...": "..." },
  "appDir": "C:\\Users\\<你>\\AppData\\Roaming\\QwenWorkCN",
  "gateway": "https://gateway.qwenwork.cn",
  "mintPath": "/api/desktop-sessions",
  "baseUrlFallback": "https://api9.qwenwork.cn",
  "upstream": { "x-mm-client-request-source": "qwenwork_desktop", "x-mm-device-type": "windows", "User-Agent": "QwenWorkCN/2.4.7" }
}
```

改完重启生效。

## 账号现状（2026-12-09 实测）

- 套餐 `qwen-office-basic`（个人基础版），额度 200000 次/月、10GB 流量
- 余额接口：2589.58 元，`bypass_balance_check: true`
- `/api/v2/quota/usage` 对该套餐返回 503 `QUOTA_UNAVAILABLE`
  （`unsupported_for_compatibility_mapping`），所以看不到月度用量明细

## 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `mint HTTP 401` | 宿主登录态过期，打开一次 QwenWorkCN 重新登录 |
| `master key extract failed` | `masterkey.hex` 失效，删掉它再启动（会重跑 DPAPI） |
| 全部模型 429 | 套餐限流或当日免费额度用尽 |
| `claude`/`gemini` 返回空 content | 思考占了 max_tokens，把 max_tokens 调大（≥256） |
| 模型列表是旧的 | 删 `models.cache.json` 或改 `modelCacheHours` |

## 文件

```
server.mjs            网关主程序（零依赖，只吃 Node 24 内置模块）
config.json           配置 + apiKey
masterkey.hex         DPAPI 解出的 safeStorage 主密钥（缓存）
models.cache.json     模型目录缓存
logs/proxy.log        请求日志
start.bat / start-hidden.vbs / stop.bat
install-autostart.bat / uninstall-autostart.bat
selftest.mjs / t6.mjs 自检脚本
```
## 客户端接入示例

### OpenAI Python SDK

```python
from openai import OpenAI
c = OpenAI(base_url="http://127.0.0.1:18200/v1", api_key="sk-qwenwork-<首次启动自动生成>")
r = c.chat.completions.create(model="deepseek-flash", messages=[{"role":"user","content":"你好"}])
print(r.choices[0].message.content)
# 流式
for ch in c.chat.completions.create(model="flash", messages=[{"role":"user","content":"数到5"}], stream=True):
    print(ch.choices[0].delta.content or "", end="")
```

### OpenAI Node SDK

```js
import OpenAI from 'openai';
const c = new OpenAI({ baseURL: 'http://127.0.0.1:18200/v1', apiKey: 'sk-qwenwork-<首次启动自动生成>' });
const r = await c.chat.completions.create({ model: 'glm-5.4', messages: [{ role: 'user', content: '你好' }] });
console.log(r.choices[0].message.content);
```

### curl

```bash
curl http://127.0.0.1:18200/v1/chat/completions ^
  -H "Authorization: Bearer sk-qwenwork-<首次启动自动生成>" ^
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


## 已经接进 dsh（DeepSeek Harness）

`~\.dsh\profiles\desktop\cordis.patch.yml` 的 `llm-pi-ai` 段已经加了一个 provider：

```yaml
      qwenwork:
        displayName: QwenWork(千问办公)
        apiKeyEnv: QWENWORK_PROXY_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:18200/v1
        models: 17 个（flash / pro / qwen4-max / ... / lite / omni）
```

key 写在 `~\.dsh\.credentials.yaml` 的 `QWENWORK_PROXY_KEY`。
重启 dsh 后模型选择器里就能看到「QwenWork(千问办公)」这一组。

用 `--dump-config` 已验证合成结果（`dsh: ... entry "pet" not found` 那三条是 patch
里本来就有的历史条目警告，与本次无关）：

```
set ELECTRON_RUN_AS_NODE=1&& "C:\Users\<你>\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" ^
  "C:\Users\<你>\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js" ^
  --profile web --patch "%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml" --dump-config
```

注意：dsh 的 CLI 走 stdout 直连时读不到（管道被 Electron 吃掉），必须用 `cmd /c ... > file` 重定向到文件再看。
