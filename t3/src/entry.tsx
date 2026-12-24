import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import { Bot, X } from "lucide-react";
import type { BotScope } from "./host";
import "./entry.css";

export type Layout = "desk" | "dock" | "split" | "float" | "mini";
export type BotPlace = BotScope & { project: string; root: string };
export type PanelProps = {
  place: BotPlace;
  layout: Layout;
  change: (layout: Layout | null) => void;
  quote: () => string;
};

const Workspace = lazy(() => import("./Workspace"));

export function useBotPanel(route: string) {
  const [state, set] = useState<{ route: string; layout: Layout } | null>(null);
  const layout = state?.route === route ? state.layout : null;
  const change = (next: Layout | null) => set(next && { route, layout: next });
  return { layout, change };
}

export function BotEntry({ layout, change }: ReturnType<typeof useBotPanel>) {
  return <button type="button" className="t3b-entry" data-testid="t3b-toggle"
    aria-label="Bot 角色面板" aria-expanded={layout !== null} title="Bot 角色面板"
    onClick={() => change(layout === "mini" ? "float" : layout ? null : "desk")}>
    <Bot size={16} aria-hidden="true" /><span>Bot</span>
  </button>;
}

class Guard extends Component<{ close: () => void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <div className="t3b-fallback" role="alert">
      <span>Bot 面板暂时不可用，已保留本机记录。关闭后可重试。</span>
      <button onClick={this.props.close} aria-label="关闭 Bot 面板"><X size={16}/></button>
    </div>;
  }
}

export function BotSurface(props: PanelProps) {
  return <div className="t3b-host" data-side-chat-pane="" data-layout={props.layout}>
    <Guard close={() => props.change(null)}>
      <Suspense fallback={<div className="t3b-fallback">正在打开角色面板…</div>}>
        <Workspace key={JSON.stringify([props.place.environmentId,props.place.projectId,props.place.root,props.place.mainThreadId])} {...props}/>
      </Suspense>
    </Guard>
  </div>;
}
