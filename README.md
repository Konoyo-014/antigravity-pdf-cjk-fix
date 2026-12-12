# antigravity-pdf-cjk-fix (Antigravity Plus)

[English Documentation](README.en.md)

针对 **Google Antigravity Desktop (macOS)** 内置 PDF 预览器渲染中文及 CJK PDF 文档时文字空白的离线运行时修复工具，保留官方代码签名、跨官方自动更新持续生效，并支持按需同时加载社区中文界面汉化（[Antigravity-Chinese-Localization](https://github.com/antigravity-cn-community/Antigravity-Chinese-Localization)）。

## 问题根因

Antigravity Desktop 的内置 PDF 预览由 `Contents/Resources/bin/language_server` 内嵌 Web Bundle 中的 `pdfjs-dist`（`5.3.93`）实现，存在两处缺失：

1. 内嵌的 ZIP 静态资源包只包含 `workers/pdf.min.mjs`、`workers/pdf.worker.mjs` 与 `workers/pdfjs_loader.mjs`，未打包 `cmaps/`（`.bcmap` 字符映射表）与 `standard_fonts/` 目录。
2. 前端封装类 `aFe.prototype.load(a, b)` 支持读取 `b.cMapUrl` 和 `b.standardFontDataUrl`，但调用点 `sGe` 与 `tGe` 均未传入第二个参数 `b`。

当预览包含预定义 CID CMap（如 `UniGB-UCS2-H`、`UniGB-UTF16-H`、`GBK-EUC-H`、`UniCNS-UTF16-H`）或非嵌入标准字体的中文 PDF（成绩单、发票、公文、学术讲义等）时，`BaseCMapReaderFactory.fetch` 抛出缺少 `cMapUrl` 参数的异常，字体退化为 `ErrorFont`，中文字符全部渲染为空白。

## 实测修复效果

使用 `/Applications/Antigravity.app`（`2.39.0`）内嵌的原版 `pdf.min.mjs` + `pdf.worker.mjs` 对比测试：

| 测试用例 | 修复前提取中文字数 | 修复前非白像素数 | 修复后提取中文字数 | 修复后非白像素数 |
| :--- | :---: | :---: | :---: | :---: |
| `UniGB-UCS2-H` (`STSong-Light`) | `0` | `0` | `9` | `3,928` |
| `UniGB-UTF16-H` (`SimHei`) | `0` | `0` | `8` | `5,053` |
| `GBK-EUC-H` (`SimSun`) | `0` | `0` | `4` | `1,914` |
| `UniCNS-UTF16-H` (`MSung-Light`) | `0` | `0` | `8` | `5,284` |

## 工作原理

在 Apple Silicon macOS 上，直接修改 `/Applications/Antigravity.app/Contents/Resources/app.asar` 会破坏 Google Developer ID 整包签名与 `Info.plist` 中的 `ElectronAsarIntegrity` 校验，触发系统「应用已损坏，无法打开」拦截，且官方每次更新都会整包覆写。

本工具参考 `Antigravity-Chinese-Localization` 的保留签名启动思路，通过 Electron 私有匿名管道 `--remote-debugging-pipe`（继承文件描述符 3/4，不开放任何 TCP 调试端口）在运行时拦截并补齐离线资源：

```mermaid
flowchart LR
    Launcher["Antigravity Plus.app / agy-plus"] -->|"spawn --remote-debugging-pipe"| App["/Applications/Antigravity.app (官方原版签名)"]
    Launcher -->|"浏览器级 CDP Fetch.enable"| Intercept["拦截 /workers/pdfjs_loader.mjs 与 /__agy_pdf_assets/*"]
    Intercept -->|"本地 168 个 CMap + 14 个标准字体 + ICC/WASM"| PDFJS["内置 pdfjs-dist 渲染引擎"]
    Launcher -->|"主世界 __resolvePdfjs 降级钩子"| PDFJS
    Launcher -->|"隔离世界按需注入 (可选)"| I18N["Antigravity-Chinese-Localization 词典"]
    Watch["LaunchAgent WatchPaths"] -->|"监听 Info.plist 版本变化"| Notify["自动巡检新版本并桌面提醒"]
```

- **不修改官方应用包**：Google Developer ID 签名、`Squirrel.Mac` 官方自动更新、账号登录态与历史对话完整保留。
- **零竞态与双层兼容**：浏览器级 `Fetch.enable` 早于任意恢复标签页、iframe 与 Web Worker 启动；同时保留主世界 `globalThis.__resolvePdfjs` 访问器作为改名降级防线；若未来官方版本自行传入 `cMapUrl`，补丁自动让位。
- **100% 本地离线**：内置 `pdfjs-dist@5.3.93` 全部 168 个 `.bcmap`、14 个标准字体、ICC 与版本门控的 WASM 资源，无外网或 CDN 依赖。
- **沙箱词典读取**：启用界面汉化时，在无 `fs`/`require`/`process` 的 `vm` 隔离环境中解析纯词典对象，避免宿主机执行第三方脚本。

## 环境要求

- macOS 13 及以上（支持 Apple Silicon 与 Intel）
- Node.js `>= 20.0.0`
- 已安装官方原版 `/Applications/Antigravity.app`

## 安装与使用

### 1. 克隆并安装

```bash
git clone https://github.com/Konoyo-014/antigravity-pdf-cjk-fix.git
cd antigravity-pdf-cjk-fix

# 仅安装 PDF 中文/CJK 修复
./scripts/install-macos.sh

# 安装 PDF 中文修复并同时克隆集成中文界面汉化
./scripts/install-macos.sh --with-i18n

# 如果本机已有 Antigravity-Chinese-Localization 仓库，直接指定路径
./scripts/install-macos.sh --i18n-repo /path/to/Antigravity-Chinese-Localization
```

安装脚本会创建：
- `~/Applications/Antigravity Plus.app`（复用官方图标，启动后释放入口进程，不占多余程序坞图标，不弹终端窗口）
- `~/.local/bin/agy-plus`（命令行入口）
- `~/Library/LaunchAgents/org.antigravity-pdf-cjk-fix.watcher.plist`（监听官方版本更新并巡检新版本状态）

### 2. 日常启动

- **图形界面**：退出当前原版 Antigravity，之后通过 Spotlight 或 `~/Applications/Antigravity Plus.app` 打开（可固定到程序坞）。官方自动更新后重新从该入口打开即自动生效。
- **命令行**：

```bash
agy-plus                   # 启动并同时启用 PDF 中文修复与中文界面（若已配置汉化仓库）
agy-plus --no-i18n         # 仅启用 PDF 中文渲染修复，保留英文界面
agy-plus --restart         # 优雅退出当前原版 Antigravity 并切换为增强模式
agy-plus --check           # 检查官方签名、内置 PDF 状态、离线资源与运行状态
agy-plus --update-i18n     # 手动拉取最新中文汉化词库
```

### 3. 卸载

```bash
./scripts/uninstall-macos.sh          # 移除桌面启动器、命令行链接与监听服务
./scripts/uninstall-macos.sh --purge  # 同步清理日志、状态与配置目录
```

## 关于 macOS 权限继承的说明

- **应用内部数据与授权全部继承**：Google 账号登录态、插件账号、对话记录、工作区设置、Rules/Skills/MCP 与钥匙串凭证继续读写原版目录，无需重新登录。
- **macOS 系统「隐私与安全性」（TCC）权限**：由于 macOS 按顶层责任进程记录屏幕录制、辅助功能、麦克风与受保护文件夹权限，首次通过 `Antigravity Plus.app` 触发对应功能时系统会弹出一次授权提示，允许后在后续官方升级中持续保留；原版 `/Applications/Antigravity.app` 名下原有的系统权限不受影响。

## 测试

```bash
npm run test:unit   # 单元测试（无需本机安装 Antigravity，适用于 CI）
npm run test:e2e    # 使用真实 Chrome + Antigravity 内嵌 pdf.js 的 4 种 CJK 编码渲染对比测试
npm run test:live   # 启动真实 Google 签名 /Applications/Antigravity.app 的零延迟端到端测试
npm test            # 运行全部测试
```

## 致谢与许可

- 代码部分基于 [MIT License](LICENSE) 开源。
- `assets/` 中的 CMap、标准字体、ICC 与 WASM 资源来自 [Mozilla PDF.js (`pdfjs-dist@5.3.93`)](https://github.com/mozilla/pdf.js)（Apache-2.0 及各子目录附带的开源许可）。
- macOS 保留签名 `--remote-debugging-pipe` 启动架构参考了 [antigravity-cn-community/Antigravity-Chinese-Localization](https://github.com/antigravity-cn-community/Antigravity-Chinese-Localization)。
