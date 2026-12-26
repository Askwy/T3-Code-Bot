import { useState } from "react";
import { ArrowUpRight, Captions, Check, CheckCircle2, MessagesSquare, Plus, Scissors, Undo2 } from "lucide-react";
import { Avatar } from "./Avatar";
import dusk from "./meetingDusk.svg?url";
import type { Minutes, Participant, Statement } from "./meetingJournal";
import "./meetingCompare.css";

type SizeControls = { size?: number; onSize?: (n: number) => void };
type Props = SizeControls & { data: Minutes; choose: (selection: string) => void };
type Answer = { line: Statement; person: Participant };
type Side = "A" | "B";
const excerptLimit = 600;
const ratios = { A: "双行等大", B: "主次分明" };

export function isSubtitleTopic(question: string) {
  return /字幕|\b(?:subtitles?|closed captions?)\b/iu.test(question);
}

function useTrialSize({ size, onSize }: SizeControls) {
  const [local, setLocal] = useState(size ?? 24);
  function change(next: number) {
    setLocal(next);
    onSize?.(next);
  }
  return { size: onSize ? size ?? local : local, change };
}

function TrialPicture({ size, change, ratio, onOpen }: {
  size: number; change: (n: number) => void; ratio: Side; onOpen?: () => void;
}) {
  const fontSize = "min(calc(1.6px + " + size/7 + "cqw), " + size/2.4 + "cqh)";
  return <div className={onOpen ? "t3bmc-deck t3bmc-inline" : "t3bmc-deck"}>
    <div className="t3bmc-film">
      <img src={dusk} alt="" draggable={false}/>
      <span className="t3bmc-sample"><Captions size={14}/>{onOpen ? "本地试排" : "本地示例"}</span>
      {onOpen && <button type="button" className="t3bmc-open" aria-label="对照字幕试排" onClick={onOpen}>
        对照<ArrowUpRight size={13}/>
      </button>}
      <div className="t3bmc-subtitles" style={{fontSize}}>
        山的那边，是海。
        <span lang="en" style={{fontSize: ratio === "A" ? "1em" : ".72em"}}>Beyond the mountains lies the sea.</span>
      </div>
    </div>
    <label className="t3bmc-range">字号
      <input type="range" aria-label={onOpen ? "试排字号" : "预览字号"} min={16} max={34} step={1} value={size}
        onChange={e => change(e.target.valueAsNumber)}/>
      <span>{size} px</span>
    </label>
  </div>;
}

export function SubtitleTrial(props: SizeControls & { onOpen: () => void }) {
  const controls = useTrialSize(props);
  return <TrialPicture ratio="B" {...controls} onOpen={props.onOpen}/>;
}

function publicAnswers(data: Minutes): Answer[] {
  // Blind review text stays empty in the public journal until the reveal.
  return data.lines.flatMap(line => {
    if (line.phase !== "member" || line.state !== "answered" || !line.author || !line.text.trim()) return [];
    const person = data.people.find(p => p.id === line.author);
    return person ? [{ line, person }] : [];
  });
}

function Pick({ side, selection, chosen, choose, disabled }: {
  side: Side; selection: string; chosen: string; choose: Props["choose"]; disabled?: boolean;
}) {
  const selected = chosen === selection;
  return <button type="button" className="t3bmc-pick" disabled={selected || disabled}
    onClick={() => choose(selection)}>
    {selected ? <Check size={14}/> : <Plus size={14}/>}
    {selected ? "已选" : chosen ? "改选" : "选定"}方案 {side}
  </button>;
}

function AnswerCard({ side, answer, options, change, draft, edit, chosen, choose }: {
  side: Side; answer: Answer; options: Answer[]; change: (id: string) => void;
  draft: string | undefined; edit: (text?: string) => void; chosen: string; choose: Props["choose"];
}) {
  const { line, person } = answer;
  const long = line.text.length > excerptLimit;
  const editing = draft !== undefined || long;
  const text = draft ?? (long ? "" : line.text);
  const invalid = !text.trim() || text.length > excerptLimit;
  const source = person.name + " · 第 " + line.round + " 轮";
  const selection = "方案 " + side + " · " + source + (editing ? " · 我的摘录" : "") + "\n" + text;
  return <article className="t3bmc-card" data-selected={chosen === selection}>
    <div className="t3bmc-source">
      <span className="t3bmc-letter">{side}</span>
      <Avatar avatar={person.avatar} size={26}/>
      <select value={line.id} aria-label={"方案 " + side + " 的发言"} title={source}
        onChange={e => change(e.target.value)}>
        {options.map(({ line: item, person: author }, index) =>
          <option key={item.id} value={item.id}>{author.name} · 第 {item.round} 轮 · #{index + 1}</option>)}
      </select>
    </div>
    <div key={line.id} className="t3bmc-original" role="region" tabIndex={0} aria-label={source+"的原文"}>{line.text}</div>
    {editing && <div className="t3bmc-excerpt">
      <div className="t3bmc-row" data-over={text.length > excerptLimit}>
        <span>{long ? "原文较长，请手动摘录" : "我的摘录"}</span>
        <span>{text.length} / {excerptLimit}</span>
      </div>
      <textarea rows={2} aria-label={"方案 " + side + " 的纪要摘录"} value={text}
        aria-invalid={text.length > excerptLimit} onChange={e => edit(e.target.value)}
        placeholder="粘贴原文片段，或写下你的理解"/>
      {text.length > excerptLimit && <span role="alert">摘录超过 600 字，请精简后再选定。</span>}
    </div>}
    <div className="t3bmc-row">
      {!long && <button type="button" className="t3bmc-edit" aria-label={(editing ? "恢复原文 " : "手动摘录 ") + side}
        onClick={() => edit(editing ? undefined : line.text)}>
        {editing ? <Undo2 size={14}/> : <Scissors size={14}/>}{editing ? "用原文" : "摘录"}
      </button>}
      <Pick side={side} selection={selection} choose={choose} chosen={chosen} disabled={invalid}/>
    </div>
  </article>;
}

function Comparison(props: Props) {
  const { data, choose } = props;
  const subtitleTopic = isSubtitleTopic(data.question);
  const [preview, setPreview] = useState(subtitleTopic);
  const [ratio, setRatio] = useState<Side>("B");
  const controls = useTrialSize(props);
  const [pair, setPair] = useState<[string, string]>();
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const answers = publicAnswers(data);
  const first = answers.find(a => a.line.id === pair?.[0]) ?? answers[0];
  const others = answers.filter(a => a.line.id !== first?.line.id);
  const second = others.find(a => a.line.id === pair?.[1]) ?? others[0];

  function card(side: Side, answer: Answer, other: Answer) {
    const id = answer.line.id;
    function change(next: string) {
      // Selecting the other column's answer swaps them, even with only two replies.
      const rest = other.line.id === next ? id : other.line.id;
      setPair(side === "A" ? [next, rest] : [rest, next]);
    }
    function edit(text?: string) {
      const next = new Map(drafts);
      if (text === undefined) next.delete(id);
      else next.set(id, text);
      setDrafts(next);
    }
    return <AnswerCard key={side} side={side} answer={answer} options={answers} change={change}
      draft={drafts.get(id)} edit={edit} chosen={data.choice} choose={choose}/>;
  }

  const sampleChoice = "字幕试排 " + ratio + " · " + ratios[ratio] + " · 主字幕 " + controls.size +
    " px · 译文 " + (ratio === "A" ? "100%" : "72%");
  return <section className="t3bmc-panel" aria-label="方案对照">
    <div className="t3bmc-body">
      <div className="t3bmc-row">
        <div className="t3bmc-tabs" role="group" aria-label="对照内容">
          <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>
            <MessagesSquare size={15}/>发言对照
          </button>
          <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>
            <Captions size={16}/>字幕试排
          </button>
        </div>
        <span className="t3bmc-count">{answers.length} 条公开回答</span>
      </div>
      {preview ? <>
        <TrialPicture {...controls} ratio={ratio}/>
        <div className="t3bmc-ratios">
          {(["A","B"] as const).map(key => <button key={key} type="button" aria-pressed={ratio === key}
            onClick={() => setRatio(key)}>
            <span className="t3bmc-ratio">
              <span className="t3bmc-letter">{key}</span>{ratios[key]}{ratio === key && <CheckCircle2 size={15}/>}
            </span>
            <span className="t3bmc-hint">{key === "A" ? "两行字号相同，便于对照" : "译文缩至 72%，突出主字幕"}</span>
          </button>)}
        </div>
        <div className="t3bmc-row">
          <span className="t3bmc-hint">{subtitleTopic ? "选定后仅将比例和字号记入纪要。" : "仅供本地预览，示例不会写入本场纪要。"}</span>
          {subtitleTopic && <Pick side={ratio} selection={sampleChoice} choose={choose} chosen={data.choice}/>}
        </div>
      </> : first && second ? <>
        <div className="t3bmc-answers">{card("A",first,second)}{card("B",second,first)}</div>
        <span className="t3bmc-hint">选择只记入本场纪要。可直接选原文，也可手动摘录。</span>
      </> : <div className="t3bmc-empty">
        <MessagesSquare size={32} strokeWidth={1.5}/>
        <strong>至少需要两条公开回答</strong>
        <span>已公开 {answers.length} 条成员回答。盲评结束前，独立回答保持隐藏。</span>
      </div>}
      {data.choice && <div className="t3bmc-current">
        <div className="t3bmc-row">
          <strong><CheckCircle2 size={14}/>本场纪要已选方案</strong>
          <button type="button" onClick={() => choose("")}><Undo2 size={14}/>撤销选择</button>
        </div>
        <div tabIndex={0}>{data.choice}</div>
      </div>}
    </div>
  </section>;
}

export function MeetingCompare(props: Props) {
  return <Comparison key={props.data.id} {...props}/>;
}
