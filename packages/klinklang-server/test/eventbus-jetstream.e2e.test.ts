import { diContainer } from '@fastify/awilix'
import type { PrismaClient, Workflow } from '@mudkipme/klinklang-prisma'
import { asValue } from 'awilix'
import { Queue, Worker, type JobsOptions } from 'bullmq'
import { Redis } from 'ioredis'
import { equal, ok } from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTCPServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import pino from 'pino'
import { connect, headers } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import type { ActionJobData, ActionJobResult } from '../src/actions/interfaces.ts'
import type { RegExpAction } from '../src/actions/string.ts'
import type { Config } from '../src/lib/config.ts'
import Subscriber, { eventSubject } from '../src/lib/eventbus.ts'
import { WorkflowRunner } from '../src/lib/workflow-runner.ts'
import WorkflowInstance from '../src/models/workflow-instance.ts'

const redisUrl = process.env.KLINKLANG_TEST_REDIS_URL
const natsBinary = process.env.KLINKLANG_TEST_NATS_SERVER
const timburrBinary = process.env.TIMBURR_TEST_BINARY

async function freePort (): Promise<number> {
  const server = createTCPServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  ok(address !== null && typeof address === 'object')
  const { port } = address
  const closed = once(server, 'close')
  server.close()
  await closed
  return port
}

async function waitFor (check: () => boolean | Promise<boolean>, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) {
      return
    }
    await setTimeout(25)
  }
  throw new Error('Timed out waiting for local integration result')
}

async function stop (child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }
  const exited = once(child, 'exit')
  child.kill(signal)
  await exited
}

void test('validates event subjects', () => {
  equal(eventSubject('wiki', 'mediawiki.revision-create'), 'wiki.mediawiki.revision-create')
})

void test('Timburr → JetStream → Klinklang → BullMQ preserves routing, triggers and crash recovery', {
  skip: redisUrl === undefined || natsBinary === undefined || timburrBinary === undefined
    ? 'set KLINKLANG_TEST_REDIS_URL, KLINKLANG_TEST_NATS_SERVER and TIMBURR_TEST_BINARY' : false,
  timeout: 90_000
}, async (t) => {
  ok(redisUrl !== undefined && natsBinary !== undefined && timburrBinary !== undefined)
  const cleanup: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const close of cleanup.reverse()) {
      await close()
    }
  })
  const directory = await mkdtemp(join(tmpdir(), 'klinklang-jetstream-'))
  cleanup.push(async () => { await rm(directory, { recursive: true, force: true }) })
  const natsPort = await freePort()
  const natsUrl = `nats://127.0.0.1:${natsPort}`
  const natsConfigFile = join(directory, 'nats.conf')
  await writeFile(natsConfigFile, `listen: 127.0.0.1:${natsPort}\njetstream { store_dir: "${directory}/data", sync_interval: always }\n`)
  const startNats = async (): Promise<ChildProcess> => {
    const child = spawn(natsBinary, ['-c', natsConfigFile], { stdio: 'ignore' })
    child.on('error', error => { throw error })
    await waitFor(async () => {
      try {
        const nc = await connect({ servers: natsUrl, reconnect: false, timeout: 250 })
        await nc.close()
        return true
      } catch (error) {
        if (child.exitCode !== null) {
          throw new Error('NATS server exited before becoming ready', { cause: error })
        }
        return false
      }
    })
    return child
  }
  let nats = await startNats()
  cleanup.push(async () => { await stop(nats) })
  const id = randomUUID()
  const redis = new Redis(redisUrl, { keyPrefix: `jetstream-test:${id}:`, maxRetriesPerRequest: null })
  cleanup.push(async () => { await redis.quit() })
  const redisAddress = new URL(redisUrl)
  const connection = {
    host: redisAddress.hostname,
    port: Number(redisAddress.port === '' ? 6379 : redisAddress.port),
    db: Number(redisAddress.pathname.slice(1) === '' ? 0 : redisAddress.pathname.slice(1)),
    maxRetriesPerRequest: null
  }
  const config = { get: () => ({ instanceRetentionSeconds: 3600, instanceHistoryLimit: 100 }) }
  const queue = new Queue<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>(`jetstream-test-${id}`, { connection })
  const runner = new WorkflowRunner({
    config: config as unknown as Config,
    prisma: {} as unknown as PrismaClient,
    redis,
    queue,
    logger: pino({ level: 'silent' })
  })
  const worker = new Worker<ActionJobData<RegExpAction>, ActionJobResult<RegExpAction>>(
    queue.name, async job => await runner.runActionJob(job), { connection }
  )
  cleanup.push(async () => {
    await worker.close()
    await queue.obliterate({ force: true })
    await queue.close()
    const keys = await redis.keys(`jetstream-test:${id}:*`)
    if (keys.length > 0) {
      const unprefixed = new Redis(redisUrl)
      await unprefixed.del(...keys)
      await unprefixed.quit()
    }
  })
  diContainer.register({ config: asValue(config as unknown as Config), redis: asValue(redis), queue: asValue(queue) })
  await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])

  const bootstrap = new Subscriber({
    natsConfig: { servers: [natsUrl], stream: 'WIKI_EVENTS', subjectPrefix: 'wiki', consumer: 'bootstrap' },
    redis, logger: pino({ level: 'silent' })
  })
  try {
    const bootstrapWorkflow: Workflow = {
      id: randomUUID(), currentRevision: 1, name: 'bootstrap', enabled: true, isPrivate: false, userId: null,
      triggers: [{ type: 'TRIGGER_EVENTBUS', topic: 'bootstrap' }],
      definition: { StartAt: 'Done', States: { Done: { Type: 'Succeed' } } },
      createdAt: new Date(), updatedAt: new Date()
    }
    await bootstrap.updateAndSubscribe([bootstrapWorkflow])
  } finally {
    await bootstrap.disconnect()
  }

  const jobs: string[] = []
  const purges: string[] = []
  const purgeTimes: number[] = []
  const api = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      if (request.url === '/jobs') {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: string, host?: string }
        equal(body.host, undefined)
        jobs.push(body.id)
      } else {
        equal(request.method, 'PURGE')
        equal(request.headers.host, 'wiki.example')
        ok(request.headers['x-purge-timestamp'] !== undefined)
        purges.push(request.url ?? '')
        purgeTimes.push(Date.now())
      }
      response.writeHead(204).end()
    })
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  cleanup.push(async () => {
    const closed = once(api, 'close')
    api.close()
    await closed
  })
  const apiAddress = api.address()
  ok(apiAddress !== null && typeof apiAddress === 'object')
  const apiUrl = `http://127.0.0.1:${apiAddress.port}`
  const timburrPort = await freePort()
  await mkdir(join(directory, 'conf'))
  await writeFile(join(directory, 'conf/config.yml'), JSON.stringify({
    nats: { url: natsUrl, stream: 'WIKI_EVENTS', subjectPrefix: 'wiki' },
    options: { listen: `127.0.0.1:${timburrPort}`, topicKey: 'meta.stream', defaultTopic: 'fallback', groupIDPrefix: 'timburr-' },
    jobRunner: { endpoint: `${apiUrl}/jobs`, excludeFields: ['host'] },
    purge: { expiry: 86_400_000, entries: [{ host: 'wiki.example', method: 'PURGE', uris: [`${apiUrl}#url#`], headers: { host: 'wiki.example', 'x-purge-timestamp': '#date#' } }] },
    rules: [
      { name: 'basic', topic: '/^mediawiki\\.job\\./', excludeTopics: ['mediawiki.job.upload', 'mediawiki.job.refreshLinks'] },
      { name: 'upload', topic: 'mediawiki.job.upload' },
      { name: 'low-priority', topic: 'mediawiki.job.refreshLinks' },
      { name: 'purge', topic: 'cdn-url-purges', taskType: 'purge', rateLimit: 1, rateInterval: 100 }
    ]
  }))
  const timburr = spawn(timburrBinary, [], { cwd: directory, stdio: 'ignore' })
  cleanup.push(async () => { await stop(timburr) })
  const ingress = `http://127.0.0.1:${timburrPort}`
  await waitFor(async () => {
    try { return (await fetch(ingress)).status === 405 } catch (error) {
      if (timburr.exitCode !== null) { throw new Error('Timburr exited before becoming ready', { cause: error }) }
      return false
    }
  })
  const publish = async (events: unknown): Promise<void> => {
    const result = await fetch(ingress, { method: 'POST', body: JSON.stringify(events) })
    equal(result.status, 204, await result.text())
  }
  const event = (eventId: string, pageTitle = 'Target', topic = 'mediawiki.revision-create'): Record<string, unknown> => ({
    meta: { stream: topic, id: eventId }, page_title: pageTitle, text: 'answer: 42'
  })
  const workflow = (name: string, triggers: Workflow['triggers']): Workflow => ({
    id: randomUUID(), currentRevision: 1, name, enabled: true, isPrivate: false, userId: null, triggers,
    createdAt: new Date(), updatedAt: new Date(),
    definition: { StartAt: 'Match', States: { Match: { Type: 'Task', Resource: 'REGEXP_MATCH', Parameters: { 'text.$': '$.payload.text', pattern: '\\d+' }, End: true } } }
  })
  const trigger = { type: 'TRIGGER_EVENTBUS', topic: 'mediawiki.revision-create' }
  const first = workflow('first', [trigger, trigger])
  const predicate = workflow('predicate', [{ ...trigger, predicate: { op: 'test', path: '/page_title', value: 'Target' } }])
  const throttled = workflow('throttled', [{ ...trigger, throttle: 600, throttleKeyPath: '$.page_title' }])
  let workflows = [first, predicate, throttled]
  const natsConfig = { servers: [natsUrl], stream: 'WIKI_EVENTS', subjectPrefix: 'wiki', consumer: 'klinklang-test' }
  const subscriber = new Subscriber({ natsConfig, redis, logger: pino({ level: 'silent' }) })
  cleanup.push(async () => { await subscriber.disconnect() })
  const count = async (entry: Workflow): Promise<number> => (await WorkflowInstance.getInstancesOfWorkflow(entry.id, 0, 100)).length
  const completed = async (entry: Workflow, expected: number): Promise<void> => {
    await waitFor(async () => {
      const instances = await WorkflowInstance.getInstancesOfWorkflow(entry.id, 0, 100)
      return instances.length === expected && instances.every(instance => instance.status === 'completed')
    })
  }

  await publish(event('before-first-subscription'))
  await subscriber.updateAndSubscribe(workflows)
  await publish(event('first'))
  await completed(first, 1); await completed(predicate, 1); await completed(throttled, 1)
  await publish([event('second'), event('third', 'Other')])
  await completed(first, 3); await completed(predicate, 2); await completed(throttled, 2)
  await publish(event('first'))
  equal(await count(first), 3)
  const instances = await WorkflowInstance.getInstancesOfWorkflow(first.id, 0, 100)
  ok(instances.every(instance => instance.steps[0]?.output !== undefined))

  const page = workflow('page', [{ ...trigger, topic: 'mediawiki.page-create' }])
  workflows = [...workflows, page]
  await subscriber.updateAndSubscribe(workflows)
  await publish(event('page', 'Target', 'mediawiki.page-create'))
  await completed(page, 1)
  await subscriber.updateAndSubscribe([])
  await publish(event('paused'))
  await subscriber.updateAndSubscribe(workflows)
  await completed(first, 4); await completed(predicate, 3)

  await publish([
    { id: 'basic-job', host: 'removed', meta: { stream: 'mediawiki.job.brandNewType' } },
    { id: 'upload-job', meta: { stream: 'mediawiki.job.upload' } },
    { id: 'low-priority-job', meta: { stream: 'mediawiki.job.refreshLinks' } },
    { meta: { stream: 'cdn-url-purges', uri: 'http://wiki.example/wiki/Pikachu', dt: new Date().toISOString() } },
    { meta: { stream: 'cdn-url-purges', uri: 'http://wiki.example/wiki/Eevee', dt: new Date().toISOString() } }
  ])
  await waitFor(() => jobs.length === 3 && purges.length === 2)
  equal(new Set(jobs).size, 3)
  ok((purgeTimes[1] ?? 0) - (purgeTimes[0] ?? 0) >= 80)

  await subscriber.disconnect()
  await publish(event('persisted-before-crash'))
  await stop(nats, 'SIGKILL')
  nats = await startNats()
  await subscriber.updateAndSubscribe(workflows)
  await completed(first, 5); await completed(predicate, 4)
  await publish(event('after-reconnect'))
  await completed(first, 6); await completed(predicate, 5)
  await publish({ id: 'after-restart-job', meta: { stream: 'mediawiki.job.afterRestart' } })
  await waitFor(() => jobs.length === 4)
  equal(jobs.filter(job => job === 'after-restart-job').length, 1)

  const retryWorkflow = workflow('retry', [{ ...trigger, throttle: 600, throttleKeyPath: '$.page_title' }])
  await subscriber.updateAndSubscribe([...workflows, retryWorkflow])
  const originalAdd = queue.add.bind(queue)
  let failEnqueue = true
  const enqueue = t.mock.method(queue, 'add', async (name: string, data: ActionJobData<RegExpAction>, options?: JobsOptions) => {
    if (data.workflowId === retryWorkflow.id && failEnqueue) {
      failEnqueue = false
      throw new Error('temporary enqueue failure')
    }
    return await originalAdd(name, data, options)
  })
  await publish(event('retry-partial', 'Retry'))
  await waitFor(async () => {
    const history = await WorkflowInstance.getInstancesOfWorkflow(retryWorkflow.id, 0, 100)
    return history.length === 2 && history.some(instance => instance.status === 'completed')
  }, 45_000)
  enqueue.mock.restore()
  equal(await count(first), 7)
  equal(await count(throttled), 3)

  const nc = await connect({ servers: natsUrl })
  try {
    const manager = await jetstreamManager(nc)
    const metadata = headers()
    metadata.set('Trace-Id', 'local-test')
    for (const eventId of ['header-one', 'header-two']) {
      await jetstream(nc).publish('wiki.mediawiki.revision-create', new TextEncoder().encode(JSON.stringify(event(eventId))), { headers: metadata })
    }
    await completed(first, 9)
    await jetstream(nc).publish('wiki.mediawiki.revision-create', new TextEncoder().encode('{'))
    await publish(event('after-invalid'))
    await completed(first, 10)
    await waitFor(async () => (await manager.consumers.info('WIKI_EVENTS', 'klinklang-test')).num_ack_pending === 0)
    const info = await manager.streams.info('WIKI_EVENTS')
    equal(info.config.num_replicas, 1)
    equal(info.config.storage, 'file')
  } finally {
    await nc.close()
  }
})
