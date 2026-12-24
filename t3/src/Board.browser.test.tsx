import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { archiveScope, seal, unseal } from "./core/archive-wire.mjs";
import { Board, useBoardInbox, type NativeAlert } from "./Board";
import { boardKey, loadBoard, type BoardTask, type TaskDraft } from "./boardState";
import { forgetSource, registerDraft, syncBoard } from "./boardBridge";
import { loadVault } from "./storage";

const place={environmentId:"board-demo",projectId:"t3board-project",root:"C:\\Demo",mainThreadId:"main",project:"播放器"};
const key=boardKey(place);
const draft={id:"b".repeat(32),title:"字幕跟随预览",detail:"播放页拖动即时预览",source:"小岚"};
const base={place,canConnect:true,alerts:[],onClose:vi.fn(),onOpen:vi.fn()};
const approval:NativeAlert={id:"approval-1",title:"需要确认",detail:"审核本次变更",kind:"approval",updated:123};
function Inbox(){
  const alerts=[approval,approval];
  const count=useBoardInbox(place,alerts,true);
  return <><output data-testid="badge">{count}</output>
    <Board {...base} alerts={alerts} vault={loadVault(place)} initial="inbox" draft={null}/></>;
}

it("C06 · 未连接任务库时只能保存项目内草案，取消与查看不登记",async()=>{
  localStorage.removeItem(key);
  try{
    await using ui=await render(<Board {...base} vault={loadVault(place)} initial="tasks" draft={draft}/>,
      {router:false,locale:false});
    await expect.element(ui.getByText("未连接任务记录")).toBeVisible();
    await userEvent.click(ui.getByRole("button",{name:"取消",exact:true}));
    expect(localStorage.getItem(key)).toBeNull();
    await userEvent.click(ui.getByRole("button",{name:"新建草案"}));
    await userEvent.fill(ui.getByLabelText("任务标题"),"本地排版验证");
    await userEvent.click(ui.getByRole("button",{name:"保存本机草案"}));
    await vi.waitFor(()=>expect(loadBoard(key).drafts[0]?.title).toBe("本地排版验证"));
    expect(loadBoard(boardKey({...place,projectId:"another"})).drafts.length).toBe(0);
    expect(loadBoard(key).receipts).toEqual([]);
    expect(base.onOpen).not.toHaveBeenCalled();
  }finally{localStorage.removeItem(key)}
});

it("C07 · 重复审批只显示一个未读角标，已读不处理审批，点击后才导航",async()=>{
  localStorage.removeItem(key);
  base.onOpen.mockClear();
  try{
    await using ui=await render(<Inbox/>,{router:false,locale:false});
    await expect.element(ui.getByTestId("badge")).toHaveTextContent("1");
    await userEvent.click(ui.getByRole("button",{name:"标为已读",exact:true}));
    await expect.element(ui.getByTestId("badge")).toHaveTextContent("0");
    await expect.element(ui.getByText("审核本次变更")).toBeVisible();
    expect(base.onOpen).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).not.toContain(approval.detail);
    await userEvent.click(ui.getByRole("button",{name:"在 T3 打开"}));
    expect(base.onOpen).toHaveBeenCalledExactlyOnceWith(approval.id);
  }finally{localStorage.removeItem(key);base.onOpen.mockClear()}
});

it("C02/C04/C06 · 登记丢回执后不自动重试，手动核对沿用原编号，失联保留最后同步",async()=>{
  const binding=await archiveScope(place);
  const secret="d4".repeat(32);
  const original=window.fetch;
  const calls:TaskDraft[]=[];
  const first="1".repeat(64);
  let storeId=first;
  let ledgerId="3".repeat(64);
  let rejected=false;
  let available=true;
  const tasks:BoardTask[]=[{id:"q",title:"调整排版",state:"completed",updated:12,
    artifact:"B",attempts:[{id:"a",state:"succeeded"}],acceptance:"pending",
    evidence:["旧版本，不适用于当前成果 · 工具验证 · 未通过"]}];
  localStorage.removeItem(key);
  window.fetch=async(url,init)=>{
    if(!String(url).startsWith("http://127.0.0.1:42124/"))return original(url,init);
    if(!available)throw Error("offline");
    const request=await unseal(secret,"request",init!.body as Uint8Array) as {
      requestId:string;binding:string;message:{op:string;draft:TaskDraft;storeId:string;ledgerId:string|null;retry?:boolean};
    };
    expect(request.binding).toBe(binding);
    const save=request.message.op==="board.register";
    if(save){
      expect(request.message.storeId).toBe(storeId);
      expect(request.message.ledgerId).toBe(ledgerId);
      expect(!!request.message.retry).toBe(calls.length>0);
      if(rejected)return new Response(await seal(secret,"reply:"+request.requestId,{error:"登记被拒绝",code:"REJECTED"}));
      calls.push(request.message.draft);
      if(calls.length===1){
        tasks.push({...draft,id:"saved-1",state:"registered",updated:13});
        throw Error("receipt lost");
      }
    }
    return new Response(await seal(secret,"reply:"+request.requestId,save?{id:"saved-1",storeId,ledgerId}:{storeId,ledgerId,tasks,updated:14}));
  };
  try{
    await syncBoard(place,"42124."+secret);
    rejected=true;
    await expect(registerDraft(place,draft,null)).rejects.toThrow(/拒绝/u);
    const refused=loadBoard(key).drafts[0]!;
    expect(refused.pending).toBe(false);
    const {writeBoard}=await import("./boardState");
    await writeBoard(key,{op:"drop",id:draft.id,expected:refused.revision});
    rejected=false;
    const race=await Promise.allSettled([registerDraft(place,draft,null),registerDraft(place,draft,null)]);
    expect(race.every(r=>r.status==="rejected")).toBe(true);
    const pending=loadBoard(key).drafts[0]!;
    expect(pending.pending).toBe(true);
    expect(pending.storeId).toBe(first);
    storeId="2".repeat(64);
    await syncBoard(place,"42124."+secret);
    await expect(registerDraft(place,pending,pending.revision,true)).rejects.toThrow(/另一份任务库/u);
    storeId=first;
    ledgerId="4".repeat(64);
    await syncBoard(place,"42124."+secret);
    await expect(registerDraft(place,pending,pending.revision,true)).rejects.toThrow(/另一份任务库/u);
    ledgerId="3".repeat(64);
    await syncBoard(place,"42124."+secret);
    rejected=true;
    await expect(registerDraft(place,pending,pending.revision,true)).rejects.toThrow(/核对/u);
    expect(loadBoard(key).drafts[0]?.pending).toBe(true);
    rejected=false;
    await syncBoard(place);
    expect(calls).toEqual([draft]);
    await registerDraft(place,pending,pending.revision,true);
    expect(calls).toEqual([draft,draft]);
    expect(loadBoard(key).receipts).toEqual([{id:draft.id,task:"saved-1",storeId,ledgerId}]);
    await expect(registerDraft(place,draft,null)).rejects.toThrow(/登记/u);
    expect(calls.length).toBe(2);
    expect(localStorage.getItem(key)).not.toContain(secret);
    await using ui=await render(<Board {...base} vault={loadVault(place)} initial="tasks" draft={null}/>,
      {router:false,locale:false});
    await userEvent.click(ui.getByText("调整排版"));
    await expect.element(ui.getByText("待检查",{exact:true})).toBeVisible();
    await expect.element(ui.getByText("已核验",{exact:true})).not.toBeInTheDocument();
    available=false;
    await userEvent.click(ui.getByRole("button",{name:"刷新任务"}));
    await expect.element(ui.getByText("连接中断 · 仅显示上次记录")).toBeVisible();
    await expect.element(ui.getByText(/上次同步/u)).toBeVisible();
    expect(calls.length).toBe(2);
  }finally{
    window.fetch=original;forgetSource(place);localStorage.removeItem(key);
  }
});
