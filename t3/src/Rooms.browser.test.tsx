import {createMemoryHistory} from "@tanstack/react-router";
import "../index.css";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import {expect, it, vi} from "vite-plus/test";
import {page, userEvent} from "vite-plus/test/browser";
import {AppRoot} from "~/AppRoot";
import "~/components/ChatView";
import {__setClientSettingsForTests} from "~/hooks/useSettings";
import {getRouter} from "~/router";
import {ENVIRONMENT_ID,PROJECT_ID,installFakeEnvironment,threadWithHistory,dispatchedCommands,pushThreadEvent,
  CLAUDE_PROVIDER,CODEX_PROVIDER,type FakeDriver} from "../../test/fakeEnvironment";
import {render} from "../../test/render";
import {confirmSend,reserveSend,roomKey,readBook,writeBook,userPart} from "./rooms";
import {loadVault,editNote} from "./storage";

vi.mock(import("./rooms"),async original=>{
  const rooms=await original();
  return {...rooms,userPart:vi.fn(rooms.userPart)};
});

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts",async(importOriginal)=>{
  const [actual,{fakeDriver},Layer]=await Promise.all([
    importOriginal<{readonly ConnectionDriver:Context.Key<unknown,FakeDriver>}>(),
    import("../../test/fakeEnvironment"),import("effect/Layer")]);
  return {...actual,layer: Layer.succeed(actual.ConnectionDriver,fakeDriver)};
});

function chat(id:string,title:string,q:string,a:string,role?:string) {
  const seed=threadWithHistory(id,1);
  return {...seed, supervisedBot:!!role, title: role ? "[bot:"+role+"] "+title : title,
    items:seed.items.map(item=>item.type==="assistant_message"?{...item,text:a}:
      item.type==="user_message"?{...item,text:q}:item)};
}

it("opens independent T3 histories, keeps role notes scoped, and isolates a new provider", async()=>{
  const main=chat("main-player","播放器 · 字幕设置","帮我把双语字幕接入播放器。","已经完成字幕选项的接入。调整字号时会同步更新预览。");
  const lan=chat("design-chat","小岚 · 字幕设计","双语字幕怎样排版更清晰？",
    "可以把中文作为主字幕，原文只做辅助。建议先试这两处调整。\n\n- **中文** 在上方，保持原来的字号。\n- **英文** 缩小一档，行距保持 1.4 倍。\n\n去掉整块黑底，保留一层轻微的文字阴影。","lan");
  const ze=chat("dev-chat","阿泽 · 字幕实现","字号怎么实时预览？",
    "滑动时刷新预览，松开滑块后再保存设置。\n\n```tsx\n<Slider\n  onChange={previewSize}\n  onCommit={saveSize}\n/>\n```","ze");
  // Neither an old prefix nor the original T3 title is needed with a real receipt.
  using _environment=installFakeEnvironment([main,{...lan,title:"改过名的设计讨论"},ze],{providers:[CODEX_PROVIDER,CLAUDE_PROVIDER]});
  __setClientSettingsForTests({...DEFAULT_CLIENT_SETTINGS, language:"zh",onboardingCompletedAt:"2026-08-01T00:00:00Z"});
  const scope={environmentId:ENVIRONMENT_ID,projectId:PROJECT_ID,root:"/workspace/render"};
  for(const [role,chat,label] of [["lan",lan,"双语字幕排版"],["ze",ze,"实时预览"]] as const){
    const key=roomKey(scope,role);
    const prior=readBook(key);
    const first=chat.runs[0]!;
    const pending=reserveSend(key,{...prior.rooms[0]!,label},chat.id,first.userMessageId,first.providerInstanceId);
    writeBook(key,prior,[confirmSend(pending,pending.pendingSend!.operationId,first.userMessageId)]);
  }
  editNote(scope,"lan",{op:"remember",scope:"project",key:"字幕偏好",text:"中文在上，英文在下。",pinned:true},loadVault(scope).revision);
  await page.viewport(1490,936);
  const router=getRouter(createMemoryHistory({initialEntries:["/"+ENVIRONMENT_ID+"/"+main.id]}));
  await router.load();
  const container = document.createElement("div");
  container.id="root";
  container.style.height="100dvh";
  await using _app=await render(<AppRoot router={router}/>,{router:false,container});
  const b=(name:string)=>page.getByTestId("t3b-"+name);
  await userEvent.click(b("toggle"));
  await userEvent.click(b("role-lan"));
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).toContain("中文作为主字幕"),{timeout:6000});
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).not.toContain("滑动时刷新预览"),{timeout:6000});
  await userEvent.click(b("memory-lan"));
  await expect.element(page.getByText("中文在上，英文在下。")).toBeVisible();
  // capture:desk
  await userEvent.click(b("mode-dock"));
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).toContain("中文作为主字幕"),{timeout:6000});
  await expect.element(page.getByText("已经完成字幕选项的接入。调整字号时会同步更新预览。")).toBeVisible();
  // capture:dock
  await userEvent.click(b("mode-split"));
  await vi.waitFor(()=>expect(b("chat-ze").element().textContent).toContain("滑动时刷新预览"),{timeout:6000});
  await vi.waitFor(()=>expect(b("chat-ze").element().textContent).toContain("onCommit"),{timeout:7000});
  await vi.waitFor(()=>expect(b("chat-ze").element().textContent).not.toContain("中文作为主字幕"),{timeout:6000});
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).toContain("中文作为主字幕"),{timeout:6000});
  // capture:split
  await userEvent.click(b("mode-float"));
  await expect.element(b("chat-lan")).toBeVisible();
  await userEvent.click(page.getByRole("button",{name:"最小化",exact:true}));
  await expect.element(b("chat-lan")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button",{name:"展开独立窗口"}));
  // capture:float
  await userEvent.click(b("mode-desk"));
  // A live update to the same reply must reach the screen without parsing
  // an earlier user message again or replacing the active text area.
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).toContain("中文作为主字幕"));
  const answer=lan.items.find(item=>item.type==="assistant_message")!;
  const input=b("draft-lan").element();
  await userEvent.click(b("draft-lan"));
  vi.mocked(userPart).mockClear();
  await userEvent.fill(b("draft-lan"),"暂时不跨模型发送的草稿");
  pushThreadEvent({
    id:"lan-update" as Parameters<typeof pushThreadEvent>[0]["id"],
    type:"turn-item.updated",threadId:lan.id,occurredAt:answer.updatedAt,
    payload:{...answer,text:answer.text+"\n\n更新后的字幕示例。"},
  });
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).toContain("更新后的字幕示例"));
  expect(userPart).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input);
  await expect.element(b("draft-lan")).toHaveValue("暂时不跨模型发送的草稿");
  await userEvent.click(b("model-lan"));
  await userEvent.click(page.getByRole("button",{name:/Claude Opus 4.6/}));
  await userEvent.click(page.getByRole("button",{name:"另开对话"}));
  const book=readBook(roomKey(scope,"lan"));
  expect(book.rooms).toHaveLength(2);
  expect(book.rooms[0]?.thread).toBeNull();
  expect(book.rooms[0]?.memory).toBe(false);
  expect(book.rooms[1]?.thread).toBe(lan.id);
  await expect.element(b("draft-lan")).toHaveValue("");
  await vi.waitFor(()=>expect(b("chat-lan").element().textContent).not.toContain("中文作为主字幕"),{timeout:6000});
  await userEvent.click(b("chat-lan").getByRole("button",{name:"历史对话"}));
  await userEvent.click(page.getByRole("button",{name:/双语字幕排版/}).last());
  await expect.element(b("draft-lan")).toHaveValue("暂时不跨模型发送的草稿");
  await userEvent.click(b("chat-lan").getByRole("button",{name:"引用主对话最近一条回复到草稿"}));
  await vi.waitFor(()=>expect((b("draft-lan").element() as HTMLTextAreaElement).value)
    .toContain("已经完成字幕选项的接入。"));
  const keep=b("chat-lan").getByRole("checkbox",{name:"关窗后保留草稿"});
  await userEvent.click(keep);
  const draftKey=roomKey(scope,"lan")+":"+book.rooms[1]!.id+":draft";
  expect(localStorage.getItem(draftKey)).toContain("暂时不跨模型发送的草稿");
  await userEvent.click(keep);
  expect(localStorage.getItem(draftKey)).toBeNull();
  await userEvent.click(b("chat-lan").getByRole("button",{name:"接续摘要",exact:true}));
  await userEvent.fill(b("chat-lan").getByLabelText("目标",{exact:true}),"只接续布局讨论");
  await userEvent.fill(b("chat-lan").getByLabelText("下一步",{exact:true}),"检查窄屏");
  await userEvent.click(b("chat-lan").getByRole("button",{name:"生成接续草稿"}));
  await expect.element(b("draft-lan")).toHaveValue("目标 · 只接续布局讨论\n下一步 · 检查窄屏");
  expect(readBook(roomKey(scope,"lan")).rooms[0]).toMatchObject({thread:null,memory:false});
  await userEvent.click(b("create"));
  const editor=page.getByRole("dialog",{name:"新建角色"});
  await expect.element(editor).toBeVisible();
  await userEvent.fill(editor.getByLabelText("名字"),"星野");
  await userEvent.fill(editor.getByLabelText("角色职责"),"产品评审");
  await userEvent.fill(editor.getByLabelText("人设与习惯"),"只挑三个最重要的问题。");
  await userEvent.click(editor.getByRole("button",{name:"创建并聊天"}));
  await expect.element(editor).not.toBeInTheDocument();
  const profile=loadVault(scope).roles.find(r=>r.name==="星野")!;
  expect(profile.job).toBe("产品评审");
  await userEvent.click(b("memory-"+profile.id));
  await userEvent.click(page.getByRole("button",{name:"添加记忆",exact:true}));
  await userEvent.fill(page.getByPlaceholder("例如，回答习惯"),"排序");
  await userEvent.fill(page.getByPlaceholder("记下一条具体的约定"),"风险最高的排第一。");
  await userEvent.click(page.getByRole("button",{name:"保存记忆",exact:true}));
  await vi.waitFor(()=>expect(loadVault(scope).notes[profile.id]?.[0]?.text).toBe("风险最高的排第一。"));
  await userEvent.click(b("close"));
  await userEvent.click(b("toggle"));
  await userEvent.click(b("role-"+profile.id));
  await userEvent.click(b("memory-"+profile.id));
  await expect.element(page.getByText("风险最高的排第一。")).toBeVisible();
  await userEvent.click(b("mode-split"));
  await page.viewport(548,842);
  await vi.waitFor(()=>expect(document.querySelector(".t3b-host")!.clientWidth).toBeLessThan(660));
  await expect.element(b("chat-"+profile.id)).toBeVisible();
  await userEvent.click(b("role-ze"));
  await expect.element(b("chat-ze")).toBeVisible();
  await expect.element(b("chat-"+profile.id)).not.toBeVisible();
  expect(dispatchedCommands().filter(c=>c.type==="message.dispatch")).toHaveLength(0);
},45000);
