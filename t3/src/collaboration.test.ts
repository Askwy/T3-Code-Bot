import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { nativeEvents, useProjectInbox } from "./collaboration";

const stubs=vi.hoisted(()=>({
  get:vi.fn(), navigate:vi.fn(), close:vi.fn(), rows:[] as unknown[],authorized:true,
}));
vi.mock("@effect/atom-react",()=>({useAtomValue:()=>stubs.rows}));
vi.mock("@tanstack/react-router",()=>({useNavigate:()=>stubs.navigate}));
vi.mock("../rpc/atomRegistry",()=>({appAtomRegistry:{get:stubs.get}}));
vi.mock("../state/projects",()=>({environmentProjects:{projectAtom:()=>"project"}}));
vi.mock("../state/threads",()=>({environmentThreadShells:{environmentThreadsAtom:()=>"list"}}));
vi.mock("../state/shell",()=>({environmentShell:{statusAtom:()=>"status"}}));
vi.mock("../state/session",()=>({readEnvironmentScope:()=>stubs.authorized}));
vi.mock("../threadRoutes",()=>({buildThreadRouteParams:(ref:unknown)=>ref}));
const place={environmentId:"local",projectId:"player",root:"/player",project:"播放器",mainThreadId:"main"};
const at=DateTime.makeUnsafe(1770000000000);
const row={
  id:"test",projectId:"player",title:"排版方案",status:"waiting",archivedAt:null,
  updatedAt:at,pendingRuntimeRequest:{id:"ask-1",createdAt:at,kind:"user_input"},
  lineage:{parentThreadId:null},lastError:"不能出现在提醒里的内部信息",
  latestVisibleMessage:{text:"独立聊天正文"},
};
const make=(...items:unknown[])=>nativeEvents(place.projectId,items as Parameters<typeof nativeEvents>[1]);
it("C07 原生消息按请求去重，过滤非本项目、归档与下级记录，提醒不带请求或回复正文",()=>{
  const entries=make(row,row,{...row,id:"other",projectId:"other"},{...row,id:"closed",archivedAt:at},
    {...row,id:"child",lineage:{parentThreadId:"main"}},{...row,id:"job",workflowRun:{}},
    {...row,id:"err",status:"failed",pendingRuntimeRequest:null,latestRunId:"run-a"});
  expect(entries.size).toBe(2);
  expect(Array.from(entries.values(),v=>v.alert.kind)).toEqual(["question","failure"]);
  expect(JSON.stringify([...entries.values()])).not.toMatch(/内部信息|独立聊天正文/);
  expect(make(row,{...row,pendingRuntimeRequest:{...row.pendingRuntimeRequest,id:"ask-2"}}).size).toBe(2);
});
it("C07 点击时重新检查项目、请求状态、操作权限及目录，不代答审批",()=>{
  stubs.rows=[row];stubs.authorized=true;
  let root=place.root;
  stubs.get.mockImplementation(k=>k==="project"?{environmentId:"local",id:"player",workspaceRoot:root}:
    k==="status"?"live":stubs.rows);
  const view=useProjectInbox(place,true,stubs.close);
  const id=view.alerts[0]!.id;
  expect(stubs.navigate).not.toHaveBeenCalled();
  stubs.rows=[];view.open(id);
  stubs.rows=[row];root="/moved";view.open(id);
  root=place.root;stubs.authorized=false;view.open(id);
  expect(stubs.close).not.toHaveBeenCalled();
  stubs.authorized=true;view.open(id);
  expect(stubs.navigate).toHaveBeenCalledExactlyOnceWith({to:"/$environmentId/$threadId",
    params:{environmentId:"local",threadId:"test"}});
  expect(stubs.close).toHaveBeenCalledTimes(1);
});
