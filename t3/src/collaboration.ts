import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, EnvironmentId, ProjectId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { buildThreadRouteParams } from "../threadRoutes";
import { environmentProjects } from "../state/projects";
import { readEnvironmentScope } from "../state/session";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import type { NativeAlert } from "./boardState";
import type { BotPlace } from "./entry";

// This switch is local to the 1.3.0 milestone. The direct room uses the same
// one-recipient envelope as the multi-participant coordinator.
export const directOnly = true;

type Shell = Pick<OrchestrationV2ThreadShell,
  "id"|"projectId"|"archivedAt"|"lineage"|"pendingRuntimeRequest"|"updatedAt"|"status"|
  "title"|"latestRunId"|"latestRunCompletedAt"|"workflowRun"|"delegatedFrom">;

export function nativeEvents(projectId:string,threads:readonly Shell[]){
  const events = new Map<string,{alert:NativeAlert;thread:Shell["id"]}>();
  for (const t of threads) {
    if(t.projectId!==projectId||t.archivedAt||t.lineage.sideChat||t.lineage.workflowStep||
      t.lineage.parentThreadId||t.workflowRun||t.delegatedFrom)continue;
    const request=t.pendingRuntimeRequest;
    const kind = request ? request.kind==="user_input" ? "question":"approval" :
      t.status==="failed"&&t.latestRunId ? "failure":null;
    if(!kind)continue;
    const id=JSON.stringify([t.id,request?.id??t.latestRunId,kind]);
    // No request prompt, model response, provider errors or approval content
    // is copied to board storage, native notifications or the task service.
    const updated=DateTime.toEpochMillis(request?.createdAt??t.latestRunCompletedAt??t.updatedAt);
    const detail=kind==="question"?"请在 T3 回复待答问题。":kind==="approval"?
      "请在 T3 查看并处理原生请求。":"上一回合未成功，请在 T3 核对。";
    events.set(id,{thread:t.id,alert:{id,title:t.title.trim().slice(0,120)||"项目对话",updated,kind,detail}});
  }
  return events;
}

export function useProjectInbox(place:BotPlace,ready:boolean,close:()=>void){
  const navigate=useNavigate();
  const env=EnvironmentId.make(place.environmentId);
  const atom=environmentThreadShells.environmentThreadsAtom(env);
  const rows=useAtomValue(atom);
  const alerts=ready ? Array.from(nativeEvents(place.projectId,rows).values(), e=>e.alert) : [];
  function open(id:string){
    // Recheck the latest project and event at click time. Reading a notification
    // never submits an approval or mutates the originating conversation.
    const project=appAtomRegistry.get(environmentProjects.projectAtom(scopeProjectRef(env,ProjectId.make(place.projectId))));
    if(!ready||!project||project.environmentId!==env||project.id!==place.projectId||
       project.workspaceRoot!==place.root||project.archivedAt||project.isScratch||
       appAtomRegistry.get(environmentShell.statusAtom(env))!=="live"||
       !readEnvironmentScope(env,AuthOrchestrationOperateScope))return;
    const item=nativeEvents(place.projectId,appAtomRegistry.get(atom)).get(id);
    if(!item)return;
    close();
    if(item.thread!==place.mainThreadId)void navigate({to:"/$environmentId/$threadId",
      params:buildThreadRouteParams(scopeThreadRef(env,item.thread))});
  }
  return {alerts,open};
}
