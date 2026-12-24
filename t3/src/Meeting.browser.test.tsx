import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { Meeting } from "./Meeting";
import { discuss } from "./discussion";
import type { BotHost } from "./host";
import { namespace } from "./rooms";
import { loadVault } from "./storage";

vi.mock("./discussion",()=>({discuss:vi.fn()}));
const send=vi.mocked(discuss);
function example(){
  send.mockReset();
  const place={environmentId:"meet-test",projectId:crypto.randomUUID(),root:"/fixture",
    project:"演示项目",mainThreadId:"main"};
  const host:BotHost={ready:true,error:null,defaultModel:{instanceId:"local",model:"base"},currentModel:null,
    models:[{selection:{instanceId:"local",model:"base"},label:"常用",provider:"本机"},
      {selection:{instanceId:"external",model:"other"},label:"备用",provider:"其他"}]};
  const vault=loadVault(place);
  vault.roles[0]!.soul="私人角色定义";
  vault.notes.lan=[{key:"记忆",text:"不应共享的私人资料",scope:"project",pinned:true}];
  return {place,host,vault,seed:"只分享这一句。",onTask:vi.fn(),onClose:vi.fn()};
}

it("点名仅发送给点击的对象。未确认监督模式时保持草案，不附加历史或私人记忆",async()=>{
  const props=example();
  const key="bot:meeting:1:"+namespace(props.place);
  send.mockResolvedValue("已确认的回复");
  try{
    await using ui=await render(<Meeting {...props} directOnly/>,{router:false,locale:false});
    await expect.element(ui.getByRole("button",{name:"独立评审"})).not.toBeInTheDocument();
    await userEvent.fill(ui.getByLabelText("议题"),"普通文字 @阿泽 @北辰");
    const preview=ui.getByRole("button",{name:"核对发言"});
    await expect.element(preview).toBeDisabled();
    await userEvent.click(ui.getByRole("button",{name:"@小岚"}));
    await userEvent.selectOptions(ui.getByRole("combobox",{name:"小岚的发言模型"}),"其他 · external / 备用");
    await userEvent.click(preview);
    const confirm=ui.getByRole("button",{name:"发送给 小岚"});
    await expect.element(confirm).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
    await userEvent.click(ui.getByRole("checkbox",{name:/允许在 T3 监督模式下讨论/}));
    await userEvent.click(confirm);
    await expect.element(ui.getByText("已确认的回复",{exact:true})).toBeVisible();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({roleId:"lan",readOnly:false,expectedRevision:props.vault.revision,
      model:{instanceId:"external",model:"other"}});
    const payload=send.mock.calls[0]![0].text;
    expect(payload).toContain("只分享这一句。");
    expect(payload).not.toContain(props.vault.roles.find(r=>r.id==="lan")!.soul);
    expect(payload).not.toContain("不应共享的私人资料");
    expect(localStorage.getItem(key)).not.toMatch(/只分享这一句|已确认的回复/);
    await userEvent.click(ui.getByRole("button",{name:"加入草案"}));
    await userEvent.click(ui.getByRole("button",{name:"转为任务草案"}));
    expect(props.onTask).toHaveBeenCalledTimes(1);
    expect(props.onTask.mock.calls[0]?.[0].detail).toContain("已确认的回复");
    expect(send).toHaveBeenCalledTimes(1);
  }finally{localStorage.removeItem(key)}
});

it("独立评审结果由用户逐项选择，汇总需要再次确认，修改摘录后取消勾选",async()=>{
  const props=example();
  const key="bot:meeting:1:"+namespace(props.place);
  send.mockImplementation(async request=>request.roleId==="lan"?"先展示设计":request.roleId==="ze"?"只作内部验证":"管家汇总完毕");
  try{
    await using ui=await render(<Meeting {...props}/>,{router:false,locale:false});
    await userEvent.click(ui.getByRole("button",{name:"独立评审"}));
    await userEvent.fill(ui.getByLabelText("议题"),"评估预览");
    for(const name of ["@小岚","@阿泽"])await userEvent.click(ui.getByRole("button",{name}));
    await userEvent.click(ui.getByRole("checkbox",{name:/增加项目管家汇总/}));
    await userEvent.click(ui.getByRole("button",{name:"核对发言"}));
    const agree=ui.getByRole("checkbox",{name:/允许在 T3 监督模式下讨论/});
    await userEvent.click(agree);
    await userEvent.click(ui.getByRole("button",{name:"发送独立评审"}));
    await expect.element(ui.getByText("先展示设计",{exact:true})).toBeVisible();
    expect(send).toHaveBeenCalledTimes(2);
    const chair=ui.getByRole("button",{name:"发送汇总"});
    await expect.element(chair).toBeDisabled();
    await userEvent.click(ui.getByRole("button",{name:"加入汇总材料"}).first());
    await userEvent.click(agree);
    await expect.element(chair).toBeEnabled();
    await userEvent.fill(ui.getByLabelText("汇总材料"),"删改后提供的材料");
    await expect.element(chair).toBeDisabled();
    await userEvent.click(agree);
    await userEvent.click(chair);
    await expect.element(ui.getByText("管家汇总完毕",{exact:true})).toBeVisible();
    const third=send.mock.calls[2]![0];
    expect(third.roleId).toBe("bot");
    expect(third.text).toContain("删改后提供的材料");
    expect(third.text).not.toMatch(/先展示设计|只作内部验证/);
  }finally{localStorage.removeItem(key)}
});
