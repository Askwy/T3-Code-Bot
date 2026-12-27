import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { planMeeting } from "./meetingState";
import { planAuto, createAutoFloor } from "./autoMeeting";
import { journalKey, keepMeeting, readMeetings, windowMeetings, forgetMeeting, minutesText,
  incompleteMembers, statements, type Minutes } from "./meetingJournal";

const scope={root:"D:/demo/",environmentId:"test",projectId:"current"};
const disk=new Map<string,string>();
let key:string;
beforeEach(()=>{
  key=journalKey(scope,crypto.randomUUID());
  disk.clear();
  vi.stubGlobal("navigator",{locks:{request:(_key:string,f:()=>unknown)=>Promise.resolve(f())}});
  vi.stubGlobal("localStorage",{
    getItem:(k:string)=>disk.get(k)??null,setItem:(k:string,v:string)=>disk.set(k,v),removeItem:(k:string)=>disk.delete(k),
  });
});
afterEach(()=>vi.unstubAllGlobals());
function row(n=1):Minutes{
  return {id:"meeting-"+n,created:n,used:1,budget:4,people:[],question:"测试讨论",material:"公开资料",
    mode:"自动群聊",choice:"",pins:[],lines:[],incomplete:[],outcome:"结束"};
}
it("默认仅留在窗口，按环境、项目、规范化目录和档案隔离，空场不保存",async()=>{
  const k=journalKey(scope,"one");
  await keepMeeting(k,row(),false);
  await keepMeeting(k,{...row(2),used:0},true);
  expect(disk.size).toBe(0);
  expect(readMeetings(journalKey({...scope,root:"d:\\DEMO"},"one"))).toEqual([{data:row(),saved:false}]);
  for(const other of [journalKey(scope),journalKey(scope,"two"),journalKey({...scope,projectId:"other"},"one"),
    journalKey({...scope,environmentId:"different"},"one"),journalKey({...scope,root:"D:/other"},"one")]){
    expect(readMeetings(other)).toEqual([]);
  }
  await forgetMeeting(k,row().id);
  expect(readMeetings(k)).toEqual([]);
});
it("仅对精确的上一份记录追加标记，删除或其他窗口改动后禁止写回",async()=>{
  const initial=row(),next={...initial,choice:"新选择"};
  await keepMeeting(key,initial,true);
  expect(await keepMeeting(key,next,true,initial)).toBe(true);
  expect(await keepMeeting(key,{...initial,choice:"旧窗口"},true,initial)).toBe(false);
  expect(readMeetings(key)).toEqual([{data:next,saved:true}]);
  await forgetMeeting(key,initial.id);
  expect(await keepMeeting(key,initial,true,next)).toBe(false);
  expect(disk.has(key)).toBe(false);
  expect(readMeetings(key)).toEqual([]);
});
it("仅保留最近 12 场，淘汰后旧窗口不可重建",async()=>{
  for(let n=1;n<=13;n++)await keepMeeting(key,row(n),true);
  expect(readMeetings(key)).toHaveLength(12);
  expect(await keepMeeting(key,row(),true,row())).toBe(false);
  expect(readMeetings(key).at(-1)?.data.id).toBe("meeting-2");
});
it("无法核对的本机记录不能被改写或覆盖",async()=>{
  for(const raw of ["{",JSON.stringify({key:"wrong",items:[row()]}),JSON.stringify({key,items:[{...row(),lines:[{}]}]})]){
    disk.set(key,raw);
    await expect(keepMeeting(key,row(2),true)).rejects.toThrow();
    expect(windowMeetings(key)).toEqual([{data:row(2),saved:false}]);
    await forgetMeeting(key,row(2).id);
    await expect(forgetMeeting(key,row().id)).rejects.toThrow();
    expect(disk.get(key)).toBe(raw);
  }
});
it("本地空间不足降级到内存并报告保存失败",async()=>{
  vi.spyOn(localStorage,"setItem").mockImplementation(()=>{throw Error("quota")});
  await expect(keepMeeting(key,row(),true)).rejects.toThrow(/当前窗口/);
  expect(readMeetings(key)).toEqual([{data:row(),saved:false}]);
});
it("第二轮的缺席由轮数和已答状态确定，纪要及任务草案保留同样的提示",async()=>{
  const person=(id:string)=>({id,name:id,job:"工程师",model:{instanceId:"local",model:"test"}});
  const shared={question:"评估可能性",material:"",budget:3,parallel:1,rounds:2,speakers:[person("甲"),person("乙")]};
  const manual=planMeeting({...shared,mode:"round",chair:null});
  for(const turn of manual.turns.slice(0,3))Object.assign(turn,{state:"answered",attempted:true,answer:"提议"});
  expect(incompleteMembers(manual)).toEqual(["乙"]);
  const auto=planAuto({...shared,strategy:"structured",summary:false,chair:person("bot")});
  const floor=createAutoFloor(auto,async()=>"提议",()=>{},()=>{});
  await floor.start();
  const session=floor.snapshot();
  const incomplete=incompleteMembers(session);
  expect(incomplete).toHaveLength(1);
  expect(minutesText({...row(),lines:statements(session),incomplete})).toContain("未完整回应 · "+incomplete[0]);
});
