# 保留 T3 的用量统计与子代理导航

1.2 的第二套源码 `6261108` 复用原补丁中新建的 agents 和 usage 模块，通过 `host-6261108.patch` 接入该宿主已有的界面和翻译，再由 `port-current.mjs` 适配分模块契约导入及地址回退表达式。建议统一使用上一层的构建脚本。以下手动步骤仅用于原基线。

`preserve-usage.patch` 基于 T3 Code 源码提交 `b4b620e1445f8589d65af3269d372353a6230e51`。在独立的 T3 源码目录先应用本补丁，再接入 Bot 面板。不要把补丁直接写入桌面安装目录或已构建的静态资源。

手动移植时，从 T3 源码根目录执行以下命令。将 `$patch` 设为该补丁的绝对路径。

```powershell
git apply --check --whitespace=error $patch
if ($LASTEXITCODE -ne 0) { throw '当前版本或已应用的改动不匹配' }
git apply --whitespace=error $patch
```

补丁保留左下角订阅额度、项目累计与当前会话和子智能体的用量。会话累计只纳入同项目中能识别的下级会话。子代理列表保留父子导航、搜索与筛选，打开 T3 的搜索结果或最近搜索时暂时让出侧栏。新版已有的翻译键保持原值。

升级 T3 后，重新核对会话索引、运行用量字段和导航路由，复验 `apps/web/src/components/sidebar/agents` 与 `apps/web/src/components/sidebar/usage` 下的单元测试及浏览器测试。
