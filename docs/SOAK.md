# bot 持续运行验证

`scripts/soak.mjs` 在本机前台运行，使用虚构角色、模型标识、项目及任务。它直接调用仓库中的真实存储、任务和面板模块。宿主观察由脚本在内存中提供，无需登录 T3、安装桌面程序或访问网络。测试不会调用真实模型。

## 运行

使用 Node.js 24.2 或更高版本。在含 `package.json` 的目录下打开 PowerShell 7。每次用新的测试目录。父目录须已存在，`--dir` 指定的子目录必须尚不存在，即使已有空目录也不会复用。

```powershell
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('bot-soak-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$run = Join-Path $scratch 'trial'
node --disable-warning=ExperimentalWarning --permission '--allow-fs-read=*' "--allow-fs-write=$scratch" scripts/soak.mjs --dir $run --seconds 1800 --interval-ms 2000
$LASTEXITCODE
Get-Content -LiteralPath (Join-Path $run 'result.json') -Raw | ConvertFrom-Json
```

这条命令运行半小时，每两秒开始一轮。Node 权限模式允许核对祖先目录，写入限制在新建的测试父目录。不要将角色目录、业务工作区或正在使用的数据库目录用作测试父目录。

快速回归使用指定轮数。下面示例复用上面创建的父目录，另外创建子目录。

```powershell
node --disable-warning=ExperimentalWarning --permission '--allow-fs-read=*' "--allow-fs-write=$scratch" scripts/soak.mjs --dir (Join-Path $scratch 'quick') --cycles 25
node --disable-warning=ExperimentalWarning --test test/soak.test.mjs
```

- `--seconds` 和 `--cycles` 二选一，传入正整数。秒数以真实单调时钟计量。快速模式按完成的轮数停止。
- `--interval-ms` 指定相邻两轮开始时间的目标间隔，需为正整数。省略时，定时模式每 2000 毫秒一轮，快速模式连续运行。若单轮耗时超过间隔，等当前轮结束后再开始下一轮。测试不并发堆积。
- 保持主机唤醒。系统休眠、进程挂起或磁盘阻塞都可能延长间隔。结合实际轮数和最大间隔判断运行是否持续。

## 每轮核对

1. 从上次的角色文档修订号继续，写入一条轮次记录，重新读取 Markdown 并召回，确认共享记忆未混入本项目记录。
2. 更新线程模型偏好，验证对应线程读回、另一线程仅继承全局选型、另一用户看不到任何偏好。
3. 在版本 4 任务库中写入检查点，原样重放操作，核实修订号未再次推进且没有派工许可。用独立只读连接核对成果和最新进度。
4. 读取当前用户的面板。用可控观察模拟在线、失联和恢复，核对失联时保留最后核实时间和写入权，恢复后更新时间。只有面板缓存的过期判断使用虚拟时钟。
5. 第一轮、每隔二十轮及结束前重开数据库连接，重放最初的需求，确认没有新增重复任务。定期核对另一用户的面板为空。
6. 正常结束时取消样例任务并确认写入权释放。执行数据库完整性、外键、需求及操作记录数检查。

## 判断结果

用另一个终端读取测试目录下的 `progress.json` 查看进度。首轮和结束时都会更新，运行中约每 15 秒更新一次。正常退出后 `result.json` 与最后一版进度一致。只发布统计值和错误码，原始项目、角色和数据库均留在测试目录内。

- 退出码 `0`、`status=passed`、`errors=0` 和 `checks.integrityChecks=1` 表示断言通过。`checks.recoveries`、`checks.simulatedDisconnects`、`checks.replayChecks` 应与 `cycles` 相同。
- `elapsedMs` 为进程单调计时，`wallMs` 为系统日期时间差。两者包含初始化和收尾。`maxCycleMs` 和 `maxStartGapMs` 分别表示最长单轮和最大轮次启动间隔。
- `memoryBytes` 包含驻留内存与已用堆内存的初始值、当前值、采样峰值和变化量。`cpuMicros` 是进程累计 CPU 时间。垃圾回收、首次加载和文件缓存都会影响读数，单次净增不能证明泄漏或完全排除泄漏。
- 退出码 `1` 表示运行时校验失败，查看 `phase` 和 `error`。退出码 `2` 表示参数、目录或报告写入异常。中途终止、没有完成报告或非零退出都不能计为通过。

脚本不会删除测试目录。完成后可单独保留统计报告，再核对并清理本次生成的独立样本目录。测试结果只说明本次本机工作负载的表现，不涵盖真实服务商连续在线、长时间跨厂商调用或真实桌面窗口的资源使用。
