# 代理节点管理

为 DeepSeek Harness 的 GPT 提供独立的 Xray 出口。在浏览器导入节点或 HTTPS 订阅，先测 OpenAI 接口连通，再切换出口。测速和日常切换只作用于这个应用自己的代理。

## 安装到 NAS

需要 NAS App Relay **v3.1 或更高版本**、Linux ARM64 或 x64 和 Node.js 24.9+。

1. 在 NAS 应用中心打开「应用商店」，选择「刷新商店」。
2. 安装「代理节点管理」，打开应用，用现有 OpenClaw 网关令牌登录。
3. 从「订阅与导入」导入 Xray 的 `outbounds`、分享链接或订阅。导出旧配置时，仅在自己的设备和管理页之间操作。
4. 先测节点，选中可用节点，然后在「分流与接入」复制本机代理地址。默认管理端口是 `3092`，默认 HTTP 代理是 `http://127.0.0.1:10820`。

应用商店和离线导入使用同一套 [公开发行包](https://github.com/JiyeHoo/nas-xray-proxy/releases) 与 SHA-256。应用中心应已同步过含本清单的索引，才能识别离线安装包。 [商店条目](https://github.com/JiyeHoo/nas-app-store/tree/main/apps/xray-proxy)

### 独立运行

可用同一发行包在已有 Node.js 24.9+ 的 Linux 主机上独立运行。校验后解压到私有目录，再从同一主机打开管理页。生产环境建议经带登录保护的反向代理访问，保持应用端口仅监听回环。

```sh
sha256sum -c xray-proxy-v1.0.0-linux-arm64.tar.gz.sha256
mkdir -m 700 xray-proxy-app
tar -xzf xray-proxy-v1.0.0-linux-arm64.tar.gz -C xray-proxy-app
./xray-proxy-app/bin/xray-proxy --home "$HOME/.nas-xray-proxy" --port 3092
```

应用中心默认使用 IP 地址。自建反代用域名时，可用 `--trusted-host nas.example.com` 授权精确域名，并让反代保留该 Host 和浏览器 Origin。

## 接入 DeepSeek Harness

- **已有 NE200 HTTP 转接**。保留 DSH 已配置的 `127.0.0.1:10819`。备份并更新转接里的 OpenAI 出站，让 `api.openai.com:443` 指向新应用的 HTTP 代理。保持其他域名规则与主 Xray `10808` 原有的设置，用原有启动方式重载该转接。出现问题时，将这条出站恢复为原有 `10808` 并重载转接。
- **其他部署**。如果 OpenAI 提供方有独立 HTTP 代理配置，可直接填入新应用地址。若配置的是整个 DSH 进程的代理，先确认其他模型和服务的域名也能通过当前分流策略。
- **验收**。在管理页测试当前出口，预期看到 OpenAI 返回 `401`。用 DSH 的 GPT 模型新开一次对话，确认流式回复。再切换和切回一次，确认新对话分别走所选节点。

浏览器的 `127.0.0.1` 和容器内的 `127.0.0.1` 分属不同设备或命名空间。DSH 与代理进程需要共享回环网络，或者由管理员配置一个受限的内部入口。

## 数据与运行

- 支持 Shadowsocks、VLESS、VMess、Trojan，兼容常见分享链接、Xray 出站 JSON、Base64 与 Clash/Mihomo 订阅中的 `proxies` 格式。最多保留 60 个节点和 12 条订阅。
- OpenAI 探针以 5 路并发分别访问候选节点。`401` 表示匿名请求已抵达 OpenAI，`403` 和 `451` 表示受到地区或访问策略限制。模型凭据、额度与权限要在 DSH 中验证。
- 切换会重启应用自己的内核，正在使用该出口的请求可能短暂中断。候选启动或保存失败会恢复上一份配置。节点与订阅凭据写入私有应用目录，列表和运行日志只返回脱敏信息。
- 随包的官方二进制以 `nas-xray-core` 名称运行，避免 NE200 上老脚本按进程名 `xray` 把两个实例混淆。旧脚本长期维护时也可按自己的端口或 PID 判断。

## 构建与发布

```sh
npm test
scripts/build-release.sh linux-arm64
scripts/build-release.sh linux-x64
node scripts/build-manifest.mjs
```

构建以固定的 [Xray-core v26.11.9](https://github.com/XTLS/Xray-core/releases/tag/v26.11.9) 官方制品为输入，核验上游 SHA-256，并将 Xray 许可证和对应源码位置随包分发。安装包及各自的 SHA-256 文件发布到应用仓库的 GitHub Releases，生成的 `dist/manifest.json` 提交到商店的 `apps/xray-proxy/`，然后重新生成索引。
