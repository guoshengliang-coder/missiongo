import { recordDevelopmentReviews } from "./development-reviews.js";
import { randomUUID } from "node:crypto";
import { ConsolePerformance } from "./console-performance.js";
import { PerformanceSends } from "./console-performance-sends.js";
import { validPerformanceEvent, validListObservation, type ListObservation } from "@missiongo/domain";
import { DocumentPlanApprovals } from "./document-plan-approval.js";
import { CommonCommandStore } from "./common-commands.js";
import { SessionSendRequests } from "./session-send-requests.js";
import { StoredSessionMessages } from "./stored-session-messages.js";
import { NodeControlChanges } from "./node-control-changes.js";
import { ConsoleChanges } from "./console-changes.js";
import { registerConsoleEvents } from "./console-events.js";
import { PlanRecords } from "./plan-records.js";
import { PlanDocuments } from "./plan-documents.js";
import { MergeContinuations } from "./merge-continuation.js";
import { MergeDeliveries } from "./merge-deliveries.js";
import { FreeSessionStore } from "./free-session-store.js";
import { registerCollaborationRoutes } from "./collaboration-routes.js";
import { collaborationLinkedRead, collaborationUploadAllowed, collaborationVerifier, collaborationPolicyFacts } from "./collaboration-policy.js";
import { z } from "zod";
import { registerPersonalNotificationRoutes } from "./personal-notifications.js";
import { evaluateWorkItemTransition } from "@missiongo/domain";
import type { WorkItemStatus, TransitionReason } from "@missiongo/domain";
import { assertTransitionPolicy, transitionPolicy, itemRoles } from "./item-policy.js";
import { commentAudienceSchema, commentCandidates } from "./comment-discussions.js";
import { ReleaseObservations } from "./release-observations.js";
import { BuilderHandovers } from "./builder-handovers.js";
import { assertBuilderExecution, assertDispatchExecution, assertExternalExecution, dispatchExecutionRevoked } from "./builder-authority.js";
import { parseItemFilters } from "./item-filters.js";
import { AgentHistory } from "./agent-history.js";
import { AgentArtifacts, ARTIFACT_PREVIEW_POLICY, ARTIFACT_PREVIEW_SHELL } from "./agent-artifacts.js";
import { localArtifactLinks, localArtifactImageLinks } from "@missiongo/domain";
import { join } from "node:path";
import { listInsightBatchSummaries, createInsightBatch, insightBatchProgress, deleteInsightBatch } from "./insight-batches.js";
import { StatusCheckHistory } from "./status-check-history.js";
import { projectInsights } from "./project-insights.js";
import { browserInsightSchema, browserInsightDetailSchema } from "./project-insights-query.js";
import { transferWorkItem } from "./item-transfer.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { createGunzip } from "node:zlib";


import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";

import {
  AGENT_KINDS,
  nodeConnectionState,
  parseCodexSessionFailure,
  formatFeedbackLog,
  TRANSITION_REASONS,
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  type AgentKind,
  type AgentSkillSyncState,
  type DispatchFailureCode,
  type DispatchFailureStage,
  type DispatchDiagnosticSnapshot,
  type WorkItemCreator,
  type WorkItemEnvironment,
  type WorkItemReport,
} from "@missiongo/domain";
import { skillVersionInfo } from "@missiongo/contracts";

import {
  ADMIN_SESSION_COOKIE,
  adminSessionCookie,
  createAdminSession,
  createAiAccessToken,
  expiredAdminSessionCookie,
  inspectAiAccessToken,
  readAdminSession,
  type AdminAccountConfig,
  type AdminSessionUser,
} from "./admin-auth.js";
import sharp from "sharp";

import {
  AccountStore,
  accountDisplayName,
  normalizeConsoleFontScale,
  normalizeEmail,
  normalizeFontScale,
  type AccountSnapshot,
  type ProductCapability,
  type ProductPermission,
} from "./accounts-store.js";
import { McpAttachmentUploads, MCP_UPLOAD_CHUNK_BYTES } from "./mcp-attachment-uploads.js";
import { AttachmentStorage, MAX_ATTACHMENT_BYTES, MEBIBYTE } from "./attachment-storage.js";
import { AgentSessionAttachments, type AgentSessionAttachment } from "./agent-session-attachments.js";
import { AgentApprovalStore, type AgentApproval } from "./agent-approval-store.js";
import { fixedPlanNeutralReplies, PlanApprovalService, type PlanApprovalBlockReason } from "./plan-approval.js";
import { BROWSER_UNREADABLE_IMAGE_TYPES, heicToJpeg } from "./image-decode.js";
import { AiTitleService } from "./ai-title.js";
import { withDeliveryAttention } from "./delivery-attention.js";
import { ExternalAgentSessionStore } from "./external-agent-session-store.js";
import { AgentConsoleSessions } from "./agent-console-sessions.js";
import { ExternalNativeSessionStore } from "./external-native-session-store.js";
import {
  AgentSessionStore,
  agentSessionCountsAsUnread,
  type AgentMessageRole,
  type AgentSessionListItem,
  type AgentSessionStatus,
} from "./agent-session-store.js";
import { optionalName, parseAgentModes, parseAgentModels } from "./agent-settings.js";
import { ProjectRepositories } from "./project-repositories.js";
import { DispatchStore } from "./dispatch-store.js";
import { ManagedExecutionStore } from "./managed-execution-store.js";
import { registerManagedExecutionRoutes } from "./managed-execution-routes.js";
import { registerItemDeliveryRoutes } from "./item-delivery.js";
import { DingTalkNotifications } from "./dingtalk-notifications.js";
import { registerDingTalkRoutes } from "./dingtalk-routes.js";
import { registerManagedDecisionRoutes } from "./managed-decision-routes.js";
import { conflict, invalidInput, MissionGoError, notFound } from "./errors.js";
import { createMissionGoMcpHandler, type McpWriteTier } from "./mcp.js";
import {
  MISSIONGO_READ_SCOPE,
  MISSIONGO_SUPPORTED_SCOPES,
  MISSIONGO_NODE_SCOPE,
  MISSIONGO_WRITE_SCOPE,
  MissionGoOAuthProvider,
  parseRequestedScopes,
  type OAuthAuthorizationInput,
} from "./oauth.js";
import { DEVICE_GRANT, DeviceAuthorizationStore, DeviceGrantError } from "./device-authorization.js";
import { MissionGoStore } from "./store.js";
import { synchronizeNativePlan } from "./native-plan-approval.js";
import { COMMENT_BODY_KINDS, COMPONENT_KINDS, type ComponentKind } from "./types.js";
import type { FeedbackLogEntry, SdkPrincipal } from "./types.js";
import { WidgetDeviceStore } from "./widget-devices.js";
import { WidgetPushService, type WidgetPushServiceAccount } from "./widget-push.js";
import { widgetSummary, type WidgetSummary, type WidgetSummarySession } from "./widget-summary.js";

export interface BuildAppOptions {
  /** @deprecated Status checks have been retired; this option is ignored. */
  readonly statusCheckTime?: string | false;
  readonly managedExecution?: { readonly enabled: boolean; readonly coordinatorClientIds: readonly string[] };
  readonly databasePath?: string;
  readonly performance?: { enabled?: boolean; path?: string; maxBytes?: number; sampleKind?: "production" | "synthetic" };
  readonly logger?: FastifyServerOptions["logger"];
  readonly adminToken?: string;
  readonly adminAccount?: AdminAccountConfig;
  readonly publicOrigin?: string;
  readonly dingtalkCardTemplateId?: string;
  readonly dingtalkCommentCardTemplateId?: string;
  readonly dingtalkCardTheme?: string;
  readonly attachmentsPath?: string;
  /** Fastify trust-proxy setting: false, true, or trusted addresses/CIDRs/named ranges. */
  readonly trustProxy?: boolean | string;
  readonly sdkRateLimits?: Partial<Readonly<Record<SdkRateLimitBucket, SdkRateLimitRule>>>;
  /** How much of the MCP write surface to expose. Defaults to none. */
  readonly writeTools?: McpWriteTier;
  /** Commit this build came from, reported by /health so a deployment can name itself. */
  readonly release?: string;
  /** Replaced only by tests; production sends requests directly to DeepSeek. */
  readonly aiProviderFetch?: typeof fetch;
  readonly dingtalkFetch?: typeof fetch;
  /** Tests may drive the durable worker explicitly. */
  readonly dingtalkWorker?: boolean;
  /** AND-150: FCM credentials for widget pushes. Absent means the push half stays off. */
  readonly widgetPushServiceAccount?: WidgetPushServiceAccount;
  /** Replaced only by tests; production talks to Google directly. */
  readonly widgetPushFetch?: typeof fetch;
  /** Replaced only by tests; production merges bursts over a few seconds. */
  readonly widgetPushDebounceMs?: number;
}

type SdkRateLimitBucket = "draft_read" | "draft_write" | "finalize" | "web_session" | "attachment_upload" | "ai_title";
interface SdkRateLimitRule {
  readonly limit: number;
  readonly windowMilliseconds: number;
}

const DEFAULT_SDK_RATE_LIMITS: Readonly<Record<SdkRateLimitBucket, SdkRateLimitRule>> = {
  draft_read: { limit: 120, windowMilliseconds: 60_000 },
  draft_write: { limit: 60, windowMilliseconds: 60_000 },
  finalize: { limit: 20, windowMilliseconds: 60 * 60_000 },
  web_session: { limit: 60, windowMilliseconds: 60 * 60_000 },
  attachment_upload: { limit: 60, windowMilliseconds: 60 * 60_000 },
  ai_title: { limit: 60, windowMilliseconds: 60_000 },
};

/** Square edge of a stored product icon, in pixels. Small enough to live in the row. */
const PRODUCT_ICON_EDGE = 96;

/** Two rows of 84px tiles at 2x, which covers every list layout we render. */
const DEFAULT_THUMBNAIL_EDGE = 192;
/** The detail view's preview cards run to a few hundred CSS pixels, drawn at 2x. */
const MAX_THUMBNAIL_EDGE = 1024;

const ENVIRONMENT_PLATFORMS = ["android", "macos", "web", "server", "shared", "other"] as const;
/**
 * How long a refresh token lives (AND-288). Every rotation issues a fresh one
 * with a full window again, so this is the silence an interactive client
 * tolerates -- three months without a person is plenty, and revocation does
 * not wait for it.
 */
const REFRESH_TOKEN_SECONDS = 90 * 24 * 60 * 60;
/** The lifetimes a personal access token may be created with, in days. */
const PERSONAL_TOKEN_DAY_CHOICES = [7, 30, 90, 365] as const;

type AgentSessionReplyBlockedReason =
  | "starting"
  | "work_finished"
  | "archived"
  | "source_archived"
  | "node_revoked"
  | "operate_permission"
  | "ai_permission"
  | "external_native_unavailable";

function agentSessionReplyBlockedReason(input: {
  readonly hasSession: boolean;
  readonly replyable: boolean;
  readonly starting?: boolean;
  readonly archivedAt?: string;
  readonly archivedSource?: "missiongo" | "source";
  readonly nodeRevoked: boolean;
  readonly canOperate: boolean;
  readonly canUseAi: boolean;
}): AgentSessionReplyBlockedReason | undefined {
  if (!input.hasSession) return undefined;
  if (input.archivedAt) return input.archivedSource === "source" ? "source_archived" : "archived";
  if (input.nodeRevoked) return "node_revoked";
  if (input.starting) return "starting";
  if (!input.replyable) return "work_finished";
  if (!input.canOperate) return "operate_permission";
  if (!input.canUseAi) return "ai_permission";
  return undefined;
}

function sequenceFromItemKey(itemKey: string | undefined): number | undefined {
  const match = itemKey?.match(/-(\d+)$/);
  if (!match) return undefined;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : undefined;
}

function requestedByteRange(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength < 1) return undefined;
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || start >= size || requestedEnd < start) {
    return undefined;
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

async function sendAgentSessionAttachment(
  request: FastifyRequest,
  reply: FastifyReply,
  attachment: AgentSessionAttachment,
  path: string,
) {
  const details = await stat(path);
  const rangeHeader = request.headers.range;
  const range = rangeHeader ? requestedByteRange(rangeHeader, details.size) : undefined;
  if (rangeHeader && !range) {
    return reply.status(416).header("content-range", `bytes */${details.size}`)
      .header("accept-ranges", "bytes").send();
  }
  const filename = encodeURIComponent(attachment.filename).replaceAll("'", "%27");
  reply.status(range ? 206 : 200)
    .type(attachment.contentType)
    .header("content-length", range ? range.end - range.start + 1 : details.size)
    .header("content-disposition", `inline; filename*=UTF-8''${filename}`)
    .header("cache-control", "private, no-store")
    .header("accept-ranges", "bytes")
    .header("x-content-type-options", "nosniff");
  if (range) reply.header("content-range", `bytes ${range.start}-${range.end}/${details.size}`);
  return reply.send(createReadStream(path, range));
}

function booleanField(body: Record<string, unknown>, field: string): boolean {
  const value = body[field];
  if (typeof value !== "boolean") throw invalidInput(`${field} must be true or false.`);
  return value;
}

/**
 * How long a node may ask the server to hold its poll open. Comfortably inside
 * the reverse proxy's 300s read timeout, so the wait ends here rather than as a
 * dropped connection the daemon has to interpret.
 */
const MAX_CLAIM_WAIT_MS = 25_000;
const MAX_NODE_EXECUTION_SESSIONS = 10;
/**
 * How many rows one product-access save may carry.
 *
 * The editor sends one per account on screen, so this is only ever hit by a
 * hand-made request; without it a member creator could ask for tens of thousands
 * of account lookups inside a single transaction.
 */
const MAX_PRODUCT_ACCESS_ENTRIES = 200;

/** A search box's needle; longer than this cannot match a name or an address. */
const MAX_GRANTABLE_SEARCH_LENGTH = 120;

/**
 * A machine's nickname from a request body: a string sets it, empty or null
 * clears it. `name` is still read, because a console page loaded before this
 * change sends the rename that way until it refreshes onto the new build.
 */
function nicknameField(body: Record<string, unknown>): string | null {
  const value = body.nickname !== undefined ? body.nickname : body.name;
  if (value === null) return null;
  if (typeof value !== "string") throw invalidInput("nickname must be a string or null.");
  return value;
}

/**
 * A field that may be absent, explicitly null, or a string.
 *
 * stringField cannot say which: for a nickname, "not in this request" and "clear
 * it" are different instructions and only one of them writes to the row.
 */
function nullableStringField(body: Record<string, unknown>, field: string): string | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null) return null;
  if (typeof body[field] !== "string") throw invalidInput(`${field} must be a string or null.`);
  return body[field] as string;
}

/** For requests whose body is optional, unlike the ones objectBody guards. */
function objectBodyOrEmpty(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidInput("A JSON object is required.");
  return value as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, field: string, required = true): string | undefined {
  const value = body[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") throw invalidInput(`${field} must be a string.`);
  return value;
}

/** How many items one bulk transition may move (AND-66). */
const BULK_TRANSITION_LIMIT = 50;

/**
 * AND-181: a session snapshot the store's contract accepts (2_000 messages of
 * up to 4_000_000 characters) can easily exceed Fastify's 1 MiB default
 * bodyLimit. The 413 it answered with is indistinguishable from a network blip
 * to the node, so a large session silently stopped syncing. The route keeps a
 * bound of its own -- far above any real mirrored conversation, well under the
 * attachment precedent -- so a hostile request still cannot buffer unbounded
 * memory.
 */
const MAX_SNAPSHOT_BODY_BYTES = 32 * MEBIBYTE;

function stringArrayField(body: Record<string, unknown>, field: string): readonly string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw invalidInput(`${field} must be an array of strings.`);
  }
  return value as string[];
}

function stringMapField(body: Record<string, unknown>, field: string): Readonly<Record<string, string>> {
  const value = body[field];
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidInput(`${field} must be an object of string values.`);
  }
  if (Object.values(value).some((entry) => typeof entry !== "string")) {
    throw invalidInput(`${field} must be an object of string values.`);
  }
  return value as Readonly<Record<string, string>>;
}

function feedbackLogsField(body: Record<string, unknown>): readonly FeedbackLogEntry[] {
  const value = body.logs;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalidInput("logs must be an array.");
  return value.map((entry) => {
    const log = objectBody(entry);
    return {
      timestamp: stringField(log, "timestamp")!,
      level: enumField(log, "level", ["debug", "info", "warn", "error"] as const)!,
      message: stringField(log, "message")!,
      ...(log.attributes !== undefined ? { attributes: stringMapField(log, "attributes") } : {}),
    };
  });
}

function workItemReportBody(value: unknown): WorkItemReport | undefined {
  if (value === undefined) return undefined;
  const body = objectBody(value);
  return {
    overview: stringField(body, "overview")!,
    ...(stringField(body, "reproductionSteps", false) !== undefined
      ? { reproductionSteps: body.reproductionSteps as string }
      : {}),
    ...(stringField(body, "expectedOutcome", false) !== undefined
      ? { expectedOutcome: body.expectedOutcome as string }
      : {}),
    ...(stringField(body, "impact", false) !== undefined ? { impact: body.impact as string } : {}),
    ...(body.occurrenceFrequency !== undefined
      ? { occurrenceFrequency: enumField(body, "occurrenceFrequency", ["unknown", "once", "intermittent", "frequent", "always"] as const)! }
      : {}),
  };
}

function enumField<T extends string>(
  body: Record<string, unknown>,
  field: string,
  choices: readonly T[],
  required = true,
): T | undefined {
  const value = body[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !choices.includes(value as T)) {
    throw invalidInput(`${field} must be one of: ${choices.join(", ")}.`);
  }
  return value as T;
}

function environmentBody(value: unknown, allowNull = false): WorkItemEnvironment | null | undefined {
  if (value === undefined) return undefined;
  if (value === null && allowNull) return null;
  const body = objectBody(value);
  const platform = enumField(body, "platform", ENVIRONMENT_PLATFORMS)!;
  const optionalText = (field: string): string | undefined => {
    const result = stringField(body, field, false)?.trim();
    if (result && result.length > 500) throw invalidInput(`${field} must be 500 characters or fewer.`);
    return result || undefined;
  };

  const metadataValue = body.metadata;
  let metadata: Readonly<Record<string, string>> | undefined;
  if (metadataValue !== undefined) {
    if (!metadataValue || typeof metadataValue !== "object" || Array.isArray(metadataValue)) {
      throw invalidInput("environment.metadata must be an object of string values.");
    }
    const entries = Object.entries(metadataValue);
    if (entries.length > 50 || entries.some(([key, entry]) => !key.trim() || key.length > 100 || typeof entry !== "string" || entry.length > 2_000)) {
      throw invalidInput("environment.metadata contains an invalid key or value.");
    }
    metadata = Object.fromEntries(entries);
  }

  const appVersion = optionalText("appVersion");
  const buildNumber = optionalText("buildNumber");
  const sourceRevision = optionalText("sourceRevision");
  const osVersion = optionalText("osVersion");
  const deviceModel = optionalText("deviceModel");
  return {
    platform,
    ...(appVersion ? { appVersion } : {}),
    ...(buildNumber ? { buildNumber } : {}),
    ...(sourceRevision ? { sourceRevision } : {}),
    ...(osVersion ? { osVersion } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function headerText(value: string | string[] | undefined, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalidInput(`${name} header is required.`);
  return value.trim();
}

function publicAttachment<T extends { readonly storageFilename: string }>(attachment: T): Omit<T, "storageFilename"> {
  const { storageFilename: _, ...visible } = attachment;
  return visible;
}

function hasBearerToken(authorization: string | undefined, token: string): boolean {
  const suppliedToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  const expected = Buffer.from(token);
  const supplied = Buffer.from(suppliedToken);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function suppliedBearerToken(request: FastifyRequest): string {
  const authorization = request.headers.authorization;
  return authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
}

function cookieValue(request: FastifyRequest, name: string): string {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(cookie.slice(separator + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

function singleQueryValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function escapedHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

/**
 * The consent screen has to describe what this deployment will actually let the
 * client do, which is the granted scope *and* the write tier together. Naming a
 * capability the tier does not expose asks for permission on false terms, and
 * this is the one screen where that matters most.
 */
function oauthLoginPage(
  clientName: string,
  requestToken: string,
  scopes: readonly string[],
  writeTools: McpWriteTier,
  invalidCredentials = false,
  device?: { userCode: string; proof: string },
): string {
  const writes = scopes.includes(MISSIONGO_WRITE_SCOPE) && writeTools !== "none";
  const writeGrant = "<strong>发表评论、领取待处理任务、在 PR 合并后标记开发完成，并在相关产物核实发布后推到待验证</strong>。"
    + "只有这三种状态交接——验收、退回、搁置，以及做不了怎么办，都由你决定。"
    + "<strong>在你于会话里确认完整内容后创建条目</strong>。"
    + "它不能修改你写的内容，不能删除条目，不能撤回评论。";
  const nodeGrant = "<strong>把这台 Mac 登记为你的设备</strong>：接收你在控制台派出的任务，并在本机启动 agent 会话处理。"
    + "随时可以在控制台「Agent 管理」里撤销。";
  const scopeNote = scopes.includes(MISSIONGO_WRITE_SCOPE) && writeTools === "none"
    ? "本次只会签发读取授权：这个部署当前没有开放 AI 写入。"
    : writes
      ? "服务端会签发限时读写授权，并在每次请求时校验账号权限。"
      : "服务端会签发限时读取授权，并在每次读取时校验账号权限。";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>连接 MissionGo</title>
  <link rel="stylesheet" href="/oauth/login.css">
</head>
<body><main class="card">
  <div class="mark">🚀</div><p class="eyebrow">${device ? "设备登录授权" : writes ? "AI 读写授权" : "AI 读取授权"}</p><h1 class="title">连接 MissionGo</h1>
  <p class="copy"><span class="client">${escapedHtml(clientName)}</span> 请求以下权限。首次连接请验证账号。授权后它读到的范围，就是你这个账号的产品权限。</p>
  <ul class="scopes">
    <li>读取你有权限查看的 MissionGo 内容</li>
    ${writes ? `<li>${writeGrant}</li>` : ""}
    ${scopes.includes(MISSIONGO_NODE_SCOPE) ? `<li>${nodeGrant}</li>` : ""}
  </ul>
  ${invalidCredentials ? '<p class="error">邮箱或密码不正确，请重新输入。</p>' : ""}
  ${device ? `<p class="copy">请核对客户端显示的验证码：</p><p class="device-code">${escapedHtml(device.userCode)}</p><p class="copy">只有你正在登录的设备才能获得这次授权。<strong>验证码与客户端不一致，说明浏览器打开的是旧标签页</strong>——请关掉本页，手动访问客户端显示的授权网址并输入当前验证码。</p>` : ""}
  <form method="post" action="${device ? "/oauth/device" : "/oauth/authorize"}">
    ${device ? `<input type="hidden" name="user_code" value="${escapedHtml(device.userCode)}"><input type="hidden" name="proof" value="${escapedHtml(device.proof)}">` : ""}
    <input type="hidden" name="request" value="${escapedHtml(requestToken)}">
    <label for="username">邮箱</label><input id="username" name="username" type="email" autocomplete="username" required autofocus>
    <label for="password">密码</label><input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">确认并连接</button>
    ${device ? '<button class="secondary" type="submit" name="decision" value="deny" formnovalidate>拒绝授权</button>' : ""}
  </form>
  <p class="note">密码只用于本次验证，不会交给 AI。${scopeNote}</p>
</main></body></html>`;
}

/**
 * The browser-facing error page for the OAuth routes (AND-287).
 *
 * These errors used to leave as bare JSON, which the browser rendered as one
 * unstyled line -- the person staring at it had no idea what went wrong, or
 * that the only working retry lives in the client that started the login,
 * not in this tab. Same card styling as the login page, and the recovery
 * instruction is the point of the page: go back to the client and start
 * again. A fresh authorize page is minted on every GET, so retrying from the
 * client always works however stale this tab was.
 */
function oauthErrorPage(title: string, detail: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>连接 MissionGo</title>
  <link rel="stylesheet" href="/oauth/login.css">
</head>
<body><main class="card">
  <div class="mark">🚀</div><p class="eyebrow">AI 授权</p><h1 class="title">${escapedHtml(title)}</h1>
  <p class="copy">${escapedHtml(detail)}</p>
  <p class="copy"><strong>请回到发起连接的客户端，重新点击登录</strong>，然后在新打开的页面上完成授权。在当前页面里刷新、后退或重新输入密码没有用——本次登录已经结束。</p>
  <p class="note">授权页面打开后 10 分钟内有效；提交成功后页面自动跳走，即表示完成。</p>
</main></body></html>`;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: options.trustProxy ?? false });
  const store = new MissionGoStore(options.databasePath ?? ":memory:");
  const dispatchStore = new DispatchStore(store.database);
  const agentArtifacts = new AgentArtifacts(store.database, join(options.attachmentsPath ?? "./data/attachments", "agent-artifacts"));
  const agentHistory = new AgentHistory(store.database, agentArtifacts);
  const agentSessionAttachments = new AgentSessionAttachments(store.database, options.attachmentsPath ?? "./data/attachments");
  const agentSessionStore = new AgentSessionStore(store.database, agentSessionAttachments);
  const freeSessionStore = new FreeSessionStore(store.database, dispatchStore, agentSessionStore);
  const sessionProducts = (session: {productId?: string; items: readonly {productId:string}[]}) => [...new Set([...(session.productId ? [session.productId] : []), ...session.items.map(item => item.productId)])];
  const externalSessionStore = new ExternalAgentSessionStore(store);
  const externalSessionAttachments = new AgentSessionAttachments(store.database, options.attachmentsPath ?? "./data/attachments", true);
  const externalNativeStore = new ExternalNativeSessionStore(store, externalSessionAttachments);
  const consoleSessions = new AgentConsoleSessions(store, agentSessionStore, externalSessionStore);
  const performanceMetrics = new ConsolePerformance(options.performance?.path ?? (options.databasePath && options.databasePath !== ":memory:" ? `${options.databasePath}.performance` : ":memory:"), options.release ?? "unknown", options.performance?.enabled ?? false, options.performance?.maxBytes,options.performance?.sampleKind??(process.env.NODE_ENV==="production"?"production":"synthetic"));
  const performanceSends = new PerformanceSends(performanceMetrics);
  app.addHook("onClose",async()=>{performanceSends.close();await performanceMetrics.close();});

  const storedMessages = new StoredSessionMessages(store.database);
  const agentApprovalStore = new AgentApprovalStore(store.database);
  const planApprovals = new PlanApprovalService(store.database, itemKey => store.reconcileRepositoryVerification(itemKey));
  const documentApprovals = new DocumentPlanApprovals(store.database);
  const merges = new MergeDeliveries(store);
  const mergeContinuations = new MergeContinuations(store.database, {
    commandById: (sessionId, commandId) => externalSessionStore.has(sessionId)
      ? externalNativeStore.commandById(sessionId, commandId) : agentSessionStore.commandById(sessionId, commandId),
    enqueue: (accountId, sessionId, text, key) => externalSessionStore.has(sessionId)
      ? externalNativeStore.enqueue(accountId, sessionId, text, [], key)
      : agentSessionStore.enqueue(accountId, sessionId, text, [], false, key),
  });
  const listConsoleSessions = (accountId: string) => {
    const summaries=consoleSessions.list(accountId);
    const approvals=agentApprovalStore.forSessions(summaries.filter(session=>session.agentKind==="codex").map(session=>session.id));
    const rows = planApprovals.withAttentionForSessions(accountId,summaries.map(session => agentApprovalStore.withAttention(session,approvals)));
    const handled = new Set(rows.flatMap(sessionProducts).filter((id, index, ids) => ids.indexOf(id) === index)
      .flatMap(productId => merges.attentionSessionIds(productId, accountId)));
    if (aiTitle.attentionEnabled()) for (const id of handled) {
      if (agentSessionStore.requestDeliveryAttribution(id)) scheduleAttentionClassification(id);
    }
    return rows.map(session => withDeliveryAttention(session, [session.id, ...(session.relatedSessionIds ?? [])].some(id => handled.has(id))));
  };
  const accountStore = new AccountStore(store.database);
  const deviceAuthorizations = new DeviceAuthorizationStore(store.database);
  const aiTitle = new AiTitleService(
    store.database,
    options.adminAccount?.sessionSecret ?? options.adminToken ?? "local-development-only",
    options.aiProviderFetch,
  );
  const dingtalk = new DingTalkNotifications(store,accountStore,options.adminAccount?.sessionSecret ?? options.adminToken,options.publicOrigin,options.dingtalkFetch,options.dingtalkCardTemplateId,options.dingtalkCardTheme,options.dingtalkCommentCardTemplateId);
  app.addHook("onReady",async()=>{if(options.dingtalkWorker!==false)dingtalk.start();});
  // AND-149/150: the summary behind GET /api/v1/widget/summary, shared with the
  // push service so a device is told to refresh exactly what the route serves.
  const widgetDevices = new WidgetDeviceStore(store.database);
  const visibleAgentSessionsFor = (account: AccountSnapshot) =>
    listConsoleSessions(account.id)
      .filter((session) => sessionProducts(session).length > 0
        && sessionProducts(session).every((productId) => accountStore.allows(account, productId, "view")));
  const widgetSummaryFor = (account: AccountSnapshot): WidgetSummary => {
    const sessions = visibleAgentSessionsFor(account);
    const reachable = accountStore.reachableProductIds(account, "view");
    const readyByProduct = new Map(
      store.listProducts()
        .filter((product) => reachable === "*" || reachable.includes(product.id))
        .map((product) => [product.id, store.getWorkItemListSummary({ productId: product.id }).byStatus.ready]),
    );
    const summarySession = (session: (typeof sessions)[number]): WidgetSummarySession => ({
      id: session.id,
      status: session.status,
      needsAttention: session.needsAttention,
      unread: session.unread,
      ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
      ...(session.command ? { command: { status: session.command.status } } : {}),
      ...(session.productId ? { productId: session.productId } : {}),
      items: session.items.map((item) => ({ productId: item.productId, key: item.key })),
      attention: session.attention,
      ...(session.latestMessage ? { latestMessageText: session.latestMessage.text } : {}),
    });
    return widgetSummary(sessions.map(summarySession), readyByProduct);
  };
  const widgetPush = new WidgetPushService({
    devices: widgetDevices,
    summaryFor: (accountId) => {
      try {
        const account = accountStore.getAccount(accountId);
        return account.disabledAt ? undefined : widgetSummaryFor(account);
      } catch {
        // A deleted account's devices go with it (FK cascade); anything left
        // simply stops hearing about summaries.
        return undefined;
      }
    },
    ...(options.widgetPushServiceAccount ? { serviceAccount: options.widgetPushServiceAccount } : {}),
    ...(options.widgetPushFetch ? { fetchImpl: options.widgetPushFetch } : {}),
    ...(options.widgetPushDebounceMs !== undefined ? { debounceMs: options.widgetPushDebounceMs } : {}),
    log: app.log,
  });
  const attentionClassifications = new Map<string, Promise<void>>();
  const scheduleAttentionClassification = (sessionId: string): void => {
    if (!aiTitle.attentionEnabled() || attentionClassifications.has(sessionId)) return;
    const candidate = agentSessionStore.pendingAttention(sessionId);
    if (!candidate) return;
    const task = aiTitle.classifyAttention(candidate.text)
      .then((classification) => {
        if (agentSessionStore.completeAttention(sessionId, candidate.messageHash, { ...classification, deliveryOnly: classification.deliveryOnly === true && !candidate.truncated })) {
          // The verdict landed outside any request; the widget's push side still
          // has to hear that "needs attention" may have changed.
          widgetPush.noteChanged();
        }
      })
      .catch(() => {
        // Missing credentials, provider failures and malformed model output all
        // fail safe: the person sees the session instead of silently missing a
        // request. Provider bodies and message text never reach logs.
        if (agentSessionStore.failAttention(sessionId, candidate.messageHash)) {
          widgetPush.noteChanged();
        }
      });
    attentionClassifications.set(sessionId, task);
    void task.finally(() => attentionClassifications.delete(sessionId));
  };
  if (options.adminAccount) {
    accountStore.seedBootstrapAdmin({
      id: options.adminAccount.id,
      email: options.adminAccount.username,
      passwordScrypt: options.adminAccount.passwordScrypt,
      ...(options.adminAccount.authorizedProductIds
        ? { authorizedProductIds: options.adminAccount.authorizedProductIds }
        : {}),
    });
  }
  const statusChecks = new StatusCheckHistory(store);
  const canCheck = (accountId: string, productId: string): boolean => {
    if (unauthenticatedDeployment) return true;
    const account = accountStore.findActive(accountId);
    return Boolean(account && !store.getProduct(productId).archivedAt && accountStore.allows(account,productId,"view") && accountStore.allows(account,productId,"operate"));
  };
  const attachmentStorage = new AttachmentStorage(options.attachmentsPath ?? "./data/attachments");
  const mcpUploads = new McpAttachmentUploads(store, attachmentStorage);
  const publicOrigin = new URL(options.publicOrigin ?? "http://127.0.0.1").origin;
  const writeTools: McpWriteTier = options.writeTools ?? "none";
  const mcpHandler = options.adminAccount
    // Only hand out an update URL when a real deployment origin was configured;
    // the loopback fallback above is not an address a client can reinstall from.
    ? createMissionGoMcpHandler(store, attachmentStorage, {
      canOperate: canCheck,
      planApprovals,
      ...(options.publicOrigin ? { publicOrigin } : {}),
      ...(options.writeTools ? { writeTools: options.writeTools } : {}),
    })
    : undefined;
  const oauthProvider = options.adminAccount ? new MissionGoOAuthProvider(options.adminAccount, publicOrigin) : undefined;
  const sdkRateLimits = { ...DEFAULT_SDK_RATE_LIMITS, ...options.sdkRateLimits };
  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  /**
   * Sign-in throttling, shared by the console's JSON login and the OAuth
   * consent page. `oauthErrorPage` renders for a browser: a JSON 429 there
   * would land as a raw one-liner on the login card's tab (AND-287). The
   * console keeps the machine-readable problem document.
   */
  const loginIsRateLimited = (request: FastifyRequest, reply: FastifyReply, now: number, browserPage?: () => string): boolean => {
    const failure = loginFailures.get(request.ip);
    if (failure && failure.resetAt <= now) loginFailures.delete(request.ip);
    if (!failure || failure.resetAt <= now || failure.count < 10) return false;
    const retryAfter = Math.ceil((failure.resetAt - now) / 1_000);
    reply.header("retry-after", retryAfter);
    if (browserPage) {
      reply.header("cache-control", "no-store").type("text/html; charset=utf-8").status(429).send(browserPage());
    } else {
      reply.status(429).send({
        type: "urn:missiongo:problem:login_rate_limited",
        title: "Too many sign-in attempts. Try again later.",
        status: 429,
        code: "login_rate_limited",
      });
    }
    return true;
  };

  const recordLoginFailure = (request: FastifyRequest, now: number): void => {
    const current = loginFailures.get(request.ip);
    loginFailures.set(request.ip, {
      count: (current?.resetAt ?? 0) > now ? current!.count + 1 : 1,
      resetAt: (current?.resetAt ?? 0) > now ? current!.resetAt : now + 15 * 60_000,
    });
  };

  /**
   * The account behind the request's session cookie, or nothing.
   *
   * Two steps, and both matter. The signature says the server minted this
   * cookie; the accounts table says the account still exists, is still enabled,
   * and has not changed its password since -- which is what stands in for a
   * sessions table. A cookie that passes the first check and fails the second is
   * exactly the case this exists for.
   */
  const sessionAccount = (request: FastifyRequest): AccountSnapshot | undefined => {
    if (!options.adminAccount) return undefined;
    const claims = readAdminSession(options.adminAccount, cookieValue(request, ADMIN_SESSION_COOKIE));
    if (!claims) return undefined;
    return accountStore.resolveActive(claims.id, claims.credentialsAt);
  };

  const sessionUser = (request: FastifyRequest): AdminSessionUser | undefined => {
    const account = sessionAccount(request);
    return account ? { id: account.id, username: account.email, role: account.role } : undefined;
  };

  /**
   * An account as the console reads it.
   *
   * Kept apart from AdminSessionUser above, which is a signing payload: whatever
   * goes in there is frozen into a cookie and into AI tokens that live for a
   * month. A display name changes whenever its owner feels like it, so it is
   * resolved per response instead, and `username` stays the address people sign
   * in with -- the login form posts it back under that name.
   */
  const authenticatedUser = (account: AccountSnapshot) => ({
    id: account.id,
    username: account.email,
    displayName: accountDisplayName(account),
    // The raw value, so the settings field can start empty rather than
    // pre-filled with the fallback, which a single Save would then make real.
    ...(account.nickname ? { nickname: account.nickname } : {}),
    fontScale: account.fontScale,
    consoleFontScale: account.consoleFontScale,
    role: account.role,
  });

  const sessionUserResponse = (request: FastifyRequest) => {
    const account = sessionAccount(request);
    return account ? authenticatedUser(account) : undefined;
  };

  /**
   * Whether this request is exempt from per-product authorization.
   *
   * Two cases, both of which already bypass the sign-in hook below. A deployment
   * with neither an account nor an operator token is a local run with no sign-in
   * at all, so there is no account to check permissions for. A request carrying
   * the operator token is a machine, not a person: the token names no account,
   * which is exactly why docs/security-boundaries.md records it as reaching
   * every product.
   */
  const unauthenticatedDeployment = !options.adminAccount && !options.adminToken;

  const bearerAuthorized = (request: FastifyRequest): boolean =>
    unauthenticatedDeployment
    || (options.adminToken ? hasBearerToken(request.headers.authorization, options.adminToken) : false);

  /**
   * The account behind an AI bearer token, with the products it currently
   * reaches.
   *
   * The reach is read here rather than taken from the token, so unticking a
   * product in the console applies to authorizations already in the wild.
   */
  /**
   * AND-306: why an AI bearer token did not yield a principal. Only the
   * holder's own facts are named -- a missing token, its own expiry, its own
   * revocation, the account behind it being gone -- and everything else stays
   * a single "invalid" so the answer cannot confirm guesses.
   */
  type AiPrincipalFailure = "token_missing" | "token_invalid" | "token_expired" | "token_revoked" | "account_inactive";

  interface AiPrincipal {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
    readonly role: string;
    readonly tokenId: string;
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly credentialsAt: number;
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly productIds: readonly string[] | "*";
  }

  const buildAiPrincipal = (token: string):
    | { readonly principal: AiPrincipal; readonly failure?: undefined }
    | { readonly principal?: undefined; readonly failure: AiPrincipalFailure } => {
    // A personal access token (AND-288): no signature to verify, the stored
    // hash is the whole check. Deliberately not tied to the account's
    // credentials_changed_at -- see personalAccessTokenAccount.
    if (token.startsWith("mgpat_")) {
      const inspected = accountStore.inspectPersonalAccessToken(token);
      if (inspected.failure) return { failure: inspected.failure };
      const account = accountStore.activeAccount(inspected.account.accountId);
      if (!account) return { failure: "account_inactive" };
      accountStore.touchAiAuthorization(inspected.account.tokenId);
      return {
        principal: {
          id: account.id,
          username: account.email,
          displayName: accountDisplayName(account),
          role: account.role,
          tokenId: inspected.account.tokenId,
          clientId: "pat",
          scopes: inspected.account.scopes,
          credentialsAt: accountStore.credentialsStamp(account),
          issuedAt: 0,
          expiresAt: inspected.account.expiresAt,
          productIds: accountStore.reachableProductIds(account, "ai"),
        },
      };
    }
    const inspectedToken = inspectAiAccessToken(options.adminAccount!, token);
    if (inspectedToken.failure) return { failure: inspectedToken.failure };
    const claims = inspectedToken.claims;
    const account = accountStore.resolveActive(claims.id, claims.credentialsAt);
    if (!account) return { failure: "account_inactive" };
    // Cut off on its own, without touching the account's other clients. A token
    // with no record predates the table and is not refused by this -- see
    // ai_authorizations in the schema.
    if (accountStore.aiAuthorizationRevoked(claims.tokenId)) return { failure: "token_revoked" };
    accountStore.touchAiAuthorization(claims.tokenId);
    return {
      principal: {
        ...claims,
        username: account.email,
        displayName: accountDisplayName(account),
        role: account.role,
        productIds: accountStore.reachableProductIds(account, "ai"),
      },
    };
  };

  const aiPrincipalDetailed = (token: string):
    | { readonly principal: AiPrincipal; readonly failure?: undefined }
    | { readonly principal?: undefined; readonly failure: AiPrincipalFailure } => {
    if (!options.adminAccount) return { failure: "token_invalid" };
    if (!token) return { failure: "token_missing" };
    return buildAiPrincipal(token);
  };

  const aiPrincipal = (token: string): AiPrincipal | undefined => aiPrincipalDetailed(token).principal;

  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: MAX_ATTACHMENT_BYTES },
    (_request, body, done) => done(null, body),
  );
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 16 * 1024 },
    (_request, body, done) => done(null, body),
  );

  // AND-182: the Mac node gzip-compresses snapshot uploads, because a mirrored
  // transcript re-uploaded whole on every poll was most of its traffic. The
  // hook unwraps the body before the parsers see it, so the route's bodyLimit
  // counts decoded bytes: a compressed bomb still stops at the limit, and the
  // limit says what it always said -- how much snapshot the server will read.
  // The cap has to live here rather than in the framework's own accounting
  // because that one detaches its listeners mid-stream without destroying the
  // pipe, and the orphaned decompressor then surfaces as a 500; cutting the
  // chain here keeps the failure a clean 413. A corrupt body surfaces through
  // the same destroy as a plain stream error, which Fastify answers with 400.
  app.addHook("preParsing", async (request, _reply, payload) => {
    const encoding = Array.isArray(request.headers["content-encoding"])
      ? request.headers["content-encoding"][0]
      : request.headers["content-encoding"];
    if (encoding?.trim().toLowerCase() !== "gzip") return payload;
    if (typeof (payload as { pipe?: unknown }).pipe !== "function") return payload;
    // The header still names the compressed wire size, which the decoded stream
    // can never match (FST_ERR_CTP_INVALID_CONTENT_LENGTH); without it the
    // parser counts the decoded bytes against bodyLimit alone.
    delete request.headers["content-length"];
    const limit = request.routeOptions.bodyLimit ?? 1024 * 1024;
    const gunzip = createGunzip();
    let decoded = 0;
    const capped = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        decoded += chunk.length;
        if (decoded > limit) {
          callback(new MissionGoError(
            "gzip_body_too_large",
            `The decoded gzip request body exceeds the route's limit of ${limit} bytes.`,
            413,
          ));
          return;
        }
        callback(null, chunk);
      },
    });
    gunzip.on("error", (error) => {
      // Both a corrupt body and the teardown after the cap tripped arrive
      // here; past the cap the stream is already gone and there is nothing
      // left to report.
      if (!capped.destroyed) {
        capped.destroy(invalidInput(`The gzip request body could not be decoded: ${error.message}`, "invalid_gzip_body"));
      }
    });
    return (payload as NodeJS.ReadableStream).pipe(gunzip).pipe(capped);
  });

  const consoleChanges = new ConsoleChanges(store.database);
  const nodeControlChanges = new NodeControlChanges(store.database);
  app.addHook("preClose", async () => { nodeControlChanges.close(); });
  let consoleStreams: ReturnType<typeof registerConsoleEvents> | undefined;
  app.decorate("missionGoStore", store);
  app.decorate("missionGoAccounts", accountStore);
  app.addHook("onClose", async () => {
    await Promise.allSettled(attentionClassifications.values());
    await widgetPush.close();
    await dingtalk.close();
    await mcpHandler?.close();
    nodeControlChanges.close();
    consoleChanges.close();
    store.close();
  });

  // AND-150: every mutating API call may have changed what a widget shows. The
  // net is wide on purpose -- the fingerprint comparison in WidgetPushService,
  // not this hook, is what keeps devices quiet, so a new mutation endpoint is
  // covered the day it ships. Heartbeats are the one exclusion: they arrive on
  // a timer forever and change nothing a widget displays.
  app.addHook("onResponse", async (request) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const path = request.url.split("?", 1)[0]!;
    if (!path.startsWith("/api/v1/") || path === "/api/v1/node/heartbeat") return;
    widgetPush.noteChanged();
  });

  // Baseline security headers, so they survive swapping the reverse proxy. CSP
  // and HSTS deliberately stay in the TLS-terminating proxy: the app never sees
  // TLS, and a second CSP header would be intersected with the proxy's, which
  // would drop the form-action relaxation the OAuth callback needs.
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
  });

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0]!;
    if (
      !path.startsWith("/api/v1/")
      || path.startsWith("/api/v1/sdk/")
      // Only this exact route accepts a file-specific capability, never an account token.
      || /^\/api\/v1\/mcp-attachment-uploads\/[0-9a-f-]{36}$/i.test(path)
      || path === "/api/v1/auth/login"
      || path === "/api/v1/auth/session"
      || path === "/api/v1/auth/logout"
      // Answers its own 401, exactly as /auth/session does, because the console
      // reads that status to decide whether to draw the sign-in page. Letting the
      // hook answer instead would drop the `no-store` the reply needs, and would
      // admit a bearer-token caller the handler then has no session to serve.
      || path === "/api/v1/bootstrap"
      // A node presents its own credential, exactly as the SDK does, and has no
      // admin session to offer.
      || path.startsWith("/api/v1/managed-execution/")
      || path.startsWith("/api/v1/node/")
      || (!options.adminToken && !options.adminAccount)
    ) return;
    // This hook only answers "is anyone here". Which products that someone may
    // reach is decided per route, by requireProductPermission below: a single
    // gate that lets every signed-in account at every route is what AND-33 is
    // fixing.
    if (!bearerAuthorized(request) && !sessionUser(request)) {
      return reply.status(401).send({
        type: "urn:missiongo:problem:authentication_required",
        title: "A valid bearer token is required.",
        status: 401,
        code: "authentication_required",
      });
    }
  });

  app.setErrorHandler<FastifyError>((error, _request, reply) => {
    if (error instanceof MissionGoError) {
      return reply.status(error.statusCode).send({
        type: `urn:missiongo:problem:${error.code}`,
        title: error.message,
        status: error.statusCode,
        code: error.code,
      });
    }

    // Fastify's own refusals -- a body over a route's limit, a malformed JSON
    // payload -- arrive carrying the status they mean to answer with. Folding
    // them into a 500 hides what actually happened; the 413 is the very signal
    // an oversized snapshot produces (AND-181). Only 4xx passes through: an
    // error claiming anything else is still a bug worth a 500 and a log line.
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.status(error.statusCode).send({
        type: "urn:missiongo:problem:request_rejected",
        title: error.message,
        status: error.statusCode,
        code: error.code,
      });
    }

    app.log.error(error);
    return reply.status(500).send({
      type: "urn:missiongo:problem:internal_error",
      title: "An unexpected error occurred.",
      status: 500,
      code: "internal_error",
    });
  });

  app.put<{ Params: { uploadId: string }; Querystring: { offsetBytes?: string } }>(
    "/api/v1/mcp-attachment-uploads/:uploadId",
    { bodyLimit: MCP_UPLOAD_CHUNK_BYTES },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!options.adminAccount || writeTools !== "comments") {
        throw new MissionGoError("upload_unavailable", "Direct attachment uploads are not enabled.", 403);
      }
      const access = mcpUploads.directAccess(request.params.uploadId, suppliedBearerToken(request));
      const account = accountStore.resolveActive(access.owner.accountId, access.credentialsAt);
      if (!account || accountStore.aiAuthorizationRevoked(access.tokenId)
        || !accountStore.allows(account, access.productId, "ai") || !accountStore.allows(account,access.productId,"operate") || store.getProduct(access.productId).archivedAt) {
        throw new MissionGoError("upload_access_revoked", "The upload authorization is no longer permitted.", 403);
      }
      if (!Buffer.isBuffer(request.body)
        || request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/octet-stream") {
        throw invalidInput("Upload raw application/octet-stream bytes.");
      }
      const offset = request.query.offsetBytes;
      if (!offset || !/^(0|[1-9][0-9]*)$/.test(offset)) throw invalidInput("offsetBytes is required and must be a non-negative integer.");
      return mcpUploads.stageDirect(request.params.uploadId, suppliedBearerToken(request), Number(offset), request.body);
    },
  );

  // A running deployment has to be able to say which commit it is. The only
  // record used to be a timestamped directory name on the host, so "what is
  // live right now" could not be answered without guessing.
  app.get("/health", async () => ({ status: "ok", release: options.release ?? "unknown" }));

  if (oauthProvider && options.adminAccount) {
    app.get("/oauth/login.css", async (_request, reply) => reply
      .header("cache-control", "public, max-age=3600")
      .type("text/css; charset=utf-8")
      .send(`:root{--muted-soft:#5f6570;--surface-sunken:#f4f3ee;--ink:#172033;--line:#deddd6;--text-2xl:23px;--radius-md:11px}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f3ed;color:#172033;font-family:system-ui,-apple-system,"PingFang SC",sans-serif;padding:20px}.card{width:min(100%,440px);background:#fff;border:1px solid #dedbd2;border-radius:24px;padding:32px;box-shadow:0 20px 55px rgba(23,32,51,.12)}.mark{display:grid;place-items:center;width:54px;height:54px;border-radius:17px;background:#61dfb3;font-size:27px}.eyebrow{margin:24px 0 8px;color:var(--muted-soft);font-size:13px;font-weight:700}.title{margin:0;font-size:30px;line-height:1.15}.copy{color:#697183;line-height:1.65}.scopes{margin:0 0 4px;padding-left:20px;color:#697183;line-height:1.7;font-size:14px}.scopes strong{color:#172033}.client{font-weight:700;color:#172033}.error{padding:11px 13px;border-radius:12px;background:#fff0f0;color:#ad2e2e;font-size:14px}label{display:block;margin:18px 0 7px;font-size:14px;font-weight:700}input{width:100%;height:48px;border:1px solid #cbc8c0;border-radius:12px;padding:0 13px;font:inherit}button{width:100%;height:50px;margin-top:24px;border:0;border-radius:13px;background:#172033;color:#fff;font:inherit;font-weight:750;cursor:pointer}.device-code{font:700 var(--text-2xl) ui-monospace,monospace;letter-spacing:1px;white-space:nowrap;text-align:center;padding:12px;border-radius:var(--radius-md);background:var(--surface-sunken)}button.secondary{background:var(--surface-sunken);color:var(--ink);border:1px solid var(--line);margin-top:12px}.note{margin:16px 0 0;color:var(--muted-soft);font-size:12px;line-height:1.55}@media(max-width:520px){.card{padding:24px;border-radius:20px}.title{font-size:27px}}`));

    app.get("/.well-known/oauth-protected-resource/mcp", async (_request, reply) => reply
      .header("cache-control", "public, max-age=300")
      .send({
        resource: `${publicOrigin}/mcp`,
        authorization_servers: [publicOrigin],
        scopes_supported: [...MISSIONGO_SUPPORTED_SCOPES],
        bearer_methods_supported: ["header"],
      }));

    app.get("/.well-known/oauth-authorization-server", async (_request, reply) => reply
      .header("cache-control", "public, max-age=300")
      .send({
        issuer: publicOrigin,
        authorization_endpoint: `${publicOrigin}/oauth/authorize`,
        token_endpoint: `${publicOrigin}/oauth/token`,
        registration_endpoint: `${publicOrigin}/oauth/register`,
        response_types_supported: ["code"],
        device_authorization_endpoint: `${publicOrigin}/oauth/device_authorization`,
        grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...MISSIONGO_SUPPORTED_SCOPES],
      }));

    app.post("/oauth/register", async (request, reply) => {
      try {
        const body = objectBody(request.body);
        const redirectUris = stringArrayField(body, "redirect_uris") ?? [];
        const deviceOnly = Array.isArray(body.grant_types) && body.grant_types.length === 1 && body.grant_types[0] === DEVICE_GRANT;
        // Existing MCP clients may also advertise refresh_token. Preserve the
        // prior authorization-code registration behavior for those clients.
        if (deviceOnly && (redirectUris.length > 0 || (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none"))) {
          throw new Error("invalid_client_metadata");
        }
        const client = deviceOnly ? oauthProvider.registerDeviceClient(typeof body.client_name === "string" ? body.client_name : undefined) : oauthProvider.registerClient({
          redirectUris,
          ...(typeof body.client_name === "string" ? { clientName: body.client_name } : {}),
          ...(typeof body.token_endpoint_auth_method === "string" ? { tokenEndpointAuthMethod: body.token_endpoint_auth_method } : {}),
        });
        return reply.header("cache-control", "no-store").status(201).send({
          client_id: client.id,
          client_name: client.name,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: deviceOnly ? [DEVICE_GRANT] : ["authorization_code"],
          response_types: deviceOnly ? [] : ["code"],
          client_id_issued_at: Math.floor(Date.now() / 1_000),
        });
      } catch {
        return reply.header("cache-control", "no-store").status(400).send({
          error: "invalid_client_metadata",
          error_description: "The client registration metadata is invalid.",
        });
      }
    });

    // Limit creation separately from password failures; prune stale IP buckets.
    const deviceStarts = new Map<string, { count: number; resetAt: number }>();
    app.post("/oauth/device_authorization", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const now = Date.now();
      for (const [ip, bucket] of deviceStarts) if (bucket.resetAt <= now) deviceStarts.delete(ip);
      const bucket = deviceStarts.get(request.ip) ?? { count: 0, resetAt: now + 60_000 };
      if (bucket.count >= 30 || deviceStarts.size >= 10_000) return reply.status(429).send({ error: "temporarily_unavailable" });
      bucket.count += 1;
      deviceStarts.set(request.ip, bucket);
      try {
        const form = new URLSearchParams(typeof request.body === "string" ? request.body : "");
        const client = oauthProvider.deviceClient(form.get("client_id") ?? "");
        const scopes = parseRequestedScopes(form.get("scope") ?? undefined);
        return reply.send(deviceAuthorizations.begin(client.id, scopes, publicOrigin, now));
      } catch (error) {
        const code = error instanceof Error && ["invalid_client", "invalid_scope", "temporarily_unavailable"].includes(error.message)
          ? error.message : "invalid_request";
        return reply.status(400).send({ error: code });
      }
    });

    const devicePage = (content: string) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>设备登录</title><link rel="stylesheet" href="/oauth/login.css"></head><body><main class="card">${content}</main></body></html>`;
    const deviceUnavailable = () => devicePage('<h1 class="title">登录请求不可用</h1><p class="copy">验证码无效、已过期或已处理。请回到客户端查看状态，必要时重新发起登录。</p><p class="copy">如果浏览器里还开着别的"连接 MissionGo"标签页，你可能在看一次已经结束的旧登录：请关掉它们，手动访问客户端显示的授权网址并输入客户端<strong>当前</strong>显示的验证码。</p>');
    app.get("/oauth/device", async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (loginIsRateLimited(request, reply, Date.now())) return reply;
      reply.type("text/html; charset=utf-8");
      const userCode = singleQueryValue((request.query as Record<string, unknown>).user_code);
      if (!userCode) return reply.send(devicePage('<h1 class="title">设备登录</h1><form method="get" action="/oauth/device"><label for="user_code">客户端显示的验证码</label><input id="user_code" name="user_code" autocomplete="off" required><button>继续</button></form>'));
      try {
        const row = deviceAuthorizations.verification(userCode);
        const client = oauthProvider.deviceClient(row.client_id);
        return reply.send(oauthLoginPage(client.name, "", JSON.parse(row.scopes_json) as string[], writeTools, false, { userCode, proof: row.consent_proof }));
      } catch {
        recordLoginFailure(request, Date.now());
        return reply.status(400).send(deviceUnavailable());
      }
    });

    app.post("/oauth/device", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const now = Date.now();
      if (loginIsRateLimited(request, reply, now)) return reply;
      reply.type("text/html; charset=utf-8");
      const form = new URLSearchParams(typeof request.body === "string" ? request.body : "");
      const userCode = form.get("user_code") ?? "";
      const proof = form.get("proof") ?? "";
      try {
        const row = deviceAuthorizations.verification(userCode, now);
        if (!hasBearerToken(`Bearer ${proof}`, row.consent_proof)) throw new DeviceGrantError("invalid_request");
        const client = oauthProvider.deviceClient(row.client_id);
        if (form.get("decision") === "deny") {
          deviceAuthorizations.decide(userCode, proof, undefined, undefined, now);
          return reply.send(devicePage('<h1 class="title">已拒绝授权</h1><p class="copy">可以关闭此页面，客户端会显示拒绝状态。</p>'));
        }
        const account = accountStore.verifyCredentials(form.get("username")?.trim() ?? "", form.get("password") ?? "");
        if (!account) {
          recordLoginFailure(request, now);
          return reply.status(401).send(oauthLoginPage(client.name, "", JSON.parse(row.scopes_json) as string[], writeTools, true, { userCode, proof }));
        }
        deviceAuthorizations.decide(userCode, proof, { id: account.id, username: account.email, role: account.role }, accountStore.credentialsStamp(account), now);
        loginFailures.delete(request.ip);
        return reply.send(devicePage('<h1 class="title">授权完成</h1><p class="copy">可以关闭此页面，回到客户端等待登录完成。</p>'));
      } catch {
        recordLoginFailure(request, now);
        return reply.status(400).send(deviceUnavailable());
      }
    });

    app.get("/oauth/authorize", async (request, reply) => {
      try {
        const query = request.query as Record<string, unknown>;
        const started = oauthProvider.beginAuthorization({
          clientId: singleQueryValue(query.client_id),
          redirectUri: singleQueryValue(query.redirect_uri),
          responseType: singleQueryValue(query.response_type),
          ...(singleQueryValue(query.state) ? { state: singleQueryValue(query.state) } : {}),
          ...(singleQueryValue(query.scope) ? { scope: singleQueryValue(query.scope) } : {}),
          codeChallenge: singleQueryValue(query.code_challenge),
          codeChallengeMethod: singleQueryValue(query.code_challenge_method),
        } satisfies OAuthAuthorizationInput);
        return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(
          oauthLoginPage(started.clientName, started.requestToken, started.scopes, writeTools),
        );
      } catch {
        // A broken or tampered link (truncated copy, bad params). The browser
        // is the only audience, so answer with the styled page and the way
        // out instead of JSON it would render raw (AND-287).
        return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").status(400).send(
          oauthErrorPage(
            "这个授权链接无效",
            "链接可能没有复制完整，或已超过有效期。",
          ),
        );
      }
    });

    app.post("/oauth/authorize", async (request, reply) => {
      const form = new URLSearchParams(typeof request.body === "string" ? request.body : "");
      const requestToken = form.get("request") ?? "";
      const username = form.get("username")?.trim() ?? "";
      const password = form.get("password") ?? "";
      const now = Date.now();
      if (loginIsRateLimited(request, reply, now, () => oauthErrorPage(
        "尝试次数过多",
        "连续失败次数太多，登录已临时锁定，请稍后再从客户端重新发起。",
      ))) return reply;
      const account = accountStore.verifyCredentials(username, password);
      if (!account) {
        recordLoginFailure(request, now);
        return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").status(401).send(
          oauthLoginPage(
            oauthProvider.authorizationClientName(requestToken),
            requestToken,
            oauthProvider.authorizationScopes(requestToken),
            writeTools,
            true,
          ),
        );
      }
      loginFailures.delete(request.ip);
      try {
        // The token is issued to whoever just signed in on the consent page, so
        // the AI client inherits that account's product reach and no more.
        const completed = oauthProvider.finishAuthorization(
          requestToken,
          { id: account.id, username: account.email, role: account.role },
          accountStore.credentialsStamp(account),
        );
        const redirect = new URL(completed.redirectUri);
        redirect.searchParams.set("code", completed.code);
        if (completed.state) redirect.searchParams.set("state", completed.state);
        return reply.header("cache-control", "no-store").redirect(redirect.toString());
      } catch {
        // The signed request token was rejected: the login page sat for more
        // than ten minutes, or this submit is a replay of one that already
        // redirected. Either way this tab is finished -- say so, and say where
        // the retry actually lives (AND-287).
        return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").status(400).send(
          oauthErrorPage(
            "本次登录已结束",
            "从打开授权页面到提交超过了 10 分钟，或这次登录已经完成过。为防止授权被重放，同一个授权请求只能提交一次。",
          ),
        );
      }
    });

    app.post("/oauth/token", async (request, reply) => {
      const form = new URLSearchParams(typeof request.body === "string" ? request.body : "");
      try {
        // Refresh rotation (AND-288): the client trades its refresh token for
        // a new access token and a fresh refresh, without a browser. The old
        // refresh dies in the exchange; a replay of it revokes the family.
        if (form.get("grant_type") === "refresh_token") {
          const consumed = accountStore.consumeRefreshToken({
            token: form.get("refresh_token") ?? "",
            clientId: form.get("client_id") ?? "",
          });
          if (consumed.kind !== "issued") {
            return reply.header("cache-control", "no-store").status(400).send({
              error: "invalid_grant",
              error_description: "The refresh token is invalid, expired, or already used.",
            });
          }
          const account = accountStore.resolveActive(consumed.accountId, consumed.credentialsAt);
          if (!account) {
            return reply.header("cache-control", "no-store").status(400).send({ error: "access_denied" });
          }
          const rotated = createAiAccessToken(
            options.adminAccount!,
            { id: account.id, username: account.email, role: account.role },
            consumed.credentialsAt,
            consumed.authorizationId,
            consumed.scopes,
          );
          // The rotated access token keeps the same token id, so the existing
          // authorization row and its revocation govern the family as before.
          const refresh = accountStore.issueRefreshToken({
            authorizationId: consumed.authorizationId,
            accountId: account.id,
            clientId: form.get("client_id") ?? "",
            scopes: consumed.scopes,
            credentialsAt: consumed.credentialsAt,
            expiresAt: new Date(Date.now() + REFRESH_TOKEN_SECONDS * 1_000),
          });
          return reply.header("cache-control", "no-store").send({
            access_token: rotated.token,
            token_type: "Bearer",
            expires_in: rotated.claims.expiresAt - Math.floor(Date.now() / 1_000),
            scope: consumed.scopes.join(" "),
            refresh_token: refresh,
          });
        }
        const isDevice = form.get("grant_type") === DEVICE_GRANT;
        const issued = isDevice ? deviceAuthorizations.poll(form.get("device_code") ?? "", form.get("client_id") ?? "", (row) => {
          const user = JSON.parse(row.user_json!) as AdminSessionUser;
          const account = accountStore.resolveActive(user.id, row.credentials_at!);
          if (!account) throw new DeviceGrantError("access_denied");
          const token = oauthProvider.issueDeviceToken(row.client_id, JSON.parse(row.scopes_json) as string[],
            { id: account.id, username: account.email, role: account.role }, row.credentials_at!);
          accountStore.recordAiAuthorization({
            tokenId: token.claims.tokenId, accountId: token.claims.id, clientId: token.claims.clientId,
            scopes: token.claims.scopes, issuedAt: token.claims.issuedAt, expiresAt: token.claims.expiresAt,
          });
          return token;
        }) : oauthProvider.exchangeCode({
          grantType: form.get("grant_type") ?? "",
          code: form.get("code") ?? "",
          clientId: form.get("client_id") ?? "",
          redirectUri: form.get("redirect_uri") ?? "",
          codeVerifier: form.get("code_verifier") ?? "",
        });
        // Recorded here rather than inside the provider: the provider mints and
        // signs, the database is this layer's business. From now on this
        // authorization can be listed and cut off on its own.
        if (!isDevice) accountStore.recordAiAuthorization({
          tokenId: issued.claims.tokenId,
          accountId: issued.claims.id,
          clientId: issued.claims.clientId,
          scopes: issued.claims.scopes,
          issuedAt: issued.claims.issuedAt,
          expiresAt: issued.claims.expiresAt,
        });
        // Interactive clients get a refresh token alongside (AND-288): without
        // one, every thirty days the account has to click through the consent
        // page again for a client that never needed a person in the first place.
        const refreshToken = accountStore.issueRefreshToken({
          authorizationId: issued.claims.tokenId,
          accountId: issued.claims.id,
          clientId: issued.claims.clientId,
          scopes: issued.claims.scopes,
          credentialsAt: issued.claims.credentialsAt,
          expiresAt: new Date(Date.now() + REFRESH_TOKEN_SECONDS * 1_000),
        });
        return reply.header("cache-control", "no-store").send({
          access_token: issued.accessToken,
          token_type: "Bearer",
          expires_in: issued.expiresIn,
          scope: issued.scope,
          refresh_token: refreshToken,
        });
      } catch (error) {
        if (error instanceof DeviceGrantError) return reply.header("cache-control", "no-store").status(400).send({ error: error.message });
        return reply.header("cache-control", "no-store").status(400).send({
          error: "invalid_grant",
          error_description: "The authorization code is invalid, expired, or already used.",
        });
      }
    });
  }

  app.get("/api/v1/auth/session", async (request, reply) => {
    if (!options.adminAccount && !options.adminToken) {
      return reply.header("cache-control", "no-store").send({
        user: { id: "local-admin", username: "local-admin", displayName: "local-admin", fontScale: "medium" as const, consoleFontScale: "medium" as const, role: "admin" as const },
      });
    }
    const user = sessionUserResponse(request);
    if (!user) {
      return reply.header("cache-control", "no-store").status(401).send({
        type: "urn:missiongo:problem:authentication_required",
        title: "Sign in with the administrator account to continue.",
        status: 401,
        code: "authentication_required",
      });
    }
    return reply.header("cache-control", "no-store").send({ user });
  });

  /**
   * Everything the console needs to draw its first screen, in one request.
   *
   * It used to take three, chained: `/auth/session`, then `/products` (gated on
   * the session), then `/items` and `/components` (gated on the product). Each is
   * a full round trip -- 185-234ms measured against production -- and the first
   * two sat behind full-screen spinners, so the shell could not appear until all
   * of them had returned. The work itself was never the cost: the four queries
   * together take about 15ms of server time, under 3% of the chain.
   *
   * Deliberately additive. Every route it composes stays exactly as it was, and
   * the console still uses them for paging, filtering and product switching --
   * this only collapses the *first* screen.
   */
  app.get("/api/v1/bootstrap", async (request, reply) => {
    const consoleCursor = `${consoleChanges.epoch}:${consoleChanges.latest()}`;
    const query = request.query as Record<string, unknown>;
    reply.header("cache-control", "no-store");

    const user = !options.adminAccount && !options.adminToken
      ? { id: "local-admin", username: "local-admin", displayName: "local-admin", fontScale: "medium" as const, consoleFontScale: "medium" as const, role: "admin" as const }
      : sessionUserResponse(request);
    if (!user) {
      return reply.status(401).send({
        type: "urn:missiongo:problem:authentication_required",
        title: "Sign in with the administrator account to continue.",
        status: 401,
        code: "authentication_required",
      });
    }

    // Same filter the /products route applies. The first screen must not show a
    // product the account cannot open, or the console lands on a picker whose
    // every later request 404s.
    const allProducts = store.listProducts({ includeArchived: includeArchived(query) });
    const reachable = bearerAuthorized(request)
      ? "*" as const
      : accountStore.reachableProductIds(requireAccount(request), "view");
    const products = withAccess(request, reachable === "*" ? allProducts : allProducts.filter((entry) => reachable.includes(entry.id)));
    // The client's remembered product only counts if it still exists and is still
    // visible; otherwise the first one wins. Resolving it here is what lets the
    // items query run in this same request instead of a round trip later, and it
    // settles on the server what the client used to learn by fetching the list.
    const requested = typeof query.productId === "string" ? query.productId : undefined;
    const product = products.find((entry) => entry.id === requested) ?? products[0];
    if (!product) {
      return reply.send({ user, products, productId: null, items: [], components: [], consoleCursor });
    }

    return reply.send({
      consoleCursor,
      user,
      products,
      productId: product.id,
      ...workItemListPage(query, product.id, request),
      components: store.listComponents(product.id, { includeArchived: true }),
    });
  });

  app.post("/api/v1/auth/login", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const now = Date.now();
    if (loginIsRateLimited(request, reply, now)) return reply;

    const body = objectBody(request.body);
    const username = stringField(body, "username")!.trim();
    const password = stringField(body, "password")!;
    const account = accountStore.verifyCredentials(username, password);
    if (!account) {
      recordLoginFailure(request, now);
      // One answer for a wrong password, an unknown address and a suspended
      // account. Distinguishing them turns the sign-in form into a way to find
      // out who has an account here.
      return reply.header("cache-control", "no-store").status(401).send({
        type: "urn:missiongo:problem:invalid_credentials",
        title: "The email address or password is incorrect.",
        status: 401,
        code: "invalid_credentials",
      });
    }

    loginFailures.delete(request.ip);
    // Two objects on purpose: the first is signed into the cookie and must hold
    // nothing that can change without a new sign-in.
    const claims: AdminSessionUser = { id: account.id, username: account.email, role: account.role };
    const token = createAdminSession(options.adminAccount, claims, accountStore.credentialsStamp(account), now);
    return reply
      .header("cache-control", "no-store")
      .header("set-cookie", adminSessionCookie(options.adminAccount, token))
      .send({ user: authenticatedUser(account) });
  });

  /**
   * Change your own sign-in address.
   *
   * Separate from the administrator's route below, and gated on the current
   * password rather than on the session: the address is what you sign in with.
   */
  app.post("/api/v1/auth/email", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const current = requireAccount(request);
    const body = objectBody(request.body);
    const account = accountStore.changeOwnEmail(
      current.id,
      stringField(body, "currentPassword")!,
      stringField(body, "email")!,
    );
    // The signed cookie carries the address it was minted with, and sessionUser
    // reads the account back on every request, so nothing here invalidates it --
    // but the console shows the name from the session, so hand back a cookie
    // that already says the new one.
    const claims: AdminSessionUser = { id: account.id, username: account.email, role: account.role };
    return reply
      .header("cache-control", "no-store")
      .header(
        "set-cookie",
        adminSessionCookie(
          options.adminAccount,
          createAdminSession(options.adminAccount, claims, accountStore.credentialsStamp(account)),
        ),
      )
      .send({ user: authenticatedUser(account) });
  });

  /**
   * Change your own display name.
   *
   * No current password, unlike the address above: a nickname is what your
   * comments are signed with, not what signs you in, so taking one over gains
   * nothing. No fresh cookie either -- the name is resolved per response and was
   * never in the signed payload, so nothing the browser holds went stale.
   */
  app.post("/api/v1/auth/nickname", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const current = requireAccount(request);
    const account = accountStore.changeOwnNickname(
      current.id,
      nullableStringField(objectBodyOrEmpty(request.body), "nickname") ?? null,
    );
    return reply.header("cache-control", "no-store").send({ user: authenticatedUser(account) });
  });

  /**
   * Change the type size the console is read at (AND-247).
   *
   * No current password, and no new cookie, for the same reason the nickname
   * above needs neither: it is a display preference, it is resolved per response,
   * and taking it over gains nothing.
   */
  app.post("/api/v1/auth/font-scale", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const current = requireAccount(request);
    const account = accountStore.changeOwnFontScale(
      current.id,
      normalizeFontScale(stringField(objectBody(request.body), "fontScale")),
    );
    return reply.header("cache-control", "no-store").send({ user: authenticatedUser(account) });
  });

  /**
   * Change the type size the Agent console's chat body is read at (AND-254).
   *
   * Its own route rather than a second field on the one above: the two settings
   * are independent, and a request that carries only the chat size must not have
   * to restate the console-wide one. Same posture as font-scale -- a display
   * preference, no password, no new cookie.
   */
  app.post("/api/v1/auth/console-font-scale", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const current = requireAccount(request);
    const account = accountStore.changeOwnConsoleFontScale(
      current.id,
      normalizeConsoleFontScale(stringField(objectBody(request.body), "consoleFontScale")),
    );
    return reply.header("cache-control", "no-store").send({ user: authenticatedUser(account) });
  });

  /**
   * Change your own password.
   *
   * The current password is required even though the caller already holds a
   * session: a cookie proves the browser was left signed in, not that the person
   * at the keyboard is the owner. Succeeding invalidates every session and AI
   * token the account holds, so a fresh cookie goes back with the response --
   * otherwise changing your password would sign you out of the tab you did it in.
   */
  app.post("/api/v1/auth/password", async (request, reply) => {
    if (!options.adminAccount) {
      return reply.status(503).send({
        type: "urn:missiongo:problem:authentication_unavailable",
        title: "Administrator account login is not configured.",
        status: 503,
        code: "authentication_unavailable",
      });
    }
    const current = requireAccount(request);
    const body = objectBody(request.body);
    const account = accountStore.changeOwnPassword(
      current.id,
      stringField(body, "currentPassword")!,
      stringField(body, "newPassword")!,
    );
    const claims: AdminSessionUser = { id: account.id, username: account.email, role: account.role };
    return reply
      .header("cache-control", "no-store")
      .header(
        "set-cookie",
        adminSessionCookie(
          options.adminAccount,
          createAdminSession(options.adminAccount, claims, accountStore.credentialsStamp(account)),
        ),
      )
      .send({ user: authenticatedUser(account) });
  });

  app.post("/api/v1/auth/logout", async (_request, reply) => {
    consoleStreams?.closeForKey(cookieValue(_request, ADMIN_SESSION_COOKIE) ?? "");
    if (options.adminAccount) reply.header("set-cookie", expiredAdminSessionCookie(options.adminAccount));
    return reply.header("cache-control", "no-store").send({ ok: true });
  });

  if (mcpHandler && options.adminAccount) {
    app.route({
      method: ["GET", "POST", "DELETE"],
      url: "/mcp",
      handler: async (request, reply) => {
        const token = suppliedBearerToken(request);
        // AND-306: the 401 says why. A client that sent nothing, one holding
        // an expired token and one holding a revoked token all used to read
        // the same "authentication_required", which sent the person debugging
        // a dead agent down the wrong path (re-login when the token was simply
        // past its expiry). The reason names only the holder's own facts.
        const inspected = aiPrincipalDetailed(token);
        const principal = inspected.principal;
        if (!principal || !principal.scopes.includes(MISSIONGO_READ_SCOPE)) {
          const reason = principal ? "token_invalid" : inspected.failure ?? "token_invalid";
          return reply
            .header("www-authenticate", `Bearer realm="MissionGo MCP", error="invalid_token", resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp", scope="${MISSIONGO_READ_SCOPE}"`)
            .status(401)
            .send({
              type: "urn:missiongo:problem:authentication_required",
              title: "A valid MCP bearer token is required.",
              status: 401,
              code: "authentication_required",
              reason,
            });
        }

        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
          if (value === undefined || name === "content-length" || name === "host") continue;
          headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
        }
        const method = request.method.toUpperCase();
        const webRequest = new Request(`${publicOrigin}${request.raw.url}`, {
          method,
          headers,
          ...(method === "POST" ? { body: JSON.stringify(request.body) } : {}),
        });
        const response = await mcpHandler.fetch(webRequest, {
          parsedBody: request.body,
          authInfo: {
            token,
            clientId: principal.clientId,
            scopes: [...principal.scopes],
            expiresAt: principal.expiresAt,
            resource: new URL(`${publicOrigin}/mcp`),
            extra: {
              accountId: principal.id,
              credentialsAt: principal.credentialsAt,
              tokenId: principal.tokenId,
              username: principal.username,
              displayName: principal.displayName,
              role: principal.role,
              productIds: principal.productIds,
            },
          },
        });
        reply.status(response.status);
        response.headers.forEach((value, name) => reply.header(name, value));
        if (response.body === null) return reply.send();
        return reply.send(Buffer.from(await response.arrayBuffer()));
      },
    });
  }

  const includeArchived = (query: unknown): boolean =>
    typeof query === "object" && query !== null && (query as Record<string, unknown>).includeArchived === "true";

  const requireAccount = (request: FastifyRequest): AccountSnapshot => {
    const account = sessionAccount(request);
    if (!account) throw new MissionGoError("authentication_required", "A signed-in account is required.", 401);
    return account;
  };

  /**
   * Authorize the caller for one product, the same way mcp.ts does for AI
   * clients -- one judgement, applied at both doors.
   *
   * A deployment-level bearer token (ADMIN_API_TOKEN) carries no account, so
   * there is nobody to check permissions for and it passes. That is a known
   * trade-off, recorded in docs/security-boundaries.md: it is an operator
   * credential for a machine, not a way for a person to sign in.
   *
   * Refusal is `notFound`, never 403. Telling someone "you may not see product
   * X" confirms that product X exists, which is the thing they were not allowed
   * to learn. docs/mcp-contract.md already fixes this for the MCP surface.
   */
  /**
   * What the signed-in account may do with each product it can see (AND-68).
   *
   * The console decides what to offer from this -- "start work" asks whether to
   * hand the item to an AI, and has to say so honestly when this account may
   * not -- while the routes still decide what is allowed. The operator token has
   * no account and is refused nothing, so it reads as everything allowed.
   */
  const withAccess = <T extends { readonly id: string }>(
    request: FastifyRequest,
    products: readonly T[],
  ): Array<T & { access: { canOperate: boolean; canUseAi: boolean; isProjectAdmin?: boolean } }> => {
    if (bearerAuthorized(request)) return products.map((product) => ({ ...product, access: { canOperate: unauthenticatedDeployment, canUseAi: unauthenticatedDeployment } }));
    const account = requireAccount(request);
    return products.map((product) => ({
      ...product,
      access: {
        canOperate: accountStore.allows(account, product.id, "operate"),
        canUseAi: accountStore.allows(account, product.id, "ai"),
        ...(accountStore.isProjectAdministrator(account,product.id) ? {isProjectAdmin:true} : {}),
      },
    }));
  };

  const requireProductPermission = (
    request: FastifyRequest,
    productId: string,
    capability: ProductCapability = "view",
  ): void => {
    if (bearerAuthorized(request)) {if (capability !== "view") store.assertProductWritable(productId);return;}
    if (!accountStore.allows(requireAccount(request), productId, capability)) throw notFound("Product");
    if (capability !== "view") store.assertProductWritable(productId);
  };

  // For a product the caller already sees, explain a refused write without
  // disguising it as a missing project. Unreachable products still return 404.
  const requireCapturePermission = (request: FastifyRequest, productId: string): void => {
    requireProductPermission(request, productId);
    store.getProduct(productId);
    if (!unauthenticatedDeployment && bearerAuthorized(request)) throw new MissionGoError("human_decision_required","运维凭据不能创建业务条目。",403);
    if (!bearerAuthorized(request) && !accountStore.allows(requireAccount(request), productId, "operate")) {
      throw new MissionGoError("product_operation_not_permitted", "Project operation permission is required to record work or generate a title.", 403);
    }
  };

  const requireItemPermission = (
    request: FastifyRequest,
    itemKey: string,
    capability: ProductCapability = "view",
  ): string => {
    const normalizedKey = itemKey.toUpperCase();
    if (bearerAuthorized(request)) {
      if (capability !== "view" && !unauthenticatedDeployment) throw new MissionGoError("human_decision_required","运维凭据不能修改业务条目。",403);
      if (capability !== "view") store.assertWorkItemWritable(normalizedKey);return normalizedKey;
    }
    // getWorkItem throws notFound for an unknown key, which is the same answer
    // an unauthorized one gets -- so the two stay indistinguishable.
    const item = store.getWorkItem(normalizedKey);
    // AND-406: the receiving side of an active collaboration request may read
    // the one source item it is delivering, without gaining the source
    // project's view permission. Writes never take this branch.
    if (capability === "view" && !unauthenticatedDeployment) {
      const account = sessionAccount(request);
      if (
        account &&
        !accountStore.allows(account, item.productId, "view") &&
        collaborationLinkedRead(store.database, item, account.id)
      )
        return normalizedKey;
    }
    requireProductPermission(request, item.productId, capability);
    if (capability !== "view") store.assertWorkItemWritable(normalizedKey);
    return normalizedKey;
  };

  consoleStreams = registerConsoleEvents(app, consoleChanges, request => {
    if (unauthenticatedDeployment) return { expiresAt: Date.now()+180*24*60*60_000, canRead: () => true };
    const account = requireAccount(request);
    const claims = readAdminSession(options.adminAccount!, cookieValue(request, ADMIN_SESSION_COOKIE));
    if (!claims) throw new MissionGoError("authentication_required", "Sign in to read console changes.", 401);
    return { accountId: account.id, expiresAt: claims.expiresAt * 1000, canRead: change => {
      if (change.account_id && change.account_id !== account.id) return false;
      if (change.kind === "admin") return account.role === "admin";
      if (change.item_key) {
        try { requireItemPermission(request, change.item_key); return true; } catch { return false; }
      }
      return !change.product_id || accountStore.allows(account, change.product_id, "view");
    }};
  }, request => cookieValue(request, ADMIN_SESSION_COOKIE) ?? "");

  // AND-356: acceptance belongs to a person with a project role or the
  // account that proposed the item, independently of ordinary operation rights.
  const transitionOptions = new Map(WORK_ITEM_STATUSES.map(from => [
    from, WORK_ITEM_STATUSES.flatMap(to => TRANSITION_REASONS
      .filter(reason => reason === "manual_override" && to !== from
        || evaluateWorkItemTransition({from,to,actor:"human",reason,note:"policy check"}).allowed)
      .map(reason => ({to,reason}))),
  ]));

  function canVerifyItem(request: FastifyRequest, item: Omit<ReturnType<MissionGoStore["getWorkItem"]>,"description"|"report"|"attachments"|"diagnosticSummary">,
    account = sessionAccount(request), collaboration?: ReturnType<typeof collaborationPolicyFacts>): boolean {
    if (unauthenticatedDeployment) return true; // The local console's synthetic administrator.
    if (!account) return false; // A deployment/AI token is not a human account.
    const verifier=collaboration ? collaboration.verifier : collaborationVerifier(store.database,item.id);
    if(verifier)return verifier===account.id;
    const creator = item.createdBy;
    return account.role === "admin"
      || accountStore.isProjectAdministrator(account, item.productId)
      || (creator?.kind !== "sdk" && creator?.accountId === account.id);
  }

  function requireTransitionPermission(request: FastifyRequest, itemKey: string, to: WorkItemStatus, reason: TransitionReason, from?: WorkItemStatus): string {
    const key = requireItemPermission(request,itemKey);
    if (unauthenticatedDeployment) return key;
    if (bearerAuthorized(request)) throw new MissionGoError("human_decision_required","运维凭据不能作人工业务决定。",403);
    const account = requireAccount(request);
    assertTransitionPolicy(store.database,{...store.getWorkItem(key),...(from ? {status:from} : {})},account.id,to,reason);
    return key;
  }

  /**
   * Retiring a product, and deciding who else reaches it, are the creator's
   * call or an administrator's.
   *
   * Item 3.2: a member archives what they created, not what was shared with
   * them. A product with no recorded creator predates this and belongs to the
   * administrator who ran the deployment, which is what the seed backfill
   * records -- so an unowned product here means a member, and a member does not
   * get to retire it. A creator who was since deleted leaves the id dangling
   * rather than NULL, and nothing backfills that one: it matches no live
   * account, so only an administrator can act on it, which is the safe way for
   * that case to fail.
   *
   * `action` only names the thing being refused. Callers put a product the
   * account cannot see behind `requireProductPermission` first, so 403 here
   * always means "you can see it, it just is not yours" -- never a hint that a
   * product you were not allowed to know about exists.
   */
  const requireProductOwnership = (request: FastifyRequest, productId: string, action: string): void => {
    if (bearerAuthorized(request)) {if (!unauthenticatedDeployment && request.method !== "GET") throw new MissionGoError("human_decision_required","项目治理需要登录管理者。",403);return;}
    const account = requireAccount(request);
    if (account.role === "admin") return;
    if (!accountStore.isProjectAdministrator(account,productId)) {
      throw new MissionGoError(
        "product_not_owned",
        `Only a current project administrator or system administrator can ${action}.`,
        403,
      );
    }
  };

  /**
   * The same product check, for a machine rather than a person.
   *
   * A node presents its own credential and has no session, but it was
   * registered by an account and inherits that account's reach -- otherwise a
   * member's Mac could map a checkout to a product its owner cannot see.
   */
  const requireNodeAccountPermission = (accountId: string, productId: string, execute = false): void => {
    if (unauthenticatedDeployment) return;
    const account = accountStore.findActive(accountId);
    if (!account || !accountStore.allows(account, productId, "view")
      || (execute && (!accountStore.allows(account, productId, "operate") || !accountStore.allows(account, productId, "ai")))) throw notFound("Product");
  };

  /** Only an administrator manages accounts. Everyone else is told there is nothing there. */
  const requireAdmin = (request: FastifyRequest): void => {
    if (bearerAuthorized(request)) return;
    if (requireAccount(request).role !== "admin") throw notFound("Account");
  };

  app.get("/api/v1/ai/title-settings", async (request) => {
    requireAdmin(request);
    return { configured: aiTitle.configured(), agentAttentionEnabled: aiTitle.attentionEnabled(), model: aiTitle.model() };
  });

  app.put("/api/v1/ai/title-settings", async (request) => {
    requireAdmin(request);
    const body = objectBody(request.body);
    if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
      throw invalidInput("apiKey must be a string or null.");
    }
    if (body.agentAttentionEnabled !== undefined && typeof body.agentAttentionEnabled !== "boolean") {
      throw invalidInput("agentAttentionEnabled must be true or false.");
    }
    if (body.apiKey === undefined && body.agentAttentionEnabled === undefined) {
      throw invalidInput("apiKey or agentAttentionEnabled is required.");
    }
    if (body.apiKey !== undefined) aiTitle.setKey(body.apiKey as string | null);
    if (typeof body.agentAttentionEnabled === "boolean") {
      aiTitle.setAttentionEnabled(body.agentAttentionEnabled);
    }
    return { configured: aiTitle.configured(), agentAttentionEnabled: aiTitle.attentionEnabled(), model: aiTitle.model() };
  });

  const titleRequests = new Map<string, { count: number; until: number }>();
  app.post("/api/v1/ai/title", async (request) => {
    const body = objectBody(request.body);
    const productId = stringField(body, "productId")!;
    requireCapturePermission(request, productId);
    const accountId = bearerAuthorized(request) ? "operator" : requireAccount(request).id;
    const now = Date.now();
    const current = titleRequests.get(accountId);
    const next = current && current.until > now ? { count: current.count + 1, until: current.until } : { count: 1, until: now + 60_000 };
    titleRequests.set(accountId, next);
    if (next.count > 10) throw new MissionGoError("ai_rate_limited", "Please wait before generating another title.", 429);
    return { title: await aiTitle.generate(stringField(body, "content")!) };
  });

  const insightProductScope = (request: FastifyRequest, requested?: string[]) => {
    if (requested) {
      requested.forEach(id => { requireProductPermission(request,id); store.getProduct(id); });
      return [...new Set(requested)];
    }
    const reachable = bearerAuthorized(request) ? "*" : accountStore.reachableProductIds(requireAccount(request),"view");
    return store.listProducts().filter(p => reachable === "*" || reachable.includes(p.id)).map(p => p.id);
  };
  app.get("/api/v1/project-insights/batches", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return { batches: listInsightBatchSummaries(store, requireAccount(request).id, insightProductScope(request)) };
  });
  app.post("/api/v1/project-insights/batches", async (request, reply) => {
    const accountId = requireAccount(request).id;
    const body = objectBody(request.body);
    if (Object.keys(body).some(key => !["name", "itemKeys"].includes(key)) || typeof body.name !== "string"
      || !body.name.trim() || body.name.trim().length > 100 || !Array.isArray(body.itemKeys)
      || !body.itemKeys.length || body.itemKeys.length > 500 || body.itemKeys.some(key => typeof key !== "string" || key.length > 100)) {
      throw invalidInput("Choose a batch name and 1–500 item keys.");
    }
    const members = (body.itemKeys as string[]).map(key => {
      const authorized = requireItemPermission(request, key, "view");
      // Linked collaboration reads are item-scoped: they do not enter a
      // project-wide insight batch.
      requireProductPermission(request, store.getWorkItem(authorized).productId, "view");
      const item = store.getWorkItem(authorized);
      return {itemId: item.id, itemKey: item.key};
    });
    reply.code(201);
    return createInsightBatch(store, accountId, body.name, members);
  });
  app.get<{Params: {id: string}}>("/api/v1/project-insights/batches/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return insightBatchProgress(store, requireAccount(request).id, request.params.id, insightProductScope(request));
  });
  app.delete<{Params: {id: string}}>("/api/v1/project-insights/batches/:id", async (request, reply) => {
    deleteInsightBatch(store, requireAccount(request).id, request.params.id);
    return reply.code(204).send();
  });

  app.get("/api/v1/project-insights", async (request,reply) => {
    reply.header("cache-control","no-store");
    const parsed = browserInsightSchema.safeParse(request.query);
    if (!parsed.success) throw invalidInput("Invalid statistics filters.");
    return projectInsights(store,insightProductScope(request,parsed.data.productIds),{...parsed.data,includeTrend:true});
  });
  app.get("/api/v1/project-insights/items", async (request,reply) => {
    reply.header("cache-control","no-store");
    const parsed = browserInsightDetailSchema.safeParse(request.query);
    if (!parsed.success) throw invalidInput("Invalid statistics filters or pagination.");
    return projectInsights(store,insightProductScope(request,parsed.data.productIds),parsed.data,new Date(),parsed.data);
  });

  app.get("/api/v1/products", async (request) => {
    const products = store.listProducts({ includeArchived: includeArchived(request.query) });
    if (bearerAuthorized(request)) return withAccess(request, products);
    const reachable = accountStore.reachableProductIds(requireAccount(request), "view");
    return withAccess(request, reachable === "*" ? products : products.filter((product) => reachable.includes(product.id)));
  });

  /**
   * Account management. Administrators only, and invisible to everyone else --
   * a member asking who else has an account is told there is nothing here, not
   * that they are not allowed to know.
   *
   * There is no public registration: an administrator creates the account and
   * sets a first password, and the owner changes it from their own settings.
   * That is what README and docs/product-and-technical-plan.md have always said
   * this deployment is, and multi-account does not change it.
   */
  app.get("/api/v1/accounts", async (request) => {
    requireAdmin(request);
    return {
      accounts: accountStore.listAccounts().map((account) => ({
        ...account,
        permissions: accountStore.listPermissions(account.id),
        projectAdministratorProductIds: accountStore.administeredProductIds(account.id),
      })),
    };
  });

  app.get("/api/v1/products/:productId/administrators", async request => {
    const account = requireAccount(request);
    if (account.role !== "admin") throw notFound("Product");
    const {productId} = request.params as {productId:string};
    store.getProduct(productId);
    return {accountIds:accountStore.projectAdministratorIds(productId)};
  });
  app.put("/api/v1/products/:productId/administrators", async request => {
    const account = requireAccount(request);
    if (account.role !== "admin") throw notFound("Product");
    const {productId} = request.params as {productId:string};
    store.getProduct(productId);
    const body = objectBody(request.body);
    const ids = body.accountIds, expected = body.expectedAccountIds;
    if (!Array.isArray(ids) || !Array.isArray(expected) || ![...ids,...expected].every(id => typeof id === "string")) throw invalidInput("accountIds and expectedAccountIds must be arrays of account IDs.");
    return {accountIds:accountStore.replaceProjectAdministrators(productId,ids as string[],expected as string[],account.id)};
  });

  app.post("/api/v1/accounts", async (request, reply) => {
    requireAdmin(request);
    const body = objectBody(request.body);
    const account = accountStore.createAccount({
      email: normalizeEmail(stringField(body, "email")!),
      password: stringField(body, "password")!,
      role: enumField(body, "role", ["admin", "member"] as const) ?? "member",
    });
    return reply.status(201).send({ ...account, permissions: accountStore.listPermissions(account.id) });
  });

  app.put("/api/v1/accounts/:accountId/role", async (request) => {
    const actor = requireAccount(request);
    const { accountId } = request.params as { accountId: string };
    if (actor.role !== "admin" || actor.id === accountId) throw notFound("Account");
    const body = objectBody(request.body);
    const role = enumField(body, "role", ["admin", "member"] as const)!;
    const account = accountStore.changeSystemRole(accountId, role, {
      email: stringField(body, "expectedEmail")!,
      updatedAt: stringField(body, "expectedUpdatedAt")!,
      aiScope: enumField(body, "expectedAiScope", ["all", "selected", "none"] as const)!,
    });
    return { role: account.role };
  });

  app.patch("/api/v1/accounts/:accountId", async (request) => {
    requireAdmin(request);
    const { accountId } = request.params as { accountId: string };
    const body = objectBody(request.body);
    const account = accountStore.updateAccount(accountId, {
      ...(body.email !== undefined ? { email: stringField(body, "email")! } : {}),
      ...(body.nickname !== undefined ? { nickname: nullableStringField(body, "nickname")! } : {}),
      ...(body.role !== undefined ? { role: enumField(body, "role", ["admin", "member"] as const)! } : {}),
      ...(body.disabled !== undefined ? { disabled: booleanField(body, "disabled") } : {}),
      ...(body.password !== undefined ? { password: stringField(body, "password")! } : {}),
    });
    return { ...account, permissions: accountStore.listPermissions(account.id) };
  });

  app.delete("/api/v1/accounts/:accountId", async (request, reply) => {
    requireAdmin(request);
    const { accountId } = request.params as { accountId: string };
    accountStore.deleteAccount(accountId);
    return reply.status(204).send();
  });

  /**
   * Set what one account reaches, from the account's side.
   *
   * The whole set is replaced rather than patched, so what the console shows and
   * what it sends are the same shape and a dropped row cannot be mistaken for
   * "leave that one alone". The product's side of the same relation -- picking
   * accounts from a product's settings -- is a later item.
   */
  app.put("/api/v1/accounts/:accountId/products", async (request) => {
    requireAdmin(request);
    const { accountId } = request.params as { accountId: string };
    const body = objectBody(request.body);
    const entries = Array.isArray(body.permissions) ? body.permissions : undefined;
    if (!entries) throw invalidInput("permissions must be an array.");
    const permissions: ProductPermission[] = entries.map((entry) => {
      const permission = objectBody(entry);
      const productId = stringField(permission, "productId")!;
      // Reject unknown products here rather than storing a row that points at
      // nothing; the foreign key would refuse it anyway, less legibly.
      store.getProduct(productId);
      return {
        productId,
        canView: permission.canView === true,
        canOperate: permission.canOperate === true,
        canUseAi: permission.canUseAi === true,
      };
    });
    const scope = body.aiScope;
    if (scope !== undefined && scope !== "all" && scope !== "selected" && scope !== "none") throw invalidInput("Invalid AI scope.");
    return { permissions: accountStore.replacePermissions(accountId, permissions, scope ?? "selected",sessionAccount(request)?.id), aiScope:scope ?? "selected" };
  });

  /**
   * The same account-and-product relation, read and written from the product's
   * side (item 2.2). The account side answers "what may this person reach";
   * this answers "who may reach this product", which is the question you have
   * while looking at a product's settings.
   *
   * An administrator or the product's creator (AND-58). A member who had a
   * product shared with them still has no say in who else reaches it: the two
   * guards below answer them 404 for a product they cannot see at all, and 403
   * for one they can see but did not create.
   *
   * Authorizing needs `view`, not `operate`. Operate is for changing the
   * product's contents; deciding who reaches it belongs to whoever owns it, and
   * asking for operate as well would let an administrator who untickes the
   * creator's operate box take the product away from them by accident.
   */
  /**
   * The account an entry names by email.
   *
   * The picker sends the address of whoever was chosen, and typing an address
   * still works for a caller whose list is out of date (AND-390). It does not
   * create the account: there is no public registration, and an administrator
   * setting a first password is still how someone gets one.
   *
   * One error covers "no such address" and "suspended", so the reply says only
   * whether this address can be added. docs/security-boundaries.md records that
   * probe next to the roster decision it follows from.
   */
  const resolveGrantee = (email: string | undefined): string => {
    if (!email) throw invalidInput("Each entry needs an accountId or an email.");
    const grantee = accountStore.findGrantableByEmail(normalizeEmail(email));
    if (!grantee) {
      throw new MissionGoError(
        "account_not_grantable",
        "No account here can be given access with that email address.",
        400,
      );
    }
    return grantee.id;
  };

  const productAccessGuard = (request: FastifyRequest, productId: string): AccountSnapshot | undefined => {
    // Order matters. `view` refuses a product the caller cannot see with a 404,
    // so ownership never gets the chance to confirm, with its 403, that a
    // product they were not allowed to know about exists.
    requireProductPermission(request, productId, "view");
    requireProductOwnership(request, productId, "manage who reaches it");
    store.getProduct(productId);
    // A deployment token carries no account, and an unauthenticated deployment
    // has none to carry. Both are already past every product check; there is
    // nobody to hide the roster from and nobody for the guards below to protect.
    return bearerAuthorized(request) ? undefined : requireAccount(request);
  };

  /**
   * One exit for both routes.
   *
   * The PUT returns the list too, so reading and writing have to narrow it the
   * same way: otherwise a member creator who cannot list the roster through GET
   * would get it back in the response to a save.
   */
  const productAccessFor = (productId: string, account: AccountSnapshot | undefined) =>
    accountStore.listProductAccess(productId, { rosterHidden: account !== undefined && account.role !== "admin" });

  app.get("/api/v1/products/:productId/accounts", async (request) => {
    const { productId } = request.params as { productId: string };
    const account = productAccessGuard(request, productId);
    return { accounts: productAccessFor(productId, account) };
  });

  /**
   * Who could be granted this product, for the picker (AND-390).
   *
   * Same guard as the write below it: whoever may decide who reaches this
   * product may see the names they can pick from, and nobody else. Suspended
   * accounts are left out because they cannot be granted anything. The narrowed
   * `ProductAccessEntry` list stays narrowed -- this answers "who could I add",
   * not "who holds something here".
   */
  app.get("/api/v1/products/:productId/grantable-accounts", async (request) => {
    const { productId } = request.params as { productId: string };
    productAccessGuard(request, productId);
    const query = request.query as { query?: unknown } | undefined;
    // Bounded before it reaches the store: a search box is the only client, and
    // nothing downstream benefits from a longer needle.
    const search = typeof query?.query === "string" ? query.query.slice(0, MAX_GRANTABLE_SEARCH_LENGTH) : "";
    return { accounts: accountStore.listGrantableAccounts(search) };
  });

  app.put("/api/v1/products/:productId/accounts", async (request) => {
    const { productId } = request.params as { productId: string };
    const account = productAccessGuard(request, productId);
    const body = objectBody(request.body);
    const entries = Array.isArray(body.accounts) ? body.accounts : undefined;
    if (!entries) throw invalidInput("accounts must be an array.");
    // A member editor sends one row per person on screen, so the request is
    // bounded by the roster. The cap is here because nothing else bounds it, and
    // every entry costs an account lookup inside one transaction.
    if (entries.length > MAX_PRODUCT_ACCESS_ENTRIES) {
      throw invalidInput(`accounts must hold at most ${MAX_PRODUCT_ACCESS_ENTRIES} entries.`);
    }

    // Resolve first, then judge, then write. The guards below are about which
    // account an entry points at, and an entry can name it by email, so judging
    // the request as it arrived would let `{ email }` walk straight past a check
    // that only knew how to read `accountId`.
    type ResolvedEntry = {
      accountId: string;
      /** True when the entry named the account by address rather than by id. */
      byEmail: boolean;
      permission: { canView: boolean; canOperate: boolean; canUseAi: boolean };
    };
    const resolved = new Map<string, ResolvedEntry>();
    for (const entry of entries) {
      const record = objectBody(entry);
      const byEmail = record.accountId === undefined;
      const accountId = byEmail ? resolveGrantee(stringField(record, "email")) : stringField(record, "accountId")!;
      // Two entries for one account would otherwise be applied in order, and a
      // guard that passed on the first could be undone by the second.
      if (resolved.has(accountId)) throw invalidInput("accounts must not name the same account twice.");
      const canOperate = record.canOperate === true;
      const canUseAi = record.canUseAi === true;
      resolved.set(accountId, {
        accountId,
        byEmail,
        // Normalize here as well as in the store, so a guard comparing this
        // against what is stored compares like with like.
        permission: { canView: record.canView === true || canOperate || canUseAi, canOperate, canUseAi },
      });
    }

    if (account && account.role !== "admin") {
      // The narrowed list, not the full one: it is exactly what this caller was
      // shown, so "was this row on their screen" and "what does it hold now" are
      // the same lookup. The full list has an entry for every account, holding
      // nothing, which would make every id look like one they had been given.
      const current = new Map(
        accountStore.listProductAccess(productId, { rosterHidden: true }).map((entry) => [entry.account.id, entry]),
      );
      for (const entry of resolved.values()) {
        const held = current.get(entry.accountId);
        // The editor submits every row it drew, including the ones it drew
        // read-only, so an entry that asks for exactly what is already stored is
        // not an attempt to cross these lines -- refusing it would make every
        // save from that editor fail.
        if (held
          && held.permission.canView === entry.permission.canView
          && held.permission.canOperate === entry.permission.canOperate
          && held.permission.canUseAi === entry.permission.canUseAi) continue;
        // A member's editor only ever sends back ids it was shown, plus whoever
        // it just looked up by address. An id that is neither is an id this
        // caller had no way to learn, so it gets the same answer as an address
        // nobody holds -- otherwise guessing ids would reach accounts that
        // deciding not to list the roster was meant to keep out of reach.
        if (!held && !entry.byEmail) {
          throw new MissionGoError(
            "account_not_grantable",
            "No account here can be given access with that email address.",
            400,
          );
        }
        if (entry.accountId === account.id) {
          throw new MissionGoError(
            "own_access_unchangeable",
            "You cannot change your own access to a product you created. Ask an administrator.",
            403,
          );
        }
        if (held?.account.role === "admin") {
          throw new MissionGoError(
            "admin_access_unchangeable",
            "An administrator reaches this product by role. Only an administrator can change their row.",
            403,
          );
        }
      }
    }

    accountStore.replaceProductAccess(productId, [...resolved.values()],sessionAccount(request)?.id);
    return { accounts: productAccessFor(productId, account) };
  });

  /**
   * The AI clients connected to your account, and cutting one off.
   *
   * Your own, not anyone else's: an administrator manages accounts, but an
   * authorization is a credential its owner granted, and reading or revoking
   * someone else's is not account management. Suspending the account remains the
   * administrator's lever, and stops all of them at once.
   */
  app.get("/api/v1/ai-authorizations", async (request) => {
    const account = requireAccount(request);
    return {
      authorizations: accountStore.listAiAuthorizations(account.id).map((authorization) => ({
        ...authorization,
        ...(oauthProvider?.clientDisplayName(authorization.clientId)
          ? { clientName: oauthProvider.clientDisplayName(authorization.clientId) }
          : {}),
      })),
    };
  });

  app.delete("/api/v1/ai-authorizations/:authorizationId", async (request, reply) => {
    const account = requireAccount(request);
    const { authorizationId } = request.params as { authorizationId: string };
    accountStore.revokeAiAuthorization(account.id, authorizationId);
    return reply.status(204).send();
  });

  /**
   * Mint a personal access token (AND-288): the console's own credential for
   * machines that cannot complete a browser flow -- CI, servers, scripts. The
   * plaintext leaves exactly once, in this response; after that only its hash
   * exists, and the row is listed and revoked like any other authorization.
   */
  app.post("/api/v1/ai-personal-tokens", async (request, reply) => {
    const account = requireAccount(request);
    const body = objectBody(request.body);
    const name = stringField(body, "name")!;
    const days = body.days;
    if (typeof days !== "number" || !PERSONAL_TOKEN_DAY_CHOICES.includes(days as typeof PERSONAL_TOKEN_DAY_CHOICES[number])) {
      throw invalidInput(`Choose a lifetime of one of ${PERSONAL_TOKEN_DAY_CHOICES.join(", ")} days.`);
    }
    const requested = Array.isArray(body.scopes) ? body.scopes : [];
    if (requested.some((scope) => typeof scope !== "string")) throw invalidInput("invalid scopes");
    // Reading is always included, and the machine scopes stay out: registering
    // a dispatch node is what the browser flow with its consent page is for.
    const scopes = parseRequestedScopes((requested as string[]).filter((scope) => scope !== MISSIONGO_READ_SCOPE).join(" "))
      .filter((scope) => scope !== MISSIONGO_NODE_SCOPE);
    const created = accountStore.createPersonalAccessToken({
      accountId: account.id,
      name,
      scopes,
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1_000),
    });
    return reply.header("cache-control", "no-store").status(201).send({
      id: created.id,
      name: stringField(body, "name")!.trim(),
      token: created.token,
      scopes: [...scopes],
      expiresAt: created.expiresAt,
    });
  });

  registerItemDeliveryRoutes(app, { store, accounts: accountStore, requireAccount });
  registerCollaborationRoutes(app,{store,requireAccount,storage:attachmentStorage});
  registerPersonalNotificationRoutes(app,{store,accounts:accountStore,requireAccount});
  registerDingTalkRoutes(app,{store,accounts:accountStore,service:dingtalk,requireAccount});
  registerManagedDecisionRoutes(app, { db: store.database, accounts: accountStore, requireAccount,
    ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}) });

  // Dispatching work to a machine. The console half of this is account-scoped
  // and needs a session; the node half below authenticates with the machine's
  // own credential.
  const requireAccountId = (request: FastifyRequest): string => requireAccount(request).id;
  app.get("/api/v1/plan-documents/:documentId", async (request,reply) => {
    requireAccountId(request);
    const {documentId}=request.params as {documentId:string};
    const document=new PlanDocuments(store).get(documentId,key=>requireItemPermission(request,key),id=>requireProductPermission(request,id,"view"));
    reply.header("Cache-Control","private, no-store");
    const {download} = request.query as {download?:string};
    if(download==="1") return reply.type("text/markdown; charset=utf-8")
      .header("Content-Disposition",`attachment; filename="plan-${document.id}-v${document.version}.md"`).send(document.markdown);
    return {id:document.id,keys:document.keys,rounds:document.rounds,version:document.version,
      summary:document.summary,plan:document.plan,markdown:document.markdown,sha256:document.sha256,createdAt:document.createdAt};
  });


  // Mappings are shown and replaced only for products the signed-in account can
  // still see; one it has lost stays on the machine untouched rather than
  // turning every later save into a 404.
  const consoleProductScope = (request: FastifyRequest): "*" | readonly string[] =>
    accountStore.reachableProductIds(requireAccount(request), "view");

  app.get("/api/v1/nodes", async (request) => ({
    nodes: dispatchStore.listNodes(requireAccountId(request), consoleProductScope(request)),
  }));

  app.patch("/api/v1/nodes/:nodeId", async (request) => {
    const { nodeId } = request.params as { nodeId: string };
    return dispatchStore.setNickname(requireAccountId(request), nodeId, nicknameField(objectBody(request.body)));
  });

  app.delete("/api/v1/nodes/:nodeId", async (request, reply) => {
    const { nodeId } = request.params as { nodeId: string };
    dispatchStore.revokeNode(requireAccountId(request), nodeId);
    return reply.status(204).send();
  });

  app.put("/api/v1/nodes/:nodeId/repos", async (request) => {
    const { nodeId } = request.params as { nodeId: string };
    const body = objectBody(request.body);
    const repos = Array.isArray(body.repos) ? body.repos : undefined;
    if (!repos) throw invalidInput("repos must be an array.");
    return {
      repos: dispatchStore.replaceRepos(
        requireAccountId(request),
        nodeId,
        repos.map((entry) => {
          const repo = objectBody(entry);
          const productId = stringField(repo, "productId")!;
          // A checkout mapping names a product, so it is as product-scoped as
          // anything else -- otherwise it is a way to learn that a product you
          // cannot see exists.
          requireProductPermission(request, productId);
          return { productId, repoPath: stringField(repo, "repoPath")! };
        }),
        consoleProductScope(request),
      ),
    };
  });

  app.get("/api/v1/nodes/:nodeId/products/:productId/repository-paths", async request => {
    const { nodeId, productId } = request.params as { nodeId: string; productId: string };
    requireProductPermission(request, productId);
    return dispatchStore.repositoryPaths(requireAccountId(request), nodeId, productId);
  });
  app.put("/api/v1/nodes/:nodeId/products/:productId/repository-paths/:repositoryId", async request => {
    const { nodeId, productId, repositoryId } = request.params as { nodeId: string; productId: string; repositoryId: string };
    requireProductPermission(request, productId);
    return dispatchStore.setRepositoryPath(requireAccountId(request), nodeId, productId, repositoryId,
      stringField(objectBody(request.body), "repoPath", false));
  });

  // `active` keeps its conflict-checking contract. `latest` is presentation:
  // the newest hand-off of each item whatever its status, so a row can always
  // say which machine and agent the work went to (AND-216); a failed attempt is
  // included so the row can name the failure without that blocking a retry.
  // `handlers` names the agent behind each in-progress item (AND-163).
  app.get("/api/v1/dispatches/active", async (request) => ({
    active: dispatchStore.listActiveDispatches(requireAccountId(request)),
    latest: dispatchStore.listLatestDispatches(requireAccountId(request)),
    current: dispatchStore.listCurrentDispatches(requireAccountId(request)),
    handlers: dispatchStore.listInProgressHandlers(requireAccountId(request)),
  }));

  app.get("/api/v1/dispatches/health", async (request) => {
    const daysValue = (request.query as { days?: string }).days;
    const days = daysValue === undefined ? 7 : Number(daysValue);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw invalidInput("days must be an integer from 1 to 30.");
    const accountId = requireAccountId(request);
    return dispatchStore.dispatchHealth(accountId, days, nodeProductScope(accountId));
  });

  app.post("/api/v1/dispatches/check", async request => {
    const accountId = requireAccountId(request);
    const keys = stringArrayField(objectBody(request.body),"itemKeys");
    if (!keys || !keys.length || keys.length > 20) throw invalidInput("Select between 1 and 20 work items.");
    for (const key of keys) requireItemPermission(request,key,"operate");
    return dispatchStore.checkRedispatch(accountId,keys);
  });

  app.post("/api/v1/dispatches", async (request, reply) => {
    const body = objectBody(request.body);
    const accountId = requireAccountId(request);
    const itemKeys = stringArrayField(body, "itemKeys");
    if (!itemKeys) throw invalidInput("itemKeys must be an array of work item keys.");
    // Handing work to a machine is acting on it, so every key in the batch has
    // to be one this account may operate on. Checked before anything is created,
    // so a batch with one unreachable item dispatches nothing.
    const authorizedKeys = itemKeys.map((key) => requireItemPermission(request, key, "operate"));
    // Handing work to an AI is what the product's "AI" permission is for
    // (AND-68). Checked after operate, so an item this account cannot reach at
    // all still reads as not found rather than confirming it exists.
    if (!bearerAuthorized(request)) {
      const account = requireAccount(request);
      for (const key of authorizedKeys) {
        if (!accountStore.allows(account, store.getWorkItem(key).productId, "ai")) {
          throw new MissionGoError("ai_not_permitted", `This account may not hand ${key} to an AI agent.`, 403);
        }
      }
    }
    const dispatch = store.database.transaction(() => {
      const requestKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined;
      if (requestKey !== undefined && (!requestKey || requestKey.length > 200)) throw invalidInput("Invalid dispatch request key.");
      const operation = `dispatch:${accountId}:${requestKey}`;
      const repositoryIds = stringArrayField(body, "repositoryIds");
      if (body.repositoryIds !== undefined && (!repositoryIds?.length || repositoryIds.length > 50 || new Set(repositoryIds).size !== repositoryIds.length)) {
        throw invalidInput("Invalid repository selection.");
      }
      const digest = JSON.stringify([[...authorizedKeys].sort(),body.nodeId,body.agentKind,body.mode,body.model ?? null,body.effort ?? null,
        ...(repositoryIds ? [[...repositoryIds].sort()] : [])]);
      const prior = requestKey ? store.database.connection.prepare("SELECT result_json FROM idempotency_keys WHERE key=? AND operation=?").get(operation,"parallel_dispatch") as {result_json:string}|undefined : undefined;
      if (prior) {
        const record=JSON.parse(prior.result_json);
        if(record.digest!==digest) throw conflict("idempotency_conflict","Dispatch request changed; use a new request key.");
        return dispatchStore.getDispatch(accountId,record.dispatchId);
      }
      const dispatch = dispatchStore.createDispatch({
        accountId,
        nodeId: stringField(body, "nodeId")!,
        agentKind: stringField(body, "agentKind")! as AgentKind,
        mode: stringField(body, "mode")!,
        ...(optionalName(body, "model") ? { model: optionalName(body, "model")! } : {}),
        ...(optionalName(body, "effort") ? { effort: optionalName(body, "effort")! } : {}),
        itemKeys: authorizedKeys,
        ...(repositoryIds ? { repositoryIds } : {}),
        force: body.force === true,
        saveAsDefault: body.saveAsDefault === true,
      }, true);
      for (const itemId of dispatchStore.listDispatchItemIds(dispatch.id)) {
        store.appendSystemEvent(itemId, "dispatched", {
          dispatchId: dispatch.id,
          nodeName: dispatch.nodeName,
          agentKind: dispatch.agentKind,
          mode: dispatch.mode,
          ...(dispatch.model ? { model: dispatch.model } : {}),
          ...(dispatch.effort ? { effort: dispatch.effort } : {}),
          itemKeys: dispatch.itemKeys,
        });
      }
      if(requestKey) store.database.connection.prepare("INSERT INTO idempotency_keys(key,operation,result_json,created_at) VALUES (?,?,?,?)")
        .run(operation,"parallel_dispatch",JSON.stringify({digest,dispatchId:dispatch.id}),new Date().toISOString());
      return dispatch;
    });
    return reply.status(201).send(dispatch);
  });

  app.get("/api/v1/products/:productId/merge-deliveries",async (request,reply)=>{
    const {productId}=request.params as {productId:string};
    requireProductPermission(request,productId,"view");
    const accountId=requireAccountId(request);
    const {sessionId}=request.query as {sessionId?:string};
    if(sessionId!==undefined && (typeof sessionId!=="string" || !sessionId || sessionId.length>200))throw invalidInput("Invalid session ID.");
    // Projections are already restricted to the account and project. The filter
    // narrows that scope, including standalone deliveries without work items.
    return reply.type("application/json; charset=utf-8").send(merges.serializeList(productId,accountId,sessionId));
  });
  app.get("/api/v1/products/:productId/integration-queue",async request=>{
    const {productId}=request.params as {productId:string};requireProductPermission(request,productId,"view");
    const q=request.query as {stage?:string;beforeSequence?:string};
    if(q.stage&&!['all','merge','release','review','reviewed','history'].includes(q.stage))throw invalidInput("Invalid queue stage.");
    const before=q.beforeSequence===undefined?undefined:Number(q.beforeSequence);
    if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))throw invalidInput("Invalid queue cursor.");
    return merges.queue(productId,requireAccountId(request),q.stage as 'all'|'merge'|'release'|'review'|'reviewed'|'history'|undefined,before);
  });
  app.get("/api/v1/merge-deliveries/:id/review",async request=>{
    const {id}=request.params as {id:string};requireProductPermission(request,merges.product(id),"view");
    return merges.reviewContext(requireAccountId(request),id);
  });
  app.post("/api/v1/merge-deliveries/:id/review",async request=>{
    const {id}=request.params as {id:string},body=objectBody(request.body),productId=merges.product(id);
    for(const permission of ["view","operate","ai"] as const)requireProductPermission(request,productId,permission);
    return merges.startReview(requireAccountId(request),id,stringField(body,"revision")!,stringField(body,"scopeDigest")!,stringField(body,"requestKey")!,{
      productId,nodeId:stringField(body,"nodeId")!,agentKind:stringField(body,"agentKind")! as AgentKind,mode:stringField(body,"mode")!,
      ...(optionalName(body,"model")?{model:optionalName(body,"model")!}:{}),...(optionalName(body,"effort")?{effort:optionalName(body,"effort")!}:{})});
  });
  app.post("/api/v1/merge-deliveries/:id/review/close",async request=>{
    const {id}=request.params as {id:string},body=objectBody(request.body),productId=merges.product(id);
    requireProductPermission(request,productId,"view");requireProductPermission(request,productId,"operate");
    return merges.closeReview(requireAccountId(request),id,stringField(body,"scopeDigest")!,stringField(body,"caseId")!,stringField(body,"note")!);
  });
  app.post("/api/v1/products/:productId/integration-preview",async request=>{
    const {productId}=request.params as {productId:string};requireProductPermission(request,productId,"view");requireProductPermission(request,productId,"operate");requireProductPermission(request,productId,"ai");
    const body=objectBody(request.body);
    if(!Array.isArray(body.selection))throw invalidInput("Select deliveries.");
    return merges.publicationPreview(requireAccountId(request),productId,body.selection.map(value=>{const row=objectBody(value);return {id:stringField(row,"id")!,revision:stringField(row,"revision")!};}));
  });
  app.post("/api/v1/merge-deliveries/:id/decision",async request=>{
    const {id}=request.params as {id:string},body=objectBody(request.body);
    requireProductPermission(request,merges.product(id),"operate");
    requireProductPermission(request,merges.product(id),"ai");
    const decision=stringField(body,"decision")!;
    if(decision!=="confirm" && decision!=="withdraw") throw invalidInput("Invalid delivery decision.");
    return merges.decide(requireAccountId(request),id,stringField(body,"revision")!,decision);
  });
  app.get("/api/v1/conversation-integrations/:id/review", async (request, reply) => {
    const { id } = request.params as { id: string };
    reply.header("Cache-Control", "private, no-store");
    return merges.conversationReview(requireAccountId(request), id);
  });
  app.post("/api/v1/conversation-integrations/:id/review", async request => {
    const { id } = request.params as { id: string };
    const body = objectBody(request.body);
    return merges.confirmConversationReview(requireAccountId(request), id, stringField(body, "reviewDigest")!, true);
  });
  app.get("/api/v1/merge-batches/:id/reconciliation",async request=>{
    const {id}=request.params as {id:string};
    requireProductPermission(request,merges.batchProduct(id),"view");
    const accountId = requireAccountId(request);
    return mergeContinuations.decorate(accountId, merges.preview(accountId,id));
  });
  app.post("/api/v1/merge-batches/:id/reconciliation/:requestId/review",async request=>{
    const {id,requestId}=request.params as {id:string;requestId:string},body=objectBody(request.body);
    requireProductPermission(request,merges.batchProduct(id),"operate");requireProductPermission(request,merges.batchProduct(id),"ai");
    return merges.reviewReconciliation(requireAccountId(request),id,requestId,stringField(body,"snapshot")!);
  });
  app.post("/api/v1/merge-batches/:id/reconciliation/:requestId/decision",async request=>{
    const {id,requestId}=request.params as {id:string;requestId:string},body=objectBody(request.body);
    requireProductPermission(request,merges.batchProduct(id),"operate");requireProductPermission(request,merges.batchProduct(id),"ai");
    const decision=stringField(body,"decision")!;
    if(decision!=="approved"&&decision!=="rejected")throw invalidInput("Invalid recovery decision.");
    if(body.noExecutionRemaining!==true&&body.reviewConfirmed!==true)throw invalidInput("请先审阅并确认这份决定。");
    const accountId=requireAccountId(request);
    const preview=merges.decideReconciliation(accountId,id,requestId,stringField(body,"snapshot")!,decision,true,stringField(body,"publicationScopeDigest",false));
    if(body.continueInSession===true&&decision==="approved"){
      const continuation = mergeContinuations.send(accountId, preview, requestId,
        error => request.log.warn({ err: error, batchId: id, requestId }, "Unable to continue merge conversation"));
      return { ...mergeContinuations.decorate(accountId, preview), continuation: {
        ...continuation, queued: ["queued", "delivering", "delivery_unknown", "delivered"].includes(continuation.state),
      } };
    }
    return preview;
  });
  app.get("/api/v1/integration-defaults", async request => {
    return dispatchStore.getDispatchDefaults(requireAccountId(request), "integration");
  });
  app.post("/api/v1/products/:productId/merge-batches",async request=>{
    const {productId}=request.params as {productId:string},body=objectBody(request.body);
    requireProductPermission(request,productId,"operate");requireProductPermission(request,productId,"ai");
    if(!Array.isArray(body.selection) || typeof body.publish!=="boolean") throw invalidInput("Select a batch and its publication scope.");
    if(body.historicalGapsAcknowledged!==undefined && typeof body.historicalGapsAcknowledged!=="boolean")throw invalidInput("historicalGapsAcknowledged must be boolean.");
    if(body.saveAsDefault!==undefined && typeof body.saveAsDefault!=="boolean") throw invalidInput("saveAsDefault must be boolean.");
    if(body.integrationProtocol!==undefined&&body.integrationProtocol!==1)throw invalidInput("Unsupported integration protocol.");
    const operation=body.operation;
    if(operation!==undefined&&!["merge_only","merge_and_publish","publish_only"].includes(String(operation)))throw invalidInput("Invalid integration action.");
    const selection=body.selection.map(value=>{const row=objectBody(value);return {id:stringField(row,"id")!,revision:stringField(row,"revision")!};});
    return merges.start(requireAccountId(request),stringField(body,"requestKey")!,selection,{
      productId,nodeId:stringField(body,"nodeId")!,agentKind:stringField(body,"agentKind")! as AgentKind,mode:stringField(body,"mode")!,
      ...(optionalName(body,"model")?{model:optionalName(body,"model")!}:{}),...(optionalName(body,"effort")?{effort:optionalName(body,"effort")!}:{})
    },body.publish,body.integrationProtocol===1?1:undefined,body.saveAsDefault===true,operation as import("@missiongo/contracts").IntegrationActionMode|undefined,stringField(body,"scopeDigest",false),body.historicalGapsAcknowledged===true);
  });

  app.post("/api/v1/project-conversations", async (request, reply) => {
    const body = objectBody(request.body);
    const productId = stringField(body,"productId")!;
    requireProductPermission(request,productId,"operate");
    requireProductPermission(request,productId,"ai");
    const dispatch = freeSessionStore.prepare(requireAccountId(request), stringField(body,"requestKey")!, {
      productId, nodeId:stringField(body,"nodeId")!, agentKind:stringField(body,"agentKind")! as AgentKind,
      mode:stringField(body,"mode")!,
      saveAsDefault: body.saveAsDefault === true,
      ...(optionalName(body,"model") ? {model:optionalName(body,"model")!} : {}),
      ...(optionalName(body,"effort") ? {effort:optionalName(body,"effort")!} : {}),
    }, stringField(body,"text",false) ?? "", body.attachmentCount === undefined ? 0 : Number(body.attachmentCount));
    return reply.status(201).send(dispatch);
  });

  app.get("/api/v1/items/:itemKey/dispatches", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    const key = requireItemPermission(request, itemKey);
    return {
      dispatches: dispatchStore.listDispatchesForItem(requireAccountId(request), key),
      current: dispatchStore.listCurrentDispatches(requireAccountId(request), key)[0],
    };
  });

  const authorizedDispatch = (request: FastifyRequest, dispatchId: string, operate = false) => {
    const account = requireAccount(request);
    const dispatch = dispatchStore.getDispatch(account.id, dispatchId);
    if (dispatch.productId) {
      requireProductPermission(request, dispatch.productId, operate ? "operate" : "view");
      if (operate) requireProductPermission(request, dispatch.productId, "ai");
    }
    if (operate) assertDispatchExecution(store.database,dispatchId);
    for (const itemKey of new Set(consoleSessions.members(account.id, dispatchId).flatMap((row) => row.items.map((item) => item.key)))) {
      const key = requireItemPermission(request, itemKey, operate ? "operate" : "view");
      if (operate && !accountStore.allows(account, store.getWorkItem(key).productId, "ai")) {
        throw new MissionGoError("ai_not_permitted", `This account may not control the AI dispatch for ${key}.`, 403);
      }
    }
    return dispatch;
  };

  const loadAuthorizedAgentSession = (
    request: FastifyRequest,
    sessionId: string,
    operate = false,
    requireAi = operate,
    members?: AgentSessionListItem[],
    includeMessages = true,
  ) => {
    const account = requireAccount(request);
    const session = agentSessionStore.getForAccount(account.id, sessionId, includeMessages);
    if (operate && session.dispatchId) assertDispatchExecution(store.database,session.dispatchId);
    if (operate && session.managedExecution) throw conflict("managed_session_control", "Use the scoped coordinator control for this managed session.");
    if (!session.dispatchId) throw notFound("Dispatch");
    const dispatch = dispatchStore.getDispatch(account.id, session.dispatchId);
    const productIds: string[] = [];
    if (dispatch.productId) {
      requireProductPermission(request,dispatch.productId,operate ? "operate" : "view");
      if (requireAi) requireProductPermission(request,dispatch.productId,"ai");
      productIds.push(dispatch.productId);
    }
    // AND-383: one members() scan feeds both the permission loop and the
    // message merge; withMessages used to repeat the full groups() pass.
    const group = members ?? consoleSessions.members(account.id, sessionId);
    for (const itemKey of new Set(group.flatMap((row) => row.items.map((item) => item.key)))) {
      const key = requireItemPermission(request, itemKey, operate ? "operate" : "view");
      const productId = store.getWorkItem(key).productId;
      productIds.push(productId);
      if (requireAi && !accountStore.allows(account, productId, "ai")) {
        throw new MissionGoError("ai_not_permitted", `This account may not reply to the AI session for ${key}.`, 403);
      }
    }
    return { account, session: consoleSessions.withMessages(account.id, sessionId, session, group, includeMessages), dispatch, productIds };
  };

  const authorizedAgentSession = (request: FastifyRequest, sessionId: string, reply = false) =>
    loadAuthorizedAgentSession(request, sessionId, reply).session;

  const agentSessionResponse = ({ account, session, dispatch, productIds }:
    ReturnType<typeof loadAuthorizedAgentSession>) => {
    const replyBlockedReason = agentSessionReplyBlockedReason({
      hasSession: true,
      replyable: session.replyable,
      starting: Boolean(session.productId && ["queued", "delivered"].includes(dispatch.status)),
      ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
      ...(session.archivedSource ? { archivedSource: session.archivedSource } : {}),
      nodeRevoked: Boolean(dispatchStore.getNode(account.id, dispatch.nodeId).revokedAt),
      canOperate: productIds.every((productId) => accountStore.allows(account, productId, "operate")),
      canUseAi: productIds.every((productId) => accountStore.allows(account, productId, "ai")),
    });
    return {
      ...agentApprovalStore.withAttention(session),
      canReply: !session.managedExecution && replyBlockedReason === undefined,
      canResolveDelivery: !session.managedExecution && productIds.every((productId) =>
        accountStore.allows(account, productId, "operate") && accountStore.allows(account, productId, "ai")),
      canAttach: !session.managedExecution && replyBlockedReason === undefined && agentSessionStore.supportsAttachments(session.id),
      ...(replyBlockedReason ? { replyBlockedReason } : {}),
    };
  };

  const loadExternalSession = (
    request: FastifyRequest,
    sessionId: string,
    operate = false,
    useAi = false,
    members?: AgentSessionListItem[],
    includeMessages = true,
  ) => {
    if (operate) assertExternalExecution(store.database,sessionId);
    const account = requireAccount(request);
    // AND-383: reuse the permission scan's group for the merge, mirroring the
    // native detail path's single members() pass.
    const group = members ?? consoleSessions.members(account.id, sessionId);
    const keys = [...new Set(group.flatMap((row) => row.items.map((item) => item.key)))];
    const items = keys.map((key) => store.getWorkItem(key));
    const products = [...new Set(group.flatMap(sessionProducts))];
    products.forEach(id=>requireProductPermission(request,id,operate ? "operate" : "view"));
    for (const key of keys) {
      requireItemPermission(request, key, operate ? "operate" : "view");
    }
    if (useAi) products.forEach(id=>requireProductPermission(request,id,"ai"));
    const session = consoleSessions.withMessages(account.id, sessionId, externalSessionStore.getForAccount(account.id, sessionId, includeMessages), group, includeMessages);
    const canOperate = products.every(id => accountStore.allows(account, id, "operate"));
    const canUseAi = products.every(id => accountStore.allows(account, id, "ai"));
    const reason = session.nativeConnection ? agentSessionReplyBlockedReason({ hasSession: true, replyable: Boolean(session.productId) || items.some((item) => item.status !== "done"),
      ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}), nodeRevoked: false, canOperate, canUseAi })
      ?? (session.replyable ? undefined : "external_native_unavailable" as const) : "external_progress_only" as const;
    return { ...session, canReply: session.replyable && !reason, canAttach: session.replyable && !reason && externalNativeStore.supportsAttachments(account.id, sessionId), canResolveDelivery: Boolean(session.nativeConnection) && canOperate && canUseAi,
      ...(reason ? { replyBlockedReason: reason } : {}) };
  };

  const performanceScope = (request: FastifyRequest, sessionId: string) => {
    if(externalSessionStore.has(sessionId)) loadExternalSession(request,sessionId,false,false,undefined,false);
    else loadAuthorizedAgentSession(request,sessionId,false,false,undefined,false);
    const members=consoleSessions.members(requireAccountId(request),sessionId);
    return {account:requireAccountId(request),products:[...new Set(members.flatMap(sessionProducts))],agent:members[0]?.agentKind??"unknown",kind:"existing_send"};
  };
  const notePerformanceSend=(request:FastifyRequest,sessionId:string,command:{id:string;createdAt:string},kind="existing_send")=>{
    if(!performanceMetrics.status().enabled)return;
    try {performanceSends.accept({...performanceScope(request,sessionId),kind},sessionId,command.id,command.createdAt);} catch { /* Observability cannot change a committed business result. */ }
  };
  const performanceLimits = new Map<string,{at:number;n:number}>();
  const checkPerformanceBatch = (body:Record<string,unknown>,key:string) => {
    const now=Date.now();
    // Bound the limiter too; do not retain arbitrary request IDs.
    for(const [id,v]of performanceLimits)if(now-v.at>=60000)performanceLimits.delete(id);
    const prior=performanceLimits.get(key) ?? {at:now,n:0};
    if(performanceLimits.size>=10000&&!performanceLimits.has(key) || ++prior.n>120) throw new MissionGoError("performance_rate_limited","Performance ingestion is busy.",429);
    performanceLimits.set(key,prior);
    if(!Array.isArray(body.events)||body.events.length>32||!body.events.every(validPerformanceEvent)||Buffer.byteLength(JSON.stringify(body))>32768)throw invalidInput("Invalid performance batch.");
    return body.events;
  };
  app.post("/api/v1/console/performance",{bodyLimit:32768},async(request,reply)=>{
    const body=objectBody(request.body);const account=requireAccountId(request);
    const scope=typeof body.sessionId==="string"?performanceScope(request,body.sessionId):{account,products:typeof body.productId==="string"?[body.productId]:[],agent:typeof body.agentKind==="string"?body.agentKind:"unknown",kind:body.sendKind==="new_send"?"new_send":"refresh"};
    if(typeof body.sessionId!=="string") {
      if(body.list===true){
        if(body.sessionId!==undefined||body.productId!==undefined||!Array.isArray(body.events)||!body.events.every((e:any)=>e.list?.dataset==="account_feed"))throw invalidInput("Invalid account list observation.");
      }else{
        if(typeof body.productId!=="string")throw invalidInput("A session or product is required.");
        requireProductPermission(request,body.productId,"view");
      }
    }
    const events=checkPerformanceBatch(body,`web:${account}`);
    // Version comes from this deployed Web/Server pair, not free text supplied by the browser.
    let queued=0;for(const e of events){
      if(e.stage.startsWith("list_")){
        if(!e.list||typeof body.sessionId==="string"||e.stage==="list_server"||
          (e.list.dataset==="account_feed"?body.list!==true:typeof body.productId!=="string")||
          (e.stage==="list_visit"||e.stage==="list_visit_end")&&(!e.list.visitId||e.list.dataset!=="account_feed"))continue;
        queued+=Number(performanceMetrics.record({...e,scope:{...scope,kind:"refresh"},source:"web",version:typeof body.version==="string"&&/^[a-f0-9]{40}$/.test(body.version)?body.version:"unknown"}));continue;
      }
      if(body.list===true||e.list)continue;
      if(["send_started","http_attempt","prepare","upload","submit","start","reply_visible","background_wait","cache_visible","fresh_visible","detail_cache_visible","detail_fresh_visible","missing"].includes(e.stage))
      queued+=Number(performanceMetrics.record({...e,scope:{...scope,kind:e.stage.includes("cache_visible")||e.stage.includes("fresh_visible")?"refresh":scope.kind},source:"web",version:typeof body.version==="string"&&/^[a-f0-9]{40}$/.test(body.version)?body.version:"unknown"}));
     }
    return reply.code(202).send({protocol:1,queued,rejected:events.length-queued});
  });
  app.get("/api/v1/console/performance",async(request,reply)=>{
    const account=requireAccount(request),q=request.query as {from?:string;to?:string;productId?:string};
    const to=q.to?Number(q.to):Math.floor(Date.now()/300000)*300000,from=q.from?Number(q.from):to-86400000;
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||to<=from||to-from>7*86400000||from<Date.now()-7*86400000||to>Date.now()+60000)throw invalidInput("Use a valid performance window within seven days.");
    if(q.productId)requireProductPermission(request,q.productId,"view");
    reply.header("cache-control","private, no-store");
    const result=await performanceMetrics.report(account.id,products=>{
      const current=requireAccount(request);
      return (!q.productId||products.includes(q.productId))&&products.every(id=>accountStore.allows(current,id,"view"));
    },from,to);
    requireAccount(request); // Even an empty/private report must recheck disablement after asynchronous storage work.
    return result;
  });
  app.post("/api/v1/node/agent-sessions/:sessionId/performance",{bodyLimit:32768},async(request,reply)=>{
    const node=requireNode(request),{sessionId}=request.params as {sessionId:string};
    const body=objectBody(request.body);
    const external=externalSessionStore.has(sessionId);
    const row=external ? store.database.connection.prepare("SELECT native_node_id AS node_id,account_id,native_generation FROM external_agent_sessions WHERE id=?").get(sessionId) as {node_id:string;account_id:string;native_generation:number}|undefined
      : store.database.connection.prepare("SELECT s.node_id,d.account_id FROM agent_sessions s JOIN dispatches d ON d.id=s.dispatch_id WHERE s.id=?").get(sessionId) as {node_id:string;account_id:string;native_generation?:number}|undefined;
    if(!row||row.node_id!==node.nodeId||row.account_id!==node.accountId||(external&&row.native_generation!==body.generation))throw notFound("Performance binding");
    const group=consoleSessions.members(node.accountId,sessionId),products=[...new Set(group.flatMap(sessionProducts))];
    products.forEach(id=>requireNodeAccountPermission(node.accountId,id,false));
    const commandId=stringField(body,"commandId")!;
    const command=external?externalNativeStore.commandById(sessionId,commandId):agentSessionStore.commandById(sessionId,commandId);
    if(!command||command.kind!=="message")throw notFound("Performance command");
    const events=checkPerformanceBatch(body,`node:${node.nodeId}`);
    if(typeof body.turnId==="string"&&/^[a-zA-Z0-9._:-]{1,160}$/.test(body.turnId))performanceSends.bind(sessionId,commandId,body.turnId);
    if(events.some(e=>e.stage==="missing"))performanceSends.missing(sessionId,commandId);
    let queued=0;for(const e of events)if(["node_received","native_delivery","agent_first_output","missing"].includes(e.stage))queued+=Number(performanceMetrics.record({...e,operation:commandId,scope:{account:node.accountId,products,agent:group[0]?.agentKind??"unknown",kind:performanceSends.kind(sessionId,commandId)??"existing_send"},source:body.platform==="macos"?"macos":body.platform==="windows"?"windows":"linux",version:typeof body.version==="string"?body.version:"unknown"}));
    return reply.code(202).send({protocol:1,queued,rejected:events.length-queued});
  });
  const performanceRequests=new WeakMap<object,number>();
  const listRequestRows=new WeakMap<object,number>();
  app.addHook("onSend",async(request,reply,payload)=>{
    if(request.method!=="GET"||request.routeOptions.url!=="/api/v1/agent-sessions"||!performanceMetrics.status().enabled)return payload;
    const at=performanceRequests.get(request);if(at===undefined)return payload;
    try{
      const productId=(request.query as {productId?:string}).productId?.trim();
      if(productId)requireProductPermission(request,productId,"view");
      const raw=request.headers["x-missiongo-list-observation"];
      let list:ListObservation={protocol:1,device:"unknown",scenario:"unknown",dataset:productId?"project_view":"account_feed"};
      if(typeof raw==="string"&&raw.length<=1024){
        try{const value=JSON.parse(raw);if(validListObservation(value))list={protocol:1,device:value.device,scenario:value.scenario,dataset:list.dataset,...(value.visitId?{visitId:value.visitId}:{})};}catch{/* Unknown client observation, never fail the list. */}
      }
      const rows=listRequestRows.get(request);
      const bytes=typeof payload==="string"?Buffer.byteLength(payload):undefined;
      if(rows!==undefined&&rows<=1000000)list.rows=rows;
      if(bytes!==undefined&&bytes<=67108864)list.responseBytes=bytes;
      performanceMetrics.record({id:`list-${randomUUID()}`,stage:"list_server",result:reply.statusCode<400?"success":"rejected",durationMs:performance.now()-at,list,source:"server",version:options.release??"unknown",scope:{account:requireAccountId(request),products:productId?[productId]:[],kind:"refresh"}});
    }catch{/* Observability does not affect authorization or a business response. */}
    return payload;
  });
  app.addHook("onRequest",async request=>{
    if(["/api/v1/agent-sessions/:sessionId/commands","/api/v1/project-conversations","/api/v1/project-conversations/:dispatchId/start","/api/v1/agent-sessions/:sessionId","/api/v1/agent-sessions"].includes(request.routeOptions.url??""))performanceRequests.set(request,performance.now());
  });
  app.addHook("onResponse",async(request,reply)=>{
    const at=performanceRequests.get(request);if(at===undefined||!performanceMetrics.status().enabled)return;
    try{
      const route=request.routeOptions.url,params=request.params as {sessionId?:string;dispatchId?:string};
      const body=request.body as {productId?:string}|undefined;
      let scope:{account:string;products:readonly string[];agent?:string;kind?:string};
      if(params.sessionId)scope={...performanceScope(request,params.sessionId),...(request.method==="GET"?{kind:"refresh"}:{})};
      else if(params.dispatchId){const dispatch=authorizedDispatch(request,params.dispatchId);scope={account:requireAccountId(request),products:dispatch.productId?[dispatch.productId]:[],kind:"new_send"};}
      else {const account=requireAccountId(request);if(body?.productId)requireProductPermission(request,body.productId,"view");scope={account,products:body?.productId?[body.productId]:[],kind:request.method==="GET"?"refresh":"new_send"};}
      const stage=route==="/api/v1/agent-sessions"?"list_read":request.method==="GET"?"detail_read":route==="/api/v1/project-conversations"?"prepare":params.dispatchId?"start":"submit";
      performanceMetrics.record({id:`http-${randomUUID()}`,scope,source:"server",version:options.release??"unknown",stage,result:reply.statusCode<400?"success":"rejected",durationMs:performance.now()-at});
    }catch{/* A failed/unauthorized measurement cannot fail a completed response. */}
  });
  // Additive observation metadata only. It never replaces a business field or changes a command.
  app.addHook("onSend",async(request,_reply,payload)=>{
    if(_reply.statusCode>=400||request.method!=="GET"||request.routeOptions.url!=="/api/v1/agent-sessions/:sessionId"||typeof payload!=="string")return payload;
    const turns=performanceSends.view((request.params as {sessionId:string}).sessionId);
    if(!turns.length)return payload;
    try{return JSON.stringify({...JSON.parse(payload),performanceTurns:turns});}catch{return payload;}
  });

  const artifactSession = (request: FastifyRequest, sessionId: string, operate = false) => {
    const session = externalSessionStore.has(sessionId) ? loadExternalSession(request, sessionId, operate)
      : loadAuthorizedAgentSession(request, sessionId, operate, false).session;
    const cached = agentHistory.cachedMessages(requireAccountId(request), sessionId);
    return { ...session, messages: [...cached, ...session.messages] };
  };
  const historyPage = (request: FastifyRequest, sessionId: string, cursor: string, requestSource: boolean) => {
    const accountId = requireAccountId(request);
    const members = consoleSessions.members(accountId,sessionId);
    if (externalSessionStore.has(sessionId)) loadExternalSession(request,sessionId,false,false,members,false);
    else loadAuthorizedAgentSession(request,sessionId,false,false,members,false);
    if (cursor.startsWith("stored:")) {
      const page = storedMessages.page(sessionId,members,cursor);
      const source = agentHistory.continuation(accountId,sessionId);
      return { status: "ready" as const, messages: page.messages, ...source,
        ...(page.nextCursor ? {nextCursor:page.nextCursor} : {}) };
    }
    return requestSource ? agentHistory.request(accountId, sessionId, cursor) : agentHistory.get(accountId, sessionId, cursor);
  };
  app.get("/api/v1/agent-sessions/:sessionId/progress-reports",async(request,reply)=>{
    const {sessionId}=request.params as {sessionId:string};
    const accountId=requireAccountId(request),members=consoleSessions.members(accountId,sessionId);
    if(externalSessionStore.has(sessionId))loadExternalSession(request,sessionId,false,false,members,false);
    else loadAuthorizedAgentSession(request,sessionId,false,false,members,false);
    reply.header("cache-control","private, no-store");
    return storedMessages.reports(sessionId,members,stringField(request.query as Record<string,unknown>,"cursor",false));
  });
  app.post("/api/v1/agent-sessions/:sessionId/history", async request => {
    const { sessionId } = request.params as { sessionId: string };
    return historyPage(request, sessionId, stringField(objectBody(request.body), "cursor")!, true);
  });
  app.get("/api/v1/agent-sessions/:sessionId/history", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const cursor = stringField(request.query as Record<string, unknown>, "cursor")!;
    reply.header("cache-control", "private, no-store");
    return historyPage(request, sessionId, cursor, false);
  });
  app.post("/api/v1/agent-sessions/:sessionId/artifacts", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    const snapshot = artifactSession(request, sessionId);
    const body = objectBody(request.body);
    const messageId = stringField(body, "messageId")!;
    const href = stringField(body, "href")!;
    const message = snapshot.messages.find((entry) => entry.id === messageId && ["agent", "plan"].includes(entry.role));
    if (!message?.sourceId || !localArtifactLinks(message.text).includes(href)) throw notFound("Agent artifact reference");
    const accountId = requireAccountId(request);
    const members=consoleSessions.members(accountId,sessionId);
    const existing=agentArtifacts.find(accountId,members.map(member=>member.id),message.sourceId,href);
    const existingBinding=existing && agentArtifacts.binding(accountId,existing.binding_session_id ?? existing.session_id);
    if (existing?.status === "ready" || existing?.status === "pending" && existingBinding
      && existing.node_id===existingBinding.node_id && existing.session_ref===existingBinding.session_ref)
      return agentArtifacts.get(accountId,existing.session_id,existing.id);
    artifactSession(request, sessionId, true);
    const binding = consoleSessions.members(accountId, sessionId)
      .map((member) => agentArtifacts.binding(accountId, member.id)).find(Boolean);
    return existing ? agentArtifacts.request(accountId,existing.session_id,existing.source_id,href,
      agentArtifacts.binding(accountId,existing.binding_session_id ?? existing.session_id))
      : agentArtifacts.request(accountId, sessionId, message.sourceId, href, binding);
  });
  const artifactOwner = (request: FastifyRequest,sessionId: string,artifactId: string) => {
    const accountId=requireAccountId(request),members=consoleSessions.members(accountId,sessionId);
    if (externalSessionStore.has(sessionId)) loadExternalSession(request,sessionId,false,false,members,false);
    else loadAuthorizedAgentSession(request,sessionId,false,false,members,false);
    return agentArtifacts.ownerSession(accountId,members.map(member=>member.id),artifactId);
  };
  app.get("/api/v1/agent-sessions/:sessionId/artifacts/:artifactId", async (request, reply) => {
    const { sessionId, artifactId } = request.params as { sessionId: string; artifactId: string };
    const owner=artifactOwner(request,sessionId,artifactId);
    reply.header("cache-control", "private, no-store");
    return agentArtifacts.get(requireAccountId(request), owner, artifactId);
  });
  app.get("/api/v1/agent-sessions/:sessionId/artifacts/:artifactId/preview", async (request, reply) => {
    const { sessionId, artifactId } = request.params as { sessionId: string; artifactId: string };
    const owner=artifactOwner(request,sessionId,artifactId);
    if (agentArtifacts.get(requireAccountId(request), owner, artifactId).status !== "ready") throw notFound("Saved agent artifact");
    return reply.type("text/html").header("cache-control", "private, no-store")
      .header("content-security-policy", ARTIFACT_PREVIEW_POLICY).header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer").header("x-frame-options", "SAMEORIGIN").send(ARTIFACT_PREVIEW_SHELL);
  });
  // Return inert JSON, never active HTML from the authenticated application origin.
  app.get("/api/v1/agent-sessions/:sessionId/artifacts/:artifactId/bundle", async (request, reply) => {
    const { sessionId, artifactId } = request.params as { sessionId: string; artifactId: string };
    const owner=artifactOwner(request,sessionId,artifactId);
    reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
    return agentArtifacts.bundle(requireAccountId(request), owner, artifactId);
  });
  app.get("/api/v1/agent-artifact-preloads", async (request,reply) => {
    const ids=stringField(request.query as Record<string,unknown>,"sessions")!.split(",");
    if (!ids.length || ids.length>8 || ids.some(id=>!id || id.length>200)) throw invalidInput("Invalid preload session range.");
    const accountId=requireAccountId(request);
    const images=[];
    for (const sessionId of new Set(ids)) {
      const members=consoleSessions.members(accountId,sessionId);
      if (externalSessionStore.has(sessionId)) loadExternalSession(request,sessionId,false,false,members,false);
      else loadAuthorizedAgentSession(request,sessionId,false,false,members,false);
      if (members.every(member=>Boolean(member.archivedAt))) continue;
      images.push(...(await agentArtifacts.readyImages(accountId,members.map(member=>member.id))).map(image=>({...image,sessionId})));
    }
    reply.header("cache-control","private, no-store");
    return {images:images.slice(0,12)};
  });
  const authorizeArtifactNode = (accountId: string, sessionId: string,operate=false) => {
    const members = consoleSessions.members(accountId, sessionId);
    if (operate) {
      if (externalSessionStore.has(sessionId)) assertExternalExecution(store.database,sessionId);
      else {
        const dispatchId=members.find(member=>member.id===sessionId)?.dispatchId;
        if (!dispatchId) throw notFound("Agent session binding");
        assertDispatchExecution(store.database,dispatchId);
      }
    }
    for (const productId of new Set(members.flatMap(sessionProducts))) requireNodeAccountPermission(accountId, productId, operate);
    for (const key of new Set(members.flatMap((member) => member.items.map((item) => item.key)))) {
      requireNodeAccountPermission(accountId, store.getWorkItem(key).productId, operate);
    }
  };
  const prepareSnapshotImages = (accountId:string,sessionId:string,messages:readonly {sourceId:string;role:string;text:string;phase?:string | null}[]) => {
    // Status-only heartbeats and ordinary text require no collection/identity queries.
    if (!messages.slice(-50).some(message=>["agent","plan"].includes(message.role) && message.phase!=="execution" && localArtifactImageLinks(message.text).length)) return;
    const members=consoleSessions.members(accountId,sessionId);
    if (members.every(member=>Boolean(member.archivedAt)) || members.some(member=>member.managedExecution)) return;
    try { authorizeArtifactNode(accountId,sessionId,true); } catch { return; }
    agentArtifacts.prepare(accountId,sessionId,messages,members.map(member=>member.id));
  };
  app.get("/api/v1/node/agent-history", async request => {
    const node = requireNode(request);
    return { jobs: agentHistory.jobs(node.accountId, node.nodeId).filter(job => {
      try { authorizeArtifactNode(node.accountId, job.sessionId); return true; }
      catch { agentHistory.reject(job.id); return false; }
    }) };
  });
  app.post("/api/v1/node/agent-history/:pageId", { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const node = requireNode(request);
    const { pageId } = request.params as { pageId: string };
    const job = agentHistory.authorizeJob(node.accountId, node.nodeId, pageId);
    authorizeArtifactNode(node.accountId, job.session_id);
    agentHistory.complete(node.accountId, node.nodeId, pageId, request.body);
    return reply.status(204).send();
  });
  app.get("/api/v1/node/agent-artifacts", async (request) => {
    const node = requireNode(request);
    return { jobs: agentArtifacts.jobs(node.accountId, node.nodeId).filter((job) => {
      try { authorizeArtifactNode(node.accountId, job.sessionId,true); return true; } catch { agentArtifacts.rejectJob(job.id); return false; }
    }) };
  });
  app.post("/api/v1/node/agent-artifacts/:artifactId", { bodyLimit: 46 * 1024 * 1024 }, async (request, reply) => {
    const node = requireNode(request);
    const { artifactId } = request.params as { artifactId: string };
    const job = agentArtifacts.authorizeJob(node.accountId, node.nodeId, artifactId);
    authorizeArtifactNode(node.accountId, job.session_id,true);
    await agentArtifacts.complete(node.accountId, node.nodeId, artifactId, request.body);
    return reply.status(204).send();
  });

  app.put("/api/v1/agent-sessions/:sessionId/native-connection", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    loadExternalSession(request, sessionId, true, true);
    externalNativeStore.connect(requireAccountId(request), sessionId, stringField(objectBody(request.body), "nodeId")!);
    return loadExternalSession(request, sessionId);
  });
  app.delete("/api/v1/agent-sessions/:sessionId/native-connection", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    loadExternalSession(request, sessionId, true, true);
    externalNativeStore.disconnect(requireAccountId(request), sessionId);
    return loadExternalSession(request, sessionId);
  });

  const planApprovalEvidence = (sessionId: string, members: readonly AgentSessionListItem[], proposal: ReturnType<typeof planApprovals.registered>) => ({
    messages: storedMessages.context(sessionId,members,proposal?.nativeSourceId,proposal?.documentId ? fixedPlanNeutralReplies : undefined),
    planHasLaterAttachments: Boolean(proposal?.documentId && !proposal.approved && proposal.requestedAt
      && storedMessages.hasAttachmentsAfter(members,proposal.requestedAt)),
  });

  const planApprovalContext = (request: FastifyRequest, sessionId: string, operate = false) => {
    const accountId = requireAccountId(request);
    const members = consoleSessions.members(accountId, sessionId);
    let unavailableReason: PlanApprovalBlockReason | undefined = members.some((row) => row.command && ["queued", "delivering", "delivery_unknown"].includes(row.command.status)) ? "reply_pending" : undefined;
    const attention = planApprovals.withAttention(agentApprovalStore.withAttention(consoleSessions.getSummary(accountId, sessionId, members))).attention;
    if (externalSessionStore.has(sessionId)) {
      const loaded = loadExternalSession(request, sessionId, operate, operate, members, false);
      const account = requireAccount(request);
      let canApprovePlan = members.every(row => row.items.every(item => accountStore.allows(account,item.productId,"operate") && accountStore.allows(account,item.productId,"ai")));
      try {
        assertExternalExecution(store.database,sessionId);
        for (const row of members) for (const linked of row.items) assertBuilderExecution(store.database,store.getWorkItem(linked.key).id,account.id);
      } catch { canApprovePlan = false; }
      if (operate && !canApprovePlan) throw new MissionGoError("ai_not_permitted", "This account may not approve this implementation plan.", 403);
      const registered = planApprovals.registered(loaded);
      const session = { ...loaded, ...planApprovalEvidence(sessionId,members,registered), attention, canApprovePlan };
      if (!unavailableReason && session.nativeConnection?.state !== "connected") unavailableReason = "connection_unavailable";
      return { session, unavailableReason, members };
    }
    const loaded = loadAuthorizedAgentSession(request, sessionId, operate, operate, members, false);
    const node = dispatchStore.getNode(loaded.account.id, loaded.dispatch.nodeId);
    let canApprovePlan=loaded.productIds.every(id=>accountStore.allows(loaded.account,id,"operate") && accountStore.allows(loaded.account,id,"ai")) && !node.revokedAt;
    try {
      assertDispatchExecution(store.database,loaded.dispatch.id);
      for(const row of members) for(const item of row.items) assertBuilderExecution(store.database,store.getWorkItem(item.key).id,loaded.account.id);
    } catch {canApprovePlan=false;}
    if (!unavailableReason && (node.revokedAt || nodeConnectionState(node.lastSeenAt) !== "online")) unavailableReason = "connection_unavailable";
    if (operate && !canApprovePlan) throw new MissionGoError("ai_not_permitted","This account may not approve this implementation plan.",403);
    const response={...agentSessionResponse(loaded), recoveryNode: {
      name:node.nickname ?? node.name, online:!node.revokedAt && nodeConnectionState(node.lastSeenAt)==="online"
    }};
    const registered=planApprovals.registered(response);
    return { session: { ...response, ...planApprovalEvidence(sessionId,members,registered), attention, canApprovePlan }, unavailableReason, members };
  };

  const resumeApprovedPlan = (accountId:string,sessionId:string) => {
    if (!store.database.connection.prepare(`SELECT 1 FROM implementation_plan_continuations
      WHERE account_id=? AND session_id=? AND state='waiting' LIMIT 1`).get(accountId,sessionId)) return;
    const external=externalSessionStore.has(sessionId);
    const raw=external ? externalSessionStore.getForAccount(accountId,sessionId) : agentSessionStore.getForAccount(accountId,sessionId);
    let enabled=true;
    try {
      if(external) assertExternalExecution(store.database,sessionId);
      else if(raw.dispatchId) assertDispatchExecution(store.database,raw.dispatchId);
      for(const row of consoleSessions.members(accountId,sessionId)) for(const linked of row.items) {
        const item=store.getWorkItem(linked.key);
        requireNodeAccountPermission(accountId,item.productId,true);
        assertBuilderExecution(store.database,item.id,accountId);
      }
      if(raw.productId) requireNodeAccountPermission(accountId,raw.productId,true);
    } catch { enabled=false; }
    planApprovals.resume({...agentApprovalStore.withAttention(raw),attention:agentApprovalStore.withAttention(consoleSessions.getSummary(accountId,sessionId)).attention,canReply:raw.replyable},enabled,()=>external
      ? externalNativeStore.enqueue(accountId,sessionId,"批准") : agentSessionStore.enqueue(accountId,sessionId,"批准"));
  };

  app.get("/api/v1/agent-sessions/:sessionId/plan-records", async (request,reply) => {
    const {sessionId}=request.params as {sessionId:string};
    const { members } = planApprovalContext(request, sessionId);
    const records=new PlanRecords(store);
    const accountId=requireAccountId(request);
    const identities=records.identities(accountId,members);
    const query=request.query as {before?:string;recordId?:string;view?:string};
    if(query.view!==undefined && query.view!=="overview") throw invalidInput("Invalid plan record view.");
    if(query.view && (query.before || query.recordId)) throw invalidInput("Overview does not accept a history cursor.");
    const integer=(value:string|undefined)=>{
      if(value===undefined) return undefined;
      const parsed=Number(value);
      if(!Number.isSafeInteger(parsed)||parsed<1) throw invalidInput("Invalid plan record cursor.");
      return parsed;
    };
    reply.header("Cache-Control","private, no-store");
    if(query.view==="overview") return records.overview(accountId,identities,key=>requireItemPermission(request,key));
    return records.read(accountId,identities,key=>requireItemPermission(request,key),
      {before:integer(query.before),recordId:integer(query.recordId)});
  });

  app.post("/api/v1/agent-sessions/:sessionId/codex-reconnect", async request => {
    const {sessionId} = request.params as {sessionId:string};
    const {session} = planApprovalContext(request, sessionId, true);
    if (externalSessionStore.has(sessionId)) throw invalidInput("External session.");
    const {dispatch, account} = loadAuthorizedAgentSession(request, sessionId, true, true);
    const node = dispatchStore.getNode(account.id, dispatch.nodeId);
    if (node.revokedAt || nodeConnectionState(node.lastSeenAt)!=="online" || !session.canReply
        || session.archivedAt || session.managedExecution || session.agentKind !== "codex"
        || session.status !== "unavailable" || !["failed","unresponsive","session"].includes(session.turnState?.codexRecovery ?? "")) {
      throw invalidInput("Codex reconnect is unavailable.");
    }
    if (!agentSessionStore.requestReconnect(dispatch.nodeId, session.id)) {
      throw new MissionGoError("reconnect_pending","A reconnect was recently requested.",429);
    }
    return {requested:true};
  });

  // Queue a bounded source observation, never a message or a thread/resume.
  app.post("/api/v1/agent-sessions/:sessionId/connection-check", async request => {
    const {sessionId} = request.params as {sessionId: string};
    const {session} = planApprovalContext(request, sessionId, true);
    if (!session.canReply || session.archivedAt || session.agentKind !== "codex" || session.source === "external") {
      throw invalidInput("This conversation cannot check its reply connection.");
    }
    return {requestedAt: agentSessionStore.requestConnectionCheck(session.id),
      supported: Boolean(session.turnState?.replyReadiness)};
  });

  app.get("/api/v1/agent-sessions/:sessionId", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    const { session: { planHasLaterAttachments, ...session }, unavailableReason, members } = planApprovalContext(request, sessionId);
    const assessment = planApprovals.assess({...session,planHasLaterAttachments}, unavailableReason);
    const accountId = requireAccountId(request);
    const recent=(request.query as {history?:string}).history === "recent";
    const page=recent ? storedMessages.page(sessionId,members) : undefined;
    const reports=recent ? storedMessages.reports(sessionId,members) : undefined;
    const window=page ? {messages:page.messages,history:{...agentHistory.continuation(accountId,sessionId),
      ...(page.nextCursor ? {nextCursor:page.nextCursor} : {})},currentRequests:storedMessages.currentRequests(sessionId,members),progressReports:reports!.progressReports,
      progressHistory:reports!.nextCursor?{nextCursor:reports!.nextCursor}:{}} : undefined;
    const snapshot=recent ? session : consoleSessions.withMessages(accountId,sessionId,
      externalSessionStore.has(sessionId) ? externalSessionStore.getForAccount(accountId,sessionId)
        : agentSessionStore.getForAccount(accountId,sessionId),members);
    const planApprovalState = planApprovals.approvalState(session);
    const implementationPlan = planApprovals.content(session);
    const records=new PlanRecords(store);
    const hasPlanRecords = records.has(accountId, records.identities(accountId, members), key => requireItemPermission(request, key));
    return { ...snapshot, ...session, messages:snapshot.messages,
      ...(snapshot.attachmentMessages?{attachmentMessages:snapshot.attachmentMessages}:{}),
      ...(snapshot.progressReports?{progressReports:snapshot.progressReports}:{}),hasPlanRecords, ...(window ? window : {}), canApprovePlan: assessment.status.code === "ready" && session.canApprovePlan,
      planApprovalStatus: assessment.status, ...(assessment.offer ? { planApproval: assessment.offer } : {}), ...(planApprovalState ? {planApprovalState} : {}),
      ...(implementationPlan ? { implementationPlan } : {}),
      ...(implementationPlan?.documentId ? {documentPlanApproval:documentApprovals.inspect(accountId,sessionId),
        canRecoverPlanApproval:Boolean(session.canApprovePlan && !session.archivedAt)} : {}) };
  });

  // One scoped action: an explicitly clicked, content-bound chat approval. Never a tool permission decision.
  app.post("/api/v1/agent-sessions/:sessionId/plan-approval", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const revision = stringField(objectBody(request.body), "revision")!;
    const command = store.database.transaction(() => {
      const external = externalSessionStore.has(sessionId);
      const { session, unavailableReason } = planApprovalContext(request, sessionId, true);
      return planApprovals.approve({...session,canReply:session.canReply && unavailableReason!=="connection_unavailable"}, revision, unavailableReason === undefined || Boolean(planApprovals.registered(session)), () => external
        ? externalNativeStore.enqueue(requireAccountId(request), sessionId, "批准")
        : agentSessionStore.enqueue(requireAccountId(request), sessionId, "批准"), unavailableReason===undefined);
    });
    return reply.status(201).send(command);
  });

  app.post("/api/v1/agent-sessions/:sessionId/plan-approval/recover", async request => {
    const {sessionId}=request.params as {sessionId:string};
    planApprovalContext(request,sessionId,true);
    const body=objectBody(request.body);
    const documentId=stringField(body,"documentId")!,revision=stringField(body,"revision")!,requestKey=stringField(body,"requestKey")!;
    if(requestKey.length>200 || revision.length>200 || documentId.length>200) throw invalidInput("Invalid recovery binding.");
    return documentApprovals.recover(requireAccountId(request),sessionId,documentId,revision,requestKey);
  });

  app.post("/api/v1/agent-sessions/:sessionId/approvals/:approvalId/decision", async (request) => {
    const { sessionId, approvalId } = request.params as { sessionId: string; approvalId: string };
    const session = authorizedAgentSession(request, sessionId, true);
    if (session.agentKind !== "codex") throw conflict("approval_not_codex", "Only Codex sessions have this approval path.");
    const choice = stringField(objectBody(request.body), "decision");
    if (!choice || choice.length > 80) throw invalidInput("Invalid approval decision.");
    return { approval: agentApprovalStore.decide(sessionId, approvalId, choice) };
  });

  app.post("/api/v1/agent-sessions/:sessionId/approvals/:approvalId/retry", async (request) => {
    const { sessionId, approvalId } = request.params as { sessionId: string; approvalId: string };
    const session = authorizedAgentSession(request, sessionId, true);
    if (session.agentKind !== "codex") throw conflict("approval_not_codex", "Only Codex sessions have this approval path.");
    return { approval: agentApprovalStore.requestRetry(sessionId, approvalId) };
  });

  app.get("/api/v1/agent-sessions", async (request) => {
    const account = requireAccount(request);
    const { productId } = request.query as { productId?: string };
    const selectedProductId = productId?.trim();
    if (selectedProductId) requireProductPermission(request, selectedProductId, "view");
    // One authenticated request, no result survives a role/permission change.
    const permissions = new Map<string,boolean>();
    const allows = (productId:string,capability:"view"|"operate"|"ai") => {
      const key = JSON.stringify([productId,capability]);
      if (!permissions.has(key)) permissions.set(key,accountStore.allows(account,productId,capability));
      return permissions.get(key)!;
    };
    const sessions = listConsoleSessions(account.id)
      .filter((session) => sessionProducts(session).length > 0
        && sessionProducts(session).every((productId) => allows(productId, "view")))
      .filter((session) => !selectedProductId
        || sessionProducts(session).includes(selectedProductId))
      .map((session) => {
        const canOperate = sessionProducts(session).every((productId) => allows(productId, "operate"));
        const canUseAi = sessionProducts(session).every((productId) => allows(productId, "ai"));
        const replyBlockedReason = session.source === "external" && !session.nativeConnection ? "external_progress_only" as const : agentSessionReplyBlockedReason({
          hasSession: Boolean(session.agentSessionId),
          starting: Boolean(session.productId && ["queued", "delivered"].includes(session.dispatchStatus)),
          replyable: session.source === "external" ? Boolean(session.productId) || session.items.some((item) => store.getWorkItem(item.key).status !== "done") : session.replyable,
          ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
          ...(session.archivedSource ? { archivedSource: session.archivedSource } : {}),
          nodeRevoked: session.nodeRevoked,
          canOperate,
          canUseAi,
        }) ?? (session.source === "external" && !session.replyable ? "external_native_unavailable" as const : undefined);
        const approvalSnapshot = session.approval;
        return {
          ...session,
          ...(approvalSnapshot ? { approval: approvalSnapshot } : {}),
          canReply: Boolean(session.agentSessionId) && replyBlockedReason === undefined,
          ...(session.source === "external" ? {
            canRegisterNative: !session.archivedAt && ["codex", "opencode", "claude_code"].includes(session.agentKind) && canOperate && canUseAi,
            canConnectNative: !session.archivedAt && session.refKind === "native" && ["codex", "opencode", "claude_code"].includes(session.agentKind) && canOperate && canUseAi,
            canDisconnectNative: Boolean(session.nativeConnection?.nodeId || session.nativeConnection?.automatic) && canOperate && canUseAi,
          } : {}),
          ...(replyBlockedReason ? { replyBlockedReason } : {}),
          canRetry: !session.archivedAt && !session.nodeRevoked && session.retryable && canOperate && canUseAi,
          canStop: !session.archivedAt && !session.nodeRevoked && session.stoppable && canOperate && canUseAi,
          canArchive: (Boolean(session.agentSessionId)
            || ["launched", "failed", "cancelled"].includes(session.dispatchStatus))
            && canOperate && (session.source === "external" || canUseAi),
        };
      });
    sessions.forEach((session) => {
      if (session.agentSessionId && session.attention.state === "pending") {
        scheduleAttentionClassification(session.agentSessionId);
      }
    });
    listRequestRows.set(request,sessions.length);
    return { sessions };
  });

  // AND-149: one small read for the Android home-screen widget, across every
  // product the account can see. Unlike the list above it never schedules
  // attention classification: the widget polls on a timer, and a timer must not
  // be what spends AI calls.
  app.get("/api/v1/widget/summary", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return widgetSummaryFor(requireAccount(request));
  });

  // AND-150: the app registers its FCM token with the session cookie it already
  // holds from the WebView sign-in, and drops it on sign-out. A token seen again
  // under a different account is that account's now: FCM mints one token per
  // install, so a re-login must rebind rather than keep pushing the old account.
  app.put("/api/v1/widget/device", async (request) => {
    const account = requireAccount(request);
    widgetDevices.register(account.id, stringField(objectBody(request.body), "token")!);
    return { registered: true };
  });

  app.patch("/api/v1/agent-sessions/:sessionId", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true,
        consoleSessions.members(requireAccountId(request), sessionId).some((row) => row.source !== "external"));
      consoleSessions.setArchived(requireAccountId(request), sessionId, booleanField(objectBody(request.body), "archived"));
      return loadExternalSession(request, sessionId);
    }
    authorizedAgentSession(request, sessionId, true);
    const body = objectBody(request.body);
    consoleSessions.setArchived(
      requireAccountId(request),
      sessionId,
      booleanField(body, "archived"),
    );
    return agentSessionResponse(loadAuthorizedAgentSession(request, sessionId));
  });

  app.post("/api/v1/agent-sessions/:sessionId/attention/dismiss", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true);
      consoleSessions.dismissAttention(requireAccountId(request), sessionId, stringField(objectBody(request.body), "revision")!);
      return loadExternalSession(request, sessionId);
    }
    loadAuthorizedAgentSession(request, sessionId, true, false);
    consoleSessions.dismissAttention(
      requireAccountId(request),
      sessionId,
      stringField(objectBody(request.body), "revision")!,
    );
    return agentSessionResponse(loadAuthorizedAgentSession(request, sessionId));
  });

  // AND-130: change a running conversation's mode, model or effort. The Mac
  // applies it on its next poll and reports which revision it is on.
  app.patch("/api/v1/agent-sessions/:sessionId/settings", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    const body = objectBody(request.body);
    const change = {
      ...(optionalName(body, "mode") ? { mode: optionalName(body, "mode")! } : {}),
      ...(optionalName(body, "model") ? { model: optionalName(body, "model")! } : {}),
      ...(optionalName(body, "effort") ? { effort: optionalName(body, "effort")! } : {}),
    };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true, true);
      return externalNativeStore.requestSettings(requireAccountId(request), sessionId, change);
    }
    authorizedAgentSession(request, sessionId, true);
    return agentSessionStore.requestSettings(requireAccountId(request), sessionId, change);
  });

  // What the dispatch dialog starts from, per account (AND-130). Stored as the
  // person left it; the dialog falls back field by field when a machine, agent
  // or model saved here is no longer offered.
  const commonCommands = new CommonCommandStore(store.database);
  app.get("/api/v1/common-commands", async (request) => commonCommands.list(requireAccountId(request)));
  app.post("/api/v1/common-commands", async (request) => commonCommands.change(requireAccountId(request), objectBody(request.body)));

  app.get("/api/v1/dispatch-defaults", async (request) => {
    return dispatchStore.getDispatchDefaults(requireAccountId(request));
  });

  app.put("/api/v1/dispatch-defaults", async (request) => {
    return dispatchStore.setDispatchDefaults(requireAccountId(request), objectBody(request.body));
  });

  // A personal preference needs view access, never permission to execute AI.
  app.put("/api/v1/agent-sessions/:sessionId/favorite", async request => {
    const { sessionId } = request.params as { sessionId: string };
    const account = requireAccount(request);
    const members = consoleSessions.members(account.id, sessionId);
    for (const member of members) for (const productId of sessionProducts(member)) {
      requireProductPermission(request, productId, "view");
    }
    return consoleSessions.setFavorite(account.id, sessionId, booleanField(objectBody(request.body), "favorite"));
  });

  app.post("/api/v1/agent-sessions/:sessionId/read", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const through = stringField(objectBody(request.body), "through")!;
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId);
      consoleSessions.markRead(requireAccountId(request), sessionId, through);
    } else {
      loadAuthorizedAgentSession(request, sessionId);
      consoleSessions.markRead(requireAccountId(request), sessionId, through);
    }
    return reply.status(204).send();
  });

  app.post("/api/v1/dispatches/:dispatchId/read", async (request, reply) => {
    const { dispatchId } = request.params as { dispatchId: string };
    authorizedDispatch(request, dispatchId, false);
    consoleSessions.markRead(
      requireAccountId(request),
      dispatchId,
      stringField(objectBody(request.body), "through")!,
    );
    return reply.status(204).send();
  });

  app.patch("/api/v1/dispatches/:dispatchId/archive", async (request) => {
    const { dispatchId } = request.params as { dispatchId: string };
    authorizedDispatch(request, dispatchId, true);
    return dispatchStore.setArchived(
      requireAccountId(request),
      dispatchId,
      booleanField(objectBody(request.body), "archived"),
    );
  });

  app.post("/api/v1/agent-sessions/:sessionId/commands", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true, true);
      const body = objectBody(request.body);
      const attachmentIds = stringArrayField(body, "attachmentIds") ?? [];
      const text=stringField(body,"text",false)??"";
      const command=merges.conversationReply(requireAccountId(request),sessionId,text,attachmentIds,()=>externalNativeStore.enqueue(requireAccountId(request),sessionId,text,attachmentIds,stringField(body,"requestKey",false)));
      notePerformanceSend(request,sessionId,command);
    return reply.status(201).send(command);
    }
    const session = authorizedAgentSession(request, sessionId, true);
    if (session.productId && !session.replyable) throw conflict("agent_session_starting", "Wait for this conversation to start.");
    const body = objectBody(request.body);
    const attachmentIds = body.attachmentIds === undefined ? [] : body.attachmentIds;
    if (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== "string")) {
      throw invalidInput("attachmentIds must be an array of attachment IDs.");
    }
    if (attachmentIds.length && !agentSessionStore.supportsAttachments(sessionId)) {
      throw conflict("agent_node_attachments_unsupported", "Update the MissionGo Mac app before sending attachments to this session.");
    }
    const text=stringField(body,"text",false)??"";
    const command=merges.conversationReply(requireAccountId(request),sessionId,text,attachmentIds,()=>agentSessionStore.enqueue(
      requireAccountId(request),sessionId,text,attachmentIds,false,stringField(body,"requestKey",false)));
    notePerformanceSend(request,sessionId,command);
    return reply.status(201).send(command);
  });

  app.get("/api/v1/agent-sessions/:sessionId/send-requests/:requestKey", async request => {
    const { sessionId, requestKey } = request.params as { sessionId: string; requestKey: string };
    const external = externalSessionStore.has(sessionId);
    if (external) loadExternalSession(request, sessionId);
    else authorizedAgentSession(request, sessionId);
    const prior = new SessionSendRequests(store.database).get(requireAccountId(request), sessionId, "command", requestKey);
    const command = prior && (external ? externalNativeStore.commandById(sessionId, prior.id) : agentSessionStore.commandById(sessionId, prior.id));
    return { command: command ?? null };
  });

  const sessionAttachments = (request: FastifyRequest, sessionId: string, operate = false) => {
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, operate, operate);
      return externalSessionAttachments;
    }
    authorizedAgentSession(request, sessionId, operate);
    return agentSessionAttachments;
  };
  const requireAttachmentSupport = (request: FastifyRequest, sessionId: string) => {
    const supported = externalSessionStore.has(sessionId)
      ? loadExternalSession(request, sessionId, true, true).canAttach
      : agentSessionStore.supportsAttachments(sessionId);
    if (!supported) throw conflict("agent_node_attachments_unsupported", "Update the MissionGo node before sending attachments to this session.");
  };
  app.post("/api/v1/agent-sessions/:sessionId/attachments", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const attachments = sessionAttachments(request, sessionId, true);
    requireAttachmentSupport(request, sessionId);
    if (!Buffer.isBuffer(request.body)) throw invalidInput("Attachment body must be binary data.");
    const filename = headerText(request.headers["x-missiongo-filename"], "X-MissionGo-Filename");
    const contentType = headerText(request.headers["x-missiongo-content-type"], "X-MissionGo-Content-Type");
    const attachment = await attachments.upload(sessionId, requireAccountId(request), filename, contentType, request.body, typeof request.headers["x-missiongo-request-key"] === "string" ? request.headers["x-missiongo-request-key"] : undefined);
    return reply.status(201).send(attachment);
  });

  app.delete("/api/v1/agent-sessions/:sessionId/attachments/:attachmentId", async (request, reply) => {
    const { sessionId, attachmentId } = request.params as { sessionId: string; attachmentId: string };
    const attachments = sessionAttachments(request, sessionId, true);
    await attachments.removeDraft(sessionId, requireAccountId(request), attachmentId);
    return reply.status(204).send();
  });

  app.get("/api/v1/agent-sessions/:sessionId/attachments/:attachmentId/content", async (request, reply) => {
    const { sessionId, attachmentId } = request.params as { sessionId: string; attachmentId: string };
    const attachments = sessionAttachments(request, sessionId);
    const { attachment, path } = attachments.get(sessionId, attachmentId);
    return sendAgentSessionAttachment(request, reply, attachment, path);
  });

  app.get("/api/v1/agent-sessions/:sessionId/attachments/:attachmentId/preview", async (request, reply) => {
    const { sessionId, attachmentId } = request.params as { sessionId: string; attachmentId: string };
    const attachments = sessionAttachments(request, sessionId);
    const { attachment, path } = attachments.get(sessionId, attachmentId);
    if (attachment.kind !== "image") throw notFound("Agent session image");
    if (!BROWSER_UNREADABLE_IMAGE_TYPES.has(attachment.contentType)) {
      return sendAgentSessionAttachment(request, reply, attachment, path);
    }
    reply.type("image/jpeg").header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
    return reply.send(await heicToJpeg(await readFile(path)));
  });

  app.post("/api/v1/project-conversations/:dispatchId/start", async (request) => {
    const {dispatchId} = request.params as {dispatchId:string};
    const dispatch = authorizedDispatch(request,dispatchId,true);
    if (!dispatch.productId || !dispatch.agentSessionId) throw notFound("Project conversation");
    const attachmentIds = stringArrayField(objectBody(request.body),"attachmentIds") ?? [];
    if (attachmentIds.length) requireAttachmentSupport(request,dispatch.agentSessionId);
    const result=freeSessionStore.finish(requireAccountId(request),dispatchId,attachmentIds);
    const command=agentSessionStore.getForAccount(requireAccountId(request),dispatch.agentSessionId,false).command;
    if(command)notePerformanceSend(request,dispatch.agentSessionId,command,"new_send");
    return {...result,...(command?{performanceCommandId:command.id}:{})};
  });

  app.post("/api/v1/dispatches/:dispatchId/retry", async (request, reply) => {
    const { dispatchId } = request.params as { dispatchId: string };
    const previous = authorizedDispatch(request, dispatchId, true);
    const dispatch = previous.productId ? freeSessionStore.retry(requireAccountId(request), dispatchId) : dispatchStore.retryDispatch(requireAccountId(request), dispatchId);
    for (const itemId of dispatchStore.listDispatchItemIds(dispatch.id)) {
      store.appendSystemEvent(itemId, "dispatched", {
        dispatchId: dispatch.id,
        nodeName: dispatch.nodeName,
        agentKind: dispatch.agentKind,
        mode: dispatch.mode,
        ...(dispatch.model ? { model: dispatch.model } : {}),
        ...(dispatch.effort ? { effort: dispatch.effort } : {}),
        itemKeys: dispatch.itemKeys,
      });
    }
    return reply.status(201).send(dispatch);
  });

  app.post("/api/v1/dispatches/:dispatchId/stop", async (request, reply) => {
    const { dispatchId } = request.params as { dispatchId: string };
    const result = store.database.transaction(() => {
      // Serialize cancellation against claim-next: the stop must either cancel
      // queued work or durably follow the claimed launch, never fall in between.
      const dispatch = authorizedDispatch(request, dispatchId, true);
      if (dispatch.status === "queued") {
        return { dispatch: dispatch.productId ? freeSessionStore.stop(requireAccountId(request), dispatchId) : dispatchStore.cancelQueuedDispatch(requireAccountId(request), dispatchId) };
      }
      return { command: agentSessionStore.requestDispatchStop(requireAccountId(request), dispatchId) };
    });
    return reply.status("command" in result ? 202 : 200).send(result);
  });

  app.post("/api/v1/agent-sessions/:sessionId/commands/:commandId/cancel", async (request) => {
    const { sessionId, commandId } = request.params as { sessionId: string; commandId: string };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true, true);
      return externalNativeStore.cancel(requireAccountId(request), sessionId, commandId);
    }
    authorizedAgentSession(request, sessionId, true);
    return agentSessionStore.cancel(requireAccountId(request), sessionId, commandId);
  });

  app.post("/api/v1/agent-sessions/:sessionId/commands/:commandId/resolve-delivery", async (request) => {
    const { sessionId, commandId } = request.params as { sessionId: string; commandId: string };
    if (externalSessionStore.has(sessionId)) {
      loadExternalSession(request, sessionId, true, true);
      const outcome = stringField(objectBody(request.body), "outcome");
      if (outcome !== "received" && outcome !== "not_received") throw invalidInput("outcome must be received or not_received.");
      return externalNativeStore.resolve(requireAccountId(request), sessionId, commandId, outcome);
    }
    authorizedAgentSession(request, sessionId, true);
    const outcome = stringField(objectBody(request.body), "outcome");
    if (outcome !== "received" && outcome !== "not_received") {
      throw invalidInput("outcome must be received or not_received.");
    }
    return agentSessionStore.resolveDeliveryUnknown(requireAccountId(request), sessionId, commandId, outcome);
  });

  // The macOS client signs in through the same OAuth flow as an AI client, with
  // the node scope, and trades that login for a machine credential here. The
  // login token is not accepted anywhere else on /api/v1 and the client drops it
  // straight after: it lasts 180 days and cannot be revoked on its own, while the
  // node credential can be revoked from the console at any time.
  const statusPage = (query: unknown) => {
    const q = (query ?? {}) as Record<string,string>;
    const limit = Number(q.limit ?? 100), offset = Number(q.offset ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw invalidInput("Invalid status-check pagination.");
    return {limit,offset};
  };
  app.get("/api/v1/products/:productId/status-checks",async request => {
    const {productId} = request.params as {productId:string}; requireProductPermission(request,productId);
    const {limit,offset} = statusPage(request.query);
    return {...statusChecks.list(productId,undefined,limit,offset), schedule:{time:false,timezone:"Asia/Shanghai",frequency:"daily"}};
  });
  // Retain read-only history. Cached consoles and in-flight old node reports
  // must never restart checks or correct a person's card after retirement.
  const statusChecksRetired = (): never => {
    throw new MissionGoError("status_checks_retired", "状态检查已取消，请使用条目的普通状态操作。", 410);
  };
  app.post("/api/v1/products/:productId/status-checks", async request => {
    const {productId} = request.params as {productId:string};
    requireProductPermission(request,productId,"operate");
    return statusChecksRetired();
  });
  app.get("/api/v1/items/:itemKey/status-checks",async request => {
    const {itemKey} = request.params as {itemKey:string}; const key = requireItemPermission(request,itemKey);
    return {...statusChecks.list(store.getWorkItem(key).productId,key),discovery:null,schedule:{time:false,timezone:"Asia/Shanghai",frequency:"daily"}};
  });
  for (const [method,url] of [
    ["POST","/api/v1/items/:itemKey/status-checks"],
    ["PUT","/api/v1/items/:itemKey/handover"],
    ["POST","/api/v1/items/:itemKey/handovers/:handoverId/confirm"],
  ] as const) {
    app.route({method,url,handler: async request => {
      const {itemKey} = request.params as {itemKey:string};
      requireItemPermission(request,itemKey,"operate");
      return statusChecksRetired();
    }});
  }

  app.post("/api/v1/node/register", async (request, reply) => {
    const principal = aiPrincipal(suppliedBearerToken(request));
    if (!principal || !principal.scopes.includes(MISSIONGO_NODE_SCOPE)) {
      throw new MissionGoError(
        "authentication_required",
        "Sign in from a MissionGo node client to register this machine.",
        401,
      );
    }
    const body = objectBody(request.body);
    const credential = dispatchStore.registerNode({
      accountId: principal.id,
      installationId: stringField(body, "installationId")!,
      name: stringField(body, "name")!,
      ...(stringField(body, "hostname", false) ? { hostname: body.hostname as string } : {}),
    });
    return reply.status(201).send(credential);
  });

  const requireNode = (request: FastifyRequest): { nodeId: string; accountId: string } => {
    const presented = suppliedBearerToken(request);
    const node = dispatchStore.authenticateNode(presented);
    // A machine acts for the account that registered it, so it stops when that
    // account does: disabling or deleting an account has to cut off its Macs
    // too, or they keep pulling queued work and product names.
    if (!node) {
      // Two very different stories share this 401 (AND-290/291): a node row
      // that was revoked in the console, and a credential that no longer
      // matches -- most often because another login on the same machine just
      // rotated the token. The console revocation is a person's decision the
      // client should repeat verbatim; the rotation is routine and only needs
      // a fresh sign-in. One error code cannot tell both stories.
      const revokedNode = dispatchStore.revokedNodeForToken(presented);
      throw new MissionGoError(
        revokedNode ? "node_revoked" : "node_credential_replaced",
        revokedNode
          ? "This machine was revoked from the console; sign in again to re-register it."
          : "This node credential is no longer current -- another sign-in on this machine may have replaced it. Sign in again.",
        401,
      );
    }
    if (!unauthenticatedDeployment && !accountStore.findActive(node.accountId)) {
      throw new MissionGoError("authentication_required", "A valid node bearer token is required.", 401);
    }
    return node;
  };

  app.post("/api/v1/node/release-observations",async request => {
    const node = requireNode(request);
    const body = objectBody(request.body);
    const productId = stringField(body,"productId")!;
    requireNodeAccountPermission(node.accountId,productId,true);
    if (!canCheck(node.accountId,productId)) throw notFound("Product");
    return new ReleaseObservations(store).upload(productId,stringField(body,"repoPath")!,body.observation,node);
  });
  // Old nodes can drain their poll loops, but receive no work. Reject queued
  // reports even if they held a valid lease before the server was upgraded.
  for (const url of ["/api/v1/node/completion-discovery/claim","/api/v1/node/status-checks/claim"]) {
    app.post(url,async request => { requireNode(request); return {job:null}; });
  }
  for (const url of ["/api/v1/node/completion-discovery/:id/report","/api/v1/node/status-checks/:handoverId/report"]) {
    app.post(url,async request => { requireNode(request); return statusChecksRetired(); });
  }

  registerManagedExecutionRoutes(app, {
    db: store.database, enabled: options.managedExecution?.enabled === true,
    coordinator: (request, capability) => {
      const check = () => {
        const principal = aiPrincipal(suppliedBearerToken(request));
        if (!principal || !principal.scopes.includes(MISSIONGO_READ_SCOPE)
          || (capability !== "view" && !principal.scopes.includes(MISSIONGO_WRITE_SCOPE))
          || !options.managedExecution?.coordinatorClientIds.includes(principal.clientId)) {
          throw new MissionGoError("coordinator_required", "An explicitly trusted coordinator authorization is required.", 403);
        }
        return principal;
      };
      check();
      return (productId) => {
        const principal = check();
        const account = accountStore.findActive(principal.id);
        if (!account || !accountStore.allows(account, productId, "view")
          || (capability !== "view" && !accountStore.allows(account, productId, "operate"))
          || (capability === "ai" && !accountStore.allows(account, productId, "ai"))) throw notFound("Managed product");
        return account.id;
      };
    },
    node: requireNode,
    nodeAccess: (request, launch) => (productId) => {
      const node = requireNode(request);
      const account = accountStore.findActive(node.accountId);
      if (!account || !accountStore.allows(account, productId, "view")
        || (launch && (!accountStore.allows(account, productId, "operate") || !accountStore.allows(account, productId, "ai")))) throw notFound("Managed product");
      return account.id;
    },
  });

  app.get("/api/v1/node/agent-sessions/:sessionId/attachments/:attachmentId/content", async (request, reply) => {
    const node = requireNode(request);
    const { sessionId, attachmentId } = request.params as { sessionId: string; attachmentId: string };
    const external = externalSessionStore.has(sessionId);
    if (!external && !agentSessionStore.belongsToNode(sessionId, node.nodeId)) throw notFound("Agent session attachment");
    if (!external) {
      const session = agentSessionStore.getForAccount(node.accountId,sessionId);
      if (session.productId) requireNodeAccountPermission(node.accountId,session.productId,true);
    }
    const { attachment, path, commandId } = (external ? externalSessionAttachments : agentSessionAttachments).get(sessionId, attachmentId);
    if (!commandId) throw notFound("Agent session attachment");
    if (external) externalNativeStore.authorizeAttachment(node.accountId, node.nodeId, sessionId, commandId, externalWorker(request),
      (productId, execute) => requireNodeAccountPermission(node.accountId, productId, execute));
    return sendAgentSessionAttachment(request, reply, attachment, path);
  });

  // The products a machine may be given a repository for. Every answer the
  // client gets carries the current list, so a product created in the console
  // reaches the menu without the client being restarted.
  /**
   * The products a machine may be given a checkout for: the ones its owning
   * account reaches, not every product on the deployment. The client draws its
   * menu from this, so an unfiltered list would name other people's products on
   * someone's Mac.
   */
  const nodeProductScope = (accountId: string): "*" | readonly string[] => {
    if (unauthenticatedDeployment) return "*";
    // No active account means nothing to reach. This used to fall back to "*",
    // which handed a disabled account's Mac every product on the deployment.
    const account = accountStore.findActive(accountId);
    return account ? accountStore.reachableProductIds(account, "view") : [];
  };
  const nodeProducts = (accountId: string) => {
    const reachable = nodeProductScope(accountId);
    return store.listProducts()
      .filter((product) => reachable === "*" || reachable.includes(product.id))
      .map((product) => ({ id: product.id, keyPrefix: product.keyPrefix, name: product.name }));
  };

  const ownRepositoryProfile = (node: { nodeId: string; accountId: string }) => {
    const catalog = new ProjectRepositories(store);
    const products = nodeProducts(node.accountId).map(product => {
      const paths = new Map(dispatchStore.repositoryPaths(node.accountId, node.nodeId, product.id)
        .map(mapping => [mapping.id, mapping.repoPath]));
      return { ...product, repositories: catalog.list(product.id).map(repository => ({
        ...repository, repoPath: paths.get(repository.id) ?? null,
      })) };
    });
    const profile = dispatchStore.describeSelf(node.nodeId, products);
    return { ...profile, products };
  };

  app.put("/api/v1/node/products/:productId/repository-paths/:repositoryId", async request => {
    const node = requireNode(request);
    const { productId, repositoryId } = request.params as { productId: string; repositoryId: string };
    requireNodeAccountPermission(node.accountId, productId);
    dispatchStore.setRepositoryPath(node.accountId, node.nodeId, productId, repositoryId,
      stringField(objectBody(request.body), "repoPath", false));
    return ownRepositoryProfile(node);
  });

  // What the client shows and edits about its own Mac. These take the node
  // credential rather than a console session: the client has no browser cookie,
  // and a machine may only ever see and change its own mapping.
  app.patch("/api/v1/node/me", async (request) => {
    const node = requireNode(request);
    dispatchStore.setOwnNickname(node.nodeId, nicknameField(objectBody(request.body)));
    return ownRepositoryProfile(node);
  });

  app.get("/api/v1/node/me", async (request) => {
    const node = requireNode(request);
    return ownRepositoryProfile(node);
  });

  // A Mac only holds its node credential. Return unread for its badges while
  // retaining attention for older clients, scoped to the owner's view rights.
  // Reading this never schedules AI classification.
  app.get("/api/v1/node/attention-summary", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const node = requireNode(request);
    const account = accountStore.getAccount(node.accountId);
    const sessions = visibleAgentSessionsFor(account).filter((session) => !session.archivedAt);
    return {
      attention: sessions.filter((session) => session.needsAttention).length,
      unread: sessions.filter(agentSessionCountsAsUnread).length,
    };
  });

  // The menu badge and its rows come from one permission-filtered snapshot.
  // A node may see its owner's conversations, but no transcript or session
  // control data is needed to choose one in the browser.
  app.get("/api/v1/node/unread-sessions", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const node = requireNode(request);
    const account = accountStore.getAccount(node.accountId);
    const sessions = visibleAgentSessionsFor(account)
      .filter((session) => !session.archivedAt && agentSessionCountsAsUnread(session))
      .sort((left, right) => {
        const activity = Date.parse(right.activityAt) - Date.parse(left.activityAt);
        return activity || left.id.localeCompare(right.id);
      });
    return {
      totalUnread: sessions.length,
      sessions: sessions.map((session) => ({
        sessionId: session.id,
        agentKind: session.agentKind,
        nodeName: session.nodeName,
        activityAt: session.activityAt,
        title: session.sessionName?.trim() || session.items.map((item) => item.key).join("、"),
        // A product conversation started from the console has no work items;
        // its product is the only thing that identifies it (AND-392).
        ...(session.productId ? { productId: session.productId } : {}),
        items: session.items.map((item) => ({ key: item.key, productId: item.productId, title: item.title })),
      })),
    };
  });

  app.put("/api/v1/node/repos", async (request) => {
    const node = requireNode(request);
    const body = objectBody(request.body);
    const repos = Array.isArray(body.repos) ? body.repos : undefined;
    if (!repos) throw invalidInput("repos must be an array.");
    return {
      repos: dispatchStore.replaceOwnRepos(
        node.nodeId,
        repos.map((entry) => {
          const repo = objectBody(entry);
          const productId = stringField(repo, "productId")!;
          // The machine presents its own credential, not a session, so the
          // account to check is the one that registered it.
          requireNodeAccountPermission(node.accountId, productId);
          return { productId, repoPath: stringField(repo, "repoPath")! };
        }),
        nodeProductScope(node.accountId),
      ),
    };
  });

  app.get("/api/v1/node/dispatches", async (request) => {
    const node = requireNode(request);
    return { dispatches: dispatchStore.listDispatchesForNode(node.nodeId).filter(dispatch => {
      if (!dispatch.productId) return true;
      try { requireNodeAccountPermission(node.accountId, dispatch.productId, true); return true; } catch { return false; }
    }) };
  });

  const externalWorker = (request: FastifyRequest): string => {
    const worker = request.headers["x-missiongo-external-worker"];
    if (typeof worker !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(worker)) throw invalidInput("An external worker ID is required.");
    return worker;
  };
  app.get("/api/v1/node/control-changes", async (request, reply) => {
    const node = requireNode(request);
    const query = request.query as {cursor?: string; waitMs?: string};
    if (query.cursor && query.cursor.length > 100) throw invalidInput("Invalid control cursor.");
    const ms = Number(query.waitMs ?? 25000);
    if (!Number.isFinite(ms) || ms < 0) throw invalidInput("Invalid control wait.");
    const abort = new AbortController();
    const disconnected = () => abort.abort();
    request.raw.socket.once("close", disconnected);
    try {
      const cursor = await nodeControlChanges.wait(node.nodeId, query.cursor, Math.min(ms, 25000), abort.signal);
      requireNode(request); // Revocation while waiting must not disclose work.
      reply.header("cache-control", "no-store");
      return {protocol: 1, reservationProtocol: 1, cursor};
    } finally { request.raw.socket.removeListener("close", disconnected); }
  });

  app.get("/api/v1/node/codex-restart-idle", async (request, reply) => {
    const node = requireNode(request);
    reply.header("Cache-Control", "no-store");
    return {idle: agentSessionStore.codexRestartIdle(node.nodeId)};
  });

  app.get("/api/v1/node/agent-sessions", async (request) => {
    const node = requireNode(request);
    const interruptsOnly = (request.query as { interruptsOnly?: string }).interruptsOnly === "1";
    if (!options.managedExecution?.enabled) {
      const active = store.database.connection.prepare("SELECT id,generation FROM managed_execution_intents WHERE node_id=? AND ownership_held=1")
        .all(node.nodeId) as { id: string; generation: number }[];
      for (const intent of active) new ManagedExecutionStore(store.database).stopForNode(node, intent.id, intent.generation);
    }
    const acceptsAttachments = request.headers["x-missiongo-chat-attachments"] === "1";
    const dispatchSessions = agentSessionStore.listForNode(node.nodeId, interruptsOnly).filter(session => {
      const dispatch = session.dispatchId ? dispatchStore.getDispatch(node.accountId,session.dispatchId) : undefined;
      if (!dispatch?.productId) return true;
      try { requireNodeAccountPermission(node.accountId,dispatch.productId,true); return true; } catch { return false; }
    }).map((session) => {
      if (session.managedExecution) {
        try {
          new ManagedExecutionStore(store.database, options.managedExecution?.enabled === true).authorizeSessionInput((productId) => {
            requireNodeAccountPermission(node.accountId, productId, true); return node.accountId;
          }, node.nodeId, session.id, session.command?.id);
        } catch (error) {
          // Bound threads still need observation before first turn, but never input.
          const starting = ["starting", "bound", "turn_starting"].includes(session.managedExecution.state)
            && error instanceof Error && "code" in error && error.code === "input_not_ready";
          if (!starting) new ManagedExecutionStore(store.database).stopForNode(node, session.managedExecution.id, session.managedExecution.generation);
          return { id: session.id, dispatchId: session.dispatchId, agentKind: session.agentKind,
            sessionRef: session.sessionRef, status: session.status, lifecycle: "keep", occupiesExecutionSlot: session.occupiesExecutionSlot,
            managedExecution: { ...session.managedExecution,
            stopRequested: session.managedExecution.stopRequested || !starting || !options.managedExecution?.enabled } };
        }
      }
      const approvalControl = session.agentKind === "codex" && !dispatchExecutionRevoked(store.database,session.dispatchId ?? "") ? agentApprovalStore.pendingForNode(session.id) : {};
      return !acceptsAttachments && session.command?.attachments?.length
        ? { ...session, command: undefined, ...approvalControl }
        : { ...session, ...approvalControl };
    });
    const external = !interruptsOnly && request.headers["x-missiongo-external-sessions"] === "1"
      ? externalNativeStore.listForNode(node.accountId, node.nodeId, externalWorker(request),
        (productId, execute) => requireNodeAccountPermission(node.accountId, productId, execute), request.headers["x-missiongo-external-auto-connect"] === "1", request.headers["x-missiongo-external-settings"] === "1") : [];
    const externalAttachments = request.headers["x-missiongo-external-attachments"] === "1";
    return { sessions: [...dispatchSessions, ...external.map((session) => !externalAttachments && session.command?.attachments?.length
      ? { ...session, command: undefined } : session)] };
  });

  app.post(
    "/api/v1/node/agent-sessions/:sessionId/snapshot",
    // Counted after the gzip hook unwraps the body (see MAX_SNAPSHOT_BODY_BYTES).
    { bodyLimit: MAX_SNAPSHOT_BODY_BYTES },
    async (request, reply) => {
      const node = requireNode(request);
      const { sessionId } = request.params as { sessionId: string };
      const body = objectBody(request.body);
      const status = stringField(body, "status") as AgentSessionStatus;
      if (!["active", "idle", "suspended", "stalled", "unavailable", "failed"].includes(status)) {
        throw invalidInput("status must be active, idle, suspended, stalled, unavailable, or failed.");
      }
      if (!Array.isArray(body.messages)) throw invalidInput("messages must be an array.");
      const messages = body.messages.map((entry) => {
        const message = objectBody(entry);
        const role = stringField(message, "role") as AgentMessageRole;
        if (!["user", "agent", "plan"].includes(role)) {
          throw invalidInput("message role must be user, agent, or plan.");
        }
        let questions: Array<{
          header?: string; title: string; detail?: string; options?: string[]; multiSelect?: boolean;
          key?: string; kind?: "text" | "number" | "boolean"; placeholder?: string; custom?: boolean;
          answered?: string;
        }> | undefined;
        if (message.questions !== undefined) {
          if (!Array.isArray(message.questions)) throw invalidInput("questions must be an array.");
          questions = message.questions.map((entry) => {
            const question = objectBody(entry);
            const options = stringArrayField(question, "options");
            const kind = stringField(question, "kind", false);
            if (kind !== undefined && !["text", "number", "boolean"].includes(kind)) {
              throw invalidInput("question kind must be text, number, or boolean.");
            }
            return {
              ...(stringField(question, "header", false) ? { header: question.header as string } : {}),
              title: stringField(question, "title")!,
              ...(stringField(question, "detail", false) ? { detail: question.detail as string } : {}),
              ...(options ? { options: [...options] } : {}),
              ...(typeof question.multiSelect === "boolean" ? { multiSelect: question.multiSelect } : {}),
              ...(stringField(question, "key", false) ? { key: question.key as string } : {}),
              ...(kind ? { kind: kind as "text" | "number" | "boolean" } : {}),
              ...(stringField(question, "placeholder", false) ? { placeholder: question.placeholder as string } : {}),
              ...(typeof question.custom === "boolean" ? { custom: question.custom } : {}),
              ...(stringField(question, "answered", false) ? { answered: question.answered as string } : {}),
            };
          });
        }
        return {
          sourceId: stringField(message, "sourceId")!,
          ...(message.clientMessageId !== undefined ? { clientMessageId: stringField(message, "clientMessageId")! } : {}),
          ...(stringField(message, "turnId", false) ? { turnId: message.turnId as string } : {}),
          role,
          ...(stringField(message, "phase", false) ? { phase: message.phase as string } : {}),
          text: stringField(message, "text")!,
          ...(stringField(message, "occurredAt", false) ? { occurredAt: message.occurredAt as string } : {}),
          ...(questions ? { questions } : {}),
        };
      });
      if (body.activities !== undefined && !Array.isArray(body.activities)) {
        throw invalidInput("activities must be an array.");
      }
      const activities = (Array.isArray(body.activities) ? body.activities : []).map((entry) => {
        const activity = objectBody(entry);
        const wait = activity.wait && typeof activity.wait === "object" ? objectBody(activity.wait) : undefined;
        const at = wait && typeof wait.at === "string" && Number.isFinite(Date.parse(wait.at))
          && Date.parse(wait.at) <= Date.now() + 60_000 ? new Date(wait.at).toISOString() : undefined;
        const url = typeof wait?.url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/job\/\d+)?$/.test(wait.url) ? wait.url : undefined;
        const status = typeof wait?.status === "string" && ["queued", "in_progress", "waiting", "requested", "pending"].includes(wait.status) ? wait.status : undefined;
        const evidence = at && wait?.kind === "tool" ? { kind: "tool" as const, at }
          : at && wait?.kind === "ci" && url && status ? { kind: "ci" as const, at, url, status } : undefined;
        return {
          ...(evidence ? { wait: evidence } : {}),
          id: stringField(activity, "id")!,
          title: stringField(activity, "title")!,
          ...(stringField(activity, "detail", false) ? { detail: activity.detail as string } : {}),
          ...(stringField(activity, "startedAt", false) ? { startedAt: activity.startedAt as string } : {}),
        };
      });
      for (const key of ["turnActive", "waitingForInput"] as const) {
        if (body[key] !== undefined && typeof body[key] !== "boolean") throw invalidInput(`${key} must be boolean.`);
      }
      if (body.thinkingTokens !== undefined
        && (typeof body.thinkingTokens !== "number" || !Number.isSafeInteger(body.thinkingTokens)
          || body.thinkingTokens < 0)) throw invalidInput("thinkingTokens must be a non-negative integer.");
      if (body.thinkingDurationSeconds !== undefined
        && (typeof body.thinkingDurationSeconds !== "number" || !Number.isSafeInteger(body.thinkingDurationSeconds)
          || body.thinkingDurationSeconds < 0)) throw invalidInput("thinkingDurationSeconds must be a non-negative integer.");
      for (const key of ["observedAt", "lastProgressAt"] as const) {
        if (body[key] !== undefined && (typeof body[key] !== "string"
          || !Number.isFinite(Date.parse(body[key])) || Date.parse(body[key]) > Date.now() + 60_000)) {
          throw invalidInput(`${key} must be a valid timestamp, no more than a minute in the future.`);
        }
      }
      let replyReadiness: import("./agent-session-store.js").AgentSessionTurnState["replyReadiness"];
      if (body.replyReadiness !== undefined) {
        const readiness = objectBody(body.replyReadiness);
        const state = stringField(readiness, "state")!;
        const checkedAt = stringField(readiness, "checkedAt")!;
        if (!["ready", "occupied", "unknown"].includes(state) || !Number.isFinite(Date.parse(checkedAt))
          || Date.parse(checkedAt) > Date.now() + 60_000 || Date.parse(checkedAt) < Date.now() - 120_000) {
          throw invalidInput("Invalid reply readiness observation.");
        }
        replyReadiness = {state: state as "ready" | "occupied" | "unknown", checkedAt};
      }
      const waitingActivityAt = activities.flatMap(activity => activity.wait ? [activity.wait.at] : []).sort().at(-1) ?? null;
      const turnState = {
        ...(typeof body.observedAt === "string" ? { waitingActivityAt } : {}),
        ...(replyReadiness ? {replyReadiness} : {}),
        ...(typeof body.codexRecovery === "string" && ["recovering","failed","credentials","blocked","checking","unresponsive","session"].includes(body.codexRecovery)
          ? {codexRecovery:body.codexRecovery} : {}),
        ...(typeof body.observedAt === "string" ? { observedAt: body.observedAt } : {}),
        ...(typeof body.lastProgressAt === "string" ? { lastProgressAt: body.lastProgressAt } : {}),
        ...(typeof body.turnActive === "boolean" ? { turnActive: body.turnActive } : {}),
        ...(typeof body.waitingForInput === "boolean" ? { waitingForInput: body.waitingForInput } : {}),
        ...(stringField(body, "turnStartedAt", false) ? { turnStartedAt: body.turnStartedAt as string } : {}),
        ...(stringField(body, "lastOutputAt", false) ? { lastOutputAt: body.lastOutputAt as string } : {}),
        ...(stringField(body, "thinkingStartedAt", false) ? { thinkingStartedAt: body.thinkingStartedAt as string } : {}),
        ...(typeof body.thinkingTokens === "number" ? { thinkingTokens: body.thinkingTokens } : {}),
        ...(typeof body.thinkingDurationSeconds === "number" ? { thinkingDurationSeconds: body.thinkingDurationSeconds } : {}),
      };
      const failure = body.failure === undefined ? undefined : parseCodexSessionFailure(body.failure);
      if (body.failure !== undefined && !failure) throw invalidInput("failure must contain a supported Codex error code and optional string detail.");
      const commandStatusValue = stringField(body, "commandStatus", false);
      if (commandStatusValue && !["delivering", "delivery_unknown", "delivered", "failed"].includes(commandStatusValue)) {
        throw invalidInput("commandStatus must be delivering, delivery_unknown, delivered, or failed.");
      }
      if (body.sourceArchived !== undefined && typeof body.sourceArchived !== "boolean") {
        throw invalidInput("sourceArchived must be true or false.");
      }
      if (commandStatusValue === "delivering" && agentSessionStore.managedBinding(sessionId)) {
        new ManagedExecutionStore(store.database, options.managedExecution?.enabled === true).authorizeSessionInput((productId) => {
          requireNodeAccountPermission(node.accountId, productId, true); return node.accountId;
        }, node.nodeId, sessionId, stringField(body, "commandId"));
      }
      const commandStatus = commandStatusValue as "delivering" | "delivery_unknown" | "delivered" | "failed" | undefined;
      if (externalSessionStore.has(sessionId)) {
        const generation = Number(request.headers["x-missiongo-external-generation"]);
        const autoConnect = request.headers["x-missiongo-external-auto-connect"] === "1";
        if (!Number.isSafeInteger(generation) || generation < (autoConnect ? 0 : 1)) throw invalidInput("An external binding generation is required.");
        externalNativeStore.recordSnapshot({ accountId: node.accountId, nodeId: node.nodeId, sessionId, generation, workerId: externalWorker(request),
          ...(autoConnect ? { autoConnect: true, nativeSessionRef: typeof request.headers["x-missiongo-external-ref"] === "string" ? request.headers["x-missiongo-external-ref"] : "" } : {}),
          ...(body.settingsSupport !== undefined ? { settingsSupport: body.settingsSupport as readonly ("mode" | "model" | "effort")[] } : {}),
          ...(optionalName(body, "mode") ? { mode: optionalName(body, "mode")! } : {}),
          ...(optionalName(body, "model") ? { model: optionalName(body, "model")! } : {}),
          ...(optionalName(body, "effort") ? { effort: optionalName(body, "effort")! } : {}),
          ...(body.settingsRevision !== undefined ? { settingsRevision: body.settingsRevision as number } : {}),
          ...(stringField(body, "settingsError", false) ? { settingsError: (body.settingsError as string).slice(0, 500) } : {}),
          status, messages, activities, turnState, supportsAttachments: request.headers["x-missiongo-external-attachments"] === "1",
          ...(stringField(body, "error", false) ? { error: body.error as string } : {}),
          ...(body.sourceArchived === true ? { sourceArchived: true } : {}),
          ...(stringField(body, "commandId", false) ? { commandId: body.commandId as string } : {}),
          ...(commandStatus ? { commandStatus } : {}),
          ...(stringField(body, "commandError", false) ? { commandError: body.commandError as string } : {}),
        }, (productId, execute) => requireNodeAccountPermission(node.accountId, productId, execute));
        recordDevelopmentReviews(store.database,node.nodeId,sessionId,body.developmentReviews,body.developmentReviewRequired,body.developmentReviewTaskId,body.developmentReviewRevision);
        performanceSends.observe(sessionId,typeof body.commandId==="string"?body.commandId:undefined,commandStatus,messages);
        agentHistory.observe(node.accountId, node.nodeId, sessionId, body.history);
        prepareSnapshotImages(node.accountId,sessionId,messages);
        synchronizeNativePlan(store.database,node.accountId,sessionId);
        resumeApprovedPlan(node.accountId,sessionId);
        if (commandStatus === "delivering") reply.header("X-MissionGo-Command-Status", "delivering");
        return reply.status(204).send();
      }
      const projectSession = store.database.connection.prepare(`SELECT f.product_id FROM free_session_starts f
        JOIN agent_sessions s ON s.dispatch_id=f.dispatch_id WHERE s.id=? AND f.account_id=?`).get(sessionId, node.accountId) as { product_id: string } | undefined;
      if (projectSession) requireNodeAccountPermission(node.accountId, projectSession.product_id, true);
      const settingsRevisionValue = body.settingsRevision ?? undefined;
      if (settingsRevisionValue !== undefined
        && (typeof settingsRevisionValue !== "number" || !Number.isInteger(settingsRevisionValue) || settingsRevisionValue < 0)) {
        throw invalidInput("settingsRevision must be a non-negative integer.");
      }
      const settingsRevision = settingsRevisionValue as number | undefined;
      agentSessionStore.recordSnapshot({
        controlReservation: commandStatus === "delivering" || body.approvalRetryStatus === "delivering",
        nodeId: node.nodeId,
        sessionId,
        status,
        messages,
        activities,
        turnState,
        ...(stringField(body, "error", false) ? { error: body.error as string } : {}),
        ...(failure ? { failure } : {}),
        ...(stringField(body, "commandId", false) ? { commandId: body.commandId as string } : {}),
        ...(commandStatus ? { commandStatus } : {}),
        ...(stringField(body, "commandError", false) ? { commandError: body.commandError as string } : {}),
        ...(body.stopConfirmed === true ? { stopConfirmed: true } : {}),
        ...(typeof body.sourceArchived === "boolean" ? { sourceArchived: body.sourceArchived } : {}),
        ...(body.sourceRestored === true ? { sourceRestored: true } : {}),
        ...(stringField(body, "sourceArchiveError", false)
          ? { sourceArchiveError: body.sourceArchiveError as string }
          : {}),
        ...(optionalName(body, "model") ? { model: optionalName(body, "model")! } : {}),
        ...(optionalName(body, "effort") ? { effort: optionalName(body, "effort")! } : {}),
        ...(optionalName(body, "modelEndpoint") ? { modelEndpoint: optionalName(body, "modelEndpoint")! } : {}),
        ...(settingsRevision !== undefined ? { settingsRevision } : {}),
        ...(stringField(body, "settingsError", false) ? { settingsError: body.settingsError as string } : {}),
        ...(stringField(body, "sessionUrl", false) ? { sessionUrl: body.sessionUrl as string } : {}),
        ...(body.clearSessionUrl === true ? { clearSessionUrl: true } : {}),
        ...(stringField(body, "activityAt", false) ? { activityAt: body.activityAt as string } : {}),
      });
      recordDevelopmentReviews(store.database,node.nodeId,sessionId,body.developmentReviews,body.developmentReviewRequired,body.developmentReviewTaskId,body.developmentReviewRevision);
      performanceSends.observe(sessionId,typeof body.commandId==="string"?body.commandId:undefined,commandStatus,messages);
      agentHistory.observe(node.accountId, node.nodeId, sessionId, body.history);
      prepareSnapshotImages(node.accountId,sessionId,messages);
      if (body.approval !== undefined) {
        const approval = objectBody(body.approval);
        const kind = stringField(approval, "kind");
        if (kind !== "manual" && kind !== "auto") throw invalidInput("approval kind must be manual or auto.");
        const requestKind = stringField(approval, "requestKind", false);
        if (requestKind !== undefined && (kind !== "manual"
          || !["question", "permission", "confirmation"].includes(requestKind))) {
          throw invalidInput("approval requestKind must be question, permission or confirmation on a manual request.");
        }
        agentApprovalStore.record(node.nodeId, sessionId, {
          id: stringField(approval, "id")!, kind,
          status: stringField(approval, "status")!, turnId: stringField(approval, "turnId")!,
          action: stringField(approval, "action")!,
          ...(stringField(approval, "reason", false) ? { reason: approval.reason as string } : {}),
          startedAtMs: Number(approval.startedAtMs),
          ...(requestKind !== undefined
            ? { requestKind: requestKind as "question" | "permission" | "confirmation" } : {}),
          ...(approval.options === undefined ? {} : {
            options: (() => {
              if (!Array.isArray(approval.options)) throw invalidInput("approval options must be an array.");
              return approval.options.map((entry) => {
                const option = objectBody(entry);
                return { id: stringField(option, "id")!, kind: stringField(option, "kind")! as NonNullable<AgentApproval["options"]>[number]["kind"],
                  ...(stringField(option, "label", false) ? { label: option.label as string } : {}),
                  ...(stringField(option, "detail", false) ? { detail: option.detail as string } : {}) };
              });
            })(),
          }),
        } satisfies AgentApproval);
      }
      if (body.approvalRetryId !== undefined) {
        const status = stringField(body, "approvalRetryStatus");
        if (status !== "delivering" && status !== "delivered" && status !== "restored" && status !== "failed") {
          throw invalidInput("approvalRetryStatus must be delivering, delivered, restored or failed.");
        }
        agentApprovalStore.recordRetry(node.nodeId, sessionId, stringField(body, "approvalRetryId")!,
          status, stringField(body, "approvalRetryError", false));
      }
      new BuilderHandovers(store).forSession(sessionId);
      synchronizeNativePlan(store.database,node.accountId,sessionId);
      resumeApprovedPlan(node.accountId,sessionId);
      scheduleAttentionClassification(sessionId);
      if (commandStatus === "delivering") reply.header("X-MissionGo-Command-Status",
        agentSessionStore.commandById(sessionId, stringField(body, "commandId")!)?.status ?? "missing");
      if (body.approvalRetryStatus === "delivering") reply.header("X-MissionGo-Retry-Status",
        agentApprovalStore.pendingForNode(sessionId).approvalRetry?.status ?? "settled");
      return reply.status(204).send();
    },
  );

  app.post("/api/v1/node/heartbeat", async (request) => {
    const node = requireNode(request);
    const body = objectBody(request.body);
    const agents = Array.isArray(body.agents) ? body.agents : [];
    const repoCandidates = Array.isArray(body.repoCandidates) ? body.repoCandidates : [];
    const expectedSkillVersion = skillVersionInfo(options.publicOrigin).expectedVersion;
    const clientVersion = stringField(body, "clientVersion", false);
    return {
      // The client polls this every 30 seconds whether or not its menu is open,
      // so it is the one channel that can carry a new product to a machine
      // nobody is looking at.
      products: nodeProducts(node.accountId),
      expectedSkillVersion,
      supportsStatusChecks: false,
      // AND-306: this account's live AI authorizations, so a node can learn
      // when the token inside an agent config expires without that token
      // ever travelling. The node matches the SHA-256 it computes locally
      // against tokenHash; OAuth authorizations carry no hash to match.
      authorizations: accountStore.listAiAuthorizations(node.accountId).map((authorization) => ({
        id: authorization.id,
        expiresAt: authorization.expiresAt,
        ...(authorization.kind ? { kind: authorization.kind } : {}),
        ...(authorization.name ? { name: authorization.name } : {}),
        ...(authorization.tokenHash ? { tokenHash: authorization.tokenHash } : {}),
      })),
      repos: dispatchStore.recordHeartbeat(
        node.nodeId,
        agents.map((entry) => {
          const agent = objectBody(entry);
          const models = parseAgentModels(agent.models);
          const skillInput = agent.skill === undefined ? undefined : objectBody(agent.skill);
          const resourceInput = agent.resource === undefined ? undefined : objectBody(agent.resource);
          const resourceStatus = resourceInput ? stringField(resourceInput, "status")! : undefined;
          if (resourceStatus && !["ready", "unavailable", "unknown"].includes(resourceStatus)) {
            throw invalidInput("Unsupported agent resource status.");
          }
          return {
            kind: stringField(agent, "kind")! as AgentKind,
            ...(agent.planApprovalProtocol===1 ? {planApprovalProtocol:1} : {}),
            ...(agent.repositoryScopeProtocol===1 ? {repositoryScopeProtocol:1} : {}),
            ...(agent.modes !== undefined ? {modes:parseAgentModes(agent.modes)} : {}),
            ...(stringField(agent, "version", false) ? { version: agent.version as string } : {}),
            ...(models ? { models } : {}),
            ...(typeof agent.ready === "boolean" ? { ready: agent.ready } : {}),
            ...(stringField(agent, "unavailableReason", false)
              ? { unavailableReason: agent.unavailableReason as string }
              : {}),
            ...(skillInput ? {
              skill: {
                syncState: stringField(skillInput, "syncState")! as AgentSkillSyncState,
                ...(stringField(skillInput, "localVersion", false) ? { localVersion: skillInput.localVersion as string } : {}),
                ...(stringField(skillInput, "expectedVersion", false) ? { expectedVersion: skillInput.expectedVersion as string } : {}),
                ...(stringField(skillInput, "checkedAt", false) ? { checkedAt: skillInput.checkedAt as string } : {}),
              },
            } : {}),
            ...(resourceInput ? {
              resource: {
                status: resourceStatus as "ready" | "unavailable" | "unknown",
                ...(typeof resourceInput.pid === "number" ? { pid: resourceInput.pid } : {}),
                ...(typeof resourceInput.openFiles === "number" ? { openFiles: resourceInput.openFiles } : {}),
                ...(typeof resourceInput.softLimit === "number" ? { softLimit: resourceInput.softLimit } : {}),
                ...(stringField(resourceInput, "source", false) ? { source: resourceInput.source as string } : {}),
                ...(stringField(resourceInput, "checkedAt", false) ? { checkedAt: resourceInput.checkedAt as string } : {}),
                ...(stringField(resourceInput, "reason", false) ? { reason: resourceInput.reason as string } : {}),
              },
            } : {}),
            // AND-289: the machine's own read of this agent's MissionGo
            // authorization. Only the verdict and the dates travel; the token
            // never does.
            ...(agent.mcpAuth === undefined ? {} : {
              mcpAuth: (() => {
                const authInput = objectBody(agent.mcpAuth);
                const state = stringField(authInput, "state")! as "valid" | "expiring" | "invalid" | "unknown";
                return {
                  state,
                  ...(stringField(authInput, "expiresAt", false) ? { expiresAt: authInput.expiresAt as string } : {}),
                  checkedAt: stringField(authInput, "checkedAt", false) ?? new Date().toISOString(),
                };
              })(),
            }),
          };
        }),
        repoCandidates.map((entry) => {
          const candidate = objectBody(entry);
          return {
            path: stringField(candidate, "path")!,
            name: stringField(candidate, "name")!,
            ...(stringField(candidate, "lastUsedAt", false) ? { lastUsedAt: candidate.lastUsedAt as string } : {}),
          };
        }),
        nodeProductScope(node.accountId),
        { ...(clientVersion ? { clientVersion } : {}), expectedSkillVersion,
          supportsChatAttachments: body.supportsChatAttachments === true, supportsFreeSessions: body.supportsFreeSessions === true },
      ),
    };
  });

  // Long poll: the machine asks and the request is held open until there is work
  // or the wait runs out. It keeps hand-off under a second without a second
  // protocol — nginx already proxies /api/ with buffering off and a 300s read
  // timeout, which a WebSocket upgrade would have needed configuring for.
  app.post("/api/v1/node/dispatches/claim-next", async (request, reply) => {
    const node = requireNode(request);
    const body = objectBodyOrEmpty(request.body);
    const suppliedAgentKinds = body.availableAgentKinds;
    if (suppliedAgentKinds !== undefined && (!Array.isArray(suppliedAgentKinds)
      || suppliedAgentKinds.some((kind) => typeof kind !== "string" || !AGENT_KINDS.includes(kind as AgentKind)))) {
      throw invalidInput("availableAgentKinds must contain supported agent kinds.");
    }
    const availableAgentKinds = suppliedAgentKinds === undefined
      ? undefined
      : [...new Set(suppliedAgentKinds as AgentKind[])];
    if (agentSessionStore.countExecutionSlots(node.nodeId) >= MAX_NODE_EXECUTION_SESSIONS) {
      return reply.status(204).send();
    }
    const immediate = dispatchStore.claimNextDispatch(node.nodeId, availableAgentKinds,productId=>{const current=requireNode(request);requireNodeAccountPermission(current.accountId,productId,true);});
    if (immediate) return immediate;

    // With nothing locally ready, a long poll could not become claimable until
    // the client probes again. Answer now so recovery is noticed locally.
    if (availableAgentKinds?.length === 0) return reply.status(204).send();
    const requested = Number((body.waitMs ?? 0));
    const waitMs = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), MAX_CLAIM_WAIT_MS) : 0;
    if (waitMs > 0) {
      // Stop waiting if the machine hangs up, so a reconnecting daemon does not
      // leave a waiter behind on every retry. The request message's "close"
      // also fires once the body has been read, which aborted every long poll
      // immediately and turned each node into a once-per-second claim loop;
      // the socket is what actually dies on hangup.
      const abort = new AbortController();
      request.raw.socket.once("close", () => abort.abort());
      await dispatchStore.waitForDispatch(node.nodeId, waitMs, abort.signal);
      if (agentSessionStore.countExecutionSlots(node.nodeId) >= MAX_NODE_EXECUTION_SESSIONS) {
        return reply.status(204).send();
      }
      const afterWait = dispatchStore.claimNextDispatch(node.nodeId, availableAgentKinds,productId=>{const current=requireNode(request);requireNodeAccountPermission(current.accountId,productId,true);});
      if (afterWait) return afterWait;
    }
    return reply.status(204).send();
  });

  app.post("/api/v1/node/dispatches/:dispatchId/permit-start", async (request) => {
    const node = requireNode(request);
    const { dispatchId } = request.params as { dispatchId: string };
    const dispatch = dispatchStore.getDispatch(node.accountId, dispatchId);
    if (dispatch.productId) requireNodeAccountPermission(node.accountId, dispatch.productId, true);
    for (const key of dispatch.itemKeys) requireNodeAccountPermission(node.accountId, store.getWorkItem(key).productId, true);
    const agent=dispatchStore.getNode(node.accountId,node.nodeId).agents.find(entry=>entry.kind===dispatch.agentKind);
    dispatchStore.assertRepositoryScopeCurrent(node.nodeId, dispatchId, agent);
    const allowed=agentSessionStore.permitDispatchStart(node.nodeId, dispatchId);
    if(allowed && agent?.planApprovalProtocol!==1) throw conflict("node_upgrade_required","Update this node before starting: native implementation-plan restrictions are not confirmed.");
    return { allowed };
  });

  app.post("/api/v1/node/dispatches/:dispatchId/result", async (request, reply) => {
    const node = requireNode(request);
    const { dispatchId } = request.params as { dispatchId: string };
    let status: string;
    let sessionRef: string | undefined;
    let initialTurnId: string | undefined;
    try {
      const body = objectBody(request.body);
      status = stringField(body, "status")!;
      if (status !== "launched" && status !== "failed" && status !== "retry") {
        throw invalidInput("status must be launched, failed or retry.");
      }
      const retryAfterSeconds = body.retryAfterSeconds === undefined ? undefined : Number(body.retryAfterSeconds);
      if (retryAfterSeconds !== undefined && (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 5 || retryAfterSeconds > 300)) {
        throw invalidInput("retryAfterSeconds must be an integer from 5 to 300.");
      }
      const diagnosticSnapshot = body.diagnosticSnapshot;
      if (diagnosticSnapshot !== undefined && (!diagnosticSnapshot || typeof diagnosticSnapshot !== "object" || Array.isArray(diagnosticSnapshot))) {
        throw invalidInput("diagnosticSnapshot must be an object.");
      }
      sessionRef = stringField(body, "sessionRef", false);
      initialTurnId = stringField(body, "initialTurnId", false);
      const projectDispatch = dispatchStore.getDispatch(node.accountId, dispatchId);
      if (projectDispatch.productId) {
        requireNodeAccountPermission(node.accountId, projectDispatch.productId, true);
        if (status === "launched" && (!sessionRef || sessionRef.startsWith("pending:"))) throw invalidInput("A native session reference is required.");
      }
      dispatchStore.recordDispatchResult({
        nodeId: node.nodeId,
        dispatchId,
        status,
        ...(stringField(body, "sessionName", false) ? { sessionName: body.sessionName as string } : {}),
        ...(stringField(body, "sessionUrl", false) ? { sessionUrl: body.sessionUrl as string } : {}),
        ...(stringField(body, "error", false) ? { error: body.error as string } : {}),
        ...(stringField(body, "failureCode", false) ? { failureCode: body.failureCode as DispatchFailureCode } : {}),
        ...(stringField(body, "failureStage", false) ? { failureStage: body.failureStage as DispatchFailureStage } : {}),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        ...(diagnosticSnapshot === undefined ? {} : { diagnosticSnapshot: diagnosticSnapshot as DispatchDiagnosticSnapshot }),
      });
    } catch (error) {
      if (error instanceof MissionGoError && error.statusCode === 400) {
        const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? request.body as Record<string, unknown> : {};
        dispatchStore.recordRejectedDispatchResult({
          nodeId: node.nodeId, dispatchId, reason: error.message,
          ...(typeof body.error === "string" ? { launchError: body.error } : {}),
        });
      }
      throw error;
    }
    if (status === "launched" && sessionRef) {
      agentSessionStore.createForDispatch({ dispatchId, nodeId: node.nodeId, sessionRef, ...(initialTurnId ? { initialTurnId } : {}) });
    }
    return reply.status(204).send();
  });

  // An SDK token names a product, so the list is product-scoped like everything
  // else. It used to take no scope at all and hand every caller every token.
  app.get("/api/v1/sdk-tokens", async (request) => {
    const tokens = store.listSdkTokens();
    if (bearerAuthorized(request)) return tokens;
    const reachable = accountStore.reachableProductIds(requireAccount(request), "view");
    return reachable === "*" ? tokens : tokens.filter((token) => reachable.includes(token.productId));
  });

  app.post("/api/v1/sdk-tokens", async (request, reply) => {
    const body = objectBody(request.body);
    requireProductPermission(request, stringField(body, "productId")!, "operate");
    const token = store.createSdkToken({
      name: stringField(body, "name")!,
      productId: stringField(body, "productId")!,
      ...(stringField(body, "sourceComponentId", false)
        ? { sourceComponentId: body.sourceComponentId as string }
        : {}),
      ...(stringField(body, "expiresAt", false) ? { expiresAt: body.expiresAt as string } : {}),
    });
    return reply.status(201).send(token);
  });

  app.delete("/api/v1/sdk-tokens/:tokenId", async (request) => {
    const { tokenId } = request.params as { tokenId: string };
    // Read it first so an unreachable product's token answers "not found"
    // rather than being revoked by someone who cannot see it.
    const token = store.listSdkTokens().find((entry) => entry.id === tokenId);
    if (!token) throw notFound("SDK token");
    requireProductPermission(request, token.productId, "operate");
    return store.revokeSdkToken(tokenId);
  });

  const requireSdkPrincipal = (request: FastifyRequest): SdkPrincipal => {
    const principal = store.authenticateSdkToken(suppliedBearerToken(request));
    if (!principal) throw new MissionGoError("authentication_required", "A valid SDK bearer token is required.", 401);
    if (request.method !== "GET" && request.method !== "HEAD") store.assertProductWritable(principal.productId);
    return principal;
  };

  const requireDraftPrincipal = (request: FastifyRequest, draftId: string): SdkPrincipal => {
    const bearerPrincipal = store.authenticateSdkToken(suppliedBearerToken(request));
    if (bearerPrincipal) {if (request.method !== "GET" && request.method !== "HEAD") store.assertProductWritable(bearerPrincipal.productId);return bearerPrincipal;}
    const sessionPrincipal = store.authenticateFeedbackWebSession(
      cookieValue(request, "missiongo_feedback_session"),
      draftId,
    );
    if (sessionPrincipal) {if (request.method !== "GET" && request.method !== "HEAD") store.assertProductWritable(sessionPrincipal.productId);return sessionPrincipal;}
    throw new MissionGoError("authentication_required", "A valid feedback editing session is required.", 401);
  };

  const enforceSdkRateLimit = (
    reply: FastifyReply,
    principal: SdkPrincipal,
    bucket: SdkRateLimitBucket,
  ): void => {
    const result = store.consumeSdkRateLimit(
      principal,
      bucket,
      sdkRateLimits[bucket].limit,
      sdkRateLimits[bucket].windowMilliseconds,
    );
    reply
      .header("x-ratelimit-limit", result.limit)
      .header("x-ratelimit-remaining", result.remaining)
      .header("x-ratelimit-reset", result.resetAt);
  };

  const upsertSdkDraft = (requestBody: unknown, principal: SdkPrincipal) => {
    const body = objectBody(requestBody);
    const environment = environmentBody(body.environment);
    if (!environment) throw invalidInput("environment.platform is required.");
    return store.upsertFeedbackDraft({
      principal,
      clientDraftId: stringField(body, "clientDraftId")!,
      type: enumField(body, "type", WORK_ITEM_TYPES, false) ?? "bug",
      priority: enumField(body, "priority", WORK_ITEM_PRIORITIES, false) ?? "normal",
      title: stringField(body, "title", false) ?? "",
      description: stringField(body, "description", false) ?? "",
      environment,
      context: stringMapField(body, "context"),
      logs: feedbackLogsField(body),
    });
  };

  app.post("/api/v1/sdk/drafts", async (request, reply) => {
    const principal = requireSdkPrincipal(request);
    enforceSdkRateLimit(reply, principal, "draft_write");
    const draft = upsertSdkDraft(request.body, principal);
    return reply.status(201).send(draft);
  });

  app.post("/api/v1/sdk/editor-session", async (request, reply) => {
    const principal = requireSdkPrincipal(request);
    enforceSdkRateLimit(reply, principal, "draft_write");
    const draft = upsertSdkDraft(request.body, principal);
    if (draft.status === "submitted") return reply.status(200).send(draft);
    enforceSdkRateLimit(reply, principal, "web_session");
    const session = store.createFeedbackWebSession(draft.id, principal);
    return reply.status(201).send({
      ...draft,
      sessionToken: session.token,
      sessionExpiresAt: session.expiresAt,
    });
  });

  app.get("/api/v1/sdk/drafts/:draftId", async (request, reply) => {
    const { draftId } = request.params as { draftId: string };
    const principal = requireDraftPrincipal(request, draftId);
    enforceSdkRateLimit(reply, principal, "draft_read");
    return store.getFeedbackDraft(draftId, principal);
  });

  app.post("/api/v1/sdk/drafts/:draftId/ai-title", async (request, reply) => {
    const { draftId } = request.params as { draftId: string };
    const principal = requireDraftPrincipal(request, draftId);
    const draft = store.getFeedbackDraft(draftId, principal);
    if (draft.status !== "editing") {
      throw conflict("draft_not_editable", "Only an active feedback draft can generate a title.");
    }
    enforceSdkRateLimit(reply, principal, "ai_title");
    return { title: await aiTitle.generate(stringField(objectBody(request.body), "content")!) };
  });

  app.patch("/api/v1/sdk/drafts/:draftId", async (request, reply) => {
    const { draftId } = request.params as { draftId: string };
    const principal = requireDraftPrincipal(request, draftId);
    enforceSdkRateLimit(reply, principal, "draft_write");
    const current = store.getFeedbackDraft(draftId, principal);
    const body = objectBody(request.body);
    const environment = body.environment === undefined ? current.environment : environmentBody(body.environment);
    if (!environment) throw invalidInput("environment.platform is required.");
    return store.upsertFeedbackDraft({
      principal,
      clientDraftId: current.clientDraftId,
      type: body.type === undefined ? current.type : enumField(body, "type", WORK_ITEM_TYPES)!,
      priority: body.priority === undefined ? current.priority : enumField(body, "priority", WORK_ITEM_PRIORITIES)!,
      title: body.title === undefined ? current.title : stringField(body, "title")!,
      description: body.description === undefined ? current.description : stringField(body, "description")!,
      environment,
      context: body.context === undefined ? current.context : stringMapField(body, "context"),
      logs: body.logs === undefined ? current.logs : feedbackLogsField(body),
    });
  });

  app.post("/api/v1/sdk/drafts/:draftId/finalize", async (request, reply) => {
    const { draftId } = request.params as { draftId: string };
    const principal = requireDraftPrincipal(request, draftId);
    enforceSdkRateLimit(reply, principal, "finalize");
    const body = request.body === undefined ? {} : objectBody(request.body);
    const status = enumField(body, "status", ["inbox", "ready"] as const, false) ?? "inbox";
    const draft = store.getFeedbackDraft(draftId, principal);
    const finalized = store.finalizeFeedbackDraft(draftId, principal, status);

    // The diagnostics become a log file rather than part of the creation event,
    // so reading the item does not drag hundreds of entries along with it. The
    // item exists by now, which is what an attachment needs; the draft still
    // holds logs_json, so a failure here loses nothing that cannot be redone.
    // Finalizing is idempotent, so this has to be too -- and checking for the
    // file rather than for a first-time transition also lets a failed write be
    // retried by calling finalize again.
    const logFilename = finalized.itemKey ? `${finalized.itemKey}-diagnostics.log` : "";
    const alreadyWritten = finalized.itemKey
      && store.listAttachments(finalized.itemKey).some((attachment) => attachment.filename === logFilename);
    if (draft.logs.length > 0 && finalized.itemKey && !alreadyWritten) {
      try {
        await attachmentStorage.save(
          store,
          finalized.itemKey,
          encodeURIComponent(logFilename),
          "text/plain",
          Buffer.from(formatFeedbackLog(draft.logs), "utf8"),
          undefined, undefined, undefined, { createdWithItem: true },
        );
      } catch (error) {
        request.log.error({ err: error, itemKey: finalized.itemKey }, "diagnostics log attachment failed");
      }
    }
    return finalized;
  });

  app.post("/api/v1/sdk/drafts/:draftId/web-session", async (request, reply) => {
    const principal = requireSdkPrincipal(request);
    enforceSdkRateLimit(reply, principal, "web_session");
    const { draftId } = request.params as { draftId: string };
    return store.createFeedbackWebSession(draftId, principal);
  });

  app.post("/api/v1/sdk/drafts/:draftId/attachments", async (request, reply) => {
    const { draftId } = request.params as { draftId: string };
    const principal = requireDraftPrincipal(request, draftId);
    enforceSdkRateLimit(reply, principal, "attachment_upload");
    const draft = store.getFeedbackDraft(draftId, principal);
    if (draft.status !== "submitted" || !draft.itemKey) {
      throw new MissionGoError("draft_not_submitted", "Attachments can only be uploaded after the draft is submitted.", 409);
    }
    if (!Buffer.isBuffer(request.body)) throw invalidInput("Attachment body must be binary data.");
    const filename = headerText(request.headers["x-missiongo-filename"], "X-MissionGo-Filename");
    const contentType = headerText(request.headers["x-missiongo-content-type"], "X-MissionGo-Content-Type");
    const clientAttachmentId = headerText(
      request.headers["x-missiongo-client-attachment-id"],
      "X-MissionGo-Client-Attachment-ID",
    );
    const attachment = await attachmentStorage.save(store, draft.itemKey, filename, contentType, request.body, {
      draftId,
      clientAttachmentId,
    });
    return reply.status(201).send(publicAttachment(attachment));
  });

  /**
   * Anyone signed in may start a product; they own what they start.
   *
   * The creator is recorded and immediately granted all three capabilities over
   * it. Without that grant a member creates a product and it vanishes from their
   * own list, which is indistinguishable from the creation having failed.
   */
  app.post("/api/v1/products", async (request, reply) => {
    const body = objectBody(request.body);
    const account = bearerAuthorized(request) ? undefined : requireAccount(request);
    const product = store.createProduct({
      name: stringField(body, "name")!,
      keyPrefix: stringField(body, "keyPrefix")!,
      ...(account ? { createdByAccountId: account.id } : {}),
    });
    return reply.status(201).send(product);
  });

  /**
   * The icon as its own cacheable image, rather than base64 inside the product
   * listing. Inlined, one icon cost ~13 KB that gzip could not touch, on the
   * request the console blocks its first paint behind, re-sent on every cold
   * start. As an image it loads beside the first paint instead of before it, and
   * the browser keeps it across launches.
   *
   * `updatedAt` moves whenever the icon is replaced, so it is a sound ETag and
   * lets the caller cache-bust with a query parameter it already has.
   */
  app.get("/api/v1/products/:productId/icon", async (request, reply) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId);
    const product = store.getProduct(productId);
    const pngBase64 = store.getProductIconPng(productId);
    if (!pngBase64) throw notFound("Product icon");

    const etag = `"${createHash("sha256").update(`${productId}:${product.updatedAt}`).digest("hex").slice(0, 32)}"`;
    if (request.headers["if-none-match"] === etag) {
      return reply.status(304).header("etag", etag).send();
    }

    const png = Buffer.from(pngBase64, "base64");
    return reply
      .type("image/png")
      .header("content-length", png.length)
      .header("etag", etag)
      // Private: a product icon is workspace content, not public. Short max-age
      // with revalidation keeps a replaced icon from sticking around.
      .header("cache-control", "private, max-age=300, must-revalidate")
      .header("x-content-type-options", "nosniff")
      .send(png);
  });

  // The icon is re-encoded rather than stored as uploaded: it bounds the size,
  // strips whatever metadata the original carried, and means the switcher only
  // ever renders one format.
  app.put("/api/v1/products/:productId/icon", async (request) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId, "operate");
    if (!Buffer.isBuffer(request.body)) throw invalidInput("Icon body must be binary image data.");
    if (request.body.length === 0) throw invalidInput("Icon body is empty.");
    let png: Buffer;
    try {
      png = await sharp(request.body, { animated: false })
        .rotate()
        .resize({ width: PRODUCT_ICON_EDGE, height: PRODUCT_ICON_EDGE, fit: "cover", position: "centre" })
        .png({ compressionLevel: 9 })
        .toBuffer();
    } catch {
      throw invalidInput("The icon could not be read as an image.");
    }
    return store.setProductIcon(productId, png.toString("base64"));
  });

  app.delete("/api/v1/products/:productId/icon", async (request) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId, "operate");
    return store.setProductIcon(productId, null);
  });

  /**
   * Rename or archive a product.
   *
   * Archiving is the one product action that is not just "operate": it retires
   * the whole workspace for everybody who shares it. An administrator may
   * archive anything; a member only what they created. Renaming stays with
   * operate, because it is reversible and visible.
   */
  app.patch("/api/v1/products/:productId", async (request) => {
    const { productId } = request.params as { productId: string };
    const body = objectBody(request.body);
    requireProductPermission(request, productId, body.archived === false && body.name === undefined ? "view" : "operate");
    if (body.archived !== undefined) requireProductOwnership(request, productId, "archive it");
    return store.updateProduct(productId, {
      ...(body.name !== undefined ? { name: stringField(body, "name")! } : {}),
      ...(body.archived !== undefined ? { archived: booleanField(body, "archived") } : {}),
    });
  });

  const projectRepositories = new ProjectRepositories(store);
  app.get("/api/v1/products/:productId/repositories", async request => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId);
    return projectRepositories.list(productId);
  });
  app.post("/api/v1/products/:productId/repositories", async (request, reply) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId, "operate");
    requireProductOwnership(request, productId, "configure repositories");
    const body = objectBody(request.body);
    const repository = projectRepositories.save(productId, {
      name: stringField(body, "name")!,
      repository: stringField(body, "repository")!,
      responsibility: stringField(body, "responsibility", false) ?? "",
    });
    return reply.status(201).send(repository);
  });
  app.patch("/api/v1/products/:productId/repositories/:repositoryId", async request => {
    const { productId, repositoryId } = request.params as { productId: string; repositoryId: string };
    requireProductPermission(request, productId, "operate");
    requireProductOwnership(request, productId, "configure repositories");
    const body = objectBody(request.body);
    return projectRepositories.save(productId, {
      name: stringField(body, "name")!,
      repository: stringField(body, "repository")!,
      responsibility: stringField(body, "responsibility", false) ?? "",
    }, repositoryId);
  });
  app.delete("/api/v1/products/:productId/repositories/:repositoryId", async request => {
    const { productId, repositoryId } = request.params as { productId: string; repositoryId: string };
    requireProductPermission(request, productId, "operate");
    requireProductOwnership(request, productId, "configure repositories");
    projectRepositories.archive(productId, repositoryId);
    return { archived: true };
  });

  app.get("/api/v1/products/:productId/components", async (request) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId);
    return store.listComponents(productId, { includeArchived: includeArchived(request.query) });
  });

  app.post("/api/v1/products/:productId/components", async (request, reply) => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId, "operate");
    const body = objectBody(request.body);
    const component = store.createComponent({
      productId,
      name: stringField(body, "name")!,
      kind: enumField(body, "kind", COMPONENT_KINDS)! as ComponentKind,
    });
    return reply.status(201).send(component);
  });

  app.patch("/api/v1/products/:productId/components/:componentId", async (request) => {
    const { productId, componentId } = request.params as { productId: string; componentId: string };
    requireProductPermission(request, productId, "operate");
    const body = objectBody(request.body);
    return store.updateComponent(productId, componentId, {
      ...(body.name !== undefined ? { name: stringField(body, "name")! } : {}),
      ...(body.kind !== undefined ? { kind: enumField(body, "kind", COMPONENT_KINDS)! as ComponentKind } : {}),
      ...(body.archived !== undefined ? { archived: booleanField(body, "archived") } : {}),
    });
  });


  /**
   * One page of the item list plus its summary. Shared by `/items` and by
   * `/bootstrap`, so the first screen a cold start renders cannot drift from the
   * one every later filter change fetches.
   */
  function workItemListPage(query: Record<string, unknown>, productId: string, request: FastifyRequest) {
    const limit = typeof query.limit === "string" ? Number(query.limit) : undefined;
    const beforeSequence = typeof query.beforeSequence === "string" ? Number(query.beforeSequence) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw invalidInput("limit must be an integer between 1 and 100.");
    }
    if (beforeSequence !== undefined && (!Number.isInteger(beforeSequence) || beforeSequence < 1)) {
      throw invalidInput("beforeSequence must be a positive integer.");
    }

    const builderAccountId = query.builder === "unassigned" ? null
      : query.builder === "mine" ? requireAccount(request).id
      : typeof query.builder === "string" && query.builder ? query.builder : undefined;
    const builderFilter = { ...parseItemFilters(query, () => requireAccount(request).id), ...(builderAccountId !== undefined ? { builderAccountId } : {}) };
    const effectiveLimit = limit ?? 50;
    const list = query.projection === "list" ? store.listWorkItemRows.bind(store) : store.listWorkItems.bind(store);
    const items = list({
      ...builderFilter,
      productId,
      ...(typeof query.status === "string" ? { status: query.status as never } : {}),
      ...(typeof query.type === "string" ? { type: query.type as never } : {}),
      ...(typeof query.search === "string" ? { search: query.search } : {}),
      limit: effectiveLimit,
      ...(beforeSequence !== undefined ? { beforeSequence } : {}),
    });
    const nextBeforeSequence = items.length === effectiveLimit
      ? sequenceFromItemKey(items.at(-1)?.key)
      : undefined;
    const account = sessionAccount(request);
    const archived = Boolean(store.getProduct(productId).archivedAt);
    return {
      items: withCreatorNames(items.map((item) => withTransferReferences(request, item, {account, archived}))),
      summary: store.getWorkItemListSummary({
        ...builderFilter,
        productId,
        ...(typeof query.type === "string" ? { type: query.type as never } : {}),
        ...(typeof query.search === "string" ? { search: query.search } : {}),
      }),
      ...(nextBeforeSequence !== undefined ? { nextBeforeSequence } : {}),
    };
  }

  app.get("/api/v1/products/:productId/item-filter-options", async request => {
    const { productId } = request.params as { productId: string };
    requireProductPermission(request, productId);
    const proposers = withCreatorNames(store.getWorkItemProposers(productId)).map(option => {
      const creator = option.createdBy;
      const kind = creator?.kind === "agent" && creator.name ? "human" : creator?.kind ?? "unknown";
      const label = creator?.kind === "human" ? creator.name ?? "历史人员"
        : creator?.kind === "agent" ? creator.name ?? ([creator.clientName, creator.agentName].filter(Boolean).join(" · ") || "Agent")
        : creator?.kind === "sdk" ? creator.name ?? "SDK 来源" : "未记录提需者";
      return { value: option.value, label, kind };
    });
    return { proposers };
  });

  app.get("/api/v1/items", async (request) => {
    const query = request.query as Record<string, unknown>;
    const productId = typeof query.productId === "string" ? query.productId : undefined;
    if (!productId) throw invalidInput("productId is required.");
    requireProductPermission(request, productId);
    return workItemListPage(query, productId, request);
  });

  app.post("/api/v1/items", async (request, reply) => {
    const body = objectBody(request.body);
    const environment = environmentBody(body.environment);
    requireCapturePermission(request, stringField(body, "productId")!);
    const item = store.createWorkItem({
      productId: stringField(body, "productId")!,
      ...(body.creationUploadId !== undefined ? { creationUploadId: stringField(body, "creationUploadId")! } : {}),
      ...(stringField(body, "builderAccountId", false) ? { builderAccountId: body.builderAccountId as string } : {}),
      ...(body.status !== undefined ? { status: enumField(body, "status", ["inbox", "ready"] as const)! } : {}),
      ...(stringField(body, "sourceComponentId", false) ? { sourceComponentId: body.sourceComponentId as string } : {}),
      ...(stringArrayField(body, "affectedComponentIds")
        ? { affectedComponentIds: stringArrayField(body, "affectedComponentIds")! }
        : {}),
      ...(stringField(body, "areaId", false) ? { areaId: body.areaId as string } : {}),
      type: enumField(body, "type", WORK_ITEM_TYPES)!,
      priority: enumField(body, "priority", WORK_ITEM_PRIORITIES)!,
      title: stringField(body, "title")!,
      description: stringField(body, "description")!,
      ...(body.report !== undefined ? { report: workItemReportBody(body.report)! } : {}),
      ...(environment ? { environment } : {}),
      ...(sessionUser(request) ? { attribution: { accountId: sessionUser(request)!.id } } : {}),
    });
    return reply.status(201).send(item);
  });

  app.get("/api/v1/items/:itemKey", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    return withCreatorNames([withTransferReferences(request, store.getWorkItem(requireItemPermission(request, itemKey)))])[0];
  });

  function withTransferReferences(request: FastifyRequest, item: Omit<ReturnType<MissionGoStore["getWorkItem"]>,"description"|"report"|"attachments"|"diagnosticSummary">,
    page?: { account: AccountSnapshot | undefined; archived: boolean }) {
    const account = page ? page.account : sessionAccount(request);
    const accountId = account?.id;
    const roles=itemRoles(store.database,item,accountId);
    const archived=page?.archived ?? Boolean(store.getProduct(item.productId).archivedAt);
    const collaboration = unauthenticatedDeployment ? undefined : collaborationPolicyFacts(store.database,item.id);
    // AND-406: say plainly why this item is readable without its project, so
    // the console can render it read-only and keep the source project closed.
    const linkedRead = !roles.view && !unauthenticatedDeployment
      && collaborationLinkedRead(store.database, item, accountId);
    return { ...item,
      transitionDecisions: transitionOptions.get(item.status)!.map(({to,reason}) => ({to,reason,
        ...(unauthenticatedDeployment ? {allowed:true,code:"allowed"} : transitionPolicy(store.database,item,accountId,to,reason,"human",roles,archived,collaboration))})),
      access: {
        canOperate: !archived && (unauthenticatedDeployment || roles.operate),
        canRequestCollaboration: !archived && !item.transferred && roles.operate && (roles.builder || roles.manager) && ["ready","in_progress","on_hold"].includes(item.status),
        canVerify: !item.transferred && canVerifyItem(request, item, account, collaboration),
        ...(linkedRead ? { readOnlySource: { productName: store.getProduct(item.productId).name } } : {}),
      },
      ...store.transferReferencesByItemId(item.id, (id) => bearerAuthorized(request)
      || accountStore.allows(requireAccount(request), id, "view")) };
  }

  app.post("/api/v1/items/:itemKey/transfer", async (request) => {
    const accountId = requireAccountId(request);
    const { itemKey } = request.params as { itemKey: string };
    const key = requireItemPermission(request, itemKey, "operate");
    const body = objectBody(request.body);
    const targetProductId = stringField(body, "targetProductId")!;
    requireProductPermission(request, targetProductId, "operate");
    const item = transferWorkItem(store, attachmentStorage, {
      itemKey: key, targetProductId, accountId, idempotencyKey: stringField(body, "idempotencyKey")!,
    });
    return withCreatorNames([withTransferReferences(request, item)])[0];
  });

  app.patch("/api/v1/items/:itemKey", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    const body = objectBody(request.body);
    return store.updateWorkItem(requireItemPermission(request, itemKey, "operate"), {
      ...(stringField(body, "title", false) !== undefined ? { title: body.title as string } : {}),
      ...(stringField(body, "description", false) !== undefined ? { description: body.description as string } : {}),
      ...(body.report !== undefined ? { report: workItemReportBody(body.report)! } : {}),
      ...(body.type !== undefined ? { type: enumField(body, "type", WORK_ITEM_TYPES)! } : {}),
      ...(body.priority !== undefined ? { priority: enumField(body, "priority", WORK_ITEM_PRIORITIES)! } : {}),
      ...(body.sourceComponentId !== undefined
        ? { sourceComponentId: body.sourceComponentId === null ? null : stringField(body, "sourceComponentId", false)! }
        : {}),
      ...(body.environment !== undefined ? { environment: environmentBody(body.environment, true)! } : {}),
      ...(body.affectedComponentIds !== undefined
        ? { affectedComponentIds: stringArrayField(body, "affectedComponentIds")! }
        : {}),
      ...(sessionUser(request) ? { attribution: { accountId: sessionUser(request)!.id } } : {}),
    });
  });

  app.post("/api/v1/items/:itemKey/transitions", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    const body = objectBody(request.body);
    requireItemPermission(request,itemKey);
    const to = enumField(body, "to", WORK_ITEM_STATUSES)!;
    const reason = enumField(body,"reason",TRANSITION_REASONS)!;
    requireTransitionPermission(request,itemKey,to,reason,body.expectedStatus as WorkItemStatus|undefined);
    if (!unauthenticatedDeployment && (!Number.isSafeInteger(body.expectedRevision) || !body.idempotencyKey)) throw invalidInput("expectedRevision and idempotencyKey are required.","transition_version_required");
    const collaborationDisposition=z.object({mode:z.enum(["withdraw","keep"]),successorAccountId:z.string().min(1).max(100).optional()}).optional().safeParse(body.collaborationDisposition);
    if(!collaborationDisposition.success)throw invalidInput("协作处置格式无效。","collaboration_input_invalid");
    return withTransferReferences(request, store.transitionWorkItem({
      itemKey: requireTransitionPermission(request, itemKey, to, reason,body.expectedStatus as WorkItemStatus|undefined),
      to,
      ...(collaborationDisposition.data ? {collaborationDisposition:collaborationDisposition.data} : {}),
      actor: "human",
      reason,
      ...(typeof body.expectedRevision === "number" ? {expectedRevision:body.expectedRevision} : {}),
      ...(body.executionDisposition === "keep_running" || body.executionDisposition === "stop_requested" ? {executionDisposition:body.executionDisposition} : {}),
      ...(body.attachmentIds !== undefined ? { attachmentIds: stringArrayField(body, "attachmentIds")! } : {}),
      ...(body.expectedStatus !== undefined ? { expectedStatus: enumField(body, "expectedStatus", WORK_ITEM_STATUSES)! } : {}),
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: stringField(body, "idempotencyKey")! } : {}),
      ...(stringField(body, "note", false) !== undefined ? { note: body.note as string } : {}),
      // Who moved it. With one account "a human did" was enough; with several it
      // is the difference between a timeline and a rumour.
      ...(sessionUser(request) ? { attribution: { accountId: sessionUser(request)!.id } } : {}),
    }));
  });

  /**
   * The two edges a person repeats on many items at once (AND-66, AND-160):
   * closing verification after checking a release, and putting in-progress work
   * back to ready after a dispatch went to the wrong place or went stale. Every
   * other move is a judgement about one item. Both stay a signed-in person's
   * action, and MCP has no door to either.
   *
   * Returning work to ready needs a note on the domain's demand, and the note is
   * one per batch: it explains this undo, not each item, so the dialog asks for
   * it once and it is stamped on every item the batch moves.
   *
   * Each item stands alone. One that moved on in the meantime, or that this
   * account cannot operate, is reported and skipped; the others still move,
   * because refusing a whole release's worth of checks over one stale row would
   * only send the person back to do them one by one.
   */
  app.post("/api/v1/items/transitions", async (request) => {
    const body = objectBody(request.body);
    const accountId = requireAccountId(request);
    const itemKeys = stringArrayField(body, "itemKeys");
    if (!itemKeys || itemKeys.length === 0) throw invalidInput("itemKeys must be a non-empty array of work item keys.");
    if (itemKeys.length > BULK_TRANSITION_LIMIT) {
      throw invalidInput(`At most ${BULK_TRANSITION_LIMIT} items can be moved at once.`);
    }
    const to = enumField(body, "to", WORK_ITEM_STATUSES)!;
    const reason = enumField(body, "reason", TRANSITION_REASONS)!;
    const note = stringField(body, "note", false);
    const bulkEdges: Record<string, string> = {
      "done:verification_passed": "closing verification",
      "ready:released": "returning work to ready",
      "ready:verification_failed": "verification failed",
    };
    const edge = bulkEdges[`${to}:${reason}`];
    if (!edge) {
      throw invalidInput("Only closing verification (to done, verification_passed) and returning work to ready (to ready, released) can be done in bulk.");
    }
    if (to === "ready" && !(note ?? "").trim()) {
      throw invalidInput("Returning work to ready requires a note saying why.");
    }
    const uniqueKeys = [...new Set(itemKeys.map((key) => key.toUpperCase()))];
    const results = uniqueKeys.map((itemKey) => {
      try {
        store.transitionWorkItem({
          itemKey: requireTransitionPermission(request, itemKey, to, reason,to === "done" ? "pending_verification" : undefined),
          to,
          actor: "human",
          reason: to === "ready" && store.getWorkItem(itemKey).status === "pending_verification" ? "verification_failed" : reason,
          ...(() => {
            const revisions = body.expectedRevisions as Record<string,unknown>|undefined;
            const revision = revisions?.[itemKey];
            if (!Number.isSafeInteger(revision) || typeof body.idempotencyKey !== "string") throw invalidInput("expectedRevisions and idempotencyKey are required.","transition_version_required");
            return {expectedRevision:revision as number,idempotencyKey:`${body.idempotencyKey}:${itemKey}`};
          })(),
          ...(note !== undefined ? { note } : {}),
          attribution: { accountId },
        });
        return { itemKey, ok: true as const };
      } catch (error) {
        if (!(error instanceof MissionGoError)) throw error;
        return { itemKey, ok: false as const, code: error.code, message: error.message };
      }
    });
    return { results };
  });

  // A comment records the signed OAuth client id it was written through, and
  // that id carries the client's registered name. Decoding it here turns a
  // byline that only said "AI" into the program that actually wrote it, for
  // every comment ever written and without storing anything new.
  const withClientName = <T extends { readonly clientId?: string }>(entry: T): T & { clientName?: string } => {
    const name = entry.clientId ? oauthProvider?.clientDisplayName(entry.clientId) : undefined;
    return name ? { ...entry, clientName: name } : entry;
  };

  /**
   * The same for the person behind an entry.
   *
   * Events have carried an account id since accounts became plural, and nothing
   * had ever turned it into a name -- so everything a person wrote was signed
   * "human" and a timeline could not say who did what. Resolved on read rather
   * than stored, so a nickname changed today renames what its owner wrote last
   * month.
   *
   * Takes the whole list rather than one entry, unlike withClientName: the ids
   * are looked up in a single query, where one call per row would be a statement
   * per timeline event.
   */
  const withAuthorNames = <T extends { readonly accountId?: string; readonly clientId?: string }>(
    entries: readonly T[],
  ): Array<T & { clientName?: string; accountName?: string }> => {
    const names = accountStore.displayNames(
      entries.map((entry) => entry.accountId).filter((id): id is string => !!id),
    );
    return entries.map((entry) => {
      const decorated = withClientName(entry);
      const name = entry.accountId ? names.get(entry.accountId) : undefined;
      return name ? { ...decorated, accountName: name } : decorated;
    });
  };

  /**
   * The same names on an item's creator (AND-67): a person's nickname, or the
   * AI client's registered name. Resolved on read like the timeline's, so the
   * list follows a renamed account. An SDK creator is already named by its token.
   */
  function withCreatorNames<T extends { readonly createdBy?: WorkItemCreator }>(items: readonly T[]): T[] {
    const names = accountStore.displayNames(
      items.flatMap((item) => (item.createdBy && item.createdBy.kind !== "sdk" && item.createdBy.accountId ? [item.createdBy.accountId] : [])),
    );
    return items.map((item) => {
      const creator = item.createdBy;
      if (creator?.kind === "human") {
        const name = names.get(creator.accountId);
        return name ? { ...item, createdBy: { ...creator, name } } : item;
      }
      if (creator?.kind === "agent") {
        const name = creator.accountId ? names.get(creator.accountId) : undefined;
        const clientName = creator.clientId ? withClientName({ clientId: creator.clientId }).clientName : undefined;
        return { ...item, createdBy: { ...creator,...(name ? {name} : {}),...(clientName ? {clientName} : {}) } };
      }
      return item;
    });
  }

  app.get("/api/v1/items/:itemKey/timeline", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    // The web folds withdrawn comments rather than hiding them, so a reader can
    // see that something was said and taken back. MCP gets the pruned view.
    const key = requireItemPermission(request, itemKey);
    return { events: withAuthorNames(store.getTimeline(key, { includeWithdrawn: true })) };
  });

  app.get("/api/v1/items/:itemKey/comments", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    const key = requireItemPermission(request, itemKey);
    return { comments: withAuthorNames(store.listComments(key, { includeWithdrawn: true })) };
  });

  app.get("/api/v1/items/:itemKey/comment-candidates", async request => {
    const { itemKey } = request.params as { itemKey: string };
    // The candidate list is the source project's roster; a linked read of the
    // item does not include it.
    const key = requireItemPermission(request, itemKey);
    requireProductPermission(request, store.getWorkItem(key).productId, "view");
    return { candidates: commentCandidates(store, key) };
  });

  app.post("/api/v1/items/:itemKey/comments", async (request, reply) => {
    const { itemKey } = request.params as { itemKey: string };
    const body = objectBody(request.body);
    const bodyKind = body.bodyKind === undefined ? "free" : enumField(body, "bodyKind", COMMENT_BODY_KINDS)!;
    const audience = commentAudienceSchema.safeParse(body);
    if (!audience.success) throw invalidInput("评论回复或 @ 接收人格式无效。");
    const comment = store.createComment({
      ...audience.data,
      itemKey: requireItemPermission(request, itemKey, "operate"),
      actorKind: "human",
      bodyKind,
      body: bodyKind === "free"
        ? { text: stringField(body, "text", false) ?? "", ...(body.attachmentIds !== undefined ? { attachmentIds: stringArrayField(body, "attachmentIds")! } : {}) }
        : {
          understanding: stringField(body, "understanding")!,
          finding: stringField(body, "finding")!,
          evidence: stringArrayField(body, "evidence") ?? [],
          ...(stringField(body, "proposal", false) !== undefined ? { proposal: body.proposal as string } : {}),
          openQuestions: stringArrayField(body, "openQuestions") ?? [],
        },
      ...(stringField(body, "summary", false) !== undefined ? { summary: body.summary as string } : {}),
      ...(stringField(body, "idempotencyKey", false) ? { idempotencyKey: `human-comment:${sessionUser(request)?.id ?? "local"}:${stringField(body, "idempotencyKey")}` } : {}),
      ...(sessionUser(request) ? { attribution: { accountId: sessionUser(request)!.id } } : {}),
    });
    return reply.status(201).send(withAuthorNames([comment])[0]);
  });

  app.post("/api/v1/items/:itemKey/comments/:commentId/withdraw", async (request) => {
    const { itemKey, commentId } = request.params as { itemKey: string; commentId: string };
    return store.withdrawComment({
      itemKey: requireItemPermission(request, itemKey, "operate"),
      commentId,
      ...(sessionUser(request) ? { accountId: sessionUser(request)!.id } : {}),
    });
  });

  app.post("/api/v1/items/:itemKey/attachments", async (request, reply) => {
    const { itemKey } = request.params as { itemKey: string };
    const transitionUpload = request.headers["x-missiongo-transition-upload"] === "true";
    // AND-406: the requester may add the material that belongs to their own
    // collaboration request, without gaining ordinary target-project write.
    const requestedItem = store.getWorkItem(itemKey.toUpperCase());
    const requester = sessionAccount(request);
    const collaborationUpload = !transitionUpload && !bearerAuthorized(request) && requester
      && !accountStore.allows(requester, requestedItem.productId, "operate")
      && collaborationUploadAllowed(store.database, requestedItem.id, requester.id);
    const key = transitionUpload
      ? requireItemPermission(request, itemKey, "view")
      : collaborationUpload
        ? requestedItem.key
        : requireItemPermission(request, itemKey, "operate");
    if (transitionUpload && !unauthenticatedDeployment) {
      const roles=itemRoles(store.database,store.getWorkItem(key),requireAccount(request).id);
      if (!roles.manager && !roles.proposer && !roles.builder) throw new MissionGoError("decision_not_permitted","没有此条目的业务决定权限。",403);
    }
    store.assertWorkItemWritable(key);
    if (!Buffer.isBuffer(request.body)) throw invalidInput("Attachment body must be binary data.");
    const filename = headerText(request.headers["x-missiongo-filename"], "X-MissionGo-Filename");
    const contentType = headerText(request.headers["x-missiongo-content-type"], "X-MissionGo-Content-Type");
    const attachment = await attachmentStorage.save(
      store, key, filename, contentType, request.body, undefined,
      sessionUser(request) ? { accountId: sessionUser(request)!.id } : undefined,
      request.headers["x-missiongo-upload-id"] === undefined ? undefined
        : `human-upload:${sessionUser(request)?.id ?? "local"}:${headerText(request.headers["x-missiongo-upload-id"], "X-MissionGo-Upload-Id")}`,
      request.headers["x-missiongo-creation-upload-id"] === undefined ? undefined : {
        creationUploadId: headerText(request.headers["x-missiongo-creation-upload-id"], "X-MissionGo-Creation-Upload-Id"),
      },
    );
    return reply.status(201).send(publicAttachment(attachment));
  });

  app.get("/api/v1/items/:itemKey/attachments", async (request) => {
    const { itemKey } = request.params as { itemKey: string };
    const key = requireItemPermission(request, itemKey);
    return { attachments: store.listAttachments(key).map(publicAttachment) };
  });

  app.get("/api/v1/items/:itemKey/attachments/:attachmentId/content", async (request, reply) => {
    const { itemKey, attachmentId } = request.params as { itemKey: string; attachmentId: string };
    const attachment = store.getAttachmentRecord(requireItemPermission(request, itemKey), attachmentId);
    const path = attachmentStorage.resolveStoredFile(attachment.storageFilename);
    const details = await stat(path);
    const disposition = attachment.kind === "log" || attachment.kind === "archive" || attachment.contentType === "text/html"
      ? "attachment" : "inline";
    const encodedFilename = encodeURIComponent(attachment.filename).replaceAll("'", "%27");
    const rangeHeader = request.headers.range;
    const range = rangeHeader ? requestedByteRange(rangeHeader, details.size) : undefined;
    if (rangeHeader && !range) {
      return reply
        .status(416)
        .header("content-range", `bytes */${details.size}`)
        .header("accept-ranges", "bytes")
        .send();
    }
    const contentLength = range ? range.end - range.start + 1 : details.size;
    reply
      .status(range ? 206 : 200)
      .type(attachment.contentType)
      .header("content-length", contentLength)
      .header("content-disposition", `${disposition}; filename*=UTF-8''${encodedFilename}`)
      .header("cache-control", "private, no-store")
      .header("accept-ranges", "bytes")
      .header("x-content-type-options", "nosniff");
    if (attachment.contentType === "text/html") reply.header("content-security-policy", "sandbox");
    if (range) reply.header("content-range", `bytes ${range.start}-${range.end}/${details.size}`);
    return reply.send(createReadStream(path, range));
  });

  // The list and the detail view show thumbnails, and serving the original for
  // each one meant pushing megabytes to draw a small preview. Rendered on demand
  // rather than at upload time so it also covers everything already stored.
  //
  // Annotating replaces the bytes under the same attachment id, so the id alone
  // does not pin the content. Clients put the attachment's `revision` in the
  // query string; a replacement changes it, the URL changes with it, and that is
  // what lets the response be cached as immutable. A request without one still
  // works but only gets a short cache.
  app.get("/api/v1/items/:itemKey/attachments/:attachmentId/thumbnail", async (request, reply) => {
    const { itemKey, attachmentId } = request.params as { itemKey: string; attachmentId: string };
    const attachment = store.getAttachmentRecord(requireItemPermission(request, itemKey), attachmentId);
    if (attachment.kind !== "image") throw invalidInput("Only image attachments have thumbnails.");
    const query = request.query as { width?: string; rev?: string };
    const requested = Number(query.width);
    const width = Number.isFinite(requested)
      ? Math.min(Math.max(Math.round(requested), 32), MAX_THUMBNAIL_EDGE)
      : DEFAULT_THUMBNAIL_EDGE;
    const drawable = await attachmentStorage.readDrawableImage(attachment);
    const thumbnail = await sharp(drawable.bytes, { animated: false })
      // Phone screenshots carry their orientation in EXIF; without this the
      // tile comes out on its side.
      .rotate()
      .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    // Only a URL naming the current revision may be cached for good; an old
    // revision would otherwise pin the pre-edit bytes under a URL that looks
    // current to whoever still holds it.
    const pinned = query.rev !== undefined && query.rev === attachment.revision;
    return reply
      .type("image/jpeg")
      .header("content-length", thumbnail.length)
      .header("cache-control", pinned ? "private, max-age=2592000, immutable" : "private, no-cache")
      .header("x-content-type-options", "nosniff")
      .send(thumbnail);
  });

  // The full image, in a form any browser can draw. For most images that is the
  // original itself; for HEIC it is a JPEG decoded from it (C6), which is also
  // what the annotator edits. A download still goes to /content and gets the
  // original bytes.
  app.get("/api/v1/items/:itemKey/attachments/:attachmentId/preview", async (request, reply) => {
    const { itemKey, attachmentId } = request.params as { itemKey: string; attachmentId: string };
    const attachment = store.getAttachmentRecord(requireItemPermission(request, itemKey), attachmentId);
    if (attachment.kind !== "image") throw invalidInput("Only image attachments have previews.");
    const drawable = await attachmentStorage.readDrawableImage(attachment);
    const query = request.query as { rev?: string };
    const pinned = query.rev !== undefined && query.rev === attachment.revision;
    return reply
      .type(drawable.contentType)
      .header("content-length", drawable.bytes.length)
      .header("cache-control", pinned ? "private, max-age=2592000, immutable" : "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(drawable.bytes);
  });

  // Editing an image in the browser sends the result back here rather than
  // deleting and re-uploading, so the attachment keeps the id and number that
  // the item detail view and the MCP item context already refer to.
  app.put("/api/v1/items/:itemKey/attachments/:attachmentId/content", async (request) => {
    const { itemKey, attachmentId } = request.params as { itemKey: string; attachmentId: string };
    const key = requireItemPermission(request, itemKey, "operate");
    if (!Buffer.isBuffer(request.body)) throw invalidInput("Attachment body must be binary data.");
    const filename = headerText(request.headers["x-missiongo-filename"], "X-MissionGo-Filename");
    const contentType = headerText(request.headers["x-missiongo-content-type"], "X-MissionGo-Content-Type");
    const attachment = await attachmentStorage.replace(
      store, key, attachmentId, filename, contentType, request.body,
      sessionUser(request) ? { accountId: sessionUser(request)!.id } : undefined,
    );
    return publicAttachment(attachment);
  });

  app.delete("/api/v1/items/:itemKey/attachments/:attachmentId", async (request, reply) => {
    const { itemKey, attachmentId } = request.params as { itemKey: string; attachmentId: string };
    await attachmentStorage.remove(
      store, requireItemPermission(request, itemKey, "operate"), attachmentId,
      sessionUser(request) ? { accountId: sessionUser(request)!.id } : undefined,
    );
    return reply.status(204).send();
  });

  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    missionGoStore: MissionGoStore;
    missionGoAccounts: AccountStore;
  }
}
