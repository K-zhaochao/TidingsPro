# 从源码运行和打包 Tidings

[English](#english) · [返回项目介绍](README.md) · [二次开发与测试](CONTRIBUTING.md)

想改界面或调试功能，先完成前两步。需要在另一台电脑上使用时，再构建对应平台的应用。源码 ZIP 和 Git 工作区都可以构建。

## 1. 准备环境

- **macOS** 安装 [Node.js 24](https://nodejs.org/)。打包还需要命令行开发工具，在「终端」执行 `xcode-select --install`，按系统提示安装。可用 `xcode-select -p` 确认已安装。
- **Windows** 安装 [Node.js 24](https://nodejs.org/)，保留 npm 和加入 PATH 的选项，安装后重新打开 PowerShell。若脚本策略阻止运行 `npm.ps1`，可把下文的 `npm` 换成 `npm.cmd`。
- 在[代码仓库](https://github.com/fuxiaoai/tidings)点 **Code → Download ZIP** 并解压。要保留版本历史，也可以用 Git 克隆自己的 Fork。进入能看到 `package.json`、`package-lock.json` 和 `build.js` 的那一层文件夹。

在这个目录打开终端。Mac 可以输入 `cd` 和一个空格，把文件夹拖进终端后按回车。Windows 可以在文件夹空白处右键选择「在终端中打开」。逐行执行下列命令，第一行应显示 `v24` 开头的版本号。

```sh
node --version
npm --version
npm ci
```

`npm ci` 按锁文件重新安装依赖，会替换当前项目的 `node_modules`。首次安装、启动或打包需要联网下载 npm 包和 Electron。依赖变化后重新执行 `npm ci`。

## 2. 用独立阅读库启动

直接执行 `npm start` 会打开默认阅读库。修改代码前，推荐使用下面的临时目录。每次重新执行整段命令都会新建一个空库。无需准备订阅、模型密钥或服务器。

**macOS 终端**

```sh
TIDINGS_DATA_DIR="$(mktemp -d)" npm start
```

**Windows PowerShell** 在一个新终端中执行，用完关闭该终端。

```powershell
$env:TIDINGS_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
npm.cmd start
```

看到空的三栏阅读器即表示启动成功。想保留开发数据，可将环境变量指向仓库外固定的测试目录。不要让两个运行中的实例共用一个目录。修改主进程或预加载脚本后，完全退出应用再启动。

## 3. 构建应用

在目标系统执行下表中对应的命令。每次构建都会在 `dist` 下新建一个 `reader-` 开头的目录，终端会打印本次产物的相对路径。

| 系统与目标 | 命令 | 产物 |
| --- | --- | --- |
| Mac，Apple 芯片 | `npm run build:mac:arm64` | `Tidings-版本号-macOS-Apple-Silicon-arm64.zip` |
| Mac，Intel | `npm run build:mac:x64` | `Tidings-版本号-macOS-Intel-x64.zip` |
| Mac，两种芯片 | `npm run build` | 同目录下两个独立 ZIP |
| Windows，本机架构 | `npm run build` | `Tidings` 文件夹，内含 `Tidings.exe` |

Mac 上可为两种芯片分别构建。只给自己用时，按「苹果菜单 → 关于本机」选择一行即可。Mac 本地包采用临时签名，没有经过 Apple 公证。Windows 请保留整个输出目录，单独拷贝 exe 会缺少运行文件。

## 4. 校验构建结果

1. 先运行 `npm run test:unit` 和 `npm run test:smoke`。后者会启动本机测试服务，用合成数据验证订阅流程。更多回归测试见[贡献指南](CONTRIBUTING.md)。
2. Mac 双包构建后，把下面命令中的 `reader-XXXXXX` 换成这次生成的目录名。脚本会解压两个 ZIP，核对应用文件和清单、签名与每个可执行文件的架构。请在修改源码前运行。单包构建跳过这条双包检查。
3. 解压匹配本机的包并使用独立目录启动，添加一个公开订阅，验证刷新和搜索。退出后用同一目录重启，确认订阅仍在。

```sh
node tests/mac-packages.js dist/reader-XXXXXX
```

在解压后的 `Tidings.app` 所在目录打开 Mac 终端。保留同一个终端，第二次只需再执行最后一行。

```sh
library="$(mktemp -d)"
TIDINGS_DATA_DIR="$library" ./Tidings.app/Contents/MacOS/Tidings
```

Windows 在第 2 步设置了临时目录的 PowerShell 中进入打包后的 `Tidings` 文件夹，运行 `.\Tidings.exe`，重启时复用该终端。

## 常见问题

- **找不到 package.json** 请检查解压后是否还有一层目录，以及当前终端是否在项目根目录。
- **下载 Electron 失败** 检查网络能否访问 npm 公共仓库和 Electron 的 GitHub Releases，再重试原命令。保留证书校验和锁文件。
- **开发时正常，打包后缺少页面或图标** 检查 [build-files.txt](build-files.txt) 是否列出了新增资源。每行一个相对路径，只放运行所需的普通文件。请勿使用符号链接。

## English

1. Install [Node.js 24](https://nodejs.org/) with npm on the target OS. Mac builds also require the command line tools (`xcode-select --install`). Extract **Code → Download ZIP** or clone your fork. Open a terminal beside `package.json` and run `node --version`, `npm --version` and `npm ci`. The first run needs network access for packages and Electron.
2. Run `npm start` for the default library. For development on Mac use `TIDINGS_DATA_DIR="$(mktemp -d)" npm start`. In a fresh Windows PowerShell session set `$env:TIDINGS_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())` and run `npm.cmd start`. Reuse the same directory to check persistence.
3. Run `npm run test:unit` and `npm run test:smoke`. See [development and tests](CONTRIBUTING.md#english) for the full matrix. Keep the runtime file list in [build-files.txt](build-files.txt) current.
4. On Mac, run `npm run build:mac:arm64` for Apple Silicon, `npm run build:mac:x64` for Intel or `npm run build` for both ZIPs. Local builds are ad hoc signed and unnotarized. For a dual build, substitute the printed output directory in `node tests/mac-packages.js dist/reader-XXXXXX` to check signatures, payloads and architectures.
5. On Windows, run `npm run build` and keep the entire generated `Tidings` folder together. Start `Tidings.exe` from it. On either platform, test the matching build with an isolated profile and verify a subscription survives restart.
