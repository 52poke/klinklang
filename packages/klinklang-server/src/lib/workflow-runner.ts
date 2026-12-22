import type { PrismaClient, User, Workflow } from '@mudkipme/klinklang-prisma'
import { UnrecoverableError, type Job, type Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { setTimeout as delay } from 'node:timers/promises'
import type { Logger } from 'pino'
import type {
  ActionContract,
  ActionExecutionContext,
  ActionJobData,
  ActionJobResult,
  CronTriggerJobData
} from '../actions/interfaces.ts'
import {
  getActionJobOptions,
  getActionRegistration,
  type ActionRegistration
} from '../actions/register.ts'
import { parseWorkflowTriggers } from '../models/workflow-data.ts'
import WorkflowInstance, {
  type PlannedTransition,
  type WorkflowInstanceDeps
} from '../models/workflow-instance.ts'
import type { Config } from './config.ts'

export const CRON_TRIGGER_JOB_NAME = 'CRON_TRIGGER'

export type ActionResolver = <T extends ActionContract>(actionType: string) => ActionRegistration<T> | undefined

export interface WorkflowRunnerDeps {
  config: Config
  prisma: PrismaClient
  redis: Redis
  queue: Queue
  logger: Logger
  resolveAction?: ActionResolver
}

export class WorkflowRunner {
  readonly #deps: WorkflowRunnerDeps
  readonly #instanceDeps: WorkflowInstanceDeps
  readonly #resolveAction: ActionResolver

  public constructor (deps: WorkflowRunnerDeps) {
    this.#deps = deps
    this.#instanceDeps = {
      config: deps.config,
      prisma: deps.prisma,
      redis: deps.redis,
      queue: deps.queue
    }
    this.#resolveAction = deps.resolveAction ?? getActionRegistration
  }

  public async processJob (job: Job): Promise<unknown> {
    if (job.name === CRON_TRIGGER_JOB_NAME) {
      await this.runCronTriggerJob(job as Job<CronTriggerJobData>)
      return undefined
    }
    return await this.runActionJob(job as Job<ActionJobData<ActionContract>, ActionJobResult<ActionContract>>)
  }

  public async runCronTriggerJob (job: Job<CronTriggerJobData>): Promise<void> {
    const workflow = await this.#deps.prisma.workflow.findUnique({
      where: { id: job.data.workflowId }
    })
    if (workflow?.enabled !== true) {
      return
    }
    const hasTrigger = parseWorkflowTriggers(workflow).some(trigger =>
      trigger.type === 'TRIGGER_CRON' && trigger.pattern === job.data.trigger.pattern
    )
    if (!hasTrigger) {
      return
    }
    await WorkflowInstance.create(workflow, job.data.trigger, undefined, this.#instanceDeps)
  }

  public async runActionJob<T extends ActionContract> (
    job: Job<ActionJobData<T>, ActionJobResult<T>>
  ): Promise<ActionJobResult<T>> {
    const stepResult = await this.executeAndCommitStep(job).catch(async (error: unknown) => {
      if (
        !(error instanceof Error && (
          error.message === 'WORKFLOW_INSTANCE_CANCELLED'
          || error.message === 'WORKFLOW_INSTANCE_NOT_FOUND'
        ))
      ) {
        const reason = error instanceof Error ? error.message : String(error)
        const attempts = job.opts.attempts ?? 1
        const willRetry = !(error instanceof UnrecoverableError) && (job.attemptsMade + 1) < attempts
        await this.recordFailureSafely({
          workflowId: job.data.workflowId,
          instanceId: job.data.instanceId,
          jobId: job.id,
          reason,
          willRetry
        })
      }
      throw error
    })

    if (stepResult.cancelled || stepResult.planned.status !== 'task') {
      return { output: stepResult.output, nextJobId: undefined }
    }

    const { planned } = stepResult
    try {
      await this.#deps.queue.add(
        planned.jobData.actionType,
        planned.jobData,
        getActionJobOptions(planned.jobData.actionType, planned.jobId)
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await this.recordFailureSafely({
        workflowId: job.data.workflowId,
        instanceId: job.data.instanceId,
        jobId: planned.jobId,
        reason,
        willRetry: false
      })
      throw error
    }
    return { output: stepResult.output, nextJobId: planned.jobId }
  }

  private async executeAndCommitStep<T extends ActionContract> (
    job: Job<ActionJobData<T>, ActionJobResult<T>>
  ): Promise<
    | { cancelled: true; output: T['output'] }
    | { cancelled: false; output: T['output']; planned: PlannedTransition<T> }
  > {
    const registration = this.#resolveAction<T>(job.data.actionType)
    if (registration === undefined) {
      throw new UnrecoverableError('UNKNOWN_ACTION_TYPE')
    }
    const parsedInput = registration.inputSchema.safeParse(job.data.input)
    if (!parsedInput.success) {
      throw new UnrecoverableError(parsedInput.error.message)
    }

    const started = await WorkflowInstance.updateWithRetry(
      job.data.workflowId,
      job.data.instanceId,
      (instance) => {
        if (instance.status === 'cancelled') {
          throw new UnrecoverableError('WORKFLOW_INSTANCE_CANCELLED')
        }
        instance.applyStarted(job.id, job.data.stateName)
        return { save: true, result: undefined }
      },
      this.#instanceDeps
    )
    if (started.instance === null) {
      throw new UnrecoverableError('WORKFLOW_INSTANCE_NOT_FOUND')
    }

    const actionAbort = new AbortController()
    const rawOutput = await this.executeWithTimeout(registration, parsedInput.data, job, actionAbort)
    const output = registration.outputSchema.parse(rawOutput)
    if (actionAbort.signal.aborted) {
      throw new Error(`ACTION_TIMEOUT: ${registration.timeoutMs}ms`)
    }

    const committed = await WorkflowInstance.updateWithRetry<
      { cancelled: true } | { cancelled: false; planned: PlannedTransition<T> }
    >(
      job.data.workflowId,
      job.data.instanceId,
      async (instance) => {
        if (instance.status === 'cancelled') {
          return { save: false, result: { cancelled: true } }
        }
        await instance.applyStepOutput(job.id, job.data.stateName, output)
        const planned = await instance.planNextTransition<T>(job.data.stateName)
        return { save: true, result: { cancelled: false, planned } }
      },
      this.#instanceDeps
    )
    if (committed.instance === null || committed.result === undefined) {
      throw new UnrecoverableError('WORKFLOW_INSTANCE_NOT_FOUND')
    }
    return committed.result.cancelled
      ? { cancelled: true, output }
      : { cancelled: false, output, planned: committed.result.planned }
  }

  private async executeWithTimeout<T extends ActionContract> (
    registration: ActionRegistration<T>,
    input: T['input'],
    job: Job<ActionJobData<T>, ActionJobResult<T>>,
    actionAbort: AbortController
  ): Promise<T['output']> {
    let cachedWorkflow: (Workflow & { user: User | null }) | null | undefined = undefined
    const context: ActionExecutionContext = {
      jobId: job.id,
      workflowId: job.data.workflowId,
      instanceId: job.data.instanceId,
      stateName: job.data.stateName,
      signal: actionAbort.signal,
      getWorkflow: async () => {
        if (cachedWorkflow !== undefined) {
          return cachedWorkflow
        }
        cachedWorkflow = await this.#deps.prisma.workflow.findUnique({
          where: { id: job.data.workflowId },
          include: { user: true }
        })
        return cachedWorkflow
      },
      log: async (message, level = 'info') => {
        if (actionAbort.signal.aborted) {
          return
        }
        await WorkflowInstance.updateWithRetry(
          job.data.workflowId,
          job.data.instanceId,
          instance => ({
            save: instance.status !== 'cancelled' && instance.applyStepLog(job.id, level, message),
            result: undefined
          }),
          this.#instanceDeps
        )
      }
    }

    const Worker = registration.worker
    const processor = new Worker(input, context)
    const timerAbort = new AbortController()
    const timeout = delay(registration.timeoutMs, undefined, {
      signal: timerAbort.signal,
      ref: false
    }).then(() => {
      const timeoutError = new Error(`ACTION_TIMEOUT: ${registration.timeoutMs}ms`)
      actionAbort.abort(timeoutError)
      throw timeoutError
    })

    try {
      const execution = Promise.resolve().then(async () => await processor.process())
      return await Promise.race([execution, timeout])
    } finally {
      timerAbort.abort()
    }
  }

  private async recordFailureSafely ({
    workflowId,
    instanceId,
    jobId,
    reason,
    willRetry
  }: {
    workflowId: string
    instanceId: string
    jobId: string | undefined
    reason: string
    willRetry: boolean
  }): Promise<void> {
    try {
      await WorkflowInstance.updateWithRetry(
        workflowId,
        instanceId,
        instance => ({
          save: instance.applyJobFailure(jobId, reason, willRetry),
          result: undefined
        }),
        this.#instanceDeps
      )
    } catch (error) {
      this.#deps.logger.error({ err: error, workflowId, instanceId, jobId }, 'failed to record workflow job failure')
    }
  }
}
