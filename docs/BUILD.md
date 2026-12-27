# 从源码构建 bot

1.4.1 的源码包、T3 面板包和 Windows 便携包共用一份 `package.json` 和 CLI。三个包都包含交接、会议室、任务看板的源码和测试，以及[协作指南](COLLABORATION.md)。

三个包都收录[项目知识指南](KNOWLEDGE.md)、共用授权与召回代码及面板测试。使用完整源码包可运行 `node scripts/evaluate-recall.mjs` 对比固定问答样例。运行 `node scripts/benchmark-performance.mjs` 可测量记忆预览、发送前复核和批量导入，详见[性能实测与复测方法](PERFORMANCE.md)。面板构建复用检查涵盖 `src/knowledge.mjs`。

手动会议与自动群聊共用原生讨论适配代码。打包清单单独列出会议室、圆桌、方案对照、记录模块及对应样式、测试与字幕试排插画。缺少清单文件时打包会停止。1.4.1 继续使用[原先固定的两份 T3 上游提交](PANEL-SETUP.md#核对源码选择)。

在解压后包含 `package.json` 的目录中使用 PowerShell 7 和 Node.js 24.2 或更新版本。请从已核对过的源码构建。构建脚本会运行包内的离线示例，Windows 模式还会运行包内的安装脚本。

## 源码与离线示例

```powershell
npm test
$out = New-Item -ItemType Directory -Path './output/source' -Force
./scripts/Build-Release.ps1 -OutputDirectory $out.FullName
```

输出目录必须已存在。可以保留其他文件，遇到本次要写出的同名文件时脚本会停止。源码目录本身与 `src`、`docs` 等参与打包的目录不能用来接收成品。

- `bot-<版本号>.zip` 解压后得到 `bot` 目录，包含开发代码、测试、指南、示例与构建脚本。版本号来自 `package.json`。
- `bot-panel.html` 展示两个虚构任务，双击即可离线查看。
- `SHA256SUMS.txt` 包含本次生成的 ZIP 和 HTML 的 SHA-256 摘要。

## T3 面板包

加上 `-Panel` 可同时生成 `bot-<版本号>-t3.zip` 并将它纳入校验清单。此开关也可与 `-Windows` 一起使用。面板包包含扩展源码、双击构建入口和配套 CLI，完整宿主需另行构建。见[桌面诊断](PANEL-SETUP.md)。

```powershell
$out = New-Item -ItemType Directory -Path './output/panel' -Force
./scripts/Build-Release.ps1 -OutputDirectory $out.FullName -Panel
```

在面板包解压后的 `bot` 目录执行以下检查。CLI 的 `version` 和面板诊断的 `bot` 应与 ZIP 文件名中的版本一致。诊断不会启动构建。

```powershell
node ./src/bot.mjs --version --json
./t3/Build-Frontend.ps1 -Diagnose -Json
```

## Windows x64 便携包

在 Windows x64 下使用系统的 .NET Framework 编译器。下一条命令同时生成源码包、离线示例、校验清单和 `bot-<版本号>-win-x64.zip`，无需先运行源码构建。

```powershell
$out = New-Item -ItemType Directory -Path './output/windows' -Force
./scripts/Build-Release.ps1 -OutputDirectory $out.FullName -Windows
```

安装脚本默认从 NuGet 下载指定版本的 WebView2 开发包。离线构建时，准备与 `Install-DynamicDev.ps1` 中固定版本及 SHA-256 相符的原始 `.nupkg` 文件，另选未使用过的输出目录。

```powershell
$out = New-Item -ItemType Directory -Path './output/offline' -Force
./scripts/Build-Release.ps1 -OutputDirectory $out.FullName -Windows -WebView2Package 'D:\cache\webview2.nupkg'
```

Windows 构建在输出目录中临时解压源码，显式传入独立的 `-T3Directory`，不更新现用启动器或数据库。便携包只额外收录桌面面板、三个 WebView2 依赖、两份许可与声明文件，以及同一份 `bot-panel.html`。实际运行桌面面板需安装 WebView2 Runtime。参见[试点指南](dynamic-dev/PILOT.md)。

## 发布前核对

```powershell
Get-Content -LiteralPath (Join-Path $out.FullName 'SHA256SUMS.txt')
Get-ChildItem -LiteralPath $out.FullName -File |
    Where-Object Name -ne 'SHA256SUMS.txt' |
    Get-FileHash -Algorithm SHA256
```

脚本按工作区内容打包。文档和 `t3` 扩展逐项列名，本地开发规划、临时笔记、日志和清单外的面板文件不会进入 ZIP。文档目录误放 `SOUL.md` 或 `MEMORY.md` 时会阻止打包。`examples` 下仅收录四份指定的虚构 JSON 和说明文件。

`src` 下的 `.mjs`、`.d.ts` 和 `test`、`tests` 下的 `.test.mjs` 仍按文件名规则收录，包括尚未提交的文件。发布前检查清单中的文件是否含本机配置、凭据或真实回执，建议从干净检出目录构建。可用 `node --test test/release-package.test.mjs` 核对压缩包、版本和排除规则，Windows 测试使用离线模拟安装脚本。

同一系统和工具版本下，源码 ZIP 按固定顺序和时间戳写入。修改源码文件的本机时间不会改变其摘要。面板样例每次会生成新的模拟任务编号和时间，Windows 程序编译结果也可能变化。分发时使用对应构建的摘要。
