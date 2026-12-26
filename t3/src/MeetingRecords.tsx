import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, Clipboard, FileText, History, Pin, Trash2, X } from "lucide-react";
import { describeLine, forgetMeeting, minutesText, readMeetings, windowMeetings, type Minutes } from "./meetingJournal";
import { meetingStates } from "./meetingState";
import { Avatar } from "./Avatar";

export function MeetingSheet({title,back,children}:{title:string;back:()=>void;children:ReactNode}) {
  const ref=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const previous=document.activeElement;
    ref.current?.focus();
    return ()=>{if(previous instanceof HTMLElement)previous.focus({preventScroll:true})};
  },[]);
  return <div className="t3bm-mask" onKeyDown={e=>{
    if(e.key==="Escape"&&!e.nativeEvent.isComposing){e.stopPropagation();e.preventDefault();back()}
  }} onClick={e=>{if(e.currentTarget===e.target)back()}}>
    <section role="dialog" aria-modal="true" aria-label={title} className="t3bm-sheet">
      <div className="t3bm-line"><h3>{title}</h3>
        <button type="button" className="t3b-tool" ref={ref} aria-label="返回会议室" onClick={back}><X size={17}/></button></div>
      <div className="t3bm-scroll">{children}</div>
    </section>
  </div>;
}

export function MinutesBody({data,unpin,draft}:{data:Minutes;unpin?:(id:string)=>void;draft?:()=>void}) {
  const summary=data.lines.find(l=>l.phase==="summary"&&l.text);
  const notes=data.lines.filter(l=>l.author===null&&!data.pins.includes(l.id));
  const pins=data.lines.filter(l=>data.pins.includes(l.id)&&l.text);
  const [copied,mark]=useState("");
  const missing=data.incomplete;
  async function copy(){
    try{await navigator.clipboard.writeText(minutesText(data));mark("已复制")}
    catch{mark("请选中下方内容复制")}
  }
  return <div className="t3bm-minutes">
    <div className="t3bm-note-summary">
      <strong><FileText size={16}/>{summary?"管家汇总":data.mode}</strong>
      <p>{summary?.text??data.question}</p>
      {!summary&&!pins.length&&<small>可在讨论里标记发言，整理本场要点。</small>}
    </div>
    {data.choice&&<section><h4><Check size={15}/>已选方案</h4><p>{data.choice}</p></section>}
    {!!pins.length&&<section><h4><Pin size={15}/>标记的发言</h4>
      {pins.map(l=><div className="t3bm-note" key={l.id}><div className="t3bm-line"><b>{describeLine(l,data.people)}</b>
        {unpin&&<button className="t3b-tool" aria-label="取消标记" onClick={()=>unpin(l.id)}><X size={14}/></button>}
      </div><p>{l.text}</p></div>)}</section>}
    {!!notes.length&&<section><h4>我的补充</h4>{notes.map(l=><p key={l.id}>{describeLine(l,data.people)} · {l.text}</p>)}</section>}
    {!!missing.length&&<p className="t3bm-warning">未完整回应 · {missing.join("、")}。未回应不代表同意。</p>}
    <div className="t3bm-actions">
      <button className="t3bm-secondary" onClick={()=>void copy()}><Clipboard size={15}/>复制纪要</button>
      {draft&&<button className="t3bm-primary" onClick={draft}>整理为任务草案</button>}
    </div>
    {copied&&<small role="status">{copied}</small>}
    {copied.startsWith("请")&&<textarea aria-label="会议纪要文本" readOnly rows={6} value={minutesText(data)} onFocus={e=>e.target.select()}/>}
  </div>;
}

export function MeetingRecords({storage,back,repeat}:{
  storage:string;back:()=>void;repeat:(title:string)=>void;
}) {
  const [items,setItems]=useState<ReturnType<typeof readMeetings>>([]);
  const [error,warn]=useState("");
  const [current,select]=useState("");
  const [pending,confirm]=useState("");
  const record=items.find(r=>r.data.id===current)?.data;
  function read(){
    try{setItems(readMeetings(storage));warn("")}
    catch{setItems(windowMeetings(storage));warn("本机会议记录无法读取，原数据未改动。以下只列出当前窗口的记录。")}
  }
  useEffect(()=>{
    function refresh(e:StorageEvent){if(e.key===null||e.key===storage)read()}
    read();
    window.addEventListener("storage",refresh);
    return ()=>window.removeEventListener("storage",refresh);
  },[storage]);
  async function remove(id:string){
    try{
      await forgetMeeting(storage,id);
      read();confirm("");select("");
    }catch{warn("记录删除失败，请核对存储权限。")}
  }
  return <MeetingSheet title="会议记录" back={back}>
    {error&&<p role="alert" className="t3bm-warning">{error}</p>}
    {!record?<><p className="t3bm-hint">仅列出当前项目和档案的记录。打开记录不会恢复调用或重发消息。</p>
      {!items.length&&!error&&<div className="t3bm-empty"><History size={28}/>本项目暂无会议记录</div>}
      {items.map(({data,saved})=><button className="t3bm-record" key={data.id} onClick={()=>{select(data.id);confirm("")}}>
        <FileText size={18}/><span><strong>{data.question}</strong>
          <small>{new Date(data.created).toLocaleString("zh-CN")} · {data.mode} · {saved?"已保存到本机":"当前窗口"}</small>
          <small>{data.outcome} · 已预留 {data.used} 次</small>
        </span><ChevronRight size={16}/>
      </button>)}
    </>:<>
      <div className="t3bm-line"><button className="t3bm-link" onClick={()=>select("")}><ArrowLeft size={15}/>全部记录</button>
        <button className="t3bm-link" onClick={()=>repeat(record.question)}>仅用议题新建</button></div>
      <h3>{record.question}</h3>
      <div className="t3bm-hint">{record.mode} · {record.outcome} · {record.used} / {record.budget} 次</div>
      <MinutesBody data={record}/>
      {record.material&&<details className="t3bm-details"><summary>当时的共享摘录</summary><p>{record.material}</p></details>}
      <details className="t3bm-details"><summary>全部发言 · {record.lines.length}</summary>
        {record.lines.map(line=>{
          const role=record.people.find(r=>r.id===line.author);
          return <div key={line.id} className="t3bm-note"><b>{role&&<Avatar avatar={role.avatar} size={21}/>} {describeLine(line,record.people)}</b>
            <p>{line.text||meetingStates[line.state]}{line.state==="unknown"?" · "+line.id.slice(0,8):""}</p></div>;
        })}
      </details>
      {pending===record.id?<div className="t3bm-notice">
        只删除本客户端这份记录，T3 原生对话和已另存的摘录仍在。
        <div className="t3bm-actions"><button className="t3bm-secondary" onClick={()=>confirm("")}>取消</button>
          <button className="t3bm-stop" onClick={()=>void remove(record.id)}>确认删除</button></div>
      </div>:<button className="t3bm-link" onClick={()=>confirm(record.id)}><Trash2 size={15}/>删除本场记录</button>}
    </>}
  </MeetingSheet>;
}
