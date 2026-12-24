/** The preview never creates a provider session. Inputs describe one environment. */
export type Option = boolean | string
export type ModelRef = { instanceId: string; model: string; options?: Record<string, Option> }
export type HostSelection = Omit<ModelRef, 'options'> & {
  options?: Record<string, Option> | Array<{ id: string; value: Option }> | null
}
export type Role = 'lead' | 'implement' | 'review'
export type Scope = 'request' | 'thread' | 'project' | 'global'
export type Access = 'summary' | 'project' | 'none' | 'unknown'
export type Status = 'planned' | 'needs_input' | 'blocked'
export type Source = 'currentThread' | 'projectDefault' | 'selected'
export type Rule = ({ source: Source } | { alias: string } | ModelRef) & { independent?: boolean }
export type Policy = {
  version?: 1
  scope?: Scope
  roles: Partial<Record<Role, Rule>>
  mode?: 'manual' | 'hybrid'
  onUnavailable?: 'ask'
  limits?: { maxConcurrentChildren?: number; maxReviewRounds?: number }
}
export type Provider = {
  providerInstanceId: string
  driverKind: string
  displayName?: string | null
  canRunChildTask: boolean
  canRunCrossProviderChildTask: boolean
  runtimeModes?: string[] | null
  constraints: string[]
  omittedModels?: number | null
  models: Array<{
    id: string
    label?: string | null
    options?: Array<{ id: string; values: Option[]; default?: Option | null }> | null
  }>
}
export type Capabilities = {
  providers: Provider[]
  inheritedProviderInstanceId?: string | null
  inheritedModel?: string | null
  inheritedOptions?: Array<{ id: string; value: Option }> | null
  runtimeMode?: string | null
}
export type Request = {
  v: 1
  op: 'policy.resolve'
  environmentId?: string
  capabilities: Capabilities
  currentThread?: ModelRef | null
  projectDefault?: ModelRef | null
  selected?: ModelRef | null
  aliases?: Record<string, ModelRef>
  policies?: Partial<Record<Scope, Policy>>
  allowedInstances?: string[] | null
  access?: Record<string, Access>
  prompt?: string
}
export type T3Snapshot = Pick<Request, 'environmentId' | 'capabilities' | 'aliases' | 'policies' |
  'allowedInstances' | 'access' | 'prompt'> & {
  thread?: { modelSelection?: HostSelection | null; runtimeMode?: string | null }
  project?: { defaultModelSelection?: HostSelection | null }
  selected?: HostSelection | null
}
export type ProviderPreview = {
  instanceId: string
  name: string
  models: Array<{ id: string; label: string; optionNames: string[] }>
  omittedModels: number
  availability: 'partial' | 'listed' | 'empty'
  access: Access
  leadRestriction: string | null
  childRestriction: string | null
  restriction: string | null
}
export type RolePreview = {
  role: Role
  scope: Scope | 'default'
  status: Status
  origin: Source | 'alias' | 'explicit'
  code: string
  reason: string
  independent: boolean
  selected: ModelRef | null
  candidates: Array<{ instanceId: string; model: string }>
  access: Access
}
export type Preview = {
  v: 1
  op: 'policy.resolve'
  preview: true
  executed: false
  environmentId: string
  example: boolean
  status: Status
  roles: Record<Role, RolePreview>
  limits: NonNullable<Policy['limits']>
  providers?: ProviderPreview[]
  notices: string[]
}
