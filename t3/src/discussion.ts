import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { newMessageId, newThreadId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { providersIgnoringCheckedAtAtom } from "../state/server";
import { environmentThreadDetails, startComposerTurn, threadEnvironment } from "../state/threads";
import type { BotPlace } from "./entry";
import { botSelection, validBotTarget, verified, type BotModel, type BotThreadScope } from "./host";
import { namespace, roomKey } from "./rooms";
import { loadVault } from "./storage";
import { verifyArchive } from "./archive";

export type DiscussionInput = {
  place: BotPlace; roleId: string; model: BotModel; text: string;
  operationId: string; signal: AbortSignal; readOnly?: boolean; expectedRevision?: string;
  canSend?: () => boolean;
};
type Code = "NOT_SENT" | "FAILED" | "STOPPED" | "UNKNOWN";
function issue(code:Code,message:string) {return Object.assign(new Error(message),{code})}
const unresolved=()=>issue("UNKNOWN","结果待核实，请在 T3 项目列表查看对应的 Bot 讨论。");
const busyStatuses=new Set(["preparing","queued","starting","running","waiting"]);

// Read only the local, visible answer for the first run created by this operation.
// Never read another turn, a hidden tool result, or an inherited message.
export function observeDiscussion(scope:BotThreadScope,data:OrchestrationV2ThreadProjection,
  expected?:Pick<DiscussionInput,"text"|"model">) {
  const binding=scope.binding;
  if(!binding||!validBotTarget(scope,data.thread)||
      data.thread.modelSelection.instanceId!==binding.instanceId)return null;
  const matches=data.runs.filter(r=>r.ordinal===1&&r.threadId===scope.threadId&&
    r.userMessageId===binding.firstMessageId&&r.providerInstanceId===binding.instanceId);
  const run=matches.length===1?matches[0]:undefined;
  if(!run)return null;
  const items=data.visibleTurnItems.filter(({sourceThreadId,visibility,item})=>
    visibility==="local"&&sourceThreadId===scope.threadId&&item.threadId===scope.threadId&&item.runId===run.id);
  const inputs=items.flatMap(({item})=>item.type==="user_message"?[item]:[]);
  const prompt=inputs.find(i=>i.messageId===binding.firstMessageId);
  if(!prompt)return null;
  const messages=data.messages.filter(m=>m.threadId===scope.threadId&&m.runId===run.id);
  const original=messages.find(m=>m.id===binding.firstMessageId&&m.role==="user");
  // A provider may reroute the model without changing either selection.
  // Consult the native attempt and each reply's own provider turn. Absence
  // of an optional model report is different from a reported mismatch.
  const attempt=data.attempts.find(a=>a.id===run.activeAttemptId);
  const replyTurns=new Set(items.flatMap(({item})=>
    item.type==="assistant_message"&&item.providerTurnId?[item.providerTurnId]:[]));
  if(attempt?.providerTurnId)replyTurns.add(attempt.providerTurnId);
  if(attempt&&(attempt.runId!==run.id||attempt.providerInstanceId!==binding.instanceId||
     attempt.startedModes&&attempt.startedModes.runtimeMode!=="approval-required"))throw unresolved();
  if(data.providerTurns.some(t=>
    ((run.activeAttemptId!=null&&t.runAttemptId===run.activeAttemptId)||replyTurns.has(t.id))&&
    t.model!==undefined&&t.model!==run.modelSelection.model))throw unresolved();
  // A user can steer an already running turn in a separate T3 window. Such
  // a reply is no longer the result of the meeting's approved prompt alone.
  const text=prompt.text||original?.text;
  const options=run.modelSelection.options??[];
  const approved=Object.entries(expected?.model.options??{});
  if(inputs.length!==1||messages.some(m=>m.role==="user"&&m.id!==binding.firstMessageId)||
    prompt.attachments.length||original?.attachments.length||prompt.context||original?.context||
    (original&&original.text!==text)||run.modelSelection.instanceId!==binding.instanceId||
    (expected&&(text!==expected.text||run.modelSelection.model!==expected.model.model||
        options.length!==approved.length||approved.some(([key,value])=>!options.some(o=>o.id===key&&o.value===value))||
        data.thread.modelSelection.model!==expected.model.model)))throw unresolved();
  let answer="";
  if(run.status==="completed"){
    let final=false;
    for(const {item} of items){
      if(item.type!=="assistant_message"||item.streaming||item.status!=="completed"||
          item.delivery==="async"||item.phase==="partial_answer"||item.phase==="commentary")continue;
      // Providers without phases expose their answer as a plain settled message.
      if(final&&item.phase!=="final_answer")continue;
      const body=item.text||messages.find(m=>m.role==="assistant"&&m.id===item.messageId&&!m.streaming)?.text;
      if(body?.trim()){answer=body.trim();final=item.phase==="final_answer"}
    }
  }
  return {run,answer};
}

export function discussionKey(place:BotPlace,operationId:string){
  return "t3b:discussion:1:"+JSON.stringify([namespace(place),operationId]);
}

// Only callers that received explicit supervised-discussion permission may submit.
// The current T3 runtime has no enforceable read-only option for a provider turn.
export async function discuss(input:DiscussionInput):Promise<string> {
  const {place,roleId,model,text,operationId,signal}=input;
  if(input.readOnly!==false||signal.aborted||!text.trim()||text.length>40000||
      !/^[a-z0-9-]{16,96}$/i.test(operationId)||!globalThis.navigator?.locks){
    throw issue("NOT_SENT","请先核对材料和权限，严格只读请求不会发给监督会话。");
  }
  const key=discussionKey(place,operationId);
  return navigator.locks.request(key,{ifAvailable:true},async lock=>{
    if(!lock||localStorage.getItem(key)!==null)throw unresolved();
    const environmentId=EnvironmentId.make(place.environmentId);
    let selection,role;
    try {
      const vault=loadVault(place);
      if(!input.expectedRevision||vault.revision!==input.expectedRevision)throw Error();
      await verifyArchive(place,vault.revision);
      const latest=loadVault(place);
      role=latest.roles.find(p=>p.id===roleId);
      if(!role||vault.revision!==latest.revision||signal.aborted)throw Error();
      verified({...place,roleId,roomId:operationId,threadId:null});
      const providers=appAtomRegistry.get(providersIgnoringCheckedAtAtom(environmentId));
      if(providers.filter(p=>p.instanceId===model.instanceId).length!==1||
        providers.flatMap(p=>p.instanceId===model.instanceId?p.models.filter(m=>m.slug===model.model):[]).length!==1)throw Error();
      selection=botSelection(providers,model);
    } catch { throw issue("NOT_SENT","资料、模型或当前项目已变化，请重新核对。") }
    const threadId=newThreadId(), messageId=newMessageId();
    const scope:BotThreadScope={...place,roleId,threadId,roomId:operationId,binding:{
      key:roomKey(place,roleId),roomId:operationId,threadId,instanceId:selection.instanceId,
      firstMessageId:messageId,latestMessageId:messageId,
    }};
    const ref=scopeThreadRef(environmentId,threadId);
    const detailAtom=environmentThreadDetails.stateAtom(ref);
    const title="Bot 讨论 · "+role.name+" · "+operationId.slice(0,8);
    const createdAt=new Date().toISOString();
    const payload={environmentId,input:{
      threadId, message:{messageId,role:"user" as const,text,attachments:[]},modelSelection:selection,createdAt,
      runtimeMode:"approval-required" as const,interactionMode:"default" as const,dispatchMode:"start" as const,
      resendAfterSocketLoss:false,bootstrap:{createThread:{projectId:ProjectId.make(place.projectId),
        title,modelSelection:selection,runtimeMode:"approval-required" as const,interactionMode:"default" as const,
        branch:null,worktreePath:null,createdAt}},
    }};
    // This is a durable reservation only. It carries neither the prompt nor the answer.
    const write=(state:string)=>localStorage.setItem(key,JSON.stringify({threadId,messageId,state,at:Date.now()}));
    // Recheck the meeting reservation after waiting for archive verification.
    if(signal.aborted || (input.canSend && !input.canSend()))throw issue("NOT_SENT","已取消排队。");
    try {write("pending")} catch { throw issue("NOT_SENT","无法记录本次讨论，已取消发送。") }
    return new Promise<string>((resolve,reject)=>{
      let done=false,interrupting=false,sent=false;
      let unsubscribe=()=>{};
      let pendingStop:ReturnType<typeof setTimeout>|undefined;
      let checkTimer:ReturnType<typeof setInterval>|undefined;
      const finish=(answer:string|Error,state:string)=>{
        if(done)return;
        done=true;
        clearTimeout(timeout);
        clearTimeout(pendingStop);
        clearInterval(checkTimer);
        signal.removeEventListener("abort",abort);
        unsubscribe();
        try{write(state)}catch{/* Keep the original reservation when storage is unavailable. */}
        if(typeof answer==="string")resolve(answer);else reject(answer);
      };
      const unknown=()=>finish(unresolved(),"unknown");
      const timeout=setTimeout(unknown,240000);
      const observe=()=>{
        if(done||!sent)return;
        try{
          const detail=appAtomRegistry.get(detailAtom);
          if(detail.status!=="live"||Option.isNone(detail.data)||Option.isSome(detail.error))return;
          const receipt=observeDiscussion(scope,detail.data.value,input);
          if(!receipt)return;
          // Re-read project, permission, lineage and active run before delivery or interruption.
          const current=verified(scope);
          if(!current)return;
          const {run,answer}=receipt;
          if(busyStatuses.has(run.status)){
            if(signal.aborted&&!interrupting&&current.sh.source.activeRunId===run.id){
              interrupting=true;
              void runAtomCommand(appAtomRegistry,threadEnvironment.interruptTurn,
                {environmentId,input:{threadId,runId:run.id}},{reportFailure:false}).catch(unknown);
            }
            return;
          }
          if(current.busy||current.pending)return;
          if(run.status==="completed"){
            if(answer)finish(answer,"answered");
            else unknown();
          }
          else if(run.status==="interrupted"||run.status==="cancelled")finish(issue("STOPPED","已确认停止。"),"stopped");
          else if(run.status==="failed"||run.status==="rolled_back")finish(issue("FAILED","宿主未完成本轮。"),"failed");
        }catch(e){
          if(e instanceof Error&&"code" in e&&e.code==="UNKNOWN")unknown();
          // A transient disconnect alone never proves a stop.
        }
      };
      function abort() {
        if(done)return;
        pendingStop=setTimeout(unknown,12000);
        observe();
      }
      signal.addEventListener("abort",abort,{once:true});
      try {
        if(signal.aborted){finish(issue("NOT_SENT","已取消排队。"),"cancelled");return}
        sent=true;
        const dispatch=runAtomCommand(appAtomRegistry,startComposerTurn,payload,{reportFailure:false});
        unsubscribe=appAtomRegistry.subscribe(detailAtom,()=>queueMicrotask(observe),{immediate:true});
        checkTimer=setInterval(observe,800);
        void dispatch.then(result=>{
          if(result._tag==="Failure"){
            observe();
            if(!done&&!signal.aborted)unknown();
          }else observe();
        },unknown);
      }catch{unknown()}
    });
  });
}
