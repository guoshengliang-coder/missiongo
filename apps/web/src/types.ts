import type { AgentModeCapability } from "@missiongo/domain";
import type { CommentDiscussion } from "@missiongo/domain";
import type { AgentKind, DispatchStatus, CodexSessionFailure } from "@missiongo/domain";

export const ITEM_TYPES = ["bug", "requirement", "idea", "task", "note"] as const;
export type WorkItemType = (typeof ITEM_TYPES)[number];

export const ITEM_PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export type WorkItemPriority = (typeof ITEM_PRIORITIES)[number];

export const ITEM_STATUSES = [
  "inbox",
  "ready",
  "in_progress",
  "development_complete",
  "on_hold",
  "pending_verification",
  "done",
  "cancelled",
] as const;
export type WorkItemStatus = (typeof ITEM_STATUSES)[number];

export const OCCURRENCE_FREQUENCIES = ["unknown", "once", "intermittent", "frequent", "always"] as const;
export type WorkItemOccurrenceFrequency = (typeof OCCURRENCE_FREQUENCIES)[number];

export interface WorkItemReport {
  readonly overview: string;
  readonly reproductionSteps?: string;
  readonly expectedOutcome?: string;
  readonly impact?: string;
  readonly occurrenceFrequency?: WorkItemOccurrenceFrequency;
}

export interface WorkItemDiagnosticSummary {
  readonly logCount: number;
  readonly logFileCount?: number;
  readonly contextEntryCount: number;
}

export interface WorkItemEnvironment {
  readonly platform: "android" | "macos" | "web" | "server" | "shared" | "other";
  readonly appVersion?: string;
  readonly buildNumber?: string;
  readonly sourceRevision?: string;
  readonly osVersion?: string;
  readonly deviceModel?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface WorkItemAttachment {
  readonly id: string;
  readonly itemKey: string;
  readonly kind: "image" | "video" | "log" | "document" | "archive";
  readonly displayNumber: number;
  /** Files linked to a comment/reply never enter the item evidence gallery. */
  readonly commentId?: string;
  /** Files supplied with a status reason belong to that timeline operation. */
  readonly transitionEventId?: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
  /** Changes when the stored bytes do, e.g. after annotating; part of the thumbnail URL. */
  readonly revision: string;
}

export interface Product {
  readonly id: string;
  readonly keyPrefix: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Set when the product is retired; it leaves the switcher but keeps its items. */
  readonly archivedAt?: string;
  /**
   * The account that created it. Only that account, or an administrator, can
   * archive it -- so the archive button is drawn from this. Absent on a product
   * that predates accounts.
   */
  readonly createdByAccountId?: string;
  /**
   * What the signed-in account may do with this product (AND-68). Absent from a
   * server that predates it; the routes decide either way, this only decides
   * what the console offers.
   */
  readonly access?: { readonly canOperate: boolean; readonly canUseAi: boolean; readonly isProjectAdmin?: boolean };
  /**
   * Whether an icon has been uploaded. The bytes are fetched separately, from
   * `/api/v1/products/:id/icon`, so the product listing stays small enough not to
   * delay the first paint. False means the generated badge is used.
   */
  readonly hasIcon: boolean;
  /**
   * Release artifact identifiers this product declares (AND-276), read from
   * `list_products`. New products start with an empty list; historical configurations are preserved.
   */
  readonly releaseArtifacts: readonly string[];
}

export const COMPONENT_KINDS = ["android", "macos", "web", "server", "shared", "other"] as const;
export type ComponentKind = (typeof COMPONENT_KINDS)[number];

export interface Component {
  readonly defaultBuilderAccountId?: string;
  readonly id: string;
  readonly productId: string;
  readonly name: string;
  readonly kind: ComponentKind;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Set when the module is retired; existing items still resolve it. */
  readonly archivedAt?: string;
}

export interface WorkItem {
  collaboration?: {sent:number;received:number;blocking:number};
  readonly revision?: number;
  readonly contentVersion?: number;
  readonly heldFrom?: WorkItemStatus;
  readonly executionDisposition?: string;
  readonly transitionDecisions?: readonly {to:WorkItemStatus;reason:string;allowed:boolean;code:string}[];
  /** Server-computed rights for the signed-in person; acceptance is separate from operation. */
  readonly access?: { readonly canOperate: boolean; readonly canVerify: boolean; readonly canRequestCollaboration?:boolean;
    /** Present when the item is readable only through an active collaboration request. */
    readonly readOnlySource?: { readonly productName: string } };
  readonly hasProcessingRound?: boolean;
  readonly deliveryBasis?: "no_release" | "release_required" | "unknown";
  readonly deliveryProgress?: import("@missiongo/domain").WorkItemSnapshot["deliveryProgress"];
  /** A migrated original is permanently read-only. */
  readonly transferred?: boolean;
  readonly transferredFrom?: { readonly key: string; readonly productId: string };
  readonly transferredTo?: { readonly key: string; readonly productId: string };
  readonly builderAccountId?: string;
  readonly builderName?: string;
  readonly builderNeedsReassignment?: boolean;
  readonly builderHandover?: { readonly id: string; readonly status: "stopping" | "blocked" | "completed";
    readonly reason: string; readonly targetAccountId: string | null; readonly canTakeOver: boolean };
  readonly id: string;
  readonly key: string;
  readonly productId: string;
  readonly sourceComponentId?: string;
  readonly affectedComponentIds: readonly string[];
  readonly areaId?: string;
  readonly type: WorkItemType;
  readonly priority: WorkItemPriority;
  readonly status: WorkItemStatus;
  readonly verificationReturn?: { readonly at: string; readonly note?: string };
  readonly title: string;
  readonly description: string;
  readonly report?: WorkItemReport;
  readonly diagnosticSummary: WorkItemDiagnosticSummary;
  readonly environment?: WorkItemEnvironment;
  readonly attachments: readonly WorkItemAttachment[];
  /** The item this one was split off from (AND-50). */
  readonly derivedFrom?: WorkItemReference;
  /** Items split off from this one. Absent when there are none. */
  readonly derivedItems?: readonly WorkItemReference[];
  /** Who created it (AND-67). Absent when the creation was never attributed. */
  readonly createdBy?: WorkItemCreator;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkItemListRow extends Omit<WorkItem,"description"|"report"|"attachments"|"diagnosticSummary"> {
  readonly projection: "list";
  readonly listSummary: import("@missiongo/domain").WorkItemListRow["listSummary"];
}
export type WorkItemRow = WorkItem | WorkItemListRow;
export function isItemListRow(item: WorkItemRow): item is WorkItemListRow {
  return "projection" in item && item.projection === "list";
}

export interface WorkItemReference {
  readonly key: string;
  readonly title: string;
  readonly status: WorkItemStatus;
}

export type ActorKind = "human" | "agent" | "system";

/** Mirrors WorkItemCreator in packages/domain: a person, an SDK token, or an AI client. */
export type WorkItemCreator =
  | { readonly kind: "human"; readonly accountId: string; readonly name?: string }
  | { readonly kind: "sdk"; readonly name?: string }
  | {
    readonly kind: "agent";
    readonly name?: string;
    readonly accountId?: string;
    readonly clientId?: string;
    readonly clientName?: string;
    readonly agentName?: string;
  };

export interface WorkItemEvent {
  readonly historySourceKey?: string;
  readonly id: string;
  readonly itemKey: string;
  readonly eventType: string;
  readonly actorKind: ActorKind;
  readonly fromStatus?: WorkItemStatus;
  readonly toStatus?: WorkItemStatus;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Present on agent writes: which account authorized it and through which client. */
  readonly accountId?: string;
  readonly clientId?: string;
  /** The client's registered name, decoded server-side from clientId. Not self-reported. */
  readonly clientName?: string;
  /** What the account behind accountId calls itself. Resolved server-side, not stored. */
  readonly accountName?: string;
  readonly executionId?: string;
  readonly createdAt: string;
}

export type CommentBodyKind = "structured" | "free";

export interface WorkItemComment extends CommentDiscussion {
  readonly historySourceKey?: string;
  readonly id: string;
  readonly itemKey: string;
  readonly actorKind: ActorKind;
  readonly bodyKind: CommentBodyKind;
  readonly body: Readonly<Record<string, unknown>>;
  readonly accountId?: string;
  readonly clientId?: string;
  readonly accountName?: string;
  readonly createdAt: string;
  readonly withdrawnAt?: string;
  readonly withdrawnBy?: string;
}

export interface CreateWorkItemInput {
  /** Correlates only the files submitted with this creation operation. */
  readonly creationUploadId?: string;
  readonly productId: string;
  readonly status?: "inbox" | "ready";
  readonly builderAccountId?: string;
  readonly sourceComponentId?: string;
  readonly affectedComponentIds?: readonly string[];
  readonly type: WorkItemType;
  readonly priority: WorkItemPriority;
  readonly title: string;
  readonly description: string;
  readonly report?: WorkItemReport;
  readonly environment?: WorkItemEnvironment;
}

export interface UpdateWorkItemInput {
  readonly title?: string;
  readonly description?: string;
  readonly report?: WorkItemReport;
  readonly type?: WorkItemType;
  readonly priority?: WorkItemPriority;
  readonly sourceComponentId?: string | null;
  readonly affectedComponentIds?: readonly string[];
  readonly environment?: WorkItemEnvironment | null;
}

export interface TransitionAction {
  readonly label: string;
  readonly to: WorkItemStatus;
  readonly reason:
    | "triaged"
    | "claim"
    | "request_human_input"
    | "resume"
    | "resolution_submitted"
    | "release_verified"
    | "non_release_submitted"
    | "verification_passed"
    | "verification_failed"
    | "released"
    | "reopened"
    | "restored"
    | "cancelled"
    | "manual_override";
  readonly tone?: "primary" | "positive" | "danger";
}

export interface SdkToken {
  readonly id: string;
  readonly name: string;
  readonly productId: string;
  readonly platform: "android";
  readonly sourceComponentId?: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly lastUsedAt?: string;
  readonly createdAt: string;
}

/** The plaintext token is returned once, at creation, and never stored client-side. */
export interface CreatedSdkToken extends SdkToken {
  readonly token: string;
}

/** One model a Mac's agent offers, as that Mac reported it (AND-130). */
export interface NodeAgentModel {
  readonly id: string;
  readonly label: string;
  /** The vendor the agent listed the model under; absent when it has no such grouping. */
  readonly provider?: string;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly isDefault?: boolean;
}

export interface NodeAgentReport {
  readonly planApprovalProtocol?: number;
  readonly repositoryScopeProtocol?: number;
  readonly modes?: readonly AgentModeCapability[];
  readonly kind: AgentKind;
  readonly version?: string;
  /** Absent: this Mac's client cannot choose a model or change a running session. */
  readonly models?: readonly NodeAgentModel[];
  /**
   * Whether the machine says this agent can take work (AND-151). Absent from an
   * older client, which the server treats as ready.
   */
  readonly ready?: boolean;
  /** The machine's own wording for why it is paused; only present with `ready: false`. */
  readonly unavailableReason?: string;
}

/** Where the dispatch dialog starts for this account (AND-130). */
export interface DispatchDefaults {
  readonly nodeId?: string;
  readonly agentKind?: AgentKind;
  readonly agents: Partial<Record<AgentKind, { readonly mode?: string; readonly model?: string; readonly effort?: string }>>;
}

/** A conversation's mode, model and effort, and any change still on its way. */
export interface AgentSessionSettings {
  /** External sessions advertise individual controls; absent means a legacy dispatch. */
  readonly supportedFields?: readonly ("mode" | "model" | "effort")[];
  readonly unavailableReason?: "connect" | "upgrade" | "source";
  readonly applyOn?: "next_reply" | "idle";

  readonly mode: string;
  readonly model?: string;
  readonly effort?: string;
  /** Host of the custom endpoint the agent's requests go to; absent = official API (AND-161). */
  readonly modelEndpoint?: string;
  readonly requiresImplementationMode?: boolean;
  readonly requestedMode?: string;
  readonly requestedModel?: string;
  readonly requestedEffort?: string;
  readonly pending?: { readonly revision: number; readonly mode?: string; readonly model?: string; readonly effort?: string };
  readonly error?: string;
  readonly adjustable: boolean;
}

/**
 * Where a product's checkout lives on one machine. `productKey` travels with the
 * mapping so a node row can name the product without the product list, which the
 * settings panel has but the dispatch dialog does not always.
 */
export interface NodeRepoMapping {
  readonly productId: string;
  readonly productKey: string;
  readonly repoPath: string;
}

/**
 * A checkout the machine reported it can already work in, newest use first.
 *
 * A convenience for choosing a mapping, never a permission: the machine reports
 * where it has been opened, and a person still decides which product lives
 * there. `name` is the directory name only — the machine deliberately does not
 * report git remotes, so it is all the matching has to go on.
 */
export interface RepoCandidate {
  readonly path: string;
  readonly name: string;
  readonly lastUsedAt?: string;
}

/**
 * A developer machine that pulls dispatched work. `online` is the server's
 * verdict rather than something derived here: it owns the heartbeat window, and
 * a clock skewed on this device must not make a silent machine look reachable.
 */
export interface DispatchNode {
  readonly mappedRepositoryIds?: readonly string[];
  readonly supportsFreeSessions?: boolean;
  readonly supportsChatAttachments?: boolean;
  readonly id: string;
  /** What to call the machine everywhere: the nickname when one is set, the device name otherwise. */
  readonly name: string;
  /** What the Mac calls itself; the fallback, and what the nickname field shows as its placeholder. */
  readonly deviceName: string;
  /** The one name somebody chose, from this console or the macOS client. Absent when unset. */
  readonly nickname?: string;
  readonly hostname?: string;
  readonly agents: readonly NodeAgentReport[];
  readonly repos: readonly NodeRepoMapping[];
  /** Empty until the machine's first heartbeat on a build that reports them. */
  readonly repoCandidates: readonly RepoCandidate[];
  readonly lastSeenAt?: string;
  readonly online: boolean;
  readonly revokedAt?: string;
  readonly createdAt: string;
}

/**
 * One hand-off: the items, the machine, and what it was asked to start. The
 * status here is the session's, never the items' — those still move only when
 * the session claims them.
 */
export interface FreeSessionConfig {
  productId: string; nodeId: string; agentKind: AgentKind; mode: string; model?: string; effort?: string; saveAsDefault?: boolean;
  nodeName?: string; canAttach?: boolean;
}

export interface Dispatch {
  readonly productId?: string;
  readonly initialText?: string;
  readonly startReady?: boolean;
  readonly id: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly agentKind: AgentKind;
  readonly mode: string;
  readonly model?: string;
  readonly effort?: string;
  readonly status: DispatchStatus;
  readonly itemKeys: readonly string[];
  readonly sessionName?: string;
  readonly sessionUrl?: string;
  readonly agentSessionId?: string;
  readonly error?: string;
  readonly failureCode?: string;
  readonly failureStage?: string;
  readonly diagnosticSnapshot?: {
    readonly nodeClientVersion?: string;
    readonly agentVersion?: string;
    readonly skill?: { readonly localVersion?: string; readonly expectedVersion?: string; readonly syncState?: string };
    readonly resource?: { readonly pid?: number; readonly openFiles?: number; readonly softLimit?: number; readonly status?: string; readonly reason?: string };
  };
  readonly createdAt: string;
  readonly deliveredAt?: string;
  readonly completedAt?: string;
  readonly archivedAt?: string;
}

export interface DispatchHealthGroup {
  readonly key: string;
  readonly total: number;
  readonly failed: number;
  readonly failureRate: number;
}

export interface DispatchHealthSnapshot {
  readonly windowDays: number;
  readonly total: number;
  readonly launched: number;
  readonly failed: number;
  readonly failureRate: number;
  readonly groups: {
    readonly nodes: readonly DispatchHealthGroup[];
    readonly agents: readonly DispatchHealthGroup[];
    readonly versions: readonly DispatchHealthGroup[];
    readonly codes: readonly DispatchHealthGroup[];
  };
  readonly recentFailures: readonly Dispatch[];
}

export type AgentSessionStatus = "active" | "idle" | "suspended" | "stalled" | "unavailable" | "failed";
export type AgentSessionReplyBlockedReason =
  | "starting"
  | "work_finished"
  | "archived"
  | "source_archived"
  | "node_revoked"
  | "operate_permission"
  | "ai_permission"
  | "external_native_unavailable"
  | "external_progress_only";

export interface AgentSessionQuestion {
  readonly header?: string;
  readonly title: string;
  /** The full ask behind a short `title`, e.g. an OpenCode form description. */
  readonly detail?: string;
  readonly options?: readonly string[];
  readonly multiSelect?: boolean;
  /** Reply key when a field's answer is matched on something other than its title. */
  readonly key?: string;
  /** Non-choice control; absent means a choice built from `options`. */
  readonly kind?: "text" | "number" | "boolean";
  readonly placeholder?: string;
  /** The question also takes an answer outside its options. */
  readonly custom?: boolean;
  /** What was picked, once this question's reply was delivered. The controls
   * disable and the chosen option stays highlighted, so an answered card no
   * longer reads as a fresh ask (AND-227). */
  readonly answered?: string;
  /** The ask disappeared without an answer — OpenCode auto-approved or
   * dismissed it at the source. Not drawn at all: the console drops the card
   * rather than leaving a dead ask that reads as still waiting (AND-239). */
  readonly withdrawn?: boolean;
}

export interface AgentSessionActivity {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly startedAt?: string;
  readonly wait?: { readonly kind: "tool" | "ci"; readonly at: string; readonly url?: string; readonly status?: string };
}

export interface AgentSessionTurnState {
  readonly replyReadiness?: { readonly state: "ready" | "occupied" | "unknown"; readonly checkedAt: string };
  readonly codexRecovery?: string;
  readonly connectionCheckRequestedAt?: string;
  readonly observedAt?: string;
  readonly waitingActivityAt?: string | null;
  readonly lastProgressAt?: string;
  readonly turnActive?: boolean;
  readonly waitingForInput?: boolean;
  readonly turnStartedAt?: string;
  readonly lastOutputAt?: string;
  readonly thinkingStartedAt?: string;
  readonly thinkingTokens?: number;
  readonly thinkingDurationSeconds?: number;
}

export interface AgentSessionMessage {
  /** Client read-only marker for cached questions absent from currentRequests. */
  readonly historical?: boolean;
  readonly id: string;
  readonly sourceId: string;
  readonly clientMessageId?: string;
  readonly turnId?: string;
  readonly role: "user" | "agent" | "plan";
  readonly phase?: string;
  readonly text: string;
  readonly occurredAt: string;
  readonly questions?: readonly AgentSessionQuestion[];
}

export interface AgentSessionCommand {
  readonly id: string;
  /** Persisted source association; delivery alone is not execution evidence. */
  readonly sourceMessageId?: string;
  readonly kind: "message" | "interrupt";
  readonly text: string;
  readonly attachments?: readonly AgentSessionAttachment[];
  readonly turnId?: string;
  readonly stopConfirmed?: boolean;
  readonly status: "queued" | "delivering" | "delivery_unknown" | "delivered" | "failed" | "cancelled";
  readonly error?: string;
  readonly createdAt: string;
  readonly deliveredAt?: string;
  readonly cancelledAt?: string;
}

export type AgentPlanApprovalResult = AgentSessionCommand | { readonly approved: true; readonly revision: string; readonly continuationQueued: boolean; readonly continuationPending?: boolean };

export interface AgentSessionAttachment {
  readonly id: string;
  readonly filename: string;
  readonly kind: "image" | "video" | "document" | "log";
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface DocumentPlanApprovalState {
  readonly code: "ready_to_restore" | "restored" | "already_approved" | "evidence_missing" | "history_incomplete"
    | "scope_changed" | "source_conflict" | "identity_unavailable" | "no_document";
  readonly documentId?: string; readonly revision?: string;
}
export interface AgentSession {
  readonly recoveryNode?: {name:string; online:boolean};
  readonly sessionPurpose?: "integration";
  readonly developmentReview?: {required: boolean; unavailable?: boolean; activeTaskId?: string; records: import("@missiongo/domain").DevelopmentReviewEvidence[]} | undefined;
  readonly performanceTurns?: readonly {commandId:string;turnId:string}[];
  readonly documentPlanApproval?: DocumentPlanApprovalState;
  readonly canRecoverPlanApproval?: boolean;
  readonly hasPlanRecords?: boolean;
  readonly progressReports?: ReadonlyArray<{ id: string; text: string; occurredAt: string }>;
  readonly progressHistory?: {readonly nextCursor?: string};
  readonly history?: { readonly nextCursor?: string; readonly error?: string };
  readonly planApproval?: { readonly documentId?: string; readonly revision: string; readonly reason: string; readonly plan?: string; readonly validation?: string; readonly itemKeys?: readonly string[] } | undefined;
  readonly implementationPlan?: { readonly documentId?: string; readonly revision: string; readonly plan: string; readonly validation: string;
    readonly submittedAt?: string; readonly approvedAt?: string;
    readonly itemKeys: readonly string[]; readonly approved: boolean; readonly valid: boolean };
  readonly canApprovePlan?: boolean;
  readonly planApprovalState?: { readonly approved: true; readonly revision: string; readonly continuationQueued: boolean; readonly continuationPending?: boolean };
  readonly planApprovalStatus?: { readonly code: string; readonly detail?: string };
  readonly nativeConnection?: ExternalNativeConnection;
  readonly managedExecution?: { id: string; runId: string; stageId: string; generation: number; role: string; state: string; stopRequested: boolean };
  readonly source?: "dispatch" | "external";
  readonly approvalOnly?: boolean;
  readonly progressStatus?: "working" | "waiting_for_input" | "blocked" | "completed" | "failed";
  readonly lastReportedAt?: string;
  readonly refKind?: "native" | "tracking";
  readonly id: string;
  readonly dispatchId?: string;
  readonly agentKind: AgentKind | "other";
  readonly status: AgentSessionStatus;
  readonly lastError?: string;
  readonly failure?: CodexSessionFailure;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  readonly archivedSource?: "missiongo" | "source";
  readonly messages: readonly AgentSessionMessage[];
  readonly currentRequests?: readonly AgentSessionMessage[];
  readonly attachmentMessages?: readonly {
    readonly commandId: string;
    readonly text: string;
    readonly createdAt: string;
    readonly status: AgentSessionCommand["status"];
    readonly attachments: readonly AgentSessionAttachment[];
  }[];
  readonly activities: readonly AgentSessionActivity[];
  readonly turnState?: AgentSessionTurnState;
  readonly command?: AgentSessionCommand;
  readonly stopCommand?: AgentSessionCommand;
  readonly approval?: AgentApproval;
  readonly canReply: boolean;
  readonly canResolveDelivery: boolean;
  readonly canAttach?: boolean;
  readonly replyBlockedReason?: AgentSessionReplyBlockedReason;
}

export interface AgentHistoryPage {
  readonly status: "pending" | "ready" | "failed";
  readonly messages: readonly AgentSessionMessage[];
  readonly nextCursor?: string;
  readonly error?: string;
}

export interface AgentSessionSummary {
  readonly favorite?: boolean;
  readonly sessionPurpose?: "integration";
  readonly waitingForPermission?: boolean;
  readonly productId?: string;
  readonly initialText?: string;
  readonly startRequestKey?: string;
  readonly startReady?: boolean;
  readonly relatedSessionIds?: readonly string[];
  readonly nativeConnection?: ExternalNativeConnection;
  readonly canConnectNative?: boolean;
  readonly canRegisterNative?: boolean;
  readonly canDisconnectNative?: boolean;
  readonly source?: "dispatch" | "external";
  readonly approvalOnly?: boolean;
  readonly progressStatus?: "working" | "waiting_for_input" | "blocked" | "completed" | "failed";
  readonly lastReportedAt?: string;
  readonly refKind?: "native" | "tracking";
  readonly id: string;
  readonly agentSessionId?: string;
  readonly dispatchId?: string;
  readonly agentKind: AgentKind | "other";
  readonly status: AgentSessionStatus;
  readonly lastError?: string;
  readonly failure?: CodexSessionFailure;
  readonly updatedAt: string;
  /** Last user-visible activity; unlike updatedAt, unchanged mirror polls do not move it. */
  readonly activityAt?: string;
  readonly archivedAt?: string;
  readonly archivedSource?: "missiongo" | "source";
  readonly nodeName: string;
  readonly nodeConnectionState?: "online" | "unstable" | "offline";
  readonly nodeLastSeenAt?: string;
  readonly nodeRevoked: boolean;
  readonly mode: string;
  readonly dispatchStatus: DispatchStatus | "external";
  readonly dispatchResultRejected?: boolean;
  /** Which dispatch on these items this is; absent for sessions MissionGo did not dispatch. */
  readonly round?: number;
  readonly sessionName?: string;
  readonly sessionUrl?: string;
  readonly createdAt: string;
  readonly items: readonly {
    readonly key: string;
    readonly title: string;
    readonly productId: string;
  }[];
  readonly latestMessage?: Pick<AgentSessionMessage, "role" | "text">;
  readonly command?: AgentSessionCommand;
  readonly stopCommand?: AgentSessionCommand;
  readonly approval?: AgentApproval;
  readonly activities: readonly AgentSessionActivity[];
  readonly turnState?: AgentSessionTurnState;
  readonly canReply: boolean;
  readonly replyBlockedReason?: AgentSessionReplyBlockedReason;
  readonly attention: {
    readonly state: "pending" | "needed" | "not_needed";
    readonly kind?: "answer" | "approval" | "action" | "instruction" | "uncertain";
    readonly reason?: string;
    readonly model?: string;
    readonly revision?: string;
    readonly dismissed?: boolean;
    readonly deliveryOnly?: boolean;
    readonly handledByDelivery?: boolean;
  };
  readonly planApprovalPending?: boolean;
  readonly needsAttention: boolean;
  /** Compatibility alias for older clients; prefer needsAttention. */
  readonly waitingForReply: boolean;
  readonly canRetry: boolean;
  readonly canStop: boolean;
  readonly canArchive: boolean;
  readonly nodeId?: string;
  readonly settings: AgentSessionSettings;
  /** Server-side, per account: something to look at arrived since this conversation was last opened. */
  readonly unread: boolean;
  /** The unread clock value; marking read sends it back so later arrivals stay unread. */
  readonly unreadAt?: string;
}

export interface ExternalNativeConnection {
  readonly waitingSince?: string;
  readonly automatic?: boolean;
  readonly state: "pending" | "connected" | "unavailable" | "disconnected";
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly lastSyncedAt?: string;
}

export interface AgentApproval {
  readonly id: string;
  readonly kind: "manual" | "auto";
  readonly status: string;
  readonly turnId: string;
  readonly action: string;
  readonly reason?: string;
  readonly startedAtMs: number;
  /** Distinguishes questions and confirmations from permission prompts (AND-408); absent on legacy rows. */
  readonly requestKind?: "question" | "permission" | "confirmation";
  readonly options?: readonly {
    readonly id: string;
    readonly kind: "once" | "turn" | "session" | "always" | "choice" | "rule" | "networkAllow" | "networkDeny" | "decline" | "cancel";
    readonly detail?: string;
    readonly label?: string;
  }[];
  readonly decision?: string;
  readonly retryId?: string;
  readonly retryStatus?: "queued" | "delivering" | "delivered" | "restored" | "failed";
  readonly retryError?: string;
}

export interface CreateDispatchInput {
  readonly repositoryIds?: string[];
  readonly saveAsDefault?: boolean;
  readonly nodeId: string;
  readonly agentKind: AgentKind;
  readonly mode: string;
  /** Absent: the Mac's own configured model and effort. */
  readonly model?: string;
  readonly effort?: string;
  readonly itemKeys: readonly string[];
  /**
   * Dispatch even though some of these items were already sent and not yet
   * claimed. Only set after a person has said the earlier session is gone: the
   * server otherwise refuses, because two sessions would start on one item.
   */
  readonly force?: boolean;
  readonly idempotencyKey?: string;
}

/**
 * An item's newest hand-off, whatever status the item has now, so the list row
 * can say which machine and agent the work went to (AND-216). `active` is the
 * separate, conflict-checking subset.
 */
export interface ItemDispatchSummary {
  readonly claimed?: boolean;
  readonly sessionStatus?: AgentSessionStatus;
  readonly waitingForInput?: boolean;
  readonly dispatchId: string;
  readonly itemKey: string;
  readonly nodeName: string;
  readonly agentKind: AgentKind;
  readonly status: Extract<DispatchStatus, "queued" | "delivered" | "launched" | "failed">;
  readonly createdAt: string;
  readonly agentSessionId?: string;
  readonly itemStatus?: WorkItemStatus;
  readonly issue?: { readonly kind: "dispatch" | "execution" | "synchronization"; readonly reason?: string };
}

/** An in-progress item's dispatch origin: the agent whose session claimed it. */
export interface ItemDispatchHandler {
  readonly dispatchId: string;
  readonly itemKey: string;
  readonly nodeName: string;
  readonly agentKind: AgentKind;
  readonly createdAt: string;
}

/** The subset that can still start or already represents an unclaimed session. */
export interface ActiveDispatch extends Omit<ItemDispatchSummary, "status"> {
  readonly status: Extract<DispatchStatus, "queued" | "delivered" | "launched">;
}

export interface RedispatchEligibility {
  readonly takeoverWarnings?: readonly {itemKey:string;executionId:string}[];
  readonly allowed: boolean;
  readonly requiresConfirmation: boolean;
  readonly reason: "other_account" | "started" | "partial_batch" | "execution_unconfirmed" | "item_not_dispatchable" | null;
  readonly conflicts: readonly ActiveDispatch[];
}

export interface AgentPlanRecord {
  id:number; revision:string; keys:string[]; kind:"proposal"|"rework"; current:boolean; effective:boolean;
  scopeValid:boolean; legacy:boolean; submittedAt?:string; pending?:boolean; currentValid?:boolean; summary?:string;
  approval?:{approvedAt:string;source:string;documentDecision?:{acceptedAt:string;recordedAt:string;displaySourceId:string;acceptanceSourceId:string;evidenceDigest:string}}; documentId?:string; version?:number;
  rounds?:{key:string;number:number}[]; sha256?:string; parentDocumentId?:string; parentApproved?:boolean;
  plan?:string; validation?:string; markdown?:string;
}
export interface AgentPlanRecordsPage { records:AgentPlanRecord[]; historyIncomplete:boolean; nextBefore?:number; hasHistory?:boolean }
