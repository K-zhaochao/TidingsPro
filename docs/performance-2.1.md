# TidingsPro 2.1 性能对比

## 如何读这些结果

同一台 Linux x64 云主机，Node.js v24.22.3。下表对比 2.0.0（`fb449e3`）和 2.1.0 的本地服务流程。每个版本启动三个独立进程，各用新的临时阅读库，报告三次中位数。脚本使用确定的合成数据和模拟 FreshRSS 客户端，全程不依赖外部订阅源或真实账号。耗时包括本地处理和必要的断言，不含第三方服务的网络往返时间。

| 操作 | 2.0.0 | 2.1.0 |
| --- | ---: | ---: |
| 加载阅读、解析与论坛模块 | 390.22 ms | 153.47 ms |
| 100 次富文本分块、提取图片和纯文本 | 1,583.93 ms | 148.19 ms |
| 解析含 60 条回复的论坛页面 | 837.26 ms | 139.19 ms |
| 完成解析时进程的峰值常驻内存 | 324.04 MiB | 193.11 MiB |
| 3 万篇文章首次搜索 | 456.41 ms | 173.25 ms |
| 生成索引后单次搜索（30 次的中位数） | 10.42 ms | 0.92 ms |
| 从 OPML 导入 2,000 个订阅源 | 153.30 ms | 88.25 ms |
| 将其中 200 个源移入同一分类 | 2,756.98 ms | 19.44 ms |
| 在同一保存批次中逐个添加 2,000 个源 | 5,820.85 ms | 82.43 ms |
| 排队并提交 1,000 个连续已读变更 | 2,404.88 ms | 36.69 ms |
| 上述已读变更的模拟客户端调用数 | 1,000 | 5 |

富文本循环先预热一次，首次解析的按需加载成本在该循环之外。移动订阅使用每个版本提供的操作，2.0.0 逐个更新，2.1.0 批量更新。两者都验证移动后目标分类中的条数。同步用例按同一账号、同一状态和不同条目构造，实际请求数与操作顺序和类型有关。测试同时核对已提交条数与待同步队列。

可以下载包含三轮原始数值的 [2.0.0 数据](benchmarks/reader-2.0.0.json) 和 [2.1.0 数据](benchmarks/reader-2.1.0.json)。其中每轮的首次模块加载和解析耗时波动较大，比较时应看完整样本。

## 复测

在 2.1.0 仓库根目录使用一个新的相邻目录检出基线，再用同一个脚本测试两个目录。各自的依赖由各自的锁文件安装。下面使用 Git 和支持子 Shell 的终端。

```sh
git worktree add --detach ../TidingsPro-2.0.0 fb449e3
(cd ../TidingsPro-2.0.0 && npm ci --ignore-scripts)
npm ci
node tests/perf/reader-perf.js ../TidingsPro-2.0.0 > before.json
node tests/perf/reader-perf.js > after.json
```

`samples` 保存三轮原始数值，`medians` 为中位数。只测当前版本可执行 `npm run test:perf:reader`。请关闭其他高负载应用，依次运行各项测试。设备、文件缓存、运行时和后台任务都会影响结果。

## 列表摘要的内存占用

列表只需要展示正文开头，旧版的短字符串有时仍引用整篇文章。新版按需读取开头的一段，在空白过长时扩大范围，并把短摘要从长正文中单独复制出来。

在上述 Linux 环境中，每轮生成 400 篇不同的纯文本文章，每篇 200,000 字节。测试只保留 140 个字符的摘要，主动回收垃圾后测量 JavaScript 堆内存增量。每个版本各运行三次，2.0.0 均为 76.55 MiB，2.1.0 均为 0.16 MiB。该数值只反映此场景中摘要保留的内存，不代表桌面应用的总内存用量。

在上面的两个检出目录准备好后，执行以下命令即可复测。脚本会验证摘要数量、长度、开头和省略号。

```sh
node --expose-gc tests/perf/entry-preview-perf.js ../TidingsPro-2.0.0
node --expose-gc tests/perf/entry-preview-perf.js
```

## 大库与桌面验证

使用 `node tests/perf/startup-large-library-perf.js` 创建 50,326 篇文章、约 837 MB 正文数据的临时库。脚本分别检查存储工作线程、完整阅读服务、重启后的已读和收藏状态。单轮对比中，首次工作线程加载从 7.50 秒降至 2.64 秒，阅读服务初始化从 6.27 秒降至 3.19 秒。两个计时项是独立测量，均不包含桌面窗口绘制。

| 命令 | 主要检查内容 |
| --- | --- |
| `npm run test:perf` | Electron 窗口的滚动、文章切换、搜索和跨进程快照大小 |
| `npm run test:perf:switch` | 大库查询和跨视图切换 |
| `npm run test:perf:media` | 视频、图片、雷达在不同数据规模下的交互 |
| `npm run test:perf:refresh-gate` | 合成负载下的密集写入、重复刷新、滚动、打开设置与切换范围 |
| `npm run test:e2e` | 本机 Electron 桌面操作，包括 2,000 条划线笔记及小窗口布局 |

### 桌面交互对照

在同一台 Linux x64 虚拟机上用 Node.js 24.22.3 和 Electron 43.10.1 启动两个版本的源码。两个目录共用 2.1.0（`1c462c4`）的依赖和[同一组界面测试](https://github.com/K-zhaochao/TidingsPro/tree/1c462c4394507b6bd16f06df35a4b4156e3794a8/tests/perf)，分别使用新的临时阅读库。每次先测 2.0.0，再测 2.1.0，共交替运行三轮。这组测试用于比较应用代码，与前面各自安装锁定依赖的服务测试分开统计。

每轮使用 10、50、200、2,000 条数据。文章共 12 个场景，媒体按视频和图片分别测量，共 24 个场景。表内耗时为各场景指标的中位数。P95 是单个场景内有 95% 的采样不超过的值。媒体点击在每个场景中只测一次。整轮通过需要该轮所有检查达标。

| 界面与指标 | 2.0.0 | 2.1.0 |
| --- | ---: | ---: |
| 文章点击反馈 P95 | 2.4 ms | 2.7 ms |
| 正文首段显示 P95 | 61.8 ms | 35.2 ms |
| 全局搜索结果可见 P95 | 50.8 ms | 48.5 ms |
| 文章滚动帧间隔 P95 | 16.8 ms | 16.8 ms |
| 文章出现超过 50 ms 长任务的场景 | 4/12 | 3/12 |
| 搜索出现超过 50 ms 长任务的场景 | 0/12 | 1/12 |
| 文章滚动 P95 超过 20 ms 的场景 | 0/12 | 0/12 |
| 文章测试整轮通过次数 | 1/3 | 1/3 |
| 媒体卡片点击反馈 | 11.3 ms | 11.6 ms |
| 媒体滚动帧间隔 P95 | 16.8 ms | 16.8 ms |
| 媒体出现超过 50 ms 长任务的场景 | 2/24 | 1/24 |
| 媒体滚动 P95 超过 20 ms 的场景 | 6/24 | 0/24 |
| 媒体与雷达整轮通过次数 | 0/3 | 2/3 |

两个版本的文章列表和搜索都能访问最后一篇，2,000 条视频和图片都能翻到最后一条，500 条雷达历史的最后一条也可访问。这三轮中，新版更快显示正文首段，媒体滚动帧间隔 P95 超过 20 ms 的场景从 6 个减至 0 个。文章和媒体的点击反馈中位数各增加了约 0.3 ms。界面测量还包含输入等待、进程通信和绘制，不能用服务层的单次查询时间推算。

[逐轮数据](benchmarks/desktop-2.1.json)保留了所有超限记录。两个版本都存在偶发的长任务或滚动掉帧。复测时建议同时看超限次数和原始数值，并记录设备、显示器刷新率与其他进程负载。

另在新版的 Linux 全量桌面测试中，50、200、2,000 条笔记三组出现超限，最长任务分别为 68、265、72 ms。在同一台虚拟机上换用另一个虚拟显示器，单独复测笔记模块，13 项全部通过。

在第二个虚拟显示器上再次运行完整套件，165 项通过，1 项仅限 macOS，1 项超限。200 条笔记的滚动帧间隔 P95 为 22.9 ms，单独重跑该项为 17.7 ms。所有笔记计时均保留在上述数据的 `notes2.1.0` 中。各轮都采用 20 ms 的滚动帧间隔 P95 上限，波动原因尚未确定。

在有图形桌面的 Linux 系统上，可从已执行 `npm ci` 的 2.1.0 根目录复测。以下 Bash 命令将 2.0.0 解压到新的临时目录，借用当前版本的依赖和测试脚本。各场景超限时仍会保留结果，请检查每份报告的 `failures` 和命令退出状态。

```bash
(
  set -eo pipefail
  here=$PWD
  out=$(mktemp -d)
  echo "$out"
  mkdir "$out/2.0.0"
  git archive fb449e3 | tar -x -C "$out/2.0.0"
  ln -s "$here/node_modules" "$out/2.0.0/node_modules"
  cp tests/perf/{desktop-app,renderer-perf,media-radar-perf}.js "$out/2.0.0/tests/perf/"
  status=0
  for suite in renderer media-radar; do
    for trial in 1 2 3; do
      for version in 2.0.0 2.1.0; do
        dir=$here
        if [[ $version == 2.0.0 ]]; then dir="$out/2.0.0"; fi
        file="$out/$version-$suite-$trial.json"
        (cd "$dir" && node "tests/perf/$suite-perf.js") > "$file" || {
          echo "$file exit=$?" >&2
          status=1
        }
      done
    done
  done
  exit "$status"
)
```

### 测量安装后的 Windows 应用

退出已打开的 TidingsPro，安装测试依赖后，在 PowerShell 中运行以下命令。若安装时选择了其他目录，请对应修改路径。每项测试都会新建临时阅读库，关闭自动刷新，完成后清理临时文件。测试不使用日常阅读库，也不会让已安装的程序开放开发测试接口。

```powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs\TidingsPro\Tidings.exe'
npm.cmd run test:perf -- --installed "$app"
npm.cmd run test:perf:media -- --installed "$app"
$oldNotesApp = $env:TIDINGS_NOTES_INSTALLED
try {
  $env:TIDINGS_NOTES_INSTALLED = $app
  node node_modules/@playwright/test/cli.js test tests/e2e/notes.spec.js --workers=1 --grep 'notes render a bounded page'
} finally {
  $env:TIDINGS_NOTES_INSTALLED = $oldNotesApp
}
```

文章与媒体测试省略 `--installed`、笔记测试不设置 `TIDINGS_NOTES_INSTALLED` 时，均测试当前检出目录。两种模式使用相同的交互场景和通过标准。已安装应用的 `getSnapshot` 只返回轻量快照，因此该模式下的 `fullBytes` 和 `fullMs` 不代表完整文章库。工作流的手动对照选项见[构建说明](../BUILDING.md#windows-setup)。

Windows 安装验证使用 GitHub Actions 的 Windows Server 2025 x64 运行器，直接打开已安装的应用。手动验证先安装已校验的 2.0.0，再覆盖安装 2.1.0。标签发布时测试新装和同版覆盖。启动至文章可见的时间记录在工作流日志中的 `time to article (ms)`，受运行器负载和文件缓存影响。上述 Linux 测量不能直接推算为 Windows 启动速度。

### Windows 安装版对照

在[同一台 Windows Server 2025 x64 运行器](https://github.com/K-zhaochao/TidingsPro/actions/runs/51923596016)上，先启动 2.0.0，接着覆盖安装 2.1.0，再启动新版。[原始数据](benchmarks/windows-2.1.json)包含两个版本的测量结果。每个场景都从独立的临时库开始，工作流日志的 `Measure previous Windows release` 和 `Measure installed Windows candidate` 步骤中保留了完整数据。下表列出各 2,000 条数据的单轮结果。

| 已安装程序的交互指标 | 2.0.0 | 2.1.0 |
| --- | ---: | ---: |
| 文章点击反馈 P95 | 2.2 ms | 1.4 ms |
| 正文首段显示 P95 | 48.8 ms | 32.5 ms |
| 搜索结果可见 P95 | 40.6 ms | 21.6 ms |
| 文章滚动帧间隔 P95 | 15.7 ms | 15.7 ms |
| 视频卡片点击反馈 | 16.6 ms | 16.3 ms |
| 视频滚动帧间隔 P95 | 15.8 ms | 15.7 ms |
| 图片卡片点击反馈 | 6.1 ms | 4.9 ms |
| 图片滚动帧间隔 P95 | 31.3 ms | 15.7 ms |

本轮 2.1.0 通过了全部检查。2.0.0 有一项超限，2,000 条图片的滚动帧间隔 P95 为 31.3 ms，高于 20 ms 的目标。同一轮中，打开只有一篇文章的阅读库，启动至标题显示分别用了 2393 ms（2.0.0）、1204 ms（升级后）和 1126 ms（重启）。运行先后、系统缓存、实时扫描、屏幕刷新率和阅读库规模都会影响这些数据。

另用 160 篇文章和 470 条视频在安装版上模拟不同大小的窗口。文章列表从 2560 × 1440 缩至 1280 × 780 后仍能到达最后一篇，滚动区域与文章总高度相符。5K 窗口在首批 200 条没有填满屏幕时继续加载，4K 和 2560 × 1440 的窗口验证滚动时上下边缘都有内容，缩到 1280 × 780 后确认卡片数量回落且能看到最后一条。这里改变的是渲染视口大小，未测试实际的 5K 显示器。

新版在同一台 Windows 运行器上另测笔记。每次打开同一篇带划线的文章，滚动 60 帧，打开和取消编辑 12 次，再跳转 12 次，检查正文不被重新创建、列表只显示 10 行、选中位置正确。超过 10 条笔记时还会验证翻页。这四组测试中均未观察到超过 50 ms 的长任务。

| 笔记数 | 滚动帧间隔 P95 | 编辑反馈 P95 | 原文跳转 P95 |
| ---: | ---: | ---: | ---: |
| 10 | 16.1 ms | 16.7 ms | 16.5 ms |
| 50 | 16.5 ms | 16.3 ms | 16.4 ms |
| 200 | 16.6 ms | 16.5 ms | 16.3 ms |
| 2,000 | 16.4 ms | 16.5 ms | 16.4 ms |

[较早一轮覆盖安装测试](https://github.com/K-zhaochao/TidingsPro/actions/runs/51918363083)也保存了完整的 Windows 性能数据。该轮 2,000 篇文章的首段显示 P95 从 48.2 ms 降到 31.8 ms，搜索结果可见 P95 从 22.8 ms 变为 23.2 ms。各轮之间有波动，不能保证每台机器都提速。
