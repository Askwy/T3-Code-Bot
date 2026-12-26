# 桌面角色面板的安装检查与回退

适用于 Windows 桌面上的 T3 Code Bot。下列命令在完整源码目录或解压后的 `bot` 目录中运行。只使用面板时，无需安装全局命令行，也无需迁移原任务库。

## 先检查环境

打开 PowerShell 7，运行只读检查。双击 [Build-Panel.cmd](../t3/Build-Panel.cmd) 则会直接检查、尝试复用或构建。

```powershell
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -Diagnose -Reuse
```

界面列出准备使用的源码提交、补丁摘要、宿主标识、Git、Node.js、pnpm、PowerShell、可用磁盘空间和目标目录。它读取 T3 桌面启动器指向的程序版本资源，不执行该启动器，不读取账户、聊天、T3 设置或任务数据库。非标准安装可能显示“未识别”。请在桌面端另行记下当前前端位置。

- **面板来源**由当前解压目录内的 `package.json` 和构建文件决定。请完整解压，不要只复制 `t3` 子目录。
- **父目录入口**若显示 `other-checkout`，从父目录调用的 `bot.cmd` 可能指向另一份代码。全局入口显示 `installed` 表示识别到已安装的命令行启动器。两者都不会被本脚本切换。
- **依赖**缺失时，将相应工具加入 PATH 后重新打开终端。诊断尽量从程序版本资源与本地包说明读取版本。pnpm 启动器显示的版本可能与上游在构建时选用的版本不同。
- **磁盘**低于 5 GiB 会显示提醒，实际需求取决于依赖缓存与构建内容。诊断不联网，不试写文件，也不保证网络、目录写入权限或磁盘余量足够。
- **兼容性**显示“未验证”时，只能确认构建器选取了某份源码。社区评审、补丁应用、类型检查或单元测试成功均不能替代桌面实测。

### 核对源码选择

| 诊断字段 `sourceChoice` | 触发条件 | 处理 |
| --- | --- | --- |
| `desktop-match` | 启动器目标的文件版本精确为 `0.1.18-nightly.20261223.6701` | 使用提交 `62611089b92bf7d378cbec5692f8f6c2e58570e8` 和对应补丁 |
| `fallback` | 其他或无法识别的版本 | 选择固定基线 `b4b620e1445f8589d65af3269d372353a6230e51`，请先核实再启用 |
| `manual` | 显式指定 `-UpstreamCommit` | 只接受上面两个完整提交号，不会自动换成其他提交 |

以下命令仅预览指定的组合。去掉 `-Diagnose` 后才会执行构建或复用。

```powershell
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -Diagnose -Check -Reuse -UpstreamCommit 62611089b92bf7d378cbec5692f8f6c2e58570e8
```

## 构建和复用

双击启动器相当于执行以下命令。首次构建需要网络。程序在独立目录下载固定源码，应用面板与侧边栏补丁，安装依赖，执行类型检查和组件测试，完成后打印可供选择的 `dist` 路径。

```powershell
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -Check -Reuse
```

默认目录为 `$HOME\T3-Code-Bot-build`。若已有目录无法复用，自动模式会改用包含扩展版本与模块摘要的新目录，保留旧目录。实际路径以最终输出为准。显式指定 `-BuildDirectory` 时，冲突会停止构建，不会改用其他目录或覆盖旧文件。

如需指定旧前端来提示回退路径，请把示例中的两个变量改成自己的路径。旧目录只检查是否包含 `index.html` 和 `assets`，不写入或自动启用。新目录应位于解压目录之外，使用本地普通目录，避开符号链接和联接点。

```powershell
$previous = Join-Path $HOME 'previous-frontend\dist'
$next = Join-Path $HOME 'T3-Bot-preview'
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -BuildDirectory $next -PreviousFrontend $previous -Check -Reuse
```

### 看懂目录状态

| 状态 | 含义与处理 |
| --- | --- |
| `new` | 未占用，准备新建 |
| `reusable` | 有可核对的宿主标识，且上次构建执行了检查、源码与补丁匹配、输出全量摘要和许可文件一致。需指定 `-Reuse` 才会复用 |
| `unmanaged` / `unchecked` | 缺少构建记录或上次未完成指定检查。保留原目录并使用新目录 |
| `host-unmatched` | 无法识别当前桌面版本，或与构建记录中的宿主不同 |
| `source-changed` | 扩展版本、上游提交、补丁、模块或构建脚本有变化。重新构建 |
| `damaged` / `invalid` | 产物缺失、校验不一致或记录不可读取。不要启用该目录 |

`bot-build.json` 存放于构建目录中，和 `dist` 同级。它用于检测本地文件变化，不能证明下载来源或替代发布包校验。只在可信的本机目录中复用。直接运行脚本但省略 `-Check` 时，生成的结果不参与后续自动复用。

## 选择前端并准备回退

1. 切换前端会重新加载窗口，清除临时会议记录。先停止会议并核实已发请求，复制要保留的纪要。保存各个窗口中未发送的文字，记下之前工作正常的前端路径，并保留原目录。
2. 核对文件来源和诊断信息。在 T3 按 **Alt → View → Use Custom Frontend…**，选择输出的 `dist`。由你确认是否信任。
3. 在已登记项目的普通会话中检查 Bot 入口、四种布局和会话列表。使用 1.4.1 本机开发版时，还可打开 **会议室**，用虚构议题查看 **自动群聊** 和手动模式。点 **核对发言** 查看首批请求，再点 **返回编辑**，无需发给模型。
4. 下载失败、补丁不匹配、校验失败时继续使用原界面。若新界面无法加载，从相同菜单重新选择原目录，或选择 **Restore Built-in Frontend**。
5. 切回前端只改变加载的界面，无法撤回 T3 原生消息。档案、命令行和任务库的恢复另行处理，参见[数据与权限](../SECURITY.md)与[回退手册](dynamic-dev/ROLLBACK.md)。

## 生成可核对的诊断结果

```powershell
$report = pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -Diagnose -Reuse -Json | ConvertFrom-Json
$report | Select-Object ok,desktop,compatibility,sourceChoice,initialBuild,selectedBuild,reuse,previousLayout
```

`ok` 仅表示初步检查允许构建或复用。脚本的 JSON 输出不包含用户目录和命令行的具体路径。检查失败时读取 `ok`、`missing` 或 `error`，不要仅依据诊断进程退出码判断成功。普通构建日志可能包含路径，公开前请先脱敏。

发布前分别记录实际桌面版本、上游提交、补丁摘要、扩展版本、构建结果、启用与回退实测、证据位置。命令行测试使用临时目录和模拟工具，不能代替这项桌面核对。
