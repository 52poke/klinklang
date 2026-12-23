import { asClass, asValue, createContainer } from 'awilix'
import type { PrismaClient, Workflow } from '@mudkipme/klinklang-prisma'
import type { Job, JobsOptions, Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { pino } from 'pino'
import { z } from 'zod'
import { ActionWorker } from '../src/actions/base.ts'
import type { ActionContract, ActionJobData, ActionJobResult } from '../src/actions/interfaces.ts'
import type { ActionRegistration } from '../src/actions/register.ts'
import type { RegExpAction } from '../src/actions/string.ts'
import type { Config } from '../src/lib/config.ts'
import { WorkflowRunner } from '../src/lib/workflow-runner.ts'
import WorkflowInstance, { type WorkflowInstanceDeps } from '../src/models/workflow-instance.ts'
import { InMemoryRedis } from './support/in-memory-redis.ts'

interface QueuedJob<T> {
  id: string
  name: string
  data: T
  opts: JobsOptions
  attemptsMade: number
}

const workflowId = '00000000-0000-4000-8000-000000000020'

const regexpWorkflow: Workflow = {
  id: workflowId,
  name: 'Extract and route',
  isPrivate: false,
  enabled: true,
  triggers: [{ type: 'TRIGGER_MANUAL' }],
  currentRevision: 1,
  definition: {
    StartAt: 'Match',
    States: {
      Match: {
        Type: 'Task',
        Resource: 'REGEXP_MATCH',
        Parameters: {
          'text.$': '$.payload.text',
          pattern: '\\d+'
        },
        ResultPath: '$.match',
        Next: 'Summarize'
      },
      Summarize: {
        Type: 'Pass',
        Parameters: { 'value.$': '$.match.matches[0]' },
        ResultPath: '$.summary',
        Next: 'Route'
      },
      Route: {
        Type: 'Choice',
        Choices: [{ Variable: '$.summary.value', StringEquals: '42', Next: 'Done' }],
        Default: 'Failed'
      },
      Done: { Type: 'Succeed' },
      Failed: { Type: 'Fail', Error: 'NO_MATCH' }
    }
  },
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  userId: null
}

void describe('worker and Redis integration', () => {
  let redis = new InMemoryRedis()
  let queuedJobs: Array<QueuedJob<ActionJobData<RegExpAction>>> = []
  let deps: WorkflowInstanceDeps = {} as unknown as WorkflowInstanceDeps
  let runner: WorkflowRunner = {} as unknown as WorkflowRunner

  beforeEach(() => {
    redis = new InMemoryRedis()
    queuedJobs = []
    const queue = {
      add: async (name: string, data: ActionJobData<RegExpAction>, options: JobsOptions) => {
        await Promise.resolve()
        if (typeof options.jobId !== 'string') {
          throw new Error('jobId is required')
        }
        const job = { id: options.jobId, name, data, opts: options, attemptsMade: 0 }
        queuedJobs.push(job)
        return job
      },
      getJob: async (jobId: string) => {
        await Promise.resolve()
        const queued = queuedJobs.find(candidate => candidate.id === jobId)
        if (queued === undefined) return undefined
        return {
          getState: async () => await Promise.resolve('waiting'),
          remove: async () => {
            await Promise.resolve()
            queuedJobs = queuedJobs.filter(candidate => candidate.id !== jobId)
          }
        }
      }
    }
    const config = {
      get: (key: string) => {
        if (key === 'workflow') {
          return { instanceRetentionSeconds: 3600, instanceHistoryLimit: 100 }
        }
        throw new Error(`Unexpected config key: ${key}`)
      }
    }
    deps = {
      config: config as unknown as Config,
      prisma: {} as unknown as PrismaClient,
      redis: redis as unknown as Redis,
      queue: queue as unknown as Queue
    }
    runner = new WorkflowRunner({
      ...deps,
      logger: pino({ enabled: false })
    })
  })

  void test('runs a queued action through pass and choice states and persists completion', async () => {
    const instance = await WorkflowInstance.create(
      regexpWorkflow,
      { type: 'TRIGGER_MANUAL' },
      { text: 'answer: 42' },
      deps
    )

    equal(instance.status, 'pending')
    equal(queuedJobs.length, 1)
    equal(queuedJobs[0].name, 'REGEXP_MATCH')
    equal(queuedJobs[0].opts.attempts, 2)
    deepEqual(queuedJobs[0].opts.backoff, { type: 'fixed', delay: 250 })
    deepEqual(queuedJobs[0].data.input, { text: 'answer: 42', pattern: '\\d+' })

    const queued = queuedJobs[0]
    const job = queued as unknown as Job<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>
    const result = await runner.runActionJob(job)

    deepEqual(result, { output: { matches: ['42'] }, nextJobId: undefined })
    const persisted = await WorkflowInstance.getInstance(workflowId, instance.instanceId, deps)
    ok(persisted !== null)
    equal(persisted.status, 'completed')
    equal(persisted.steps.length, 1)
    equal(persisted.steps[0].status, 'completed')
    equal(persisted.steps[0].attempts, 1)
    deepEqual(persisted.steps[0].input, { text: 'answer: 42', pattern: '\\d+' })
    deepEqual(persisted.steps[0].output, { matches: ['42'] })
    ok(persisted.steps[0].durationMs !== undefined)
    ok(persisted.steps[0].logs.some(log => log.message === 'Step completed.'))
    deepEqual(persisted.context, {
      payload: { text: 'answer: 42' },
      match: { matches: ['42'] },
      summary: { value: '42' }
    })
    equal(redis.expirations.get(`workflow-instance:${workflowId}:${instance.instanceId}`), 3600)
    deepEqual(await WorkflowInstance.getInstancesOfWorkflow(workflowId, 0, 20, deps), [persisted])
  })

  void test('persists a terminal failure without enqueueing a worker job', async () => {
    const workflow: Workflow = {
      ...regexpWorkflow,
      id: `${workflowId.slice(0, -1)}1`,
      definition: {
        StartAt: 'Rejected',
        States: { Rejected: { Type: 'Fail', Error: 'REJECTED' } }
      }
    }

    const instance = await WorkflowInstance.create(workflow, { type: 'TRIGGER_MANUAL' }, undefined, deps)
    const persisted = await WorkflowInstance.getInstance(workflow.id, instance.instanceId, deps)

    equal(queuedJobs.length, 0)
    ok(persisted !== null)
    equal(persisted.status, 'failed')
    equal(persisted.failureReason, 'REJECTED')
    ok(persisted.completedAt !== undefined)
    await rejects(persisted.retry(), /WORKFLOW_INSTANCE_NOT_RETRYABLE/v)
  })

  void test('records failure details and manually retries the failed step', async () => {
    const instance = await WorkflowInstance.create(
      regexpWorkflow,
      { type: 'TRIGGER_MANUAL' },
      { text: 'no match' },
      deps
    )
    await instance.started(instance.firstJobId, 'Match')
    await instance.recordJobFailure(instance.firstJobId, 'Remote service unavailable', false)

    equal(instance.status, 'failed')
    equal(instance.failureReason, 'Remote service unavailable')
    equal(instance.steps[0].status, 'failed')
    equal(instance.steps[0].failureReason, 'Remote service unavailable')

    await instance.retry()

    equal(instance.status, 'pending')
    equal(instance.failureReason, undefined)
    equal(instance.steps.length, 2)
    equal(instance.steps[1].status, 'queued')
    equal(instance.steps[1].retryOfJobId, instance.firstJobId)
    equal(queuedJobs.length, 2)
  })

  void test('cancels and removes queued work while preserving inspection history', async () => {
    const instance = await WorkflowInstance.create(
      regexpWorkflow,
      { type: 'TRIGGER_MANUAL' },
      { text: '42' },
      deps
    )

    await instance.cancel()

    equal(instance.status, 'cancelled')
    equal(instance.failureReason, 'Cancelled by user.')
    equal(instance.steps[0].status, 'cancelled')
    ok(instance.steps[0].logs.some(log => log.message === 'Queued job removed.'))
    equal(queuedJobs.length, 0)
  })

  void test('aborts timed-out actions and records failure without committing late output', async () => {
    let observedAbort = false
    const deferred = Promise.withResolvers<undefined>()
    class HangingWorker extends ActionWorker<{ input: Record<string, unknown>; output: { ok: boolean } }> {
      public async process (): Promise<{ ok: boolean }> {
        this.signal.addEventListener('abort', () => { observedAbort = true })
        await deferred.promise
        return { ok: true }
      }
    }
    const hangingRegistration: ActionRegistration<{ input: Record<string, unknown>; output: { ok: boolean } }> = {
      worker: HangingWorker,
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.object({ ok: z.boolean() }),
      display: { label: 'Hang', description: 'Hang', category: 'network' },
      timeoutMs: 25,
      retry: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
      sideEffect: 'none',
      idempotency: 'idempotent'
    }
    const timeoutRunner = new WorkflowRunner(
      { ...deps, logger: pino({ enabled: false }) },
      <T extends ActionContract>() => hangingRegistration as unknown as ActionRegistration<T>
    )
    const instance = await WorkflowInstance.create(
      regexpWorkflow,
      { type: 'TRIGGER_MANUAL' },
      { text: '42' },
      deps
    )
    const job = {
      id: instance.firstJobId,
      attemptsMade: 0,
      opts: { attempts: 1 },
      data: {
        actionType: 'REGEXP_MATCH',
        input: { text: '42', pattern: '\\d+' },
        workflowId,
        instanceId: instance.instanceId,
        stateName: 'Match'
      }
    } as unknown as Job<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>

    await rejects(timeoutRunner.runActionJob(job), /ACTION_TIMEOUT: 25ms/v)
    equal(observedAbort, true)
    deferred.resolve(undefined)
    await Promise.resolve()

    const persisted = await WorkflowInstance.getInstance(workflowId, instance.instanceId, deps)
    ok(persisted !== null)
    equal(persisted.status, 'failed')
    equal(persisted.failureReason, 'ACTION_TIMEOUT: 25ms')
    equal(persisted.steps[0].status, 'failed')
  })

  void test('preserves concurrent cancellation via CAS when a running step finishes', async () => {
    let instanceRef: WorkflowInstance | undefined = undefined
    class CancellingWorker extends ActionWorker<RegExpAction> {
      public async process (): Promise<{ matches: string[] }> {
        await instanceRef?.cancel('Stopped mid-flight.')
        return { matches: [this.input.text] }
      }
    }
    const cancellingRegistration: ActionRegistration<RegExpAction> = {
      worker: CancellingWorker,
      inputSchema: z.object({ text: z.string(), pattern: z.string() }),
      outputSchema: z.object({ matches: z.array(z.string()) }),
      display: { label: 'Cancel', description: 'Cancel', category: 'transformation' },
      timeoutMs: 1000,
      retry: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
      sideEffect: 'none',
      idempotency: 'idempotent'
    }
    const cancelRunner = new WorkflowRunner(
      { ...deps, logger: pino({ enabled: false }) },
      <T extends ActionContract>() => cancellingRegistration as unknown as ActionRegistration<T>
    )
    instanceRef = await WorkflowInstance.create(
      regexpWorkflow,
      { type: 'TRIGGER_MANUAL' },
      { text: '42' },
      deps
    )
    const job = {
      id: instanceRef.firstJobId,
      attemptsMade: 0,
      opts: { attempts: 1 },
      data: {
        actionType: 'REGEXP_MATCH',
        input: { text: '42', pattern: '\\d+' },
        workflowId,
        instanceId: instanceRef.instanceId,
        stateName: 'Match'
      }
    } as unknown as Job<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>

    await cancelRunner.runActionJob(job)

    const persisted = await WorkflowInstance.getInstance(workflowId, instanceRef.instanceId, deps)
    ok(persisted !== null)
    equal(persisted.status, 'cancelled')
    equal(persisted.failureReason, 'Stopped mid-flight.')
    equal(queuedJobs.length, 0)
  })

  void test('resolves WorkflowRunner cleanly through an Awilix proxy container', () => {
    const container = createContainer()
    container.register({
      config: asValue(deps.config),
      prisma: asValue(deps.prisma),
      redis: asValue(deps.redis),
      queue: asValue(deps.queue),
      logger: asValue(pino({ enabled: false })),
      workflowRunner: asClass(WorkflowRunner).singleton()
    })

    const resolved = container.resolve<WorkflowRunner>('workflowRunner')
    ok(resolved instanceof WorkflowRunner)
  })
})
