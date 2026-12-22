import '@fastify/session'
import type { Queue, Worker } from 'bullmq'
import type { Client } from 'discord.js'
import type { Redis } from 'ioredis'
import type { Token } from 'oauth-1.0a'
import type { Logger } from 'pino'
import type { Config } from '../lib/config.ts'
import type { PrismaClient } from '../lib/database.ts'
import type { Notification } from '../lib/notification.ts'
import type { MediaWikiOAuth } from '../lib/oauth.ts'
import type { WorkflowRunner } from '../lib/workflow-runner.ts'
import type { AuthenticatedUser } from '../models/user.ts'
import type { FediverseService } from '../services/fediverse.ts'
import type { TerminologyService } from '../services/terminology.ts'
import type { WikiService } from '../services/wiki.ts'

declare module 'fastify' {
  interface Session {
    loginToken?: Token
    userId?: string
  }

  interface FastifyRequest {
    user: AuthenticatedUser | null
  }
}

declare module '@fastify/awilix' {
  interface Cradle {
    config: Config
    prisma: PrismaClient
    wikiService: WikiService
    mediaWikiOAuth: MediaWikiOAuth
    redis: Redis
    subscriberRedis: Redis
    notification: Notification
    terminologyService: TerminologyService
    discordClient: Client
    worker: Worker
    queue: Queue
    workflowRunner: WorkflowRunner
    logger: Logger
    fediverseService: FediverseService
  }
}

export {}
