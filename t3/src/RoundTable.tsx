import { memo, useId } from "react";
import { Check, Crown, Ellipsis, MessagesSquare, Square, X } from "lucide-react";
import { Avatar } from "./Avatar";
import "./roundTable.css";

export type Seat = {
  id: string;
  name: string;
  job: string;
  avatar: string;
  host: boolean;
  state: "waiting" | "speaking" | "answered" | "failed" | "unknown" | "stopped";
};

const stateText = {
  waiting: "等待发言", speaking: "正在发言", answered: "已发言",
  failed: "发言失败", unknown: "状态待核实", stopped: "已停止",
};

// Avatar centres in percent. Leave room below each seat for its name, including
// along the nearly vertical sides of the ellipse in an eight or nine seat room.
const places: Record<number, [number, number][]> = {
  1: [[50,17]],
  2: [[18,45],[82,45]],
  3: [[50,14],[21,60],[79,60]],
  4: [[50,14],[16,44],[84,44],[50,76]],
  5: [[50,14],[15.5,36],[84.5,36],[70.5,76],[29.5,76]],
  6: [[50,13],[17,30],[83,30],[83,60],[50,77],[17,60]],
  7: [[50,13],[21,26],[79,26],[87,55],[66,76],[34,76],[13,55]],
  8: [[50,12],[25,21],[75,21],[88,46],[75,71],[50,78],[25,71],[12,46]],
  9: [[50,12],[26,18],[74,18],[88,42],[85,69],[62.5,77],[37.5,77],[15,69],[12,42]],
};

// Keep the static drawing independent of live speaker changes. A workspace can
// display multiple meetings, so the paint servers belong to this SVG instance.
const Tabletop = memo(function Tabletop() {
  const id = "t3brt-" + useId();
  const paint = (name: string) => "url(#" + id + "-" + name + ")";
  return <svg className="t3brt-table" viewBox="-300 -210 600 400" preserveAspectRatio="none"
    fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={id+"-surface"} x2="0" y2="1">
        <stop stopColor="#332f68"/><stop offset=".48" stopColor="#222244"/><stop offset="1" stopColor="#49417c"/>
      </linearGradient>
      <linearGradient id={id+"-rim"} y2=".3">
        <stop stopColor="#6e60b1"/><stop offset=".29" stopColor="#c9bdff"/>
        <stop offset=".67" stopColor="#695bc4"/><stop offset="1" stopColor="#aa95ff"/>
      </linearGradient>
      <linearGradient id={id+"-base"}>
        <stop stopColor="#48417d"/><stop offset=".12" stopColor="#312e61"/><stop offset=".5" stopColor="#191932"/>
        <stop offset=".88" stopColor="#312e61"/><stop offset="1" stopColor="#48417d"/>
      </linearGradient>
      <radialGradient id={id+"-light"}>
        <stop stopColor="#ab9aff" stopOpacity=".78"/><stop offset=".61" stopColor="#7665f3" stopOpacity=".36"/>
        <stop offset="1" stopColor="#725feb" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+"-beam"} x2="0" y2="1">
        <stop stopColor="#b9afff" stopOpacity="0"/><stop offset="1" stopColor="#977fff" stopOpacity=".26"/>
      </linearGradient>
    </defs>
    <g stroke="currentColor">
      <ellipse rx="272" ry="149" opacity=".18"/>
      <ellipse rx="272" ry="149" pathLength="100" strokeDasharray="6 14" strokeDashoffset="-2" opacity=".55"/>
      <ellipse rx="272" ry="149" pathLength="100" strokeDasharray=".05 9.95" strokeDashoffset="-1"
        strokeWidth="4.5" strokeLinecap="round" opacity=".75"/>
      <ellipse rx="248" ry="132" strokeDasharray="2 6" opacity=".38"/>
      <ellipse rx="234" ry="121" opacity=".18"/>
    </g>
    <ellipse cy="38" rx="230" ry="98" fill={paint("light")}/>
    <path d="M-204 0v15a204 94 0 0 0 408 0V0" fill={paint("base")} stroke="#7763d5"/>
    <path d="M-203 8a203 94 0 0 0 406 0" stroke="#9380ff" opacity=".62"/>
    <ellipse rx="204" ry="94" fill={paint("surface")} stroke={paint("rim")} strokeWidth="1.7"/>
    <ellipse rx="192" ry="86" stroke="#b7aeff" opacity=".25"/>
    <ellipse rx="185" ry="83" pathLength="72" stroke="#c8baff" strokeDasharray=".07 .93" strokeWidth="5" opacity=".24"/>
    <ellipse rx="185" ry="83" pathLength="72" stroke="#c8baff" strokeDasharray=".1 3.9" strokeWidth="9" opacity=".45"/>
    <ellipse rx="178" ry="78" fill="#191a37" fillOpacity=".55" stroke="#6860ac" strokeOpacity=".35"/>
    <ellipse rx="152" ry="68" stroke="#9a87fc" strokeDasharray="3 6" opacity=".35"/>
    <ellipse rx="146" ry="66" fill={paint("light")} opacity=".76"/>
    <ellipse rx="107" ry="48" stroke="#b9aaff" opacity=".36"/>
    <ellipse rx="107" ry="48" pathLength="100" stroke="#c2b4ff" strokeDasharray="8 12" strokeWidth="2" opacity=".63"/>
    <ellipse cy="3" rx="94" ry="43" stroke="#d9d1ff" opacity=".28"/>
    <ellipse cy="6" rx="85" ry="35" fill="#4a42a8" fillOpacity=".47" stroke="#9484ef" strokeOpacity=".5"/>
    <path d="M-102 -64H102L85 6a85 35 0 0 1-170 0Z" fill={paint("beam")}/>
    <path d="M-85 -17h.1M-69 -39h.1M-42 -51h.1M-9 -54h.1M31 -42h.1M70 -46h.1M83 -21h.1"
      stroke="#d4caff" strokeLinecap="round" strokeWidth="2.8" opacity=".72"/>
    <path d="M-79 87Q0 102 79 87" stroke="#c8beff" strokeWidth="2" strokeLinecap="round" opacity=".83"/>
  </svg>;
});

function Wave({ small = false }: { small?: boolean }) {
  const bars = small ? [35,87,52,100,43] : [12,27,46,31,56,82,47,62,94,73,41,68,99,57,76,35,46,59,32,16];
  return <span aria-hidden="true" className="t3brt-wave">
    {bars.map((height, index) => <i key={index} style={{height: height+"%", animationDelay: -index*.29+"s"}}/>)}
  </span>;
}

function Badge({ state }: { state: Exclude<Seat["state"], "speaking"> }) {
  const Icon = { answered: Check, failed: X, unknown: Ellipsis, stopped: Square, waiting: null }[state];
  return <span className="t3brt-badge" aria-hidden="true">{Icon && <Icon size={12} strokeWidth={3}/>}</span>;
}

export function RoundTable({ seats, label, onSelect }: {
  seats: Seat[]; label: string; onSelect: (id: string) => void;
}) {
  const layout = seats.length > 7 ? "compact" : seats.length > 5 ? "medium" : "normal";
  return <div className="t3brt" role="group" aria-label="圆桌参会者">
    <div className="t3brt-scene" data-layout={layout}>
      <Tabletop/>
      <div className="t3brt-status" title={label} aria-live="polite" aria-atomic="true">
        {seats.some(seat => seat.state === "speaking") ? <Wave/> : <MessagesSquare aria-hidden="true"/>}
        <span className="t3brt-label">{label}</span>
      </div>
      {seats.map((seat, index) => {
        const point = places[seats.length]?.[index];
        if (!point) return null;
        const host = seat.host && seat.job !== "主持人" ? "主持人" : "";
        const info = [seat.name, host, seat.job, stateText[seat.state]].filter(Boolean).join(" · ");
        return <button type="button" key={seat.id} className="t3brt-seat" data-state={seat.state}
          data-avatar={seat.avatar} title={info} aria-label={info} onClick={() => onSelect(seat.id)}
          style={{left: point[0]+"%", top: point[1]+"%"}}>
          <span className="t3brt-face">
            <Avatar avatar={seat.avatar} size={80}/>
            {seat.state !== "speaking" && <Badge state={seat.state}/>}
          </span>
          <span className="t3brt-tag">
            {seat.host && <Crown className="t3brt-crown" size={13} aria-hidden="true"/>}
            <span className="t3brt-name">{seat.name}</span>
            {seat.state === "speaking" && <Wave small/>}
          </span>
        </button>;
      })}
    </div>
  </div>;
}
