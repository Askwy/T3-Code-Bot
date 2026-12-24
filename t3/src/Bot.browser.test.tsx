import { createMemoryHistory } from "@tanstack/react-router";
import "../index.css";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { readBook, roomKey } from "./rooms";
import { editNote, loadVault } from "./storage";

// Exercise ChatView, the real extension and the T3 command encoder together.
// Only the wire is replaced. No account, provider process or T3 server is used.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

class TestLaunchRefused extends Schema.TaggedError<TestLaunchRefused>()("TestLaunchRefused", {}) {}

it("keeps the main chat and role drafts separate across layouts and sends only to a new supervised role thread", async () => {
  const main = threadWithHistory("bot-isolation-main", 1);
  using _environment = installFakeEnvironment([main], { acceptCommands: true });
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      // A refusal must not send to the main thread as a fallback.
      return Effect.fail(new TestLaunchRefused());
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1540, 960);
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, root: "/workspace/render" };
  const privateDraft = "main-draft-only";
  const designDraft = "给字幕换一个更适合夜间阅读的颜色";
  const otherDraft = "仅由开发角色读取的草稿";
  const title = "本项目字幕要求";
  const designNote = "夜间字幕使用暖白色";
  const otherNote = "开发角色的专用约定";
  const saved = editNote(scope, "lan", {
    op: "remember", key: title, text: designNote, pinned: true, scope: "project",
  }, loadVault(scope).revision);
  editNote(scope, "ze", {
    op: "remember", key: title, text: otherNote, pinned: true, scope: "project",
  }, saved.revision);
  const key = roomKey(scope, "lan");
  const model = { instanceId: "codex", model: "gpt-5.5" };

  const path = `/${ENVIRONMENT_ID}/${main.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const container = document.createElement("div");
  container.id = "root";
  container.style.height = "100dvh";
  await using _app = await render(<AppRoot router={router} />, { router: false, container });
  const editor = page.getByTestId("composer-editor");
  const mainAnswer = `Answer 0 for ${main.id}.`;
  await expect.element(page.getByText(mainAnswer)).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard(privateDraft);
  await expect.element(editor).toHaveTextContent(privateDraft);
  const toggle = page.getByTestId("t3b-toggle");
  const design = page.getByTestId("t3b-draft-lan");
  const developer = page.getByTestId("t3b-draft-ze");
  const select = async (role: string) => userEvent.click(page.getByTestId("t3b-role-" + role));
  const layout = async (name: string) => {
    await userEvent.click(page.getByTestId("t3b-mode-" + name));
    await vi.waitFor(() =>
      expect(document.querySelector(".t3b-host")).toHaveAttribute("data-layout", name),
    );
  };
  await userEvent.click(toggle);
  await expect.element(page.getByTestId("t3b-chat-bot")).toBeVisible();
  expect(document.querySelector(".t3b-host")).toHaveAttribute("data-layout", "desk");
  await select("ze");
  await userEvent.fill(developer, otherDraft);
  await select("lan");
  await expect.element(design).toHaveValue("");
  // This project deliberately has no default model. Choosing a model for a
  // design chat must not configure the main editor or create a new thread.
  await userEvent.click(page.getByTestId("t3b-model-lan"));
  await userEvent.click(page.getByTestId("t3b-chat-lan").getByRole("button", { name: /GPT-5\.5/ }));
  await userEvent.fill(design, designDraft);
  await layout("dock");
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveTextContent(privateDraft);
  await expect.element(design).toHaveValue(designDraft);
  await layout("split");
  await expect.element(design).toBeVisible();
  await expect.element(design).toHaveValue(designDraft);
  await expect.element(developer).toBeVisible();
  await expect.element(developer).toHaveValue(otherDraft);
  await layout("desk");
  await expect.element(design).toHaveValue(designDraft);
  await expect.element(page.getByTestId("t3b-chat-lan")).not.toHaveTextContent(mainAnswer);
  await expect.element(page.getByTestId("t3b-model-lan")).toHaveTextContent("codex · GPT-5.5");
  expect(launches).toHaveLength(0);
  expect(readBook(key).rooms[0]?.thread).toBeNull();

  const send = page.getByTestId("t3b-send-lan");
  await expect.element(send).toBeEnabled();
  await userEvent.click(send);
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  const request = launches[0]!;
  expect(request).toMatchObject({
    projectId: PROJECT_ID,
    workspaceStrategy: { type: "root" },
    title: expect.stringMatching(/^\[bot:lan\] /u),
    generateTitle: false,
    runtimeMode: "approval-required",
    interactionMode: "default",
    modelSelection: model,
    initialMessage: { attachments: [] },
  });
  expect(request.threadId).toBeTruthy();
  expect(request.threadId).not.toBe(main.id);
  expect(request.reuseExistingThread).not.toBe(true);
  expect(request.initialMessage?.text).toContain(designDraft);
  expect(request.initialMessage?.text).toContain(designNote);
  for (const text of [mainAnswer, privateDraft, otherDraft, otherNote]) {
    expect(request.initialMessage?.text).not.toContain(text);
  }
  expect(readBook(key).rooms[0]?.thread).toBe(request.threadId);
  await userEvent.click(toggle);
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveTextContent(privateDraft);
  expect(router.state.location.pathname).toBe(path);
  expect(launches).toHaveLength(1);
  expect(dispatchedCommands().filter((c) =>
    c.type === "message.dispatch" || c.type === "thread.model-selection.set" || c.type === "thread.fork",
  )).toEqual([]);
}, 30_000);
