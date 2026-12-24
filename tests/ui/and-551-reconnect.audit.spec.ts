import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./.auth/fixture.json", import.meta.url)), "utf8")) as { productId: string };

for (const phone of [false, true]) {
  test(`Codex reconnect restores the session without replaying a message: ${phone ? "phone" : "desktop"}`, async ({ page }) => {
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1440, height: 900 });
    const id = "sync-recovery";
    const stamp = new Date().toISOString();
    let attempts = 0;
    let condition = "checking";
    let mode: "legacy" | "offline" | "online" = "legacy";
    let recovered = false;
    const sent: string[] = [];
    await page.route("**/api/v1/agent-sessions**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") {
        if (path.endsWith("/codex-reconnect")) {
          attempts++;
          await route.fulfill({json:{requested:true}}); return;
        }
        if (path.endsWith("/commands")) sent.push(route.request().postData() ?? "");
        await route.fulfill({ status: 204 }); return;
      }
      const common = { id, agentSessionId: id, dispatchId: "sync-dispatch", agentKind: "codex",
        status: recovered ? "idle" : "unavailable", createdAt: stamp, updatedAt: stamp, activityAt: stamp,
        nodeName: "Fixture", nodeConnectionState: "online", nodeRevoked: false, dispatchStatus: "launched", mode: "default",
        items: [{ key: "AND-551", title: "Sync timeout", productId: fixture.productId }], activities: [],
        canReply: true, canStop: false, canRetry: false, canArchive: true, settings: {}, unread: false,
        attention: { state: "not_needed" }, needsAttention: false, waitingForReply: false, recoveryNode:{name:"Fixture",online:mode!=="offline"},
        ...(recovered ? {} : { lastError: mode==="legacy" ? "Codex 会话同步失败（控制通道连接失败）" : "stage=connect" }) };
      const detail = { ...common, messages: [{ id: "history", sourceId: "history", role: "agent", text: "此前的会话记录仍然保留。", occurredAt: stamp }], turnState: recovered || mode==="legacy" ? {} : {codexRecovery: attempts ? "recovering" : condition} };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(path === "/api/v1/agent-sessions" ? { sessions: [common] } : detail) });
    });
    await page.goto(`/?product=${fixture.productId}&console=agent&session=${id}`);
    await expect(page.getByText(/无法连接 Fixture 上的 Codex/)).toBeVisible();
    await expect(page.getByRole("button",{name:"重新连接",exact:true})).toHaveCount(0);
    mode="offline";
    await page.reload();
    await expect(page.getByText(/Fixture 已离线/)).toBeVisible();
    await expect(page.getByRole("button",{name:"重新连接",exact:true})).toHaveCount(0);
    mode="online";
    await page.reload();
    await expect(page.getByText(/正在检查 Fixture/)).toBeVisible();
    await expect(page.getByRole("button",{name:"重新连接",exact:true})).toHaveCount(0);
    condition="session";
    await page.reload();
    await expect(page.getByText(/Fixture 上的 Codex 已响应/)).toBeVisible();
    condition="unresponsive";
    await page.reload();
    await expect(page.getByText(/Fixture 上的 Codex 响应异常/)).toBeVisible();
    await expect(page.getByText("stage=connect",{exact:true}).first()).toBeHidden();
    await page.getByRole("button",{name:"重新连接",exact:true}).click();
    await expect(page.getByText(/正在恢复 Fixture/)).toBeVisible();
    recovered=true;
    await expect(page.getByText(/正在恢复 Fixture/)).toHaveCount(0);
    await expect(page.locator(".agent-console-reply textarea")).toBeEnabled();
    await expect(page.getByText("此前的会话记录仍然保留。")).toBeVisible();
    expect(sent).toEqual([]);
    expect(attempts).toBe(1);
  });
}
