import { diContainer } from '@fastify/awilix'
import {
  stateMachineDefinitionSchema,
  workflowInstanceSchema,
  type WorkflowStepExecution
} from '@mudkipme/klinklang-domain'
import type { PrismaClient } from '@mudkipme/klinklang-prisma'
import type { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import type { ActionContract, ActionJobData } from '../actions/interfaces.ts'
import type { Config } from '../lib/config.ts'

export interface WorkflowInstanceDeps {
  config: Config
  prisma: PrismaClient
  queue: Queue
  redis: Redis
}

export class WorkflowInstanceConflictError extends Error {
  public constructor (workflowId: string, instanceId: string) {
    super(`WORKFLOW_INSTANCE_CONFLICT: ${workflowId}:${instanceId}`)
    this.name = 'WorkflowInstanceConflictError'
  }
}

export type PlannedTransition<T extends ActionContract = ActionContract> =
  | { status: 'task'; jobId: string; jobData: ActionJobData<T> }
  | { status: 'completed' }
  | { status: 'failed'; reason: string }

export const workflowInstanceStorageSchema = workflowInstanceSchema.extend({
  definition: stateMachineDefinitionSchema.optional(),
  version: z.number().int().nonnegative().default(0)
})
export type WorkflowInstanceStorageData = z.infer<typeof workflowInstanceStorageSchema>

const saveWorkflowInstanceScript = `
local current = redis.call('GET', KEYS[1])
if ARGV[1] == '1' then
  if current then return 0 end
else
  if not current then return 0 end
  local decoded = cjson.decode(current)
  local version = decoded.version or 0
  if version ~= tonumber(ARGV[2]) then return 0 end
end

local ttl = tonumber(ARGV[5])
redis.call('SET', KEYS[1], ARGV[3], 'EX', ttl)
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[6])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[7])
redis.call('ZREMRANGEBYRANK', KEYS[2], 0, tonumber(ARGV[8]))
redis.call('EXPIRE', KEYS[2], ttl)
return 1
`

export const MAX_CAS_ATTEMPTS = 5

export const resolveInstanceDep = <K extends keyof WorkflowInstanceDeps>(
  key: K,
  deps?: Partial<WorkflowInstanceDeps>
): WorkflowInstanceDeps[K] => deps?.[key] ?? diContainer.cradle[key]

export async function saveInstanceRecord (
  data: WorkflowInstanceStorageData,
  persisted: boolean,
  expectedVersion: number,
  deps?: Partial<WorkflowInstanceDeps>
): Promise<void> {
  const config = resolveInstanceDep('config', deps)
  const redis = resolveInstanceDep('redis', deps)
  const workflowConfig = config.get('workflow')
  const retentionSeconds = Math.max(1, workflowConfig.instanceRetentionSeconds)
  const historyLimit = Math.max(1, workflowConfig.instanceHistoryLimit)
  const instanceKey = `workflow-instance:${data.workflowId}:${data.instanceId}`
  const indexKey = `workflow-instances:${data.workflowId}`
  const now = Date.now()
  const updated = await redis.eval(
    saveWorkflowInstanceScript,
    2,
    instanceKey,
    indexKey,
    persisted ? '0' : '1',
    String(expectedVersion),
    JSON.stringify(data),
    String(now),
    String(retentionSeconds),
    data.instanceId,
    String(now - retentionSeconds * 1000),
    String(-historyLimit - 1)
  )
  if (updated !== 1) {
    throw new WorkflowInstanceConflictError(data.workflowId, data.instanceId)
  }
}

export async function loadInstanceRecord (
  workflowId: string,
  instanceId: string,
  deps?: Partial<WorkflowInstanceDeps>
): Promise<WorkflowInstanceStorageData | null> {
  const redis = resolveInstanceDep('redis', deps)
  const raw = await redis.get(`workflow-instance:${workflowId}:${instanceId}`)
  if (raw === null) return null
  return workflowInstanceStorageSchema.parse(JSON.parse(raw) as unknown)
}

export async function listInstanceRecords (
  workflowId: string,
  offset: number,
  limit: number,
  deps?: Partial<WorkflowInstanceDeps>
): Promise<WorkflowInstanceStorageData[]> {
  const redis = resolveInstanceDep('redis', deps)
  const indexKey = `workflow-instances:${workflowId}`
  const start = Math.max(0, offset)
  const stop = start + Math.max(1, limit) - 1
  const instanceIds = await redis.zrevrange(indexKey, start, stop)
  if (instanceIds.length === 0) return []
  const records = await redis.mget(...instanceIds.map(id => `workflow-instance:${workflowId}:${id}`))
  const missingIds = instanceIds.filter((_, index) => records[index] === null)
  if (missingIds.length > 0) {
    await redis.zrem(indexKey, ...missingIds)
  }
  return records
    .filter(record => record !== null)
    .map(raw => workflowInstanceStorageSchema.parse(JSON.parse(raw) as unknown))
}

export function createQueuedStep<T extends ActionContract> (
  jobId: string,
  jobData: ActionJobData<T>,
  retryOfJobId?: string
): WorkflowStepExecution {
  const queuedAt = Date.now()
  return {
    jobId,
    stateName: jobData.stateName,
    actionType: jobData.actionType,
    status: 'queued',
    input: jobData.input,
    attempts: 0,
    queuedAt,
    retryOfJobId,
    logs: [{ timestamp: queuedAt, level: 'info', message: 'Step queued.' }]
  }
}

export function getFailStateReason (state: { Error?: string; Cause?: string }): string {
  return state.Cause ?? state.Error ?? 'Workflow entered a Fail state.'
}
