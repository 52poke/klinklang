import type { FastifyPluginCallbackZod } from '@fastify/type-provider-zod'
import { z } from 'zod'
import userMiddleware from '../middlewares/user.ts'

const fediLoginBodySchema = z.object({
  domain: z.string().trim().min(1)
}).strict()

const fediCallbackParamsSchema = z.object({
  domain: z.string().min(1)
}).strict()

const fediCallbackQuerySchema = z.object({
  code: z.string().min(1)
})

export const fediRoutes: FastifyPluginCallbackZod = (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/fedi/login',
    preHandler: userMiddleware(true),
    schema: {
      body: fediLoginBodySchema
    },
    handler: async (request, reply) => {
      const { fediverseService } = fastify.diContainer.cradle
      const { domain } = request.body

      const fediInstance = await fediverseService.createApp(domain)
      await reply.send({
        redirectURL: fediverseService.redirectURL(fediInstance)
      })
    }
  })

  fastify.route({
    method: 'GET',
    url: '/fedi/callback/:domain',
    preHandler: userMiddleware(true),
    schema: {
      params: fediCallbackParamsSchema,
      querystring: fediCallbackQuerySchema
    },
    handler: async (request, reply) => {
      if (request.user === null) {
        throw new Error('User is not logged in')
      }
      const { fediverseService } = fastify.diContainer.cradle
      const { domain } = request.params
      const { code } = request.query

      await fediverseService.authorize(request.user.id, domain, code)
      await reply.redirect('/pages/settings')
    }
  })
}
