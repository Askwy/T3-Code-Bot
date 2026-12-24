// This host exposes named contract subpaths instead of the contracts barrel.
// Only the pinned, isolated checkout passed in by prepare.mjs is eligible.
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const current = "62611089b92bf7d378cbec5692f8f6c2e58570e8";
const groups = {
  auth: ["AuthOrchestrationOperateScope", "AuthOrchestrationReadScope", "AuthSessionState"],
  baseSchemas: ["EnvironmentId", "MessageId", "NodeId", "ProjectId", "RunId", "RuntimeRequestId", "ThreadId"],
  environment: ["ScopedThreadRef"],
  modelSelection: ["ModelSelection"],
  orchestrationV2: [
    "ORCHESTRATION_V2_WS_METHODS", "OrchestrationV2ThreadLaunchInput", "OrchestrationV2ThreadProjection",
    "OrchestrationV2ProviderTurn", "OrchestrationV2PendingBackgroundTask", "OrchestrationV2Run",
    "OrchestrationV2Subagent", "OrchestrationV2ThreadShell", "OrchestrationV2WorkflowAgent",
    "isLiveSubagentShell", "isOrchestrationV2WorkActive",
  ],
  providerInstance: ["ProviderDriverKind", "ProviderInstanceId"],
  providerUsageLimits: ["ServerProviderUsageWindow", "UsageLimitSourceSnapshots"],
  server: ["ServerProvider"],
  usageLimitSourceId: ["UsageLimitSourceId"],
};
const modules = new Map(Object.entries(groups).flatMap(([module, names]) => names.map(name => [name, module])));

function updateImports(text) {
  const next = text.replace(/^import (type )?\{([^}]+)\} from "@t3tools\/contracts";/gm,
    (_, onlyTypes, bindings) => {
      const byModule = new Map();
      for (const binding of bindings.split(",").map(v => v.trim()).filter(Boolean)) {
        const name = binding.replace(/^type /, "").split(/\s+as\s+/)[0];
        const module = modules.get(name);
        if (!module) throw Error("当前宿主未登记的契约导入 " + name);
        if (!byModule.has(module)) byModule.set(module, []);
        byModule.get(module).push(binding);
      }
      return Array.from(byModule, ([module, members]) =>
        "import " + (onlyTypes || "") + "{ " + members.join(", ") + ' } from "@t3tools/contracts/' + module + '";'
      ).join("\n");
    });
  if (/["']@t3tools\/contracts["']/.test(next)) throw Error("当前宿主不提供契约根入口。");
  return next;
}

// Preserve the upstream null fallback without TS2871 on the optional hostname.
function updateRoute(text) {
  const old = '(httpBaseUrl === null ? null : (parseUrl(httpBaseUrl)?.hostname ?? null)) ??';
  const revised = '(httpBaseUrl === null ? undefined : parseUrl(httpBaseUrl)?.hostname) ??';
  if (text.includes(revised)) return text;
  if (text.split(old).length !== 2) throw Error("无法核实当前宿主的远程地址显示逻辑。");
  return text.replace(old, revised);
}

export function portCurrent(vendor) {
  const git = (...args) => execFileSync("git", ["-C", vendor, ...args], {
    encoding: "utf8", windowsHide: true,
  }).trim();
  if (!path.isAbsolute(vendor) || realpathSync.native(vendor) !== vendor ||
      git("rev-parse", "HEAD") !== current || path.resolve(git("rev-parse", "--show-toplevel")) !== vendor) {
    throw Error("仅支持当前已核对的独立 T3 源码目录。");
  }
  const writes = new Map();
  function prepare(file, transform) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) {
      throw Error("适配目标必须是源码目录内的普通文件。");
    }
    const before = readFileSync(file, "utf8");
    const after = transform(before);
    if (before !== after) writes.set(file, after);
  }
  for (const folder of ["bot", "components/sidebar/usage", "components/sidebar/agents"]) {
    const dir = path.join(vendor, "apps/web/src", folder);
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) throw Error("无效的前端源码目录。");
    for (const file of readdirSync(dir)) {
      if (/\.tsx?$/.test(file)) prepare(path.join(dir, file), updateImports);
    }
  }
  prepare(path.join(vendor, "packages/client-runtime/src/connection/routes.ts"), updateRoute);
  for (const [file, value] of writes) writeFileSync(file, value, "utf8");
}
