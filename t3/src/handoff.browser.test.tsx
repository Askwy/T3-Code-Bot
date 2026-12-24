import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { HandoffDialog } from "./HandoffDialog";
import { selectedExcerpt } from "./handoff";
import type { BotHost, BotSend } from "./host";
import { RoleChat } from "./RoleChat";
import { readDraft, writeDraft } from "./recovery";
import { confirmSend, editRoom, getSession, readBook, roomKey, writeBook } from "./rooms";
import { loadVault } from "./storage";

const dispatch=vi.hoisted(()=>vi.fn(async (input:BotSend)=>{
  input.onReserve("demo-thread","demo-message","demo");
  throw Error("未收到回执");
}));
vi.mock("./host",()=>({
  useBotThread:({threadId}:{threadId:string|null})=>({messages:[],busy:false,pending:false,error:null,loading:false,
    currentModel:threadId?{instanceId:"demo",model:"test"}:null,confirmedMessageId:null,send:dispatch}),
}));
vi.mock("../components/ChatMarkdown",()=>({default:()=>null}));

const host:BotHost={
  ready:true,error:null,currentModel:null,defaultModel:{instanceId:"demo",model:"test"},
  models:[{selection:{instanceId:"demo",model:"test"},provider:"Demo",label:"Test"}]
};
function setup(){
  const place={environmentId:"handoff-ui",projectId:crypto.randomUUID(),root:"/fixture",
    mainThreadId:"main",project:"播放器"};
  const roles=loadVault(place).roles;
  const person=roles.find(r=>r.id==="lan")!;
  return { place,person,roles,host,source:{role:person.id,thread:"origin",message:"m"},
    reply:"未选中的内容不应发送。选中这一句。",excerpt:"选中这一句。",
    onTask:vi.fn(),onShare:vi.fn(),onNotice:vi.fn(),onOpenRole:vi.fn(),
    check:vi.fn(),onClose:vi.fn() };
}

it("C01 · 选区严格限定到触发按钮所在的回复",()=>{
  const first=document.createElement("span"),second=document.createElement("span");
  first.textContent="第一个角色";second.textContent="第二个角色";
  document.body.append(first,second);
  const selection=window.getSelection()!;
  try{
    selection.selectAllChildren(first);
    expect(selectedExcerpt(first,selection)).toBe("第一个角色");
    expect(selectedExcerpt(second,selection)).toBe("");
    const range=document.createRange();
    range.setStartBefore(first);range.setEndAfter(second);
    selection.removeAllRanges();selection.addRange(range);
    expect(selectedExcerpt(first,selection)).toBe("");
    expect(selectedExcerpt(second,selection)).toBe("");
  }finally{selection.removeAllRanges();first.remove();second.remove()}
});

it("C01/C03 · 取消不改变原稿，逐个接收人编辑，确认仅创建独立草稿",async()=>{
  const props=setup();
  const key=roomKey(props.place,"ze"),other=roomKey(props.place,"chen");
  const old=key+":first:draft";
  writeDraft(old,readDraft(old),"旧文字","demo");
  try {
    await using ui=await render(<HandoffDialog {...props} initial="transfer"/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"阿泽",exact:true}));
    await userEvent.click(ui.getByRole("button",{name:"取消",exact:true}));
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onTask).not.toHaveBeenCalled();
    expect(props.onShare).not.toHaveBeenCalled();
    expect(props.onOpenRole).not.toHaveBeenCalled();
    expect(readDraft(old).text).toBe("旧文字");
    expect(localStorage.getItem(key)).toBeNull();
    await ui.rerender(<HandoffDialog {...props} key="retry" initial="transfer"/>);
    await userEvent.click(ui.getByRole("button",{name:"阿泽",exact:true}));
    await userEvent.click(ui.getByRole("button",{name:"北辰",exact:true}));
    const ze=ui.getByRole("region",{name:"给阿泽的交接"});
    const chen=ui.getByRole("region",{name:"给北辰的交接"});
    await expect.element(ze.getByLabelText("交接摘录")).toHaveValue(props.excerpt);
    await userEvent.fill(ze.getByLabelText("交接摘录"),"只给阿泽");
    await userEvent.fill(chen.getByLabelText("交接摘录"),"只给北辰");
    await userEvent.click(ui.getByRole("button",{name:"放入 2 份草稿"}));
    await vi.waitFor(()=>expect(props.onOpenRole).toHaveBeenCalledWith("ze"));
    for(const [base,text] of [[key,"只给阿泽"],[other,"只给北辰"]] as const){
      expect(readDraft(base+":"+getSession(base+":current")+":draft").text).toBe("摘录 · "+text);
      expect(readBook(base).rooms[0]).toMatchObject({memory:false,thread:null});
    }
    expect(readDraft(old).text).toBe("旧文字");
    expect(props.onTask).not.toHaveBeenCalled();
    expect(props.onShare).not.toHaveBeenCalled();
  }finally{
    for(const name of [key,other])localStorage.removeItem(name);
    for(const name of Object.keys(sessionStorage))if(name.startsWith(key)||name.startsWith(other))sessionStorage.removeItem(name);
  }
});

it("C02/C06 · 任务与会议分别进入预览，不带整条回复或旧聊天",async()=>{
  const props=setup();
  await using ui=await render(<HandoffDialog {...props} initial="menu"/>,{router:false,locale:false});
  await userEvent.click(ui.getByRole("button",{name:/创建任务/u}));
  await userEvent.fill(ui.getByLabelText("任务标题"),"验证字幕预览");
  await userEvent.click(ui.getByRole("button",{name:"预览任务草案"}));
  await vi.waitFor(()=>expect(props.onTask).toHaveBeenCalledOnce());
  expect(props.onTask).toHaveBeenCalledWith({
    id:expect.stringMatching(/^[a-f0-9]{32}$/u),source:expect.stringContaining("小岚"),
    title:"验证字幕预览",detail:"摘录 · 选中这一句。",
  });
  expect(props.onShare).not.toHaveBeenCalled();
  await ui.rerender(<HandoffDialog {...props} key="meeting" initial="menu"/>);
  await userEvent.click(ui.getByRole("button",{name:/分享到会议室/u}));
  await userEvent.fill(ui.getByLabelText("交接摘录"),"@小岚 仅作为摘录");
  await userEvent.click(ui.getByRole("button",{name:"放入会议草稿"}));
  expect(props.onShare).toHaveBeenCalledWith("@小岚 仅作为摘录");
  expect(props.onOpenRole).not.toHaveBeenCalled();
});

it("同屏接收人已打开原交接，清空后重复交接须确认，确认后不重挂载也能看到正文",async()=>{
  const props=setup();
  const key=roomKey(props.place,"ze");
  const person=props.roles.find(role=>role.id==="ze")!;
  const renderPair=(dialog?:string)=><>
    <RoleChat {...props} person={person} revision={loadVault(props.place).revision} focus={true}
      onFocus={()=>{}} onChoose={()=>{}} quote={()=>""} onMemory={()=>{}} onNative={()=>{}} notes={[]}/>
    {dialog&&<HandoffDialog key={dialog} {...props} initial="transfer"/>}
  </>;
  dispatch.mockClear();
  try {
    await using ui=await render(renderPair("first"),{router:false,locale:false});
    const submit=async()=>{
      await userEvent.click(ui.getByRole("button",{name:"阿泽",exact:true}));
      await userEvent.click(ui.getByRole("button",{name:"放入草稿",exact:true}));
    };
    const field=ui.getByTestId("t3b-draft-ze");
    await submit();
    await vi.waitFor(()=>expect(props.onOpenRole).toHaveBeenCalledOnce());
    await ui.rerender(renderPair());
    await expect.element(field).toHaveValue("摘录 · 选中这一句。");
    const original=field.element();
    await userEvent.click(ui.getByRole("button",{name:"清空本对话草稿"}));
    await ui.rerender(renderPair("again"));
    await submit();
    const restore=ui.getByRole("button",{name:"确认恢复空草稿"});
    await expect.element(restore).toBeVisible();
    expect(readDraft(key+":"+getSession(key+":current")+":draft").text).toBe("");
    await userEvent.click(ui.getByRole("button",{name:"取消",exact:true}));
    await ui.rerender(renderPair());
    await expect.element(field).toHaveValue("");
    await ui.rerender(renderPair("approve"));
    await submit();
    await userEvent.click(restore);
    await vi.waitFor(()=>expect(props.onOpenRole).toHaveBeenCalledTimes(2));
    await ui.rerender(renderPair());
    await expect.element(field).toHaveValue("摘录 · 选中这一句。");
    expect(field.element()===original).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  }finally{
    localStorage.removeItem(key);
    for(const name of Object.keys(sessionStorage))if(name.startsWith(key))sessionStorage.removeItem(name);
  }
});

it("C02/C03 · 接收人确认后只发送审阅的正文，丢回执重开仍锁定原操作",async()=>{
  const props=setup();
  const key=roomKey(props.place,"ze");
  const recipient=props.roles.find(r=>r.id==="ze")!;
  dispatch.mockClear();
  try {
    await using ui=await render(<HandoffDialog {...props} initial="transfer"/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"阿泽",exact:true}));
    await userEvent.click(ui.getByRole("button",{name:"放入草稿",exact:true}));
    await vi.waitFor(()=>expect(props.onOpenRole).toHaveBeenCalledWith("ze"));
    expect(dispatch).not.toHaveBeenCalled();
    const chat=(id:string)=><RoleChat {...props} key={id} person={recipient}
      revision={loadVault(props.place).revision} focus={true} onFocus={()=>{}} onChoose={()=>{}}
      quote={()=>"主对话私人记录"} onMemory={()=>{}} onNative={()=>{}}
      notes={[{scope:"shared",key:"偏好",text:"私人资料",pinned:true}]}/>;
    await ui.rerender(chat("before"));
    const send=ui.getByTestId("t3b-send-ze");
    await expect.element(ui.getByTestId("t3b-draft-ze")).toHaveValue("摘录 · 选中这一句。");
    await userEvent.click(send);
    await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledOnce());
    expect(dispatch.mock.calls[0]![0].text).toBe("摘录 · 选中这一句。");
    expect(readBook(key).rooms[0]).toMatchObject({thread:"demo-thread",
      pendingSend:{messageId:"demo-message"},handoff:{messageId:"demo-message"}});
    await ui.rerender(chat("after"));
    await expect.element(send).toBeDisabled();
    await userEvent.click(ui.getByRole("button",{name:"重新核对"}));
    await expect.element(send).toBeDisabled();
    expect(dispatch).toHaveBeenCalledOnce();
    // A different window reconciles the first send. This window still has its
    // own independent sessionStorage copy when the user reopens the panel.
    const pending=readBook(key);
    const room=pending.rooms[0]!;
    writeBook(key,pending,editRoom(pending,confirmSend(room,room.pendingSend!.operationId,"demo-message")));
    await ui.rerender(chat("duplicate"));
    await expect.element(ui.getByText(/这份交接已经发送/u)).toBeVisible();
    await expect.element(send).toBeDisabled();
    await expect.element(ui.getByTestId("t3b-draft-ze")).toHaveValue("摘录 · 选中这一句。");
    await userEvent.click(ui.getByRole("button",{name:"清空本对话草稿"}));
    await userEvent.fill(ui.getByTestId("t3b-draft-ze"),"我自己新写的追问");
    await ui.rerender(chat("follow-up"));
    await expect.element(send).toBeEnabled();
    await expect.element(ui.getByTestId("t3b-draft-ze")).toHaveValue("我自己新写的追问");
    expect(dispatch).toHaveBeenCalledOnce();
  }finally{
    localStorage.removeItem(key);
    for(const name of Object.keys(sessionStorage))if(name.startsWith(key))sessionStorage.removeItem(name);
  }
});
