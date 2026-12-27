<div align="center">
  <img src="src/main/assets/icon.png" width="92" alt="TidingsPro">
  <h1>TidingsPro</h1>
  <p><strong>越是快的时代，越要慢下来阅读。</strong></p>
  <p>把你所有想看的优质内容源聚合在一起，一次看个够。<br>一款 <strong>AI 原生、本地优先</strong> 的开源桌面 RSS 阅读器，把博客、资讯、公众号、社区、播客与视频收进同一个安静的窗口。</p>
  <p>
    <a href="LICENSE"><img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square"></a>
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/K-zhaochao/TidingsPro?style=flat-square&color=ff5c00"></a>
    <a href="https://tidings.info/"><img alt="Website" src="https://img.shields.io/badge/website-tidings.info-111827?style=flat-square"></a>
    <a href="https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md"><img alt="Tidings RSS" src="https://img.shields.io/badge/Tidings%20RSS-718%2B%20精选源-16a34a?style=flat-square"></a>
  </p>
  <p><strong>永久开源免费（Apache 2.0）</strong> · <strong>AI 原生</strong> · <strong>本地优先</strong> · <strong>无需注册</strong> · <strong>不限订阅</strong></p>
  <p>
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe"><strong>下载 Windows x64 安装程序</strong></a> ·
    <a href="https://gh-proxy.com/https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe">可选第三方加速</a> ·
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/SHA256SUMS.txt">GitHub 官方校验值</a> ·
    <a href="docs/releases/2.4.0.md">2.4.0 更新说明</a> ·
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/latest"><strong>GitHub Releases</strong></a>
  </p>
  <p>
    <a href="README.en.md">English</a> ·
    <a href="https://tidings.info/">上游官网</a> ·
    <a href="#开箱即读配套开源精选源目录-tidings-rss">精选订阅源</a> ·
    <a href="#ai-原生阅读体验">AI 能力</a> ·
    <a href="#本地运行与源码构建">源码构建</a> ·
    <a href="#二次开发指南">二次开发</a> ·
    <a href="#开源协议与授权说明">开源协议</a> ·
    <a href="#项目主页与友链">友链</a>
  </p>
</div>

TidingsPro 基于 [Tidings](https://github.com/fuxiaoai/tidings) 2.0.0 开发。本仓库提供 Windows 安装程序与跨平台源码。下方的 Mac 下载链接来自上游项目。

**LINUX DO 与私人订阅**　内置源已换为[官方最新话题](https://linux.do/latest.rss)。右键点击订阅源可以授权登录或加载更早的话题。在 **＋ → 私人订阅** 可添加私人 RSS 链接或个人令牌。凭据使用本机系统加密，加密不可用时仅本次有效。[查看 218 个地址的检查结果](docs/feeds-2.4.0.md)

**[中国大陆使用指南](docs/mainland.md)** · 在“发现 → 中文精选”一键添加 44 个中文源中的任意组合。支持公众号、B 站、知乎、小红书、微博的常见分享链接。可选中国大陆网络模式、国内 AI 预设、中文正文排版和离线拼音搜索。

Windows 安装版可在“设置 → 关于”检查更新，默认手动检查并从 GitHub 直连下载。第三方加速由 gh-proxy.com 运营。安装包未签名，手动下载后请先[核对官方 SHA-256](docs/releases/2.4.0.md)。

[2.2 中文检索与 Windows 验证记录](docs/performance-2.2.md) · [2.1 性能对比](docs/performance-2.1.md) · [从源码构建](BUILDING.md) · [反馈问题](https://github.com/K-zhaochao/TidingsPro/issues)

**中文分类**　简体中文界面会自动显示已有订阅的常见英文分类译名，无需重新导入。原始分类名、订阅源名称和同步关系保持不变。

**宽屏阅读**　打开文章后，点击正文左上角的 **收起侧栏**。右侧可以按章节跳转，也可以切换文章。点 **目录** 隐藏面板，点 **展开侧栏** 回到三栏。下次打开应用时会恢复上次的侧栏和目录开关状态。按 `Ctrl+,` 打开设置，可直接搜索“字号”“行距”或“下载线路”。

[![TidingsPro 宽屏阅读与右侧文章目录](docs/screenshots/reader-wide-zh.png)](docs/screenshots/reader-wide-zh.png)

[三栏阅读界面](docs/screenshots/reader-zh.png) · [中文设置](docs/screenshots/settings-zh.png) · [AI 总结示例](docs/screenshots/ai-summary-zh.webp)

## 为什么做 Tidings？

算法信息流让人越刷越快，真正记住的东西却越来越少；传统 RSS 虽然干净，但订阅一多依然读不完，外文长文门槛高，划下的好观点也容易散落不见。

Tidings 沿着两条主线重新整理桌面阅读：

- **本地优先，内容完全归你**：无需注册账号，不插信息流广告，不做算法推荐。订阅列表、文章正文、划线与笔记默认只保存在你的本机，支持标准 OPML 随时带走，也可连接自建 FreshRSS 双向同步。
- **AI 原生，长在阅读过程里**：用 **信息雷达** 先从每日未读里筛出值得读的话题，打开长文先看 **AI 总结**，看到存疑的观点选中原文直接 **追问 AI**，读外文一键展开 **逐段双语对照**。
- **全媒体聚合，一次看个够**：博客、资讯、微信公众号、技术社区（带楼层回帖）、视频频道、图片流与音频播客，全在一个桌面工作台里按各自最顺手的方式呈现。
- **永久开源免费，允许商用**：从 2.0 起采用 **Apache License 2.0**，不锁功能、不限订阅数量；AI 功能直接调用你自己配置的模型服务（支持主流云端 API 及 Ollama、LM Studio 等本地模型），无需经过任何中转服务器。

---

## 开箱即读：配套开源精选源目录 Tidings RSS

第一次接触 RSS，最容易卡在「去哪找高质量的源，网上的清单怎么一半都打不开」。Tidings 从第一屏就帮你把这件事解决掉。

<table>
  <tr>
    <td width="35%" align="center"><img src="docs/screenshots/start-zh.png" width="240" alt="Tidings 2.0 空阅读库中的一键导入精选 200 按钮"></td>
    <td>
      <h3>首次打开，点一下就有一整套高质量信息源</h3>
      <p>打开空的本地阅读库，直接点击中间栏的 <strong>一键导入精选 200</strong>。无需找地址、无需手动下载文件，也不需要注册任何账号。</p>
      <p>内置清单来自配套开源项目 <a href="https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md"><strong>Tidings RSS</strong></a>：200 个经过三轮实测校验的中英文优质源会按 14 个主题自动分好组并在后台刷新，点开感兴趣的分类就能直接读。</p>
    </td>
  </tr>
</table>

### 想要更多好源？欢迎逛逛配套开源项目 [Tidings RSS](https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md)

**[Tidings RSS](https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md)** 是与 Tidings 同步维护的**开源高质量 RSS 订阅源目录**（CC0 1.0 公共领域协议），专门解决「找源难、源失效、分类乱」的问题：

- **718 个持续校验的中英文优质源**：覆盖 AI、工程技术、安全、大厂技术号、科技媒体、技术周刊、科研论文、新闻、微信公众号、中文独立博客、技术社区、文化、视频与播客 **14 个方向**，定期跑实际解析器巡检可用性。
- **既可以逛目录单挑，也可以按主题整包导入**：项目里已经按兴趣拆好了十几个标准 OPML 订阅包，不仅适用于 Tidings，也兼容任意支持 OPML 的 RSS 阅读器。在 Tidings 中点 **＋ → 导入 OPML** 即可补充，重复订阅会自动跳过。

| 想看什么内容 | 数量 | 直接下载 OPML |
| --- | ---: | --- |
| ⭐ 精选 200（新手首选，14 个领域均衡覆盖） | `200` | [下载 `tidings-top200.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-top200.opml) |
| 📚 综合全集（收藏或导入后自行删减） | `718` | [下载 `tidings-all.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-all.opml) |
| 🤖 AI / 人工智能（模型发布、研究与一线工程） | `99` | [下载 `tidings-ai.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-ai.opml) |
| 🛠️ 工程与技术（编程、架构、开发工具与实践） | `419` | [下载 `tidings-engineering.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-engineering.opml) |
| ✍️ 中文独立博客（持续认真写作的个人站点） | `349` | [下载 `tidings-blogs.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-blogs.opml) |
| 💬 微信公众号 & 🏢 大厂技术号 | `30` / `40` | [公众号](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-wechat.opml) · [大厂技术号](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-company-tech.opml) |
| 👥 技术社区（V2EX、LINUX DO、HN、Reddit 等） | `14` | [下载 `tidings-communities.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-communities.opml) |
| 🎧 播客 & 🎬 视频频道 | `73` / `93` | [播客](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-podcasts.opml) · [视频](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-videos.opml) |

- 👉 **[前往 Tidings RSS 查看全部 718 个订阅源目录](https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md)** — 按分类逐条浏览站点介绍、挑喜欢的源单独订阅，或下载更多主题包（科技媒体、安全、周刊、科研、新闻等）
- 👉 **[零基础 RSS 入门指南](https://github.com/fuxiaoai/tidings-rss/blob/main/RSS-GUIDE.zh-CN.md)** — 第一次用 RSS？几分钟搞懂订阅、OPML 和阅读器的配合方式
- 👉 **[向 Tidings RSS 推荐优质订阅源](https://github.com/fuxiaoai/tidings-rss/blob/main/CONTRIBUTING.zh-CN.md)** — 欢迎提交你私藏的好博客、播客或频道，一起维护这份开放清单

---

## AI 原生阅读体验

Tidings 不把 AI 做成脱离正文的聊天玩具，而是让它贴着你读文章的每一个节点工作：

### 1. 每日信息雷达（AI Radar）

早上只有十分钟，面对几百条未读怎么办？打开 **信息雷达**，Tidings 会把讨论同一事件的报道聚到同一个主题下，过滤噪音、提炼核心进展，并给每条结论保留原文引用——先看全局，再点进最值得细读的那几篇。你还可以自定义关注方向、简报详略和语气。

### 2. 长文 AI 总结 & 针对原文追问

打开长文，顶部几秒生成要点总结，先判断值不值得深读；看到某个数据或结论有疑问，直接划选段落或在侧边栏向 AI 追问，回答紧扣当前文章上下文，随时对照原文核验。

| 每日信息雷达（话题聚类与原文引用） | 带着原文上下文继续追问 |
| :---: | :---: |
| [![Tidings 每日信息雷达](docs/screenshots/ai-radar-zh.webp)](docs/screenshots/ai-radar-zh.webp) | [![在文章旁边展开问答窗口](docs/screenshots/ask-article-zh.webp)](docs/screenshots/ask-article-zh.webp) |

### 3. AI 逐段双语对照翻译

遇到英文博客、技术论文或官方一手公告，按 `T` 开启逐段双语对照。原文与译文交错排布，术语、数字和作者原话都能就地核对；按 `⌘ / Ctrl + Enter` 收起列表，全窗口沉浸阅读长文。

[![双语阅读，原文和译文按段落交错显示](docs/screenshots/bilingual-zh.webp)](docs/screenshots/bilingual-zh.webp)

> **关于模型与隐私**：AI 完全按需使用。内置 OpenAI、Claude、Gemini、豆包、智谱 GLM、腾讯混元、DeepSeek、通义千问、Kimi、硅基流动、OpenRouter 等 20+ 主流服务预设，也支持通用 OpenAI / Anthropic 兼容协议以及 **Ollama、LM Studio** 等本地模型。在「设置 → AI 提供商」填入你自己的凭据并授权后，请求会从你的设备**直连你所选的服务商**，不经过任何第三方中转服务器。如果不想每天自动跑简报，可在设置中关闭「每日自动生成」。不配置 AI 同样可以完整使用订阅、阅读、划线、笔记与导出功能。

---

## 全媒体聚合与知识沉淀

### 划线、想法与 Obsidian 联动

读到打动你的句子，拖选即可用五种柔和颜色划线、写下想法或直接问 AI。所有摘录集中保存在「笔记」视图中，点一下就能精准跳回原文所在段落；支持将单篇文章或全部笔记导出为 Markdown / PDF，也能在「设置 → 三方集成」里直接写入你的 **Obsidian** 仓库。

可以按颜色筛选笔记，用关键词查找各页的原文、文章标题和想法。打开同一篇文章的另一条笔记时，阅读器会沿用已加载的正文和划线。

| 选中文字划线、写想法或问 AI | 从笔记列表精准回到原文位置 |
| :---: | :---: |
| [![选中文字后划线、写想法或问 AI](docs/screenshots/reading-highlights.webp)](docs/screenshots/reading-highlights.webp) | [![笔记列表与原文中的划线位置](docs/screenshots/reading-notes.webp)](docs/screenshots/reading-notes.webp) |

### 音频播客，边听边读

可在侧栏迷你播放器里调节倍速、下载单集或前后跳转 15 秒，切换文章也能继续收听。应用在本机保存倍速和最近 100 集的有效进度。重新打开未听完的单集，点击播放即可续听。

[![Tidings 播客播放界面和侧栏迷你播放器](docs/screenshots/podcast-player.webp)](docs/screenshots/podcast-player.webp)

### 视频卡片流 & 图片瀑布流

YouTube、B 站等视频源自动以封面卡片呈现，视觉类与摄影订阅以瀑布流网格浏览，不同内容各自匹配顺手的版式。

| 视频订阅卡片浏览 | 图片订阅瀑布流浏览 |
| :---: | :---: |
| [![视频订阅卡片](docs/screenshots/videos-feed-zh.webp)](docs/screenshots/videos-feed-zh.webp) | [![图片订阅瀑布流](docs/screenshots/images-feed-zh.webp)](docs/screenshots/images-feed-zh.webp) |

### 技术社区与论坛回帖

对于 V2EX、LINUX DO 等支持的社区源，正文下方直接按楼层展示完整回帖，一屏看完讨论脉络；遇到站点限制全文或嵌入播放时，按 `B` 即可在默认浏览器中打开原文。

[![论坛主题与楼层回帖](docs/screenshots/forum-zh.webp)](docs/screenshots/forum-zh.webp)

---

## 安装、本地存储与快捷键

### 下载与安装

- **Windows x64** 可直接下载 [TidingsPro 2.4.0 安装程序](https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe)。安装向导支持简体中文和英语，默认安装到当前用户的 `%LOCALAPPDATA%\Programs\TidingsPro`。升级前请先退出程序并备份阅读库，然后覆盖安装。卸载会保留阅读库。
  - 安装包未做代码签名，Windows SmartScreen 可能提示发布者未知。可用 PowerShell 的 `Get-FileHash .\TidingsPro-2.4.0-Windows-x64-Setup.exe -Algorithm SHA256` 与 [SHA256SUMS.txt](https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/SHA256SUMS.txt) 核对。
- **上游 macOS（12 及以上）**：点击左上角苹果菜单 →「关于本机」，M 系列芯片下载 [Apple 芯片版（arm64）](https://tidings.info/download/macos?arch=arm64)，Intel 处理器下载 [Intel 版（x64）](https://tidings.info/download/macos?arch=x64)。解压 ZIP 后将 `Tidings.app` 拖入「应用程序」即可。
  - **上游 Mac 安装包**已使用 Developer ID 签名并通过 Apple 公证。你可以通过 [GitHub Releases 与 SHA256SUMS](https://github.com/fuxiaoai/tidings/releases/latest) 核对文件校验值，或者按下方指南从源码自行构建。

### 本地存储、同步与网络说明

- **本机阅读库位置**：
  - macOS：`~/Library/Application Support/TidingsReader`
  - Windows：`%APPDATA%\TidingsReader`
- **数据安全与迁移**：旧版用户升级前请先备份数据。订阅清单可通过标准 OPML 导出迁移（注：OPML 仅包含订阅源，不含划线笔记与已读记录）。请妥善保管导出的 OPML 与配置包，它们可能包含私人订阅地址、本机路径或可选凭据。
- **跨设备同步**：在「设置 → 同步账户」中连接你自己部署的 **FreshRSS** 服务器，即可双向同步订阅、分类、文章、已读状态与收藏。
- 浏览中文精选无需联网。识别分享链接、添加订阅、刷新、提取全文和加载媒体会访问相关站点。常规模式下添加失败的 RSSHub 路由可能触发公共备用实例检测。开启中国大陆网络模式后，符合条件的本地公开路径只发给所选实例。点击连接检测会读取 IT之家和所选实例的微博热搜。Windows 更新按所选方式访问 GitHub，选择第三方加速后仅安装包下载通过 gh-proxy.com。

### 常用快捷键

| 快捷键 | 操作 | 快捷键 | 操作 |
| --- | --- | --- | --- |
| `J` / `↓` · `K` / `↑` | 下一篇 / 上一篇 | `T` | 开启 / 关闭 AI 双语翻译 |
| `M` | 切换已读 / 未读 | `⌘ / Ctrl + Enter` | 切换宽屏阅读 |
| `⌘ / Ctrl + D` | 收藏 / 取消收藏 | `⌘ / Ctrl + G` | 全局搜索（订阅源与文章） |
| `B` | 在浏览器中打开原文 | `⌘ / Ctrl + J` | 跳转到当前文章所属订阅源 |
| `⌘ / Ctrl + R` | 刷新当前视图 | `⌘ / Ctrl + ,` | 打开设置 |
| `⌘ / Ctrl + F` | 在当前正文中查找 | `Enter` / `Shift + Enter` | 查找下一处 / 上一处 |

按 `Esc` 结束正文查找。除查找等保留组合外，可在「设置 → 快捷键」调整按键。

---

## 本地运行与源码构建

无论你是想自己编译一个放心的本地安装包，还是准备修改界面与功能，按下面几步就能跑起来。

### 1. 环境准备

- **Node.js 24.15+ (24.x)**（随附 npm）
- **macOS 额外要求**：构建打包需要 Xcode 命令行工具，在终端执行 `xcode-select --install` 即可安装

### 2. 获取源码并用独立测试库启动

开发调试时建议指定 `TIDINGS_DATA_DIR` 指向临时目录，这样不会影响你日常使用的默认阅读库：

```bash
# 克隆仓库并按锁文件安装依赖
git clone https://github.com/K-zhaochao/TidingsPro.git
cd TidingsPro
npm ci

# macOS：使用独立临时阅读库启动（不污染日常数据）
TIDINGS_DATA_DIR="$(mktemp -d)" npm start

# 若想直接打开本机默认阅读库
npm start
```

Windows（PowerShell）：

```powershell
git clone https://github.com/K-zhaochao/TidingsPro.git
cd TidingsPro
npm.cmd ci

# 使用独立临时阅读库启动
$env:TIDINGS_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
npm.cmd start
```

### 3. 构建本地安装包

构建产物会输出到 `dist/reader-XXXXXX/` 目录下，终端会打印最终文件路径：

| 平台与目标 | 构建命令 | 输出产物 |
| --- | --- | --- |
| macOS（Apple 芯片） | `npm run build:mac:arm64` | `Tidings-<版本>-macOS-Apple-Silicon-arm64.zip` |
| macOS（Intel） | `npm run build:mac:x64` | `Tidings-<版本>-macOS-Intel-x64.zip` |
| macOS（双架构同时构建） | `npm run build` | 同目录下生成上述两个独立 ZIP |
| Windows（本机架构） | `npm run build` | 完整的 `Tidings` 文件夹（内含 `Tidings.exe`） |
| Windows x64 安装程序 | `npm run build:win` [构建说明](BUILDING.md#windows-setup) | `TidingsPro-<版本>-Windows-x64-Setup.exe` |

更详细的环境排障、双包校验脚本与产物验收步骤，见 **[完整构建指南（BUILDING.md）](BUILDING.md)**。

---

## 二次开发指南

Tidings 使用原生 **Electron + JavaScript（无臃肿构建框架）** 编写，结构直接、上手成本极低，非常适合二次开发、定制专属阅读器或集成内部知识库。

### 项目结构

```text
tidings/
├── main.js               # Electron 主进程入口、应用生命周期与窗口创建
├── preload.js            # 安全预加载桥接，向渲染层暴露受限 IPC 接口
├── src/
│   ├── main/             # 主进程核心：订阅解析、刷新调度、本地存储、FreshRSS、AI 请求、雷达、笔记与媒体代理
│   └── shared/           # 主进程与渲染进程共享逻辑：快捷键、笔记定位锚点、模型端点策略与类型定义
├── renderer/             # 前端界面：index.html、style.css、app.js、notes.js、i18n.js、provider-catalog.js
├── build.js              # 跨平台打包脚本（按 build-files.txt 精确复制运行文件）
├── build-files.txt       # 打包运行文件白名单（新增运行时文件必须同步登记）
└── tests/                # 单元测试、冒烟测试、订阅规模回归、Playwright E2E 与性能基准
```

### 快速定位要改的模块

| 你想定制什么 | 对应代码入口 |
| --- | --- |
| 界面布局、配色主题与中英文文案 | `renderer/index.html`、`renderer/style.css`、`renderer/app.js`、`renderer/i18n.js` |
| 订阅解析、刷新调度与站点适配 | `src/main/feed-service.js`、`src/main/feed-refresh-scheduler.js`、`src/main/forum-comments.js` |
| 本地存储、OPML 与 FreshRSS 同步 | `src/main/store.js`、`src/main/opml.js`、`src/main/freshrss-client.js` |
| 划线定位、笔记与导出 / Obsidian | `renderer/notes.js`、`src/shared/note-anchor.js`、`src/main/note-store.js` |
| AI 模型服务列表、授权与信息雷达 | `renderer/provider-catalog.js`、`src/main/ai-service.js`、`src/main/brief-service.js` |
| 快捷键默认值与按键解析 | `src/shared/shortcut-utils.js` |
| 新增主进程系统能力与 IPC | `main.js`、`src/main/ipc.js`、`preload.js` |

> **二次开发提示**：新增任何运行时脚本、静态资源或图标时，请同步把相对路径加入 [`build-files.txt`](build-files.txt)，并用 `npm run build` 实测打包产物，确保不只在开发模式可用。

### 运行自动化测试

```bash
npm run test:unit           # 单元测试（存储、解析、网络策略、快捷键、安全边界等）
npm run test:smoke          # 本机订阅导入与刷新冒烟测试
npm run test:subscriptions  # 149 / 150 / 151 / 200 / 2,000 订阅规模与 OPML 往返回归
npm run test:e2e            # Playwright 真实 Electron 窗口端到端测试
npm run test:perf:reader    # 三轮独立的解析、搜索、导入和同步基准
npm run test:perf           # 滚动、切文与搜索性能测试
```

完整的二次开发练习示例、代码规范与 PR 提交要求，请阅读 **[二次开发与贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md)**。欢迎提交 [Issue](https://github.com/K-zhaochao/TidingsPro/issues) 与 Pull Request。

---

## 开源协议与授权说明

- **软件协议**：Tidings 自 2.0 起采用 **[Apache License 2.0](LICENSE)** 开源协议，**永久开源免费，允许个人与商业使用、修改及二次分发**。
- **分发与二次开发要求**：
  1. 分发原版或衍生作品时，请附上完整的 [LICENSE](LICENSE) 许可证文本；
  2. 保留 [NOTICE](NOTICE) 中适用的版权与归属声明；
  3. 对修改过的文件作明确的变更说明；
  4. 遵循 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 中列出的第三方依赖与图标许可声明。
- **历史版本说明**：此前发布的 `v1.1.25` 仍适用其发布时附带的原始许可证。
- **内容与 AI 服务说明**：通过 RSS 呈现的文章、图片、视频与音频内容版权均归原作者或源站所有；AI 功能由用户自行配置第三方或本地模型服务，相关费用与服务条款以所选服务商为准。

---

## 项目主页与友链

上游 Tidings 由 **拂晓（Fuxiao / [@fuxiaoai](https://github.com/fuxiaoai)）** 开发。请在 [TidingsPro Issues](https://github.com/K-zhaochao/TidingsPro/issues) 反馈本分支及 Windows 安装程序的问题。

| 项目 / 站点 | 简介 |
| --- | --- |
| **[Tidings 官网](https://tidings.info/)** | Tidings 产品主页、下载入口、更新日志与使用支持 |
| **[Tidings RSS](https://github.com/fuxiaoai/tidings-rss/blob/main/README.zh-CN.md)** | 配套开源精选 RSS 订阅源目录：718 个持续校验的中英文优质源、精选 200 与 14+ 主题 OPML 订阅包（CC0-1.0） |
| **[拂晓个人主页](https://fxapp.cc/)** | 拂晓（Fuxiao）的个人网站，分享独立打磨的 macOS / iOS 应用与一线 AI 工程实践 |
| **[DirDeck](https://dirdeck.com/)** | 更好用的 Mac 文件管理软件：标签页与双栏工作区、压缩包免解压直览、本地闪电搜索与内置批量处理 |
| **[Better WebIM](https://github.com/fuxiaoai/better-webim)** | 开源 Chrome 扩展，小红书与 B 站网页私信增强助手（支持粘贴发图、预览核对与原图保存，MIT） |
