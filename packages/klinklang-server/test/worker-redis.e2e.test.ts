import { diContainer } from '@fastify/awilix'
import type { PrismaClient, Workflow } from '@mudkipme/klinklang-prisma'
import { asValue } from 'awilix'
import { Queue, QueueEvents, type RedisOptions, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { equal, ok, rejects } from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { pino } from 'pino'
import type { ActionJobData, ActionJobResult } from '../src/actions/interfaces.ts'
import type { RegExpAction } from '../src/actions/string.ts'
import type { Config } from '../src/lib/config.ts'
import { RedisSessionStore } from '../src/lib/session-store.ts'
import { WorkflowRunner } from '../src/lib/workflow-runner.ts'
import WorkflowInstance from '../src/models/workflow-instance.ts'

const redisUrl = process.env.KLINKLANG_TEST_REDIS_URL

void test('Redis session updates accept legacy sessions and reject stale generations', {
  skip: redisUrl === undefined ? 'set KLINKLANG_TEST_REDIS_URL to run the Redis integration test' : false
}, async () => {
  ok(redisUrl !== undefined)
  const redis = new Redis(redisUrl, { keyPrefix: `test:${randomUUID()}:` })
  const store = new RedisSessionStore(redis)
  const update = promisify(store.compareAndSet.bind(store))
  const cookie = { originalMaxAge: 60000, maxAge: 60000 }
  const session = { cookie, __fastifySessionMetadata: { generation: 'new' } }
  try {
    await redis.set('sess:id', JSON.stringify({ cookie }))
    await update('id', 'id', session)
    ok(await redis.ttl('sess:id') > 0)
    await rejects(update('id', 'id', { cookie }), { code: 'ENOENT' })
    equal(await redis.get('sess:id'), JSON.stringify(session))
    await update('id', 'new', { cookie: { ...cookie, maxAge: 0 } })
    await rejects(update('id', 'new', session), { code: 'ENOENT' })
    equal(await redis.get('sess:id'), null)
  } finally {
    await redis.del('sess:id')
    await redis.quit()
  }
})

const getConnectionOptions = (urlValue: string): RedisOptions => {
  const url = new URL(urlValue)
  const databasePath = url.pathname.slice(1)
  return {
    host: url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    ...(url.username === '' ? {} : { username: decodeURIComponent(url.username) }),
    ...(url.password === '' ? {} : { password: decodeURIComponent(url.password) }),
    ...(databasePath === '' ? {} : { db: Number(databasePath) }),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null
  }
}

void test('executes a BullMQ job and persists its instance in real Redis', {
  skip: redisUrl === undefined ? 'set KLINKLANG_TEST_REDIS_URL to run the Redis integration test' : false
}, async () => {
  if (redisUrl === undefined) {
    throw new Error('KLINKLANG_TEST_REDIS_URL is required')
  }
  const connection = getConnectionOptions(redisUrl)
  const redis = new Redis(connection)
  const queueName = `klinklang-test-${randomUUID()}`
  const queue = new Queue<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>(queueName, { connection })
  const queueEvents = new QueueEvents(queueName, { connection })
  const config = {
    get: (key: string) => {
      if (key === 'workflow') {
        return { instanceRetentionSeconds: 3600, instanceHistoryLimit: 100 }
      }
      throw new Error(`Unexpected config key: ${key}`)
    }
  }
  const runner = new WorkflowRunner({
    config: config as unknown as Config,
    prisma: {} as unknown as PrismaClient,
    redis,
    queue,
    logger: pino({ enabled: false })
  })
  const worker = new Worker<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>(
    queueName,
    async job => await runner.runActionJob(job),
    { connection }
  )
  const workflowId = randomUUID()
  let instanceId: string | undefined = undefined

  diContainer.register({
    config: asValue(config as unknown as Config),
    redis: asValue(redis),
    queue: asValue(queue)
  })

  try {
    await Promise.all([queue.waitUntilReady(), queueEvents.waitUntilReady(), worker.waitUntilReady()])
    const workflow: Workflow = {
      id: workflowId,
      name: 'Redis integration',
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
            Parameters: { text: 'answer: 42', pattern: '\\d+' },
            End: true
          }
        }
      },
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      userId: null
    }

    const instance = await WorkflowInstance.create(workflow, { type: 'TRIGGER_MANUAL' })
    instanceId = instance.instanceId
    const job = await queue.getJob(instance.firstJobId)
    ok(job !== undefined)
    await job.waitUntilFinished(queueEvents, 10_000)

    const persisted = await WorkflowInstance.getInstance(workflowId, instance.instanceId)
    ok(persisted !== null)
    equal(persisted.status, 'completed')
  } finally {
    await worker.close()
    await queueEvents.close()
    await queue.obliterate({ force: true })
    await queue.close()
    if (instanceId !== undefined) {
      await redis.del(
        `workflow-instance:${workflowId}:${instanceId}`,
        `workflow-instances:${workflowId}`
      )
    }
    await redis.quit()
  }
})
