# 代理节点管理

给容器内程序提供独立的 Xray HTTP 或 SOCKS5 代理。在浏览器导入节点和订阅，选择分流模式，检查连通性，再切换或回退到上一节点。

## 在 NAS 应用中心安装

需要 NAS App Relay v3.1 或更高版本、Linux ARM64 或 x64，以及 Node.js 24.9+。

1. 在「应用商店」刷新目录并安装「代理节点管理」，用现有 OpenClaw 网关令牌打开应用。
2. 在「订阅与导入」导入 Xray 出站配置、分享链接或 HTTPS 订阅。
3. 在「代理节点」选择 Cloudflare、GitHub 或 OpenAI 检测连通性，选中可用节点。
4. 在「分流与接入」选择代理模式，将同一容器内需要代理的程序指向页面给出的地址。

应用商店和离线导入使用同一套发行包与 SHA-256。离线导入前，应用中心要先同步含对应版本的商店目录。 [应用商店](https://github.com/JiyeHoo/nas-app-store/tree/main/apps/xray-proxy) · [发行包](https://github.com/JiyeHoo/nas-xray-proxy/releases)

## 代理模式

| 模式 | 发到该代理入口的请求如何走 |
| --- | --- |
| 全局代理 | 所有请求走当前选中的节点。 |
| 绕过中国大陆 | 局域网和大陆域名、IP 按包内 Xray 地区规则直连，其余走当前节点。新安装默认使用此模式。 |
| 按域名分流 | 选常用服务或添加自己的域名，匹配的请求走当前节点，其余可直连或拒绝。 |
| 全部直连 | 请求由本机直接发出，可暂时停用节点而继续使用同一个代理入口。 |

代理只处理应用主动发送到入口的流量。同一容器内默认 HTTP 地址为 `http://127.0.0.1:10820`，打开 SOCKS5 后默认地址为 `socks5://127.0.0.1:10821`。支持代理环境变量的程序可在自己的启动环境配置 `HTTP_PROXY` 和 `HTTPS_PROXY`。不同容器的回环地址互相独立。局域网及大陆匹配取决于包内地区数据和域名解析。 [Xray 路由规则](https://xtls.github.io/en/config/routing.html)

测速最多并发 5 路。节点测速经过单独的本机入口，直接验证候选节点，当前出口可继续使用。「实测当前入口」按所选模式执行，绕过中国大陆时可能实际直连。OpenAI 返回的匿名 `401` 用来确认接口可达，模型凭据和额度由使用模型的程序验证。

从 v1.0.0 升级时保留原节点、订阅和分流设置。若要回到 v1.0.0 并保持选用的策略，先选择旧版支持的「全局代理」或「按域名分流」。

## 独立运行

下载并校验对应架构的发行包，解压到私有目录，再从同一主机打开管理页。经域名反向代理访问管理页时，可使用 `--trusted-host nas.example.com` 配置准确域名，并保留浏览器发出的 Host 和 Origin。管理与代理入口均绑定本机回环。

```sh
sha256sum -c xray-proxy-v1.1.0-linux-arm64.tar.gz.sha256
mkdir -m 700 xray-proxy-app
tar -xzf xray-proxy-v1.1.0-linux-arm64.tar.gz -C xray-proxy-app
./xray-proxy-app/bin/xray-proxy --home "$HOME/.nas-xray-proxy" --port 3092
```

例如，只为一条命令设置 HTTP 和 HTTPS 代理。

```sh
HTTP_PROXY=http://127.0.0.1:10820 HTTPS_PROXY=http://127.0.0.1:10820 your-command
```

DSH 可以作为普通接入方。若部署里已经用 `10819` 只转发 OpenAI 请求，可保留该入口，只将转接中 OpenAI 的出站指向新的 HTTP 代理。若给整个 DSH 进程设置代理，按需求选择通用分流模式。

## 数据与构建

节点和订阅存放在应用的系统盘私有目录，页面列表和日志只返回脱敏信息。当前支持 Shadowsocks、VLESS、VMess、Trojan，以及常见 Base64 和 Clash/Mihomo 订阅格式。切换节点或分流模式会重启本应用的内核，启用失败时恢复之前的配置。

随包提供 Xray-core v26.11.9 及同一官方发布包内的 GeoIP、GeoSite 数据。二进制以 `nas-xray-core` 运行，便于与容器内其他 Xray 实例区分。包内包含相应许可及源码位置。 [上游发行](https://github.com/XTLS/Xray-core/releases/tag/v26.11.9) · [规则来源与许可](licenses/xray-rules-dat/)

```sh
npm test
scripts/build-release.sh linux-arm64
scripts/build-release.sh linux-x64
node scripts/build-manifest.mjs
```

把安装包及各自的 SHA-256 文件发布到应用仓库的 GitHub Releases。将生成的 `dist/manifest.json` 和上架素材提交到商店的 `apps/xray-proxy/`。 [商店上架手册](https://github.com/JiyeHoo/nas-app-relay/blob/master/docs/app-store.md)
