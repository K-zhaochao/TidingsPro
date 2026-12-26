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
| `npm run test:perf` | Electron 窗口的滚动、文章切换、搜索与内存 |
| `npm run test:perf:switch` | 大库查询和跨视图切换 |
| `npm run test:perf:media` | 视频、图片、雷达在不同数据规模下的交互 |
| `npm run test:perf:refresh-gate` | 密集写入、重复刷新、刷新时滚动、打开设置与切换范围 |
| `npm run test:e2e` | 本机 Electron 桌面操作，包括 2,000 条划线笔记及小窗口布局 |

### 测量安装后的 Windows 应用

退出已打开的 TidingsPro，安装测试依赖后，在 PowerShell 中运行以下命令。若安装时选择了其他目录，请对应修改路径。每项测试都会新建临时阅读库，关闭自动刷新，完成后清理临时文件。测试不使用日常阅读库，也不会让已安装的程序开放开发测试接口。

```powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs\TidingsPro\Tidings.exe'
npm run test:perf -- --installed "$app"
npm run test:perf:media -- --installed "$app"
```

省略 `--installed` 时测试当前检出目录。两种模式使用相同的交互场景和通过标准。已安装应用的 `getSnapshot` 只返回轻量快照，因此该模式下的 `fullBytes` 和 `fullMs` 不代表完整文章库。工作流的手动对照选项见[构建说明](../BUILDING.md#windows-setup)。

Windows 安装验证使用 GitHub Actions 的 Windows Server 2025 x64 运行器，直接打开已安装的应用。手动验证先安装已校验的 2.0.0，再覆盖安装 2.1.0。标签发布时测试新装和同版覆盖。启动至文章可见的时间记录在工作流日志中的 `time to article (ms)`，受运行器负载和文件缓存影响。上述 Linux 测量不能直接推算为 Windows 启动速度。

在[一次已安装版本的升级测试](https://github.com/K-zhaochao/TidingsPro/actions/runs/51904310361)中，2.0.0 第一次显示测试文章用了 2,135 ms，2.1.0 覆盖安装后用了 1,034 ms，重启用了 1,003 ms。两次启动共享系统缓存，且初始库只有一篇文章。[另一台运行器](https://github.com/K-zhaochao/TidingsPro/actions/runs/51905129107)上的对应值为 5,358 ms、1,030 ms 和 1,035 ms。[启用应用包完整性校验后的一轮测试](https://github.com/K-zhaochao/TidingsPro/actions/runs/51908961995)测得 1,544 ms、665 ms 和 623 ms。实际体验还取决于磁盘、实时扫描和阅读库大小。
