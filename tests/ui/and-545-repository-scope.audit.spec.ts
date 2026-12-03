import { expect, test } from "@playwright/test";

test("a three-repository project hides selection by default and dispatches two explicitly selected checkouts", async ({ page, request }) => {
  const productResponse = await request.post("/api/v1/products", { data: { name: "Three repositories", keyPrefix: "REPO" } });
  expect(productResponse.ok()).toBeTruthy();
  const product = await productResponse.json();
  const repositories = [];
  for (const name of ["performance-front", "dashboard", "performance-back"]) {
    const response = await request.post(`/api/v1/products/${product.id}/repositories`, {
      data: { name, repository: `https://github.com/example/${name}` },
    });
    expect(response.status()).toBe(201);
    repositories.push(await response.json());
  }
  const item = await (await request.post("/api/v1/items", { data: {
    productId: product.id, type: "requirement", status: "ready", priority: "normal",
    title: "Dispatch repository scope", description: "Three checkout fixture", environment: { platform: "web" },
  } })).json();
  const node = { id: "fixture-node", name: "Fixture Mac", deviceName: "Fixture Mac", online: true,
    agents: [{ kind: "codex", ready: true, planApprovalProtocol: 1, repositoryScopeProtocol: 1 }],
    repos: [], mappedRepositoryIds: [repositories[0].id, repositories[2].id], repoCandidates: [], createdAt: "" };
  await page.route("**/api/v1/nodes", route => route.fulfill({ json: { nodes: [node] } }));
  await page.route("**/api/v1/dispatch-defaults", route => route.fulfill({ json: { agentKind: "codex", agents: { codex: { mode: "auto" } } } }));
  await page.route("**/api/v1/dispatches", route => route.fulfill({ status: 201, json: {
    ...route.request().postDataJSON(), id: "fixture-dispatch", status: "queued", nodeName: node.name,
    createdAt: new Date().toISOString(),
  } }));
  await page.goto(`/?product=${product.id}&status=ready`);
  await page.locator(".item-row").filter({ hasText: item.key }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "派单", exact: true }).click();
  const form = page.locator(".dispatch-form");
  const front = form.getByRole("checkbox", { name: /performance-front/ });
  const back = form.getByRole("checkbox", { name: /performance-back/ });
  const dashboard = form.getByRole("checkbox", { name: /dashboard/ });
  await expect(front).not.toBeVisible();
  const bindingLink = form.getByRole("link", { name: "前往设备绑定" });
  await expect(bindingLink).toBeVisible();
  expect(new URL((await bindingLink.getAttribute("href"))!, page.url()).pathname).toBe("/settings/agent/devices/fixture-node");
  await form.getByText("高级选项", { exact: true }).click();
  await expect(front).not.toBeChecked();
  await expect(back).not.toBeChecked();
  await expect(form.getByText("该设备未绑定 dashboard。")).toBeVisible();
  await front.check();
  await expect(dashboard).toBeDisabled();
  await expect(form.getByRole("button", { name: "派单", exact: true })).toBeEnabled();
  await back.check();
  const advanced = form.getByText("高级选项 · 已限定 2 个仓库", { exact: true });
  await advanced.click();
  await expect(advanced).toBeVisible();
  await expect(front).not.toBeVisible();
  const sent = page.waitForRequest(req => req.url().endsWith("/api/v1/dispatches") && req.method() === "POST");
  await form.getByRole("button", { name: "派单", exact: true }).click();
  expect((await sent).postDataJSON().repositoryIds).toEqual([repositories[0].id, repositories[2].id]);
});
