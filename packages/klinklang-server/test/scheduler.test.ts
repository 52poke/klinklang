import type { Workflow } from '@mudkipme/klinklang-prisma'
import type { Job, JobSchedulerJson, Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { deepEqual, equal, match } from 'node:assert/strict'
import { setImmediate as waitForImmediate } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { pino, type Logger } from 'pino'
import type { CronTriggerJobData } from '../src/actions/interfaces.ts'
import type { Config } from '../src/lib/config.ts'
import { CronScheduler, getCronSchedulerId, type CronSchedulerQueue } from '../src/lib/cron.ts'
import type { PrismaClient } from '../src/lib/database.ts'
import type { Notification } from '../src/lib/notification.ts'
import { CRON_TRIGGER_JOB_NAME, WorkflowRunner } from '../src/lib/workflow-runner.ts'
import WorkflowInstance from '../src/models/workflow-instance.ts'
import { InMemoryRedis } from './support/in-memory-redis.ts'

const scheduledWorkflow = {
  id: '00000000-0000-4000-8000-000000000010',
  name: 'Scheduled workflow',
  isPrivate: false,
  enabled: true,
  triggers: [{ type: 'TRIGGER_CRON', pattern: '* * * * *' }],
  definition: { StartAt: 'Done', States: { Done: { Type: 'Succeed' } } },
  currentRevision: 1,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  userId: null
} as unknown as Workflow

const loggerStub = (errors: string[] = []): Logger => ({
  error: (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  }
}) as unknown as Logger

const createQueueStub = (initial: JobSchedulerJson[] = []): {
  queue: CronSchedulerQueue
  schedulers: Map<string, JobSchedulerJson>
  upserts: Array<{ id: string; pattern?: string; name?: string; data?: unknown }>
  removals: string[]
} => {
  const schedulers = new Map(initial.map(entry => [entry.key, entry]))
  const upserts: Array<{ id: string; pattern?: string; name?: string; data?: unknown }> = []
  const removals: string[] = []
  const queue = {
    getJobSchedulers: async () => {
      await Promise.resolve()
      return Array.from(schedulers.values())
    },
    upsertJobScheduler: async (
      id: string,
      repeatOpts: { pattern?: string },
      template?: { name?: string; data?: unknown }
    ) => {
      await Promise.resolve()
      upserts.push({ id, pattern: repeatOpts.pattern, name: template?.name, data: template?.data })
      schedulers.set(id, {
        key: id,
        name: template?.name ?? id,
        pattern: repeatOpts.pattern,
        template: { data: template?.data }
      })
      return {}
    },
    removeJobScheduler: async (id: string) => {
      await Promise.resolve()
      removals.push(id)
      return schedulers.delete(id)
    }
  } as unknown as CronSchedulerQueue
  return { queue, schedulers, upserts, removals }
}

void describe('cron scheduler', () => {
  void test('registers BullMQ job schedulers and skips unchanged entries on sync', async () => {
    const stub = createQueueStub()
    const prisma = {
      workflow: {
        findMany: async () => {
          await Promise.resolve()
          return [scheduledWorkflow]
        }
      }
    }
    const scheduler = new CronScheduler({
      prisma: prisma as unknown as PrismaClient,
      queue: stub.queue,
      logger: loggerStub(),
      notification: new EventTarget() as Notification
    })

    await scheduler.start()
    const expectedId = getCronSchedulerId(scheduledWorkflow.id, '* * * * *')
    equal(stub.upserts.length, 1)
    deepEqual(stub.upserts[0], {
      id: expectedId,
      pattern: '* * * * *',
      name: CRON_TRIGGER_JOB_NAME,
      data: {
        workflowId: scheduledWorkflow.id,
        trigger: { type: 'TRIGGER_CRON', pattern: '* * * * *' }
      }
    })

    await scheduler.sync()
    equal(stub.upserts.length, 1)
    scheduler.stop()
  })

  void test('removes stale cron schedulers on workflow update without touching other schedulers', async () => {
    const notification = new EventTarget()
    const stub = createQueueStub([{ key: 'other:job', name: 'other', pattern: '0 * * * *' }])
    let queryCount = 0
    const prisma = {
      workflow: {
        findMany: async () => {
          await Promise.resolve()
          queryCount += 1
          return queryCount === 1 ? [scheduledWorkflow] : []
        }
      }
    }
    const scheduler = new CronScheduler({
      prisma: prisma as unknown as PrismaClient,
      queue: stub.queue,
      logger: loggerStub(),
      notification: notification as Notification
    })

    await scheduler.start()
    const expectedId = getCronSchedulerId(scheduledWorkflow.id, '* * * * *')
    equal(stub.schedulers.has(expectedId), true)

    notification.dispatchEvent(new CustomEvent('notification', {
      detail: { type: 'WORKFLOW_EVENTBUS_UPDATE' }
    }))
    await waitForImmediate()
    await waitForImmediate()

    equal(queryCount, 2)
    deepEqual(stub.removals, [expectedId])
    equal(stub.schedulers.has('other:job'), true)
    scheduler.stop()
  })

  void test('logs invalid cron expressions without creating job schedulers', async () => {
    const errors: string[] = []
    const stub = createQueueStub()
    const prisma = {
      workflow: {
        findMany: async () => {
          await Promise.resolve()
          return [{
            ...scheduledWorkflow,
            triggers: [{ type: 'TRIGGER_CRON', pattern: 'not a cron expression' }]
          }]
        }
      }
    }
    const scheduler = new CronScheduler({
      prisma: prisma as unknown as PrismaClient,
      queue: stub.queue,
      logger: loggerStub(errors),
      notification: new EventTarget() as Notification
    })

    await scheduler.start()

    equal(stub.upserts.length, 0)
    match(errors.join('\n'), /invalid cron pattern/v)
    scheduler.stop()
  })

  void test('executes fired cron jobs only when the workflow and trigger are still enabled', async () => {
    const redis = new InMemoryRedis()
    let workflowRecord: Workflow | null = scheduledWorkflow
    const deps = {
      config: { get: () => ({ instanceRetentionSeconds: 3600, instanceHistoryLimit: 100 }) } as unknown as Config,
      prisma: {
        workflow: {
          findUnique: async () => await Promise.resolve(workflowRecord)
        }
      } as unknown as PrismaClient,
      redis: redis as unknown as Redis,
      queue: {} as unknown as Queue,
      logger: pino({ enabled: false })
    }
    const runner = new WorkflowRunner(deps)
    const job = {
      name: CRON_TRIGGER_JOB_NAME,
      data: {
        workflowId: scheduledWorkflow.id,
        trigger: { type: 'TRIGGER_CRON', pattern: '* * * * *' }
      }
    } as unknown as Job<CronTriggerJobData>

    await runner.processJob(job)
    equal((await WorkflowInstance.getInstancesOfWorkflow(scheduledWorkflow.id, 0, 10, deps)).length, 1)

    workflowRecord = { ...scheduledWorkflow, enabled: false }
    await runner.processJob(job)
    equal((await WorkflowInstance.getInstancesOfWorkflow(scheduledWorkflow.id, 0, 10, deps)).length, 1)
  })
})
