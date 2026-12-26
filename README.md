# 微信公众号桥接服务

同一个公众号同时提供登录、文章搜索和站长时光机。服务在 NAS 上独立运行，不依赖 Cloudflare Worker、D1、KV 或定时同步任务。域名入口为 `https://mp.imsuk.cn`，EdgeOne 回源到 NAS 的 HTTP 18787 端口。桥接容器复用本机 Redis 和博客容器网络。

## 请求流程

| 路径 | 作用 |
|---|---|
| `GET /authorize` | 校验 OAuth 客户端和固定回调地址，生成六位验证码，直接嵌入本机二维码图片 |
| `GET /status` | 轮询验证码，只有持有本次授权页 `X-MP-Flow` 的请求可取回授权码 |
| `GET /wechat` | 公众号服务器验签，成功时原样返回 echostr |
| `POST /wechat` | 公众号文字消息分流，登录验证码就地处理，其余消息直达博客 |
| `POST /token` | Casdoor 使用客户端凭据换取短期令牌，支持表单或 Basic 身份认证 |
| `GET /userinfo` | Casdoor 使用 Bearer 令牌获取身份，也兼容 POST |

微信公众号后台使用**明文模式**，服务器地址为 `https://mp.imsuk.cn/wechat`。与旧 Worker 一样，登录需要明文字段和标准签名，未实现纯加密消息解密。不要切换到安全模式。Casdoor 保留原 Custom Provider 及身份映射，用户标识仍是 OpenID，用户名仍用 `wx_` 前缀。服务不负责创建或迁移长期账号。

带「登录」或「验证」前缀的 4 至 8 位数字只用于登录。纯数字仅在有对应挑战时用于登录。其余消息按原始签名参数和 XML 转交博客 `/api/wechat/mp`。桥接固定使用 Docker 内网主机 `blog-backend-1:8080`、来源站 Host `origin.imsuk.cn` 和本机回源密钥。博客再次验签并自行判断发布者身份。普通访客发送关键词会收到相关公开文章，站长消息保留草稿和发布行为。转发最多等待 3.65 秒，失败时提示稍后重试，不自动重发写操作。

## 重新部署

在 NAS 上用 root 操作。工作目录固定为 `/vol1/1000/Docker/wechat-bridge`，与 Blog 同级。现有部署更新时只同步下列源码及配置模板，保留 `private/`、`files/` 及 `backup/`。不要覆盖 Redis、博客配置或修改旧服务。

1. 确认 Docker Compose v2、Node.js 22.14 或更高版本、两个既有网络 `blog_local` 和 `1panel-network` 可用。博客、Redis 分别在这两个网络可达。Compose 固定 Node 22 Alpine 镜像摘要并禁止自动拉取，首次安装前可手工预取对应镜像。
2. 将 `compose.yaml`、`app/`、`checks/`、`tools/`、`settings.example.json` 和本说明放入上述目录，保留目录外层权限 0700。生产目录不要存放版本库、日志、OAuth 响应或测试输出。
3. 依照以下步骤准备依赖与配置。安装依赖需要访问 npm，已有同版本运行依赖时也可以离线复用。容器按 UID 1000、GID 1001 运行。

```sh
cd /vol1/1000/Docker/wechat-bridge
umask 077
install -d -m 0700 -o 1000 -g 1001 private files
docker pull "$(awk '/^    image: / {print $2; exit}' compose.yaml)"
npm ci --prefix app --ignore-scripts --omit=dev --no-audit --no-fund
chown -R 1000:1001 app
```

首次从旧服务迁入时，传入旧部署的本地变量文件和博客环境文件路径，工具只取所需字段，并检查双方微信及回源配置一致。没有旧变量文件时，复制 `settings.example.json` 为 `private/settings.json` 并手动补齐。Redis 使用内部可达的主机名和博客既有数据库编号。回调地址必须是与 Casdoor 完全一致的 HTTPS 地址。

```sh
node tools/import-settings.mjs /path/to/old/.dev.vars /vol1/1000/Docker/Blog/backend/.env
chown 1000:1001 private/settings.json
chmod 0600 private/settings.json
```

4. 将原公众号关注二维码安装为 `files/subscribe.img`。工具仅接受本地 JPEG 或公开配置中的指定 OSS 域名 HTTPS 地址，先解码核实为微信关注链接，再替换图片。仅安装图片时需要 Python 依赖，运行时不加载这些依赖。原图未包含在 Git 仓库中。

```sh
python3 -m pip install --target tools/zxing --no-cache-dir Pillow zxing-cpp==3.2.2
PYTHONPATH="$PWD/tools/zxing" python3 -B tools/install-qr.py /path/to/subscription.jpg
```

5. 验证并启动。首次部署或更新应用、配置、图片后，重建此容器以便重新加载。以下操作只针对桥接服务。

```sh
node --test checks/*.test.mjs
docker compose config -q
docker compose up -d --no-deps --force-recreate --wait bridge
docker compose ps
```

## 入口和运行验证

- IPv4 监听 `0.0.0.0:18787`，IPv6 监听 `[::]:18787`，均使用 HTTP。EdgeOne 回源域名仅有 AAAA 记录时需要 IPv6 监听。公网入口使用 HTTPS，建议在防火墙限制 18787 的来源，避免客户端直接经明文传输授权信息。入口保留原路径、查询串、请求体、`Authorization` 和 `X-MP-Flow`，禁用全路径缓存。桥接使用固定规范域名和配置中的回调地址，不根据入站 Host 或转发头生成回调。
- 健康检查只在容器内部的 `127.0.0.1:8081` 监听。对外 `/healthz`、带额外前缀的路径及无关路径均返回 404。Docker 不记录应用日志。
- `node checks/live.mjs` 是可选的本机集成检查。只在已部署目录执行，要求宿主机 127.0.0.1 上能用同一配置访问 Redis。测试仅调用本机端口，使用虚构访客验证回调、二维码、长轮询、重复回调、并发换码、身份映射和文章搜索，并清理本次测试创建的键。不会操作站长草稿或发布消息，不打印身份、令牌、搜索正文和回调地址。该检查不代表微信客户端和外部入口已经实测。

## 状态与回退

- Redis 只使用 `wechat-bridge:v1:` 前缀。验证码 10 分钟、一次性授权码 5 分钟、访问令牌 1 小时。已有博客数据库和 Redis 配置不变。授权页面带独立校验凭据，重复消息复用同一次授权，换码通过 Redis 原子操作完成。
- 微信身份只在本机 Casdoor 的 Custom2 提供方绑定。博客按 Casdoor 返回的 `sub` 关联本地用户。桥接服务没有用户表，也不维护第二份映射。新部署无需创建 D1、执行数据库迁移或导入旧登录记录。
- 切换前已打开的授权页需要重新打开。已登录的博客或 Casdoor 账号无需重新绑定。`checks/live.mjs` 会核对三类 Redis 键的剩余时间、换码后授权码的删除以及测试记录的清理。
- 需要回退 NAS 版本时，在保留私有配置和原图的前提下恢复上一个 NAS 版本，按部署步骤重建该容器。历史 Worker 最后一个版本为 `012b0e0`，仅供查阅和单独恢复，其云端资源需要另行准备。此仓库没有自动部署旧 Worker 的流程。

配置、原图、内部备份和任何会话数据都不能提交到版本库。
