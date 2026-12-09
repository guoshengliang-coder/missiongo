import { isNativePlanRequest } from "./native-plan-approval.js";
import { ImplementationPlans, planDigest, type ImplementationPlanState } from "./implementation-plans.js";
import type { MissionGoDatabase } from "./storage/database.js";
import { createHash } from "node:crypto";

import type { AgentApproval } from "./agent-approval-store.js";
import type { AgentSessionAttention, AgentSessionListItem, AgentSessionSnapshot } from "./agent-session-store.js";
import { conflict } from "./errors.js";

export type PlanApprovalStatusCode = "ready" | "connection_unavailable" | "reply_unavailable" | "running"
  | "content_unavailable" | "permission_required" | "reply_pending" | "not_approval" | "dismissed" | "awaiting_source" | "approved";
export type PlanApprovalBlockReason = Extract<PlanApprovalStatusCode, "connection_unavailable" | "reply_pending" | "dismissed">;
export interface PlanApprovalOffer {
  readonly revision: string;
  readonly reason: string;
  readonly plan?: string;
  readonly validation?: string;
  readonly itemKeys?: readonly string[];
}
export interface PlanApprovalAssessment {
  readonly status: { readonly code: PlanApprovalStatusCode };
  readonly offer?: PlanApprovalOffer;
}

type Session = AgentSessionSnapshot & { readonly canReply: boolean; readonly approval?: AgentApproval; readonly attention: AgentSessionAttention; readonly canApprovePlan?: boolean; readonly planHasLaterAttachments?: boolean };
type ListSession = AgentSessionListItem & {approval?: AgentApproval};
interface ListAttentionContext {
  proposal?: ImplementationPlanState;
  user?: {position:number;occurredAt:string};
  source?: {position:number;phase:string};
}
const sourceApprovalPending = (request: AgentApproval | undefined) => Boolean(request && (request.kind === "manual"
  ? request.status === "pending" && !request.decision || ["unavailable", "reconnecting"].includes(request.status)
  : request.status === "denied" && (!request.retryId || request.retryStatus === "failed")));

export const fixedPlanNeutralReplies = [
  "批准", "同意", "继续", "继续进行", "你继续进行", "继续开工", "立即开工",
  "那要如何继续推进", "那要如何继续推进？", "那要如何继续推进?",
];

/** Attention is a reminder, never authority to turn ordinary prose into a proposal. */
export class PlanApprovalService {
  private readonly approvedRequests = new Map<string, string>();
  private readonly plans: ImplementationPlans | undefined;
  constructor(private readonly database?: MissionGoDatabase, private readonly verifyRepositoryScope?: (itemKey: string) => void) {
    this.plans = database ? new ImplementationPlans(database) : undefined;
  }

  private identity(session: Pick<AgentSessionSnapshot, "id" | "dispatchId">): string {
    if(session.dispatchId) return `dispatch:${session.dispatchId}`;
    const external=this.database?.connection.prepare("SELECT client_id,agent_kind,ref_kind,session_ref FROM external_agent_sessions WHERE id=?")
      .get(session.id) as {client_id:string;agent_kind:string;ref_kind:string;session_ref:string}|undefined;
    return external ? `native:${external.client_id}:${external.agent_kind}:${external.ref_kind}:${external.session_ref}` : `session:${session.id}`;
  }
  private owner(session: Pick<AgentSessionSnapshot, "id">): string | undefined {
    return (this.database?.connection.prepare(`SELECT d.account_id FROM agent_sessions s JOIN dispatches d ON d.id=s.dispatch_id WHERE s.id=?
      UNION ALL SELECT account_id FROM external_agent_sessions WHERE id=? LIMIT 1`).get(session.id,session.id) as {account_id:string}|undefined)?.account_id;
  }
  private planHash(session: Session): string {
    const last = [...session.messages].reverse().find(message => message.role !== "user");
    return planDigest(last?.text ?? "");
  }

  registered(session: Pick<AgentSessionSnapshot, "id" | "dispatchId" | "agentKind">) {
    const owner = this.owner(session);
    const proposal = owner ? this.plans?.proposal(owner,this.identity(session)) : undefined;
    // Keep historical human decisions readable, but never revive an unapproved
    // proposal inferred only by the attention classifier.
    if (proposal?.origin === "attention" && !proposal.approvedAt) return undefined;
    if (proposal?.origin === "native" && !proposal.approvedAt && proposal.nativeSourceId) {
      const source = session.dispatchId
        ? this.database?.connection.prepare("SELECT role,phase,source_id AS sourceId FROM agent_session_messages WHERE session_id=? AND source_id=?")
          .get(session.id,proposal.nativeSourceId)
        : this.database?.connection.prepare("SELECT json_extract(payload_json,'$.role') AS role,json_extract(payload_json,'$.phase') AS phase,source_id AS sourceId FROM external_native_messages WHERE session_id=? AND source_id=?")
          .get(session.id,proposal.nativeSourceId);
      if (source && !isNativePlanRequest(session.agentKind,source as {role:string;phase?:string;sourceId?:string})) return undefined;
    }
    return proposal;
  }

  /** List polls use saved proposal metadata and the latest message, never full histories. */
  withAttention<T extends ListSession>(session: T, context?: ListAttentionContext): T {
    if (session.attention.kind !== "approval" || session.attention.state !== "needed") return session;
    if (sourceApprovalPending(session.approval)) return session;
    const proposal = context ? context.proposal : this.registered(session);
    const input = session.command;
    const newerInput = input?.kind === "message"
      && !["failed", "cancelled"].includes(input.status) && proposal?.requestedAt
      && Date.parse(input.createdAt) > Date.parse(proposal.requestedAt);
    // Metadata-only checks keep a native follow-up from reviving a saved offer
    // after its answering Agent message becomes the newest list message.
    const table = session.source === "external" ? "external_native_messages" : "agent_session_messages";
    const role = session.source === "external" ? "json_extract(payload_json,'$.role')" : "role";
    const occurred = session.source === "external" ? "json_extract(payload_json,'$.occurredAt')" : "occurred_at";
    const phase = session.source === "external" ? "json_extract(payload_json,'$.phase')" : "phase";
    const user = context ? context.user : proposal && this.database?.connection.prepare(`SELECT position,${occurred} AS occurredAt FROM ${table}
      WHERE session_id=? AND ${role}='user' ORDER BY position DESC LIMIT 1`).get(session.id) as {position:number;occurredAt:string}|undefined;
    const source = context ? context.source : proposal?.nativeSourceId ? this.database?.connection.prepare(`SELECT position,${phase} AS phase FROM ${table}
      WHERE session_id=? AND source_id=?`).get(session.id,proposal.nativeSourceId) as {position:number;phase:string}|undefined : undefined;
    const changed = source?.phase === "plan_declined" || user && (source ? user.position > source.position
      : proposal?.requestedAt && Date.parse(user.occurredAt) > Date.parse(proposal.requestedAt));
    if (!session.archivedAt && !newerInput && !changed && session.latestMessage?.role !== "user"
      && (proposal?.valid && !proposal.approved || !proposal && isNativePlanRequest(session.agentKind, session.latestMessage))) return { ...session, planApprovalPending: true };
    if (proposal?.approved) return { ...session, needsAttention: false, waitingForReply: false,
      attention: { state: "not_needed", ...(session.attention.revision ? {revision:session.attention.revision} : {}) } };
    return { ...session, attention: { ...session.attention, kind: "uncertain",
      reason: "请核对会话是否还需处理；当前没有可审阅的方案批准请求。" } };
  }

  /** The account feed already owns its summaries. Batch only the metadata used
   * above; do not load or cache readable plan/document bodies for list badges. */
  withAttentionForSessions<T extends ListSession>(accountId: string, sessions: readonly T[]): T[] {
    const candidates = sessions.filter(session => session.attention.kind === "approval" && session.attention.state === "needed" && !sourceApprovalPending(session.approval));
    if (!candidates.length || !this.database || !this.plans) return sessions.map(session => this.withAttention(session));
    const selected = JSON.stringify(candidates.map(session => session.id));
    const identities = new Map((this.database.connection.prepare(`SELECT s.id,'dispatch:'||s.dispatch_id AS identity
      FROM agent_sessions s JOIN dispatches d ON d.id=s.dispatch_id WHERE d.account_id=? AND s.id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT id,'native:'||client_id||':'||agent_kind||':'||ref_kind||':'||session_ref
      FROM external_agent_sessions WHERE account_id=? AND id IN (SELECT value FROM json_each(?))`)
      .all(accountId,selected,accountId,selected) as {id:string;identity:string}[]).map(row => [row.id,row.identity]));
    const states = this.plans.listStates(accountId,[...identities.values()]);
    const contexts = new Map<string,ListAttentionContext>();
    for (const session of candidates) {
      const proposal = states.get(identities.get(session.id) ?? "");
      contexts.set(session.id, proposal ? {proposal} : {});
    }
    for (const external of [false,true]) {
      const targets = candidates.filter(session => (session.source === "external") === external && contexts.get(session.id)?.proposal)
        .map(session => ({id:session.id,sourceId:contexts.get(session.id)!.proposal!.nativeSourceId ?? null}));
      if (!targets.length) continue;
      const table = external ? "external_native_messages" : "agent_session_messages";
      const role = (alias:string) => external ? `json_extract(${alias}.payload_json,'$.role')` : `${alias}.role`;
      const phase = external ? "json_extract(s.payload_json,'$.phase')" : "s.phase";
      const occurred = external ? "json_extract(u.payload_json,'$.occurredAt')" : "u.occurred_at";
      const rows = this.database.connection.prepare(`SELECT json_extract(q.value,'$.id') AS id,
        u.position AS user_position,${occurred} AS occurred_at,s.position AS source_position,${phase} AS phase,
        ${role("s")} AS role,s.source_id FROM json_each(?) q
        LEFT JOIN ${table} u ON u.rowid=(SELECT m.rowid FROM ${table} m
          WHERE m.session_id=json_extract(q.value,'$.id') AND ${role("m")}='user' ORDER BY m.position DESC LIMIT 1)
        LEFT JOIN ${table} s ON s.session_id=json_extract(q.value,'$.id') AND s.source_id=json_extract(q.value,'$.sourceId')`)
        .all(JSON.stringify(targets)) as {id:string;user_position:number|null;occurred_at:string;source_position:number|null;phase:string;role:string;source_id:string}[];
      const byId = new Map(rows.map(row => [row.id,row]));
      for (const session of candidates.filter(session => (session.source === "external") === external)) {
        const context = contexts.get(session.id)!;
        const proposal = context.proposal, row = byId.get(session.id);
        if (!proposal) continue;
        if (proposal.origin === "attention" && !proposal.approvedAt || proposal.origin === "native" && !proposal.approvedAt
          && row?.source_position !== undefined && row.source_position !== null
          && !isNativePlanRequest(session.agentKind,{role:row.role,phase:row.phase,sourceId:row.source_id})) {
          delete context.proposal;
          continue;
        }
        if (row?.user_position !== undefined && row.user_position !== null) context.user = {position:row.user_position,occurredAt:row.occurred_at};
        if (row?.source_position !== undefined && row.source_position !== null) context.source = {position:row.source_position,phase:row.phase};
      }
    }
    return sessions.map(session => this.withAttention(session,contexts.get(session.id)));
  }

  /** Readable proposal survives approval, disconnection and scope changes. */
  content(session: Session) {
    const proposal = this.registered(session);
    return proposal ? { revision: proposal.revision, itemKeys: proposal.keys,
      plan: proposal.plan, validation: proposal.validation, ...(proposal.documentId ? {documentId:proposal.documentId} : {}),
      submittedAt: proposal.submittedAt, approvedAt: proposal.approvedAt,
      approved: proposal.approved, valid: proposal.valid } : undefined;
  }

  /** A registered plan is a domain decision, independent of its optional reply channel. */
  private independent(session: Session): boolean {
    return Boolean(this.registered(session));
  }

  private awaitingNativePlan(session: Session): boolean {
    const last=[...session.messages].reverse().find(message=>message.role!=="user");
    return session.source!=="external" && session.agentKind==="claude_code" && session.turnState.waitingForInput===true
      && last?.role==="plan" && /^(permission|request)-/.test(last.sourceId)
      && last.phase!=="plan_approved" && last.phase!=="plan_declined";
  }

  approvalState(session: Session) {
    const proposal = this.registered(session);
    if (!proposal?.approved) return undefined;
    const owner = this.owner(session)!;
    const row = this.database!.connection.prepare(`SELECT command_id FROM implementation_plan_approvals
      WHERE account_id=? AND identity_key=? AND revision=?`).get(owner,this.identity(session),proposal.revision) as {command_id:string|null}|undefined;
    const cancelled=row?.command_id && this.database!.connection.prepare(`SELECT 1 FROM agent_session_commands WHERE id=? AND status IN ('cancelled','failed')
      UNION ALL SELECT 1 FROM external_native_commands WHERE id=? AND status IN ('cancelled','failed') LIMIT 1`).get(row.command_id,row.command_id);
    const pending=this.database!.connection.prepare(`SELECT 1 FROM implementation_plan_continuations
      WHERE account_id=? AND identity_key=? AND revision=? AND state='waiting'`).get(owner,this.identity(session),proposal.revision);
    return { approved: true as const, revision: proposal.revision, continuationQueued: Boolean(row?.command_id) && !cancelled,
      ...(pending ? {continuationPending:true as const} : {}) };
  }

  assess(session: Session, unavailableReason?: PlanApprovalBlockReason): PlanApprovalAssessment {
    const attention = session.attention;
    const owner = this.owner(session);
    const prepared = this.registered(session);
    if(prepared?.approved) return {status:{code:this.independent(session) ? "approved" : "awaiting_source"}};
    const latest = session.messages.at(-1);
    // OpenCode's plan role also contains ordinary plan-mode progress. Only
    // explicit registration or the native Codex/Claude plan protocol is an offer.
    const nativePlan = isNativePlanRequest(session.agentKind, latest) ? latest : undefined;
    if (!prepared && !nativePlan) return {status:{code:"not_approval"}};
    const visiblePlan = nativePlan?.text;
    if (!(prepared?.plan ?? visiblePlan)?.trim()) return {status:{code:"content_unavailable"}};
    if (prepared && !prepared.valid) return {status:{code:"not_approval"}};
    if (prepared) {
      const source = prepared.nativeSourceId
        ? session.messages.findIndex(message => message.sourceId === prepared.nativeSourceId) : -1;
      // A fixed document stays reviewable after standalone approval or continuation
      // messages. Other input can change the scope and requires a fresh proposal.
      const preservesReview = (text: string) => Boolean(prepared.documentId)
        && fixedPlanNeutralReplies.includes(text);
      const changed = source >= 0
        ? session.messages.slice(source + 1).some(message => message.role === "user" && !preservesReview(message.text))
        : session.messages.some(message => message.role === "user" && prepared.requestedAt
          && Date.parse(message.occurredAt ?? "") > Date.parse(prepared.requestedAt!) && !preservesReview(message.text));
      const input = session.command;
      const newerInput = input?.kind === "message"
        && !["failed", "cancelled"].includes(input.status) && prepared.requestedAt
        && Date.parse(input.createdAt) > Date.parse(prepared.requestedAt)
        && (Boolean(input.attachments?.length) || input.text !== "批准" && !preservesReview(input.text));
      if (changed || newerInput || session.planHasLaterAttachments || session.messages.some(message => message.sourceId === prepared.nativeSourceId
        && message.phase === "plan_declined")) return {status:{code:"not_approval"}};
    }
    if(session.canApprovePlan===false) return {status:{code:"reply_unavailable"}};
    if (!prepared && attention.dismissed) return { status: { code: "dismissed" } };
    if (!prepared && (attention.state !== "needed" || attention.kind !== "approval")) return { status: { code: "not_approval" } };
    if (this.independent(session)) {
      if (session.archivedAt || session.managedExecution) return {status:{code:"reply_unavailable"}};
      return {status:{code:"ready"},offer:{revision:prepared!.revision,reason:"请审阅当前方案与验证目标。",plan:prepared!.plan,validation:prepared!.validation,itemKeys:prepared!.keys}};
    }
    if (unavailableReason) return { status: { code: unavailableReason } };
    if (!session.canReply || session.managedExecution || session.archivedAt) return { status: { code: "reply_unavailable" } };
    if (session.lastError || (session.nativeConnection && session.nativeConnection.state !== "connected")) return { status: { code: "connection_unavailable" } };
    // A chat reply never answers a tool permission request. Questions and
    // confirmations no longer masquerade as permissions here (AND-408); they
    // fall through to the reply checks below while the banner stays gated by
    // attention.kind in the Web console.
    if (session.approval && !["approved", "resolved"].includes(session.approval.status)
      && session.approval.requestKind !== "question" && session.approval.requestKind !== "confirmation") {
      return { status: { code: "permission_required" } };
    }
    const command = session.command;
    if (command && ["queued", "delivering", "delivery_unknown"].includes(command.status)) return { status: { code: "reply_pending" } };
    if ((session.status !== "idle" || session.turnState.turnActive === true) && !this.awaitingNativePlan(session)) return { status: { code: "running" } };
    if (owner && this.plans?.approved(owner,this.identity(session),this.planHash(session))) return { status: { code: "awaiting_source" } };
    const requestRevision = createHash("sha256").update(JSON.stringify(session.messages)).digest("hex");
    if (!this.plans && this.approvedRequests.get(session.id) === requestRevision) return { status: { code: "awaiting_source" } };
    if (command?.status === "delivered" && (!latest?.occurredAt
      || Date.parse(command.createdAt) >= Date.parse(latest.occurredAt))) return { status: { code: "awaiting_source" } };
    const revision = prepared?.revision ?? createHash("sha256").update(JSON.stringify([session.id, attention, session.messages, this.plans && session.dispatchId ? this.plans.scope(this.plans.dispatchKeys(session.dispatchId)) : null])).digest("hex");
    return { status: { code: "ready" }, offer: { revision, reason: attention.reason ?? "",...(prepared ? {plan:prepared.plan,validation:prepared.validation,itemKeys:prepared.keys} : {plan:visiblePlan!,...(session.dispatchId && this.plans ? {itemKeys:this.plans.dispatchKeys(session.dispatchId)} : {})}) } };
  }

  /** Reload and enqueue together in the caller's transaction; the queue prevents double submission. */
  approve<T>(session: Session, revision: string, enabled: boolean, enqueue: () => T, deliveryAvailable=true): T | {approved:true;revision:string;continuationQueued:boolean;continuationPending?:true} {
    const saved = this.approvalState(session);
    if (saved?.revision === revision) return saved;
    const assessment = this.assess(session);
    if (!enabled || assessment.status.code !== "ready" || assessment.offer?.revision !== revision) {
      throw conflict("agent_plan_approval_changed", "The approval request changed or is unavailable. Refresh and review the conversation before approving.");
    }
    // An explicit proposal can be approved offline. Only queue when the original channel is ready.
    const canContinue = deliveryAvailable && session.canReply && (session.status === "idle" && session.turnState.turnActive !== true || this.awaitingNativePlan(session))
      && !session.lastError && (!session.nativeConnection || session.nativeConnection.state === "connected")
      && (!session.command || !["queued","delivering","delivery_unknown"].includes(session.command.status))
      && (!session.approval || ["approved","resolved"].includes(session.approval.status));
    const result = this.independent(session) && !canContinue
      ? {approved:true as const,revision,continuationQueued:false as const} : enqueue();
    const owner = this.owner(session);
    if (owner && this.plans) {
      const prepared=this.registered(session);
      const keys = prepared?.keys ?? (session.dispatchId ? this.plans.dispatchKeys(session.dispatchId)
        : (this.database!.connection.prepare(`SELECT w.item_key AS key FROM external_agent_session_items e JOIN work_items w ON w.id=e.item_id WHERE e.session_id=?`).all(session.id) as {key:string}[]).map(row => row.key));
      const plan = prepared?.plan ?? [...session.messages].reverse().find(message=>message.role!=="user")?.text ?? "";
      this.plans.request(owner,this.identity(session),revision,{keys,plan,validation:prepared?.validation ?? "",...(!prepared ? {origin:"native" as const} : prepared.origin ? {origin:prepared.origin} : {})});
      this.plans.record({accountId:owner,identity:this.identity(session),revision,planHash:revision,keys,source:"web",validation:prepared?.validation ?? "",plan,
        ...(result && typeof result === "object" && "id" in result ? {commandId:String(result.id)} : {})});
      if (this.verifyRepositoryScope) for (const key of keys) this.verifyRepositoryScope(key);
      // Running sources continue themselves. Persist a single offline/blocked idle handoff.
      if (result && typeof result === "object" && "continuationQueued" in result && !result.continuationQueued
        && (session.status !== "active" && session.turnState.turnActive !== true || this.awaitingNativePlan(session))) {
        this.database!.connection.prepare(`INSERT OR IGNORE INTO implementation_plan_continuations
          (account_id,identity_key,revision,session_id,source_digest,requested_at,state) VALUES (?,?,?,?,?,?,'waiting')`)
          .run(owner,this.identity(session),revision,session.id,this.sourceDigest(session),new Date().toISOString());
      }
    }
    this.approvedRequests.delete(session.id);
    this.approvedRequests.set(session.id, createHash("sha256").update(JSON.stringify(session.messages)).digest("hex"));
    if (this.approvedRequests.size > 200) this.approvedRequests.delete(this.approvedRequests.keys().next().value!);
    return result && typeof result==="object" && "approved" in result ? this.approvalState(session) ?? result : result;
  }

  private sourceDigest(session: Session): string {
    const user = [...session.messages].reverse().find(message=>message.role==="user");
    const agent = [...session.messages].reverse().find(message=>message.role!=="user");
    return planDigest([user?.turnId ?? null,user?.text ?? null,agent?.role ?? null,agent?.text ?? null,agent?.phase ?? null]);
  }

  /** Called after original-node reports. Existing queues remain the delivery authority. */
  resume<T extends {id:string}>(session: Session, enabled: boolean, enqueue:()=>T): void {
    if (!this.database) return;
    this.database.transaction(()=>{
      const owner=this.owner(session), identity=this.identity(session);
      if (!owner) return;
      const pending=this.database!.connection.prepare(`SELECT revision,source_digest,requested_at FROM implementation_plan_continuations
        WHERE account_id=? AND identity_key=? AND state='waiting'`).get(owner,identity) as
        {revision:string;source_digest:string;requested_at:string}|undefined;
      if (!pending) return;
      const settle=(state:string,commandId:string|null=null)=>this.database!.connection.prepare(`UPDATE implementation_plan_continuations
        SET state=?,command_id=? WHERE account_id=? AND identity_key=? AND revision=? AND state='waiting'`)
        .run(state,commandId,owner,identity,pending.revision);
      const proposal=this.registered(session);
      const subsequentInput=this.database!.connection.prepare(`SELECT 1 FROM agent_session_commands WHERE session_id=? AND created_at>=?
        UNION ALL SELECT 1 FROM external_native_commands WHERE session_id=? AND created_at>=? LIMIT 1`)
        .get(session.id,pending.requested_at,session.id,pending.requested_at);
      if (!enabled || session.archivedAt || session.managedExecution || !proposal?.approved || proposal.revision!==pending.revision
        || (session.status==="active" || session.turnState.turnActive===true) && !this.awaitingNativePlan(session) || subsequentInput || this.sourceDigest(session)!==pending.source_digest) {
        settle("cancelled");return;
      }
      if (!session.canReply || session.status!=="idle" && !this.awaitingNativePlan(session) || session.lastError
        || session.nativeConnection && session.nativeConnection.state!=="connected"
        || session.approval && !["approved","resolved"].includes(session.approval.status)
        || session.command && ["queued","delivering","delivery_unknown"].includes(session.command.status)) return;
      const command=enqueue();
      this.plans!.attachCommand(owner,identity,pending.revision,command.id);
      settle("queued",command.id);
    });
  }

}
