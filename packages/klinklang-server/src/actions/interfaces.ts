import type { WorkflowTrigger } from '@mudkipme/klinklang-domain'
import type { User, Workflow } from '@mudkipme/klinklang-prisma'

export interface ActionContract {
  input: unknown
  output: unknown
}

export interface ActionExecutionContext {
  readonly jobId?: string
  readonly workflowId: string
  readonly instanceId: string
  readonly stateName: string
  readonly signal: AbortSignal
  readonly getWorkflow: () => Promise<(Workflow & { user: User | null }) | null>
  readonly log: (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => Promise<void>
}

export interface ActionJobData<T extends ActionContract> {
  actionType: string
  input: T['input']
  instanceId: string
  workflowId: string
  stateName: string
}

export interface ActionJobResult<T extends ActionContract> {
  output: T['output']
  nextJobId?: string
}

export interface CronTriggerJobData {
  workflowId: string
  trigger: Extract<WorkflowTrigger, { type: 'TRIGGER_CRON' }>
}
