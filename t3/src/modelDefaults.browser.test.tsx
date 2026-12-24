import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import type { BotHost } from "./host";
import { defaultKey, loadDefaults, ModelDefaults, useModelDefaults } from "./modelDefaults";
import { newRoom } from "./rooms";

const place = { environmentId: "test-model-ui", projectId: "demo", root: "/fixture" };
const host: BotHost = {
  ready: true, error: null, currentModel: null, defaultModel: { instanceId: "studio", model: "basic" },
  models: [
    { selection: { instanceId: "studio", model: "basic" }, label: "Basic", provider: "Studio" },
    { selection: { instanceId: "studio", model: "pro" }, label: "Pro", provider: "Studio",
      descriptors: [
        { type: "boolean", id: "fastMode", label: "快速响应" },
        { type: "select", id: "effort", label: "推理强度", options: [{ id: "high", label: "高" }] },
        { type: "boolean", id: "sandbox", label: "不允许保存的选项" },
      ] },
  ],
};
const empty = newRoom("空白", null);
function Picker({ draftProvider = null }: { draftProvider?: string | null }) {
  const state = useModelDefaults(place, "lan", host, empty, null, "测试草稿", draftProvider);
  return <>
    <output data-testid="model-summary">{state.summary}</output>
    {state.error && <div role="alert">{state.error}</div>}
    <ModelDefaults state={state} />
  </>;
}

it("设置独立默认模型和可用参数，当前对话不变，重新打开后生效", async () => {
  const key = defaultKey(place, "lan", "project");
  localStorage.removeItem(key);
  try {
    await using ui = await render(<Picker key="original" />, { router: false, locale: false });
    const current = ui.getByTestId("model-summary");
    const original = "跟随项目 · studio · basic / 宿主配置 · 发送时新建 / 实际执行型号未确认 · 费用未知";
    await expect.element(current).toHaveTextContent(original);
    await userEvent.click(ui.getByTestId("t3b-defaults-lan").element().querySelector("summary")!);
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "指定模型" }), "Studio · studio / Pro");
    await expect.element(ui.getByText("不允许保存的选项")).not.toBeInTheDocument();
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "快速响应" }), "关闭");
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "推理强度" }), "高");
    await userEvent.click(ui.getByRole("button", { name: "保存默认" }));
    await vi.waitFor(() => expect(loadDefaults(place, "lan").project.value).toEqual({
      instanceId: "studio", model: "pro", options: { fastMode: false, effort: "high" },
    }));
    await expect.element(current).toHaveTextContent(original);
    await ui.rerender(<Picker key="new" />);
    await expect.element(current).toHaveTextContent(
      "项目角色偏好 · studio · pro / fastMode=false · effort=high / 宿主配置 · 发送时新建 / 实际执行型号未确认 · 费用未知",
    );
    await ui.rerender(<Picker key="other" draftProvider="another" />);
    await expect.element(ui.getByRole("alert")).toHaveTextContent("草稿所属实例已变更。请选择原实例，或另开空白对话。");
  } finally { localStorage.removeItem(key); }
});
