# 离线预览样例

每个 JSON 文件都是独立的 `policy.resolve` 请求。实例、模型与能力均为虚构数据，只用于验证分工预览。预览结果不能证明真实模型可运行或独立审查已完成。

| 文件 | 输入和预期结果 |
| --- | --- |
| [demo.json](demo.json) | 主控跟随当前线程 `studio/guide-1`，编码沿用项目默认 `studio/build-1`，审查按本次别名 `review-choice` 选择 `iris-b/audit-1`。 |
| [structured.json](structured.json) | 省去 `prompt` 和 `selected`，仅凭结构化策略和别名应得到相同的角色分配。 |
| [incompatible.json](incompatible.json) | 选定 `iris-a/audit-1` 并要求 `effort=high`，该实例仅支持 `low` 和 `medium`。应说明参数冲突并等待改选，不能自动降档或转到同名的 `iris-b`。 |

`demo.json` 还包含停用但列出模型的 `paused`、空目录 `empty`、省略两个模型的 `partial`，以及使用新驱动 `unseen-kite` 的 `kite`。未列在 `partial` 中的模型需进一步核实。可在输入副本中将 `selected` 和 `aliases["review-choice"]` 同时改为以下内容，验证新驱动和布尔参数。

```json
{ "instanceId": "kite", "model": "glide-1", "options": { "brief": false } }
```
