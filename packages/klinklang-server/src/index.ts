import { diContainer, fastifyAwilixPlugin } from '@fastify/awilix'
import fastifyCookie from '@fastify/cookie'
import fastifySession from '@fastify/session'
import fastifyStatic from '@fastify/static'
import { findWorkspaceDir } from '@pnpm/find-workspace-dir'
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod'
import { fastify } from 'fastify'
import { join } from 'node:path'
import bootstrap from './commands/bootstrap.ts'
import { loadConfig } from './lib/config.ts'
import { startCronScheduler } from './lib/cron.ts'
import { runDatabaseMigrations } from './lib/database-migration.ts'
import { start } from './lib/eventbus.ts'
import patchBigInt from './lib/ext.ts'
import { httpErrorHandler } from './lib/http-errors.ts'
import { register } from './lib/register.ts'
import { RedisSessionStore } from './lib/session-store.ts'
import { fediRoutes } from './routes/fedi.ts'
import actionRoutes from './routes/actions.ts'
import oauth from './routes/oauth.ts'
import terminologyRoutes from './routes/terminology.ts'
import userRoutes from './routes/user.ts'
import workflowRoutes from './routes/workflow.ts'
import workflowVersionRoutes from './routes/workflow-version.ts'

const launch = async (): Promise<void> => {
  const loadedConfig = await loadConfig()
  await runDatabaseMigrations(loadedConfig)
  await register(loadedConfig)
  const { config, discordClient, prisma, notification, logger, worker, queue, redis } = diContainer.cradle
  try {
    const discordToken = config.get('discord').token
    if (discordToken.length > 0) {
      await discordClient.login(discordToken)
    }
  } catch (e) {
    logger.error({ err: e }, 'discord login failed')
    throw e as Error
  }

  await bootstrap({ config, prisma })
  const subscriber = await start({ config, prisma, notification, logger, redis })
  const scheduler = await startCronScheduler({ prisma, queue, logger, notification })
  worker.run().catch((e: unknown) => {
    logger.error(e)
  })
  patchBigInt()

  const { host, port, devPort } = config.get('app')
  const workspaceRoot = await findWorkspaceDir(process.cwd())
  const buildRoot = workspaceRoot === undefined ? '.' : `${workspaceRoot}/packages/klinklang-client`
  const buildPath = join(buildRoot, 'build')
  const server = fastify({ loggerInstance: logger, trustProxy: true })
  server.addHook('onClose', async () => {
    scheduler.stop()
    await subscriber.disconnect()
    await worker.close()
    await diContainer.cradle.queue.close()
    await diContainer.cradle.subscriberRedis.quit()
    await diContainer.dispose()
    await redis.quit()
    await prisma.$disconnect()
    await discordClient.destroy()
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close().catch((error: unknown) => { logger.error(error) })
    })
  }
  server.setValidatorCompiler(validatorCompiler)
  server.setSerializerCompiler(serializerCompiler)
  server.setErrorHandler(httpErrorHandler)

  await server.register(fastifyCookie)
  const sessionMaxAgeMs = 30 * 24 * 60 * 60 * 1000
  await server.register(fastifySession, {
    secret: config.get('app').secret,
    cookie: {
      secure: process.env.NODE_ENV === 'production',
      maxAge: sessionMaxAgeMs
    },
    rolling: true,
    store: new RedisSessionStore(redis, 'sess:')
  })

  await server.register(fastifyAwilixPlugin)

  server.decorateRequest('user', null)
  await server.register(oauth)
  await server.register(userRoutes)
  await server.register(actionRoutes)
  await server.register(workflowRoutes)
  await server.register(workflowVersionRoutes)
  await server.register(terminologyRoutes)
  await server.register(fediRoutes)

  await server.register(fastifyStatic, {
    root: buildPath
  })

  server.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/') || request.url.startsWith('/oauth/') || request.url.startsWith('/fedi/')) {
      await reply.code(404).send({ error: 'NOT_FOUND' })
      return
    }
    await reply.sendFile('index.html')
  })

  const listenPort = process.env.NODE_ENV === 'production' ? port : (devPort === 0 ? port : devPort)
  await server.listen({ host, port: listenPort })
  logger.info(`Klinklang server listening on ${listenPort}`)
}

process.on('unhandledRejection', (err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})

launch().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
  process.exitCode = 1
})
