import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { expectUsableControl } from "./visible-control";

const { productId } = JSON.parse(readFileSync(new URL("./.auth/fixture.json", import.meta.url), "utf8"));

for (const width of [353, 1440]) {
  test.describe(`system administrator at ${width}px`, () => {
    const mobile = width === 353;
    test.use({ viewport: { width, height: 757 }, isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? "dark" : "light" });
    test("confirms role-only changes and refreshes the account after grant and revoke", async ({ page, request }) => {
      const email = `role-${randomBytes(6).toString("hex")}@example.test`;
      const created = await request.post("/api/v1/accounts", {
        data: { email, password: randomBytes(18).toString("base64url"), role: "member" },
      });
      expect(created.status()).toBe(201);
      const { id, updatedAt } = await created.json();
      const path = `/api/v1/accounts/${id}`;
      const permissions = [{ productId, canView: true, canOperate: false, canUseAi: false }];
      expect((await request.put(path + "/products", { data: { aiScope: "none", permissions } })).ok()).toBe(true);
      const search = page.getByRole("searchbox", { name: "搜索账号", exact: true });
      const row = page.locator(".account-row").filter({ hasText: email });
      const more = row.locator(".account-more > summary");
      const grant = "设为系统管理员";
      const revoke = "撤销系统管理员";
      const open = async (name: string) => {
        await more.click();
        const action = row.getByRole("button", { name, exact: true });
        await expectUsableControl(action, mobile);
        await action.click();
        const dialog = page.getByRole("dialog", { name, exact: true });
        await expect(dialog).toContainText(email);
        await expect(dialog).toContainText("整个工作空间");
        const submit = dialog.getByRole("button", { name, exact: true });
        await expectUsableControl(submit, mobile);
        return submit;
      };
      await page.goto(`/settings/admin/accounts?settingsProduct=${productId}`);
      await search.fill(email);
      await more.click();
      await expect(row.getByRole("button", { name: grant })).toHaveCount(0);
      await page.goto("/settings/admin/accounts");
      await search.fill(email);
      const changes: unknown[] = [];
      page.on("request", req => {
        if (req.method() === "PUT" && new URL(req.url()).pathname === path + "/role") changes.push(req.postDataJSON());
      });
      await open(grant);
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await expect(more).toBeFocused();
      expect(changes).toEqual([]);
      await page.route("**" + path + "/role", route => route.fulfill({ status: 500, json: { code: "test_failure" } }), { times: 1 });
      await (await open(grant)).click();
      await expect(page.getByRole("alert")).toContainText("系统管理员身份修改失败");
      await expect(row.locator(".account-role")).toHaveText("普通用户");
      await (await open(grant)).click();
      await expect(row.locator(".account-role")).toHaveText("管理员");
      await expect(page.getByRole("alert")).toHaveCount(0);
      await (await open(revoke)).click();
      await expect(row.locator(".account-role")).toHaveText("普通用户");
      const target = { expectedEmail: email, expectedUpdatedAt: updatedAt, expectedAiScope: "none" };
      expect(changes).toEqual([
        { role: "admin", ...target }, { role: "admin", ...target },
        { role: "member", ...target, expectedUpdatedAt: expect.any(String) },
      ]);
      const { accounts } = await (await request.get("/api/v1/accounts")).json();
      expect(accounts.find((a: { id: string }) => a.id === id)).toMatchObject({ role: "member", aiScope: "none", permissions });
      const self = (await (await request.get("/api/v1/auth/session")).json()).user;
      await search.fill(self.username);
      const own = page.locator(".account-row").filter({ hasText: self.username });
      await own.locator(".account-more > summary").click();
      await expect(own.getByRole("button", { name: revoke })).toHaveCount(0);
    });
  });
}

for (const field of ["email", "disabled"]) {
  test(`rejects a stale promotion if the account's ${field} changes during confirmation`, async ({ page, request }) => {
    const email = `conflict-${randomBytes(6).toString("hex")}@example.test`;
    const created = await request.post("/api/v1/accounts", {
      data: { email, password: randomBytes(18).toString("base64url"), role: "member" },
    });
    const { id } = await created.json();
    await page.goto("/settings/admin/accounts");
    await page.getByRole("searchbox", { name: "搜索账号", exact: true }).fill(email);
    const row = page.locator(".account-row").filter({ hasText: email });
    await row.locator(".account-more > summary").click();
    await row.getByRole("button", { name: "设为系统管理员" }).click();
    const dialog = page.getByRole("dialog", { name: "设为系统管理员" });
    await expect(dialog).toContainText(email);
    const path = `/api/v1/accounts/${id}`;
    const update = field === "disabled" ? { disabled: true } : { email: email.replace("conflict-", "changed-") };
    expect((await request.patch(path, { data: update })).ok()).toBe(true);
    const response = page.waitForResponse(res => new URL(res.url()).pathname === path + "/role");
    await dialog.getByRole("button", { name: "设为系统管理员" }).click();
    expect((await response).status()).toBe(409);
    await expect(page.getByRole("alert")).toContainText("本次未修改身份");
    if (field === "disabled") {
      await expect(row).toContainText("已停用");
      await row.locator(".account-more > summary").click();
      await expect(row.getByRole("button", { name: "设为系统管理员" })).toHaveCount(0);
    } else {
      await expect(row).toHaveCount(0);
    }
    const { accounts } = await (await request.get("/api/v1/accounts")).json();
    expect(accounts.find((account: { id: string }) => account.id === id).role).toBe("member");
  });
}
