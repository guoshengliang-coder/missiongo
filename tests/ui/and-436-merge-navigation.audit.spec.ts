import { queueRoute } from "./integration-queue-fixture";
import { refreshFromConsoleStream } from "./polling";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const fixture = JSON.parse(readFileSync(new URL("./.auth/fixture.json", import.meta.url), "utf8")) as { productId: string };

for (const width of [320, 1440]) for (const theme of ["light", "dark"] as const) {
  for (const scenario of ["success", "retry", "leave", "leaveFailure"]) test(`merge navigation precedes fresh list, ${scenario} ${width} ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    const failure = scenario === "retry";
    const leave = scenario.startsWith("leave");
    const stalePoll = width === 1440 && theme === "light" && scenario === "success";
    const stamp = "2026-11-12T00:00:00Z";
    if (stalePoll) await page.clock.install({time:new Date(stamp)});
    else await page.clock.setFixedTime(new Date(stamp));
    const id = "new-integration";
    let created = false, failList = failure, creates = 0, freshReads = 0;
    let beforeReads = 0, staleReturned = false;
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => { releaseStale = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const summary = { id, agentSessionId: id, dispatchId: "integration-dispatch", productId: fixture.productId,
      agentKind: "codex", status: "idle", dispatchStatus: "launched", sessionName: "新集成会话",
      createdAt: stamp, updatedAt: stamp, activityAt: stamp, nodeId: "merge-node", nodeName: "Fixture",
      nodeConnectionState: "online", mode: "auto", items: [], activities: [], settings: {},
      canReply: true, canStop: false, canRetry: false, canArchive: true, unread: false,
      attention: { state: "not_needed" }, needsAttention: false };
    const others = leave && width === 1440 ? [{ ...summary, id:"other", agentSessionId:"other", sessionName:"另一个会话" }] : [];
    const batch = { id: "batch", sessionId: id, state: "active", deliveries: ["delivery"], results: {}, publish: false };
    const delivery = { id: "delivery", productId: fixture.productId, sessionId: "source", revision: "r1", state: "confirmed",
      itemKeys: ["EX-436"], head: "a".repeat(40), summary: "导航回归", validation: "Synthetic", requiredArtifacts: ["web"],
      pullRequestUrl: "https://github.com/example/project/pull/1", evidence: { checkedAt: stamp, source: "Fixture" } };
    await page.route(/\/(?:merge-deliveries|integration-queue)(?:\?.*)?$/, route => queueRoute(route).fulfill({ json: { deliveries: created ? [] : [delivery], batches: created ? [batch] : [] } }));
    await page.route("**/api/v1/nodes", route => queueRoute(route).fulfill({ json: { nodes: [{ id: "merge-node", name: "Fixture", online: true,
      supportsFreeSessions: true, agents: [{ kind: "codex", ready: true, planApprovalProtocol: 1, models: [] }],
      repos: [{ productId: fixture.productId, repoPath: "synthetic" }], repoCandidates: [], createdAt: stamp }] } }));
    await page.route("**/api/v1/dispatch-defaults", route => queueRoute(route).fulfill({ json: { nodeId: "merge-node", agentKind: "codex", agents: { codex: { mode: "auto" } } } }));
    let accept!: () => void;
    const creation = new Promise<void>(resolve => { accept = resolve; });
    await page.route("**/merge-batches", async route => {
      creates++;
      await creation;
      if (scenario === "leaveFailure") return route.fulfill({status:503,json:{title:"Unknown"}});
      created = true;
      return queueRoute(route).fulfill({ json: batch });
    });
    await page.route("**/api/v1/agent-sessions**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") return queueRoute(route).fulfill({ status: 204 });
      if (path === "/api/v1/agent-sessions") {
        if (!created) {
          beforeReads++;
          if (stalePoll && beforeReads > 1) {
            await staleGate;
            await queueRoute(route).fulfill({ json: { sessions: others } });
            staleReturned = true;
            return;
          }
          return queueRoute(route).fulfill({ json: { sessions: others } });
        }
        freshReads++;
        await gate;
        return failList ? queueRoute(route).fulfill({ status: 503, json: { title: "Synthetic list failure" } })
          : queueRoute(route).fulfill({ json: { sessions: [summary, ...others] } });
      }
      return queueRoute(route).fulfill({ json: { ...summary, messages: [{ id: "answer", role: "agent", text: "集成会话正文", occurredAt: stamp }] } });
    });
    await page.goto(`/?product=${fixture.productId}&console=agent`);
    await page.getByRole("button", { name: "待集成 1", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator(".merge-row input").check();
    await dialog.getByRole("button", { name: "下一步：配置 Agent" }).click();
    if (stalePoll) {
      await refreshFromConsoleStream(page);
      await page.clock.runFor(5_000);
      await expect.poll(() => beforeReads).toBeGreaterThan(1);
    }
    await page.evaluate(() => {
      const state = window as unknown as { unavailableSeen: boolean };
      state.unavailableSeen = false;
      new MutationObserver(() => { if (/该会话已失效|已有合并批次|当前批次尚未结束/.test(document.body.textContent ?? "")) state.unavailableSeen = true; })
        .observe(document.body, { childList: true, subtree: true });
    });
    await dialog.getByRole("button", { name: "开始处理" }).click();
    const conversation = page.locator(".agent-console-conversation");
    await expect(dialog).toHaveCount(0);
    await expect(conversation.getByText("正在发起集成…")).toBeVisible();
    expect(creates).toBe(1);
    if (leave) {
      if (width === 320) await page.goBack();
      else await page.locator(".agent-console-session").first().click();
      await expect(conversation.getByText("正在发起集成…")).toHaveCount(0);
      if (width === 1440) await expect(page).toHaveURL(/session=other/);
    }
    if (scenario === "leaveFailure" && width === 1440) {
      await page.locator(".agent-console-topbar-back").click();
      await expect(page).not.toHaveURL(/console=agent/);
      await page.locator(".topbar .ai-console-toggle").click();
      await expect(page.getByRole("button", {name:"待集成 1", exact:true})).toBeDisabled();
    }
    accept();
    if (scenario === "leaveFailure") {
      const entry = page.getByRole("button", {name:"待集成 1", exact:true});
      await expect(entry).toBeEnabled();
      await expect(dialog).toHaveCount(0);
      await entry.click();
      await expect(dialog.getByRole("button", {name:"重试原批次"})).toBeEnabled();
      expect(creates).toBe(1);
      return;
    }
    await expect.poll(() => freshReads).toBeGreaterThan(0);
    if (leave) {
      release();
      await expect(page.getByRole("button", {name:"待集成 0", exact:true})).toBeEnabled();
      await expect(page.locator(".agent-console-session").filter({hasText:"新集成会话"})).toHaveCount(1);
      if (width === 1440) await expect(page).toHaveURL(/session=other/);
      else await expect(page).not.toHaveURL(/session=/);
      return;
    }
    await expect(page).toHaveURL(/session=new-integration/);
    await expect(dialog).toHaveCount(0);
    await expect(conversation.getByText("正在读取对话…")).toBeVisible();
    release();
    if (failure) {
      const error = conversation.getByRole("alert");
      await expect(error).toBeVisible();
      expect(creates).toBe(1);
      failList = false;
      await error.getByRole("button", { name: "重试", exact: true }).click();
    }
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".agent-console-messages")).toContainText("集成会话正文");
    if (stalePoll) {
      releaseStale();
      await expect.poll(() => staleReturned).toBe(true);
      await expect(page.locator(".agent-console-messages")).toContainText("集成会话正文");
    }
    expect(creates).toBe(1);
    expect(await page.evaluate(() => (window as unknown as { unavailableSeen: boolean }).unavailableSeen)).toBe(false);
    await page.screenshot({ path: testInfo.outputPath("opened-integration.png") });
    if (width === 320) {
      await page.goBack();
      await expect(page).not.toHaveURL(/session=/);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator(".agent-console-session").first()).toBeVisible();
    }
  });
}
