import { jsonValueSchema } from '@mudkipme/klinklang-domain'
import type { PrismaClient, Workflow } from '@mudkipme/klinklang-prisma'
import type { Redis } from 'ioredis'
import { test as jsonTest } from 'json-predicate'
import { JSONPath } from 'jsonpath-plus'
import {
  AckPolicy, DeliverPolicy, DiscardPolicy, JetStreamApiError, jetstreamManager,
  RetentionPolicy, StorageType, type ConsumerMessages, type JetStreamManager, type JsMsg
} from '@nats-io/jetstream'
import { connect, nanos, type NatsConnection } from '@nats-io/transport-node'
import { isEqual } from 'lodash-es'
import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import { parseWorkflowTriggers } from '../models/workflow-data.ts'
import { createInstanceWithWorkflow } from '../models/workflow.ts'
import type { Config } from './config.ts'
import type { MessageType, Notification } from './notification.ts'

export function buildTopicWorkflowMap (workflows: Workflow[]): Map<string, Workflow[]> {
  const topics = new Map<string, Workflow[]>()
  for (const workflow of workflows) {
    for (const trigger of parseWorkflowTriggers(workflow)) {
      if (trigger.type !== 'TRIGGER_EVENTBUS') {
        continue
      }
      const entries = topics.get(trigger.topic) ?? []
      if (!entries.some(entry => entry.id === workflow.id)) {
        entries.push(workflow)
      }
      topics.set(trigger.topic, entries)
    }
  }
  return topics
}

export interface NatsConfig {
  servers: string[]
  stream: string
  subjectPrefix: string
  consumer: string
}

export function isValidEventTopic (topic: string): boolean {
  return topic !== '' && !/[\s*>]/v.test(topic) && !topic.includes('/') && !topic.split('.').includes('')
}

export function eventSubject (prefix: string, topic: string): string {
  const subject = `${prefix}.${topic}`
  if (!isValidEventTopic(topic) || /[\s*>]/v.test(subject) || subject.includes('/') || subject.split('.').includes('')) {
    throw new Error(`Invalid event topic: ${topic}`)
  }
  return subject
}

export default class Subscriber {
  readonly #config: NatsConfig
  #connection: NatsConnection | undefined
  #manager: JetStreamManager | undefined
  #messages: ConsumerMessages | undefined
  #running: Promise<void> | undefined
  #topics = new Map<string, Workflow[]>()
  readonly #logger: Logger
  readonly #redis: Redis

  constructor (
    { natsConfig, logger, redis }: {
      natsConfig: NatsConfig
      logger: Logger
      redis: Redis
    }
  ) {
    this.#config = natsConfig
    this.#logger = logger
    this.#redis = redis
  }

  private async ensureConnection (): Promise<JetStreamManager> {
    if (this.#manager !== undefined) {
      return this.#manager
    }
    eventSubject(this.#config.subjectPrefix, 'event')
    const connection = await connect({
      servers: this.#config.servers, name: 'klinklang', maxReconnectAttempts: -1
    })
    try {
      const manager = await jetstreamManager(connection)
      try {
        await manager.streams.info(this.#config.stream)
      } catch (error) {
        if (!(error instanceof JetStreamApiError) || error.status !== 404) {
          throw error
        }
        try {
          await manager.streams.add({
            name: this.#config.stream,
            subjects: [`${this.#config.subjectPrefix}.>`],
            storage: StorageType.File,
            num_replicas: 1,
            retention: RetentionPolicy.Limits,
            max_age: nanos(24 * 60 * 60 * 1000),
            max_bytes: 8 * 1024 * 1024 * 1024,
            discard: DiscardPolicy.New
          })
        } catch (createError) {
          await manager.streams.info(this.#config.stream).catch(() => { throw createError })
        }
      }
      this.#connection = connection
      this.#manager = manager
      return manager
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  public async updateAndSubscribe (workflows: Workflow[]): Promise<void> {
    const topics = buildTopicWorkflowMap(workflows)
    if (isEqual(new Set(this.#topics.keys()), new Set(topics.keys())) && (topics.size === 0 || this.#messages !== undefined)) {
      this.#topics = topics
      return
    }
    const filters = Array.from(topics.keys(), topic => eventSubject(this.#config.subjectPrefix, topic))
    const manager = await this.ensureConnection()
    await this.stopConsuming()
    if (filters.length === 0) {
      this.#topics = topics
      return
    }
    const stream = this.#config.stream
    const durable = this.#config.consumer
    try {
      await manager.consumers.info(stream, durable)
      await manager.consumers.update(stream, durable, { filter_subjects: filters })
    } catch (error) {
      if (!(error instanceof JetStreamApiError) || error.status !== 404) {
        throw error
      }
      await manager.consumers.add(stream, {
        durable_name: durable,
        filter_subjects: filters,
        deliver_policy: DeliverPolicy.New,
        ack_policy: AckPolicy.Explicit,
        ack_wait: nanos(30_000),
        max_ack_pending: 1,
        max_deliver: 5
      })
    }
    this.#topics = topics
    const consumer = await manager.jetstream().consumers.get(stream, durable)
    const messages = await consumer.consume({ max_messages: 1 })
    this.#messages = messages
    this.#running = this.consume(messages).catch((error: unknown) => {
      this.#logger.error({ err: error }, 'eventbus consumer stopped')
    })
    this.#logger.info({ topics: Array.from(topics.keys()) }, 'updated eventbus subscription')
  }

  private async consume (messages: ConsumerMessages): Promise<void> {
    for await (const message of messages) {
      await this.processMessage(message)
    }
  }

  private async processMessage (message: JsMsg): Promise<void> {
    const progress = setInterval(() => { message.working() }, 10_000)
    try {
      await this.handleMessage(message)
      await message.ackAck()
    } catch (error) {
      this.#logger.error({ err: error, subject: message.subject, sequence: message.seq }, 'eventbus processing failed')
      message.nak(30_000)
    } finally {
      clearInterval(progress)
    }
  }

  private async handleMessage (message: JsMsg): Promise<void> {
    const topic = message.subject.slice(this.#config.subjectPrefix.length + 1)
    const event = (() => {
      try {
        return jsonValueSchema.parse(message.json())
      } catch (error) {
        this.#logger.error({ err: error, sequence: message.seq }, 'invalid eventbus event')
        message.term('Invalid JSON event')
        return undefined
      }
    })()
    if (event === undefined) {
      return
    }
    const publishId = message.headers?.get('Nats-Msg-Id') ?? ''
    const identity = publishId === '' ? `${message.timestampNanos}:${message.seq}` : publishId
    const eventId = createHash('sha256').update(`${this.#config.stream}:${message.subject}:${identity}`).digest('hex')
    const workflows = this.#topics.get(topic)

    if (workflows === undefined) {
      return
    }

    const triggered = new Set<string>()
    for (const workflow of workflows) {
      if (triggered.has(workflow.id)) {
        continue
      }
      const receipt = `workflow:event:${eventId}:${workflow.id}`
      if (await this.#redis.get(receipt) !== null) {
        continue
      }
      for (const trigger of parseWorkflowTriggers(workflow)) {
        if (trigger.type !== 'TRIGGER_EVENTBUS' || trigger.topic !== topic) {
          continue
        }
        if (trigger.predicate !== undefined && !jsonTest(event, trigger.predicate)) {
          continue
        }
        if (trigger.throttle !== undefined && trigger.throttleKeyPath !== undefined) {
          const value: unknown = JSONPath({ json: event, path: trigger.throttleKeyPath })
          const valueStr = (value === undefined || value === null || (Array.isArray(value) && value.length === 0))
            ? ''
            : (typeof value === 'string' ? value : JSON.stringify(value))
          if (valueStr !== '') {
            const key = `workflow:throttle:${workflow.id}:${createHash('sha256').update(valueStr).digest('hex')}`
            const ok = await this.#redis.set(key, eventId, 'EX', trigger.throttle, 'NX')
            if (ok === null && await this.#redis.get(key) !== eventId) {
              continue
            }
          }
        }

        await createInstanceWithWorkflow(workflow, trigger, event)
        await this.#redis.set(receipt, '1', 'EX', 24 * 60 * 60)
        triggered.add(workflow.id)
        break
      }
    }
  }

  private async stopConsuming (): Promise<void> {
    await this.#messages?.close()
    await this.#running
    this.#messages = undefined
    this.#running = undefined
  }

  public async disconnect (): Promise<void> {
    await this.stopConsuming()
    await this.#connection?.drain()
    this.#connection = undefined
    this.#manager = undefined
    this.#topics = new Map()
  }
}

export async function start ({ config, prisma, notification, logger, redis }: {
  config: Config
  prisma: PrismaClient
  notification: Notification
  logger: Logger
  redis: Redis
}): Promise<Pick<Subscriber, 'disconnect'>> {
  const subscriber = new Subscriber({
    natsConfig: config.get('nats'),
    logger,
    redis
  })

  let updating = Promise.resolve()
  const update = async (): Promise<void> => {
    updating = updating.catch(() => undefined).then(async () => {
      try {
        const workflows = await prisma.workflow.findMany({
          where: {
            enabled: true,
            triggers: {
              array_contains: [{ type: 'TRIGGER_EVENTBUS' }]
            }
          }
        })
        await subscriber.updateAndSubscribe(workflows)
      } catch (e) {
        logger.error(e)
        throw e
      }
    })
    await updating
  }

  try {
    await update()
  } catch (error) {
    await subscriber.disconnect()
    throw error
  }

  const handleNotification = (e: Event): void => {
    const evt = e as CustomEvent<MessageType>
    if (evt.detail.type === 'WORKFLOW_EVENTBUS_UPDATE') {
      update().catch((err: unknown) => {
        logger.error(err)
      })
    }
  }
  notification.addEventListener('notification', handleNotification)
  return {
    disconnect: async () => {
      notification.removeEventListener('notification', handleNotification)
      await updating.catch(() => undefined)
      await subscriber.disconnect()
    }
  }
}
