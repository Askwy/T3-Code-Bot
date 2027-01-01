import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { Portfolio } from "./ProjectPortfolio";
import type { PortfolioProject } from "./portfolio";
import "./workspace.css";
import "./board.css";

function setup() {
  const now=Date.now();
  const current:PortfolioProject={key:"here",name:"当前项目",offline:false,loading:false,
    snapshot:{updated:now,storeId:"1".repeat(64),ledgerId:null,
      tasks:[{id:"same",title:"当前任务",updated:1,state:"active"}]}};
  const source:PortfolioProject={...current,key:"private-source-key",name:"配音项目",
    snapshot:{...current.snapshot,tasks:[{id:"same",title:"字幕交付",state:"completed",updated:now,
      artifact:"V2",acceptance:"verified",evidence:["字幕验收依据"]}]}};
  const lost:PortfolioProject={...current,key:"lost",name:"音乐项目",offline:true,
    snapshot:{...current.snapshot,tasks:[{id:"same",title:"离线旧标题",state:"waiting",decisionId:"d",
      blocker:"离线旧问题",updated:now}]}};
  const actions={onDraft:vi.fn(),onRefresh:vi.fn(),onRemove:vi.fn()};
  const view=(projects:PortfolioProject[])=><div className="t3b">
    <div className="t3board" style={{width:320,height:480}}>
      <Portfolio {...actions} currentKey={current.key} projects={projects}/>
    </div>
  </div>;
  return {current,source,lost,actions,view};
}

it("W05 · 窄窗下离线不展示任务，撤权立即清除已展开的日报和依据",async()=>{
  const {current,source,lost,actions,view}=setup();
  await using ui=await render(view([current,source,lost]),{router:false,locale:false});
  const panel=ui.getByRole("region",{name:"跨项目总览"});
  expect(panel.element().innerHTML).not.toMatch(/private-source-key|离线旧标题|离线旧问题/u);
  expect(panel.element().scrollWidth).toBeLessThanOrEqual(panel.element().clientWidth+1);
  await expect.element(ui.getByText("失联",{exact:true})).toBeVisible();
  await userEvent.click(ui.getByRole("button",{name:"刷新 音乐项目"}));
  expect(actions.onRefresh).toHaveBeenCalledExactlyOnceWith(lost.key);
  await userEvent.click(ui.getByRole("button",{name:"生成日报"}));
  await userEvent.click(ui.getByRole("button",{name:/查看依据/u}));
  await expect.element(ui.getByText("字幕验收依据")).toBeVisible();
  await userEvent.click(ui.getByRole("button",{name:"撤销授权 配音项目"}));
  expect(actions.onRemove).toHaveBeenCalledExactlyOnceWith(source.key);
  await ui.rerender(view([current,lost]));
  await expect.element(ui.getByText("完成事项 · 0")).toBeVisible();
  expect(panel.element().innerHTML).not.toMatch(/配音项目|字幕交付|字幕验收依据|离线旧标题|离线旧问题/u);
  expect(actions.onDraft).not.toHaveBeenCalled();
});

it("W05 · 当前项目、刷新中和失联项目不转交，撤权时清空搜索和证据",async()=>{
  const {current,source,lost,actions,view}=setup();
  await using ui=await render(view([current,{...source,loading:true},lost]),{router:false,locale:false});
  const draft=ui.getByRole("button",{name:"转交草稿"});
  await expect.element(draft).toBeDisabled();
  await ui.rerender(view([current,source,lost]));
  await userEvent.click(draft);
  expect(actions.onDraft).toHaveBeenCalledExactlyOnceWith(source.key,source.snapshot.tasks[0]);
  const query=ui.getByLabelText("搜索总览");
  await userEvent.fill(query,"配音项目");
  await userEvent.click(ui.getByRole("button",{name:/查看依据/u}));
  expect(ui.container.textContent).toContain("字幕验收依据");
  await ui.rerender(view([current,lost]));
  await expect.element(query).toHaveValue("");
  await expect.element(ui.getByText("当前任务")).toBeVisible();
  expect(ui.container.textContent).not.toMatch(/配音项目|字幕交付|字幕验收依据|离线旧标题|离线旧问题/u);
  await expect.element(draft).not.toBeInTheDocument();
});
