# wechat-mp-bridge

一个 Cloudflare Worker，让**同一个微信公众号**同时干两件事，不改 Casdoor、不改博客：

1. **登录**：用户给公众号发 `登录123456`，完成「无需认证」的订阅号登录（走标准 OAuth2，Casdoor 用 `Custom` provider 对接）。
2. **转发**：其它所有消息，通过 **Service Binding** 直连博客后端 Worker（`imsuk-backend`），原样转给时光机（`/api/wechat/mp`），照常攒草稿 / 「发布」写说说。

原理来自《[一种无需认证的微信订阅号登录方案](https://srs.pub/thinking/wechat-mp-login.html)》——只依赖未认证订阅号天生就有的**消息接收**能力，不碰微信开放平台、不碰 `qrcode/create`。

## 架构

```
公众号消息 ──→ 本 Worker /wechat
                  ├─ 「登录123456 / 验证88877」→ 登录流程（D1 存挑战码）
                  └─ 其它一切 → env.BLOG.fetch() 直连 imsuk-backend（Service Binding）
```

登录走标准 OAuth2，Casdoor 用官方 `Custom` provider 对接，**不用 fork、不用重编译**：

| 路径 | 用途 |
|---|---|
| `GET/POST /wechat` | 公众号服务器配置回调（echostr 验签 + 消息） |
| `GET /authorize` | OAuth2 授权页（二维码 + 验证码 + 长轮询） |
| `GET /status` | 轮询验证码是否命中（`?wait=1` 长轮询） |
| `POST /token` | 授权码换 access_token |
| `GET /userinfo` | Bearer token 换用户（openid） |

## 为什么转发用 Service Binding

桥接和博客后端（`imsuk-backend`）都在 Cloudflare 上。如果转发走公网 HTTP（`imsuk.cn`），
会绕道 EdgeOne（国内 CDN），跨境往返常超过微信的 5 秒超时，导致「发了消息没人回」。
Service Binding 走 Cloudflare 内网，实测转发 **~150ms**。

## 部署

```bash
npm install -g wrangler   # 或 npx wrangler
wrangler login
wrangler d1 create wechat-mp-bridge --location apac
wrangler d1 migrations apply DB --remote
```

**密钥用 `wrangler secret` 注入，不写进仓库**（本地开发用 `.dev.vars`，见 `.gitignore`）：

```bash
wrangler secret put WECHAT_MP_TOKEN          # 公众号服务器配置的 Token
wrangler secret put OAUTH_CLIENT_SECRET      # 自定义的 OAuth2 client secret
wrangler secret put ORIGIN_AUTH_TOKEN        # 博客后端的回源共享密钥（X-Origin-Auth）
```

`wrangler.jsonc` 里保留非机密的 `vars`（client id、回调地址、二维码图），按你的环境改：

```jsonc
"vars": {
  "OAUTH_CLIENT_ID": "你的 client id",
  "OAUTH_REDIRECT_URI": "https://你的casdoor/callback",
  "WECHAT_MP_QR_URL": "公众号关注二维码图片地址（可空）"
}
```

改 `services` 里的 `imsuk-backend` 为你的博客后端 Worker 名。最后：

```bash
wrangler deploy
```

## 公众号后台配置

「设置与开发 → 基本配置 → 服务器配置」：

- **URL**：`https://<你的域名>/wechat`
- **Token**：与 `WECHAT_MP_TOKEN` 相同
- **消息加解密方式**：**「明文模式」**（桥接只做明文，不做 AES）

## Casdoor 配置

新增 provider（`Custom`，不用 fork）：

| 字段 | 值 |
|---|---|
| Category | `OAuth` |
| Type | `Custom` |
| Client ID / Secret | 与桥接里的 `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` 相同 |
| Custom Auth URL | `https://<你的域名>/authorize` |
| Custom Token URL | `https://<你的域名>/token` |
| Custom User Info URL | `https://<你的域名>/userinfo` |
| UserMapping | 标识符 → `id`，用户名 → `username`，显示名称 → `displayName`，其余删掉 |

在应用的「Providers」页签添加它即可。登录页点它 → 跳授权页 → 公众号发 `登录123456` → 自动登录。

## 登录消息格式

- `登录123456`、`验证88877`（`登录`/`验证` 后跟 4~8 位数字）→ 登录流程。
- **其它一切**（文字 / 图片 / 链接 / 事件）→ 转发给博客时光机。

## 已知限制

1. 验证码 / 授权码 / token 存在 D1，强一致，无 KV 那 60 秒延迟。
2. 只支持明文消息（公众号必须明文模式）。
3. openid 当用户唯一标识，未认证订阅号没有 unionid，跨账号/主体无法合并用户。
