// Apply only to a dedicated, pinned T3 Code checkout. Never touch its desktop settings.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../",import.meta.url));
const current = "62611089b92bf7d378cbec5692f8f6c2e58570e8";
if (!process.argv[2]) throw Error("请指定 T3 Code 的独立源码目录。");
const vendor = realpathSync.native(process.argv[2]);
const git = (...args) => execFileSync("git", ["-C",vendor,...args], { encoding: "utf8",windowsHide:true }).trim();
const head = git("rev-parse","HEAD");
if (![current,"b4b620e1445f8589d65af3269d372353a6230e51"].includes(head) || path.resolve(git("rev-parse","--show-toplevel")) !== vendor) {
  throw Error("T3 Code 的提交或根目录不匹配。请使用构建脚本指定的上游提交并单独检出。");
}
function checkedDirectory(file) {
  if (realpathSync.native(file) !== file || !lstatSync(file).isDirectory()) throw Error("目录不可用或存在链接。");
}
function write(file,text) {
  if (existsSync(file)) {
    const info=lstatSync(file);
    if (!info.isFile() || info.nlink!==1 || realpathSync.native(file)!==file) throw Error("不接受链接。");
    if (readFileSync(file,"utf8")===text) return;
  }
  writeFileSync(file,text,"utf8");
}
function replace(text, anchor, inserted) {
  if (text.split(anchor).length!==2) throw Error("无法确认 T3 源码插入点。");
  return text.replace(anchor,()=>inserted);
}
const web = path.join(vendor, "apps","web","src");
checkedDirectory(web);
const folder = path.join(web,"bot");
const sync = process.argv.includes("--sync");
const file = path.join(web,"components","ChatView.tsx");
const patch = path.join(here,"patches","preserve-usage.patch");
if (!sync) {
  if (existsSync(folder) || git("status","--porcelain")) throw Error("请选择干净的新检出目录。");
  // New files are identical across both snapshots. Existing host files need
  // version-specific contexts, including each language's upstream strings.
  const sets = head === current ? [
    ["--include=apps/web/src/components/sidebar/agents/*","--include=apps/web/src/components/sidebar/usage/*",patch],
    [path.join(here,"patches","host-6261108.patch")],
  ] : [[patch]];
  for (const args of sets) git("apply","--check","--whitespace=error",...args);
  for (const args of sets) git("apply","--whitespace=error",...args);
}
const marker = 'import { BotEntry, BotSurface, useBotPanel } from "../bot/entry";';
let original = readFileSync(file,"utf8").replaceAll("\r\n","\n");
if (!original.includes(marker)) {
  if (!original.includes("<SidebarUsageSource")) throw Error("缺少用量与子代理导航补丁。");
  if (sync && existsSync(folder) && (!existsSync(path.join(folder,".bot-source")) ||
      readFileSync(path.join(folder,".bot-source"),"utf8")!==head)) throw Error("不能覆盖未识别的扩展目录。");
  let text=marker+"\n"+original;
  const insert=(anchor,value)=>{ text=replace(text,anchor,value); };
  insert("  const routeThreadKey = scopedThreadKey(routeThreadRef);",
    "  const routeThreadKey = scopedThreadKey(routeThreadRef);\n  const botPanel = useBotPanel(routeThreadKey);\n  const botOwnsInput = botPanel.layout === 'desk' || botPanel.layout === 'split';");
  insert("  const findStepRef = useChatShortcuts({\n    enabled: activeThreadId !== null && !backgroundThread,",
    "  const findStepRef = useChatShortcuts({\n    enabled: activeThreadId !== null && !backgroundThread && !botOwnsInput,");
  insert("  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);",
    "  usePasteToFocusComposer(embedded || botOwnsInput ? null : activeThreadId, composerRef);");
  insert("  const detailsTaskList = embedded ? null : findLatestTaskList(serverProjection);",
    `  const detailsTaskList = embedded ? null : findLatestTaskList(serverProjection);
  const botPlace = !embedded && !poppedOut && !backgroundThread && !activeProjectIsScratch && activeProject
    ? { environmentId, projectId: activeProject.id, mainThreadId: serverThreadId ?? "",
        project: activeProject.title, root: activeProject.workspaceRoot } : null;
  const botLayout = botPlace ? botPanel.layout : null;`);
  insert("            <ChatHeader\n", "            {botPlace ? <BotEntry {...botPanel} /> : null}\n            <ChatHeader\n");
  insert('        <div className="relative flex min-h-0 min-w-0 flex-1">\n          <ThreadFindCanvas',
    '        <div className="relative flex min-h-0 min-w-0 flex-1" data-t3b-layout={botLayout ?? undefined}>\n          <ThreadFindCanvas');
  insert("          </ThreadFindCanvas>",`          </ThreadFindCanvas>
          {botPlace && botLayout ? (
            <BotSurface key={JSON.stringify([routeThreadKey, botPlace.projectId, botPlace.root])}
              place={botPlace} layout={botLayout} change={botPanel.change}
              quote={() => {
                if (!activeThreadRef || !serverThreadId) return "";
                const rows = appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(activeThreadRef));
                const row = rows.findLast(r =>
                  r.visibility === "local" && r.sourceThreadId === serverThreadId &&
                  r.item.type === "assistant_message" && r.item.status === "completed");
                if (!row || row.item.type !== "assistant_message") return "";
                const { text, messageId } = row.item;
                return text || serverProjection?.messages.find(m =>
                  m.id === messageId && m.role === "assistant" && m.threadId === serverThreadId)?.text || "";
              }}
            />
          ) : null}`);
  write(file,text);
}
const fixture = path.join(vendor, "apps","web","test","fakeEnvironment.ts");
const fixtureText = readFileSync(fixture,"utf8");
if (!fixtureText.includes("readonly supervisedBot?: boolean;")) {
  const patched = replace(fixtureText, "export interface FakeThread {",
    "export interface FakeThread {\n  readonly supervisedBot?: boolean;");
  write(fixture,replace(patched,'    runtimeMode: "full-access",',
    '    runtimeMode: thread.supervisedBot ? "approval-required" : "full-access",'));
}
if (!existsSync(folder)) mkdirSync(folder);
checkedDirectory(folder);
const stamp=path.join(folder,".bot-source");
if (existsSync(stamp) && readFileSync(stamp,"utf8")!==head) throw Error("扩展版本不兼容。");
if (!existsSync(stamp) && readdirSync(folder).length) throw Error("拒绝接管其他模块。");
write(stamp,head);
function overlay(from,to) {
  checkedDirectory(to);
  for(const f of readdirSync(from,{withFileTypes:true})){
    const src=path.join(from,f.name), dst=path.join(to,f.name);
    if(f.isDirectory()){
      if(!existsSync(dst))mkdirSync(dst);
      overlay(src,dst);
    }else if(f.isFile() && /\.(?:ts|tsx|mts|svg|css)$/u.test(f.name)){
      write(dst,readFileSync(src,"utf8"));
    }else throw Error("未知模块资源。");
  }
}
overlay(path.join(here,"src"),folder);
const moduleText=filename=>readFileSync(path.join(root,"src",filename),"utf8");
const core=path.join(folder,"core");
checkedDirectory(core);
// The browser receives JSON parsed by the local vault and form strings only.
// JS Proxies do not cross that serialization boundary; Node keeps its native guard.
let memory = replace(moduleText("role-memory.mjs"),"import { types } from 'node:util'",
  "const byteLength = value => new TextEncoder().encode(value).byteLength");
memory = replace(memory," && !types.isProxy(value)","").replaceAll("Buffer.byteLength(","byteLength(");
if (/node:|\bBuffer\.|types\.isProxy/u.test(memory)) throw Error("记忆模块存在未适配的 Node 接口。");
write(path.join(core,"role-memory.mjs"),memory);
write(path.join(core,"knowledge.mjs"),moduleText("knowledge.mjs"));
write(path.join(core,"public-text.mjs"),moduleText("public-text.mjs"));
write(path.join(core,"archive-wire.mjs"),moduleText("archive-wire.mjs"));
if (head === current) {
  const { portCurrent } = await import("./port-current.mjs");
  portCurrent(vendor);
}
console.log("Bot 模块已接入 T3 Code 的工作区视图。");
