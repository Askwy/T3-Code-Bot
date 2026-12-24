# T3 Code Bot

在 T3 Code 里用同一个入口管理开发项目，或点名一个有长期记忆的角色。T3 负责对话和实际执行，dynamic-dev 管理项目写入、进度和验收。切换模型时可以带上原来的人设与记忆。

## 1.1.0 · 内嵌角色面板

这是面向 **T3 Code Windows 桌面版** 的非官方前端扩展，与 T3 Tools 无隶属关系。面板在项目对话的顶部新增 **Bot** 按钮，保留原本的用量统计和子代理导航。点击即可打开默认工作台，也可以切换为右侧随聊、双角色并排，或把对话收进可拖动的小窗。

**要看到面板，请先按[扩展安装指南](t3/README.md)生成并选择自定义前端。** 单独运行 `bot.cmd` 或打开 `bot-panel.html` 不会替换 T3 界面。已安装的 1.0 命令行可以继续用。

每次实际发送都交给 T3 原生会话。角色各自保留对话索引、模型选择和草稿。更换服务商会打开没有旧历史的新对话，默认不沿用记忆。人设与记忆保存在当前 T3 客户端本机，和命令行档案可通过 Markdown 手动交换。

## 1.0.0 本机版本

首次安装请看[安装与安全回退](docs/dynamic-dev/INSTALL.md)。安装后可以从 PowerShell 直接输入 `bot --version` 和 `bot doctor --installed`。安装程序不会为你选择模型，不会上传代码或修改 T3 的默认设置。

本地版本增加正式入口和双库切换保护，修复首次发布时的换模确认时机和回调偏好问题。参见[本地验收记录](docs/V1.md)与[已知限制](KNOWN_ISSUES.md)。

## 快速开始

Windows x64 下使用 PowerShell 7 和 Node.js 24.2 或更高版本。解压后在 `bot` 目录运行。无需安装 npm 包，下面的示例不调用模型、不读写个人档案。

```powershell
.\bot doctor
.\bot use 审查 kite/glide-1 --from demo
.\bot role demo
.\bot panel demo
```

| 用途 | 在已接入的 T3 主对话中说 | 发生什么 |
| --- | --- | --- |
| 项目管家 | bot，看看可用模型 | 根据当前获准的目录预览分工 |
| 临时改选 | bot，这次只换审查模型 | 只影响本次选择，现有执行继续 |
| 创建角色 | bot 创建角色 小岚，做我的故事编辑 | 将人设保存到个人目录 |
| 记住约定 | bot @小岚，记住主角叫小满，是修钟匠 | 写入该角色在当前项目的记忆 |
| 跨对话继续 | bot @小岚，主角是谁，给我写个开头 | 读取人设和相关记忆，由当前 T3 对话作答 |

### 两种入口

**项目管家**使用原有 `bot` 命令。主控、编码与审查分别选型，可为一个线程、项目或整个环境保存偏好。真正派工前仍要核实授权与预算。参见[模型选择](docs/dynamic-dev/MODELS.md)和[任务面板](docs/dynamic-dev/PILOT.md)。

**持久化角色**使用 `bot @角色名`。每个角色的人设和记忆都在工程外，Markdown 文件可以手动查看和编辑。默认记忆只在同一用户、角色和项目内召回。只有明确共享的条目才会在该角色的其他项目中出现。参见[角色使用与 T3 接入](docs/dynamic-dev/ROLES.md)。

独立终端会返回模型预览或对话参考资料。实际自然语言回复由当前 T3 主控生成。要在其他工程使用，按[主控接入约定](docs/dynamic-dev/ROLES.md#t3-主控接入)配置可信入口和真实项目目录。项目中的文件和角色记忆都不能授予执行权限。

[离线诊断](docs/dynamic-dev/DOCTOR.md) · [构建与校验](docs/BUILD.md) · [持续运行检查](docs/SOAK.md) · [版本记录](CHANGELOG.md) · [本地数据说明](SECURITY.md)

## 0.4.0 本地试点

在 Windows 便携包中直接打开 `bot-panel.html` 查看离线示例。命令行从当前目录运行 `.\bot panel demo` 或 `.\bot find --demo "更新后以前的存档打不开了"`。示例不会产生模型调用。

- [面板和检索指南](docs/dynamic-dev/PILOT.md) 介绍实时状态、证据展开、快照导出、中文和跨项目查询。
- [回退手册](docs/dynamic-dev/ROLLBACK.md) 说明怎样停用新动作、保护已有任务和数据。
- [第四阶段交接记录](docs/P4.md) 说明验收情况和暂停点。

## 0.3.0 新增 T3 联调

运行 `.\bot host demo` 在内存中试一次派工、模拟回执和恢复。演示不联网、不消耗模型额度。`.\bot host --help` 查看命令。实际执行需要明确授权的实例、模型、工程范围和预算。

- [T3 接入指南](docs/dynamic-dev/HOST.md) 介绍委派和独立线程、调用许可、回执归属、取消及换模核对。
- [第三阶段试点记录](docs/P3.md) 区分真实联调、离线验证和执行型号缺失。
- [宿主协议](src/host-contracts.d.ts) 支持十类操作。命令行只返回获准动作，由主控调用工具。可信宿主也可以用 [单步回调](src/host-driver.mjs) 执行并保存首份回执。

## 0.2.0 新增任务记录

在 PowerShell 运行 `.\bot task demo`，可在内存中演练重复提交、回执丢失、迟到答复和验收。它不会新建数据目录，也不接触已有任务。需要保存任务时，按[任务指南](docs/dynamic-dev/TASKS.md)显式初始化单独的 `--home`。已有版本 3 可复制到新目录，不做原位升级。

- `.\bot task --help` 查看入口。`list` 找回任务，`status` 核对执行与问题，`check` 查看能否交付。
- [任务消息与回执](src/task-contracts.d.ts)采用版本化 JSON。每个写操作要有稳定标识，首条以后的操作还要提交最新需求版本。记录工具结果时必须绑定当前成果版本。
- 宿主负责确认外部动作的真实性、实际停止写入者和取得用户决定。任务库只校验已记录的事实，不会自动停止进程、重新发出操作或授权外部模型。

## 试用模型预览

Windows PowerShell 7 在工作区父目录或本目录都可以运行。需要 Node.js 24.2 或更高版本，无需安装 npm 依赖。

```powershell
.\bot demo
.\bot models demo
.\bot demo --pick kite/glide-1
.\bot demo --prompt "bot，这次用我选的模型编码" --pick iris-b/audit-1
```

前两条查看原始分工和目录。第三条只把本次审查改为 `kite/glide-1`。第四条把快捷选择绑定到编码角色。所有 `demo` 内容都来自虚构数据。直接运行 `.\bot` 查看帮助。这里的 `.\` 表示使用当前目录的 Windows 命令，未改动全局 PATH。

在 T3 的本项目主对话中，可以说“bot，看看可用模型”或“bot，主控跟随当前线程，这次用我选的模型审查”。主控按[工作区指引](docs/dynamic-dev/GUIDE.md#bot)读取获准使用的宿主元数据，再把必要字段传给预览器。没有选定审查者时，会列出候选。没有可核实的目录时，不能用示例冒充真实模型。

## 用自己的选择预览

下列命令在本目录运行。原有全局 `dynamic-dev` 安装保持不变。

```powershell
.\bot preview examples/structured.json
.\bot preview examples/incompatible.json --json
Get-Content -Raw -Encoding utf8 examples/demo.json | .\bot -
node src/cli.mjs bot demo --json
```

[三个请求样例](examples/README.md)可以直接复制和修改。直接请求需要 `v: 1`、`op: "policy.resolve"` 和 `capabilities.providers`。每次输入表示一个环境。选型由稳定的 `instanceId` 和 `model` 组成，`options` 可选。显示名相同也按实例区分。

| 场景 | 用法 |
| --- | --- |
| 沿用当前线程 | 主控优先读 `currentThread`，省略时可读目录继承值。显式 `null` 代表尚未选定 |
| 使用项目默认 | 编码和审查默认读 `projectDefault`，缺失时返回待选择 |
| 仅本次换审查 | `--prompt "bot，这次用我选的模型审查" --pick kite/glide-1` |
| 指定已绑定的别名 | `--prompt "bot，审查用 @review-choice"`，别名在 `aliases` 中配置 |
| 设置其他作用域 | `--prompt "当前线程审查用 @review-choice"`，也支持“本项目”和“全局”。只模拟作用域，不持久化 |
| 手动分工 | 当前策略层使用 `mode: "manual"`，明确三种角色。部分指定时使用 `hybrid` |

每个角色分别按 `request > thread > project > global` 解析。中文指令只更新所指作用域中点名的角色，优先级更高的设置会显示提示。`--pick` 只填充“我选的模型”，没有对应角色时会拒绝。组合名称有歧义时请在 JSON 中分开填实例和模型。指令只接受受限的分工模板，无法完整理解时提示改写，执行类指令不会生效。

## T3 快照入口

`--t3` 接收主控注入的现成快照。普通终端无法凭空获得 T3 编排工具。下例用虚构数据还原相同的输入结构，无需登录。

```powershell
$d = Get-Content -Raw -Encoding utf8 examples/demo.json | ConvertFrom-Json
$snapshot = @{
  environmentId = 'demo'
  capabilities = $d.capabilities
  thread = @{ modelSelection = $d.currentThread }
  project = @{ defaultModelSelection = $d.projectDefault }
  selected = $d.selected
  prompt = 'bot，主控跟随当前线程，这次用我选的模型审查'
  allowedInstances = @('studio', 'iris-b')
  access = @{ studio = 'project'
             'iris-b' = 'summary' }
}
$snapshot | ConvertTo-Json -Depth 20 -Compress | .\bot - --t3
```

此例审查应该得到 `ISOLATION_REQUIRED`。只允许传摘要时，需另行核实历史、工具与工作区隔离。`none` 隐藏实例，`unknown` 表示实际授权待核实，`project` 是输入声明的可用范围。`allowedInstances` 省略时不额外过滤，空数组排除全部实例。任何预览结果都不能当作真正的工具授权。

真实使用只传模型目录、当前选型、项目默认和需要模拟的偏好。不要复制服务商密钥、真实对话内容、文件、线程标识或日志。详见[输入与输出类型](src/contracts.d.ts)。文件与管道输入均为 UTF-8 JSON，单次最多 2 MiB。

## 读懂结果

- `planned` 表示已拟定分工。`preview=true`、`executed=false` 表明没有执行。跨实例主控切换要等 T3 空闲，同一实例换模型在下一回合复核。
- `needs_input` 表示需要用户选择或补充依据，常见于空目录、截断、无别名和资料隔离未核实。
- `blocked` 表示显式目标无法满足，例如停用、无权限、不支持跨实例委派、参数类型不匹配或预算为零。不会改投其他模型。
- 三种合法预览的进程退出码都为 0。格式错误、无法理解的指令或不支持的操作退出 2。`--json` 将错误对象写入标准错误流。

各层的并发和审查轮数上限采用最小值，预览不估算价格。选择新模型不会触发外部 API 调用。需要持久化、回执核实和恢复时，使用 `bot task` 与 `bot host`。实际执行由获准的 T3 主控完成，模型仍由你选择。

## 开发与验证

在源码包的 `bot` 目录内执行以下命令。Windows 便携包另含编译好的桌面组件和离线示例，日常试用无需运行测试或安装脚本。

```powershell
npm test
npm run test:bot
npm run test:core
npm run test:host
npm run test:use
npm run test:role
```

- [P0 溯源与接口核对](docs/P0.md)记录原开发副本与本机发行版的校验结果。
- [P2 交接记录](docs/P2.md)汇总本阶段验收范围、暂停点及下次接续位置。
- [原有协作说明](docs/dynamic-dev/GUIDE.md)涵盖动态开发的其他命令。`src/cli.mjs` 在加载核心存储前分流预览，`src/bot.mjs` 是独立命令入口。模型预览只读，任务记录和导出快照需要显式指定目标。
- `Install-DynamicDev.ps1` 用于打包完整的动态开发工具，省略目标目录会更新用户安装。试用 bot 无须运行该脚本。隔离打包要显式提供独立的 `-T3Directory`，会执行桌面组件构建和临时库自检。
