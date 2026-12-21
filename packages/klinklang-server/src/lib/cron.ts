import type { WorkflowTrigger } from '@mudkipme/klinklang-domain'
import { CronExpressionParser } from 'cron-parser'
import type { Redis } from 'ioredis'
import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import type { PrismaClient } from '../lib/database.ts'
import { parseWorkflowTriggers } from '../models/workflow-data.ts'
import { createInstanceWithWorkflow } from '../models/workflow.ts'
import type { MessageType, Notification } from './notification.ts'

interface CronTriggerEntry {
  workflowId: string
  trigger: Extract<WorkflowTrigger, { type: 'TRIGGER_CRON' }>
}

interface CronSchedulerDeps {
  prisma: PrismaClient
  redis: Redis
  logger: Logger
  notification: Notification
}

const LOCK_TTL_SECONDS = 60
export const MAX_TIMER_DELAY_MS = 2_147_483_647

export const getTimerDelay = (delayMs: number): number => Math.min(delayMs, MAX_TIMER_DELAY_MS)

export class CronScheduler {
  readonly #timers = new Map<string, NodeJS.Timeout>()
  #activeKeys = new Set<string>()
  readonly #deps: CronSchedulerDeps
  #stopped = false

  constructor (deps: CronSchedulerDeps) {
    this.#deps = deps
  }

  readonly #handleNotification = (event: Event): void => {
    const evt = event as CustomEvent<MessageType>
    if (evt.detail.type === 'WORKFLOW_EVENTBUS_UPDATE') {
      this.refresh().catch((error: unknown) => {
        this.#deps.logger.error({ err: error }, 'cron refresh failed')
      })
    }
  }

  async start (): Promise<void> {
    this.#stopped = false
    await this.refresh()
    this.#deps.notification.addEventListener('notification', this.#handleNotification)
  }

  stop (): void {
    this.#stopped = true
    this.#activeKeys.clear()
    this.#deps.notification.removeEventListener('notification', this.#handleNotification)
    for (const timer of this.#timers.values()) {
      clearTimeout(timer)
    }
    this.#timers.clear()
  }

  private scheduleNext (entry: CronTriggerEntry, afterTimestamp?: number): void {
    const key = CronScheduler.getKey(entry)
    if (this.#stopped || !this.#activeKeys.has(key)) {
      return
    }
    const baseTime = afterTimestamp === undefined ? Date.now() : Math.max(Date.now(), afterTimestamp)
    const nextRun = (() => {
      try {
        const interval = CronExpressionParser.parse(entry.trigger.pattern, { currentDate: new Date(baseTime) })
        return interval.next().toDate().getTime()
      } catch (error) {
        this.#deps.logger.error({ err: error, pattern: entry.trigger.pattern }, 'invalid cron pattern')
        return null
      }
    })()

    if (nextRun === null) {
      return
    }

    const delayMs = Math.max(0, nextRun - Date.now())
    const timer = setTimeout(() => {
      if (delayMs > MAX_TIMER_DELAY_MS) {
        this.#timers.delete(key)
        this.scheduleNext(entry, afterTimestamp)
        return
      }
      void this.runTrigger(entry, nextRun)
    }, getTimerDelay(delayMs))
    this.#timers.set(key, timer)
  }

  private async runTrigger (entry: CronTriggerEntry, scheduledAt: number): Promise<void> {
    const key = CronScheduler.getKey(entry)
    this.#timers.delete(key)

    try {
      const ok = await this.#deps.redis.set(
        CronScheduler.getLockKey(entry, scheduledAt),
        '1',
        'EX',
        LOCK_TTL_SECONDS,
        'NX'
      )
      if (ok === null) {
        return
      }

      const workflow = await this.#deps.prisma.workflow.findUnique({ where: { id: entry.workflowId } })
      if (workflow?.enabled !== true) {
        this.#activeKeys.delete(key)
        return
      }

      await createInstanceWithWorkflow(workflow, entry.trigger)
    } catch (error) {
      this.#deps.logger.error({ err: error, workflowId: entry.workflowId }, 'cron trigger failed')
    } finally {
      this.scheduleNext(entry, scheduledAt)
    }
  }

  private async refresh (): Promise<void> {
    const workflows = await this.#deps.prisma.workflow.findMany({
      where: {
        enabled: true,
        triggers: {
          array_contains: [{ type: 'TRIGGER_CRON' }]
        }
      }
    })

    const entries: CronTriggerEntry[] = []
    for (const workflow of workflows) {
      for (const trigger of parseWorkflowTriggers(workflow)) {
        if (trigger.type === 'TRIGGER_CRON') {
          entries.push({ workflowId: workflow.id, trigger })
        }
      }
    }

    const activeKeys = new Set(entries.map(entry => CronScheduler.getKey(entry)))
    this.#activeKeys = activeKeys
    for (const [key, timer] of this.#timers.entries()) {
      if (!activeKeys.has(key)) {
        clearTimeout(timer)
        this.#timers.delete(key)
      }
    }

    for (const entry of entries) {
      const key = CronScheduler.getKey(entry)
      if (!this.#timers.has(key)) {
        this.scheduleNext(entry)
      }
    }
  }

  private static getKey (entry: CronTriggerEntry): string {
    return `${entry.workflowId}:${entry.trigger.pattern}`
  }

  private static getLockKey (entry: CronTriggerEntry, scheduledAt: number): string {
    const hash = createHash('sha256').update(entry.trigger.pattern).digest('hex')
    return `cron:trigger:${entry.workflowId}:${hash}:${scheduledAt}`
  }
}

export const startCronScheduler = async (deps: CronSchedulerDeps): Promise<CronScheduler> => {
  const scheduler = new CronScheduler(deps)
  await scheduler.start()
  return scheduler
}
