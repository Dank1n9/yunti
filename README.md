# 云梯 yunti

给没有公网 IP 的机器用的小工具：能打洞直连、能当跳板，打不通的时候走 Cloudflare 中转。

Cloudflare 上一个 Worker 加 Durable Object 负责信令和中转，机器上跑的是 `cli/` 里这个 Node 命令行工具。

上线地址：https://yunti.shiorko.dpdns.org

## 它能干什么

| 能力 | 说明 |
|---|---|
| **P2P 直连（TCP / UDP）** | 双方通过 Cloudflare 提供的 STUN 照出自己的公网映射，经信令交换地址，用 WebRTC ICE 做 UDP 打洞。打通后走 DTLS + SCTP 的 DataChannel（可靠有序、端到端加密），数据不经过 Cloudflare。 |
| **跳板** | 内网主机跑 `yunti agent`，主动向外连（不需要任何入站端口）。访问方经它连回本机或局域网里的服务：SOCKS5（含 UDP ASSOCIATE）、HTTP 代理、TCP/UDP 端口转发。默认只允许访问 agent 自己的本机，其余要显式放行。 |
| **中继** | 打洞失败（比如对称 NAT）时自动切到 Cloudflare 边缘：Durable Object 按两字节信封把多路复用帧转给对端，角色等价于 TURN，但不需要另买服务器。 |
| **申请 / 设备指纹授权** | 每台设备第一次用之前 `yunti apply` 提交申请（要填联系方式 / 邮箱）；管理员在 `/admin` 管理面板通过后，授权按设备指纹绑定（可限定授权房间）。面板里随时能改绑指纹、改房间范围、暂停或撤销。 |
| **广播** | 给房间内所有在线连接发一条端到端加密的消息（`yunti broadcast --room … --message …`），接收端直接打印。密文走二进制帧，不做 JSON / base64，Worker 只读第一个字节就转发。 |
| **内置测试地址 demo** | 目标名字写 `demo`，就是 Worker 里内置的假 agent，模拟对面有人在线（走 Cloudflare 中继），不用第二台机器：`demo:80` HTTP 测试页、`demo:7` TCP 回声、`demo:9` UDP 回声。名字 `demo` 被保留，真 agent 不能叫这个名。 |

## 目录

```
worker/            Cloudflare Worker + 两个 Durable Object（Room 信令/中继，Registry 申请/授权）
  src/worker.template.js
  src/page.html    介绍页（构建时内联进 worker）
  src/admin.html   管理面板 /admin（构建时内联进 worker）
  build.mjs        合成 dist/worker.js
  wrangler.jsonc
cli/               Node 命令行工具 yunti
  bin/yunti.js
  src/…            identity / signaling / p2p / connector / agent / socks / httpproxy / forward / broadcast …
desktop/           Windows 桌面版（C++ Win32 + GDI+ 自绘界面，内嵌 CLI 运行时，单 exe）
test/smoke.mjs     端到端冒烟测试（42 项）
```

## 快速开始

需要 Node.js 20 及以上。

```bash
git clone https://github.com/Dank1n9/yunti
cd yunti/cli && npm install && npm link
```

1）申请这台设备（每台设备第一次用之前都要；等管理员在管理面板通过）：

```bash
yunti apply --room office --contact you@example.com --note "家里的 NAS"
yunti status          # 查看审核结果和授权房间
```

管理员打开 https://yunti.shiorko.dpdns.org/admin （本地是 http://127.0.0.1:8787/admin），用管理口令登录后点「通过」。

2）内网主机（当跳板，默认只放行本机）：

```bash
yunti agent --room office --name nas
```

3）访问方（本地开 SOCKS5 + HTTP 代理）：

```bash
yunti connect --room office --to nas --socks 127.0.0.1:1080 --http 127.0.0.1:8080
curl --socks5-hostname 127.0.0.1:1080 http://127.0.0.1:3000
curl -x http://127.0.0.1:8080 https://example.com
```

4）端口转发（TCP / UDP）：

```bash
yunti forward --room office --to nas --listen 127.0.0.1:8080 --target 127.0.0.1:80
yunti forward --room office --to nas --listen 127.0.0.1:5353 --target 1.1.1.1:53 --proto udp
```

5）自检（看 STUN 映射和 NAT 脾气，顺便测信令服务）：

```bash
yunti doctor
```

### 常用选项

| 参数 | 作用 |
|---|---|
| `yunti apply` / `yunti status` | 提交 / 刷新本机申请（`--room <房间>`、`--contact <邮箱/联系方式>` 必填，`--note` 留言，`--label` 设备昵称；`--email` 同义；不写 `--contact` 时交互式询问，并会记住上次填的）；查看审核状态和授权房间。 |
| `--room <名字>` | 房间名，1–32 位字母、数字、下划线或连字符；两端一致。 |
| `--key <口令>` | 房间口令（可选）。房间名 + 口令做 SHA-256 后映射到同一个 Durable Object；口令不同互相看不见。 |
| `--name <名字>` / `--to <名字>` | 本端名字；`connect` / `forward` 用 `--to` 找 agent 名字。 |
| `--p2p auto\|off\|only` | 默认 `auto`：先试 P2P，`--p2p-wait` 毫秒（默认 2500）内没通就走中继；`off` 只中继；`only` 只 P2P。 |
| `--allow-lan` / `--allow-any` / `--allow host:port` | agent 放行范围。默认仅本机；`--allow` 可重复，支持 `host:*`、`*.domain:443`。 |
| `--stun <地址>` / `--no-stun` | STUN 服务器，默认 `stun:stun.cloudflare.com:3478`。 |
| `--server <url>` | 信令 / 中继地址，默认 `wss://yunti.shiorko.dpdns.org/ws`，也可用环境变量 `YUNTI_SERVER`。 |

## 桌面版（Windows）

不想敲命令的话用 `desktop/` 里的图形界面：

- 单个 `yunti-desktop.exe`（约 39MB），双击就能用；界面是 C++ Win32 自绘（纸张色 + 松绿配色、圆角卡片、胶囊按钮），适配 Per-Monitor DPI。
- 五个页签：申请与状态 / 当跳板 / 访问代理 / 端口转发 / 游戏联机。填好顶部房间名，第一次先申请，通过后点「启动」即可，日志实时显示。
- 「游戏联机」页带常见游戏端口预设（我的世界 Java/基岩、泰拉瑞亚、星露谷、饥荒、幻兽帕鲁、瓦尔海姆），房主一键「开放房间」，朋友填房主名字一键「加入」，自动为预设端口各开一条 TCP/UDP 转发。
- 顶部实时延迟：两端每 3 秒互相 PING，同时测 P2P 直连与 Cloudflare 中继两条路的往返延迟，显示成 `延迟 P2P xxms · 中继 xxms`（CLI 日志里是 `[延迟]` 行）。
- 内核内嵌了 CLI 运行时（node.exe + cli 打进 exe 资源，首启解压到 `%LOCALAPPDATA%\yunti-desktop\runtime`），P2P / 中继 / UDP / 广播与 CLI 一致。
- 编译方式见 [desktop/README.md](desktop/README.md)。

## 内置测试地址 demo

没有第二台机器也能试。连接时把目标名字写成 `demo`，Worker 的 Room Durable Object 会自己扮演对面那台 agent（走 Cloudflare 中继，不经过 P2P；名字 `demo` 被保留，真 agent 不能叫这个名）。

```bash
yunti connect --room office --to demo --socks 127.0.0.1:1080
curl --socks5-hostname 127.0.0.1:1080 http://demo:80/
```

| 地址 | 用途 |
|---|---|
| `demo:80` | HTTP 测试页；`/json` 返回 JSON，`/big?mb=4` 下载测试数据（最多 6MB） |
| `demo:7` | TCP 回声，发什么回什么 |
| `demo:9` | UDP 回声（走 SOCKS5 UDP ASSOCIATE，或 `yunti forward --proto udp --target demo:9`） |

## 广播

给房间里所有**在线**的连接发一条消息。发送端加密一次，房间里的 `agent` / `connect` / `forward` 收到后直接打印：

```bash
yunti broadcast --room office --message "今晚 10 点维护" --name 站长
# 有口令的房间带上 --key；不在线的连接收不到，没有离线存储
```

- 加密：AES-256-GCM，密钥由 `房间名 + 口令` 派生（`sha256('yunti/broadcast/v1\n' + 房间名 + '\n' + 口令)`），房间名做附加认证数据；错口令或被改过的密文解不开。Cloudflare / Durable Object 只转发密文，不参与加解密。
- 速度：密文直接放在二进制帧 `[255][src] + blob` 里（没有 JSON、没有 base64），Durable Object 只读第一个字节判断是不是广播，然后把同一块数据循环发给房间里其他活跃 WebSocket；加密只做一次，所有接收端共用同一份密文。上限 512KB。
- 发广播的是一次性短连接（`quiet` 模式），不会触发别人的「对端上线 / 下线」提示；发完回执会告诉你几个连接收到了。

## 原理

```
访问方 yunti connect ──┐                            ┌── 内网主机 yunti agent ──▶ 目标（本机 / 局域网）
                       ├── ① WebRTC DataChannel（UDP 打洞，P2P，不经过 Cloudflare）
                       └── ② wss://…/ws（Worker + Durable Object：信令 + 中继）
```

0. **先在 Registry 登记。** 每台机器本地生成一份身份（`~/.yunti/identity.json`，里面是设备指纹 `fp1_…` 和一个 64 位随机密钥）；`yunti apply` 把指纹、密钥的哈希和联系方式交给 `Registry` Durable Object。管理员在 `/admin` 里通过、拒绝、改房间、改绑或撤销，下次连接时生效。
1. **两边都往外连。** 两边都主动连到 `wss://yunti.shiorko.dpdns.org/ws`，握手时带上设备指纹和密钥；Worker 先问 `Registry`（状态、房间范围），通过了才放进房间。没有公网 IP 的那边不用开任何入站端口。Worker 把 `房间名 + 口令` 做 SHA-256，映射到同一个 Durable Object 实例（房间）。
2. **交换地址。** 访问方发起 WebRTC offer，SDP 和 ICE candidate 用 JSON 经房间转给对方；每端同时向 `stun.cloudflare.com:3478` 询问自己的公网映射。
3. **先试直连。** ICE 拿候选地址互相发包做 UDP 打洞；成功后握手为 DTLS + SCTP 的 DataChannel（可靠有序、端到端加密）。这条路上 Cloudflare 只递了纸条。
4. **不通就中继。** 打洞超时 / 失败时，新连接落到房间的 WebSocket：每个二进制帧前只有 2 字节信封（`dst`、`src`），Durable Object 看一眼就转。两端跑同一套 mux 帧：`OPEN / DATA / CLOSE`，一条流对应一条 TCP 连接或一个 UDP 五元组；P2P 和信令断开时有重连和重试（退避）。

在上面再套一层应用协议就是三个功能：SOCKS5（CONNECT + UDP ASSOCIATE）、HTTP 代理（CONNECT + 普通 http）、TCP/UDP 端口转发。agent 侧每条 `OPEN` 都会先过策略检查（默认仅本机），再替对端 connect / send。

## 本地开发

```bash
# 1. 构建并启动本地 Worker（带 Durable Object 本地模拟）
cd worker && node build.mjs && npx wrangler dev        # http://127.0.0.1:8787

# 2. 另开终端，指向本地信令
node cli/bin/yunti.js doctor --server ws://127.0.0.1:8787/ws
node cli/bin/yunti.js agent --room demo --name nas --server ws://127.0.0.1:8787/ws
node cli/bin/yunti.js connect --room demo --to nas --socks 127.0.0.1:1080 --server ws://127.0.0.1:8787/ws

# 3. 冒烟测试（需要本地 Worker 跑着）
node test/smoke.mjs
```

调试日志：`YUNTI_DEBUG=1` 环境变量会打印 `[dbg]` 细节。

本地管理口令在 `worker/.dev.vars`（默认 `yunti-dev-admin`，仅本地 wrangler dev 生效，不进 git）。线上要另外设置 `ADMIN_KEY` secret。

测试相关：`test/smoke.mjs` 会用临时目录做 `YUNTI_HOME`，不会碰你真正的 `~/.yunti/identity.json`。

## 管理面板（/admin）

- 用管理口令登录（Worker 的环境变量 / secret `ADMIN_KEY`；本地开发看 `worker/.dev.vars`，线上部署后是另一个）。口令只存在当前标签页的 `sessionStorage`。
- 列表展示：状态、设备昵称、申请编号、联系方式 / 邮箱、设备指纹、申请时想用的房间、设备信息、申请留言、管理员备注、申请 / 通过 / 最近使用时间。
- 操作：通过、拒绝、撤销、重新待审、编辑（改昵称、状态、联系方式、授权房间、设备指纹、留言、备注）、删除。
- 授权房间写成逗号分隔的列表（如 `office, home`），`*` 表示全部房间；通过时如果没填，默认只授权申请时的那个房间。
- 改了之后对**下一次连接**生效；已经连着的会话不会被打断。
- Registry 的申请数据（联系方式、留言、设备信息）在 Durable Object 里是 AES-256-GCM 加密存的，密钥由 `ADMIN_KEY` 派生；存储里只有密文。
- 换 `ADMIN_KEY` 的正确姿势：先给 Worker 临时加一个 `OLD_ADMIN_KEY` secret（填旧口令）→ 再把 `ADMIN_KEY` 改成新口令 → 随便发一个管理请求（比如 `GET /api/admin/list`），Registry 会用旧口令解一次并用新口令重新加密落盘 → 确认数据还在后删掉 `OLD_ADMIN_KEY`。直接换而不走这一步，旧数据会解不开。

## 边界与注意事项

- **先申请才能用**：申请必须留联系方式 / 邮箱（CLI 的 `--contact`，服务端也会强制校验）；`/ws` 没有有效设备凭证会直接 403；未申请 / 待审核 / 被拒绝 / 被撤销 / 房间未授权都会在 CLI 里打出对应原因。删掉 `~/.yunti/identity.json` 等于换了一台设备，需要重新申请。
- **房间安全**：房间靠「房间名 + 口令」守门，知道的人就能进；别用弱口令。agent 默认只放行本机，`--allow-any` 等于把它变成出口节点。
- **中继可见性**：中继模式下 WebSocket 在 Cloudflare 边缘终结，数据会被解密转发，受 Cloudflare 隐私政策约束；敏感流量请优先走 P2P（端到端 DTLS 加密）。
- **免费额度**：Workers 免费计划每天 10 万次请求，Durable Object 的 WebSocket 每条消息也计一次请求。轻量自用够，重度使用请升级 $5/月付费计划；以 Cloudflare 官方文档为准。
- **别当公共代理跑大流量**：Cloudflare 服务条款对这类用法不友好。
- **对称 NAT**：打洞有概率失败，会自动落到中继，功能不受影响。
- **不是系统级 VPN**：应用层转发，只提供 SOCKS5 / HTTP 代理 / 端口转发，没有 TUN 网卡。

## 版权

© 2026 Shiorko. All rights reserved.
作者：Shiorko | 希科 · 官方唯一联系邮箱：shiorko@qq.com
版权声明：https://copyright.shiorko.dpdns.org

未经授权禁止商业使用、复制、发行、修改、去除版权标记等；个人非商业学习请完整保留版权信息。
