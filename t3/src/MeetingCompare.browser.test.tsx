import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { MeetingCompare, SubtitleTrial } from "./MeetingCompare";
import { statements, type Minutes, type Statement } from "./meetingJournal";
import { planMeeting } from "./meetingState";

const people = [
  { id: "lan", avatar: "lan", name: "小岚", job: "设计" },
  { id: "ze", avatar: "ze", name: "阿泽", job: "开发" },
];

function line(id: string, author: string, text: string): Statement {
  return { id, author, text, target: null, state: "answered", phase: "member", order: 1, round: 1, truncated: false };
}

function minutes(lines: Statement[], question = "设计评审"): Minutes {
  return { id: crypto.randomUUID(), question, material: "未选取的会议材料", mode: "独立评审",
    people, lines, created: 1, used: 2, budget: 2, choice: "", pins: [], outcome: "", incomplete: [] };
}

function pane(data: Minutes, choose: (value: string) => void, width = 640) {
  return <div style={{display: "flex", width, height: 410}}><MeetingCompare data={data} choose={choose}/></div>;
}

it("盲评揭晓前不出现回答，揭晓后只允许对照已公开的成员发言", async () => {
  const view = planMeeting({ question: "设计评审", material: "", mode: "review", chair: null,
    speakers: people.map(p => ({...p, model: { instanceId: "test", model: "fixture" }})),
    rounds: 1, parallel: 2, budget: 2 });
  view.running = true;
  Object.assign(view.turns[0]!, { state: "answered", attempted: true, answer: "尚未揭晓的答案" });
  Object.assign(view.turns[1]!, { state: "running", attempted: true });
  const choose = vi.fn();
  const data = minutes(statements(view));
  await using ui = await render(pane(data,choose), {router:false,locale:false});
  await expect.element(ui.getByText("至少需要两条公开回答")).toBeVisible();
  expect(ui.container.textContent).not.toMatch(/尚未揭晓|未选取的会议材料/);
  await expect.element(ui.getByRole("combobox")).not.toBeInTheDocument();
  view.running = false;
  Object.assign(view.turns[1]!, { state: "answered", answer: "另一条回答" });
  const excluded: Statement[] = [
    {...line("open","lan","不参与对比的开场"), phase:"opening"},
    {...line("end","ze","不参与对比的汇总"), phase:"summary"},
    {...line("user","lan","不参与对比的补充"), phase:"user", author:null},
    {...line("fail","ze","不参与对比的失败"), state:"failed"},
    line("missing","absent","不参与对比的未知身份"),
    line("blank","ze","   "),
  ];
  await ui.rerender(pane({...data,lines:[...excluded,...statements(view)]},choose));
  await expect.element(ui.getByText("尚未揭晓的答案")).toBeVisible();
  await expect.element(ui.getByText("另一条回答")).toBeVisible();
  expect(ui.container.textContent).not.toContain("不参与对比");
  const select = ui.getByRole("combobox",{name:"方案 A 的发言"});
  expect((select.element() as HTMLSelectElement).options.length).toBe(2);
  await userEvent.selectOptions(select,"阿泽 · 第 1 轮 · #2");
  await expect.element(ui.getByRole("combobox",{name:"方案 B 的发言"})).toHaveValue(view.turns[0]!.id);
  expect(choose).not.toHaveBeenCalled();
  await userEvent.click(ui.getByRole("button",{name:"选定方案 A"}));
  expect(choose).toHaveBeenCalledWith("方案 A · 阿泽 · 第 1 轮\n另一条回答");
});

it("窄屏保留长原文，摘录过长时禁止选定，换发言和换会时不串用摘录", async () => {
  const choose = vi.fn();
  const long = "长".repeat(1600) + "原文末尾";
  const data = minutes([line("1","lan",long),line("2","ze","原始短文"),{...line("3","ze","新回答"),round:2}]);
  await using ui = await render(pane(data,choose,260), {router:false,locale:false});
  const original = ui.getByRole("region",{name:"小岚 · 第 1 轮的原文"}).element();
  expect(original.textContent).toBe(long);
  expect(original.scrollHeight).toBeGreaterThan(original.clientHeight);
  const body = ui.container.querySelector(".t3bmc-body")!;
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth+1);
  const select = ui.getByRole("combobox",{name:"方案 A 的发言"});
  const pick = ui.getByRole("button",{name:"选定方案 A"});
  const excerpt = ui.getByLabelText("方案 A 的纪要摘录");
  await expect.element(pick).toBeDisabled();
  await userEvent.fill(excerpt,"长".repeat(601));
  await expect.element(excerpt).toHaveValue("长".repeat(601));
  await expect.element(ui.getByRole("alert")).toBeVisible();
  await expect.element(pick).toBeDisabled();
  await userEvent.fill(excerpt,"精简后的内容");
  await userEvent.selectOptions(select,"阿泽 · 第 2 轮 · #3");
  await expect.element(excerpt).not.toBeInTheDocument();
  await userEvent.selectOptions(select,"小岚 · 第 1 轮 · #1");
  await expect.element(excerpt).toHaveValue("精简后的内容");
  expect(choose).not.toHaveBeenCalled();
  await userEvent.click(pick);
  const choice = "方案 A · 小岚 · 第 1 轮 · 我的摘录\n精简后的内容";
  expect(choose).toHaveBeenCalledWith(choice);
  await ui.rerender(pane({...data,choice},choose,260));
  await expect.element(ui.getByRole("button",{name:"已选方案 A"})).toBeDisabled();
  await userEvent.click(ui.getByRole("button",{name:"撤销选择"}));
  expect(choose).toHaveBeenLastCalledWith("");
  await ui.rerender(pane(minutes(data.lines),choose,260));
  await expect.element(excerpt).toHaveValue("");
});

it("无关议题默认对照真实回答，切换到本地试排时无法把样例写入纪要", async () => {
  const choose = vi.fn();
  const data = minutes([line("1","lan","保留两个入口"),line("2","ze","合并成一个入口")]);
  await using ui = await render(pane(data,choose), {router:false,locale:false});
  await expect.element(ui.getByText("保留两个入口")).toBeVisible();
  await userEvent.click(ui.getByRole("button",{name:"手动摘录 B"}));
  await userEvent.fill(ui.getByLabelText("方案 B 的纪要摘录"),"仅保留一个");
  await userEvent.click(ui.getByRole("button",{name:"字幕试排"}));
  await expect.element(ui.getByText("本地示例")).toBeVisible();
  await userEvent.click(ui.getByRole("button",{name:/双行等大/}));
  await expect.element(ui.getByRole("button",{name:/选定方案/})).not.toBeInTheDocument();
  expect(choose).not.toHaveBeenCalled();
  await userEvent.click(ui.getByRole("button",{name:"发言对照"}));
  await userEvent.click(ui.getByRole("button",{name:"选定方案 B"}));
  expect(choose).toHaveBeenCalledWith("方案 B · 阿泽 · 第 1 轮 · 我的摘录\n仅保留一个");
});

it("聊天试排和对照面板可共享字号，明确选定后只记录排版参数", async () => {
  const data = minutes([], "双语字幕评审");
  const choose = vi.fn();
  function Demo() {
    const [size, setSize] = useState(24);
    const [open, setOpen] = useState(false);
    return <div style={{display:"flex",width:360,height:410}}>
      {open ? <MeetingCompare data={data} size={size} onSize={setSize} choose={choose}/>
        : <SubtitleTrial onOpen={() => setOpen(true)} size={size} onSize={setSize}/>}
    </div>;
  }
  await using ui = await render(<Demo/>, {router:false,locale:false});
  await expect.element(ui.getByText("本地试排")).toBeVisible();
  (ui.getByRole("slider",{name:"试排字号"}).element() as HTMLInputElement).focus();
  await userEvent.keyboard("{End}");
  await userEvent.click(ui.getByRole("button",{name:"对照字幕试排"}));
  const slider = ui.getByRole("slider",{name:"预览字号"}).element() as HTMLInputElement;
  expect(slider.valueAsNumber).toBe(34);
  await vi.waitFor(() => expect(ui.container.querySelector("img")?.naturalWidth).toBeGreaterThan(0));
  const translation = ui.getByText("Beyond the mountains lies the sea.").element();
  const before = parseFloat(getComputedStyle(translation).fontSize);
  await userEvent.click(ui.getByRole("button",{name:/双行等大/}));
  expect(parseFloat(getComputedStyle(translation).fontSize)).toBeGreaterThan(before);
  expect(choose).not.toHaveBeenCalled();
  await userEvent.click(ui.getByRole("button",{name:"选定方案 A"}));
  expect(choose).toHaveBeenCalledWith("字幕试排 A · 双行等大 · 主字幕 34 px · 译文 100%");
});
