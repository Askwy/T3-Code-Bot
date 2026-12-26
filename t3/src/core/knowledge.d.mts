import type { MemoryEntry, MemoryChange } from "./role-memory.mjs";

export type Layer = "project" | "shared";
export type NoteMeta = {
  kind: "preference" | "knowledge" | "decision" | "experience";
  source: string;
  version?: string;
  expiresAt?: string;
  recipients?: string[];
  reviewed?: boolean;
  confirmedAt?: string;
  confirmedBy?: string;
  history?: { text: string; reason: string; endedAt: string }[];
};
export type MemoryNote = MemoryEntry & {
  scope: Layer;
  meta?: NoteMeta;
  masked?: boolean;
  receivedFrom?: string;
};
export type KnowledgeChange = Omit<MemoryChange, "op"> & {
  op: MemoryChange["op"] | "unmask";
  meta?: NoteMeta;
  reason?: string;
  maskShared?: boolean;
  confirmShared?: boolean;
  confirmRecipients?: boolean;
};
export type KnowledgeState = {
  roles: { id: string }[];
  shared: Record<string, string>;
  projects: Record<string, Record<string, string>>;
  knowledge?: Record<string, NoteMeta>;
  masked?: Record<string, true>;
};
export type RecallPlan = {
  hits: { note: MemoryNote; reason: string; once?: boolean }[];
  omitted: number;
  conflicts: { key: string; choices: MemoryNote[] }[];
};
export type RecallOptions = {
  choices?: Record<string, string>;
  once?: MemoryNote;
  limit?: number;
  budget?: number;
  matchesOnly?: boolean;
  now?: number;
};

export function knowledgeView(state: KnowledgeState, place: string, now?: number): Record<string, MemoryNote[]>;
export function changeKnowledge(state: KnowledgeState, place: string, id: string, scope: Layer,
  change: KnowledgeChange, legacy?: boolean): void;
export function retireKnowledge(state: KnowledgeState, id: string): void;
export function checkSharedCapacity(state: KnowledgeState, place: string): void;
export function portableNotes(notes: Record<string, MemoryNote[]>): Record<string, MemoryNote[]>;
export function recallPlan(notes: MemoryNote[], query?: string, options?: RecallOptions): RecallPlan;
export function prepareRecall(notes: MemoryNote[]): (query: string) => RecallPlan;
