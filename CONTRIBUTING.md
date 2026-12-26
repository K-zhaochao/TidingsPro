# 二次开发与贡献

[English](#english) · [项目介绍](README.md) · [准备开发环境](BUILDING.md)

先按[构建指南](BUILDING.md)运行原版，确认空库可以打开。个人改动可以在本地完成。准备贡献时，Fork 仓库，克隆自己的副本，再用 `git switch -c feature/shortcuts` 为改动建一个分支。

## 从一个快捷键开始

例如，你想让自己的版本默认按 **O** 在浏览器打开原文。只改个人习惯时，在「设置 → 快捷键」里录入即可。想改变新安装用户的默认值，可按下面的步骤练习。

1. 打开 [shortcut-utils.js](src/shared/shortcut-utils.js)，把 `DEFAULT_SHORTCUTS` 中的 `openExternal: 'b'` 改成 `openExternal: 'o'`。保留动作名，已有的自定义绑定仍能按原来的键名读取。
2. 在 [shortcut-utils.test.js](tests/unit/shortcut-utils.test.js) 中把对应的解析预期从 `['B']` 改为 `['O']`。运行 `node --test tests/unit/shortcut-utils.test.js`，同时检查按键冲突和组合键处理。
3. 用[临时阅读库](BUILDING.md)重新启动。打开一篇有原文链接的文章，确认 **O** 能打开原文。在搜索框键入字母时，确认不会误触发操作。再用已有自定义快捷键的测试库检查设置是否保留。

## 按功能找代码

Tidings 使用 Electron 和 JavaScript。主进程管理阅读库、网络和系统能力。界面通过预加载脚本调用受限接口。修改已有功能时，先找到对应的入口和测试。

| 想改什么 | 从这里开始 | 验证重点 |
| --- | --- | --- |
| 布局、配色和文案 | [页面](renderer/index.html) · [样式](renderer/style.css) · [交互](renderer/app.js) · [语言](renderer/i18n.js) | 窄窗口、深浅色、中英文、键盘和减少动态效果 |
| 订阅解析和刷新 | [源解析](src/main/feed-service.js) · [调度](src/main/feed-refresh-scheduler.js) · [网络策略](src/main/network-policy.js) | 合成 Feed、重定向、超时、去重和失败重试 |
| 阅读库和同步 | [本地存储](src/main/store.js) · [FreshRSS](src/main/freshrss-client.js) · [同步服务](src/main/sync-account-service.js) | 旧库重开、离线状态、冲突与凭据保护 |
| 划线和笔记 | [界面](renderer/notes.js) · [原文定位](src/shared/note-anchor.js) · [笔记存储](src/main/note-store.js) | 切换文章后定位和导出 |
| 模型服务和雷达 | [服务列表](renderer/provider-catalog.js) · [授权](src/main/ai-consent.js) · [模型请求](src/main/ai-service.js) · [雷达](src/main/brief-service.js) | 模拟端点、未授权零请求、取消与失败恢复 |
| 新增系统操作 | [主进程](main.js) · [IPC](src/main/ipc.js) · [桥接](preload.js) | 校验调用来源和参数，保持渲染进程隔离 |

新增运行文件时，同步更新 [build-files.txt](build-files.txt)。新增依赖时，区分运行和开发依赖，检查锁文件、来源及[许可声明](THIRD_PARTY_NOTICES.md)。用 `npm run build` 验证实际产物，避免只在开发目录可用。

## 选择测试

在仓库根目录运行。单测和冒烟测试是起点。按改动范围补回归用例，桌面测试需要解锁屏幕并逐套运行。使用合成数据、回环服务和临时目录。

| 命令 | 验证范围 / Coverage |
| --- | --- |
| `npm run test:unit` | 主进程、存储、网络、解析和安全边界 / Unit tests |
| `npm run test:smoke` | 本机订阅导入与刷新 / Local import and refresh |
| `npm run test:subscriptions` | 149、150、151、200 和 2,000 个源，持久化与 OPML / Feed counts and OPML round trips |
| `npm run test:e2e` | Electron 真实窗口，串行执行 / Desktop workflows, one worker |
| `npm run test:perf` | 滚动、切文、搜索 / Scrolling, navigation and search |
| `npm run test:perf:reader` | [解析、搜索、批量操作与同步](docs/performance-2.1.md) / Parsing, search, bulk updates and sync |
| `npm run test:perf:scroll` | 文章列表逐行滚动与大跨度跳转 / Article list scrolling and jumps |
| `npm run test:perf:media` | 媒体网格和雷达 / Media grids and Radar |
| `npm run test:perf:switch` | 大库查询 / Large-library queries |
| `npm run test:perf:refresh-soak` | 连续刷新 / Repeated refresh |
| `npm run test:perf:refresh-gate` | 刷新写入、连续刷新和并发交互 / Writes, soak and interactions during refresh |

## 提交前

- 说明用户遇到的问题、复现步骤、修改后的行为、操作系统和实测结果。标明尚未验证的平台。
- 只暂存相关文件。用 `git diff --cached --check` 和 `git diff --cached` 检查变更，再核对提交身份和公开邮箱。
- 公开 Issue、日志或图片前，清除本机路径、用户名、订阅地址和令牌。不要提交阅读库、配置导出、个人 OPML、签名材料或安装包。

如需报告涉及隐私或安全的问题，请直接联系 **拂晓（fuxiaoai）**（[fxapps@163.com](mailto:fxapps@163.com)）。请先用合成数据说明复现步骤。

## English

Start with the [build guide](BUILDING.md#english) and a disposable library. Fork the project and use a feature branch. For a small first change, set `DEFAULT_SHORTCUTS.openExternal` to `'o'` in [shortcut-utils.js](src/shared/shortcut-utils.js), update its expected chord to `['O']` in the [test](tests/unit/shortcut-utils.test.js) and run `node --test tests/unit/shortcut-utils.test.js`. Check a fresh profile, an existing custom binding and typing in a search field.

Keep UI strings in [i18n.js](renderer/i18n.js). Check both themes, Chinese and English, keyboard navigation and reduced motion. Keep system access in the main process, expose narrow methods via [preload.js](preload.js) and validate IPC senders and network targets. List new runtime files in [build-files.txt](build-files.txt) and check dependency licenses.

Run `npm run test:unit`, `npm run test:smoke` and the relevant suites in the table above. Use synthetic data and loopback servers. Run desktop suites one at a time on an unlocked desktop. Test the packaged app on the target OS. Include reproduction steps, behavior changes, platforms and test results in your pull request. Review staged changes and your public commit identity. Keep personal paths, credentials, feed URLs, logs and binaries out of submissions.

For a privacy or security report, contact **Fuxiao (fuxiaoai)** at [fxapps@163.com](mailto:fxapps@163.com). Use synthetic data to describe how to reproduce the issue.
