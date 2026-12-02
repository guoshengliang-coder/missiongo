import { versionedTestRequest } from "./testing-fixtures.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp } from "./app.js";
import { createAiAccessToken, type AdminAccountConfig } from "./admin-auth.js";
import { projectSessionTitle } from "./free-session-store.js";
import { AgentSessionStore } from "./agent-session-store.js";
import { ImplementationPlans } from "./implementation-plans.js";
import { MISSIONGO_SKILL_VERSION } from "@missiongo/contracts";

const apps: FastifyInstance[] = [];
const temporaryDirectories: string[] = [];
const accountsByApp = new WeakMap<FastifyInstance, AdminAccountConfig>();

function adminAccount(id = "account-test-1"): AdminAccountConfig {
  const salt = Buffer.from("missiongo-dispatch-salt");
  return {
    id,
    username: "mission-owner",
    passwordScrypt: `scrypt:${salt.toString("base64url")}:${scryptSync("correct horse", salt, 64).toString("base64url")}`,
    sessionSecret: "test-session-secret-that-is-not-used-in-production",
    cookieSecure: true,
  };
}

async function signedInApp(account: AdminAccountConfig = adminAccount(), aiProviderFetch?: typeof fetch) {
  const directory = await mkdtemp(join(tmpdir(), "missiongo-dispatch-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "missiongo.sqlite");
  const app = buildApp({
    databasePath,
    attachmentsPath: join(directory, "attachments"),
    adminAccount: account,
    ...(aiProviderFetch ? { aiProviderFetch } : {}),
  });
  apps.push(app);
  accountsByApp.set(app, account);
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: account.username, password: "correct horse" },
  });
  const cookie = login.headers["set-cookie"]!.split(";", 1)[0]!;
  return { app, cookie, databasePath };
}

async function readyItem(app: FastifyInstance, cookie: string, productName: string, keyPrefix: string) {
  const product = await app.inject({
    method: "POST",
    url: "/api/v1/products",
    headers: { cookie },
    payload: { name: productName, keyPrefix },
  });
  const productId = product.json<{ id: string }>().id;
  const item = await app.inject({
    method: "POST",
    url: "/api/v1/items",
    headers: { cookie },
    payload: {
      productId,
      status: "ready",
      type: "task",
      priority: "normal",
      title: `${keyPrefix} work`,
      description: "dispatch me",
      environment: { platform: "web" },
    },
  });
  if (item.statusCode !== 201) throw new Error(`item create failed: ${item.statusCode} ${item.body}`);
  return { productId, itemKey: item.json<{ key: string }>().key };
}

function loginToken(app: FastifyInstance, scopes: readonly string[] = ["missiongo:read", "missiongo:node"]): string {
  const account = accountsByApp.get(app)!;
  // The token is issued to an account, and the server resolves that id against
  // the accounts table on every request -- so it has to be the account the
  // bootstrap seed created, which reuses the configured id.
  const user = { id: account.id, username: account.username, role: "admin" as const };
  const credentialsAt = app.missionGoAccounts.credentialsStamp(app.missionGoAccounts.getAccount(account.id));
  return createAiAccessToken(account, user, credentialsAt, "mgc_macos_test", scopes).token;
}

async function register(
  app: FastifyInstance,
  token: string,
  payload: { installationId?: string; name?: string; hostname?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/node/register",
    headers: { authorization: `Bearer ${token}` },
    payload: {
      installationId: payload.installationId ?? randomUUID(),
      name: payload.name ?? "Mac mini",
      hostname: payload.hostname ?? "macbook-test",
    },
  });
}

/** A node as the macOS client creates one: sign in, then register this Mac. */
async function registeredNode(app: FastifyInstance, name = "Mac mini", installationId: string = randomUUID()) {
  const registered = await register(app, loginToken(app), { name, installationId });
  if (registered.statusCode !== 201) throw new Error(`register failed: ${registered.statusCode} ${registered.body}`);
  return registered.json<{ nodeId: string; token: string; name: string }>();
}

async function heartbeat(
  app: FastifyInstance,
  token: string,
  kind = "claude_code",
  repoCandidates: Array<{ path: string; name: string; lastUsedAt?: string }> = [],
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/node/heartbeat",
    headers: { authorization: `Bearer ${token}` },
    payload: {
      agents: [{
        kind, planApprovalProtocol: 1,
        version: "2.1.232",
        ready: true,
        skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" },
      }],
      clientVersion: "1.2.3",
      repoCandidates,
    },
  });
}

afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.close()));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Agent chat attachments", () => {
  const nodeHeaders = (token: string) => ({ authorization: `Bearer ${token}` });
  it("gates old nodes, binds original files to an attachment-only command, and scopes downloads", async () => {
    const { app, cookie } = await signedInApp();
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const node = await registeredNode(app);
    const otherNode = await registeredNode(app, "Other Mac");
    await heartbeat(app, node.token);
    await app.inject({ method: "PUT", url: "/api/v1/node/repos", headers: nodeHeaders(node.token),
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] } });
    const dispatch = await app.inject({ method: "POST", url: "/api/v1/dispatches", headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] } });
    expect(dispatch.statusCode).toBe(201);
    const dispatchId = dispatch.json<{ id: string }>().id;
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: nodeHeaders(node.token) });
    expect((await app.inject({ method: "POST", url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: nodeHeaders(node.token), payload: { status: "launched", sessionName: "Agent", sessionRef: randomUUID() } })).statusCode).toBe(204);
    const sessionId = (await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers: nodeHeaders(node.token) }))
      .json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    const uploadUrl = `/api/v1/agent-sessions/${sessionId}/attachments`;
    const payload = Buffer.from("photo bytes");
    const upload = () => versionedTestRequest(app, { method: "POST", url: uploadUrl, headers: { cookie,
      "content-type": "application/octet-stream", "x-missiongo-content-type": "image/png", "x-missiongo-filename": "photo.png" }, payload });
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } }))
      .json<{ canAttach: boolean }>().canAttach).toBe(false);
    expect((await upload()).statusCode).toBe(409);
    await app.inject({ method: "POST", url: "/api/v1/node/heartbeat", headers: nodeHeaders(node.token),
      payload: { agents: [{ kind: "claude_code", planApprovalProtocol: 1, version: "2.1.232", ready: true,
        skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" } }],
        supportsChatAttachments: true } });
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } }))
      .json<{ canAttach: boolean }>().canAttach).toBe(true);
    const saved = await upload();
    expect(saved.statusCode).toBe(201);
    const attachment = saved.json<{ id: string; sha256: string }>();
    expect(attachment.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
    expect((await app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie }, payload: { text: "", attachmentIds: [attachment.id, attachment.id] } })).statusCode).toBe(400);
    const command = await app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie }, payload: { text: "", attachmentIds: [attachment.id] } });
    expect(command.statusCode).toBe(201);
    expect(command.json()).toMatchObject({ text: "", attachments: [{ id: attachment.id, filename: "photo.png" }] });
    const oldPoll = (await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers: nodeHeaders(node.token) }))
      .json<{ sessions: Array<{ command?: unknown }> }>().sessions[0]!;
    expect(oldPoll.command).toBeUndefined();
    const nodeSession = (await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions",
      headers: { ...nodeHeaders(node.token), "x-missiongo-chat-attachments": "1" } }))
      .json<{ sessions: Array<{ command?: { attachments?: Array<{ id: string }> } }> }>().sessions[0]!;
    expect(nodeSession.command?.attachments).toMatchObject([{ id: attachment.id }]);
    const contentPath = `/api/v1/node/agent-sessions/${sessionId}/attachments/${attachment.id}/content`;
    expect((await versionedTestRequest(app, { method: "GET", url: contentPath, headers: nodeHeaders(node.token) })).body).toBe(payload.toString());
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/attachments/${attachment.id}/content`,
      headers: { cookie } })).body).toBe(payload.toString());
    expect((await versionedTestRequest(app, { method: "GET", url: contentPath, headers: nodeHeaders(otherNode.token) })).statusCode).toBe(404);
    expect((await versionedTestRequest(app, { method: "GET", url: contentPath, headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } }))
      .json<{ attachmentMessages: Array<{ attachments: Array<{ id: string }> }> }>().attachmentMessages[0]?.attachments)
      .toMatchObject([{ id: attachment.id }]);
  });
});

describe("Registering a Mac by signing in", () => {
  it("tells a revoked node from a replaced credential in the 401 (AND-290/291)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await readyItem(app, cookie, "Mission GO", "AND");
    expect((await heartbeat(app, node.token)).statusCode).toBe(200);

    // A stale credential -- what a newer sign-in on the same machine leaves
    // behind -- must not claim a console revocation nobody performed.
    const replaced = await heartbeat(app, "mgn_" + "a".repeat(43));
    expect(replaced.statusCode).toBe(401);
    expect(replaced.json()).toMatchObject({ code: "node_credential_replaced" });

    // A console revocation keeps its name.
    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/v1/nodes/${node.nodeId}`,
      headers: { cookie },
    });
    expect(revoked.statusCode).toBe(204);
    const afterRevoke = await heartbeat(app, node.token);
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json()).toMatchObject({ code: "node_revoked" });
  });

  it("keeps an agent with a dead MCP authorization off dispatches, and warns early instead (AND-289)", async () => {    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await readyItem(app, cookie, "Mission GO", "AND");

    const beat = (mcpAuth: unknown) => app.inject({
      method: "POST",
      url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        agents: [{
          kind: "claude_code", planApprovalProtocol: 1,
          version: "2.1.232",
          ready: true,
          skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" },
          ...(mcpAuth ? { mcpAuth } : {}),
        }],
        clientVersion: "1.2.3",
      },
    });
    const agents = async () => (await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } }))
      .json<{ nodes: Array<{ agents: Array<{ kind: string; ready: boolean; unavailableReason?: string; mcpAuth?: { state: string } }> }> }>()
      .nodes[0]!.agents.find((agent) => agent.kind === "claude_code")!;

    // Expired: the session would die on its first MCP call, so it is not ready.
    expect((await beat({ state: "invalid", checkedAt: new Date().toISOString() })).statusCode).toBe(200);
    let reported = await agents();
    expect(reported.ready).toBe(false);
    expect(reported.unavailableReason).toContain("authorization has expired");
    expect(reported.mcpAuth?.state).toBe("invalid");

    // Expiring soon still works today: a warning, not a block.
    expect((await beat({ state: "expiring", expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), checkedAt: new Date().toISOString() })).statusCode).toBe(200);
    reported = await agents();
    expect(reported.ready).toBe(true);
    expect(reported.mcpAuth?.state).toBe("expiring");

    // Unknown and absent both leave dispatching exactly as it was.
    expect((await beat({ state: "unknown", checkedAt: new Date().toISOString() })).statusCode).toBe(200);
    expect((await agents()).ready).toBe(true);
    expect((await beat(null)).statusCode).toBe(200);
    expect((await agents()).ready).toBe(true);
  });

  it("carries the account's live AI authorizations on the heartbeat (AND-306)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);

    // A PAT the node's agents might be holding somewhere on this Mac.
    const pat = app.missionGoAccounts.createPersonalAccessToken({
      accountId: (await app.inject({ method: "GET", url: "/api/v1/bootstrap", headers: { cookie } }))
        .json<{ user: { id: string } }>().user.id,
      name: "opencode inline",
      scopes: ["missiongo:read", "missiongo:write"],
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    });

    const beat = await heartbeat(app, node.token);
    expect(beat.statusCode).toBe(200);
    const authorizations = beat.json<{ authorizations: Array<{ id: string; expiresAt: string; kind?: string; name?: string; tokenHash?: string }> }>()
      .authorizations;
    const listed = authorizations.find((authorization) => authorization.id === pat.id);
    // Enough for the node to match a locally hashed token and learn its
    // expiry; the plaintext never travels and OAuth rows carry no hash.
    expect(listed).toMatchObject({ kind: "pat", name: "opencode inline" });
    expect(listed?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(listed!.expiresAt)).toBeGreaterThan(Date.now());
    expect(authorizations.every((authorization) => authorization.tokenHash === undefined || /^[0-9a-f]{64}$/.test(authorization.tokenHash))).toBe(true);
  });

  it("trades a login carrying the node scope for a machine credential", async () => {
    const { app } = await signedInApp();
    const registered = await register(app, loginToken(app), { name: "Mac mini" });
    expect(registered.statusCode).toBe(201);
    expect(registered.json<{ token: string }>().token.startsWith("mgn_")).toBe(true);
  });

  it("refuses no token, a login without the node scope, and a node credential", async () => {
    const { app } = await signedInApp();
    expect((await register(app, "")).statusCode).toBe(401);
    // A login granted for an AI to read and write items does not also sign this
    // Mac up to receive work.
    expect((await register(app, loginToken(app, ["missiongo:read", "missiongo:write"]))).statusCode).toBe(401);

    const node = await registeredNode(app);
    expect((await register(app, node.token)).statusCode).toBe(401);
  });

  it("finds the same Mac on a second login and retires its old credential", async () => {
    const { app, cookie } = await signedInApp();
    const installationId = randomUUID();
    const first = await registeredNode(app, "Mac mini", installationId);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${first.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    await app.inject({ method: "PATCH", url: `/api/v1/nodes/${first.nodeId}`, headers: { cookie }, payload: { name: "办公室 Mac mini" } });

    const second = await registeredNode(app, "Mac mini", installationId);
    expect(second.nodeId).toBe(first.nodeId);
    // A name set in the console belongs to the person who set it.
    expect(second.name).toBe("办公室 Mac mini");
    expect((await heartbeat(app, first.token)).statusCode).toBe(401);
    expect((await heartbeat(app, second.token)).json()).toMatchObject({
      repos: [{ repoPath: "/Users/dev/Projects/missiongo" }],
    });

    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    expect(nodes.json<{ nodes: unknown[] }>().nodes).toHaveLength(1);
  });

  it("answers every heartbeat with the current product list", async () => {
    // The client polls this every 30 seconds whether or not its menu is open.
    // Before it carried the products, a product created in the console only
    // reached the machine when someone quit the client and opened it again.
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await readyItem(app, cookie, "Mission GO", "AND");
    expect((await heartbeat(app, node.token)).json()).toMatchObject({
      products: [{ keyPrefix: "AND", name: "Mission GO" }],
      expectedSkillVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });

    await readyItem(app, cookie, "HitGO", "HIG");
    const after = (await heartbeat(app, node.token)).json<{ products: Array<{ keyPrefix: string }> }>();
    expect(after.products.map((product) => product.keyPrefix).sort()).toEqual(["AND", "HIG"]);
  });

  it("brings a revoked Mac back on the next login, with a new credential only", async () => {
    const { app, cookie } = await signedInApp();
    const installationId = randomUUID();
    const node = await registeredNode(app, "Mac mini", installationId);
    expect((await app.inject({ method: "DELETE", url: `/api/v1/nodes/${node.nodeId}`, headers: { cookie } })).statusCode).toBe(204);
    expect((await heartbeat(app, node.token)).statusCode).toBe(401);

    const again = await registeredNode(app, "Mac mini", installationId);
    expect(again.nodeId).toBe(node.nodeId);
    expect((await heartbeat(app, again.token)).statusCode).toBe(200);
    expect((await heartbeat(app, node.token)).statusCode).toBe(401);
  });

  it("gives a different installation its own node", async () => {
    const { app } = await signedInApp();
    const one = await registeredNode(app, "Mac mini");
    const two = await registeredNode(app, "MacBook");
    expect(one.nodeId).not.toBe(two.nodeId);
  });

  it("no longer offers pairing codes", async () => {
    const { app, cookie } = await signedInApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/nodes/pairing-codes",
      headers: { cookie },
      payload: { name: "Mac mini" },
    });
    expect(created.statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/v1/node/pair", payload: { code: "x" } })).statusCode).toBe(404);
  });
});

describe("The macOS client's sign-in, end to end", () => {
  it("registers a client, signs in with the node scope, and trades the login for a machine", async () => {
    // The whole flow the client runs, against the real OAuth routes: a loopback
    // redirect registered per attempt, PKCE S256, a form-encoded token exchange,
    // then registration. It is the one path a person takes to join a Mac.
    const directory = await mkdtemp(join(tmpdir(), "missiongo-client-login-"));
    temporaryDirectories.push(directory);
    const account = adminAccount();
    const app = buildApp({
      databasePath: join(directory, "missiongo.sqlite"),
      attachmentsPath: join(directory, "attachments"),
      adminAccount: account,
      publicOrigin: "https://missiongo.test",
    });
    apps.push(app);
    const redirectUri = "http://127.0.0.1:53086/callback";

    const client = await app.inject({
      method: "POST",
      url: "/oauth/register",
      payload: { client_name: "MissionGo macOS", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" },
    });
    expect(client.statusCode).toBe(201);
    const clientId = client.json<{ client_id: string }>().client_id;

    const verifier = "v".repeat(64);
    const authorize = await app.inject({
      method: "GET",
      url: "/oauth/authorize",
      query: {
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        state: "client-state",
        scope: "missiongo:read missiongo:node",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      },
    });
    expect(authorize.statusCode).toBe(200);
    // The person is told what signing in here grants.
    expect(authorize.body).toContain("把这台 Mac 登记为你的设备");
    const requestToken = /name="request" value="([^"]+)"/.exec(authorize.body)?.[1];

    const approved = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ request: requestToken!, username: account.username, password: "correct horse" }).toString(),
    });
    expect(approved.statusCode).toBe(302);
    const callback = new URL(approved.headers.location!);
    expect(callback.searchParams.get("state")).toBe("client-state");

    const exchanged = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(exchanged.statusCode).toBe(200);
    const accessToken = exchanged.json<{ access_token: string; scope: string }>();
    expect(accessToken.scope).toContain("missiongo:node");

    const registered = await register(app, accessToken.access_token, { name: "Mac mini" });
    expect(registered.statusCode).toBe(201);
    const token = registered.json<{ token: string }>().token;
    expect((await heartbeat(app, token)).statusCode).toBe(200);
  });
});

describe("A machine's nickname (AND-39)", () => {
  const nodeHeaders = (token: string) => ({ authorization: `Bearer ${token}` });

  it("is called by its device name until someone gives it a nickname", async () => {
    const { app, cookie } = await signedInApp();
    await registeredNode(app, "Macbook-M5");
    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    const node = nodes.json<{ nodes: Array<Record<string, unknown>> }>().nodes[0]!;
    expect(node).toMatchObject({ name: "Macbook-M5", deviceName: "Macbook-M5" });
    expect(node.nickname).toBeUndefined();
  });

  it("is one field, set from the client and seen in the console, and cleared back to the device name", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app, "Macbook-M5");

    const set = await app.inject({
      method: "PATCH",
      url: "/api/v1/node/me",
      headers: nodeHeaders(node.token),
      payload: { nickname: "  办公室 Mac mini  " },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ node: { name: "办公室 Mac mini", nickname: "办公室 Mac mini", deviceName: "Macbook-M5" } });

    const listed = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    expect(listed.json<{ nodes: Array<{ name: string }> }>().nodes[0]!.name).toBe("办公室 Mac mini");

    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/v1/nodes/${node.nodeId}`,
      headers: { cookie },
      payload: { nickname: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ name: "Macbook-M5", deviceName: "Macbook-M5" });
    expect(cleared.json<Record<string, unknown>>().nickname).toBeUndefined();
  });

  it("still accepts a rename sent as name, from a console page loaded before this change", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app, "Macbook-M5");
    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/v1/nodes/${node.nodeId}`,
      headers: { cookie },
      payload: { name: "Mac mini" },
    });
    expect(renamed.json()).toMatchObject({ name: "Mac mini", nickname: "Mac mini", deviceName: "Macbook-M5" });
  });

  it("refuses a nickname too long for a session name, or one with a line break", async () => {
    const { app } = await signedInApp();
    const node = await registeredNode(app);
    for (const nickname of ["x".repeat(41), "Mac\nmini"]) {
      const refused = await app.inject({
        method: "PATCH",
        url: "/api/v1/node/me",
        headers: nodeHeaders(node.token),
        payload: { nickname },
      });
      expect(refused.statusCode).toBe(400);
    }
  });

  it("survives signing in again, while the device name follows the Mac", async () => {
    const { app } = await signedInApp();
    const installationId = randomUUID();
    const node = await registeredNode(app, "Macbook-M5", installationId);
    await app.inject({ method: "PATCH", url: "/api/v1/node/me", headers: nodeHeaders(node.token), payload: { nickname: "主力机" } });

    const again = await registeredNode(app, "Liang's MacBook Pro", installationId);
    expect(again.name).toBe("主力机");
    const me = await app.inject({ method: "GET", url: "/api/v1/node/me", headers: nodeHeaders(again.token) });
    expect(me.json()).toMatchObject({ node: { name: "主力机", nickname: "主力机", deviceName: "Liang's MacBook Pro" } });
  });

  it("names the machine in the job it pulls and in the dispatch record", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app, "Macbook-M5");
    await heartbeat(app, node.token);
    await app.inject({ method: "PATCH", url: "/api/v1/node/me", headers: nodeHeaders(node.token), payload: { nickname: "Mac mini" } });
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: "/api/v1/node/repos",
      headers: nodeHeaders(node.token),
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const dispatch = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(dispatch.json()).toMatchObject({ nodeName: "Mac mini" });

    const job = await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: nodeHeaders(node.token) });
    expect(job.json()).toMatchObject({ nodeName: "Mac mini", itemKeys: [mission.itemKey] });
  });
});

describe("Dispatching the same item twice", () => {
  const nodeHeaders = (token: string) => ({ authorization: `Bearer ${token}` });
  async function mappedNode(app: FastifyInstance, cookie: string, name = "Mac mini") {
    const node = await registeredNode(app, name);
    await heartbeat(app, node.token);
    return node;
  }

  async function dispatchTo(
    app: FastifyInstance,
    cookie: string,
    nodeId: string,
    itemKeys: string[],
    force?: boolean,
  ) {
    return app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId, agentKind: "claude_code", mode: "plan", itemKeys, ...(force === undefined ? {} : { force }) },
    });
  }

  async function setup() {
    const { app, cookie, databasePath } = await signedInApp();
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const mini = await mappedNode(app, cookie, "Mac mini");
    const laptop = await mappedNode(app, cookie, "MacBook");
    for (const node of [mini, laptop]) {
      await app.inject({
        method: "PUT",
        url: "/api/v1/node/repos",
        headers: { authorization: `Bearer ${node.token}` },
        payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
      });
    }
    return { app, cookie, databasePath, mission, mini, laptop };
  }

  async function currentView(f: Awaited<ReturnType<typeof setup>>) {
    const list = (await f.app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie: f.cookie } })).json();
    const detail = (await f.app.inject({ method: "GET", url: `/api/v1/items/${f.mission.itemKey}/dispatches`, headers: { cookie: f.cookie } })).json();
    expect(detail.current).toEqual(list.current.find((entry: { itemKey: string }) => entry.itemKey === f.mission.itemKey));
    return detail;
  }

  async function launchAttempt(f: Awaited<ReturnType<typeof setup>>, node = f.mini, force = false) {
    const response = await dispatchTo(f.app, f.cookie, node.nodeId, [f.mission.itemKey], force);
    expect(response.statusCode, response.body).toBe(201);
    const id = response.json<{ id: string }>().id;
    await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: nodeHeaders(node.token) });
    const launched = await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${id}/result`,
      headers: nodeHeaders(node.token), payload: { status: "launched", sessionName: "current attempt", sessionRef: randomUUID() } });
    expect(launched.statusCode).toBe(204);
    return id;
  }

  it("reuses a network request but keeps deliberate parallel requests independent", async()=>{
    const {app,cookie,mission,mini}=await setup();
    const payload={nodeId:mini.nodeId,agentKind:"claude_code",mode:"plan",itemKeys:[mission.itemKey],idempotencyKey:randomUUID()};
    const send=(data=payload)=>app.inject({method:"POST",url:"/api/v1/dispatches",headers:{cookie},payload:data});
    const first=await send(),retry=await send();
    expect(first.statusCode).toBe(201);expect(retry.json().id).toBe(first.json().id);
    expect((await send({...payload,mode:"default"})).statusCode).toBe(409);
    const next=await send({...payload,idempotencyKey:randomUUID()});
    expect(next.statusCode).toBe(201);expect(next.json().id).not.toBe(first.json().id);
    const history=await app.inject({method:"GET",url:`/api/v1/items/${mission.itemKey}/dispatches`,headers:{cookie}});
    expect(history.json().dispatches.filter((d:{status:string})=>d.status==="queued")).toHaveLength(2);
  });

  it("exposes a current startup failure with its own reason, and keeps all history outside active stages", async () => {
    const f = await setup();
    const id = (await dispatchTo(f.app, f.cookie, f.mini.nodeId, [f.mission.itemKey])).json<{ id: string }>().id;
    await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: nodeHeaders(f.mini.token) });
    await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${id}/result`, headers: nodeHeaders(f.mini.token),
      payload: { status: "failed", error: "startup reason" } });
    expect((await currentView(f)).current).toMatchObject({ dispatchId: id, itemStatus: "ready", issue: { kind: "dispatch", reason: "startup reason" } });
    const db = new DatabaseSync(f.databasePath);
    try {
      for (const status of ["inbox", "development_complete", "pending_verification", "done", "cancelled", "on_hold"]) {
        db.prepare("UPDATE work_items SET status=? WHERE item_key=?").run(status, f.mission.itemKey);
        const view = await currentView(f);
        expect(view.current, status).toBeUndefined();
        expect(view.dispatches).toHaveLength(1);
        expect(view.dispatches[0]).toMatchObject({ id, status: "failed", error: "startup reason" });
      }
    } finally { db.close(); }
  });

  it("never attaches a failed old session to a newer attempt, including same-millisecond attempts", async () => {
    const f = await setup();
    const old = await launchAttempt(f);
    const db = new DatabaseSync(f.databasePath);
    try {
      db.prepare("UPDATE agent_sessions SET status='failed',last_error='old session error' WHERE dispatch_id=?").run(old);
      expect((await currentView(f)).current).toMatchObject({ dispatchId: old, issue: { kind: "execution", reason: "old session error" } });
      // Model a duplicate attempt retained from before the stricter redispatch guard.
      db.prepare("UPDATE dispatches SET status='failed' WHERE id=?").run(old);
      const nextResponse = await dispatchTo(f.app, f.cookie, f.laptop.nodeId, [f.mission.itemKey], true);
      expect(nextResponse.statusCode, nextResponse.body).toBe(201);
      const next = nextResponse.json<{ id: string }>().id;
      db.prepare("UPDATE dispatches SET status='launched' WHERE id=?").run(old);
      db.prepare("UPDATE dispatches SET created_at=(SELECT created_at FROM dispatches WHERE id=?) WHERE id=?").run(old, next);
      expect((await currentView(f)).current).toMatchObject({ dispatchId: next, status: "queued" });
      expect((await currentView(f)).current.issue).toBeUndefined();
      await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: nodeHeaders(f.laptop.token) });
      await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${next}/result`, headers: nodeHeaders(f.laptop.token),
        payload: { status: "failed", error: "new startup error" } });
      expect((await currentView(f)).current).toMatchObject({ dispatchId: next, issue: { kind: "dispatch", reason: "new startup error" } });
    } finally { db.close(); }
  });

  it("uses the explicitly claimed dispatch, and distinguishes execution failure from waiting or simple unavailability", async () => {
    const f = await setup();
    const owned = await launchAttempt(f);
    const seed = new DatabaseSync(f.databasePath);
    seed.prepare("UPDATE dispatches SET status='failed' WHERE id=?").run(owned);
    const newer = await launchAttempt(f, f.laptop, true);
    seed.prepare("UPDATE dispatches SET status='launched' WHERE id=?").run(owned);
    seed.close();
    f.app.missionGoStore.claimWorkItem({ itemKey: f.mission.itemKey, agentId: "codex", dispatchId: owned,
      attribution: { accountId: accountsByApp.get(f.app)!.id }, idempotencyKey: "explicit-claim" });
    const timeline = f.app.missionGoStore.getTimeline(f.mission.itemKey);
    expect(timeline.find(event => event.toStatus === "in_progress")?.payload.dispatchId).toBe(owned);
    const db = new DatabaseSync(f.databasePath);
    try {
      db.prepare("UPDATE agent_sessions SET status='failed',last_error='unrelated newer error' WHERE dispatch_id=?").run(newer);
      for (const [status, error, expected] of [
        ["failed", "owned error", true], ["failed", null, true],
        ["unavailable", "sync failed", true], ["unavailable", null, false],
        ["active", null, false], ["idle", null, false], ["suspended", null, false], ["stalled", null, false],
      ] as const) {
        db.prepare("UPDATE agent_sessions SET status=?,last_error=? WHERE dispatch_id=?").run(status, error, owned);
        const current = (await currentView(f)).current;
        expect(current.dispatchId).toBe(owned);
        expect(Boolean(current.issue), status).toBe(expected);
        if (expected) expect(current.issue).toEqual({ kind: status === "unavailable" ? "synchronization" : "execution", ...(error ? { reason: error } : {}) });
      }
      const handlers = (await f.app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie: f.cookie } })).json().handlers;
      expect(handlers[0].dispatchId).toBe(owned);
    } finally { db.close(); }
  });

  it("does not resurrect an earlier failure after a manual claim and return, even with identical timestamps", async () => {
    const f = await setup();
    const old = await launchAttempt(f);
    const db = new DatabaseSync(f.databasePath);
    try {
      db.prepare("UPDATE agent_sessions SET status='failed',last_error='old cycle error' WHERE dispatch_id=?").run(old);
      for (const [to, reason] of [["in_progress", "claim"], ["ready", "manual_override"]]) {
        const moved = await versionedTestRequest(f.app, { method: "POST", url: `/api/v1/items/${f.mission.itemKey}/transitions`, headers: { cookie: f.cookie },
          payload: { to, reason: ["development_complete","pending_verification"].includes(to) ? "manual_override" : reason, note: "new work round" } });
        expect(moved.statusCode, moved.body).toBe(200);
        expect((await currentView(f)).current).toBeUndefined();
      }
      db.prepare("UPDATE work_item_events SET created_at='2026-01-01T00:00:00.000Z' WHERE item_id=(SELECT id FROM work_items WHERE item_key=?)").run(f.mission.itemKey);
      db.prepare("UPDATE dispatches SET created_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(old);
      expect((await currentView(f)).current).toBeUndefined();
      expect((await currentView(f)).dispatches[0].id).toBe(old);
      db.prepare("UPDATE dispatches SET status='failed' WHERE id=?").run(old);
      db.prepare("UPDATE item_executions SET status='completed' WHERE item_id=(SELECT id FROM work_items WHERE item_key=?)").run(f.mission.itemKey);
      const retryResponse = await dispatchTo(f.app, f.cookie, f.laptop.nodeId, [f.mission.itemKey]);
      expect(retryResponse.statusCode, retryResponse.body).toBe(201);
      const retry = retryResponse.json<{ id: string }>().id;
      expect((await currentView(f)).current).toMatchObject({ dispatchId: retry, status: "queued" });
    } finally { db.close(); }
  });

  it("refuses an item already dispatched and not yet claimed, to any machine", async () => {
    // An item stays ready until its session claims it — in plan mode, hours
    // later. A second dispatch in that window meant two sessions on one item.
    const { app, cookie, mission, mini, laptop } = await setup();
    expect((await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).statusCode).toBe(201);

    for (const target of [mini, laptop]) {
      const again = await dispatchTo(app, cookie, target.nodeId, [mission.itemKey]);
      expect(again.statusCode).toBe(201);
      expect(again.json().itemKeys).toContain(mission.itemKey);
    }
  });

  it("dispatches again when told the earlier session is gone, cancelling one never picked up", async () => {
    const { app, cookie, mission, mini, laptop } = await setup();
    const first = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();

    const forced = await dispatchTo(app, cookie, laptop.nodeId, [mission.itemKey], true);
    expect(forced.statusCode).toBe(201);

    const history = await app.inject({ method: "GET", url: `/api/v1/items/${mission.itemKey}/dispatches`, headers: { cookie } });
    const byId = new Map(history.json<{ dispatches: Array<{ id: string; status: string; error?: string }> }>().dispatches.map((d) => [d.id, d]));
    // A deliberate parallel request preserves the original queue for its own node.
    expect(byId.get(first.id)).toMatchObject({ status: "queued" });
    expect((await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${mini.token}` },
    })).statusCode).toBe(200);
  });

  it("leaves a dispatch already handed to its machine alone, since it cannot be recalled", async () => {
    const { app, cookie, mission, mini, laptop } = await setup();
    const first = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });

    expect((await dispatchTo(app, cookie, laptop.nodeId, [mission.itemKey], true)).statusCode).toBe(201);
    const history = await app.inject({ method: "GET", url: `/api/v1/items/${mission.itemKey}/dispatches`, headers: { cookie } });
    const earlier = history.json<{ dispatches: Array<{ id: string; status: string }> }>().dispatches.find((d) => d.id === first.id);
    expect(earlier?.status).toBe("delivered");
  });

  it("shows a delivery without a launch result as abnormal and retries only after confirmation", async () => {
    const { app, cookie, databasePath, mission, mini } = await setup();
    const first = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });

    const earlyRetry = await app.inject({ method: "POST", url: `/api/v1/dispatches/${first.id}/retry`, headers: { cookie } });
    expect(earlyRetry.statusCode).toBe(409);
    const database = new DatabaseSync(databasePath);
    database.prepare("UPDATE dispatches SET delivered_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 11 * 60_000).toISOString(), first.id);
    database.close();

    const listed = await app.inject({ method: "GET", url: `/api/v1/agent-sessions?productId=${mission.productId}`, headers: { cookie } });
    expect(listed.json()).toMatchObject({ sessions: [{ dispatchId: first.id, status: "failed", canRetry: true }] });
    const retried = await app.inject({ method: "POST", url: `/api/v1/dispatches/${first.id}/retry`, headers: { cookie } });
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toMatchObject({ status: "queued", itemKeys: [mission.itemKey] });
    const lateReport = await app.inject({
      method: "POST", url: `/api/v1/node/dispatches/${first.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: { status: "launched", sessionName: "late Codex session" },
    });
    expect(lateReport.statusCode).toBe(409);
    const retryId = retried.json<{ id: string }>().id;
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reported = await app.inject({
        method: "POST", url: `/api/v1/node/dispatches/${retryId}/result`,
        headers: { authorization: `Bearer ${mini.token}` },
        payload: { status: "launched", sessionName: "new Codex session", sessionRef: "new-thread" },
      });
      expect(reported.statusCode).toBe(204);
    }
    const afterLaunch = await app.inject({ method: "GET", url: `/api/v1/agent-sessions?productId=${mission.productId}`, headers: { cookie } });
    expect(afterLaunch.json<{ sessions: Array<{ agentSessionId?: string }> }>().sessions.filter((session) => session.agentSessionId)).toHaveLength(1);
  });

  it("does not block after a dispatch failed", async () => {
    const { app, cookie, mission, mini } = await setup();
    const first = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${first.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: { status: "failed", error: "目录未信任" },
    });

    const failed = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    expect(failed.json()).toMatchObject({
      active: [],
      latest: [{ dispatchId: first.id, itemKey: mission.itemKey, status: "failed" }],
    });

    expect((await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).statusCode).toBe(201);
    const retried = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    expect(retried.json()).toMatchObject({
      active: [{ itemKey: mission.itemKey, status: "queued" }],
      latest: [{ itemKey: mission.itemKey, status: "queued" }],
    });
  });

  it.each(["failed", "retry"] as const)("accepts daemon environment %s results and preserves the startup reason", async (status) => {
    const { app, cookie, mission, mini } = await setup();
    const { id } = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    const headers = { authorization: `Bearer ${mini.token}` };
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
    expect((await app.inject({ method: "POST", url: `/api/v1/node/dispatches/${id}/result`, headers,
      payload: { status, failureCode: "daemon_environment", failureStage: "preflight",
        error: "Daemon environment differs; active sessions prevent restart", ...(status === "retry" ? { retryAfterSeconds: 30 } : {}) },
    })).statusCode).toBe(204);
    const history = await app.inject({ method: "GET", url: `/api/v1/items/${mission.itemKey}/dispatches`, headers: { cookie } });
    expect(history.json()).toMatchObject({ dispatches: [{ id, status: status === "retry" ? "queued" : "failed",
      failureCode: "daemon_environment", error: "Daemon environment differs; active sessions prevent restart" }] });
    expect((await app.inject({ method: "GET", url: `/api/v1/items/${mission.itemKey}`, headers: { cookie } })).json()).toMatchObject({ status: "ready" });
  });

  it("retains rejected receipts without claiming a launch, scopes them to the node, and clears them on recovery", async () => {
    const { app, cookie, mission, mini, laptop } = await setup();
    const { id } = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    const headers = { authorization: `Bearer ${mini.token}` };
    const resultUrl = `/api/v1/node/dispatches/${id}/result`;
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
    const payload = { status: "failed", failureCode: "future_failure", error: "Original startup failure" };
    expect((await versionedTestRequest(app, { method: "POST", url: resultUrl,
      headers: { authorization: `Bearer ${laptop.token}` }, payload })).statusCode).toBe(404);
    const history = () => app.inject({ method: "GET", url: `/api/v1/items/${mission.itemKey}/dispatches`, headers: { cookie } });
    expect((await history()).body).not.toContain("resultRejection");
    expect((await versionedTestRequest(app, { method: "POST", url: resultUrl, headers, payload })).statusCode).toBe(400);
    const rejected = (await history()).json().dispatches[0];
    expect(rejected).toMatchObject({ status: "delivered", diagnosticSnapshot: { resultRejection: {
      launchError: "Original startup failure", reason: "Unsupported dispatch failure code.", receivedAt: expect.any(String),
    } } });
    expect(rejected.error).toContain("Original startup failure");
    expect(rejected.agentSessionId).toBeUndefined();
    const sessions = () => app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie } });
    expect((await sessions()).json()).toMatchObject({ sessions: [{ dispatchId: id, dispatchStatus: "delivered",
      dispatchResultRejected: true, status: "failed", retryable: false, lastError: expect.stringContaining("Original startup failure") }] });
    // Malformed fields are also retained, even before recordDispatchResult is reached.
    expect((await versionedTestRequest(app, { method: "POST", url: resultUrl, headers,
      payload: { status: "retry", retryAfterSeconds: 1, error: "Retry could not start" } })).statusCode).toBe(400);
    expect((await history()).body).toContain("Retry could not start");
    expect((await versionedTestRequest(app, { method: "POST", url: resultUrl, headers,
      payload: { status: "launched", sessionName: "Recovered", sessionUrl: "codex://threads/recovered-thread", sessionRef: "recovered-thread" },
    })).statusCode).toBe(204);
    const recovered = (await history()).json().dispatches[0];
    expect(recovered.status).toBe("launched");
    expect(recovered.error).toBeUndefined();
    expect(recovered.diagnosticSnapshot.resultRejection).toBeUndefined();
    expect((await sessions()).json().sessions[0].dispatchResultRejected).toBeUndefined();
    // A late malformed receipt cannot overwrite the accepted result.
    expect((await versionedTestRequest(app, { method: "POST", url: resultUrl, headers, payload })).statusCode).toBe(400);
    expect((await history()).body).not.toContain("resultRejection");
  });

  it("requeues a transient node failure with backoff and preserves MCP diagnostics", async () => {
    const { app, cookie, mission, mini } = await setup();
    const dispatch = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({
      method: "POST", url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${mini.token}` },
    });
    const reported = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatch.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: {
        status: "retry", retryAfterSeconds: 30, error: "MissionGo MCP startup timed out",
        failureCode: "mcp_timeout", failureStage: "mcp",
        diagnosticSnapshot: {
          mcp: {
            threadId: "thread-1", name: "missiongo", startupStatus: "failed",
            runtimeStatus: "starting", error: "MCP client startup timed out",
            observedAt: "2026-09-23T00:00:00Z",
          },
        },
      },
    });
    expect(reported.statusCode).toBe(204);

    // It is queued for the same node, but cannot hot-loop before the backoff.
    const immediate = await app.inject({
      method: "POST", url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${mini.token}` },
    });
    expect(immediate.statusCode).toBe(204);
    const history = await app.inject({
      method: "GET", url: `/api/v1/items/${mission.itemKey}/dispatches`, headers: { cookie },
    });
    expect(history.json()).toMatchObject({ dispatches: [{
      id: dispatch.id, status: "queued", error: "MissionGo MCP startup timed out",
      failureCode: "mcp_timeout", failureStage: "mcp",
      diagnosticSnapshot: { mcp: { threadId: "thread-1", name: "missiongo", runtimeStatus: "starting" } },
    }] });
  });

  it("stops warning once an item is claimed, but the row still says where it went (AND-216)", async () => {
    const { app, cookie, mission, mini } = await setup();
    await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey]);

    const active = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    expect(active.json()).toMatchObject({
      active: [{ itemKey: mission.itemKey, nodeName: "Mac mini", agentKind: "claude_code", status: "queued" }],
      latest: [{ itemKey: mission.itemKey, nodeName: "Mac mini", agentKind: "claude_code", status: "queued" }],
    });

    // The session claims the item: it is no longer ready, so there is nothing to warn about.
    const claimed = await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "in_progress", reason: "claim" },
    });
    expect(claimed.json<{ status: string }>().status).toBe("in_progress");
    const after = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    expect(after.json()).toMatchObject({
      active: [],
      // Presentation, not a conflict: the row still names the machine and agent
      // even though the item has moved on (AND-216).
      latest: [{ itemKey: mission.itemKey, nodeName: "Mac mini", agentKind: "claude_code", status: "queued" }],
      handlers: [],
    });
  });

  it("names the agent behind an in-progress item once its session claims (AND-163)", async () => {
    const { app, cookie, mission, mini } = await setup();
    const dispatch = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatch.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: { status: "launched" },
    });
    app.missionGoStore.claimWorkItem({
      itemKey: mission.itemKey,
      agentId: "claude-code@Macbook",
      idempotencyKey: "claim-handler-1",
    });

    const active = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    expect(active.json()).toMatchObject({
      active: [],
      latest: [{ itemKey: mission.itemKey, nodeName: "Mac mini", agentKind: "claude_code", status: "launched" }],
      handlers: [{ itemKey: mission.itemKey, nodeName: "Mac mini", agentKind: "claude_code" }],
    });
  });

  it("does not credit an agent when a person starts work on an unclaimed launch", async () => {
    const { app, cookie, mission, mini } = await setup();
    const dispatch = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatch.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: { status: "launched" },
    });
    // The launch is still unclaimed when the person picks the item up themselves.
    const started = await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "in_progress", reason: "claim" },
    });
    expect(started.json<{ status: string }>().status).toBe("in_progress");

    const active = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    // No handler: the person, not the agent, took this on. The row still says
    // where the launch went, which is a fact about the hand-off (AND-216).
    expect(active.json()).toMatchObject({
      active: [],
      latest: [{ itemKey: mission.itemKey, status: "launched" }],
      handlers: [],
    });
  });

  it("dispatches an item sent back by a failed verification without force", async () => {
    // The first dispatch stays `launched` for good. Once its session claimed the
    // item, that dispatch is spent, even though the item is ready again.
    const { app, cookie, mission, mini } = await setup();
    const first = (await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).json<{ id: string }>();
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${first.id}/result`,
      headers: { authorization: `Bearer ${mini.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}` },
    });
    for (const [to, reason] of [["in_progress", "claim"], ["development_complete", "resolution_submitted"], ["pending_verification", "release_verified"], ["ready", "verification_failed"]]) {
      const moved = await versionedTestRequest(app, {
        method: "POST",
        url: `/api/v1/items/${mission.itemKey}/transitions`,
        headers: { cookie },
        payload: { to, reason: ["development_complete","pending_verification"].includes(to) ? "manual_override" : reason, note: "按钮在暗色模式下看不见" },
      });
      expect(moved.statusCode, moved.body).toBe(200);
    }

    const active = await app.inject({ method: "GET", url: "/api/v1/dispatches/active", headers: { cookie } });
    // The spent dispatch is not a conflict -- `active` is empty and a re-dispatch
    // needs no force -- but it stays the last hand-off the row reports (AND-216).
    expect(active.json()).toMatchObject({
      active: [],
      latest: [{ itemKey: mission.itemKey, status: "launched" }],
      handlers: [],
    });
    expect((await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).statusCode).toBe(201);
    const observed=new AgentSessionStore(app.missionGoStore.database).createForDispatch({dispatchId:first.id,nodeId:mini.nodeId,sessionRef:"source-finished-before-rework"});
    app.missionGoStore.database.connection.prepare("UPDATE agent_sessions SET status='idle',turn_state_json='{}' WHERE id=?").run(observed);
    app.missionGoStore.database.connection.prepare("UPDATE item_executions SET status='completed' WHERE item_id=(SELECT id FROM work_items WHERE item_key=?)").run(mission.itemKey);
    expect((await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey])).statusCode).toBe(201);

    // The machine hears that this is a second session, and on reworked work.
    const again = await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${mini.token}` } });
    expect(again.json()).toMatchObject({ itemKeys: [mission.itemKey], round: 2, reworkItemKeys: [mission.itemKey] });
  });

  it("ignores replaced queues in rounds and protects an already delivered item in a new batch", async () => {
    const { app, cookie, mission, mini, laptop } = await setup();
    const other = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: mission.productId, status: "ready", type: "task", priority: "normal",
        title: "fresh", description: "never dispatched", environment: { platform: "web" },
      },
    });
    const fresh = other.json<{ key: string }>().key;
    const claim = (token: string) => app.inject({
      method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${token}` },
    });

    // Queued on the Mac mini, then replaced before it was picked up: cancelled, no session.
    await dispatchTo(app, cookie, mini.nodeId, [mission.itemKey]);
    await dispatchTo(app, cookie, laptop.nodeId, [mission.itemKey], true);
    expect((await claim(laptop.token)).json()).toMatchObject({ round: 1, reworkItemKeys: [] });

    // Other delivered work does not block this independent batch.
    const refused = await dispatchTo(app, cookie, mini.nodeId, [fresh, mission.itemKey], true);
    expect(refused.statusCode).toBe(201);
    expect((await claim(mini.token)).statusCode).toBe(200);
  });
});

describe("The client's own view of its Mac", () => {
  it("shows its node, its mapping and the products it can map", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");

    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/node/repos",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    expect(saved.statusCode).toBe(200);

    const me = await app.inject({ method: "GET", url: "/api/v1/node/me", headers: { authorization: `Bearer ${node.token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      node: { id: node.nodeId, online: true },
      repos: [{ productId: mission.productId, productKey: "AND", repoPath: "/Users/dev/Projects/missiongo" }],
      products: [{ id: mission.productId, keyPrefix: "AND", name: "Mission GO" }],
    });

    // The console sees the mapping the client saved.
    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    expect(nodes.json<{ nodes: Array<{ repos: unknown[] }> }>().nodes[0]!.repos).toHaveLength(1);
  });

  it("refuses a relative path from the client too", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/node/repos",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { repos: [{ productId: mission.productId, repoPath: "Projects/missiongo" }] },
    });
    expect(saved.statusCode).toBe(400);
  });

  it("lists only this Mac's dispatches", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app, "Mac mini");
    const other = await registeredNode(app, "MacBook");
    await heartbeat(app, node.token);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: "/api/v1/node/repos",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });

    const mine = await app.inject({ method: "GET", url: "/api/v1/node/dispatches", headers: { authorization: `Bearer ${node.token}` } });
    expect(mine.json<{ dispatches: Array<{ itemKeys: string[] }> }>().dispatches).toMatchObject([{ itemKeys: [mission.itemKey] }]);

    const theirs = await app.inject({ method: "GET", url: "/api/v1/node/dispatches", headers: { authorization: `Bearer ${other.token}` } });
    expect(theirs.json<{ dispatches: unknown[] }>().dispatches).toEqual([]);
  });

  it("refuses these endpoints without a node credential", async () => {
    const { app, cookie } = await signedInApp();
    expect((await app.inject({ method: "GET", url: "/api/v1/node/me", headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/node/me", headers: { authorization: `Bearer ${loginToken(app)}` } })).statusCode).toBe(401);
  });
});

describe("Checkouts a node reports", () => {
  it("keeps the machine's list so the console can offer it instead of a path field", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "claude_code", [
      { path: "/Users/dev/Projects/missiongo", name: "missiongo", lastUsedAt: "2026-09-13T10:00:00.000Z" },
      { path: "/Users/dev/Projects/hermes", name: "hermes" },
    ]);

    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    const listed = nodes.json<{ nodes: Array<{ repoCandidates: Array<{ path: string; name: string }> }> }>().nodes[0]!;
    expect(listed.repoCandidates).toEqual([
      { path: "/Users/dev/Projects/missiongo", name: "missiongo", lastUsedAt: "2026-09-13T10:00:00.000Z" },
      { path: "/Users/dev/Projects/hermes", name: "hermes" },
    ]);
  });

  it("drops relative paths and caps how many a node can report", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "claude_code", [
      { path: "../escape", name: "escape" },
      ...Array.from({ length: 60 }, (_value, index) => ({
        path: `/Users/dev/Projects/repo-${index}`,
        name: `repo-${index}`,
      })),
    ]);

    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    const candidates = nodes.json<{ nodes: Array<{ repoCandidates: Array<{ path: string }> }> }>().nodes[0]!.repoCandidates;
    expect(candidates).toHaveLength(50);
    expect(candidates.some((candidate) => candidate.path.startsWith(".."))).toBe(false);
  });

  it("still dispatches to a path that was never reported, because the list is a convenience", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/typed-by-hand" }] },
    });
    const dispatched = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(dispatched.statusCode).toBe(201);
  });
});

describe("Dispatching a batch", () => {
  it("keeps an installed Codex with an unconfirmed version visible but not dispatchable (AND-486)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const mission = await readyItem(app, cookie, "Probe fixture", "PROBE486");
    const reason = "Codex 已安装，但版本探测暂不可确认（timeout）；将自动复查，确认恢复前不能派单。";
    const heartbeat = await app.inject({ method: "POST", url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` }, payload: { agents: [{ kind: "codex", planApprovalProtocol: 1, version: "", ready: false, unavailableReason: reason }] } });
    expect(heartbeat.statusCode).toBe(200);
    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    expect(nodes.json<{ nodes: Array<{ id: string; agents: unknown[] }> }>().nodes.find(entry => entry.id === node.nodeId)?.agents)
      .toEqual([expect.objectContaining({ kind: "codex", ready: false, unavailableReason: reason })]);
    await app.inject({ method: "PUT", url: `/api/v1/nodes/${node.nodeId}/repos`, headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/fixture/repository" }] } });
    const dispatched = await app.inject({ method: "POST", url: "/api/v1/dispatches", headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "auto", itemKeys: [mission.itemKey] } });
    expect(dispatched.statusCode).toBe(409);
    expect(dispatched.json()).toMatchObject({ code: "agent_not_ready" });
  });

  it("keeps work queued until the node reports the expected Skill as ready", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "POST",
      url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        agents: [{
          kind: "codex", planApprovalProtocol: 1, version: "0.155.1", ready: false,
          unavailableReason: "MissionGo Skill is not synchronized.",
          skill: { localVersion: "5.9.0", expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "stale" },
        }],
      },
    });
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const dispatched = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(dispatched.statusCode).toBe(409);
    expect(dispatched.json()).toMatchObject({ code: "agent_not_ready" });
  });

  it("queues one session for the batch and records it on every item's timeline", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);
    const first = await readyItem(app, cookie, "Mission GO", "AND");
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: first.productId,
        status: "ready",
        type: "task",
        priority: "normal",
        title: "second",
        description: "also dispatch me",
        environment: { platform: "web" },
      },
    });
    const secondKey = second.json<{ key: string }>().key;

    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: first.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });

    const dispatched = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "claude_code",
        mode: "plan",
        itemKeys: [first.itemKey, secondKey],
      },
    });
    expect(dispatched.statusCode).toBe(201);
    expect(dispatched.json()).toMatchObject({ status: "queued", itemKeys: [first.itemKey, secondKey] });

    // A dispatch is not a status change: the session still has to claim.
    const item = await app.inject({ method: "GET", url: `/api/v1/items/${first.itemKey}`, headers: { cookie } });
    expect(item.json<{ status: string }>().status).toBe("ready");

    const timeline = await app.inject({ method: "GET", url: `/api/v1/items/${first.itemKey}/timeline`, headers: { cookie } });
    const events = timeline.json<{ events: Array<{ eventType: string; actorKind: string }> }>().events;
    expect(events.some((event) => event.eventType === "dispatched" && event.actorKind === "system")).toBe(true);
  });

  it("refuses items that are not ready, unmapped products and cross-repository batches", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const hermes = await readyItem(app, cookie, "Hermes Go", "HG");

    const unmapped = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(unmapped.statusCode).toBe(409);
    expect(unmapped.json()).toMatchObject({ code: "repo_unmapped" });

    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: {
        repos: [
          { productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" },
          { productId: hermes.productId, repoPath: "/Users/dev/Projects/hermes" },
        ],
      },
    });

    const mixed = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "claude_code",
        mode: "plan",
        itemKeys: [mission.itemKey, hermes.itemKey],
      },
    });
    expect(mixed.statusCode).toBe(409);
    expect(mixed.json()).toMatchObject({ code: "repo_conflict" });

    const inbox = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: mission.productId,
        type: "task",
        priority: "normal",
        title: "not accepted yet",
        description: "still inbox",
      },
    });
    const notReady = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "claude_code",
        mode: "plan",
        itemKeys: [inbox.json<{ key: string }>().key],
      },
    });
    expect(notReady.statusCode).toBe(409);
    expect(notReady.json()).toMatchObject({ code: "item_not_dispatchable" });

    const badMode = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "claude_code",
        mode: "dontAsk",
        itemKeys: [mission.itemKey],
      },
    });
    expect(badMode.statusCode).toBe(400);
  });

  it("refuses a node that never checked in, and an agent it did not report", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });

    const offline = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(offline.statusCode).toBe(409);
    expect(offline.json()).toMatchObject({ code: "node_offline" });

    await heartbeat(app, node.token, "hermes");
    const wrongAgent = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(wrongAgent.statusCode).toBe(409);
    expect(wrongAgent.json()).toMatchObject({ code: "agent_unavailable" });
  });
});

describe("Claiming a dispatch on the node", () => {
  async function queuedDispatch(aiProviderFetch?: typeof fetch, agentKind: "codex" | "claude_code" | "opencode" = "claude_code") {
    const { app, cookie, databasePath } = await signedInApp(adminAccount(), aiProviderFetch);
    const node = await registeredNode(app);
    await heartbeat(app, node.token, agentKind);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const dispatch = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind, mode: "plan", itemKeys: [mission.itemKey] },
    });
    return { app, cookie, databasePath, node, mission, dispatchId: dispatch.json<{ id: string }>().id };
  }

  it("closes obsolete queued approval retries and accepts the next Codex snapshot", async () => {
    const { app, cookie, node, dispatchId } = await queuedDispatch(undefined, "codex");
    const headers = { authorization: `Bearer ${node.token}` };
    await app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
    const launched = await app.inject({ method: "POST", url: `/api/v1/node/dispatches/${dispatchId}/result`, headers,
      payload: { status: "launched", sessionRef: "approval-retry-fixture" } });
    expect(launched.statusCode).toBe(204);
    const poll = async () => (await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers })).json().sessions[0];
    const { id: sessionId } = await poll();
    const snapshot = (payload: Record<string, unknown>) => app.inject({
      method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`, headers,
      payload: { status: "idle", messages: [], ...payload },
    });
    const retry = (id: string) => app.inject({ method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/approvals/${id}/retry`, headers: { cookie } });
    const review = { id: "old-review", kind: "auto", status: "denied", turnId: "turn-1", action: "fixture", startedAtMs: 1 };
    expect((await snapshot({ approval: review })).statusCode).toBe(204);
    const queued = await retry(review.id);
    expect(queued.statusCode).toBe(200);
    const oldRetryId = queued.json().approval.retryId;
    expect((await poll()).approvalRetry).toEqual({ id: oldRetryId, reviewId: review.id, status: "queued" });

    // Older servers could persist a new approval without closing the old queue.
    const db = app.missionGoStore.database.connection;
    db.prepare("UPDATE agent_session_approvals SET approval_id = 'new-review', status = 'approved' WHERE session_id = ?").run(sessionId);
    const storedRetry = () => db.prepare("SELECT retry_status, retry_error FROM agent_session_approvals WHERE session_id = ?").get(sessionId);
    expect((await poll()).approvalRetry).toBeUndefined();
    expect(storedRetry()).toMatchObject({ retry_status: "failed", retry_error: expect.any(String) });
    expect((await snapshot({ messages: [{ sourceId: "next-output", role: "agent", text: "Synced" }] })).statusCode).toBe(204);

    const next = { ...review, id: "another-review", turnId: "turn-2", startedAtMs: 2 };
    expect((await snapshot({ approval: next })).statusCode).toBe(204);
    const fresh = await retry(next.id);
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json().approval.retryId).not.toBe(oldRetryId);
    expect((await snapshot({ approval: { ...next, status: "approved" } })).statusCode).toBe(204);
    expect(storedRetry()).toMatchObject({ retry_status: "failed" });
    expect((await poll()).approvalRetry).toBeUndefined();
  });

  describe("AND-391 durable stop lifecycle", () => {
    const kinds = ["codex", "claude_code", "opencode"] as const;
    async function started(kind: typeof kinds[number] = "claude_code") {
      const f = await queuedDispatch(undefined, kind);
      const headers = { authorization: `Bearer ${f.node.token}` };
      await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
      const result = await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${f.dispatchId}/result`, headers,
        payload: { status: "launched", sessionRef: "native-stop-test", initialTurnId: "first-turn" } });
      expect(result.statusCode).toBe(204);
      const sessions = (await f.app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers })).json().sessions;
      const sessionId = sessions[0].id as string;
      const snapshot = (payload: Record<string, unknown>) => f.app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`, headers, payload });
      await snapshot({ status: "active", messages: [{ sourceId: "native-input", turnId: "first-turn", role: "user", text: "work" }] });
      const stop = () => f.app.inject({ method: "POST", url: `/api/v1/dispatches/${f.dispatchId}/stop`, headers: { cookie: f.cookie } });
      const reply = () => f.app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`, headers: { cookie: f.cookie }, payload: { text: "continue explicitly" } });
      return { ...f, headers, sessionId, snapshot, stop, reply };
    }
    it.each(kinds)("exposes stop only while %s has foreground or pending work", async kind => {
      const f = await started(kind);
      const canStop = async () => {
        const response = await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } });
        return response.json().sessions.find((session: { id: string }) => session.id === f.sessionId).canStop;
      };
      expect(await canStop()).toBe(true);
      for (const status of ["idle", "failed", "suspended", "unavailable", "active"]) {
        expect((await f.snapshot({ status, turnActive: false, waitingForInput: false, messages: [] })).statusCode).toBe(204);
        expect(await canStop()).toBe(false);
      }
      await f.snapshot({ status: "idle", turnActive: true, waitingForInput: true, messages: [] });
      expect(await canStop()).toBe(true);
      await f.snapshot({ status: "idle", turnActive: false, waitingForInput: false, messages: [] });
      expect((await f.reply()).statusCode).toBe(201);
      expect(await canStop()).toBe(true);
    });
    it.each(kinds)("cancels %s after node claim but before launch, without starting native work", async kind => {
      const f = await queuedDispatch(undefined, kind);
      const headers = { authorization: `Bearer ${f.node.token}` };
      await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
      const stop = await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${f.dispatchId}/stop`, headers: { cookie: f.cookie } });
      expect(stop.statusCode).toBe(202);
      expect(stop.json()).toMatchObject({ command: { turnId: "startup", status: "queued" } });
      for (let i=0;i<2;i++) expect((await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${f.dispatchId}/permit-start`, headers })).json()).toEqual({ allowed: false });
      const rows = (await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } })).json().sessions;
      expect(rows[0]).toMatchObject({ dispatchStatus: "cancelled", command: { status: "delivered" } });
    });
    it.each(kinds)("binds an early %s stop to the launch receipt even before messages arrive", async kind => {
      const f = await queuedDispatch(undefined, kind);
      const headers = { authorization: `Bearer ${f.node.token}` };
      await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
      const nodeRow=f.app.missionGoStore.database.connection.prepare("SELECT agents_json FROM nodes WHERE id=?").get(f.node.nodeId) as {agents_json:string};
      f.app.missionGoStore.database.connection.prepare("UPDATE nodes SET agents_json=? WHERE id=?").run(JSON.stringify(JSON.parse(nodeRow.agents_json).map((agent:object)=>({...agent,planApprovalProtocol:1}))),f.node.nodeId);
      expect((await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${f.dispatchId}/permit-start`, headers })).json()).toEqual({ allowed: true });
      await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${f.dispatchId}/stop`, headers: { cookie: f.cookie } });
      expect((await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${f.dispatchId}/result`, headers,
        payload: { status: "launched", sessionRef: "native-receipt", initialTurnId: "first-exact-input" } })).statusCode).toBe(204);
      const rows = (await f.app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers })).json().sessions;
      expect(rows[0]).toMatchObject({ sessionRef: "native-receipt", command: { kind: "interrupt", turnId: "first-exact-input" } });
    });
    it.each(["delivering", "delivery_unknown"])("stops independently of a %s input and permits a new explicit message after confirmation", async status => {
      const f = await started();
      const message = (await f.reply()).json();
      expect((await f.snapshot({ status: "active", messages: [], commandId: message.id, commandStatus: status })).statusCode).toBe(204);
      const stop = await f.stop(); expect(stop.statusCode).toBe(202);
      const command = stop.json().command;
      expect((await f.stop()).json().command.id).toBe(command.id);
      expect((await f.reply()).statusCode).toBe(409);
      expect((await f.snapshot({ status: "idle", messages: [], commandId: command.id, commandStatus: "delivered", stopConfirmed: true, turnActive: false })).statusCode).toBe(204);
      expect((await f.reply()).statusCode).toBe(201);
    });
    it("retains stop failure feedback and the original unknown input's recovery outlet", async () => {
      const f = await started(); const message = (await f.reply()).json();
      await f.snapshot({ status: "active", messages: [], commandId: message.id, commandStatus: "delivery_unknown" });
      const stop = (await f.stop()).json().command;
      await f.snapshot({ status: "unavailable", messages: [], commandId: stop.id, commandStatus: "delivery_unknown", commandError: "stopped unknown" });
      const view = (await f.app.inject({ method: "GET", url: `/api/v1/agent-sessions/${f.sessionId}`, headers: { cookie: f.cookie } })).json();
      expect(view).toMatchObject({ command: { id: message.id, status: "delivery_unknown" }, stopCommand: { id: stop.id, status: "failed" } });
      expect((await f.stop()).statusCode).toBe(202);
    });
    it.each(["idle", "unavailable"])("accepts a bounded stop while source status is %s", async status => {
      const f = await started();
      await f.snapshot({ status, turnActive: true, waitingForInput: status === "idle", messages: [] });
      expect((await f.stop()).statusCode).toBe(202);
    });
    it("does not treat a legacy delivery ACK as confirmed stop or release an unknown reply", async () => {
      const f = await started(); const message = (await f.reply()).json();
      await f.snapshot({ status: "active", messages: [], commandId: message.id, commandStatus: "delivery_unknown" });
      const stop = (await f.stop()).json().command;
      await f.snapshot({ status: "idle", messages: [], commandId: stop.id, commandStatus: "delivered", turnActive: false });
      const view = (await f.app.inject({ method: "GET", url: `/api/v1/agent-sessions/${f.sessionId}`, headers: { cookie: f.cookie } })).json();
      expect(view.stopCommand.stopConfirmed).not.toBe(true);
      expect(view.command).toMatchObject({ id: message.id, status: "delivery_unknown" });
      expect((await f.reply()).statusCode).toBe(409);
    });
    it("rejects contradictory confirmation while the foreground is active", async () => {
      const f = await started(); const stop = (await f.stop()).json().command;
      expect((await f.snapshot({ status: "active", messages: [], commandId: stop.id, commandStatus: "delivered", stopConfirmed: true, turnActive: true })).statusCode).toBe(400);
    });
    it("rejects a stale reply reservation once the independent stop fence exists", async () => {
      const f = await started(); const message = (await f.reply()).json();
      await f.stop();
      expect((await f.snapshot({ status: "active", messages: [], commandId: message.id, commandStatus: "delivering" })).statusCode).toBe(409);
    });
  });

  it("hands the batch over once and then reports the session back", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    const claim = () => app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });

    const first = await claim();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      dispatchId,
      itemKeys: [mission.itemKey],
      repoPath: "/Users/dev/Projects/missiongo",
      agentKind: "claude_code",
      mode: "plan",
    });

    // A second poll must not start the same batch again.
    expect((await claim()).statusCode).toBe(204);

    const result = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `MissionGo ${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_016Jhieb3iHbCW5ymeG2kns6",
      },
    });
    expect(result.statusCode).toBe(204);

    const dispatches = await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    });
    expect(dispatches.json<{ dispatches: Array<{ status: string; sessionUrl: string }> }>().dispatches[0])
      .toMatchObject({ status: "launched", sessionUrl: "https://claude.ai/code/session_016Jhieb3iHbCW5ymeG2kns6" });
  });

  it("leaves work queued when its agent is temporarily unavailable", async () => {
    const { app, node, dispatchId } = await queuedDispatch();
    const blocked = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { availableAgentKinds: ["codex"] },
    });
    expect(blocked.statusCode).toBe(204);

    const recovered = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { availableAgentKinds: ["claude_code"] },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({ dispatchId, agentKind: "claude_code" });
  });

  it("rejects unknown locally available agent kinds", async () => {
    const { app, node } = await queuedDispatch();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { availableAgentKinds: ["shell"] },
    });
    expect(response.statusCode).toBe(400);
  });

  it("shares a ten-session execution cap across Claude and Codex", async () => {
    const { app, node, dispatchId } = await queuedDispatch();
    const now = new Date().toISOString();
    const insertDispatch = app.missionGoStore.database.connection.prepare(
      `INSERT INTO dispatches
        (id, account_id, node_id, agent_kind, mode, status, repo_path, created_at)
       VALUES (?, ?, ?, ?, 'plan', 'launched', '/repo', ?)`,
    );
    const insertSession = app.missionGoStore.database.connection.prepare(
      `INSERT INTO agent_sessions
        (id, dispatch_id, node_id, agent_kind, agent_session_ref, status, created_at, updated_at, activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 10; index += 1) {
      const fakeDispatchId = `busy-dispatch-${index}`;
      const kind = index % 2 === 0 ? "claude_code" : "codex";
      insertDispatch.run(fakeDispatchId, "account-test-1", node.nodeId, kind, now);
      insertSession.run(
        `busy-session-${index}`, fakeDispatchId, node.nodeId, kind, `session-${index}`,
        index === 9 ? "stalled" : "active", now, now, now,
      );
    }

    const claim = () => app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect((await claim()).statusCode).toBe(204);
    expect(app.missionGoStore.database.connection.prepare(
      "SELECT status FROM dispatches WHERE id = ?",
    ).get(dispatchId)).toMatchObject({ status: "queued" });

    app.missionGoStore.database.connection.prepare(
      "UPDATE agent_sessions SET status = 'idle' WHERE id = 'busy-session-0'",
    ).run();
    expect((await claim()).json()).toMatchObject({ dispatchId });
  });

  it("classifies only ambiguous latest Agent replies and caches the result by message", async () => {
    const provider = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const source = body.messages.at(-1)?.content ?? "";
      if (source.includes("无法判断")) throw new Error("provider unavailable");
      const needsAttention = source.includes("请批准");
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          needsAttention,
          kind: needsAttention ? "approval" : "none",
          reason: needsAttention ? "需要用户批准后继续。" : "仅陈述发布结果，无需后续处理。",
        }) } }],
      }), { status: 200 });
    });
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch(provider as typeof fetch);
    expect((await app.inject({
      method: "PUT",
      url: "/api/v1/ai/title-settings",
      headers: { cookie },
      payload: { apiKey: "secret-deepseek-key" },
    })).json()).toEqual({ configured: true, agentAttentionEnabled: true, model: "deepseek-flash" });
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_attention",
        sessionRef: "11111111-2222-4333-8444-555555555555",
      },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    const snapshot = (messages: unknown[]) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages },
    });
    const base = [{ sourceId: "u1", turnId: "t1", role: "user", text: "处理并发布。" }];

    expect((await snapshot([
      ...base,
      { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "已经发包并发布。" },
    ])).statusCode).toBe(204);
    await vi.waitFor(async () => {
      const listed = (await app.inject({
        method: "GET",
        url: `/api/v1/agent-sessions?productId=${mission.productId}`,
        headers: { cookie },
      })).json<{ sessions: Array<Record<string, unknown>> }>();
      expect(listed.sessions[0]).toMatchObject({
        needsAttention: false,
        waitingForReply: false,
        attention: { state: "not_needed", reason: "仅陈述发布结果，无需后续处理。", model: "deepseek-flash" },
      });
    });
    expect(provider).toHaveBeenCalledTimes(1);
    const sent = String(provider.mock.calls[0]?.[1]?.body);
    expect(sent).toContain("已经发包并发布");
    expect(sent).not.toContain("dispatch me");
    expect(sent).not.toContain("AND work");
    const staleHash = (app.missionGoStore.database.connection.prepare(
      "SELECT message_hash FROM agent_session_attention WHERE session_id = ?",
    ).get(sessionId) as { message_hash: string }).message_hash;

    await snapshot([
      ...base,
      { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "已经发包并发布。" },
    ]);
    expect(provider).toHaveBeenCalledTimes(1);

    await snapshot([
      ...base,
      {
        sourceId: "a2",
        turnId: "t2",
        role: "agent",
        phase: "final_answer",
        text: "请明确回复‘批准计划’后，我再开始任何写入和实施。",
      },
    ]);
    const explicitApproval = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<Record<string, unknown>> }>();
    expect(explicitApproval.sessions[0]).toMatchObject({
      needsAttention: true,
      waitingForReply: true,
      attention: { state: "needed", kind: "uncertain", reason: "请核对会话是否还需处理；当前没有可审阅的方案批准请求。" },
    });
    expect(provider).toHaveBeenCalledTimes(1);

    app.missionGoStore.database.connection.prepare(
      `UPDATE agent_session_attention
       SET state = 'not_needed', kind = NULL, reason = '旧模型误判', model = 'deepseek-flash'
       WHERE session_id = ?`,
    ).run(sessionId);
    const cachedFalse = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<Record<string, unknown>> }>();
    expect(cachedFalse.sessions[0]).toMatchObject({
      needsAttention: true,
      attention: { state: "needed", kind: "uncertain", reason: "请核对会话是否还需处理；当前没有可审阅的方案批准请求。" },
    });

    app.missionGoStore.database.connection.prepare(
      `UPDATE agent_session_attention
       SET state = 'not_needed', kind = NULL, reason = NULL, model = NULL
       WHERE session_id = ?`,
    ).run(sessionId);
    const answered = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<Record<string, unknown>> }>();
    expect(answered.sessions[0]).toMatchObject({
      needsAttention: false,
      attention: { state: "not_needed" },
    });
    expect(new AgentSessionStore(app.missionGoStore.database).completeAttention(sessionId, staleHash, {
      needsAttention: false,
      kind: "none",
      reason: "过期结果不应覆盖新消息。",
      model: "deepseek-flash",
    })).toBe(false);

    await snapshot([
      ...base,
      { sourceId: "a3", turnId: "t3", role: "agent", phase: "final_answer", text: "这条内容让模型无法判断。" },
    ]);
    await vi.waitFor(async () => {
      const listed = (await app.inject({
        method: "GET",
        url: `/api/v1/agent-sessions?productId=${mission.productId}`,
        headers: { cookie },
      })).json<{ sessions: Array<Record<string, unknown>> }>();
      expect(listed.sessions[0]).toMatchObject({
        needsAttention: true,
        attention: {
          state: "needed",
          kind: "uncertain",
          reason: "AI 判断暂时不可用，请人工确认是否需要处理。",
        },
      });
    });
    expect(provider).toHaveBeenCalledTimes(2);

    await snapshot([
      ...base,
      {
        sourceId: "a4", turnId: "t4", role: "agent", text: "选择范围。",
        questions: [{ title: "选择范围", options: ["小", "完整"] }],
      },
    ]);
    const explicit = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<Record<string, unknown>> }>();
    expect(explicit.sessions[0]).toMatchObject({
      needsAttention: true,
      attention: { state: "needed", kind: "answer", reason: "AI 提出了需要回答的问题。" },
    });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it("dismisses attention for unchanged content and reopens it for new content or a stall", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_attention_dismiss",
        sessionRef: "21111111-2222-4333-8444-555555555555",
      },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    const messages = [
      { sourceId: "u1", turnId: "t1", role: "user", text: "处理它。" },
      {
        sourceId: "a1", turnId: "t1", role: "agent", text: "选择范围。",
        questions: [{ title: "选择范围", options: ["小", "完整"] }],
      },
    ];
    const snapshot = (status: string, nextMessages = messages) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status, messages: nextMessages },
    });
    const list = async () => (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{
      needsAttention: boolean;
      attention: { revision: string; dismissed?: boolean; reason?: string };
    }> }>().sessions[0]!;

    expect((await snapshot("idle")).statusCode).toBe(204);
    const before = await list();
    expect(before.needsAttention).toBe(true);
    expect(before.attention.revision).toBeTruthy();

    const dismissed = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/attention/dismiss`,
      headers: { cookie },
      payload: { revision: before.attention.revision },
    });
    expect(dismissed.statusCode).toBe(200);
    expect(await list()).toMatchObject({
      needsAttention: false,
      attention: { dismissed: true, reason: "已由用户标记为无需处理。" },
    });

    expect((await snapshot("active")).statusCode).toBe(204);
    expect(await list()).toMatchObject({ needsAttention: false, attention: { dismissed: true } });

    expect((await snapshot("stalled")).statusCode).toBe(204);
    expect((await list()).needsAttention).toBe(true);

    const newMessages = [
      ...messages,
      {
        sourceId: "a2", turnId: "t2", role: "agent", text: "请确认新的方案。",
        questions: [{ title: "是否继续", options: ["继续", "停止"] }],
      },
    ];
    expect((await snapshot("idle", newMessages)).statusCode).toBe(204);
    const staleDismissal = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/attention/dismiss`,
      headers: { cookie },
      payload: { revision: before.attention.revision },
    });
    expect(staleDismissal.statusCode).toBe(409);
    expect(staleDismissal.json()).toMatchObject({ code: "agent_attention_changed" });
    const after = await list();
    expect(after.needsAttention).toBe(true);
    expect(after.attention.revision).not.toBe(before.attention.revision);
  });

  it("keeps an answered question card as history, not an open ask (AND-227)", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_answered_card",
        sessionRef: "31111111-2222-4333-8444-555555555555",
      },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    const snapshot = (status: string, questions: Array<Record<string, unknown>>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status,
        messages: [
          { sourceId: "u1", turnId: "t1", role: "user", text: "处理它。" },
          {
            sourceId: "a1", turnId: "t1", role: "agent", text: "已选择。",
            questions,
          },
        ],
      },
    });

    // An open card as the newest message asks for an answer.
    expect((await snapshot("idle", [{ title: "选择范围", options: ["小", "完整"], answered: undefined }])).statusCode).toBe(204);
    const open = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ needsAttention: boolean; attention: { kind?: string } }> }>().sessions[0]!;
    expect(open.needsAttention).toBe(true);
    expect(open.attention.kind).toBe("answer");

    // The same card, every question now carrying what was picked, is settled
    // history: no answer is waited for, and the choice travels to the client.
    expect((await snapshot("idle", [{ title: "选择范围", options: ["小", "完整"], answered: "完整" }])).statusCode).toBe(204);
    const settled = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ needsAttention: boolean; attention: { kind?: string; state: string } }> }>().sessions[0]!;
    expect(settled.needsAttention).toBe(false);
    expect(settled.attention.kind).not.toBe("answer");

    const detail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ questions?: Array<{ answered?: string }> }> }>();
    expect(detail.messages.at(-1)?.questions?.[0]).toMatchObject({ title: "选择范围", answered: "完整" });
  });

  it("settles an OpenCode permission or form card a poll stops carrying (AND-239)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "opencode");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "opencode", mode: "plan", itemKeys: [mission.itemKey] },
    });
    const dispatchId = created.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_and_239" },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    const snapshot = (status: string, messages: Array<Record<string, unknown>>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status, messages },
    });
    const cardQuestions = async () => (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ sourceId: string; questions?: Array<{ withdrawn?: boolean }> }> }>();
    const permissionCard = {
      sourceId: "permission-per_1", role: "agent", text: "OpenCode 请求使用 bash",
      questions: [{ title: "OpenCode 请求使用 bash", options: ["允许一次", "始终允许", "拒绝"] }],
    };
    const formCard = {
      sourceId: "form-frm_1", role: "agent", text: "发布确认",
      questions: [{ title: "范围", options: ["小", "完整"] }],
    };

    // A healthy poll carries both cards while the requests are pending, and
    // the open permission card asks for an answer.
    expect((await snapshot("idle", [
      { sourceId: "msg_1", role: "user", text: "处理它。" },
      permissionCard,
      formCard,
    ])).statusCode).toBe(204);
    let cards = await cardQuestions();
    expect(cards.messages.find((m) => m.sourceId === "permission-per_1")?.questions?.[0]?.withdrawn).toBeUndefined();
    expect(cards.messages.find((m) => m.sourceId === "form-frm_1")?.questions?.[0]?.withdrawn).toBeUndefined();
    const waiting = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ needsAttention: boolean; attention: { kind?: string } }> }>().sessions[0]!;
    expect(waiting.needsAttention).toBe(true);
    expect(waiting.attention.kind).toBe("answer");

    // The next poll no longer carries them — auto-approved or dismissed at
    // the source — so the server settles both as withdrawn instead of
    // leaving them waiting for a person forever.
    expect((await snapshot("idle", [
      { sourceId: "msg_1", role: "user", text: "处理它。" },
      { sourceId: "msg_2", role: "agent", text: "已继续。" },
    ])).statusCode).toBe(204);
    cards = await cardQuestions();
    expect(cards.messages.find((m) => m.sourceId === "permission-per_1")?.questions?.[0]?.withdrawn).toBe(true);
    expect(cards.messages.find((m) => m.sourceId === "form-frm_1")?.questions?.[0]?.withdrawn).toBe(true);
    const settled = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ needsAttention: boolean; attention: { kind?: string } }> }>().sessions[0]!;
    expect(settled.attention.kind).not.toBe("answer");

    // A degraded report — the unavailable fallback a failed sync sends, with
    // no messages at all — settles nothing and resurrects nothing.
    expect((await snapshot("unavailable", [])).statusCode).toBe(204);
    cards = await cardQuestions();
    expect(cards.messages.find((m) => m.sourceId === "permission-per_1")?.questions?.[0]?.withdrawn).toBe(true);
  });

  it("never settles cards of a non-OpenCode session by absence (AND-239)", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched", sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_and_239", sessionRef: "claude_and_239",
      },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;

    // A message whose source id merely looks like an OpenCode card keeps its
    // open questions when a later poll stops carrying it: only OpenCode
    // polls promise to carry every card still pending.
    const carrying = { sourceId: "permission-per_1", role: "agent", text: "看起来像授权卡",
      questions: [{ title: "OpenCode 请求使用 bash", options: ["允许一次", "始终允许", "拒绝"] }] };
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [{ sourceId: "msg_1", role: "user", text: "处理它。" }, carrying] },
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [{ sourceId: "msg_1", role: "user", text: "处理它。" }] },
    })).statusCode).toBe(204);
    const detail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ sourceId: string; questions?: Array<{ withdrawn?: boolean }> }> }>();
    expect(detail.messages.find((m) => m.sourceId === "permission-per_1")?.questions?.[0]?.withdrawn).toBeUndefined();
  });

  it("hands a dispatch to a machine already waiting on a long poll", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });

    // The machine asks first and is still waiting when the dispatch is created,
    // which is the case that makes hand-off immediate instead of one poll late.
    const waiting = app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { waitMs: 5_000 },
    });

    const dispatched = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(dispatched.statusCode).toBe(201);

    const claimed = await waiting;
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json()).toMatchObject({ itemKeys: [mission.itemKey], mode: "plan" });
  });

  it("keeps failed Claude dispatches in the Agent console and can retry then cancel them", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "claude_code");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    const dispatchId = created.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "failed",
        error: "Claude remote control did not start",
        failureCode: "mcp_timeout",
        failureStage: "mcp",
      },
    });

    const health = await app.inject({
      method: "GET",
      url: "/api/v1/dispatches/health?days=7",
      headers: { cookie },
    });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({
      total: 1,
      failed: 1,
      failureRate: 1,
      groups: {
        nodes: [{ key: "Mac mini", total: 1, failed: 1 }],
        agents: [{ key: "claude_code", total: 1, failed: 1 }],
        codes: [{ key: "mcp_timeout", total: 1, failed: 1 }],
      },
      recentFailures: [{
        id: dispatchId,
        failureCode: "mcp_timeout",
        failureStage: "mcp",
        diagnosticSnapshot: { nodeClientVersion: "1.2.3", agentVersion: "2.1.232" },
      }],
    });

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(listed.json()).toMatchObject({
      sessions: [{
        id: `dispatch:${dispatchId}`,
        dispatchId,
        agentKind: "claude_code",
        status: "failed",
        lastError: "Claude remote control did not start",
        canReply: false,
        canRetry: true,
        canStop: false,
        canArchive: true,
      }],
    });

    const archived = await app.inject({
      method: "PATCH",
      url: `/api/v1/dispatches/${dispatchId}/archive`,
      headers: { cookie },
      payload: { archived: true },
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json<{ archivedAt?: string }>().archivedAt).toBeTypeOf("string");
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json()).toMatchObject({
      sessions: [{
        id: `dispatch:${dispatchId}`,
        archivedAt: archived.json<{ archivedAt: string }>().archivedAt,
        archivedSource: "missiongo",
        canRetry: false,
        canArchive: true,
      }],
    });
    const restored = await app.inject({
      method: "PATCH",
      url: `/api/v1/dispatches/${dispatchId}/archive`,
      headers: { cookie },
      payload: { archived: false },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json<{ archivedAt?: string }>().archivedAt).toBeUndefined();

    const retried = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/retry`,
      headers: { cookie },
    });
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toMatchObject({ agentKind: "claude_code", mode: "plan", status: "queued" });
    const retryId = retried.json<{ id: string }>().id;

    const duplicateRetry = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/retry`,
      headers: { cookie },
    });
    expect(duplicateRetry.statusCode).toBe(201);
    expect(duplicateRetry.json()).toMatchObject({ id: retryId });

    const stopped = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${retryId}/stop`,
      headers: { cookie },
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({ dispatch: { id: retryId, status: "cancelled" } });
  });

  it("mirrors, replies to and interrupts a launched Claude Remote Control session", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "claude_code");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: mission.productId,
        status: "ready",
        type: "task",
        priority: "normal",
        title: "Second linked work item",
        description: "Keep the shared session open until both items are done",
        environment: { platform: "web" },
      },
    });
    expect(second.statusCode).toBe(201);
    const secondKey = second.json<{ key: string }>().key;
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "claude_code",
        mode: "plan",
        itemKeys: [mission.itemKey, secondKey],
      },
    });
    const dispatchId = created.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    const sessionRef = "11111111-2222-4333-8444-555555555555";
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionRef,
      },
    })).statusCode).toBe(204);

    const nodeSessions = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    const mirrored = nodeSessions.json<{ sessions: Array<{ id: string }> }>().sessions[0]!;
    expect(nodeSessions.json()).toMatchObject({
      sessions: [{
        dispatchId, agentKind: "claude_code", sessionRef, status: "active",
        lifecycle: "keep", occupiesExecutionSlot: true,
      }],
    });
    const initialDispatches = (await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    })).json<{ dispatches: Array<{ sessionUrl?: string; agentSessionId?: string }> }>().dispatches;
    expect(initialDispatches[0]?.sessionUrl).toBeUndefined();
    expect(initialDispatches[0]?.agentSessionId).toBe(mirrored.id);
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${mirrored.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "stalled",
        turnActive: false,
        waitingForInput: false,
        lastOutputAt: "2026-09-25T00:00:00.000Z",
        sessionUrl: "https://claude.ai/code/session_resumed",
        messages: [
          { sourceId: "u1", turnId: "turn-1", role: "user", text: "Inspect this." },
          {
            sourceId: "a1", turnId: "turn-1", role: "agent", text: "Working on it.",
            questions: [{ header: "Scope", title: "Which scope?", detail: "Pick the scope before I continue.", options: ["Small", "Complete"], multiSelect: false, custom: true }],
          },
        ],
        activities: [{ id: "task-1", title: "Inspect synchronization", detail: "运行中", startedAt: "2026-09-25T00:00:00.000Z" }],
      },
    })).statusCode).toBe(204);

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(listed.json()).toMatchObject({
      sessions: [{
        agentKind: "claude_code", canReply: true, canStop: false,
        activities: [{ id: "task-1", title: "Inspect synchronization", detail: "运行中" }],
        turnState: { turnActive: false, waitingForInput: false },
      }],
    });
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${mirrored.id}`,
      headers: { cookie },
    });
    expect(detail.json()).toMatchObject({
      status: "stalled",
      canReply: true,
      activities: [{ id: "task-1", title: "Inspect synchronization", detail: "运行中" }],
      turnState: { turnActive: false, waitingForInput: false },
      messages: [{ sourceId: "u1" }, {
        sourceId: "a1",
        questions: [{ header: "Scope", title: "Which scope?", detail: "Pick the scope before I continue.", options: ["Small", "Complete"], multiSelect: false, custom: true }],
      }],
    });
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    })).json()).toMatchObject({
      dispatches: [{ sessionUrl: "https://claude.ai/code/session_resumed" }],
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${mirrored.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", clearSessionUrl: true, messages: [] },
    })).statusCode).toBe(204);
    const localDispatches = (await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    })).json<{ dispatches: Array<{ sessionUrl?: string }> }>().dispatches;
    expect(localDispatches[0]?.sessionUrl).toBeUndefined();
    const reply = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${mirrored.id}/commands`,
      headers: { cookie },
      payload: { text: "Continue." },
    });
    const replyId = reply.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${mirrored.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], commandId: replyId, commandStatus: "delivered" },
    });
    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/stop`,
      headers: { cookie },
    });
    expect(stop.statusCode).toBe(202);
    expect(stop.json()).toMatchObject({ command: { kind: "interrupt", turnId: "turn-1", status: "queued" } });

    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "in_progress", reason: "claim" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "development_complete", reason: "manual_override",note:"Fixture: verified integration" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "pending_verification", reason: "manual_override",note:"Fixture: verified publication" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${secondKey}/transitions`,
      headers: { cookie },
      payload: { to: "in_progress", reason: "claim" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${secondKey}/transitions`,
      headers: { cookie },
      payload: { to: "development_complete", reason: "manual_override",note:"Fixture: verified integration" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${secondKey}/transitions`,
      headers: { cookie },
      payload: { to: "pending_verification", reason: "manual_override",note:"Fixture: verified publication" },
    })).statusCode).toBe(200);
    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${mission.itemKey}/transitions`,
      headers: { cookie },
      payload: { to: "done", reason: "verification_passed" },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json()).toMatchObject({
      sessions: [{ id: mirrored.id, canReply: true }],
    });
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${mirrored.id}`,
      headers: { cookie },
    })).json()).toMatchObject({
      id: mirrored.id, canReply: true,
    });
    const awaitingVerification = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(awaitingVerification.json()).toMatchObject({
      sessions: [{ id: mirrored.id, lifecycle: "keep", occupiesExecutionSlot: true }],
    });

    expect((await versionedTestRequest(app, {
      method: "POST",
      url: `/api/v1/items/${secondKey}/transitions`,
      headers: { cookie },
      payload: { to: "done", reason: "verification_passed" },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json()).toMatchObject({
      sessions: [{ id: mirrored.id, canReply: false, replyBlockedReason: "work_finished" }],
    });
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${mirrored.id}`,
      headers: { cookie },
    })).json()).toMatchObject({
      id: mirrored.id, canReply: false, replyBlockedReason: "work_finished",
    });
    const closing = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(closing.json()).toMatchObject({
      sessions: [{ id: mirrored.id, lifecycle: "close", occupiesExecutionSlot: true }],
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${mirrored.id}/commands`,
      headers: { cookie },
      payload: { text: "Continue after completion." },
    })).statusCode).toBe(409);
  });

  it("accepts a contract-valid snapshot larger than Fastify's 1 MiB default (AND-181)", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionRef: "31111111-2222-4333-8444-555555555555",
      },
    })).statusCode).toBe(204);
    const sessionId = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;

    // Sixteen messages of the per-message maximum put the JSON body well past
    // Fastify's 1 MiB default while staying inside the store's contract. The
    // 413 the default used to answer is indistinguishable from a network blip
    // to the node, so a large session silently stopped syncing.
    const longConversation = Array.from({ length: 16 }, (_unused, index) => ({
      sourceId: `u${index}`, turnId: `t${index}`, role: "user", text: "x".repeat(100_000),
    }));
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: longConversation },
    })).statusCode).toBe(204);
    const mirroredDetail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ sourceId: string; text: string }> }>();
    expect(mirroredDetail.messages).toHaveLength(16);
    expect(mirroredDetail.messages[0]).toMatchObject({ sourceId: "u0" });
    expect(mirroredDetail.messages[0]!.text).toHaveLength(100_000);

    // Past the route's own bound the 413 stays, so a hostile node cannot make
    // the server buffer an unbounded body.
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "idle",
        messages: [{ sourceId: "hostile", turnId: "t", role: "user", text: "x".repeat(33 * 1_024 * 1_024) }],
      },
    })).statusCode).toBe(413);
  });

  it("ends an idle long poll with 204 rather than holding it open", async () => {
    const { app } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);

    const started = Date.now();
    const idle = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
      payload: { waitMs: 150 },
    });
    expect(idle.statusCode).toBe(204);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it("runs a Codex dispatch and keeps its thread link", async () => {
    const { app, cookie, databasePath } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "codex");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });

    // A Claude Code mode is not offered to Codex.
    const claudeOnly = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "acceptEdits", itemKeys: [mission.itemKey] },
    });
    expect(claudeOnly.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(created.statusCode).toBe(201);
    const dispatchId = created.json<{ id: string }>().id;

    const claim = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(claim.json()).toMatchObject({ dispatchId, agentKind: "codex", mode: "plan" });

    const link = "codex://threads/01a09f35-d6fa-7eb2-9d90-1352cf2fb661";
    const result = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: link,
        sessionRef: "01a09f35-d6fa-7eb2-9d90-1352cf2fb661",
      },
    });
    expect(result.statusCode).toBe(204);

    const dispatches = await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    });
    const launched = dispatches.json<{ dispatches: Array<{ sessionUrl: string; agentSessionId: string }> }>().dispatches[0]!;
    expect(launched).toMatchObject({ sessionUrl: link });
    expect(launched.agentSessionId).toBeTruthy();

    const nodeSessions = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(nodeSessions.json()).toMatchObject({
      sessions: [{ id: launched.agentSessionId, sessionRef: "01a09f35-d6fa-7eb2-9d90-1352cf2fb661" }],
    });

    const snapshot = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${launched.agentSessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "idle",
        activityAt: "2026-09-19T01:30:00.000Z",
        messages: [
          {
            sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it.",
            occurredAt: "2026-09-19T01:28:00.000Z",
          },
          {
            sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "I found the cause.",
            occurredAt: "2026-09-19T01:29:00.000Z",
          },
        ],
      },
    });
    expect(snapshot.statusCode).toBe(204);

    const sessionList = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(sessionList.statusCode).toBe(200);
    expect(sessionList.json()).toMatchObject({
      sessions: [{
        id: launched.agentSessionId,
        status: "idle",
        nodeName: "Mac mini",
        items: [{ key: mission.itemKey, title: "AND work", productId: mission.productId }],
        latestMessage: { role: "agent", text: "I found the cause." },
        canReply: true,
      }],
    });

    const webSession = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}`,
      headers: { cookie },
    });
    expect(webSession.json()).toMatchObject({
      status: "idle",
      messages: [
        { sourceId: "u1", role: "user", text: "Please inspect it.", occurredAt: "2026-09-19T01:28:00.000Z" },
        { sourceId: "a1", role: "agent", text: "I found the cause.", occurredAt: "2026-09-19T01:29:00.000Z" },
      ],
    });

    const fixedActivityAt = "2026-09-19T00:00:00.000Z";
    const database = new DatabaseSync(databasePath);
    database.prepare("UPDATE agent_sessions SET updated_at = ?, activity_at = ? WHERE id = ?")
      .run(fixedActivityAt, fixedActivityAt, launched.agentSessionId);
    database.close();
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${launched.agentSessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "idle",
        messages: [
          { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
          { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "I found the cause." },
        ],
      },
    })).statusCode).toBe(204);
    const unchanged = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ updatedAt: string; activityAt: string }> }>().sessions[0]!;
    expect(unchanged.activityAt).toBe("2026-09-19T01:29:00.000Z");
    expect(unchanged.updatedAt).not.toBe(fixedActivityAt);
    const unchangedDetail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ sourceId: string; occurredAt: string }> }>();
    expect(unchangedDetail.messages).toMatchObject([
      { sourceId: "u1", occurredAt: "2026-09-19T01:28:00.000Z" },
      { sourceId: "a1", occurredAt: "2026-09-19T01:29:00.000Z" },
    ]);

    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${launched.agentSessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "idle",
        activityAt: "2026-09-19T01:30:00.000Z",
        messages: [
          { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
          { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "I found another cause." },
        ],
      },
    })).statusCode).toBe(204);
    const changed = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ activityAt: string }> }>().sessions[0]!;
    expect(changed.activityAt).toBe("2026-09-19T01:29:00.000Z");

    const reply = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands`,
      headers: { cookie },
      payload: { text: "Continue with the fix." },
    });
    expect(reply.statusCode).toBe(201);
    const commandId = reply.json<{ id: string }>().id;

    const commandPoll = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(commandPoll.json()).toMatchObject({
      sessions: [{ command: { id: commandId, status: "queued", text: "Continue with the fix." } }],
    });

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands/${commandId}/cancel`,
      headers: { cookie },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ id: commandId, status: "cancelled" });
    expect(cancelled.json<{ cancelledAt: string }>().cancelledAt).toBeTruthy();

    const cancelledAgain = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands/${commandId}/cancel`,
      headers: { cookie },
    });
    expect(cancelledAgain.statusCode).toBe(200);
    expect(cancelledAgain.json()).toMatchObject({ id: commandId, status: "cancelled" });

    const replacement = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands`,
      headers: { cookie },
      payload: { text: "Continue with the corrected fix." },
    });
    expect(replacement.statusCode).toBe(201);
    const replacementId = replacement.json<{ id: string }>().id;

    const replacementPoll = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(replacementPoll.json()).toMatchObject({
      sessions: [{ command: { id: replacementId, status: "queued", text: "Continue with the corrected fix." } }],
    });

    const reserved = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${launched.agentSessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "idle",
        messages: [],
        commandId: replacementId,
        commandStatus: "delivering",
      },
    });
    expect(reserved.statusCode).toBe(204);

    const reservedCannotBeCancelled = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands/${replacementId}/cancel`,
      headers: { cookie },
    });
    expect(reservedCannotBeCancelled.statusCode).toBe(409);
    expect(reservedCannotBeCancelled.json()).toMatchObject({ code: "agent_reply_not_pending" });

    const duplicateWhileDelivering = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands`,
      headers: { cookie },
      payload: { text: "Do not send two replies." },
    });
    expect(duplicateWhileDelivering.statusCode).toBe(409);
    expect(duplicateWhileDelivering.json()).toMatchObject({ code: "agent_reply_pending" });

    const deliveringPoll = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(deliveringPoll.json()).toMatchObject({
      sessions: [{ command: { id: replacementId, status: "delivering" } }],
    });

    const acknowledged = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${launched.agentSessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "active",
        messages: [],
        commandId: replacementId,
        commandStatus: "delivered",
      },
    });
    expect(acknowledged.statusCode).toBe(204);
    const afterReply = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}`,
      headers: { cookie },
    });
    expect(afterReply.json()).toMatchObject({ command: { id: replacementId, status: "delivered" } });

    const tooLate = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands/${replacementId}/cancel`,
      headers: { cookie },
    });
    expect(tooLate.statusCode).toBe(409);
    expect(tooLate.json()).toMatchObject({ code: "agent_reply_not_pending" });

    const pendingReply = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${launched.agentSessionId}/commands`,
      headers: { cookie },
      payload: { text: "One more instruction before stopping." },
    });
    expect(pendingReply.statusCode).toBe(201);

    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/stop`,
      headers: { cookie },
    });
    expect(stop.statusCode).toBe(202);
    const interruptId = stop.json<{ command: { id: string } }>().command.id;
    const interruptPoll = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(interruptPoll.json()).toMatchObject({
      sessions: [{ command: { id: interruptId, kind: "interrupt", turnId: "t1", status: "queued" } }],
    });
    const stopLane = await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions?interruptsOnly=1",
      headers: { authorization: `Bearer ${node.token}` } });
    expect(stopLane.statusCode).toBe(200);
    expect(stopLane.json()).toMatchObject({ sessions: [{ id: launched.agentSessionId, command: { id: interruptId } }] });
    expect((await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions?interruptsOnly=1" })).statusCode).toBe(401);
  });

  it("dispatches OpenCode plan work and records its shared-service session", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "opencode");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "opencode", mode: "plan", itemKeys: [mission.itemKey] },
    });
    expect(created.statusCode).toBe(201);
    const dispatchId = created.json<{ id: string }>().id;
    const claim = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(claim.json()).toMatchObject({ dispatchId, agentKind: "opencode", mode: "plan" });
    const result = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_opencode_test" },
    });
    expect(result.statusCode).toBe(204);
    const sessions = await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(sessions.json()).toMatchObject({
      sessions: [{ agentKind: "opencode", sessionRef: "ses_opencode_test" }],
    });
  });

  it("stops a running OpenCode session even though its messages carry no turn ids", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "opencode");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "opencode", mode: "plan", itemKeys: [mission.itemKey] },
    });
    const dispatchId = created.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_opencode_stop" },
    })).statusCode).toBe(204);
    const mirrored = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!;
    // OpenCode's host reports messages without turn ids; that is exactly the
    // situation that used to make every stop fail with agent_turn_unavailable.
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${mirrored.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "active",
        messages: [{ sourceId: "m1", role: "agent", text: "Working on it." }],
      },
    })).statusCode).toBe(204);

    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/stop`,
      headers: { cookie },
    });
    expect(stop.statusCode).toBe(202);
    const command = stop.json<{ command: { kind: string; status: string; turnId?: string } }>().command;
    expect(command).toMatchObject({ kind: "interrupt", status: "queued" });
    expect(command.turnId).toBe("startup");
    const interruptId = stop.json<{ command: { id: string } }>().command.id;
    // AND-213: the node has not polled the interrupt yet, so pressing stop
    // again must confirm the same queued command instead of a 409.
    const stopAgain = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/stop`,
      headers: { cookie },
    });
    expect(stopAgain.statusCode).toBe(202);
    expect(stopAgain.json()).toMatchObject({ command: { id: interruptId, kind: "interrupt", status: "queued" } });
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toMatchObject({
      sessions: [{ command: { id: interruptId, kind: "interrupt", status: "queued" } }],
    });
  });

  it("persists a Claude startup stop before its first turn is visible", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "claude_code");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [mission.itemKey] },
    });
    const dispatchId = created.json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_claude_no_turn" },
    })).statusCode).toBe(204);
    const mirrored = (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!;
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${mirrored.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "active",
        messages: [{ sourceId: "m1", role: "agent", text: "Working without a reported turn." }],
      },
    })).statusCode).toBe(204);

    const stop = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/stop`,
      headers: { cookie },
    });
    expect(stop.statusCode).toBe(202);
    expect(stop.json()).toMatchObject({ command: { kind: "interrupt", turnId: "startup", status: "queued" } });
  });

  it("reports Mac heartbeat health and stops then restores a manually archived Claude session", async () => {
    const { app, cookie, databasePath, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    const sessionRef = "11111111-2222-4333-8444-555555555555";
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        status: "launched",
        sessionName: `Mac mini-${mission.itemKey}`,
        sessionUrl: "https://claude.ai/code/session_test",
        sessionRef,
      },
    })).statusCode).toBe(204);

    const listedOnline = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    const sessionId = listedOnline.json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
    expect(listedOnline.json()).toMatchObject({
      sessions: [{ nodeConnectionState: "online", canReply: true, canArchive: true }],
    });
    const wrongArchivePath = await app.inject({
      method: "PATCH",
      url: `/api/v1/dispatches/${dispatchId}/archive`,
      headers: { cookie },
      payload: { archived: true },
    });
    expect(wrongArchivePath.statusCode).toBe(409);
    expect(wrongArchivePath.json()).toMatchObject({ code: "dispatch_has_agent_session" });

    const database = new DatabaseSync(databasePath);
    const unstableAt = new Date(Date.now() - 75_000).toISOString();
    database.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?").run(unstableAt, node.nodeId);
    const listedUnstable = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(listedUnstable.json()).toMatchObject({
      sessions: [{ nodeConnectionState: "unstable", nodeLastSeenAt: unstableAt }],
    });

    const offlineAt = new Date(Date.now() - 100_000).toISOString();
    database.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?").run(offlineAt, node.nodeId);
    database.close();
    const listedOffline = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(listedOffline.json()).toMatchObject({
      sessions: [{ nodeConnectionState: "offline", nodeLastSeenAt: offlineAt, canReply: true }],
    });

    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], sourceArchived: false, settingsRevision: 1 },
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toEqual({ sessions: [] });

    const staleSessionAt = new Date(Date.now() - 31_000).toISOString();
    const staleDatabase = new DatabaseSync(databasePath);
    staleDatabase.prepare("UPDATE agent_sessions SET updated_at = ? WHERE id = ?").run(staleSessionAt, sessionId);
    staleDatabase.close();
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toMatchObject({ sessions: [{ id: sessionId, status: "idle" }] });

    const archived = await app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
      payload: { archived: true },
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json<{ archivedAt?: string }>().archivedAt).toBeTypeOf("string");

    const archivedList = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    });
    expect(archivedList.json()).toMatchObject({
      sessions: [{
        archivedAt: archived.json<{ archivedAt: string }>().archivedAt,
        canReply: false,
        replyBlockedReason: "archived",
        canStop: false,
      }],
    });
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toMatchObject({ sessions: [{ id: sessionId, lifecycle: "close" }] });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "suspended", messages: [], sourceArchived: true },
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toEqual({ sessions: [] });
    const replyWhileArchived = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie },
      payload: { text: "Do not send this yet." },
    });
    expect(replyWhileArchived.statusCode).toBe(409);
    expect(replyWhileArchived.json()).toMatchObject({ code: "agent_session_archived" });

    const restored = await app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
      payload: { archived: false },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json<{ archivedAt?: string }>().archivedAt).toBeUndefined();
    expect((await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json()).toMatchObject({ sessions: [{ id: sessionId, lifecycle: "keep", restoreInSource: true }] });
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], sourceRestored: true },
    })).statusCode).toBe(204);

    const queuedOffline = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie },
      payload: { text: "Send when the Mac reconnects." },
    });
    expect(queuedOffline.statusCode).toBe(201);
    expect(queuedOffline.json()).toMatchObject({ status: "queued" });
  });

  it("keeps archived frozen sessions from occupying a node's execution slots (AND-221)", async () => {
    const { app, cookie, databasePath, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_frozen_real" },
    });

    const database = new DatabaseSync(databasePath);
    const now = new Date().toISOString();
    const accountId = (database.prepare("SELECT account_id AS id FROM dispatches WHERE id = ?")
      .get(dispatchId) as unknown as { id: string }).id;
    const insertFrozen = database.prepare(
      `INSERT INTO dispatches (id, account_id, node_id, agent_kind, mode, status, repo_path, created_at)
       VALUES (?, ?, ?, 'codex', 'default', 'launched', '/repo', ?)`,
    );
    const insertSession = database.prepare(
      `INSERT INTO agent_sessions (id, dispatch_id, node_id, agent_kind, agent_session_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, 'codex', ?, 'active', ?, ?)`,
    );
    // Nine more frozen active sessions besides the mirrored one: ten occupied
    // slots is the node's cap.
    for (let index = 0; index < 9; index += 1) {
      insertFrozen.run(`dispatch-frozen-${index}`, accountId, node.nodeId, now);
      insertSession.run(`session-frozen-${index}`, `dispatch-frozen-${index}`, node.nodeId, `thread-frozen-${index}`, now, now);
    }

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: mission.productId,
        status: "ready",
        type: "task",
        priority: "normal",
        title: "AND second work",
        description: "dispatch me too",
        environment: { platform: "web" },
      },
    });
    expect(second.statusCode).toBe(201);
    const secondItemKey = second.json<{ key: string }>().key;
    await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "claude_code", mode: "plan", itemKeys: [secondItemKey] },
    });
    const claim = () => app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    // Ten active sessions fill the node; the queued dispatch waits.
    expect((await claim()).statusCode).toBe(204);

    // The sessions were archived in MissionGo while their Mac never reported
    // again (the archive path drops them from the node list): archived work
    // must not hold a slot forever.
    database.prepare("UPDATE agent_sessions SET archived_at = ?, archive_source = 'missiongo' WHERE node_id = ?")
      .run(now, node.nodeId);
    database.close();

    const afterArchive = await claim();
    expect(afterArchive.statusCode).toBe(200);
    expect(afterArchive.json()).toMatchObject({ itemKeys: [secondItemKey] });
  });

  it("reads a session on a node offline past the degrade window as unavailable with attention (AND-221)", async () => {
    const { app, cookie, databasePath, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_offline" },
    });
    const listed = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ id: string }> }>();
    const sessionId = listed.sessions[0]!.id;
    expect((await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [{ sourceId: "m1", role: "agent", text: "Working." }] },
    })).statusCode).toBe(204);

    const database = new DatabaseSync(databasePath);
    // Offline, but not yet past the window: the stored status still reads.
    database.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 25 * 60_000).toISOString(), node.nodeId);
    database.close();
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json()).toMatchObject({ sessions: [{ status: "active", nodeConnectionState: "offline" }] });

    // Past the window the console must not keep calling it "running".
    const databaseLater = new DatabaseSync(databasePath);
    databaseLater.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 35 * 60_000).toISOString(), node.nodeId);
    databaseLater.close();
    const degraded = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ status: string; attention: { state: string; reason: string } }> }>();
    expect(degraded.sessions[0]!.status).toBe("unavailable");
    expect(degraded.sessions[0]!.attention.state).toBe("needed");
    expect(degraded.sessions[0]!.attention.reason).toContain("节点已离线超过 30 分钟");
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ status: string }>().status).toBe("unavailable");

    // The stored status is untouched: a heartbeat that reaches the server
    // again puts the session back exactly as the Mac last reported it.
    await heartbeat(app, node.token);
    expect((await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json()).toMatchObject({ sessions: [{ status: "active", nodeConnectionState: "online" }] });
  });

  it("keeps transcript order when a snapshot arrives trimmed to its newest messages (AND-222)", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_trimmed" },
    });
    const listed = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ id: string }> }>();
    const sessionId = listed.sessions[0]!.id;
    const snapshot = (messages: Array<{ sourceId: string; text: string }>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: messages.map((message) => ({ sourceId: message.sourceId, role: "agent", text: message.text })) },
    });
    expect((await snapshot([
      { sourceId: "m1", text: "first" },
      { sourceId: "m2", text: "second" },
      { sourceId: "m3", text: "third" },
      { sourceId: "m4", text: "fourth" },
      { sourceId: "m5", text: "fifth" },
    ])).statusCode).toBe(204);
    // The next poll carries only the newest slice plus one new message, the
    // way a long session is mirrored after the head is dropped.
    expect((await snapshot([
      { sourceId: "m3", text: "third" },
      { sourceId: "m4", text: "fourth" },
      { sourceId: "m5", text: "fifth" },
      { sourceId: "m6", text: "sixth" },
    ])).statusCode).toBe(204);

    const detail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ messages: Array<{ sourceId: string }> }>();
    expect(detail.messages.map((message) => message.sourceId)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
  });

  it("keeps turn state fields a snapshot does not repeat (AND-223)", async () => {
    const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionName: `Mac mini-${mission.itemKey}`, sessionRef: "ses_turn_merge" },
    });
    const listed = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ id: string }> }>();
    const sessionId = listed.sessions[0]!.id;
    const snapshot = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], ...payload },
    });
    const turnState = async () => (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ turnState: Record<string, unknown> }>().turnState;

    // A healthy report establishes the full state.
    expect((await snapshot({
      turnActive: true, waitingForInput: true, turnStartedAt: "2026-09-26T00:00:00.000Z",
    })).statusCode).toBe(204);
    // A degraded snapshot carries none of it — no turn fields at all.
    expect((await snapshot({ status: "unavailable" })).statusCode).toBe(204);
    expect(await turnState()).toMatchObject({ turnActive: true, waitingForInput: true });
    // A partial report overwrites what it carries and keeps the rest.
    expect((await snapshot({ turnActive: false })).statusCode).toBe(204);
    expect(await turnState()).toMatchObject({ turnActive: false, waitingForInput: true, turnStartedAt: "2026-09-26T00:00:00.000Z" });
  });

  it("refuses a Codex link that carries more than a thread id", async () => {
    const { app, node, dispatchId } = await queuedDispatch();
    const result = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionUrl: "codex://threads/abc?prompt=rm" },
    });
    expect(result.statusCode).toBe(400);
  });

  it("refuses a session URL that is not an https link", async () => {
    const { app, node, dispatchId } = await queuedDispatch();
    const result = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionUrl: "javascript:alert(1)" },
    });
    expect(result.statusCode).toBe(400);
  });

  it("keeps one node from reading or answering another node's dispatch", async () => {
    const { app, dispatchId } = await queuedDispatch();
    const other = await registeredNode(app, "Laptop");
    await heartbeat(app, other.token);

    expect((await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${other.token}` },
    })).statusCode).toBe(204);

    const stolen = await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${other.token}` },
      payload: { status: "launched" },
    });
    expect(stolen.statusCode).toBe(404);
  });


  describe("Gzip snapshot uploads (AND-182)", () => {
    /** A claimed, launched dispatch with one mirrored session to report into. */
    async function launchedSession() {
      const { app, cookie, node, mission, dispatchId } = await queuedDispatch();
      await app.inject({
        method: "POST",
        url: "/api/v1/node/dispatches/claim-next",
        headers: { authorization: `Bearer ${node.token}` },
      });
      await app.inject({
        method: "POST",
        url: `/api/v1/node/dispatches/${dispatchId}/result`,
        headers: { authorization: `Bearer ${node.token}` },
        payload: {
          status: "launched",
          sessionName: `Mac mini-${mission.itemKey}`,
          sessionRef: "11111111-2222-4333-8444-555555555555",
        },
      });
      const sessionId = (await app.inject({
        method: "GET",
        url: "/api/v1/node/agent-sessions",
        headers: { authorization: `Bearer ${node.token}` },
      })).json<{ sessions: Array<{ id: string }> }>().sessions[0]!.id;
      return { app, cookie, node, sessionId };
    }

    function snapshotPayload(messageCount: number, messageSize: number): string {
      return JSON.stringify({
        status: "idle",
        messages: Array.from({ length: messageCount }, (_, index) => ({
          sourceId: `u${index}`,
          turnId: "t1",
          role: "user",
          text: "x".repeat(messageSize),
        })),
      });
    }

    it("accepts a gzip-compressed snapshot and stores the decoded messages", async () => {
      const { app, cookie, node, sessionId } = await launchedSession();
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}`, "content-encoding": "gzip", "content-type": "application/json" },
        payload: gzipSync(Buffer.from(snapshotPayload(3, 20_000), "utf8")),
      });
      expect(response.statusCode).toBe(204);

      const detail = (await app.inject({
        method: "GET",
        url: `/api/v1/agent-sessions/${sessionId}`,
        headers: { cookie },
      })).json<{ messages: Array<{ text: string }> }>();
      expect(detail.messages).toHaveLength(3);
      expect(detail.messages.every((message) => message.text.length === 20_000)).toBe(true);
    });

    it("refuses a corrupt gzip body", async () => {
      const { app, node, sessionId } = await launchedSession();
      // Random bytes, so the compressed stream really is a third of the body:
      // repeated text would compress below the cut and still decode whole.
      const whole = gzipSync(Buffer.from(JSON.stringify({
        status: "idle",
        messages: [0, 1].map((index) => ({
          sourceId: `u${index}`, turnId: "t1", role: "user", text: randomBytes(30_000).toString("base64"),
        })),
      }), "utf8"));
      const truncated = whole.subarray(0, Math.floor(whole.length / 3));
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}`, "content-encoding": "gzip", "content-type": "application/json" },
        payload: truncated,
      });
      if (response.statusCode !== 400) console.log("DBGA", response.statusCode, response.body.slice(0, 600));
      expect(response.statusCode).toBe(400);
    });

    it("carries a decoded body past the framework's default limit", async () => {
      const { app, node, sessionId } = await launchedSession();
      // ~2.1 MB decoded, over the 1 MiB default the route no longer inherits.
      const payload = Buffer.from(snapshotPayload(30, 70_000), "utf8");
      expect(payload.length).toBeGreaterThan(1024 * 1024);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}`, "content-encoding": "gzip", "content-type": "application/json" },
        payload: gzipSync(payload),
      });
      expect(response.statusCode).toBe(204);
    });

    it("still refuses a decoded body larger than the snapshot limit", async () => {
      const { app, node, sessionId } = await launchedSession();
      // ~32.3 MB decoded: over the route's 32 MiB bound even though the gzipped
      // wire body stays small -- the limit counts decoded bytes.
      const payload = Buffer.from(snapshotPayload(470, 72_000), "utf8");
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}`, "content-encoding": "gzip", "content-type": "application/json" },
        payload: gzipSync(payload),
      });
      if (response.statusCode !== 413) console.log("DGBB", response.statusCode, response.body.slice(0, 600));
      expect(response.statusCode).toBe(413);
    });
  });
});

describe("Account scoping", () => {
  it("hides another account's nodes and refuses to dispatch to them", async () => {
    const { app } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token);

    const { app: otherApp, cookie: otherCookie } = await signedInApp(adminAccount("account-test-2"));
    const visible = await otherApp.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie: otherCookie } });
    expect(visible.json<{ nodes: unknown[] }>().nodes).toEqual([]);

    // Same database would be the sharper test, but each app gets its own; what
    // this proves is that a node id from elsewhere is not addressable.
    const foreign = await otherApp.inject({
      method: "DELETE",
      url: `/api/v1/nodes/${node.nodeId}`,
      headers: { cookie: otherCookie },
    });
    expect(foreign.statusCode).toBe(404);
  });
});

/** A launched Codex dispatch with a mirrored session, as the Mac reports one. */
async function launchedCodexSession(
  app: FastifyInstance, cookie: string, productName = "Mission GO", keyPrefix = "AND",
) {
  const node = await registeredNode(app);
  await heartbeat(app, node.token, "codex");
  const mission = await readyItem(app, cookie, productName, keyPrefix);
  await app.inject({
    method: "PUT",
    url: `/api/v1/nodes/${node.nodeId}/repos`,
    headers: { cookie },
    payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/dispatches",
    headers: { cookie },
    payload: { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey] },
  });
  const dispatchId = created.json<{ id: string }>().id;
  await app.inject({
    method: "POST",
    url: "/api/v1/node/dispatches/claim-next",
    headers: { authorization: `Bearer ${node.token}` },
  });
  await app.inject({
    method: "POST",
    url: `/api/v1/node/dispatches/${dispatchId}/result`,
    headers: { authorization: `Bearer ${node.token}` },
    payload: { status: "launched", sessionRef: randomUUID() },
  });
  const sessionId = (await app.inject({
    method: "GET",
    url: `/api/v1/items/${mission.itemKey}/dispatches`,
    headers: { cookie },
  })).json<{ dispatches: Array<{ agentSessionId: string }> }>().dispatches[0]!.agentSessionId;
  return { node, mission, dispatchId, sessionId };
}

describe("Linux node native approvals (AND-359)", () => {
  it("preserves source choices through the snapshot API and refuses invented grants", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    const options = [{ id: "choice-0", kind: "choice", label: "Proceed once" }, { id: "decline", kind: "decline" }];
    const snapshot = await app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` }, payload: { status: "active", messages: [], approval: {
        id: "native-prompt", kind: "manual", status: "pending", turnId: "turn", action: "Confirm native request", startedAtMs: Date.now(), options,
      } } });
    expect(snapshot.statusCode).toBe(204);
    const listed = await app.inject({ method: "GET", url: `/api/v1/agent-sessions?productId=${mission.productId}`, headers: { cookie } });
    expect(listed.json().sessions.find((session: { id: string }) => session.id === sessionId).approval.options).toEqual(options);
    const decide = (choice: string) => app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/approvals/native-prompt/decision`,
      headers: { cookie }, payload: { decision: choice } });
    expect((await decide("acceptForSession")).statusCode).toBe(400);
    expect((await decide("choice-0")).statusCode).toBe(200);
  });
});

describe("Unread conversations (AND-135)", () => {
  type Row = { id: string; unread: boolean; unreadAt?: string };

  async function row(app: FastifyInstance, cookie: string, productId: string): Promise<Row> {
    return (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${productId}`,
      headers: { cookie },
    })).json<{ sessions: Row[] }>().sessions[0]!;
  }

  async function snapshot(
    app: FastifyInstance,
    token: string,
    sessionId: string,
    payload: Record<string, unknown>,
  ) {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    expect(response.statusCode).toBe(204);
  }

  it("turns unread for a new Agent message and stays read through connectivity and sync noise", async () => {
    const { app, cookie, databasePath } = await signedInApp();
    const { node, mission, dispatchId, sessionId } = await launchedCodexSession(app, cookie);
    const answered = [
      { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
      { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "I found the cause." },
    ];

    // A launch that has said nothing yet is not something to come back for.
    expect((await row(app, cookie, mission.productId)).unread).toBe(false);

    await snapshot(app, node.token, sessionId, { status: "idle", messages: answered });
    const fresh = await row(app, cookie, mission.productId);
    expect(fresh).toMatchObject({ unread: true });
    expect(fresh.unreadAt).toBeTruthy();

    const read = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/read`,
      headers: { cookie },
      payload: { through: fresh.unreadAt },
    });
    expect(read.statusCode).toBe(204);
    expect((await row(app, cookie, mission.productId)).unread).toBe(false);

    // A sync error, its recovery, a plain re-read and the Mac dropping off the
    // network all used to relight old conversations.
    await snapshot(app, node.token, sessionId, {
      status: "unavailable", error: "Codex app-server is not running.", messages: answered,
    });
    await snapshot(app, node.token, sessionId, { status: "idle", messages: answered });
    await snapshot(app, node.token, sessionId, { status: "idle", messages: answered });
    const database = new DatabaseSync(databasePath);
    database.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:00.000Z", node.nodeId);
    database.close();
    expect((await row(app, cookie, mission.productId)).unread).toBe(false);

    // Streamed text growing on a message already seen is not a new message.
    await snapshot(app, node.token, sessionId, {
      status: "idle",
      messages: [answered[0], { ...answered[1], text: "I found the cause, and the fix." }],
    });
    expect((await row(app, cookie, mission.productId)).unread).toBe(false);

    await snapshot(app, node.token, sessionId, {
      status: "idle",
      messages: [...answered, { sourceId: "a2", turnId: "t2", role: "agent", text: "Here is a follow-up." }],
    });
    expect((await row(app, cookie, mission.productId)).unread).toBe(true);
  });

  it("keeps a message that lands after the displayed list unread", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, dispatchId, sessionId } = await launchedCodexSession(app, cookie);
    await snapshot(app, node.token, sessionId, {
      status: "active",
      messages: [{ sourceId: "a1", turnId: "t1", role: "agent", text: "Working on it." }],
    });
    const displayed = await row(app, cookie, mission.productId);
    // The turn ends between the list poll and the read call.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await snapshot(app, node.token, sessionId, {
      status: "idle",
      messages: [{ sourceId: "a1", turnId: "t1", role: "agent", text: "Working on it." }],
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/read`,
      headers: { cookie },
      payload: { through: displayed.unreadAt },
    });
    expect((await row(app, cookie, mission.productId)).unread).toBe(true);
  });

  it("refuses to mark another account's hand-off read", async () => {
    const { app, cookie } = await signedInApp();
    const { dispatchId } = await launchedCodexSession(app, cookie);
    const foreign = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${randomUUID()}/read`,
      headers: { cookie },
      payload: { through: new Date().toISOString() },
    });
    expect(foreign.statusCode).toBe(404);
    const invalid = await app.inject({
      method: "POST",
      url: `/api/v1/dispatches/${dispatchId}/read`,
      headers: { cookie },
      payload: { through: "yesterday" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("Archiving a finished hand-off (AND-129)", () => {
  async function move(app: FastifyInstance, cookie: string, itemKey: string, steps: Array<[string, string]>) {
    for (const [to, reason] of steps) {
      const moved = await versionedTestRequest(app, {
        method: "POST",
        url: `/api/v1/items/${itemKey}/transitions`,
        headers: { cookie },
        payload: { to, reason: ["development_complete","pending_verification"].includes(to) ? "manual_override" : reason, note: `Moved to ${to} by the AND-129 test.` },
      });
      if (moved.statusCode !== 200) throw new Error(`${itemKey} → ${to}: ${moved.statusCode} ${moved.body}`);
    }
  }
  const toDone: Array<[string, string]> = [
    ["in_progress", "claim"],
    ["development_complete", "resolution_submitted"],
    ["pending_verification", "release_verified"],
    ["done", "verification_passed"],
  ];

  async function secondItem(app: FastifyInstance, cookie: string, productId: string) {
    const item = await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId, status: "ready", type: "task", priority: "normal",
        title: "Second", description: "also dispatched", environment: { platform: "web" },
      },
    });
    return item.json<{ key: string }>().key;
  }

  async function batchSession(app: FastifyInstance, cookie: string) {
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "codex");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    const second = await secondItem(app, cookie, mission.productId);
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const dispatchId = (await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey, second] },
    })).json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionRef: "thread-and-129" },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    })).json<{ dispatches: Array<{ agentSessionId: string }> }>().dispatches[0]!.agentSessionId;
    return { node, mission, second, dispatchId, sessionId };
  }

  async function listed(app: FastifyInstance, cookie: string, productId: string) {
    return (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ id: string; archivedAt?: string; activityAt: string; unread: boolean }> }>()
      .sessions[0]!;
  }

  async function nodeSessions(app: FastifyInstance, token: string) {
    return (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${token}` },
    })).json<{ sessions: Array<{ id: string; archiveInSource?: boolean; lifecycle: string }> }>().sessions;
  }

  it("archives once every item is done or cancelled, asks the Mac to archive the Codex thread, and lets a restore stick", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, second, sessionId } = await batchSession(app, cookie);

    await move(app, cookie, mission.itemKey, toDone);
    const halfway = await listed(app, cookie, mission.productId);
    expect(halfway.archivedAt).toBeUndefined();

    await move(app, cookie, second, [["cancelled", "cancelled"]]);
    const finished = await listed(app, cookie, mission.productId);
    expect(finished.archivedAt).toBeTruthy();
    // Quiet: an automatic archive neither reorders the list nor makes it unread.
    expect(finished.activityAt).toBe(halfway.activityAt);
    expect(finished.unread).toBe(false);

    const asked = (await nodeSessions(app, node.token)).find((session) => session.id === sessionId);
    expect(asked).toMatchObject({ archiveInSource: true });

    const reported = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], sourceArchived: true },
    });
    expect(reported.statusCode).toBe(204);
    expect((await nodeSessions(app, node.token)).some((session) => session.id === sessionId)).toBe(false);
    const detail = (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
    })).json<{ archivedSource: string }>();
    // Still MissionGo's archive, so a person can restore it here.
    expect(detail.archivedSource).toBe("missiongo");

    const restored = await app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
      payload: { archived: false },
    });
    expect(restored.statusCode).toBe(200);
    // Acceptance does not stop the underlying execution. This fixture now reports it ended before re-opening.
    app.missionGoStore.database.connection.prepare("UPDATE item_executions SET status='completed' WHERE item_id=(SELECT id FROM work_items WHERE item_key=?)").run(mission.itemKey);
    app.missionGoStore.database.connection.prepare("UPDATE agent_sessions SET status='idle',turn_state_json='{}' WHERE dispatch_id IN (SELECT dispatch_id FROM dispatch_items WHERE item_id=(SELECT id FROM work_items WHERE item_key=?))").run(mission.itemKey);
    await move(app, cookie, mission.itemKey, [["ready", "reopened"], ...toDone]);
    expect((await listed(app, cookie, mission.productId)).archivedAt).toBeUndefined();
  });

  it("archives the Codex thread when a person archives in MissionGo, and restores it when they restore", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await batchSession(app, cookie);
    const setArchived = (archived: boolean) => app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}`,
      headers: { cookie },
      payload: { archived },
    });
    const snapshot = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], ...payload },
    });

    // An idle session the Mac just reported on would otherwise wait out the
    // idle cool-down before the archive request reaches it.
    await snapshot({});
    expect((await setArchived(true)).statusCode).toBe(200);
    expect((await nodeSessions(app, node.token)).find((session) => session.id === sessionId))
      .toMatchObject({ archiveInSource: true });
    await snapshot({ sourceArchived: true });
    expect((await nodeSessions(app, node.token)).some((session) => session.id === sessionId)).toBe(false);

    expect((await setArchived(false)).statusCode).toBe(200);
    expect((await nodeSessions(app, node.token)).find((session) => session.id === sessionId))
      .toMatchObject({ restoreInSource: true });
    // A snapshot taken before the Mac restored the thread still reads it as
    // archived; that must not archive the conversation again.
    await snapshot({ sourceArchived: true });
    expect((await listed(app, cookie, mission.productId)).archivedAt).toBeUndefined();

    await snapshot({ sourceArchived: false, sourceRestored: true });
    expect((await nodeSessions(app, node.token)).find((session) => session.id === sessionId)?.restoreInSource)
      .toBeUndefined();
    expect((await listed(app, cookie, mission.productId)).archivedAt).toBeUndefined();
  });

  it("leaves a batch where everything was cancelled for a person", async () => {
    const { app, cookie } = await signedInApp();
    const { mission, second } = await batchSession(app, cookie);
    await move(app, cookie, mission.itemKey, [["cancelled", "cancelled"]]);
    await move(app, cookie, second, [["cancelled", "cancelled"]]);
    expect((await listed(app, cookie, mission.productId)).archivedAt).toBeUndefined();
  });

  it("stops asking for a source archive the Mac could not perform", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, second, sessionId } = await batchSession(app, cookie);
    await move(app, cookie, mission.itemKey, toDone);
    await move(app, cookie, second, toDone);
    await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], sourceArchiveError: "thread not found" },
    });
    expect((await nodeSessions(app, node.token)).some((session) => session.id === sessionId)).toBe(false);
    expect((await listed(app, cookie, mission.productId)).archivedAt).toBeTruthy();
  });
});

describe("Model, effort and running-session settings (AND-130)", () => {
  const codexModels = [
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
    { id: "gpt-5.5-mini", label: "GPT-5.5 mini", efforts: ["low", "medium"] },
  ];

  async function modelHeartbeat(app: FastifyInstance, token: string, models?: unknown) {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        agents: [{
          kind: "codex", planApprovalProtocol: 1, version: "0.155.1", ...(models ? { models } : {}), ready: true,
          skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" },
        }],
        repoCandidates: [],
      },
    });
    expect(response.statusCode).toBe(200);
  }

  async function mappedProduct(app: FastifyInstance, cookie: string, nodeId: string) {
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    return mission;
  }

  function dispatch(app: FastifyInstance, cookie: string, payload: Record<string, unknown>) {
    return app.inject({ method: "POST", url: "/api/v1/dispatches", headers: { cookie }, payload });
  }

  it("dispatches with a model and effort the Mac offers and hands them to the Mac", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await modelHeartbeat(app, node.token, codexModels);
    const mission = await mappedProduct(app, cookie, node.nodeId);
    const base = { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey] };

    const invalidModel = await dispatch(app, cookie, { ...base, model: "gpt-9" });
    expect(invalidModel.statusCode).toBe(400);
    expect(invalidModel.json().code).toBe("agent_model_unavailable");
    const invalidEffort = await dispatch(app, cookie, { ...base, model: "gpt-5.5-mini", effort: "high" });
    expect(invalidEffort.statusCode).toBe(400);
    expect(invalidEffort.json().code).toBe("agent_effort_unavailable");
    const created = await dispatch(app, cookie, { ...base, model: "gpt-5.5", effort: "high" });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ model: "gpt-5.5", effort: "high" });

    const claim = await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(claim.json()).toMatchObject({ mode: "plan", model: "gpt-5.5", effort: "high" });
  });

  it("refuses a model choice for a Mac whose client cannot make one, and still dispatches without", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await modelHeartbeat(app, node.token);
    const mission = await mappedProduct(app, cookie, node.nodeId);
    const base = { nodeId: node.nodeId, agentKind: "codex", mode: "plan", itemKeys: [mission.itemKey] };
    const refused = await dispatch(app, cookie, { ...base, effort: "high" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "node_upgrade_required" });
    expect((await dispatch(app, cookie, base)).statusCode).toBe(201);
  });

  it("keeps the vendor a Mac groups its models under, so the console can group them (AND-189)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await modelHeartbeat(app, node.token, [
      { id: "zai-coding-plan/glm-5.3", label: "GLM-5.3", provider: "Z.AI Coding Plan", efforts: [] },
      { id: "deepseek/deepseek-v4", label: "DeepSeek V4", provider: "DeepSeek", efforts: [] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: [] },
    ]);
    const nodes = await app.inject({ method: "GET", url: "/api/v1/nodes", headers: { cookie } });
    const models = nodes.json<{ nodes: Array<{ agents: Array<{ kind: string; models: unknown[] }> }> }>()
      .nodes[0]!.agents.find((agent) => agent.kind === "codex")!.models as Array<Record<string, unknown>>;
    expect(models).toEqual([
      { id: "zai-coding-plan/glm-5.3", label: "GLM-5.3", provider: "Z.AI Coding Plan", efforts: [] },
      { id: "deepseek/deepseek-v4", label: "DeepSeek V4", provider: "DeepSeek", efforts: [] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: [] },
    ]);
    // A provider that is not a name is a bad heartbeat, not a silent guess.
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        agents: [{
          kind: "codex", planApprovalProtocol: 1, version: "0.155.1", ready: true,
          models: [{ id: "m", label: "M", provider: 7, efforts: [] }],
          skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" },
        }],
        repoCandidates: [],
      },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("reports what the agent uses and carries a running change to the Mac once", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    await modelHeartbeat(app, node.token, codexModels);
    const listSettings = async () => (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ settings: Record<string, unknown> }> }>().sessions[0]!.settings;
    const nodeSession = async () => (await app.inject({
      method: "GET",
      url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    })).json<{ sessions: Array<Record<string, unknown>> }>().sessions.find((session) => session.id === sessionId)!;
    const report = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], ...payload },
    });

    await report({ mode: "auto", model: "gpt-5.5", effort: "medium", settingsRevision: 1 });
    expect(await listSettings()).toMatchObject({ mode: "auto", model: "gpt-5.5", effort: "medium", adjustable: true });

    const change = (payload: Record<string, unknown>) => app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}/settings`,
      headers: { cookie },
      payload,
    });
    expect((await change({ model: "gpt-9" })).statusCode).toBe(400);
    expect((await change({ mode: "acceptEdits" })).statusCode).toBe(400);
    const requested = await change({ mode: "default", effort: "high" });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ pending: { mode: "default", effort: "high", revision: 2 } });
    expect(await nodeSession()).toMatchObject({
      desiredSettings: { mode: "default", effort: "high", revision: 2 },
      appliedSettingsRevision: 1,
    });

    expect((await report({ mode: "default", model: "gpt-5.5", effort: "high", settingsRevision: 2 })).statusCode).toBe(204);
    const applied = await listSettings();
    expect(applied).toMatchObject({ mode: "default", effort: "high" });
    expect(applied.pending).toBeUndefined();
    // A later model-only change must not silently discard an earlier explicit
    // effort request. Refuse it without minting a revision or changing reality.
    const incompatibleModel = await change({ model: "gpt-5.5-mini" });
    expect(incompatibleModel.statusCode).toBe(400);
    expect(incompatibleModel.json().code).toBe("agent_effort_unavailable");
    expect(await listSettings()).toMatchObject({ model: "gpt-5.5", effort: "high" });
    // Nothing left to deliver, so the idle session drops out of the Mac's next poll.
    expect(await nodeSession()).toBeUndefined();

    // A change the Mac cannot apply is reported once and not sent again.
    await change({ model: "gpt-5.5-mini", effort: "low" });
    await report({ settingsRevision: 3, settingsError: "set_model failed" });
    const failed = await listSettings();
    expect(failed).toMatchObject({ error: "set_model failed", mode: "default", requestedModel: "gpt-5.5-mini" });
    expect(failed.pending).toBeUndefined();
    expect(await nodeSession()).toBeUndefined();

    // The selected code remains distinct from the Mac's reported id after a
    // successful change and after a later change that only touches effort.
    await change({ model: "gpt-5.5-mini" });
    await report({ model: "gpt-5.5", settingsRevision: 4 });
    expect(await listSettings()).toMatchObject({ requestedModel: "gpt-5.5-mini", model: "gpt-5.5" });
    await change({ effort: "medium" });
    expect(await listSettings()).toMatchObject({ requestedModel: "gpt-5.5-mini", pending: { revision: 5 } });
    await report({ settingsRevision: 5 });
    expect(await listSettings()).toMatchObject({ requestedModel: "gpt-5.5-mini", model: "gpt-5.5" });
  });

  it("refuses to change a running session on a Mac whose client cannot", async () => {
    const { app, cookie } = await signedInApp();
    const { sessionId } = await launchedCodexSession(app, cookie);
    const refused = await app.inject({
      method: "PATCH",
      url: `/api/v1/agent-sessions/${sessionId}/settings`,
      headers: { cookie },
      payload: { mode: "default" },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "node_upgrade_required" });
  });

  it("keeps the custom endpoint a snapshot reports beside the model name (AND-161)", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    const listSettings = async () => (await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ settings: Record<string, unknown> }> }>().sessions[0]!.settings;
    const report = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], ...payload },
    });

    // A proxy answering under the official model ids leaves `model` looking
    // official; the endpoint host is what says where the answers came from.
    await report({ model: "claude-opus-4-5", modelEndpoint: "proxy.internal.example" });
    expect(await listSettings()).toMatchObject({ model: "claude-opus-4-5", modelEndpoint: "proxy.internal.example" });

    // A later snapshot without one keeps the last known endpoint, the same way
    // it keeps the last known model.
    await report({ model: "claude-opus-4-5" });
    expect(await listSettings()).toMatchObject({ modelEndpoint: "proxy.internal.example" });
  });

  it("keeps an account's dispatch defaults", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    expect((await app.inject({ method: "GET", url: "/api/v1/dispatch-defaults", headers: { cookie } })).json())
      .toEqual({ agents: {} });
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/dispatch-defaults",
      headers: { cookie },
      payload: {
        nodeId: node.nodeId,
        agentKind: "codex",
        agents: { codex: { mode: "default", model: "gpt-5.5", effort: "high" }, claude_code: { mode: "plan" } },
      },
    });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/dispatch-defaults", headers: { cookie } })).json())
      .toEqual({
        nodeId: node.nodeId,
        agentKind: "codex",
        agents: { codex: { mode: "default", model: "gpt-5.5", effort: "high" }, claude_code: { mode: "plan" } },
      });
    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/dispatch-defaults",
      headers: { cookie },
      payload: { agents: { codex: { mode: "acceptEdits" } } },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("Widget summary (AND-149)", () => {
  async function snapshot(app: FastifyInstance, token: string, sessionId: string, messages: unknown[]) {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: "idle", messages },
    });
    expect(response.statusCode).toBe(204);
  }

  async function summary(app: FastifyInstance, cookie: string) {
    const response = await app.inject({ method: "GET", url: "/api/v1/widget/summary", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<Record<string, Record<string, unknown>>>();
  }

  it("counts what the console and the ready list would show, across products", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    await snapshot(app, node.token, sessionId, [
      { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
      {
        sourceId: "a1", turnId: "t1", role: "agent", text: "Pick a scope.",
        questions: [{ title: "Scope", options: ["Small", "Full"] }],
      },
    ]);
    const other = await readyItem(app, cookie, "Hermes GO", "HG");
    await app.inject({
      method: "POST",
      url: "/api/v1/items",
      headers: { cookie },
      payload: {
        productId: other.productId, status: "ready", type: "task", priority: "normal",
        title: "HG second", description: "more", environment: { platform: "web" },
      },
    });

    expect(await summary(app, cookie)).toMatchObject({
      agent: {
        attention: 1,
        unread: 1,
        active: 0,
        failed: 0,
        attentionProductId: mission.productId,
        attentionSessionId: sessionId,
        unreadProductId: mission.productId,
      },
      items: { ready: 3, readyProductId: other.productId },
    });
  });

  it("gives every Mac separate cross-product attention and unread counts", async () => {
    const { app, cookie } = await signedInApp();
    const first = await launchedCodexSession(app, cookie);
    const second = await launchedCodexSession(app, cookie, "Another GO", "OTH");
    const count = (token: string) => app.inject({
      method: "GET", url: "/api/v1/node/attention-summary",
      headers: { authorization: `Bearer ${token}` },
    });
    expect((await count(first.node.token)).json()).toEqual({ attention: 0, unread: 0 });

    for (const entry of [first, second]) {
      await snapshot(app, entry.node.token, entry.sessionId, [
        { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
        {
          sourceId: "a1", turnId: "t1", role: "agent", text: "Pick a scope.",
          questions: [{ title: "Scope", options: ["Small", "Full"] }],
        },
      ]);
    }
    const counted = await count(first.node.token);
    expect(counted.statusCode).toBe(200);
    expect(counted.headers["cache-control"]).toBe("no-store");
    expect(counted.json()).toEqual({ attention: 2, unread: 2 });
    expect((await count(second.node.token)).json()).toEqual({ attention: 2, unread: 2 });
    expect((await summary(app, cookie)).agent.attention).toBe(2);
    expect((await summary(app, cookie)).agent.unread).toBe(2);

    const preview = await app.inject({
      method: "GET", url: "/api/v1/node/unread-sessions",
      headers: { authorization: `Bearer ${first.node.token}` },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers["cache-control"]).toBe("no-store");
    expect(preview.json()).toMatchObject({
      totalUnread: 2,
      sessions: expect.arrayContaining([
        expect.objectContaining({ sessionId: first.sessionId, agentKind: "codex",
          items: [{ key: first.mission.itemKey, productId: first.mission.productId, title: "AND work" }] }),
        expect.objectContaining({ sessionId: second.sessionId, agentKind: "codex",
          items: [{ key: second.mission.itemKey, productId: second.mission.productId, title: "OTH work" }] }),
      ]),
    });
    expect((await app.inject({ method: "GET", url: "/api/v1/node/unread-sessions", headers: { cookie } })).statusCode).toBe(401);

    const listed = (await app.inject({
      method: "GET", url: `/api/v1/agent-sessions?productId=${first.mission.productId}`,
      headers: { cookie },
    })).json<{ sessions: Array<{ id: string; unreadAt?: string }> }>().sessions;
    const unreadAt = listed.find((session) => session.id === first.sessionId)?.unreadAt;
    expect(unreadAt).toBeTruthy();
    const read = await app.inject({
      method: "POST", url: `/api/v1/dispatches/${first.dispatchId}/read`,
      headers: { cookie }, payload: { through: unreadAt },
    });
    expect(read.statusCode).toBe(204);
    expect((await count(first.node.token)).json()).toEqual({ attention: 2, unread: 1 });
    expect((await app.inject({ method: "GET", url: "/api/v1/node/unread-sessions",
      headers: { authorization: `Bearer ${first.node.token}` } })).json().sessions.map(
      (session: { sessionId: string }) => session.sessionId,
    )).toEqual([second.sessionId]);
    expect((await summary(app, cookie)).agent).toMatchObject({ attention: 2, unread: 1 });

    for (const [entry, remainingAttention, remainingUnread] of [[first, 1, 1], [second, 0, 0]] as const) {
      const archived = await app.inject({
        method: "PATCH", url: `/api/v1/agent-sessions/${entry.sessionId}`,
        headers: { cookie }, payload: { archived: true },
      });
      expect(archived.statusCode).toBe(200);
      expect((await count(first.node.token)).json()).toEqual({ attention: remainingAttention, unread: remainingUnread });
    }
    expect((await app.inject({ method: "GET", url: "/api/v1/node/unread-sessions",
      headers: { authorization: `Bearer ${first.node.token}` } })).json()).toMatchObject({ totalUnread: 0, sessions: [] });
    expect((await app.inject({ method: "GET", url: "/api/v1/node/attention-summary", headers: { cookie } })).statusCode).toBe(401);
    expect((await count(loginToken(app))).statusCode).toBe(401);
  });

  it("leaves a conversation that is still running out of the unread counts (AND-260)", async () => {
    const { app, cookie } = await signedInApp();
    const running = await launchedCodexSession(app, cookie);
    const waiting = await launchedCodexSession(app, cookie, "Another GO", "OTH");
    const report = (token: string, sessionId: string, status: string, text: string) => app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status, messages: [{ sourceId: "m1", role: "agent", text }] },
    });
    expect((await report(running.node.token, running.sessionId, "active", "Working on it.")).statusCode).toBe(204);
    expect((await report(waiting.node.token, waiting.sessionId, "idle", "Stopped and waiting.")).statusCode).toBe(204);

    // The running conversation is unread and active; the badge, the menu rows
    // and the widget all count only the one that stopped.
    expect((await app.inject({
      method: "GET", url: "/api/v1/node/attention-summary",
      headers: { authorization: `Bearer ${running.node.token}` },
    })).json()).toEqual({ attention: 0, unread: 1 });
    expect((await app.inject({
      method: "GET", url: "/api/v1/node/unread-sessions",
      headers: { authorization: `Bearer ${running.node.token}` },
    })).json()).toMatchObject({
      totalUnread: 1,
      sessions: [expect.objectContaining({ sessionId: waiting.sessionId })],
    });
    expect((await summary(app, cookie)).agent).toMatchObject({ unread: 1, active: 1 });
  });

  it("shows a product conversation without work items in the unread preview (AND-392)", async () => {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const heartbeatResult = await app.inject({
      method: "POST", url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` },
      payload: {
        agents: [{
          kind: "codex", planApprovalProtocol: 1, version: "0.166.0", ready: true,
          skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" },
        }],
        clientVersion: "1.2.3", repoCandidates: [], supportsFreeSessions: true,
      },
    });
    expect(heartbeatResult.statusCode, heartbeatResult.body).toBe(200);
    const { productId } = await readyItem(app, cookie, "Project GO", "PRJ");
    await app.inject({
      method: "PUT", url: `/api/v1/nodes/${node.nodeId}/repos`, headers: { cookie },
      payload: { repos: [{ productId, repoPath: "/Users/dev/Projects/project-go" }] },
    });
    const started = await app.inject({
      method: "POST", url: "/api/v1/project-conversations", headers: { cookie },
      payload: { productId, nodeId: node.nodeId, agentKind: "codex", mode: "plan", requestKey: randomUUID(), text: "这是什么问题？" },
    });
    expect(started.statusCode, started.body).toBe(201);
    const dispatchId = started.json<{ id: string }>().id;
    const startedResult = await app.inject({
      method: "POST", url: `/api/v1/project-conversations/${dispatchId}/start`, headers: { cookie },
      payload: { attachmentIds: [] },
    });
    expect(startedResult.statusCode, startedResult.body).toBe(200);
    const claimed = await app.inject({
      method: "POST", url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(claimed.json<{ dispatchId: string; freeSession?: boolean }>()).toMatchObject({ dispatchId, freeSession: true });
    const launched = await app.inject({
      method: "POST", url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionRef: randomUUID() },
    });
    expect(launched.statusCode, launched.body).toBe(204);
    const session = (await app.inject({
      method: "GET", url: `/api/v1/agent-sessions?productId=${productId}`, headers: { cookie },
    })).json<{ sessions: Array<{ id: string; items: unknown[] }> }>().sessions[0]!;
    expect(session.items).toEqual([]);
    expect((await app.inject({
      method: "POST", url: `/api/v1/node/agent-sessions/${session.id}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [{ sourceId: "a1", role: "agent", text: "先从这个问题说起。" }] },
    })).statusCode).toBe(204);

    // The conversation has nothing to count it by except its product: the Mac
    // refuses a row with neither, so the preview must carry productId.
    const preview = await app.inject({
      method: "GET", url: "/api/v1/node/unread-sessions",
      headers: { authorization: `Bearer ${node.token}` },
    });
    expect(preview.json()).toMatchObject({
      totalUnread: 1,
      sessions: [expect.objectContaining({ sessionId: session.id, productId, title: expect.stringMatching(/^这是什么问题？ · [a-f0-9]{8}$/), items: [] })],
    });
  });

  it("does not spend an AI call on a conversation still waiting to be classified", async () => {
    const provider = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ needsAttention: false, kind: "none", reason: "Done." }) } }],
    }), { status: 200 }));
    const { app, cookie } = await signedInApp(adminAccount(), provider as typeof fetch);
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    // No key yet, so the snapshot leaves the reply pending instead of classifying it.
    await snapshot(app, node.token, sessionId, [
      { sourceId: "u1", turnId: "t1", role: "user", text: "Please inspect it." },
      { sourceId: "a1", turnId: "t1", role: "agent", phase: "final_answer", text: "I shipped it." },
    ]);
    await app.inject({
      method: "PUT",
      url: "/api/v1/ai/title-settings",
      headers: { cookie },
      payload: { apiKey: "secret-deepseek-key" },
    });

    await summary(app, cookie);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider).not.toHaveBeenCalled();

    // The console's own list still classifies, which is what keeps this test honest.
    await app.inject({ method: "GET", url: `/api/v1/agent-sessions?productId=${mission.productId}`, headers: { cookie } });
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
  });

  it("asks for a signed-in account", async () => {
    const { app } = await signedInApp();
    expect((await app.inject({ method: "GET", url: "/api/v1/widget/summary" })).statusCode).toBe(401);
  });
});

describe("Server-side command timeout and alerting (AND-184, AND-203)", () => {
  type ListedSession = {
    id: string;
    command?: { status: string; error?: string; deliveredAt?: string };
    attention: { state: string; kind?: string; reason?: string; revision?: string };
    needsAttention: boolean;
  };

  async function listedSession(app: FastifyInstance, cookie: string, productId: string, sessionId: string) {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/agent-sessions?productId=${productId}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const found = response.json<{ sessions: ListedSession[] }>().sessions
      .find((session) => session.id === sessionId);
    expect(found).toBeTruthy();
    return found!;
  }

  async function enqueueReply(app: FastifyInstance, cookie: string, sessionId: string, text = "Continue.") {
    const reply = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie },
      payload: { text },
    });
    expect(reply.statusCode).toBe(201);
    return reply.json<{ id: string }>().id;
  }

  function backdate(databasePath: string, column: "created_at" | "delivering_at", commandId: string, ageMs: number) {
    const database = new DatabaseSync(databasePath);
    database.prepare(`UPDATE agent_session_commands SET ${column} = ? WHERE id = ?`)
      .run(new Date(Date.now() - ageMs).toISOString(), commandId);
    database.close();
  }

  it("holds an unconfirmed Codex delivery until a person checks it", async () => {
    const { app, cookie, databasePath } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    const commandId = await enqueueReply(app, cookie, sessionId);
    const claimed = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], commandId, commandStatus: "delivering" },
    });
    expect(claimed.statusCode).toBe(204);
    backdate(databasePath, "delivering_at", commandId, 31 * 60_000);

    const session = await listedSession(app, cookie, mission.productId, sessionId);
    expect(session.command).toMatchObject({ status: "delivery_unknown" });
    expect(session.command?.error).toContain("无法确认");
    expect(session.command?.deliveredAt).toBeUndefined();
    expect(session.needsAttention).toBe(true);
    expect(session.attention).toMatchObject({ state: "needed", kind: "action" });
    // No revision: a condition that is still true must not be dismissable.
    expect(session.attention.revision).toBeUndefined();

    const blocked = await app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie }, payload: { text: "Try again." } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: "agent_reply_pending" });
    const nodePoll = await app.inject({ method: "GET", url: "/api/v1/node/agent-sessions",
      headers: { authorization: `Bearer ${node.token}` } });
    expect(nodePoll.statusCode).toBe(200);
    expect(nodePoll.json<{ sessions: Array<{ command?: unknown }> }>().sessions[0]?.command).toBeUndefined();

    const confirmed = await app.inject({ method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands/${commandId}/resolve-delivery`,
      headers: { cookie }, payload: { outcome: "not_received" } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({ status: "cancelled", text: "Continue." });
    await enqueueReply(app, cookie, sessionId, "Try again.");
  });

  it("names the unconfirmed session's own agent when the node reports no error text", async () => {
    // AND-253: the fallback the server writes used to say Codex on every
    // session, so an OpenCode delivery the Mac reported without its own copy
    // read "无法确认 Codex 是否收到这条回复".
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    await heartbeat(app, node.token, "opencode");
    const mission = await readyItem(app, cookie, "Mission GO", "AND");
    await app.inject({
      method: "PUT",
      url: `/api/v1/nodes/${node.nodeId}/repos`,
      headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: "/Users/dev/Projects/missiongo" }] },
    });
    const dispatchId = (await app.inject({
      method: "POST",
      url: "/api/v1/dispatches",
      headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "opencode", mode: "plan", itemKeys: [mission.itemKey] },
    })).json<{ id: string }>().id;
    await app.inject({
      method: "POST",
      url: "/api/v1/node/dispatches/claim-next",
      headers: { authorization: `Bearer ${node.token}` },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/node/dispatches/${dispatchId}/result`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "launched", sessionRef: randomUUID() },
    });
    const sessionId = (await app.inject({
      method: "GET",
      url: `/api/v1/items/${mission.itemKey}/dispatches`,
      headers: { cookie },
    })).json<{ dispatches: Array<{ agentSessionId: string }> }>().dispatches[0]!.agentSessionId;

    const commandId = await enqueueReply(app, cookie, sessionId);
    for (const commandStatus of ["delivering", "delivery_unknown"]) {
      const reported = await app.inject({
        method: "POST",
        url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}` },
        payload: { status: "active", messages: [], commandId, commandStatus },
      });
      expect(reported.statusCode).toBe(204);
    }

    const session = await listedSession(app, cookie, mission.productId, sessionId);
    expect(session.command).toMatchObject({ status: "delivery_unknown" });
    expect(session.command?.error).toContain("OpenCode");
    expect(session.command?.error).not.toContain("Codex");
  });

  it("points out a reply queued far longer than a turn without failing it", async () => {
    const { app, cookie, databasePath } = await signedInApp();
    const { mission, sessionId } = await launchedCodexSession(app, cookie);
    const commandId = await enqueueReply(app, cookie, sessionId);
    backdate(databasePath, "created_at", commandId, 4 * 60 * 60_000);

    const session = await listedSession(app, cookie, mission.productId, sessionId);
    expect(session.command).toMatchObject({ status: "queued" });
    expect(session.needsAttention).toBe(true);
    expect(session.attention).toMatchObject({ state: "needed", kind: "action" });
    expect(session.attention.reason).toContain("3 小时");

    // Not failed: the slot is still occupied and a second reply is refused.
    const duplicate = await app.inject({
      method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands`,
      headers: { cookie },
      payload: { text: "Second reply." },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ code: "agent_reply_pending" });
  });

  it("keeps a normally pending reply quiet", async () => {
    const { app, cookie } = await signedInApp();
    const { mission, sessionId } = await launchedCodexSession(app, cookie);
    await enqueueReply(app, cookie, sessionId);

    const session = await listedSession(app, cookie, mission.productId, sessionId);
    expect(session.command).toMatchObject({ status: "queued" });
    expect(session.needsAttention).toBe(false);
    expect(session.attention.state).not.toBe("needed");
  });

  it("ignores a late claim after an unknown delivery but accepts a proven result", async () => {
    const { app, cookie, databasePath } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    const commandId = await enqueueReply(app, cookie, sessionId);
    await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], commandId, commandStatus: "delivering" },
    });
    backdate(databasePath, "delivering_at", commandId, 31 * 60_000);
    // The read path reaps it.
    expect((await listedSession(app, cookie, mission.productId, sessionId)).command?.status).toBe("delivery_unknown");

    // A reconnect that only now reports the claim must not 409 or resurrect it.
    const lateClaim = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], commandId, commandStatus: "delivering" },
    });
    expect(lateClaim.statusCode).toBe(204);
    expect((await listedSession(app, cookie, mission.productId, sessionId)).command?.status).toBe("delivery_unknown");

    // Work the Mac really did finish is still recorded.
    const lateResult = await app.inject({
      method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "active", messages: [], commandId, commandStatus: "delivered" },
    });
    expect(lateResult.statusCode).toBe(204);
    const settled = await listedSession(app, cookie, mission.productId, sessionId);
    expect(settled.command).toMatchObject({ status: "delivered" });
    expect(settled.needsAttention).toBe(false);
  });

  it("accepts a node's uncertain result and records a human confirmation", async () => {
    const { app, cookie } = await signedInApp();
    const { node, mission, sessionId } = await launchedCodexSession(app, cookie);
    const commandId = await enqueueReply(app, cookie, sessionId);
    await app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "idle", messages: [], commandId, commandStatus: "delivering" } });
    const uncertain = await app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${node.token}` },
      payload: { status: "unavailable", messages: [], commandId, commandStatus: "delivery_unknown" } });
    expect(uncertain.statusCode).toBe(204);
    expect((await listedSession(app, cookie, mission.productId, sessionId)).command?.status).toBe("delivery_unknown");
    const confirmed = await app.inject({ method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands/${commandId}/resolve-delivery`,
      headers: { cookie }, payload: { outcome: "received" } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({ status: "delivered" });
    const repeat = await app.inject({ method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands/${commandId}/resolve-delivery`,
      headers: { cookie }, payload: { outcome: "not_received" } });
    expect(repeat.statusCode).toBe(409);
    await enqueueReply(app, cookie, sessionId, "Next message.");
  });
});

describe("Codex failure diagnostics (HG-193)", () => {
  it("round trips allowlisted failures through node, detail and list, then clears them on recovery", async () => {
    const { app, cookie } = await signedInApp();
    const { node, sessionId } = await launchedCodexSession(app, cookie);
    const snapshot = (payload: unknown, token = node.token) => app.inject({ method: "POST",
      url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
      headers: { authorization: `Bearer ${token}` }, payload });
    const failure = { code: "codex_connection_failed", detail: "Stream disconnected token=private-value /Users/fixture/private.log", turnId: "t1", httpStatusCode: 502 };
    const otherNode = await registeredNode(app, "Other node");
    expect((await snapshot({ status: "failed", messages: [], failure }, otherNode.token)).statusCode).toBe(404);
    expect((await snapshot({ status: "failed", messages: [], failure: { code: "unrecognized", detail: "x" } })).statusCode).toBe(400);
    expect((await snapshot({ status: "failed", messages: [], failure })).statusCode).toBe(204);
    const detail = await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } });
    const list = await app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie } });
    for (const response of [detail, list]) {
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("codex_connection_failed");
      expect(response.body).not.toContain("private-value");
      expect(response.body).not.toContain("/Users/fixture/");
      expect(response.body).not.toContain("codex_turn_failure");
    }
    expect(detail.json()).toMatchObject({ failure: { code: "codex_connection_failed", turnId: "t1", httpStatusCode: 502 } });
    expect((await snapshot({ status: "active", messages: [], failure })).statusCode).toBe(204);
    const recovered = (await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } })).json();
    expect(recovered.failure).toBeUndefined();
    expect(recovered.lastError).toBeUndefined();
    // Old nodes and old plain-text rows do not need a schema migration.
    expect((await snapshot({ status: "failed", messages: [], error: "Old node token=private-value" })).statusCode).toBe(204);
    const legacy = (await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}`, headers: { cookie } })).json();
    expect(legacy.lastError).toBe("Old node [redacted]");
    expect(legacy.failure).toBeUndefined();
  });
});

describe("Opt-in dispatch defaults (AND-468)", () => {
  async function fixture() {
    const { app, cookie } = await signedInApp();
    const node = await registeredNode(app);
    const mission = await readyItem(app, cookie, "Defaults", "DF");
    const second = await app.inject({ method: "POST", url: "/api/v1/items", headers: { cookie }, payload: {
      productId: mission.productId, status: "ready", type: "task", priority: "normal",
      title: "Second dispatch", description: "Another selection", environment: { platform: "web" },
    } });
    expect((await app.inject({ method: "POST", url: "/api/v1/node/heartbeat",
      headers: { authorization: `Bearer ${node.token}` }, payload: {
        agents: [{ kind: "codex", planApprovalProtocol: 1, ready: true, models: [{ id: "fixture-model", label: "Fixture", efforts: ["high"] }],
          skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" } }],
        clientVersion: "1.2.3", repoCandidates: [],
      } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: `/api/v1/nodes/${node.nodeId}/repos`, headers: { cookie },
      payload: { repos: [{ productId: mission.productId, repoPath: join(tmpdir(), "missiongo-defaults-fixture") }] } })).statusCode).toBe(200);
    const dispatch = (itemKey = mission.itemKey, mode = "plan", saveAsDefault = false) => app.inject({ method: "POST", url: "/api/v1/dispatches", headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode, model: "fixture-model", effort: "high", itemKeys: [itemKey], saveAsDefault } });
    const defaults = async () => (await app.inject({ method: "GET", url: "/api/v1/dispatch-defaults", headers: { cookie } })).json();
    return { app, cookie, node, mission, secondKey: second.json().key as string, dispatch, defaults };
  }

  it("saves opted-in choices atomically on creation and retains them after a launch failure and later dispatch", async () => {
    const f = await fixture();
    const response = await f.dispatch(f.mission.itemKey, "plan", true);
    expect(response.statusCode).toBe(201);
    const expected = { nodeId: f.node.nodeId, agentKind: "codex", agents: { codex: { mode: "plan", model: "fixture-model", effort: "high" } } };
    expect(await f.defaults()).toEqual(expected);
    await f.app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers: { authorization: `Bearer ${f.node.token}` } });
    expect((await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${response.json().id}/result`,
      headers: { authorization: `Bearer ${f.node.token}` }, payload: { status: "failed", error: "Synthetic launch failure" } })).statusCode).toBe(204);
    expect((await f.dispatch(f.secondKey, "default")).statusCode).toBe(201);
    expect(await f.defaults()).toEqual(expected);
  });

  it("AND-468 preserves other agents when replacing the explicitly selected default",async()=>{
    const f=await fixture();
    expect((await f.app.inject({method:"PUT",url:"/api/v1/dispatch-defaults",headers:{cookie:f.cookie},payload:{agents:{claude_code:{mode:"plan"}}}})).statusCode).toBe(200);
    expect((await f.dispatch(f.mission.itemKey,"plan",true)).statusCode).toBe(201);
    expect((await f.defaults()).agents).toEqual({claude_code:{mode:"plan"},codex:{mode:"plan",model:"fixture-model",effort:"high"}});
  });
  it("rolls back dispatch creation if opted-in default save cannot be persisted", async () => {
    const f = await fixture();
    const db = f.app.missionGoStore.database.connection;
    db.exec(`CREATE TRIGGER fail_default_initialization BEFORE INSERT ON account_dispatch_defaults
      BEGIN SELECT RAISE(ABORT, 'synthetic initialization failure'); END`);
    expect((await f.dispatch(f.mission.itemKey, "plan", true)).statusCode).toBe(500);
    expect(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get()).toMatchObject({ count: 0 });
    db.exec("DROP TRIGGER fail_default_initialization");
    expect((await f.dispatch()).statusCode).toBe(201);
  });

  it("never replaces explicit saved defaults, including an empty configuration", async () => {
    const f = await fixture();
    const saved = { agents: {} };
    expect((await f.app.inject({ method: "PUT", url: "/api/v1/dispatch-defaults", headers: { cookie: f.cookie }, payload: saved })).statusCode).toBe(200);
    expect((await f.dispatch()).statusCode).toBe(201);
    expect(await f.defaults()).toEqual(saved);
  });

  it("does not save on rejection or unchecked acceptance and isolates accounts", async () => {
    const f = await fixture();
    expect((await f.dispatch("DF-99999", "plan", true)).statusCode).toBe(404);
    expect(await f.defaults()).toEqual({ agents: {} });
    const responses = await Promise.all([f.dispatch(f.mission.itemKey, "plan", true), f.dispatch(f.secondKey, "default")]);
    expect(responses.map(response => response.statusCode)).toEqual([201, 201]);
    const defaults = await f.defaults();
    expect(defaults.agents.codex.mode).toBe(responses[0]!.json().mode);
    const other = f.app.missionGoAccounts.createAccount({ email: "defaults-other@example.test", password: "synthetic defaults password", role: "member" });
    const login = await f.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: other.email, password: "synthetic defaults password" } });
    const cookie = login.headers["set-cookie"]!.toString().split(";")[0]!;
    expect((await f.app.inject({ method: "GET", url: "/api/v1/dispatch-defaults", headers: { cookie } })).json())
      .toEqual({ agents: {} });
  });
});

describe("AND-369 project conversations", () => {
  async function fixture(agentKind = "claude_code", mode = "plan") {
    const { app, cookie } = await signedInApp();
    const product = (await app.inject({ method: "POST", url: "/api/v1/products", headers: { cookie }, payload: { name: "Conversation project", keyPrefix: "CHAT" } })).json();
    const node = await registeredNode(app);
    const headers = { authorization: `Bearer ${node.token}` };
    await app.inject({ method: "POST", url: "/api/v1/node/heartbeat", headers, payload: {
      supportsFreeSessions: true, supportsChatAttachments: true, agents: [{ kind: agentKind, planApprovalProtocol: 1, ready: true, models: [],
        modes: [{mode: "auto", state: "available"}, {mode: "bypassPermissions", state: "available"}],
        skill: { localVersion: MISSIONGO_SKILL_VERSION, expectedVersion: MISSIONGO_SKILL_VERSION, syncState: "ready" } }],
    } });
    await app.inject({ method: "PUT", url: "/api/v1/node/repos", headers,
      payload: { repos: [{ productId: product.id, repoPath: join(tmpdir(), "conversation-fixture") }] } });
    const input = { productId: product.id, nodeId: node.nodeId, agentKind, mode, requestKey: randomUUID(), attachmentCount: 0, text: "讨论一下交互，先别动工" };
    const prepare = (payload = input) => app.inject({ method: "POST", url: "/api/v1/project-conversations", headers: { cookie }, payload });
    const start = (id: string, attachmentIds: string[] = []) => app.inject({ method: "POST", url: `/api/v1/project-conversations/${id}/start`, headers: { cookie }, payload: { attachmentIds } });
    const claim = () => app.inject({ method: "POST", url: "/api/v1/node/dispatches/claim-next", headers });
    return { app, cookie, product, node, headers, input, prepare, start, claim };
  }

  it("AND-468 saves project defaults only with accepted first-send start, rolls back failure and retries the same reservation", async () => {
    const f=await fixture();
    const defaults=async()=>(await f.app.inject({method:"GET",url:"/api/v1/dispatch-defaults",headers:{cookie:f.cookie}})).json();
    const a=(await f.prepare({...f.input,saveAsDefault:true} as typeof f.input)).json();
    expect(await defaults()).toEqual({agents:{}});
    const db=f.app.missionGoStore.database.connection;
    db.exec("CREATE TRIGGER fail_opted_default BEFORE INSERT ON account_dispatch_defaults BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    expect((await f.start(a.id)).statusCode).toBe(500);
    expect(await defaults()).toEqual({agents:{}});
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_session_commands WHERE session_id=?").get(a.agentSessionId)).toEqual({n:0});
    db.exec("DROP TRIGGER fail_opted_default");
    expect((await f.start(a.id)).statusCode).toBe(200);
    const saved=await defaults();expect(saved).toMatchObject({nodeId:f.node.nodeId,agentKind:f.input.agentKind,agents:{[f.input.agentKind]:{mode:f.input.mode}}});
    expect((await f.start(a.id)).statusCode).toBe(200);
    expect(await defaults()).toEqual(saved);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_session_commands WHERE session_id=?").get(a.agentSessionId)).toEqual({n:1});
  });
  it("AND-404 shares a saved, distinct title with the node without renaming legacy conversations", async () => {
    const f = await fixture();
    const db = f.app.missionGoStore.database.connection;
    const list = async () => (await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } })).json().sessions;
    const a = (await f.prepare({ ...f.input, text: "  修复登录\n  问题  " })).json();
    const b = (await f.prepare({ ...f.input, text: "  修复登录\n  问题  ", requestKey: randomUUID() })).json();
    const titles = await list();
    const title = titles.find((s: {id:string}) => s.id === a.agentSessionId).sessionName;
    expect(title).toMatch(/^修复登录 问题 · [a-f0-9]{8}$/);
    expect(titles.find((s: {id:string}) => s.id === b.agentSessionId).sessionName).not.toBe(title);
    await f.start(a.id);
    const job = (await f.claim()).json();
    expect(job).toMatchObject({ dispatchId: a.id, sessionTitle: title, freeSession: true });
    // Native launch reports must not replace the saved console title.
    await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${a.id}/result`, headers: f.headers,
      payload: { status: "launched", sessionName: `Mac mini-${title}`, sessionRef: randomUUID() } });
    expect((await list()).find((s: {id:string}) => s.id === a.agentSessionId).sessionName).toBe(title);
    // A pre-migration row has NULL metadata and retains its prior console/native names.
    db.prepare("UPDATE free_session_starts SET session_title=NULL WHERE dispatch_id=?").run(b.id);
    db.prepare("UPDATE dispatches SET session_name='User custom name' WHERE id=?").run(b.id);
    await f.start(b.id);
    const legacy = (await f.claim()).json();
    expect(legacy.dispatchId).toBe(b.id);
    expect(legacy.sessionTitle).toBeUndefined();
    expect((await list()).find((s: {id:string}) => s.id === b.agentSessionId).sessionName).toBe("修复登录\n  问题");
    expect(db.prepare("SELECT session_name FROM dispatches WHERE id=?").get(b.id)).toMatchObject({ session_name: "User custom name" });
  });

  it("AND-404 bounds Unicode excerpts and gives attachment-only sessions a usable title", () => {
    expect(projectSessionTitle("\n\t", "12345678-abcd")).toBe("附件会话 · 12345678");
    expect(projectSessionTitle("😀".repeat(49), "12345678-abcd")).toBe(`${"😀".repeat(48)}… · 12345678`);
    expect(projectSessionTitle("hello\u0000world\tthere", "12345678-abcd")).toBe("hello world there · 12345678");
  });

  it.each([
    ["codex", "auto", "read-only"], ["claude_code", "auto", "plan"],
    ["claude_code", "bypassPermissions", "plan"], ["opencode", "build", "plan"],
    ["codex", "read-only", "auto"], ["claude_code", "plan", "auto"], ["opencode", "plan", "build"],
  ])("%s project conversation starts in %s and can change permissions without a fabricated plan approval", async (kind, mode, other) => {
    const f = await fixture(kind, mode);
    const d = (await f.prepare()).json();
    expect((await f.start(d.id)).statusCode).toBe(200);
    expect((await f.claim()).json()).toMatchObject({mode, freeSession: true});
    expect((await f.app.inject({method:"POST", url:`/api/v1/node/dispatches/${d.id}/result`, headers:f.headers,
      payload:{status:"launched",sessionRef:randomUUID()}})).statusCode).toBe(204);
    const nodes = async () => (await f.app.inject({method:"GET",url:"/api/v1/node/agent-sessions",headers:f.headers})).json().sessions[0];
    expect((await nodes()).desiredSettings).toMatchObject({mode,planning:false});
    const change = async (mode: string) => f.app.inject({method:"PATCH",url:`/api/v1/agent-sessions/${d.agentSessionId}/settings`,headers:{cookie:f.cookie},payload:{mode}});
    expect((await change(other)).statusCode).toBe(200);
    expect((await nodes()).desiredSettings).toMatchObject({mode:other,planning:false});
    expect((await change(mode)).statusCode).toBe(200);
    const desired=(await nodes()).desiredSettings;
    expect(desired).toMatchObject({mode,planning:false});
    expect(desired.planApproved).toBeUndefined();
    expect(f.app.missionGoStore.database.connection.prepare("SELECT COUNT(*) AS n FROM implementation_plan_approvals").get()).toMatchObject({n:0});
    // A pre-fix session may already have reported the forced planning mode.
    const forced = kind === "codex" ? "read-only" : "plan";
    await f.app.inject({method:"POST",url:`/api/v1/node/agent-sessions/${d.agentSessionId}/snapshot`,headers:f.headers,
      payload:{status:"idle",messages:[],mode:forced,settingsRevision:desired.revision}});
    expect((await change(mode)).statusCode).toBe(200);
    expect((await nodes()).desiredSettings).toMatchObject({mode,planning:false});
    // An ordinary project conversation can later enter scoped item work. Its
    // real proposal gates implementation without changing native permissions.
    const store=f.app.missionGoStore, owner=accountsByApp.get(f.app)!.id;
    const item=store.createWorkItem({productId:f.product.id,title:"Scoped work",description:"Implementation",status:"ready",type:"task",priority:"normal",environment:{platform:"shared"}});
    const plans=new ImplementationPlans(store.database), identity=`dispatch:${d.id}`;
    plans.request(owner,identity,"project-plan",{keys:[item.key],plan:"Implement the scoped change",validation:"Verify it"});
    expect((await change(mode)).statusCode).toBe(200);
    expect((await nodes()).desiredSettings).toMatchObject({mode,planning:false});
    expect(()=>plans.assertApprovedScope(owner,identity,item.key)).toThrow(/approval/);
    plans.record({accountId:owner,identity,revision:"project-plan",planHash:"project-plan",keys:[item.key],source:"web"});
    expect((await nodes()).desiredSettings).toMatchObject({mode,planning:false});
  });

  it("reserves only on send, atomically starts once, and keeps itemless history alive after launch", async () => {
    const f = await fixture();
    const db = f.app.missionGoStore.database.connection;
    expect(db.prepare("SELECT COUNT(*) AS n FROM dispatches").get()).toMatchObject({ n: 0 });
    const [first, repeat] = await Promise.all([f.prepare(), f.prepare()]);
    expect(first.statusCode, first.body).toBe(201);
    const d = first.json();
    expect(repeat.json().id).toBe(d.id);
    expect(d).toMatchObject({ productId: f.product.id, initialText: f.input.text, startReady: false, itemKeys: [] });
    expect((await f.prepare({ ...f.input, text: "different" })).statusCode).toBe(409);
    expect((await f.claim()).statusCode).toBe(204);
    expect((await f.app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers: f.headers })).json().sessions).toEqual([]);
    expect((await f.start(d.id)).statusCode).toBe(200);
    expect((await f.start(d.id)).statusCode).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_session_commands").get()).toMatchObject({ n: 1 });
    expect((await f.claim()).json()).toMatchObject({ dispatchId: d.id, freeSession: true, itemKeys: [], mode: "plan" });
    const result = (payload: object) => f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${d.id}/result`, headers: f.headers, payload });
    expect((await result({ status: "launched" })).statusCode).toBe(400);
    expect((await result({ status: "launched", sessionRef: randomUUID() })).statusCode).toBe(204);
    const nodeSessions = (await f.app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers: f.headers })).json().sessions;
    expect(nodeSessions).toHaveLength(1);
    expect(nodeSessions[0]).toMatchObject({ id: d.agentSessionId, command: { text: f.input.text, status: "queued" } });
    expect(nodeSessions[0].sessionRef).not.toContain("pending:");
    const sessions = (await f.app.inject({ method: "GET", url: `/api/v1/agent-sessions?productId=${f.product.id}`, headers: { cookie: f.cookie } })).json().sessions;
    expect(sessions[0]).toMatchObject({ id: d.agentSessionId, productId: f.product.id, items: [], canReply: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_items").get()).toMatchObject({ n: 0 });
    expect((await f.app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${d.agentSessionId}/snapshot`, headers: f.headers,
      payload: { status: "idle", messages: [{ sourceId: "answer", role: "agent", text: "我们先讨论" }], commandId: nodeSessions[0].command.id, commandStatus: "delivered" } })).statusCode).toBe(204);
    const detail = (await f.app.inject({ method: "GET", url: `/api/v1/agent-sessions/${d.agentSessionId}`, headers: { cookie: f.cookie } })).json();
    expect(detail).toMatchObject({ canReply: true });
    expect(detail.archivedAt).toBeUndefined();
    const widget = (await f.app.inject({ method: "GET", url: "/api/v1/widget/summary", headers: { cookie: f.cookie } })).json();
    expect(widget.agent.unreadProductId).toBe(f.product.id);
  });

  it("distinguishes startup from finished work and keeps the itemless composer usable through later turns", async () => {
    const f = await fixture();
    const d = (await f.prepare()).json();
    const list = async () => (await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } })).json().sessions[0];
    expect(await list()).toMatchObject({ canStop: false });
    await f.start(d.id);
    const detail = async () => (await f.app.inject({ method: "GET", url: `/api/v1/agent-sessions/${d.agentSessionId}`, headers: { cookie: f.cookie } })).json();
    expect(await list()).toMatchObject({ canReply: false, canStop: true, replyBlockedReason: "starting" });
    expect(await detail()).toMatchObject({ canReply: false, replyBlockedReason: "starting" });
    await f.claim();
    expect(await list()).toMatchObject({ canReply: false, replyBlockedReason: "starting" });
    const launched = await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${d.id}/result`, headers: f.headers,
      payload: { status: "launched", sessionRef: randomUUID() } });
    expect(launched.statusCode, launched.body).toBe(204);
    const firstCommand = (await detail()).command;
    const snapshot = (commandId: string, commandStatus: string, status = "active") => f.app.inject({ method: "POST",
      url: `/api/v1/node/agent-sessions/${d.agentSessionId}/snapshot`, headers: f.headers,
      payload: { status, messages: [{ sourceId: "answer", role: "agent", text: "继续讨论" }], commandId, commandStatus } });
    expect((await snapshot(firstCommand.id, "delivered", "idle")).statusCode).toBe(204);
    expect(await list()).toMatchObject({ status: "idle", canStop: false });
    const followup = await f.app.inject({ method: "POST", url: `/api/v1/agent-sessions/${d.agentSessionId}/commands`,
      headers: { cookie: f.cookie }, payload: { text: "请继续" } });
    expect(followup.statusCode, followup.body).toBe(201);
    expect(await list()).toMatchObject({ canStop: true });
    for (const state of ["delivering", "delivered"]) {
      expect((await snapshot(followup.json().id, state)).statusCode).toBe(204);
      for (const read of [await list(), await detail()]) {
        expect(read).toMatchObject({ canReply: true });
        expect(read.replyBlockedReason).toBeUndefined();
        expect(read.archivedAt).toBeUndefined();
      }
    }
    expect((await snapshot(followup.json().id, "delivered", "idle")).statusCode).toBe(204);
    expect(await list()).toMatchObject({ status: "idle", canStop: false });
    expect(f.app.missionGoStore.database.connection.prepare("SELECT COUNT(*) AS n FROM work_items").get()).toMatchObject({ n: 0 });
  });

  it("keeps uploaded files and the same first-message command when a confirmed launch failure is retried", async () => {
    const f = await fixture();
    const d = (await f.prepare({ ...f.input, text: "", attachmentCount: 1 })).json();
    const uploaded = await f.app.inject({ method: "POST", url: `/api/v1/agent-sessions/${d.agentSessionId}/attachments`,
      headers: { cookie: f.cookie, "content-type": "application/octet-stream", "x-missiongo-filename": "notes.txt", "x-missiongo-content-type": "text/plain" }, payload: Buffer.from("discussion context") });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    expect((await f.start(d.id, [uploaded.json().id])).statusCode).toBe(200);
    await f.claim();
    expect((await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${d.id}/retry`, headers: { cookie: f.cookie } })).statusCode).toBe(409);
    await f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${d.id}/result`, headers: f.headers, payload: { status: "failed", error: "Synthetic pre-launch failure" } });
    const list = (await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } })).json().sessions;
    expect(list[0]).toMatchObject({ status: "failed", canRetry: true });
    const retried = await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${d.id}/retry`, headers: { cookie: f.cookie } });
    expect(retried.statusCode, retried.body).toBe(201);
    expect(retried.json().agentSessionId).toBe(d.agentSessionId);
    const afterRetry = (await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie: f.cookie } })).json().sessions;
    expect(afterRetry).toHaveLength(1);
    expect(afterRetry[0].id).toBe(d.agentSessionId);
    expect(afterRetry[0].sessionName).toBe(list[0].sessionName);
    expect(afterRetry[0].sessionName).toMatch(/^附件会话 · [a-f0-9]{8}$/);
    expect((await f.prepare({ ...f.input, text: "", attachmentCount: 1 })).json().id).toBe(retried.json().id);
    expect((await f.claim()).json()).toMatchObject({ dispatchId: retried.json().id, sessionTitle: list[0].sessionName });
    expect(f.app.missionGoStore.database.connection.prepare("SELECT COUNT(*) AS n FROM agent_session_commands").get()).toMatchObject({ n: 1 });
    expect(f.app.missionGoStore.database.connection.prepare("SELECT command_id FROM agent_session_attachments").get()).toMatchObject({ command_id: expect.any(String) });
  });

  it("enforces account/project scope and refuses nodes without capability", async () => {
    const f = await fixture();
    const other = f.app.missionGoAccounts.createAccount({ email: "free-other@example.test", password: "synthetic project password", role: "member" });
    const login = await f.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: other.email, password: "synthetic project password" } });
    const cookie = login.headers["set-cookie"]!.toString().split(";")[0]!;
    expect((await f.app.inject({ method: "POST", url: "/api/v1/project-conversations", headers: { cookie }, payload: f.input })).statusCode).toBeGreaterThanOrEqual(400);
    const d = (await f.prepare()).json();
    expect((await f.app.inject({ method: "POST", url: `/api/v1/project-conversations/${d.id}/start`, headers: { cookie }, payload: {} })).statusCode).toBe(404);
    expect((await f.app.inject({ method: "GET", url: "/api/v1/agent-sessions", headers: { cookie } })).json().sessions).toEqual([]);
    await heartbeat(f.app, f.node.token);
    expect((await f.prepare({ ...f.input, requestKey: randomUUID() })).statusCode).toBe(409);
    expect((await f.app.inject({ method: "POST", url: "/api/v1/dispatches", headers: { cookie: f.cookie }, payload: { ...f.input, itemKeys: [] } })).statusCode).toBe(400);
  });
  it("rejects empty sends and incomplete uploads without launching an Agent", async () => {
    const f = await fixture();
    expect((await f.prepare({ ...f.input, text: "" })).statusCode).toBe(400);
    const d = (await f.prepare({ ...f.input, attachmentCount: 1 })).json();
    expect((await f.start(d.id)).statusCode).toBe(400);
    expect((await f.claim()).statusCode).toBe(204);
    expect(f.app.missionGoStore.database.connection.prepare("SELECT COUNT(*) AS n FROM agent_session_commands").get()).toMatchObject({ n: 0 });
  });

  it("stops a queued first message and permits archive without leaving a runnable dispatch", async () => {
    const f = await fixture();
    const d = (await f.prepare()).json();
    await f.start(d.id);
    expect((await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${d.id}/stop`, headers: { cookie: f.cookie } })).statusCode).toBe(200);
    expect((await f.claim()).statusCode).toBe(204);
    expect(f.app.missionGoStore.database.connection.prepare("SELECT status FROM agent_session_commands").get()).toMatchObject({ status: "cancelled" });
    expect((await f.app.inject({ method: "PATCH", url: `/api/v1/agent-sessions/${d.agentSessionId}`, headers: { cookie: f.cookie }, payload: { archived: true } })).statusCode).toBe(200);
    expect((await f.app.inject({ method: "POST", url: `/api/v1/dispatches/${d.id}/retry`, headers: { cookie: f.cookie } })).statusCode).toBe(409);
  });

  it("rechecks project AI permission at start, launch result and message delivery", async () => {
    const f = await fixture();
    const d = (await f.prepare()).json();
    const accountId = accountsByApp.get(f.app)!.id;
    f.app.missionGoAccounts.replacePermissions(accountId, [], "none");
    expect((await f.start(d.id)).statusCode).toBe(404);
    f.app.missionGoAccounts.replacePermissions(accountId, [], "all");
    await f.start(d.id);
    await f.claim();
    f.app.missionGoAccounts.replacePermissions(accountId, [], "none");
    const result = () => f.app.inject({ method: "POST", url: `/api/v1/node/dispatches/${d.id}/result`, headers: f.headers, payload: { status: "launched", sessionRef: randomUUID() } });
    expect((await result()).statusCode).toBe(404);
    f.app.missionGoAccounts.replacePermissions(accountId, [], "all");
    expect((await result()).statusCode).toBe(204);
    f.app.missionGoAccounts.replacePermissions(accountId, [], "none");
    expect((await f.app.inject({ method: "GET", url: "/api/v1/node/agent-sessions", headers: f.headers })).json().sessions).toEqual([]);
    expect((await f.app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${d.agentSessionId}/snapshot`, headers: f.headers,
      payload: { status: "idle", messages: [] } })).statusCode).toBe(404);
  });

});

describe("AND-499 message submission identity", () => {
  it("returns the original current command after lost acknowledgements and later commands", async () => {
    const { app, cookie } = await signedInApp();
    const { node, sessionId } = await launchedCodexSession(app, cookie);
    const headers = { cookie };
    const requestKey = "send-request-499-original";
    const send = (text = "same deliberate text", key = requestKey) => app.inject({ method: "POST",
      url: `/api/v1/agent-sessions/${sessionId}/commands`, headers, payload: { text, requestKey: key } });
    const [first, duplicate] = await Promise.all([send(), send()]);
    expect(first.statusCode, first.body).toBe(201);
    expect(duplicate.json().id).toBe(first.json().id);
    const id = first.json().id;
    expect((await send("different")).statusCode).toBe(409);
    for (const commandStatus of ["delivering", "delivered"]) {
      expect((await app.inject({ method: "POST", url: `/api/v1/node/agent-sessions/${sessionId}/snapshot`,
        headers: { authorization: `Bearer ${node.token}` }, payload: { status: "idle", messages: [], commandId: id, commandStatus } })).statusCode).toBe(204);
    }
    expect((await send()).json()).toMatchObject({ id, status: "delivered" });
    const next = await send("same deliberate text", "send-request-499-next-key");
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json().id).not.toBe(id);
    const lookup = await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/send-requests/${requestKey}`, headers });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().command).toMatchObject({ id, status: "delivered" });
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/send-requests/missing-request-key`, headers })).json()).toEqual({ command: null });
    expect((await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/send-requests/${requestKey}` })).statusCode).toBe(401);
    expect((await send("invalid", "bad")).statusCode).toBe(400);
  });
});

it("AND-499 atomically binds ordinary attachments and rolls back a rejected submission", async () => {
  const { app, cookie } = await signedInApp();
  const { node, sessionId } = await launchedCodexSession(app, cookie);
  app.missionGoStore.database.connection.prepare("UPDATE nodes SET supports_chat_attachments=1 WHERE id=?").run(node.nodeId);
  const headers = { cookie };
  const requestKey = "ordinary-attachment-request-499";
  const send = (attachmentIds: string[]) => app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`, headers,
    payload: { text: "with attachment", attachmentIds, requestKey } });
  expect((await send(["missing-upload"])).statusCode).toBe(404);
  const lookup = () => app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/send-requests/${requestKey}`, headers });
  expect((await lookup()).json()).toEqual({ command: null });
  const upload = () => app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/attachments`,
    headers: { cookie, "content-type": "application/octet-stream", "x-missiongo-filename": "reference.txt", "x-missiongo-content-type": "text/plain",
      "x-missiongo-request-key": "ordinary-upload-request-499" }, payload: Buffer.from("reference") });
  const [a, b] = await Promise.all([upload(), upload()]);
  expect(a.statusCode, a.body).toBe(201);
  expect(b.json().id).toBe(a.json().id);
  const first = await send([a.json().id]);
  expect(first.statusCode, first.body).toBe(201);
  const retry = await send([a.json().id]);
  expect(retry.statusCode, retry.body).toBe(201);
  expect(retry.json()).toMatchObject({ id: first.json().id, attachments: [{ id: a.json().id }] });
  expect((await lookup()).json().command.id).toBe(first.json().id);
  expect((await upload()).json().id).toBe(a.json().id);
});

it("AND-499 audit R2 replays a cancelled result without queueing it again", async () => {
  const { app, cookie } = await signedInApp();
  const { sessionId } = await launchedCodexSession(app, cookie);
  const headers = { cookie }, requestKey = "cancelled-result-request-499";
  const send = (key: string) => app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands`, headers,
    payload: { text: "explicit work", requestKey: key } });
  const original = (await send(requestKey)).json();
  expect((await app.inject({ method: "POST", url: `/api/v1/agent-sessions/${sessionId}/commands/${original.id}/cancel`, headers })).statusCode).toBe(200);
  expect((await send(requestKey)).json()).toMatchObject({ id: original.id, status: "cancelled" });
  const lookup = await app.inject({ method: "GET", url: `/api/v1/agent-sessions/${sessionId}/send-requests/${requestKey}`, headers });
  expect(lookup.json().command.status).toBe("cancelled");
  const rows = app.missionGoStore.database.connection.prepare("SELECT id,status FROM agent_session_commands WHERE session_id=?").all(sessionId);
  expect(rows).toEqual([{ id: original.id, status: "cancelled" }]);
  const next = await send("explicit-new-request-499");
  expect(next.statusCode).toBe(201);
  expect(next.json().id).not.toBe(original.id);
});

it("resolves the original dispatch route after a real node registers its session (AND-538)", async () => {
  const {app,cookie}=await signedInApp();
  const mission=await readyItem(app,cookie,"Diagnostic","DIAG");
  const node=await registeredNode(app);
  await heartbeat(app,node.token);
  const headers={authorization:`Bearer ${node.token}`};
  await app.inject({method:"PUT",url:"/api/v1/node/repos",headers,payload:{repos:[{productId:mission.productId,repoPath:"/synthetic/repo"}]}});
  const created=await app.inject({method:"POST",url:"/api/v1/dispatches",headers:{cookie},payload:{nodeId:node.nodeId,agentKind:"claude_code",mode:"plan",itemKeys:[mission.itemKey]}});
  expect(created.statusCode).toBe(201);
  const dispatchId=created.json().id;
  const alias=`dispatch:${dispatchId}`;
  const list=async()=> (await app.inject({method:"GET",url:"/api/v1/agent-sessions",headers:{cookie}})).json().sessions;
  expect((await list()).some((r:any)=>r.id===alias)).toBe(true);
  await app.inject({method:"POST",url:"/api/v1/node/dispatches/claim-next",headers});
  expect((await app.inject({method:"POST",url:`/api/v1/node/dispatches/${dispatchId}/result`,headers,payload:{status:"launched",sessionName:"Diagnostic",sessionRef:randomUUID()}})).statusCode).toBe(204);
  const rows=await list();
  const row=rows.find((r:any)=>r.dispatchId===dispatchId);
  expect(row.agentSessionId).toBeTruthy();
  const get=async(id:string)=>app.inject({method:"GET",url:`/api/v1/agent-sessions/${encodeURIComponent(id)}?history=recent`,headers:{cookie}});
  const old=await get(alias), retry=await get(alias), real=await get(row.agentSessionId);
  const canonical=(await import("../../../apps/web/src/agent-session-view.js")).canonicalAgentSessionId;
  expect(canonical(alias,rows)).toBe(row.id);
  expect((await get(canonical(alias,rows)!)).statusCode).toBe(200);
  expect(old.statusCode).toBe(404);
  expect(retry.statusCode).toBe(404);
  expect(real.statusCode).toBe(200);
});

describe("project repository dispatch and delivery", () => {
  it("lets a node bind and clear registered checkouts without changing another node", async () => {
    const { app, cookie } = await signedInApp();
    const { productId } = await readyItem(app, cookie, "Performance", "PER");
    const { ProjectRepositories } = await import("./project-repositories.js");
    const catalog = new ProjectRepositories(app.missionGoStore);
    const first = catalog.save(productId, { name: "Frontend", repository: "https://github.com/example/frontend", responsibility: "" });
    const second = catalog.save(productId, { name: "Backend", repository: "https://github.com/example/backend", responsibility: "" });
    const node = await registeredNode(app);
    const other = await registeredNode(app, "Other Mac");
    const save = (id: string, payload: object) => app.inject({
      method: "PUT", url: `/api/v1/node/products/${productId}/repository-paths/${id}`,
      headers: { authorization: `Bearer ${node.token}` }, payload,
    });
    expect((await save(first.id, { repoPath: "relative" })).statusCode).toBe(400);
    expect((await save("unregistered", { repoPath: "/fixture/frontend" })).statusCode).toBe(404);
    expect((await save(first.id, { repoPath: "/fixture/frontend" })).statusCode).toBe(200);
    expect((await save(second.id, { repoPath: "/fixture/backend" })).statusCode).toBe(200);
    const cleared = await save(first.id, {});
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().products.find((entry: { id: string }) => entry.id === productId).repositories)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, repoPath: null }),
        expect.objectContaining({ id: second.id, repoPath: "/fixture/backend" }),
      ]));
    const otherProfile = await app.inject({ method: "GET", url: "/api/v1/node/me",
      headers: { authorization: `Bearer ${other.token}` } });
    expect(otherProfile.statusCode).toBe(200);
    expect(otherProfile.json().products.find((entry: { id: string }) => entry.id === productId).repositories)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: second.id, repoPath: null })]));
    await app.close();
  });

  it.each([false, true])("records each approved repository before verification (back no release: %s)", async noRelease => {
    const { app, cookie } = await signedInApp();
    const { itemKey, productId } = await readyItem(app, cookie, "Performance", "PER");
    const store = app.missionGoStore;
    const accountId = accountsByApp.get(app)!.id;
    const { ProjectRepositories } = await import("./project-repositories.js");
    const { DispatchStore } = await import("./dispatch-store.js");
    const catalog = new ProjectRepositories(store);
    const dispatches = new DispatchStore(store.database);
    const front = catalog.save(productId, { name: "Front", repository: "https://github.com/Example/Performance-Front.git", responsibility: "" });
    const back = catalog.save(productId, { name: "Back", repository: "https://github.com/example/performance-back", responsibility: "" });
    expect(front.repository).toBe("https://github.com/example/performance-front");
    expect(() => catalog.save(productId, { name: "Duplicate", repository: "https://github.com/EXAMPLE/performance-front", responsibility: "" })).toThrow(/already registered/);
    const board = catalog.save(productId, { name: "Board", repository: "https://github.com/example/performance-board", responsibility: "" });
    const node = await registeredNode(app);
    dispatches.recordHeartbeat(node.nodeId, [{ kind: "codex", ready: true, planApprovalProtocol: 1, repositoryScopeProtocol: 1 }]);


    const create = (repositoryIds?: string[]) => app.inject({
      method: "POST", url: "/api/v1/dispatches", headers: { cookie },
      payload: { nodeId: node.nodeId, agentKind: "codex", mode: "auto", itemKeys: [itemKey], ...(repositoryIds ? { repositoryIds } : {}) },
    });
    dispatches.replaceOwnRepos(node.nodeId, [{ productId, repoPath: "/synthetic/legacy" }]);
    const legacy = await create();
    expect(legacy.statusCode, legacy.body).toBe(201);
    const legacyJob = dispatches.claimNextDispatch(node.nodeId);
    expect(legacyJob?.repoPath).toBe("/synthetic/legacy");
    expect(legacyJob?.repositories).toBeUndefined();
    dispatches.setRepositoryPath(accountId, node.nodeId, productId, front.id, "/synthetic/front");
    dispatches.setRepositoryPath(accountId, node.nodeId, productId, back.id, "/synthetic/back");
    expect((await create([board.id])).statusCode).toBe(409);
    const single = await create([front.id]);
    expect(single.statusCode, single.body).toBe(201);
    expect(dispatches.claimNextDispatch(node.nodeId)?.repositories?.map(r => r.id)).toEqual([front.id]);

    const response = await create();
    expect(response.statusCode, response.body).toBe(201);
    const dispatchId: string = response.json().id;
    const job = dispatches.claimNextDispatch(node.nodeId)!;
    expect(job.repositories?.map(r => [r.id, r.repoPath])).toEqual([
      [back.id, "/synthetic/back"], [board.id, null], [front.id, "/synthetic/front"],
    ]);
    store.claimWorkItem({ itemKey, dispatchId, agentId: "Codex", idempotencyKey: "repository-claim", attribution: { accountId } });
    const sourceIdentity = `dispatch:${dispatchId}`;
    const plans = new ImplementationPlans(store.database);
    const plan = `实施仓库：${front.repository},${back.repository}`;
    plans.request(accountId, sourceIdentity, "approved-scope", { keys: [itemKey], plan, validation: "" });
    plans.record({ accountId, identity: sourceIdentity, revision: "approved-scope", planHash: "approved-scope", keys: [itemKey], source: "web" });

    const completion = (repository: string) => ({ kind: "github" as const, url: `${repository}/pull/1` });
    const integrate = (repository: string, suffix: string) => store.submitDevelopmentComplete({
      itemKey, sourceIdentity, completion: completion(repository),
      ...(noRelease && suffix === "back" ? { requiredArtifacts: [], noReleaseReason: "Internal test sources only" } : { requiredArtifacts: ["web"] }),
      idempotencyKey: `repository-merge-${suffix}`, attribution: { accountId },
    });
    const publish = (repository: string, suffix: string) => store.submitForVerification({
      itemKey, completion: completion(repository), idempotencyKey: `repository-release-${suffix}`,
      deployedCommit: "a".repeat(40), receiptDigest: "b".repeat(64), attribution: { accountId },
      releases: [{ artifact: "web", version: suffix, sourceCommit: "a".repeat(40) }],
    });
    expect(() => integrate(board.repository, "board")).toThrow(/approved implementation scope/);
    expect(integrate(back.repository, "back").status).toBe("development_complete");
    if (noRelease) {
      const { evidenceDigest } = await import("./non-release-evidence.js");
      const current = store.getWorkItem(itemKey);
      const evidence = store.getDevelopmentEvidence(itemKey);
      expect(store.submitNonReleaseForVerification({
        itemKey, expectedRevision: current.revision, developmentEventId: evidence.handover!.id, roundKey: evidence.roundKey!,
        completion: completion(back.repository), evidenceDigest: evidenceDigest(completion(back.repository)),
        validation: { checks: [{ name: "test", method: "unit", result: "passed", evidence: "fixture" }], remainingVerification: [], limitations: [] },
        idempotencyKey: "repository-no-release-back", attribution: { accountId },
      }).status).toBe("development_complete");
    } else {
      expect(publish(back.repository, "back").status).toBe("development_complete");
    }
    expect(store.getDeliveryRecords(itemKey)).toMatchObject([{ published: true }]);
    const status = await app.inject({ method: "GET", url: `/api/v1/items/${itemKey}/delivery`, headers: { cookie } });
    expect(status.json().repositoryDeliveries).toMatchObject([
      { name: "Back", integrated: [{ status: "published" }] },
      { name: "Front", pending: [], integrated: [] },
    ]);
    integrate(front.repository, "front");
    expect(publish(front.repository, "front").status).toBe("pending_verification");
    expect(store.getDeliveryRecords(itemKey).every(record => record.published)).toBe(true);
  });
});
