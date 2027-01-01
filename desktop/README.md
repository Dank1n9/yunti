# 云梯桌面版（Windows）

`yunti-desktop.exe`：给不想敲命令的人用的图形界面。双击打开，四个页签：

1. **申请与状态**：填邮箱提交申请，等管理员在管理面板通过
2. **当跳板**：把本机开放成内网主机（默认只允许连它自己的 127.0.0.1）
3. **访问代理**：本机开 SOCKS5 / HTTP 代理（目标名字填 `demo` 可以试内置测试地址）
4. **端口转发**：本地一个端口 ↔ 对面主机的一个地址
5. **游戏联机**：选游戏预设（我的世界 / 泰拉瑞亚 / 星露谷 / 饥荒 / 幻兽帕鲁 / 瓦尔海姆…），房主点「我是房主 · 开放房间」，朋友填房主名字点「我是朋友 · 加入」，一次拉起该游戏所有端口的转发，然后在游戏里「直接连接」127.0.0.1:端口。支持直接填 IP 的游戏；靠局域网广播自动发现房间的暂不支持。

界面用 C++ / Win32 自绘（GDI+：纸张色背景、松绿配色、圆角卡片、胶囊标签/按钮、分段选项），
Per-Monitor DPI 适配（清单声明 PerMonitorV2，WM_DPICHANGED 里重算字体和布局，所有尺寸按 DPI 缩放）。
输入框用原生 EDIT 控件，中文输入法正常。

功能内核内嵌了 yunti CLI 运行时（node.exe + cli 目录，打成 zip 塞进 exe 的 RCDATA 资源），
首次启动解压到 `%LOCALAPPDATA%\yunti-desktop\runtime`，之后直接复用。
所以 P2P 打洞、中继、UDP、广播、自动重连都和 CLI 完全一致。

## 自己编译

需要 MSYS2 的 mingw-w64 g++（g++ 16 测试过）和 windres：

```bash
cd desktop
node pack.mjs                        # 生成 assets/runtime.zip（当前 node.exe + ../cli）
windres resource.rc -O coff -o build/resource.o
g++ -std=c++17 -O2 -municode -mwindows -static -static-libgcc -static-libstdc++ \
    -o dist/yunti-desktop.exe yunti-win.cpp build/resource.o \
    -lcomctl32 -lole32 -lshell32 -lgdi32 -luser32 -ladvapi32 -lgdiplus -luuid
```

产物是单个 exe，约 39MB，只依赖系统自带的 DLL（comctl32 / gdi32 / gdiplus / user32 / shell32 / kernel32）。

- 顶部有实时延迟徽标：子进程（agent / connect / 游戏转发）每 3 秒互相 PING，同时测 P2P 直连与 Cloudflare 中继的往返延迟，桌面版解析 `[延迟]` 日志行并显示成 `延迟 P2P xxms · 中继 xxms`。
- 配置文件：`%APPDATA%\yunti-desktop\config.ini`
- 设备身份：与 CLI 共用 `~/.yunti/identity.json`
