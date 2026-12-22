import type { JobSchedulerJson, Queue } from 'bullmq'
import { CronExpressionParser } from 'cron-parser'
import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import type { CronTriggerJobData } from '../actions/interfaces.ts'
import type { PrismaClient } from '../lib/database.ts'
import { parseWorkflowTriggers } from '../models/workflow-data.ts'
import type { MessageType, Notification } from './notification.ts'
import { CRON_TRIGGER_JOB_NAME } from './workflow-runner.ts'

const SCHEDULER_ID_PREFIX = 'cron:'

export interface CronSchedulerQueue {
  getJobSchedulers: Queue['getJobSchedulers']
  upsertJobScheduler: Queue['upsertJobScheduler']
  removeJobScheduler: Queue['removeJobScheduler']
}

interface CronSchedulerDeps {
  prisma: PrismaClient
  queue: CronSchedulerQueue
  logger: Logger
  notification: Notification
}

export const getCronSchedulerId = (workflowId: string, pattern: string): string => {
  const hash = createHash('sha256').update(pattern).digest('hex').slice(0, 16)
  return `${SCHEDULER_ID_PREFIX}${workflowId}:${hash}`
}

export class CronScheduler {
  readonly #deps: CronSchedulerDeps
  #syncing = Promise.resolve()

  constructor (deps: CronSchedulerDeps) {
    this.#deps = deps
  }

  readonly #handleNotification = (event: Event): void => {
    const evt = event as CustomEvent<MessageType>
    if (evt.detail.type === 'WORKFLOW_EVENTBUS_UPDATE') {
      this.sync().catch((error: unknown) => {
        this.#deps.logger.error({ err: error }, 'cron refresh failed')
      })
    }
  }

  async start (): Promise<void> {
    await this.sync()
    this.#deps.notification.addEventListener('notification', this.#handleNotification)
  }

  stop (): void {
    this.#deps.notification.removeEventListener('notification', this.#handleNotification)
  }

  public async sync (): Promise<void> {
    this.#syncing = this.#syncing.catch(() => undefined).then(async () => {
      await this.syncSchedulers()
    })
    await this.#syncing
  }

  private async syncSchedulers (): Promise<void> {
    const workflows = await this.#deps.prisma.workflow.findMany({
      where: {
        enabled: true,
        triggers: {
          array_contains: [{ type: 'TRIGGER_CRON' }]
        }
      }
    })

    const desired = new Map<string, CronTriggerJobData>()
    for (const workflow of workflows) {
      for (const trigger of parseWorkflowTriggers(workflow)) {
        if (trigger.type !== 'TRIGGER_CRON') {
          continue
        }
        try {
          CronExpressionParser.parse(trigger.pattern)
        } catch (error) {
          this.#deps.logger.error({ err: error, pattern: trigger.pattern }, 'invalid cron pattern')
          continue
        }
        const schedulerId = getCronSchedulerId(workflow.id, trigger.pattern)
        desired.set(schedulerId, { workflowId: workflow.id, trigger })
      }
    }

    const existing = await this.#deps.queue.getJobSchedulers(0, -1)
    const existingByKey = new Map<string, JobSchedulerJson>(
      existing
        .filter(scheduler => scheduler.key.startsWith(SCHEDULER_ID_PREFIX))
        .map(scheduler => [scheduler.key, scheduler])
    )

    for (const key of existingByKey.keys()) {
      if (!desired.has(key)) {
        await this.#deps.queue.removeJobScheduler(key)
      }
    }

    for (const [schedulerId, entry] of desired) {
      if (existingByKey.get(schedulerId)?.pattern === entry.trigger.pattern) {
        continue
      }
      await this.#deps.queue.upsertJobScheduler(
        schedulerId,
        { pattern: entry.trigger.pattern },
        {
          name: CRON_TRIGGER_JOB_NAME,
          data: entry,
          opts: { attempts: 1 }
        }
      )
    }
  }
}

export const startCronScheduler = async (deps: CronSchedulerDeps): Promise<CronScheduler> => {
  const scheduler = new CronScheduler(deps)
  await scheduler.start()
  return scheduler
}
