import { afterEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { Meeting } from "./Meeting";
import { discuss } from "./discussion";
import type { BotHost } from "./host";
import { forgetMeeting, journalKey, readMeetings } from "./meetingJournal";
import { namespace } from "./rooms";
import { loadVault } from "./storage";

vi.mock("./discussion",()=>({discuss:vi.fn()}));
const send=vi.mocked(discuss);
const cleanup=new Set<string>();
afterEach(()=>{
  for(const key of cleanup)localStorage.removeItem(key);
  cleanup.clear();send.mockReset();
});
function example(){
  const place={environmentId:"test",projectId:crypto.randomUUID(),root:"/meeting",
    project:"示例",mainThreadId:"unrelated-main"};
  const host:BotHost={ready:true,error:null,currentModel:null,defaultModel:{instanceId:"one",model:"base"},
    models:[{selection:{instanceId:"one",model:"base"},provider:"本机",label:"默认"},
      {selection:{instanceId:"two",model:"alt"},provider:"备选",label:"其他"}]};
  const vault=loadVault(place);
  vault.roles[0]!.soul="私人人设";
  vault.notes.lan=[{key:"记忆",text:"私人记忆",scope:"project",pinned:true}];
  const key=journalKey(place,vault.archiveId),receipt="bot:meeting:1:"+namespace(place);
  cleanup.add(receipt);cleanup.add(key);
  return {key,receipt,props:{place,host,vault,seed:"",onTask:vi.fn(),onClose:vi.fn()}};
}
function hold(){
  let finish!:(s:string)=>void;
  const result=new Promise<string>(resolve=>{finish=resolve});
  return {result,finish};
}
async function room(){
  const setup=example();
  const ui=await render(<Meeting {...setup.props}/>,{router:false,locale:false});
  const click=(name:string)=>userEvent.click(ui.getByRole("button",{name,exact:true}));
  const permission=()=>userEvent.click(ui.getByRole("checkbox",{name:/允许在 T3 监督模式下讨论/}));
  async function configure(){
    await userEvent.fill(ui.getByLabelText("议题"),"优化窄屏布局");
    await userEvent.fill(ui.getByLabelText("共享摘录"),"仅限本场的共享材料");
    await click("@橙子");await click("@北辰");
    await userEvent.selectOptions(ui.getByRole("combobox",{name:"讨论轮数"}),"1");
    await userEvent.selectOptions(ui.getByRole("combobox",{name:"调用上限"}),"4");
  }
  return {...setup,ui,click,permission,configure};
}

it("授权只覆盖本场，暂停可插话，跨实例按点名顺序讨论并自动汇总，切换布局保留手工摘录",async()=>{
  const first=hold();
  send.mockImplementationOnce(()=>first.result).mockImplementation(async r=>r.roleId==="bot"?"汇总完成":r.roleId+"建议");
  const session=await room(),{click,configure,permission,receipt,key,props}=session;
  await using ui=session.ui;
  await configure();
  await userEvent.selectOptions(ui.getByRole("combobox",{name:"阿泽的发言模型"}),"备选 · two / 其他");
  await click("核对发言");
  await expect.element(ui.getByRole("button",{name:"开始自动群聊"})).toBeDisabled();
  expect(send).not.toHaveBeenCalled();
  await permission();await click("开始自动群聊");
  await click("暂停");await click("点名成员");
  await userEvent.click(ui.getByRole("group",{name:"点名一位已授权成员"}).getByRole("button",{name:/阿泽/}));
  await userEvent.fill(ui.getByLabelText("发言内容"),"请考虑 360 像素宽度");
  await click("发送插话");
  first.finish("先确定最小宽度");
  await expect.element(ui.getByText("先确定最小宽度",{exact:true})).toBeVisible();
  expect(send).toHaveBeenCalledTimes(1);
  await click("继续");
  await expect.element(ui.getByText("汇总完成",{exact:true})).toBeVisible();
  const calls=send.mock.calls.map(c=>c[0]);
  expect(calls.map(c=>c.roleId)).toEqual(["bot","ze","lan","bot"]);
  expect(calls[1]!.model.instanceId).toBe("two");
  expect(calls[1]!.text).toContain("先确定最小宽度");
  expect(calls[1]!.text).toContain("请考虑 360 像素宽度");
  expect(calls[2]!.text).toContain("ze建议");
  expect(calls[3]!.text).toContain("lan建议");
  for(const r of calls){
    expect(r.text).not.toMatch(/私人记忆|私人人设|unrelated-main/);
    expect(r.readOnly).toBe(false);
  }
  await click("对照");await click("手动摘录 A");
  await userEvent.fill(ui.getByLabelText("方案 A 的纪要摘录"),"小屏使用单列");
  await click("群聊");await click("圆桌");await click("对照");
  await expect.element(ui.getByLabelText("方案 A 的纪要摘录")).toHaveValue("小屏使用单列");
  await click("选定方案 A");await click("查看纪要");
  await expect.element(ui.getByText(/小屏使用单列/).last()).toBeVisible();
  expect(props.onTask).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
  expect(localStorage.getItem(receipt)).not.toMatch(/布局|建议|材料/);
  expect(readMeetings(key)[0]?.data.choice).toContain("小屏使用单列");
});

it("独立首轮隐藏先返回的回答，历史只回填议题，重开仍需新授权",async()=>{
  const second=hold();
  send.mockResolvedValueOnce("首份未揭晓").mockImplementationOnce(()=>second.result).mockResolvedValueOnce("完整汇总");
  const session=await room(),{click,configure,permission,key}=session;
  await using ui=session.ui;
  await configure();await click("结构化讨论");
  await userEvent.click(ui.getByRole("checkbox",{name:"在本机保留本场记录"}));
  await click("核对发言");await permission();await click("开始自动群聊");
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(2));
  await click("对照");
  expect(ui.container.textContent).not.toContain("首份未揭晓");
  expect(send.mock.calls[1]![0].text).not.toContain("首份未揭晓");
  second.finish("第二份意见");
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls[2]![0].text).toContain("首份未揭晓");
  await vi.waitFor(()=>expect(readMeetings(key)[0]?.saved).toBe(true));
  await click("圆桌");
  expect(ui.container.querySelector(".t3bm-steps")?.textContent).not.toContain("交叉回应");
  expect(localStorage.getItem(key)).not.toMatch(/私人记忆|私人人设|unrelated-main|instanceId|modelSelection/);
  await click("新会议");await click("会议记录");
  await userEvent.click(ui.getByRole("button",{name:/优化窄屏布局/}));
  await click("仅用议题新建");
  await expect.element(ui.getByLabelText("议题")).toHaveValue("优化窄屏布局");
  await expect.element(ui.getByLabelText("共享摘录")).toHaveValue("");
  await expect.element(ui.getByRole("checkbox",{name:"在本机保留本场记录"})).not.toBeChecked();
  await click("核对发言");
  await expect.element(ui.getByRole("button",{name:"开始自动群聊"})).toBeDisabled();
  await click("返回编辑");await click("会议记录");
  await userEvent.click(ui.getByRole("button",{name:/优化窄屏布局/}));
  await click("删除本场记录");await click("确认删除");
  await expect.element(ui.getByText("本项目暂无会议记录")).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
  expect(localStorage.getItem(key)).toBeNull();
});

it("另一个窗口删除记录后，当前场次标记不能把原文重新写入",async()=>{
  send.mockResolvedValue("简要回复");
  const session=await room(),{click,configure,permission,key}=session;
  await using ui=session.ui;
  await configure();await userEvent.click(ui.getByRole("checkbox",{name:"在本机保留本场记录"}));
  await click("核对发言");await permission();await click("开始自动群聊");
  await vi.waitFor(()=>expect(readMeetings(key)[0]?.saved).toBe(true));
  await forgetMeeting(key,readMeetings(key)[0]!.data.id);
  await userEvent.click(ui.getByRole("button",{name:"标记到纪要"}).first());
  await expect.element(ui.getByText(/不会覆盖或重新保存/)).toBeVisible();
  expect(localStorage.getItem(key)).toBeNull();
});

it("停止回执不明确即终止派发，打开新会前仍须核实上次结果",async()=>{
  send.mockImplementation(async r=>new Promise((_,reject)=>{
    r.signal.addEventListener("abort",()=>reject(Object.assign(Error(),{code:"UNKNOWN"})),{once:true});
  }));
  const session=await room(),{click,configure,permission,receipt}=session;
  await using ui=session.ui;
  await configure();await click("核对发言");await permission();await click("开始自动群聊");
  await click("停止会议");
  await expect.element(ui.getByText(/仍有发言需要在 T3/)).toBeVisible();
  expect(JSON.parse(localStorage.getItem(receipt)!).check).toBe(1);
  await click("新会议");await configure();await click("核对发言");await permission();
  const start=ui.getByRole("button",{name:"开始自动群聊"});
  await expect.element(start).toBeDisabled();
  await userEvent.click(ui.getByRole("checkbox",{name:/已核对上次待定发言/}));
  await expect.element(start).toBeEnabled();
  expect(send).toHaveBeenCalledTimes(1);
});
