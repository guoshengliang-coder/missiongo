import {createHash,scryptSync} from "node:crypto";
import {afterEach, expect, it} from "vitest";
import {buildApp} from "./app.js";
import {AgentSessionStore} from "./agent-session-store.js";
import {mergeSessionHealth, executionTurnState} from "./agent-session-health.js";
const apps: ReturnType<typeof buildApp>[]=[];
afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});
async function fixture(){
 const salt=Buffer.from("synthetic-recovery-salt");
 const app=buildApp({adminAccount:{id:"owner",username:"owner@example.test",sessionSecret:"synthetic-recovery-session-secret",cookieSecure:false,passwordScrypt:`scrypt:${salt.toString("base64url")}:${scryptSync("password",salt,64).toString("base64url")}`}});apps.push(app);
 const login=await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"owner@example.test",password:"password"}});
 const headers={cookie:login.headers["set-cookie"]!.split(";",1)[0]!};
 const store=app.missionGoStore,db=store.database.connection,now=new Date().toISOString();
 const product=store.createProduct({name:"Example",keyPrefix:"EX"});
 const item=store.createWorkItem({productId:product.id,title:"Recovery",description:"",type:"bug",priority:"normal",environment:{platform:"web"}});
 store.transitionWorkItem({itemKey:item.key,to:"ready",reason:"triaged",actor:"human"});
 store.claimWorkItem({itemKey:item.key,agentId:"codex",idempotencyKey:"claim"});
 db.prepare(`INSERT INTO nodes(id,account_id,installation_id,name,token_hash,agents_json,last_seen_at,created_at,updated_at) VALUES ('node','owner','fixture','Fixture','synthetic','[]',?,?,?)`).run(now,now,now);
 db.prepare(`INSERT INTO dispatches(id,account_id,node_id,agent_kind,mode,status,repo_path,created_at) VALUES ('dispatch','owner','node','codex','default','launched','synthetic-repo',?)`).run(now);
 db.prepare("INSERT INTO dispatch_items(dispatch_id,item_id,position) VALUES ('dispatch',?,0)").run(item.id);
 const sessions=new AgentSessionStore(store.database),id=sessions.createForDispatch({dispatchId:"dispatch",nodeId:"node",sessionRef:"thread"});
 const snapshot=(turnState: Parameters<AgentSessionStore["recordSnapshot"]>[0]["turnState"])=>sessions.recordSnapshot({nodeId:"node",sessionId:id,status:"idle",messages:[],turnState});snapshot({turnActive:false});
 return {app,headers,id,db,sessions,snapshot};
}
it("connection check queues only an observation, leaves commands, ordering, settings and item state alone",async()=>{
 const f=await fixture();const before=f.sessions.getForAccount("owner",f.id);
 const response=await f.app.inject({method:"POST",url:`/api/v1/agent-sessions/${f.id}/connection-check`,headers:f.headers,payload:{}});
 expect(response.statusCode,response.body).toBe(200);expect(response.json().supported).toBe(false);
 const after=f.sessions.getForAccount("owner",f.id);
 expect(after.command).toEqual(before.command);expect(after.status).toBe(before.status);expect(after.updatedAt).toBe(before.updatedAt);
 expect(after.turnState.connectionCheckRequestedAt).toBe(response.json().requestedAt);
 expect(f.db.prepare("SELECT count(*) AS n FROM agent_session_commands").get()).toMatchObject({n:0});
 expect(f.sessions.listForNode("node").some(s=>s.id===f.id)).toBe(true);
});
it("fresh source readiness is returned separately from historical send failures",async()=>{
 const f=await fixture();f.snapshot({turnActive:false,replyReadiness:{state:"occupied",checkedAt:new Date().toISOString()}});
 const check=await f.app.inject({method:"POST",url:`/api/v1/agent-sessions/${f.id}/connection-check`,headers:f.headers,payload:{}});
 expect(check.json().supported).toBe(true);
 const requestedAt=check.json().requestedAt;
 f.snapshot({turnActive:false,replyReadiness:{state:"ready",checkedAt:requestedAt}});
 const result=await f.app.inject({url:`/api/v1/agent-sessions/${f.id}?history=recent`,headers:f.headers});
 expect(result.statusCode,result.body).toBe(200);expect(result.json().turnState.replyReadiness).toEqual({state:"ready",checkedAt:requestedAt});
 expect(result.json().command).toBeUndefined();expect(result.json().turnState.connectionCheckRequestedAt).toBe(requestedAt);
});
it("connection checks require authentication and cannot target an archived session",async()=>{
 const f=await fixture();const url=`/api/v1/agent-sessions/${f.id}/connection-check`;
 expect((await f.app.inject({method:"POST",url,payload:{}})).statusCode).toBe(401);
 f.db.prepare("UPDATE agent_sessions SET archived_at=? WHERE id=?").run(new Date().toISOString(),f.id);
 expect((await f.app.inject({method:"POST",url,headers:f.headers,payload:{}})).statusCode).toBeGreaterThanOrEqual(400);
});
it("source cannot forge the request clock and observations do not create execution activity",()=>{
 const requested="2026-11-22T00:00:00Z",checked="2026-11-22T00:00:01Z";
 const next=mergeSessionHealth("idle",{connectionCheckRequestedAt:requested},"idle",{connectionCheckRequestedAt:checked,replyReadiness:{state:"ready",checkedAt:checked}}).turnState;
 expect(next.connectionCheckRequestedAt).toBe(requested);expect(next.replyReadiness?.state).toBe("ready");expect(executionTurnState(next)).toEqual({});
});

it("routes a bounded reconnect only for a failed source, preserving task state and commands",async()=>{
 const f=await fixture();
 const request=()=>f.app.inject({method:"POST",url:`/api/v1/agent-sessions/${f.id}/codex-reconnect`,headers:f.headers,payload:{}});
 expect((await request()).statusCode).toBe(400);
 const token="fixture";
 f.db.prepare("UPDATE nodes SET token_hash=? WHERE id='node'").run(createHash("sha256").update(token).digest("hex"));
 const source=await f.app.inject({method:"POST",url:`/api/v1/node/agent-sessions/${f.id}/snapshot`,
   headers:{authorization:`Bearer ${token}`},payload:{status:"unavailable",messages:[],error:"connect",codexRecovery:"failed"}});
 expect(source.statusCode,source.body).toBeLessThan(300);
 const detail=await f.app.inject({method:"GET",url:`/api/v1/agent-sessions/${f.id}?history=recent`,headers:f.headers});
 expect(detail.json()).toMatchObject({recoveryNode:{online:true},turnState:{codexRecovery:"failed"}});
 f.db.prepare("UPDATE nodes SET last_seen_at=NULL WHERE id='node'").run();
 expect((await request()).statusCode).toBe(400);
 f.db.prepare("UPDATE nodes SET last_seen_at=? WHERE id='node'").run(new Date().toISOString());
 const snapshot=f.sessions.getForAccount("owner",f.id);
 expect(snapshot.turnState.codexRecovery).toBe("failed");
 expect(snapshot.turnState.turnActive).toBe(false);
 const result=await request();
 expect(result.statusCode,result.body).toBe(200);
 expect((await request()).statusCode).toBe(429);
 expect(f.sessions.listForNode("other")).toEqual([]);
 // The target would fall off the ordinary 100-row page without reconnect priority.
 f.db.prepare("UPDATE agent_sessions SET updated_at=created_at WHERE id=?").run(f.id);
 for(let i=0;i<101;i++){
   const id="other-"+i;
   f.db.prepare("INSERT INTO dispatches(id,account_id,node_id,agent_kind,mode,status,repo_path,created_at) VALUES (?, 'owner','node','codex','default','launched','synthetic-repo',?)").run(id,new Date().toISOString());
   f.sessions.createForDispatch({dispatchId:id,nodeId:"node",sessionRef:id});
 }
 const poll=async()=> (await f.app.inject({method:"GET",url:"/api/v1/node/agent-sessions",headers:{authorization:"Bearer fixture"}})).json().sessions[0];
 const first=await poll();
 expect(first.id).toBe(f.id);
 expect(first).toHaveProperty("reconnectId");
 expect(first?.command).toBeUndefined();
 expect(await poll()).toEqual(first);
 f.snapshot({turnActive:false});
 expect(f.sessions.getForAccount("owner",f.id).turnState.codexRecovery).toBeUndefined();
 expect(f.sessions.listForNode("node")[0]?.command).toBeUndefined();
});

it("only the authenticated node can check idleness and unknown work blocks recovery",async()=>{
 const f=await fixture();
 const url="/api/v1/node/codex-restart-idle";
 expect((await f.app.inject({method:"GET",url,headers:f.headers})).statusCode).toBeGreaterThanOrEqual(400);
 f.db.prepare("UPDATE nodes SET token_hash=? WHERE id='node'").run(createHash("sha256").update("fixture").digest("hex"));
 const idle=async()=> (await f.app.inject({method:"GET",url,headers:{authorization:"Bearer fixture"}})).json().idle;
 expect(await idle()).toBe(true);
 f.db.prepare("UPDATE agent_sessions SET status='unavailable', turn_state_json='{}'").run();
 expect(await idle()).toBe(false);
 f.snapshot({turnActive:true});
 expect(await idle()).toBe(false);
 f.snapshot({turnActive:false});
 expect(await idle()).toBe(true);
 f.db.prepare("UPDATE dispatches SET status='delivered'").run();
 expect(await idle()).toBe(false);
});
