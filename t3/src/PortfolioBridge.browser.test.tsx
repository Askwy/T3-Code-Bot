import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { Board } from "./Board";
import { archiveKey, connect, disconnect } from "./archive";
import { archiveScope, seal, unseal } from "./core/archive-wire.mjs";
import { boardKey, loadBoard } from "./boardState";
import { joinPortfolio, leavePortfolio, portfolioProjects, syncBoard, forgetSource } from "./boardBridge";
import { loadVault } from "./storage";

const a={environmentId:"hub-test",projectId:"here",project:"播放",mainThreadId:"d",root:"C:\\Demo"};
const b={...a,projectId:"other",project:"字幕",root:"C:\\Other"};
const c={...a,environmentId:"other",project:"未授权"};
const secret="d5".repeat(32);
const pairing="43211."+secret;
async function service(){
  const fetch=window.fetch;
  const source=await archiveScope(b);
  let hold:(()=>Promise<void>)|null=null;
  let reject=false,offline=false;
  const calls:string[]=[];
  window.fetch=async(url,init)=>{
    if(!String(url).startsWith("http://127.0.0.1:43211/"))return fetch(url,init);
    const request=await unseal(secret,"request",init!.body as Uint8Array) as {
      requestId:string;binding:string;message:{op:string};
    };
    calls.push(request.message.op);
    if(request.binding===source){
      if(offline)throw Error("offline");
      if(hold)await hold();
    }
    const title=request.binding===source?"选中的字幕标题":"其他范围";
    const payload=reject&&request.binding===source?{error:"拒绝",code:"REJECTED"}:
      {storeId:"1".repeat(64),ledgerId:null,tasks:[{id:"q",title,detail:"不自动转交的资料",updated:123,state:"active"}],updated:Date.now()};
    return new Response(await seal(secret,"reply:"+request.requestId,payload));
  };
  return {calls,block:(f:()=>Promise<void>)=>{hold=f},deny:()=>{reject=true},stop:()=>{offline=true},
    close:()=>{window.fetch=fetch;[a,b,c].forEach(forgetSource)}};
}

it("W05 · 重连不继承选择，断线清空任务，迟到的读回不能恢复撤销的项目",async()=>{
  const api=await service();
  try{
    for(const place of [a,b,c])await syncBoard(place,pairing);
    joinPortfolio(a);joinPortfolio(c);
    expect(portfolioProjects(b)).toHaveLength(0);
    expect(portfolioProjects(a)).toHaveLength(1);
    joinPortfolio(b);
    expect(portfolioProjects(a)).toHaveLength(2);
    await syncBoard(b,pairing);
    expect(portfolioProjects(a)).toHaveLength(1);
    joinPortfolio(b);
    const gate=Promise.withResolvers<void>();
    api.block(()=>gate.promise);
    const pending=syncBoard(b);
    leavePortfolio(boardKey(b));
    gate.resolve();
    await pending;
    expect(portfolioProjects(a)).toHaveLength(1);
    joinPortfolio(b);
    api.deny();
    await expect(syncBoard(b)).rejects.toThrow();
    expect(portfolioProjects(a)).toHaveLength(1);
    await expect(syncBoard(b)).rejects.toThrow();
    expect(api.calls.every(op=>op==="board.read")).toBe(true);
  }finally{api.close()}
});

it("W05 · 点击加入和撤回立即更新，已迁移但未连接的角色不能用占位档案转交",async()=>{
  const api=await service();
  const marker=archiveKey(a);
  const before=localStorage.getItem(marker);
  try{
    connect(a,pairing,{...loadVault(a),archiveId:"x".repeat(64)});
    disconnect(a);
    for(const place of [a,b])await syncBoard(place,pairing);
    joinPortfolio(b);
    await using ui=await render(<Board place={a} vault={loadVault(a)} canConnect initial="tasks"
      onClose={vi.fn()} onOpen={vi.fn()} alerts={[]} draft={null}/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"项目总览"}));
    const title=ui.getByText("选中的字幕标题");
    await expect.element(title).not.toBeInTheDocument();
    await userEvent.click(ui.getByRole("button",{name:"加入项目总览"}));
    await expect.element(title).toBeVisible();
    await expect.element(ui.getByRole("button",{name:"转交草稿"})).not.toBeInTheDocument();
    await expect.element(ui.getByText(/请先连接并核实当前项目的角色档案/u)).toBeVisible();
    await userEvent.click(ui.getByRole("button",{name:"撤回当前项目"}));
    await expect.element(title).not.toBeInTheDocument();
  }finally{
    disconnect(a);
    if(before===null)localStorage.removeItem(marker);else localStorage.setItem(marker,before);
    api.close();
  }
});

it("W05 · 双方许可有效时只带标题和确认过的资料，不发送、不登记、不自动保存",async()=>{
  const api=await service();
  try{
    for(const place of [a,b]){await syncBoard(place,pairing);joinPortfolio(place)}
    await using ui=await render(<Board place={a} vault={loadVault(a)} canConnect initial="tasks"
      onClose={vi.fn()} onOpen={vi.fn()} alerts={[]} draft={null}/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"项目总览"}));
    const start=ui.getByRole("button",{name:"转交草稿"});
    await expect.element(start).toBeEnabled();
    await userEvent.click(start);
    await userEvent.selectOptions(ui.getByRole("combobox",{name:"接收项目的角色"}),"ze");
    await userEvent.fill(ui.getByLabelText("拟用模型"),"model-demo");
    const confirm=ui.getByRole("checkbox");
    await userEvent.click(confirm);
    await userEvent.fill(ui.getByLabelText("允许转交的资料"),"只采用蓝色");
    await expect.element(confirm).not.toBeChecked();
    await userEvent.click(confirm);
    await userEvent.click(ui.getByRole("button",{name:"复制为本机草案"}));
    await expect.element(ui.getByLabelText("任务标题")).toHaveValue("选中的字幕标题");
    const body=(ui.getByLabelText("任务说明").element() as HTMLTextAreaElement).value;
    expect(body).toContain("阿泽");
    expect(body).toContain("只采用蓝色");
    expect(body).not.toContain("不自动转交的资料");
    expect(loadBoard(boardKey(a)).drafts).toHaveLength(0);
    expect(loadBoard(boardKey(b)).drafts).toHaveLength(0);
    expect(api.calls.every(op=>op==="board.read")).toBe(true);
  }finally{api.close()}
});

it("W05 · 引入当前项目须重新选角色和确认，未确认时断线立即移除草稿",async()=>{
  const api=await service();
  try{
    for(const place of [a,b]){await syncBoard(place,pairing);joinPortfolio(place)}
    await using ui=await render(<Board place={a} vault={loadVault(a)} canConnect initial="tasks"
      onClose={vi.fn()} onOpen={vi.fn()} alerts={[]} draft={null}/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"项目总览"}));
    const button=ui.getByRole("button",{name:"转交草稿"});
    await expect.element(button).toBeEnabled();
    await userEvent.click(button);
    await expect.element(ui.getByLabelText("选中的标题")).toHaveValue("选中的字幕标题");
    await expect.element(ui.getByLabelText("允许转交的资料")).toHaveValue("");
    await expect.element(ui.getByRole("button",{name:"复制为本机草案"})).toBeDisabled();
    api.stop();
    await expect(syncBoard(b)).rejects.toThrow();
    await expect.element(ui.getByText("失联",{exact:true})).toBeVisible();
    expect(ui.container.textContent).not.toContain("选中的字幕标题");
    expect(portfolioProjects(a).find(p=>p.key===boardKey(b))?.snapshot.tasks).toEqual([]);
    expect(loadBoard(boardKey(a)).drafts).toHaveLength(0);
    expect(api.calls.every(op=>op==="board.read")).toBe(true);
  }finally{api.close()}
});
