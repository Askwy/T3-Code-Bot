import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { archiveScope, seal, unseal } from "./core/archive-wire.mjs";
import { ArchiveDialog, bindingFor } from "./ArchiveDialog";
import { archiveKey, beginMigration, checkStore, commitArchive, connection, disconnect, frozen, linked, refreshArchive, verifyArchive } from "./archive";
import { editNote, erasureStorageKey, loadVault, saveKnowledge, vaultStorageKey, type Vault } from "./storage";

const scope = {environmentId:"test-environment", projectId:"demo-01", root:"C:\\play"};
const secret = "d7".repeat(32);
const code = "42122."+secret;

it("迁移回执丢失时冻结旧档案，不允许从其他项目修改或重连到旧库",async()=>{
  const a={...scope,environmentId:"migration-guard"};
  const b={...a,projectId:"b",root:"C:\\editor"};
  try{
    const legacy=loadVault(a);
    const remote={...legacy,archiveId:"primary"};
    beginMigration(a,remote);
    expect(frozen(b)).toBe(true);
    expect(linked(a)).toBe(false);
    await expect(verifyArchive(a,legacy.revision)).rejects.toThrow(/未连接/u);
    expect(()=>editNote(b,"lan",{op:"remember",key:"布局",text:"共享",scope:"shared"},loadVault(b).revision)).toThrow(/备份/u);
    expect(()=>checkStore(a,{...remote,archiveId:"another"})).toThrow(/另一份/u);
  }finally{localStorage.removeItem(archiveKey(a))}
});

it("档案连接先预览、明确合并，跨端更正时拦截旧发送，断线时保留资料且不回退写入",async()=>{
  const key=archiveKey(scope);
  localStorage.removeItem(key);
  localStorage.removeItem(vaultStorageKey(scope));
  const local=editNote(scope,"lan",{op:"remember",key:"字幕",text:"中文在上",scope:"project"},loadVault(scope).revision);
  const original=localStorage.getItem(vaultStorageKey(scope));
  let remote: Vault={archiveId:"demo",roles:[],notes:{},revision:"empty"};
  const originals=window.fetch;
  let available=true;
  const calls:string[]=[];
  const binding=await archiveScope(scope);
  window.fetch=async (url,init)=>{
    if(!String(url).startsWith("http://127.0.0.1:42122/"))return originals(url,init);
    if(!available)throw Error("private transport failure");
    const request=await unseal(secret,"request",init!.body as Uint8Array) as {
      requestId:string;binding:string;message:{op:string;data?:Vault;expectedRevision?:string}
    };
    expect(request.binding).toBe(binding);
    const {op,data,expectedRevision}=request.message;
    calls.push(op);
    if(op==="merge"){
      expect(data).toEqual(local);
      expect(expectedRevision).toBe("empty");
      remote={...data!,archiveId:"demo",revision:"first"};
    }
    const value=op==="preview"?{revision:"empty",added:7,same:0,skipped:0,conflicts:[]}:remote;
    return new Response(await seal(secret,"reply:"+request.requestId,value));
  };
  try{
    const ready=vi.fn();
    await using ui=await render(<ArchiveDialog scope={scope} onClose={()=>{}} onReady={ready}/>,
      {router:false,locale:false});
    expect(bindingFor(scope)).toMatch(/^[A-Za-z0-9_-]+$/);
    await userEvent.fill(ui.getByLabelText("本机连接码"),code);
    await userEvent.click(ui.getByRole("button",{name:"连接并预览迁移"}));
    const merge=ui.getByRole("button",{name:"备份并合并"});
    await expect.element(merge).toBeVisible();
    expect(calls).toEqual(["read","preview"]);
    expect(linked(scope)).toBe(false);
    await userEvent.click(merge);
    await vi.waitFor(()=>expect(ready).toHaveBeenCalledTimes(1));
    expect(loadVault(scope).revision).toBe("first");
    expect(localStorage.getItem(key)).not.toContain(secret);
    remote={...remote,revision:"second",notes:{...remote.notes,lan:[]}};
    await expect(verifyArchive(scope,"first")).rejects.toThrow(/更新/u);
    expect((await refreshArchive(scope)).notes.lan).toEqual([]);
    available=false;
    await expect(verifyArchive(scope,"second")).rejects.toThrow(/未连接/u);
    expect(connection(scope)?.cache.revision).toBe("second");
    disconnect(scope);
    const write=vi.fn(()=>local);
    await expect(commitArchive(scope,"second",{},write)).rejects.toThrow(/未连接/u);
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem(vaultStorageKey(scope))).toBe(original);
  }finally{
    window.fetch=originals;
    disconnect(scope);localStorage.removeItem(key);localStorage.removeItem(vaultStorageKey(scope));
  }
});

it("迁移时单独核对本机遗忘标记，不允许绕过或无确认地删除现有记录", async () => {
  const place = { ...scope, environmentId: "archive-erasure" };
  const original = window.fetch;
  const key = vaultStorageKey(place);
  const marker = erasureStorageKey(place);
  const remote: Vault = { ...loadVault(place), archiveId: "migration", revision: "remote" };
  const created = editNote(place, "lan", { op: "remember", key: "字号", text: "已删除的正文", scope: "project" },
    loadVault(place).revision);
  const removed = await saveKnowledge(place, "lan", { op: "forget", key: "字号", scope: "project" }, created.revision);
  const ready = vi.fn();
  const calls: string[] = [];
  try {
    window.fetch = async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:42122/")) return original(url, init);
      const { requestId, message } = await unseal(secret, "request", init!.body as Uint8Array) as {
        requestId: string; message: { op: string; data?: Vault; choices?: object; confirmErasures?: boolean };
      };
      calls.push(message.op);
      if (message.data) {
        expect(message.data.erasures).toEqual(removed.erasures);
        expect(JSON.stringify(message.data)).not.toContain("已删除的正文");
      }
      if (message.op === "merge") {
        expect(message.confirmErasures).toBe(true);
        expect(message.choices).toEqual({ first: "incoming" });
      }
      const reply = message.op === "preview" ? { revision: "remote", added: 0, same: 6, skipped: 0,
        ...(message.choices ? { fallbacks: [{ role: "小岚", key: "字号", text: "全局字号", masked: false, projectRules: 1 }] } : {}),
        conflicts: message.choices ? [] : [
        { index: "first", kind: "erasure", layer: "project", role: "小岚",
          before: { key: "字号", text: "统一档案中有同名记录" }, after: { key: "字号", text: "此客户端已永久遗忘" } },
      ] } : remote;
      return new Response(await seal(secret, "reply:" + requestId, reply));
    };
    await using ui = await render(<ArchiveDialog scope={place} onClose={() => {}} onReady={ready}/>,
      { router: false, locale: false });
    await userEvent.fill(ui.getByLabelText("本机连接码"), code);
    await userEvent.click(ui.getByRole("button", { name: "连接并预览迁移" }));
    const confirm = ui.getByRole("checkbox", { name: /已核对 1 条永久遗忘标记/u });
    const submit = ui.getByRole("button", { name: "备份并合并" });
    await expect.element(confirm).toBeDisabled();
    await expect.element(ui.getByRole("button", { name: "仅使用已有档案" })).not.toBeInTheDocument();
    await userEvent.selectOptions(ui.getByLabelText("小岚的冲突处理"), "incoming");
    await expect.element(submit).toBeDisabled();
    await userEvent.click(confirm);
    await userEvent.selectOptions(ui.getByLabelText("小岚的冲突处理"), "keep");
    await expect.element(submit).toBeDisabled();
    await userEvent.selectOptions(ui.getByLabelText("小岚的冲突处理"), "incoming");
    await userEvent.click(confirm);
    await userEvent.click(submit);
    await expect.element(ui.getByText(/全局字号.*项目规则优先/u)).toBeVisible();
    expect(frozen(place)).toBe(false);
    await expect.element(submit).toBeDisabled();
    expect(calls).toEqual(["read", "preview", "preview"]);
    await userEvent.click(confirm);
    await userEvent.click(submit);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(["read", "preview", "preview", "preview", "merge"]);
  } finally {
    window.fetch = original;
    disconnect(place);
    for (const k of [archiveKey(place), key, marker]) localStorage.removeItem(k);
  }
});
