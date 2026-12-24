/** A local role contributes context to the current T3 conversation.
 * File locations always come from trusted CLI flags or the embedding host. */
export type RoleLocation = { home?: string; root?: string }
type Revision = string
type Named = { name: string }
type Change = { expectedRevision?: Revision }
type Scope = { shared?: boolean }
type Entry = { key: string; text: string; pinned: boolean }
type Recall = { limit?: number; budget?: number }
export type RoleRequest = { v: 1 } & (
  | { op: 'role.list' }
  | ({ op: 'role.create'; text: string } & Named)
  | ({ op: 'role.show' } & Named)
  | ({ op: 'role.edit'; text: string } & Named & Change)
  | ({ op: 'role.remember' | 'role.correct'; key: string; text: string; pinned?: boolean } & Named & Change & Scope)
  | ({ op: 'role.forget'; key: string } & Named & Change & Scope)
  | ({ op: 'role.memories' } & Named & Scope)
  | ({ op: 'role.recall'; text: string } & Named & Recall)
  | ({ op: 'role.chat'; text?: string } & Named & Recall)
)
type MemoryScope = 'project' | 'shared'
export type RoleReply = {
  v: 1; mode: 'role'; executed: false; mayDispatch: false; action: null; written: boolean
} & (
  | { op: 'role.list'; names: string[] }
  | ({ op: 'role.create' | 'role.edit'; revision: Revision } & Named)
  | ({ op: 'role.show'; soul: string; revision: Revision } & Named)
  | ({ op: 'role.remember' | 'role.correct' | 'role.forget'; count: number; scope: MemoryScope; revision: Revision } & Named)
  | ({ op: 'role.memories'; entries: Entry[]; scope: MemoryScope; revision: Revision } & Named)
  | (Named & {
      op: 'role.chat' | 'role.recall'; soul?: string; contextOnly: true
      entries: (Entry & { scope: MemoryScope })[]; available: number
      revisions: { project: Revision; shared: Revision; soul?: Revision }
    })
)
