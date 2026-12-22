import { diContainer } from '@fastify/awilix'
import type { PrismaClient, Workflow } from '@mudkipme/klinklang-prisma'
import { asValue } from 'awilix'
import type { Job, Queue } from 'bullmq'
import { deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import type { Redis } from 'ioredis'
import { pino, type Logger } from 'pino'
import { ActionWorker } from '../src/actions/base.ts'
import type { ActionJobData, ActionJobResult } from '../src/actions/interfaces.ts'
import { actionRegistry, type ActionRegistration } from '../src/actions/register.ts'
import type { RequestAction, RequestActionOutput } from '../src/actions/request.ts'
import type { Config } from '../src/lib/config.ts'
import { buildTopicWorkflowMap } from '../src/lib/eventbus.ts'
import { isValidJSONPath } from '../src/lib/workflow-runtime-validation.ts'
import { WorkflowRunner } from '../src/lib/workflow-runner.ts'
import { validateWorkflowCreatePayload } from '../src/lib/workflow-validation.ts'
import { outputUser } from '../src/models/user.ts'
import WorkflowInstance, { type WorkflowInstanceData } from '../src/models/workflow-instance.ts'
import { canViewWorkflow } from '../src/models/workflow.ts'
import { FediverseService } from '../src/services/fediverse.ts'
import { InMemoryRedis } from './support/in-memory-redis.ts'

class SuccessfulRequestWorker extends ActionWorker<RequestAction> {
  public process (): RequestActionOutput {
    return {
      statusCode: 200,
      headers: {},
      body: this.input.url
    }
  }
}

void test('public user output strips nested Fediverse credentials defensively', () => {
  const user = {
    id: 'user-id',
    name: 'Test user',
    wikiId: 42n,
    groups: ['bot'],
    createdAt: new Date(0),
    updatedAt: new Date(0),
    fediAccounts: [{
      id: 'account-id',
      subject: '@test@example.com',
      accessToken: 'must-not-leak'
    }]
  }

  const output = outputUser(user)

  deepEqual(output.fediAccounts, [{ id: 'account-id', subject: '@test@example.com' }])
  equal(JSON.stringify(output).includes('must-not-leak'), false)
})

void test('workflow validation rejects invalid predicates and JSONPath expressions', () => {
  const invalidPredicate = validateWorkflowCreatePayload({
    name: 'Invalid predicate',
    isPrivate: false,
    enabled: true,
    triggers: [{
      type: 'TRIGGER_EVENTBUS',
      topic: 'revisions',
      predicate: { op: 'matches', path: '/title', value: '[' }
    }],
    definition: {
      StartAt: 'Done',
      States: { Done: { Type: 'Succeed' } }
    }
  })
  equal(invalidPredicate.data, null)
  ok(invalidPredicate.issues.some(issue => issue.includes('invalid regular expression')))

  const invalidPath = validateWorkflowCreatePayload({
    name: 'Invalid path',
    isPrivate: false,
    enabled: true,
    triggers: [],
    definition: {
      StartAt: 'Request',
      States: {
        Request: {
          Type: 'Task',
          Resource: 'REQUEST',
          InputPath: '$[',
          Parameters: { 'url.$': '$[' },
          End: true
        }
      }
    }
  })
  equal(isValidJSONPath('$['), false)
  equal(invalidPath.data, null)
  ok(invalidPath.issues.some(issue => issue.includes('invalid JSONPath expression')))

  const invalidActionInput = validateWorkflowCreatePayload({
    name: 'Invalid request',
    isPrivate: false,
    enabled: true,
    triggers: [],
    definition: {
      StartAt: 'Request',
      States: {
        Request: {
          Type: 'Task',
          Resource: 'REQUEST',
          Parameters: { method: 'GET', url: 'not-a-url' },
          End: true
        }
      }
    }
  })
  equal(invalidActionInput.data, null)
  ok(invalidActionInput.issues.some(issue => issue.includes('States.Request.Parameters.url')))
})

void test('action schemas reject invalid runtime inputs before worker execution', async () => {
  const redis = new InMemoryRedis()
  const runner = new WorkflowRunner({
    config: { get: () => ({ instanceRetentionSeconds: 3600, instanceHistoryLimit: 100 }) } as unknown as Config,
    prisma: {} as unknown as PrismaClient,
    redis: redis as unknown as Redis,
    queue: {} as unknown as Queue,
    logger: pino({ enabled: false })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- construct the minimal Job surface read by WorkflowRunner
  const job = {
    id: 'invalid-job',
    attemptsMade: 0,
    opts: { attempts: 1 },
    data: {
      actionType: 'REQUEST',
      input: { method: 'GET', url: 'not-a-url' },
      workflowId: 'workflow-id',
      instanceId: 'instance-id',
      stateName: 'Request'
    }
  } as Job<ActionJobData<RequestAction>, ActionJobResult<RequestAction>>

  await rejects(runner.runActionJob(job))
})

void test('private workflow visibility is restricted to its owner', () => {
  equal(canViewWorkflow({ isPrivate: false, userId: null }, 'other-user'), true)
  equal(canViewWorkflow({ isPrivate: true, userId: 'owner' }, 'owner'), true)
  equal(canViewWorkflow({ isPrivate: true, userId: 'owner' }, 'other-user'), false)
  equal(canViewWorkflow({ isPrivate: true, userId: null }), false)
})

void test('event-bus subscriptions deduplicate workflows without dropping later entries', () => {
  const first = {
    id: 'first',
    triggers: [
      { type: 'TRIGGER_EVENTBUS', topic: 'revisions' },
      { type: 'TRIGGER_EVENTBUS', topic: 'revisions' }
    ]
  } as unknown as Workflow
  const second = {
    id: 'second',
    triggers: [{ type: 'TRIGGER_EVENTBUS', topic: 'revisions' }]
  } as unknown as Workflow

  const topics = buildTopicWorkflowMap([first, second])

  deepEqual(topics.get('revisions')?.map(workflow => workflow.id), ['first', 'second'])
})

void test('Fediverse revocation checks ownership before external side effects', async () => {
  let lookupWhere: unknown = null
  const prisma = {
    fediAccount: {
      findFirst: async (args: { where: unknown }) => {
        await Promise.resolve()
        lookupWhere = args.where
        return null
      }
    }
  }
  const service = new FediverseService({
    prisma: prisma as unknown as PrismaClient,
    config: {} as unknown as Config,
    logger: {} as unknown as Logger
  })

  await service.revoke('owner-id', 'account-id')

  deepEqual(lookupWhere, { id: 'account-id', userId: 'owner-id' })
})

void test('workflow instance is persisted before enqueue and remains failed at a Fail state', async () => {
  const workflowId = '00000000-0000-4000-8000-000000000001'
  const workflow: Workflow = {
    id: workflowId,
    name: 'Failure workflow',
    isPrivate: false,
    enabled: true,
    triggers: [],
    currentRevision: 1,
    definition: {
      StartAt: 'Start',
      States: {
        Start: {
          Type: 'Task',
          Resource: 'REQUEST',
          Next: 'Failure'
        },
        Failure: {
          Type: 'Fail',
          Error: 'EXPECTED_FAILURE'
        }
      }
    },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userId: null
  }
  const redis = new InMemoryRedis()
  let persistedBeforeEnqueue = false
  let definitionLookupCount = 0
  const queue = {
    add: async (_name: string, data: ActionJobData<RequestAction>, options: { jobId: string }) => {
      await Promise.resolve()
      persistedBeforeEnqueue = redis.strings.has(`workflow-instance:${workflowId}:${data.instanceId}`)
      return { id: options.jobId }
    }
  }
  const prisma = {
    workflow: {
      findUnique: async () => {
        await Promise.resolve()
        definitionLookupCount += 1
        return workflow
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
  const deps = {
    config: config as unknown as Config,
    redis: redis as unknown as Redis,
    queue: queue as unknown as Queue,
    prisma: prisma as unknown as PrismaClient
  }

  diContainer.register({
    config: asValue(deps.config),
    redis: asValue(deps.redis),
    queue: asValue(deps.queue),
    prisma: asValue(deps.prisma)
  })

  const instance = await WorkflowInstance.create(workflow, undefined, undefined, deps)
  ok(persistedBeforeEnqueue)
  const initiallySaved = await redis.get(`workflow-instance:${workflowId}:${instance.instanceId}`)
  ok(initiallySaved !== null)
  ok('definition' in (JSON.parse(initiallySaved) as Record<string, unknown>))
  equal(JSON.stringify(instance).includes('definition'), false)

  const registration: ActionRegistration<RequestAction> = {
    ...actionRegistry.REQUEST,
    worker: SuccessfulRequestWorker
  }
  const runner = new WorkflowRunner({
    ...deps,
    logger: pino({ enabled: false }),
    resolveAction: <T extends { input: unknown; output: unknown }>() => (
      registration as unknown as ActionRegistration<T>
    )
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- construct the minimal Job surface read by WorkflowRunner
  const job = {
    id: instance.firstJobId,
    attemptsMade: 0,
    opts: { attempts: 1 },
    data: {
      actionType: 'REQUEST',
      input: { method: 'GET', url: 'https://example.test' },
      workflowId,
      instanceId: instance.instanceId,
      stateName: 'Start'
    }
  } as Job<ActionJobData<RequestAction>, ActionJobResult<RequestAction>>
  await runner.runActionJob(job)

  const saved = await redis.get(`workflow-instance:${workflowId}:${instance.instanceId}`)
  ok(saved !== null)
  const data = JSON.parse(saved) as WorkflowInstanceData
  equal(data.status, 'failed')
  equal(definitionLookupCount, 0)
  equal(redis.expirations.get(`workflow-instance:${workflowId}:${instance.instanceId}`), 3600)

  await WorkflowInstance.getInstancesOfWorkflow(workflowId, 10, 20, deps)
  deepEqual(redis.ranges.at(-1), {
    key: `workflow-instances:${workflowId}`,
    start: 10,
    stop: 29
  })
})
