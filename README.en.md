# T3 Code Bot

[简体中文](README.md) · **English**

> **[1.5.2 · Worktree integration and execution checks](docs/dynamic-dev/HOST.md#merge)** · Match T3 receipts to actual child runs. A one-time approval lets the controller integrate a reviewed tree on the current local branch. Track the resulting commit and retest it before delivery. [Changelog](CHANGELOG.md) · [Setup and rollback](docs/PANEL-SETUP.md)

Work with several AI roles in one T3 Code project. Ask a designer how to lay out bilingual subtitles in one pane and a developer how to preview font changes in the other. Each role keeps its own conversation history, leaving the main thread free for decisions about the player as a whole.

[Set up the role panel](#set-up-the-role-panel) · [Work with two roles](#work-with-two-roles) · [Try the CLI offline](#try-the-cli-offline) · [Known issues](KNOWN_ISSUES.md)

![Two T3 Code conversations side by side. Xiaolan discusses subtitle layout and Aze explains live previews.](docs/role-split.png)

You can use either part of the project on its own.

- **The role panel** is an unofficial custom frontend for T3 Code Desktop. Create roles, choose a model for each chat, and save project decisions as memories. Conversations run in native T3 threads.
- **The `bot` CLI** previews model assignments for coordination, coding, and review. It also tracks tasks, records verification results, and searches lessons from earlier work. Open the bundled `bot-panel.html` to explore sample tasks offline.

### 1.5.1 · Read-only project overview

Pair each task board and opt in from **项目总览** in the same window. Review blockers, decisions and evidence, or generate a local daily report. You can revoke each project at any time. Cross-project handoffs start as editable drafts. [Guide](docs/COLLABORATION.md)

## Set up the role panel

These steps cover **Windows with T3 Code Desktop**. You can build and load the panel without installing the CLI or migrating a task database. The panel uses Chinese labels, so this guide includes the labels you’ll see on screen.

1. Install Git, PowerShell 7, Node.js, and pnpm. The first build downloads T3 Code and its dependencies. For a matching toolchain, use Node.js 26.14.0 and pnpm 12.26.0, and review [how the build selects a pinned T3 Code revision](docs/PANEL-SETUP.md).
2. Use the 1.5.2 source tree, or verify [`bot-1.5.2-t3.zip`](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.5.2/bot-1.5.2-t3.zip) against the accompanying [`SHA256SUMS.txt`](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.5.2/SHA256SUMS.txt) and extract it in full.
3. Double-click `bot\t3\Build-Panel.cmd` in the extracted folder, or `t3\Build-Panel.cmd` in your local source tree. Wait for the checks and build to finish. The script prints the path to the new `dist` folder.
4. In T3 Code Desktop, press **Alt** and choose **View → Use Custom Frontend…**. Select the `dist` folder printed by the build script. Only load a build you trust. A custom frontend runs with the desktop app’s permissions.
5. Open a regular project conversation and click **Bot** in the title bar. If the button is missing, check that the folder you selected contains `index.html`. The button is hidden in scratch chats and pop-out windows.

<details>
<summary>Using another build directory or rebuilding an existing installation</summary>

The launcher can reuse a verified build. To keep an older build and create a separate one, choose a new directory. Open PowerShell 7 in the folder containing `t3` and `src`, then choose a fresh path.

```powershell
pwsh -NoProfile -File .\t3\Build-Frontend.ps1 -BuildDirectory "$HOME\T3-Code-Bot-build-2" -Check
```

When the build succeeds, select `%USERPROFILE%\T3-Code-Bot-build-2\dist` in T3 Code. The script leaves your current frontend in place until you switch.

</details>

## Work with two roles

Choose **并排** (Split) and select **小岚** (Xiaolan, product designer) and **阿泽** (Aze, frontend developer). Each pane has its own model picker, populated from your current T3 environment.

1. **Ask Xiaolan for a design.** “How should I size and space Chinese and English subtitles on a phone in landscape mode?” The first message creates a supervised T3 thread at the project root. Role threads use that root even when the main thread is working in a temporary Git worktree.
2. **Give Aze the design you chose.** Select the relevant lines in Xiaolan’s reply, click **转交** (Hand off), and choose Aze. Add your question and click **放入草稿** (Place in draft). Review the result in Aze’s pane before sending. The quote button beside the input field is for the **main thread’s latest completed reply**.
3. **Save a decision for next time.** Select a sentence and click the bookmark icon. Choose **项目决策** (Project decision), record the source, and select Aze under **在本项目授权给其他角色**. Confirm the recipients. **仅本次使用** (Use once) stages the suggestion for one message.

If a request needs approval, click **在 T3 打开** (Open original thread) to handle it in T3. To interrupt a running turn, click **停止当前回合** (Stop current turn) in that pane. Closing the panel leaves running tasks active.

### Hand off a reply or ask for a review

- **Choose what to share.** Under a reply, open **…** to invite 北辰 (Beichen) to review a design or report findings to 项目管家 (the project coordinator). Only the excerpts you select and the instructions you add move between roles. Preparing or cancelling a draft makes no model call. Reviews require enforced read-only access by default. If the host cannot guarantee it, the panel blocks sending and keeps the draft.
- **Ask one person.** Open **会议室 → 定向问答** (Meeting room → Direct question) and select the recipient. Typing `@北辰` in prose, a quote, or code never calls that role. Check the provider instance, model, and text before sending. Supervised threads can still request tool actions.
- **Track follow-up work.** Choose **创建任务** (Create task) to prepare an editable local proposal. The optional [task bridge](docs/COLLABORATION.md#board) connects the read-only board to the current project only. You can separately confirm registration of a to-do without starting work. The board shows task status, execution attempts, and acceptance evidence separately. Marking an in-app reminder as read leaves the original question or approval open in T3. Chat and handoffs work without the bridge.

To connect, use the matching local CLI and run `bot board serve --binding ... --root ... --home ...`. Supply the binding value shown under **任务看板 → 连接任务库**, the project root, and an existing version 4 task data directory outside the project. Enter the temporary code in the same project’s panel. Connecting does not migrate roles or tasks.

### Review and correct what a role remembers

- Aze can use the current value and its source in this project. Xiaolan’s private notes, replaced versions and history stay with Xiaolan. Sharing a preference with the same role across projects requires a separate confirmation.
- Click **核对来源与范围** to see why each note matched and how many entries were skipped. Choose between conflicting rules for one turn. A project note takes precedence over a shared one with the same key. Before removing the project note, review the fallback and choose whether to keep it hidden.
- Permanent erasure clears that note, its replacement history and matching managed backups. T3 messages, independent exports and copies already received by others remain. Version 1.5.2 retains the 1.4.0 [project knowledge](docs/KNOWLEDGE.md) and archive format. Review [archive migration and recovery](docs/ARCHIVE.md) before upgrading.

### Discuss a decision with several roles

Open **Bot → 会议室** (Meeting room). Enter a question such as “When should the player save a new subtitle size?” and select the participants.

- **自动群聊** (Automatic group chat) offers two approaches. In **自由讨论** the coordinator opens the meeting and the panel uses responsibilities and points of disagreement to choose the next speaker. In **结构化讨论** members answer independently in the first round and can respond to each other in later rounds. Click **核对发言** to check provider instances, models, shared material, rounds and call limits. Accept supervised mode and click **开始自动群聊** to authorize this meeting only. Public replies and your comments can reach all listed models, even across provider instances. Addressing a comment to one member still shares it with the group.
- **Manual control** remains available through **定向问答** (Direct question), **独立评审** (Independent reviews) and **轮流讨论** (Ordered turns). Confirm each step and choose the excerpts for the next speaker or coordinator.
- **对照** (Compare) lets you choose two public replies, read the originals and edit excerpts. Selecting a proposal records it in the minutes. To follow up, review the text and click **转为任务草案** (Create task draft). Registration requires separate confirmation.

Each model turn creates a separate supervised T3 thread. T3 cannot enforce read-only access here. The opening and summary each use one call. Failed attempts can also count. Pausing delays future turns. Stopping cannot recall material already sent. Meeting records stay in the current window by default. If you opt in, the client stores the latest 12 saved meetings in plain text. Deleting a record leaves the native T3 threads intact. See the [meeting guide in Chinese](docs/COLLABORATION.md#meeting).

<details>
<summary>Explore the other three layouts</summary>

**工作台 (Workspace)** lets you browse past conversations, edit roles, and manage memories. Start with the project coordinator, designer, frontend developer, copy editor, tester, or research assistant. Choose **新建角色** (New role) to define a name, responsibilities, and communication style.

![Role list, active chat, and role details in the workspace](docs/role-workspace.png)

**随聊 (Side panel)** keeps your main conversation visible while you ask a second question, such as which test cases a design needs.

![A role conversation docked to the right of the main thread](docs/role-dock.png)

**悬浮 (Floating window)** gives you a small chat window you can drag or minimize.

![A floating role conversation above the main thread](docs/role-float.png)

</details>

### What gets sent and stored

- **Before sending**, click the brain icon to inspect the role instructions and recalled memories. Regular role messages include role instructions. The first message in a handoff sends only the text in the composer. You can turn off memory for the conversation. If switching provider instances prompts you to start a new chat, that chat starts with memory off and leaves the previous history and draft behind.
- **After sending**, T3 retains the thread history. Forgetting a memory leaves earlier messages intact. Keep passwords, API keys, and other secrets out of role profiles.
- **When moving between clients**, export important profiles and memories first. Local panel data and legacy CLI Markdown files stay separate by default. You can [connect both interfaces to a local archive](docs/ARCHIVE.md). Starting the migration makes the old panel data read-only across that environment. Connect each project separately. See [Local data and permissions](SECURITY.md).

## Try the CLI offline

Use **Node.js 24.2 or later**. Extract [`bot-1.5.2.zip`](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.5.2/bot-1.5.2.zip) and enter the extracted `bot` folder, or run these commands from the repository root. The demos use fictional data and require no dependency installation, T3 account, or API key.

```powershell
node src/bot.mjs --version
node src/bot.mjs demo
node src/bot.mjs use review kite/glide-1 --from demo
```

The first command prints the version. The second explains how each model was chosen. The last previews a reviewer override. Look for these three assignments in the Chinese output.

| Role | Model in the final preview |
| --- | --- |
| 主控 · Coordinator | `studio/guide-1` |
| 编码 · Developer | `studio/build-1` |
| 审查 · Reviewer | `kite/glide-1` |

**A preview never switches a live model, delegates work, or changes T3 settings.** On Windows, you can substitute `.\bot.cmd` for `node src/bot.mjs`.

| Try it | Command |
| --- | --- |
| Inspect a role’s instructions, project notes, and shared memories | `node src/bot.mjs role demo` |
| Simulate duplicate submissions, a missing receipt, and task acceptance | `node src/bot.mjs task demo` |
| Walk through a review on another provider instance with simulated receipts | `node src/bot.mjs host demo` |
| Compare a task awaiting verification with a completed task | `node src/bot.mjs panel demo` |
| Search the Chinese sample records for “My old saves won’t open after the update” | `node src/bot.mjs find --demo "更新后以前的存档打不开了"` |

### Use the CLI in a project

The following guides are in Chinese.

| Goal | Guide |
| --- | --- |
| Use `bot @name` in the main T3 conversation to load a role’s context and reply in that thread | [Roles and long-term memory](docs/dynamic-dev/ROLES.md) |
| Save separate model preferences for coordination, coding, and review | [Model selection](docs/dynamic-dev/MODELS.md) |
| Have the T3 coordinator check permissions, delegate work, and collect receipts | [Host integration](docs/dynamic-dev/HOST.md) |
| Record a task in a separate data directory and inspect its progress and acceptance evidence | [Task records](docs/dynamic-dev/TASKS.md) · [Task dashboard](docs/dynamic-dev/PILOT.md) |
| Install local commands or migrate an existing `dynamic-dev` database | [Installation](docs/dynamic-dev/INSTALL.md) · [Rollback](docs/dynamic-dev/ROLLBACK.md) |

For a standalone live task dashboard, use the matching [`bot-1.5.2-win-x64.zip`](https://github.com/Askwy/T3-Code-Bot/releases/download/v1.5.2/bot-1.5.2-win-x64.zip). It includes the compiled dashboard, which requires .NET Framework and WebView2 Runtime. Use one task database to coordinate writes to a given project.

## Development and testing

The role UI and T3 integration live in `t3/src/`. The CLI, memory search, and task management code live in `src/`. The standalone dashboard lives in `panel/`.

Run `npm test` from the repository root to run the Node.js suites in `test/` and `tests/`. The `Build-Frontend.ps1 -Check` command above runs the frontend type checks and unit tests separately.

[Build release packages](docs/BUILD.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [T3 Code license](t3/LICENSE-T3.txt)
