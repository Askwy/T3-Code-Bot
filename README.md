# T3 Code Bot

**简体中文** · [English](README.en.md)

> **[1.3.1 更新](https://github.com/Askwy/T3-Code-Bot/releases/tag/v1.3.1)**　会议室支持独立评审、轮流讨论和管家汇总。你可以限制调用次数，选择下一位发言人能看到的摘录，再把结论整理成任务草案。[会议指南](docs/COLLABORATION.md#meeting) · [更新记录](CHANGELOG.md) · [安装与回退](docs/PANEL-SETUP.md)

在 T3 Code 里，给同一个项目开几条各有分工的对话。你可以在左边问设计师小岚「双语字幕怎样排版更清晰？」，同时在右边问前端开发阿泽「拖动字号滑块时，怎么实时预览？」两边各自保留历史，主对话可以继续讨论整个播放器的进度。

[安装角色面板](#安装角色面板) · [第一次和角色协作](#第一次和角色协作) · [离线试用命令行](#离线试用命令行) · [已知限制](KNOWN_ISSUES.md)

![T3 Code 的双窗并排视图，左侧与小岚讨论字幕排版，右侧与阿泽讨论实时预览](docs/role-split.png)

项目提供两个可以分别使用的入口。

- **T3 角色面板**是非官方的桌面自定义前端。你可以创建角色、选择模型、整理长期记忆，在 T3 原生会话里收发消息。
- **`bot` 命令行**用于预览主控、编码和审查的模型分工，记录任务和验收依据，检索项目经验。想先看看任务记录长什么样，可以直接下载 [离线任务面板](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.3.1/bot-panel.html)，用浏览器打开。

## 安装角色面板

以下步骤适用于 Windows。已有 T3 Code 桌面版的用户只需构建自定义前端，无需安装 `bot` 命令行或迁移任务库。

1. 准备 Git、PowerShell 7、Node.js 和 pnpm。首次构建需要联网下载 T3 Code 源码和依赖。建议使用 Node.js 26.14.0 和 pnpm 12.26.0。构建器会根据桌面版本[选择固定的上游提交](docs/PANEL-SETUP.md)。
2. 下载 [bot-1.3.1-t3.zip](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.3.1/bot-1.3.1-t3.zip)，对照 [SHA256SUMS.txt](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.3.1/SHA256SUMS.txt) 核对文件后完整解压。已检出 `v1.3.1` 源码的用户可直接进入下一步。
3. 双击解压后的 `bot\t3\Build-Panel.cmd`，或运行本机源码里的 `t3\Build-Panel.cmd`。等待检查和构建完成，记下输出的 `dist` 路径。
4. 在 T3 Code 桌面版按 **Alt → View → Use Custom Frontend…**，选择脚本实际输出的 `dist` 目录。确认来源可信后再允许加载。自定义前端在桌面应用的权限下运行。
5. 打开一个已绑定项目的主对话，点击标题栏的 **Bot**。如果没有看到入口，确认选中的目录里有 `index.html`，并回到普通项目对话。临时草稿和弹出窗口不显示入口。

<details>
<summary>构建目录已存在，或希望把前端放在其他位置</summary>

双击启动器会检查能否复用已有构建。若想保留原目录并另行构建，可按下面的步骤操作。请在包含 `t3` 和 `src` 的目录打开 PowerShell 7，指定一个新路径。保留原前端，等新版本构建成功后再切换。

```powershell
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -BuildDirectory "$HOME\T3-Code-Bot-build-2" -Check
```

这次在 T3 里选择 `%USERPROFILE%\T3-Code-Bot-build-2\dist`。构建脚本不会自动切换正在使用的前端。

</details>

## 第一次和角色协作

以播放器的字幕设置为例，打开 **并排**，分别选择小岚和阿泽。每个输入框都可以单独选模型，模型列表来自当前 T3 环境。

1. **先问小岚**「手机横屏播放时，中英文字幕怎样分配字号和行距？」首次发送时，T3 会在项目根目录创建独立的监督模式会话。即使主对话正在使用临时工作树，角色会话也使用项目根目录。
2. **把选定的方案交给阿泽**。在小岚的回复中选中你认可的几句话，点「转交」，选择阿泽。核对摘录，再补一句「按这个方案做实时预览，怎样避免拖动时频繁写入设置？」点「放入草稿」，到阿泽的窗口检查后再发送。输入框旁的引号按钮用于引用**主对话最近一条已完成的回复**。
3. **留下项目约定**。在回复下点「摘录为记忆」，或打开「记忆」手动添加。例如把「中文字幕在上，英文字幕在下」存为小岚的本项目记忆。想让同一角色在其他项目也遵守某条习惯，可以选跨项目范围。同名条目优先使用本项目版本。

遇到审批请求时，点击「在 T3 打开」在 T3 中处理。需要中止执行时，点对应窗口的「停止当前回合」。关闭面板不会停止任务。

### 请另一位角色接手

- **转交、审查和汇报**。在回复下点「转交」把方案交给阿泽，或点「…」邀请北辰审查、向项目管家汇报。每人只收到你选的摘录和补充要求。放入草稿或取消都不会调用模型。邀请审查默认要求严格只读，当前宿主无法保证时，草稿会锁定发送。
- **手动点名**。打开「会议室 → 定向问答」，亲自选中一位角色。正文、引用或代码里的 `@北辰` 不会触发调用。发送前核对模型实例和内容。监督模式仍可能请求工具操作。
- **任务和消息**。点「创建任务」先得到可编辑的本机草案。连接[本机任务桥](docs/COLLABORATION.md#board)后，可另行确认登记待办，或在只读看板查看当前项目的需求、执行尝试和验收。登记不会自动派工。应用内消息可标为已读，待答和审批仍需回到 T3 处理。不接任务库也能聊天和手动交接。

需要看板时，用配套的本机命令 `bot board serve --binding ... --root ... --home ...`，分别填入「任务看板 → 连接任务库」里的绑定值、项目根目录和工程外已有的版本 4 任务库目录。临时连接码只填回同一项目的面板。连接不会自动迁移角色档案或任务库。

### 1.3.1 · 让几位角色一起讨论

单人点名移到「会议室 → 定向问答」。想比较方案时，可选独立评审或轮流讨论，先核对参与者、共享摘录、轮数和调用上限。管家汇总另计一次调用，分列共识、异议、缺失证据、未回应成员和待选项。结论可整理为任务草案。详见[会议示例与停止方法](docs/COLLABORATION.md#meeting)。

<details>
<summary>查看另外三种布局</summary>

**角色工作台**适合查找角色、切换历史对话、编辑人设和记忆。内置项目管家、小岚、阿泽、橙子、北辰和青禾，也可以点「新建角色」自定义姓名、职责和交流方式。

![角色工作台中的角色列表、对话和资料](docs/role-workspace.png)

**右侧随聊**保留主对话，适合一边看实现方案，一边请北辰补充测试场景。

![主对话右侧的角色聊天栏](docs/role-dock.png)

**悬浮小窗**可以拖动和最小化，适合临时问一句，再回到主对话。

![悬浮在主对话上方的角色小窗](docs/role-float.png)

</details>

### 消息和记忆存在哪里

- **发送前**，点输入框旁的脑形按钮检查人设和本次召回的记忆。普通角色消息会带上人设，可以为当前对话关闭记忆。交接首条只发送输入框正文。切换服务商实例时，如果界面提示新建对话，新对话不会带入旧聊天和草稿，记忆默认关闭。
- **发送后**，T3 保留原生会话历史。忘记某条记忆不会删除已发送的消息。请勿把密钥、密码等敏感信息写进角色资料。
- **迁移时**，默认保留当前客户端和旧 Markdown 两个独立入口。1.2 可主动连接[本机统一档案](docs/ARCHIVE.md)。切换前核对差异，其他项目分别确认。详见[本地数据和权限](SECURITY.md)。

## 离线试用命令行

准备 **Node.js 24.2 或更高版本**。下载 [完整源码包](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.3.1/bot-1.3.1.zip) 并进入解压后的 `bot` 目录，或直接进入仓库根目录。以下示例使用虚构数据，无需 `npm install`、T3 账号或模型密钥。

```powershell
node src/bot.mjs --version
node src/bot.mjs demo
node src/bot.mjs use review kite/glide-1 --from demo
```

第一条命令显示版本。第二条列出三项分工及其来源。最后一条单独指定审查模型，你会看到主控仍为 `studio/guide-1`，编码仍为 `studio/build-1`，审查变为 `kite/glide-1`。**预览不会切换模型、发起派工或修改 T3 配置。**

在 Windows 上也可以用 `.\bot.cmd` 代替 `node src/bot.mjs`。

| 想试什么 | 在仓库根目录运行 |
| --- | --- |
| 查看角色人设、项目记忆和共享记忆 | `node src/bot.mjs role demo` |
| 模拟重复提交、回执丢失和最终验收 | `node src/bot.mjs task demo` |
| 演练跨实例审查，查看模拟回执 | `node src/bot.mjs host demo` |
| 对比待核实和已交付的任务 | `node src/bot.mjs panel demo` |
| 用口语查找相似问题和处理经验 | `node src/bot.mjs find --demo "更新后以前的存档打不开了"` |

### 接入实际项目

| 目标 | 操作指南 |
| --- | --- |
| 在 T3 主对话里用 `bot @名字` 读取角色资料，由当前对话回答 | [角色和长期记忆](docs/dynamic-dev/ROLES.md) |
| 为主控、编码、审查分别保存模型偏好 | [模型选型](docs/dynamic-dev/MODELS.md) |
| 让 T3 主控核对授权、执行派工并收集回执 | [宿主接入](docs/dynamic-dev/HOST.md) |
| 在独立目录记录第一项任务，查看进度和验收依据 | [任务记录](docs/dynamic-dev/TASKS.md) · [任务面板](docs/dynamic-dev/PILOT.md) |
| 安装本机命令、迁移旧版 `dynamic-dev` 数据 | [安装步骤](docs/dynamic-dev/INSTALL.md) · [回退手册](docs/dynamic-dev/ROLLBACK.md) |

需要独立的 Windows 实时任务窗口时，下载 [Windows x64 便携包](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.3.1/bot-1.3.1-win-x64.zip)。它包含已编译的任务面板，运行窗口需要 .NET Framework 和 WebView2 Runtime。请用同一份任务库协调同一个项目的写入。

## 开发与测试

`t3/src/` 存放角色界面和 T3 会话适配代码，`src/` 实现命令行、记忆检索和任务管理，`panel/` 存放独立任务窗口。

在仓库根目录运行 `npm test` 检查 `test/` 和 `tests/` 下的 Node.js 测试。T3 前端的类型检查和单元测试由上面的 `Build-Frontend.ps1 -Check` 单独执行。

[构建发布包](docs/BUILD.md) · [版本记录](CHANGELOG.md) · [MIT 许可证](LICENSE) · [T3 Code 许可证](t3/LICENSE-T3.txt)
