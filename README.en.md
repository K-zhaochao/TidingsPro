<div align="center">
  <img src="src/main/assets/icon.png" width="92" alt="TidingsPro">
  <h1>TidingsPro</h1>
  <p><strong>In a faster world, slow down and read what matters.</strong></p>
  <p>Bring every high-signal source you care about into one calm window—blogs, news, newsletters, forums, podcasts, and videos, read at your own pace.<br>An <strong>AI-native, local-first</strong> open-source desktop RSS reader.</p>
  <p>
    <a href="LICENSE"><img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square"></a>
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/K-zhaochao/TidingsPro?style=flat-square&color=ff5c00"></a>
    <a href="https://tidings.info/"><img alt="Website" src="https://img.shields.io/badge/website-tidings.info-111827?style=flat-square"></a>
    <a href="https://github.com/fuxiaoai/tidings-rss"><img alt="Tidings RSS" src="https://img.shields.io/badge/Tidings%20RSS-718%2B%20Curated%20Feeds-16a34a?style=flat-square"></a>
  </p>
  <p><strong>Free &amp; Open Source Forever (Apache 2.0)</strong> · <strong>AI-Native</strong> · <strong>Local-First</strong> · <strong>No Account</strong> · <strong>Unlimited Feeds</strong></p>
  <p>
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe"><strong>Download for Windows x64</strong></a> ·
    <a href="https://gh-proxy.com/https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe">Optional third-party mirror</a> ·
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/SHA256SUMS.txt">GitHub checksums</a> ·
    <a href="docs/releases/2.4.0.md">2.4.0 release notes (中文)</a> ·
    <a href="https://github.com/K-zhaochao/TidingsPro/releases/latest"><strong>GitHub Releases</strong></a>
  </p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="https://tidings.info/">Upstream website</a> ·
    <a href="#start-reading-in-one-click-with-tidings-rss">Curated Feeds</a> ·
    <a href="#ai-native-reading-workflow">AI Features</a> ·
    <a href="#run-and-build-from-source">Build from Source</a> ·
    <a href="#secondary-development-and-architecture">Develop</a> ·
    <a href="#license-and-redistribution">License</a> ·
    <a href="#homepage-and-friends">Friends</a>
  </p>
</div>

TidingsPro is based on [Tidings](https://github.com/fuxiaoai/tidings) 2.0.0. This repository provides the Windows installer and cross-platform source code. The Mac downloads below come from upstream.

**Chinese category labels**　The Simplified Chinese interface recognizes common English folder names in existing libraries offline. Original names are preserved for editing, sync and OPML export.

**Wide reading**　Open an article and choose **Collapse sidebars**. Use **Contents** to show or hide the outline and article list on the right. Choose **Show sidebars** to return to the three-pane view. The app remembers both sidebar and directory visibility when you restart. Search for a setting by name in the settings window. [See the new reader (中文)](docs/screenshots/reader-wide-zh.png).

**Private subscriptions and LINUX DO**　Under **+ → Private feed**, choose a site sign-in, personal Bearer token or private RSS URL. Credentials use local OS encryption when available and stay in memory otherwise. Right-click the official [LINUX DO feed](https://linux.do/latest.rss) to load older topics. [Review the feed checks (中文)](docs/feeds-2.4.0.md)

**[Mainland China guide (中文)](docs/mainland.md)** · Discover 44 Chinese feeds, paste public WeChat, Bilibili, Zhihu, Xiaohongshu and Weibo links, choose a trusted RSSHub instance, configure mainland AI providers, adjust Chinese typography and search titles by offline Pinyin.

Check for updates under **Settings → About** on Windows. The defaults are manual checks and direct GitHub downloads. The optional download relay is operated by gh-proxy.com. The installer is unsigned. Check the [official SHA-256](docs/releases/2.4.0.md) before running a manual download.

[2.2 Chinese search and Windows tests (中文)](docs/performance-2.2.md) · [2.1 benchmarks (中文)](docs/performance-2.1.md) · [Build instructions](BUILDING.md#english) · [Report an issue](https://github.com/K-zhaochao/TidingsPro/issues)

[![Tidings AI article summary and three-pane reading workspace](docs/screenshots/ai-summary-en.webp)](docs/screenshots/ai-summary-en.webp)

## Why Tidings?

Algorithmic feeds push you to scroll faster while remembering less. Classic RSS readers keep the noise out, yet hundreds of unread items still pile up, foreign-language essays remain slow to get through, and great passages vanish once you close the tab.

Tidings is built around two ideas:

- **Local-first ownership**: No account, no injected feed ads, no algorithmic feed manipulation. Your subscriptions, articles, highlights, and notes stay on your machine by default. Export anytime via standard OPML, or connect your own FreshRSS server for two-way sync.
- **AI built into reading, not bolted on**: Start your day with **AI Radar** to cluster unread stories into a high-signal brief, catch the gist of long essays with **Article Summary**, select a passage to **Ask AI in context**, and toggle **paragraph-by-paragraph bilingual translation** with a single keystroke.
- **Every format in one workspace**: Blogs, news, newsletters, forums with threaded replies, video cards, image galleries, and audio podcasts—each rendered in a layout built for that medium.
- **Free and open source forever**: Licensed under **Apache License 2.0**, permitting commercial use, with unlimited subscriptions and zero feature paywalls. Bring your own cloud API key or local model (Ollama, LM Studio, and more)—requests go straight from your machine to the provider you choose.

---

## Start Reading in One Click with Tidings RSS

The hardest part of starting with RSS is rarely the reader—it is figuring out what is worth subscribing to and avoiding dead feed links. Tidings solves that on launch.

<table>
  <tr>
    <td width="35%" align="center"><img src="docs/screenshots/start-en.png" width="240" alt="Import the Top 200 button in an empty Tidings 2.0 library"></td>
    <td>
      <h3>A complete high-signal library in one click</h3>
      <p>Open Tidings with an empty local library and click <strong>Import the Top 200</strong> in the middle pane—no hunting for URLs, downloading files, or creating an account.</p>
      <p>Powered by our companion open-source catalog <a href="https://github.com/fuxiaoai/tidings-rss"><strong>Tidings RSS</strong></a>, 200 repeatedly validated Chinese and English sources are organized into 14 topics and begin refreshing immediately.</p>
    </td>
  </tr>
</table>

### Want to discover more feeds? Explore [Tidings RSS](https://github.com/fuxiaoai/tidings-rss)

**[Tidings RSS](https://github.com/fuxiaoai/tidings-rss)** is our companion **open-source curated RSS feed directory (CC0 1.0)** built specifically to solve feed discovery and link rot:

- **718 actively validated sources across 14 categories**: Covering AI, engineering, security, company engineering blogs, tech media, newsletters, research, world news, independent blogs, communities, culture, videos, and podcasts—each checked across multiple rounds with Tidings' real parser.
- **Browse individually or import topic bundles**: Ready-to-import standard OPML files that work in Tidings (**+ → Import OPML**, duplicates automatically skipped) as well as any other OPML-compatible RSS reader.

| What are you in the mood for? | Feeds | Direct OPML Download |
| --- | ---: | --- |
| ⭐ Top 200 (recommended starter across all 14 topics) | `200` | [Download `tidings-top200.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-top200.opml) |
| 📚 Complete Collection (full archive to prune as you like) | `718` | [Download `tidings-all.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-all.opml) |
| 🤖 AI (model releases, research, and engineering) | `99` | [Download `tidings-ai.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-ai.opml) |
| 🛠️ Engineering & Tech (software, systems, and tools) | `419` | [Download `tidings-engineering.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-engineering.opml) |
| ✍️ Chinese Independent Blogs (active personal writers) | `349` | [Download `tidings-blogs.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-blogs.opml) |
| 🏢 Company Engineering Blogs & 📰 Tech Media | `40` / `10` | [Company Tech](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-company-tech.opml) · [Tech Media](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-tech-media.opml) |
| 👥 Communities (Hacker News, Reddit, V2EX, LINUX DO) | `14` | [Download `tidings-communities.opml`](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-communities.opml) |
| 🎧 Podcasts & 🎬 Videos | `73` / `93` | [Podcasts](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-podcasts.opml) · [Videos](https://github.com/fuxiaoai/tidings-rss/releases/latest/download/tidings-videos.opml) |

- 👉 **[Browse all 718 feeds and 14 categories on Tidings RSS](https://github.com/fuxiaoai/tidings-rss)** — Inspect individual sources, browse every topic bundle (security, weeklies, research, news, WeChat feeds, etc.), and view validation reports
- 👉 **[Beginner's Guide to RSS](https://github.com/fuxiaoai/tidings-rss/blob/main/RSS-GUIDE.md)** — New to RSS? A short, practical intro to feeds and OPML
- 👉 **[Suggest a Feed to Tidings RSS](https://github.com/fuxiaoai/tidings-rss/blob/main/CONTRIBUTING.md)** — Share your favorite blogs, podcasts, or channels with the community

---

## AI-Native Reading Workflow

### 1. Daily AI Radar

When unread posts pile up overnight, **AI Radar** groups overlapping coverage by topic, surfaces what actually moved forward, and links every point straight back to the original articles. Customize your focus topics, tone, and briefing depth anytime.

### 2. Article Summary & Ask in Context

Get the key takeaways of a long read in seconds before deciding how deep to dive. Have a question about a benchmark or claim halfway down? Select the passage or open the side chat to ask AI with the full article right in view.

| Daily AI Radar (topic clusters with citations) | Ask follow-up questions in context |
| :---: | :---: |
| [![Tidings Daily AI Radar](docs/screenshots/ai-radar-en.webp)](docs/screenshots/ai-radar-en.webp) | [![Question and answer alongside the original article](docs/screenshots/ask-article-en.webp)](docs/screenshots/ask-article-en.webp) |

### 3. Paragraph-by-Paragraph Bilingual Translation

Press `T` to read foreign-language blogs, papers, or announcements with source and translation interleaved paragraph by paragraph. Press `Cmd/Ctrl + Enter` to hide the sidebars and focus on a single long read.

[![Original and translated paragraphs in Tidings](docs/screenshots/bilingual-en.webp)](docs/screenshots/bilingual-en.webp)

> **Bring your own AI, keep your privacy**: AI is completely optional. Tidings ships with presets for 20+ providers (OpenAI, Anthropic, Gemini, Doubao, Zhipu GLM, Tencent Hunyuan, DeepSeek, Alibaba Bailian, Moonshot, SiliconFlow, OpenRouter, etc.) plus generic OpenAI/Anthropic-compatible endpoints and local runtimes like **Ollama** and **LM Studio**. Once configured in **Settings → AI Provider** and authorized, requests go directly from your device to your chosen service with no Tidings proxy in between. Turn off **Generate daily** if you prefer manual briefs only. Subscribing, reading, highlighting, and exporting work 100% without AI.

---

## Multi-Format Reading & Knowledge Capture

### Highlights, Notes & Obsidian Integration

Select any passage to highlight it in five soft colors, jot down a note, or ask AI about that excerpt. Review everything in the **Notes** view and jump right back to the original paragraph. Export individual articles or your full notes library as Markdown or PDF, or save directly into your **Obsidian** vault under **Settings → Integrations**.

Filter notes by color and search all pages for quoted text, article titles, and thoughts. Opening a different note on the same article reuses the loaded text and highlights.

| Highlight, annotate, or ask AI | Jump from Notes back to the original context |
| :---: | :---: |
| [![Highlight toolbar](docs/screenshots/reading-highlights.webp)](docs/screenshots/reading-highlights.webp) | [![Notes beside the original passage](docs/screenshots/reading-notes.webp)](docs/screenshots/reading-notes.webp) |

### Built-In Podcast Player

Listen to audio feeds directly inside Tidings with playback speed control, episode downloads, and 15-second skip buttons. Switch over to read an article and the sidebar mini player keeps going without interrupting your episode. The player remembers your preferred speed and up to 100 unfinished episodes locally. Press Play to resume an episode.

[![Podcast controls and sidebar mini player](docs/screenshots/podcast-player.webp)](docs/screenshots/podcast-player.webp)

### Video Cards & Image Masonry

Video feeds like YouTube and Bilibili appear as browsable thumbnail cards, while photography and visual feeds render as clean masonry grids.

| Video feeds as browsable cards | Image feeds as a masonry grid |
| :---: | :---: |
| [![Video cards](docs/screenshots/videos-feed-en.webp)](docs/screenshots/videos-feed-en.webp) | [![Photo masonry feed](docs/screenshots/images-feed-en.webp)](docs/screenshots/images-feed-en.webp) |

### Forum Threads & Replies

For supported communities such as V2EX and LINUX DO, Tidings fetches and displays numbered replies right beneath the original post. Whenever a site restricts full text or embedded playback, press `B` to open the source page in your browser.

[![Forum thread and replies](docs/screenshots/forum-en.webp)](docs/screenshots/forum-en.webp)

---

## Install, Local Data & Shortcuts

### Installation

- **Windows x64** — Download [TidingsPro 2.4.0 Setup](https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/TidingsPro-2.4.0-Windows-x64-Setup.exe). Choose English or Simplified Chinese. The installer defaults to `%LOCALAPPDATA%\Programs\TidingsPro` for the current user. To upgrade, exit the app, back up your library and install over the previous version. Uninstalling keeps your library.
  - The installer is unsigned and may trigger a SmartScreen warning. Run `Get-FileHash .\TidingsPro-2.4.0-Windows-x64-Setup.exe -Algorithm SHA256` in PowerShell and compare the result with [SHA256SUMS.txt](https://github.com/K-zhaochao/TidingsPro/releases/download/v2.4.0/SHA256SUMS.txt).
- **Upstream macOS (12 or later)**: Open **Apple menu → About This Mac**. Download [Apple Silicon (arm64)](https://tidings.info/download/macos?arch=arm64) for M-series chips or [Intel (x64)](https://tidings.info/download/macos?arch=x64) for Intel processors. Unzip the archive and drag `Tidings.app` into **Applications**.
  - **Upstream Mac downloads** are signed with Developer ID and notarized by Apple. Verify checksums against [GitHub Releases & SHA256SUMS](https://github.com/fuxiaoai/tidings/releases/latest), or build locally from source below.

### Local Storage, Sync & Network Transparency

- **Default library location**:
  - macOS: `~/Library/Application Support/TidingsReader`
  - Windows: `%APPDATA%\TidingsReader`
- **Migration & backups**: Back up your existing library before upgrading from earlier editions. OPML transfers subscriptions only (highlights and read state are stored separately). Treat exported OPML and config packages as private—they may include personal feed URLs, local paths, or optional credentials.
- **Cross-device sync**: Connect your own **FreshRSS** server in **Settings → Sync accounts** for two-way sync of subscriptions, categories, read state, and starred articles.
- Browsing the built-in directory works offline. Resolving links, subscribing, refreshing and loading articles or media can contact the sites involved. In normal mode, failed RSSHub additions may trigger checks of public alternatives. Mainland mode routes eligible public paths in the local library to the selected operator only. A manual connectivity check reads IT Home and Weibo trending via your instance. Windows update checks use GitHub. Only installer downloads can use the optional gh-proxy.com relay.

### Keyboard Shortcuts

| Shortcut | Action | Shortcut | Action |
| --- | --- | --- | --- |
| `J` / `↓` · `K` / `↑` | Next / previous item | `T` | Toggle AI bilingual translation |
| `M` | Toggle read / unread | `Cmd/Ctrl + Enter` | Immersive full-window reading |
| `Cmd/Ctrl + D` | Save / unsave article | `Cmd/Ctrl + G` | Global search (feeds & articles) |
| `B` | Open original in browser | `Cmd/Ctrl + J` | Jump to article's feed |
| `Cmd/Ctrl + R` | Refresh current view | `Cmd/Ctrl + ,` | Open settings |
| `Cmd/Ctrl + F` | Find in the current article | `Enter` / `Shift + Enter` | Next / previous match |

Press `Esc` to close Find. Customize other shortcuts under **Settings → Shortcuts**. Find is reserved.

---

## Run and Build from Source

### 1. Prerequisites

- **Node.js 24.15+ (24.x)** (includes npm)
- **macOS packaging**: Xcode Command Line Tools (`xcode-select --install`)

### 2. Clone and Launch with an Isolated Dev Library

Use `TIDINGS_DATA_DIR` to launch with a fresh temporary library so your everyday subscriptions remain untouched:

```bash
git clone https://github.com/K-zhaochao/TidingsPro.git
cd TidingsPro
npm ci

# macOS: launch with an isolated temporary library
TIDINGS_DATA_DIR="$(mktemp -d)" npm start

# Or launch with your default library
npm start
```

Windows (PowerShell):

```powershell
git clone https://github.com/K-zhaochao/TidingsPro.git
cd TidingsPro
npm.cmd ci

# Launch with an isolated temporary library
$env:TIDINGS_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
npm.cmd start
```

### 3. Build Desktop Packages

Builds are written into a fresh `dist/reader-XXXXXX/` directory and the output paths are printed on completion:

| Platform & Target | Command | Output |
| --- | --- | --- |
| macOS (Apple Silicon) | `npm run build:mac:arm64` | `Tidings-<version>-macOS-Apple-Silicon-arm64.zip` |
| macOS (Intel) | `npm run build:mac:x64` | `Tidings-<version>-macOS-Intel-x64.zip` |
| macOS (both architectures) | `npm run build` | Both separate ZIP archives in one directory |
| Windows (host architecture) | `npm run build` | Complete `Tidings` folder containing `Tidings.exe` |
| Windows x64 installer | `npm run build:win` [Build guide](BUILDING.md#windows-setup) | `TidingsPro-<version>-Windows-x64-Setup.exe` |

For troubleshooting, dual-package verification (`tests/mac-packages.js`), and full verification steps, see **[BUILDING.md](BUILDING.md#english)**.

---

## Secondary Development and Architecture

Tidings is written in plain **Electron + JavaScript** with no heavy bundler stack, making it straightforward to fork, customize, or extend for your own workflow.

### Directory Layout

```text
tidings/
├── main.js               # Electron main entry, lifecycle, and window management
├── preload.js            # Sandboxed preload bridge exposing narrow IPC APIs
├── src/
│   ├── main/             # Core services: feed parsing, refresh scheduler, store, FreshRSS, AI, Radar, notes, media proxy
│   └── shared/           # Shared utilities: shortcuts, highlight anchors, AI endpoint policy, types
├── renderer/             # UI layer: index.html, style.css, app.js, notes.js, i18n.js, provider-catalog.js
├── build.js              # Cross-platform packager (copies exact runtime files from build-files.txt)
├── build-files.txt       # Runtime file allowlist (update when adding new runtime assets/modules)
└── tests/                # Unit, smoke, subscription-scale, Playwright E2E, and performance suites
```

### Where to Start Editing

| Area | Entry Files |
| --- | --- |
| Layout, theme & localization | `renderer/index.html`, `renderer/style.css`, `renderer/app.js`, `renderer/i18n.js` |
| Feed parsing, refresh & forum adapters | `src/main/feed-service.js`, `src/main/feed-refresh-scheduler.js`, `src/main/forum-comments.js` |
| Local store, OPML & FreshRSS sync | `src/main/store.js`, `src/main/opml.js`, `src/main/freshrss-client.js` |
| Highlights, notes & Obsidian export | `renderer/notes.js`, `src/shared/note-anchor.js`, `src/main/note-store.js` |
| AI providers, consent & Radar | `renderer/provider-catalog.js`, `src/main/ai-service.js`, `src/main/brief-service.js` |
| Default shortcuts | `src/shared/shortcut-utils.js` |
| System capabilities & IPC | `main.js`, `src/main/ipc.js`, `preload.js` |

> **Packaging reminder**: Whenever you add new runtime modules or static assets, register their relative paths in [`build-files.txt`](build-files.txt) and verify with `npm run build`.

### Test Suites

```bash
npm run test:unit           # Unit tests (store, parsing, network policy, shortcuts, security)
npm run test:smoke          # Local subscription import & refresh smoke test
npm run test:subscriptions  # 149 / 150 / 151 / 200 / 2,000-feed scale & OPML round-trip tests
npm run test:e2e            # Playwright real Electron window end-to-end tests
npm run test:perf:reader    # Three fresh processes for parsing, search, import and sync benchmarks
npm run test:perf           # Scrolling, article switching, and search performance checks
```

See **[CONTRIBUTING.md](CONTRIBUTING.md#english)** for a guided first edit, testing matrix, and pull request checklist. Issues and PRs are welcome on [GitHub Issues](https://github.com/K-zhaochao/TidingsPro/issues).

---

## License and Redistribution

- **License**: Starting with version 2.0, Tidings is licensed under the **[Apache License 2.0](LICENSE)**—**free and open source forever, permitting personal and commercial use, modification, and redistribution**.
- **Redistribution requirements**:
  1. Include a copy of the [LICENSE](LICENSE) when distributing original or derivative works;
  2. Retain applicable copyright and attribution notices in [NOTICE](NOTICE);
  3. Clearly indicate changes in any modified files;
  4. Preserve third-party dependency and icon notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Earlier versions**: Version `v1.1.25` remains under its original release license.
- **Content & AI disclaimer**: Copyright of articles, images, videos, and podcasts belongs to their original authors and publishers. AI features connect to your own chosen provider, which may charge separately under its own terms.

---

## Homepage and Friends

Upstream Tidings was created by **Fuxiao (拂晓 / [@fuxiaoai](https://github.com/fuxiaoai))**. Report issues with this fork and its Windows installer on [TidingsPro Issues](https://github.com/K-zhaochao/TidingsPro/issues).

| Project / Site | Description |
| --- | --- |
| **[Tidings Website](https://tidings.info/)** | Official homepage, macOS downloads, changelog, and support |
| **[Tidings RSS](https://github.com/fuxiaoai/tidings-rss)** | Companion open-source curated RSS catalog: 718 actively validated feeds, Top 200, and 14+ topic OPML packs (CC0-1.0) |
| **[Fuxiao Personal Site](https://fxapp.cc/)** | Personal site of Fuxiao (拂晓)—independent macOS / iOS apps and AI engineering notes |
| **[DirDeck](https://dirdeck.com/)** | A better macOS file manager: browser-style tabs, dual-pane workspace, archive preview without extraction, fast local search, and batch tools |
| **[Better WebIM](https://github.com/fuxiaoai/better-webim)** | Open-source Chrome extension enhancing Xiaohongshu & Bilibili web direct messages (paste images, preview before sending, MIT) |
