export type MemoryEntry = { key: string; text: string; pinned: boolean };
export type MemoryChange = {
  op: "remember" | "correct" | "forget";
  key: string;
  text?: string;
  pinned?: boolean;
};

export function validateRoleText(text: string): string;
export function memoryKeyId(key: string): string;
export function parseMemories(markdown: string): MemoryEntry[];
export function encodeMemories(entries: MemoryEntry[]): string;
export function editMemories(entries: MemoryEntry[], change: MemoryChange): MemoryEntry[];
export function recallMemories(
  entries: MemoryEntry[],
  query?: string,
  options?: { limit?: number; budget?: number; matchesOnly?: boolean },
): MemoryEntry[];
export function rankMemories(
  entries: MemoryEntry[],
  query?: string,
  options?: { limit?: number; budget?: number; matchesOnly?: boolean },
): { hits: { entry: MemoryEntry; reason: string; score: number }[]; omitted: number };
