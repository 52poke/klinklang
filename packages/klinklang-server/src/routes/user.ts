import type { FastifyPluginCallbackZod } from '@fastify/type-provider-zod'
import { z } from 'zod'
import userMiddleware from '../middlewares/user.ts'
import { outputUser } from '../models/user.ts'

const fediAccountParamsSchema = z.object({
  fediAccountId: z.uuid()
}).strict()

const userRoutes: FastifyPluginCallbackZod = (fastify) => {
  fastify.get('/api/user/me', { preHandler: userMiddleware(false) }, async (request, reply) => {
    await reply.send({
      user: request.user === null ? null : outputUser(request.user)
    })
  })

  fastify.route({
    method: 'DELETE',
    url: '/api/fedi-account/:fediAccountId',
    preHandler: userMiddleware(true),
    schema: {
      params: fediAccountParamsSchema
    },
    handler: async (request, reply) => {
      if (request.user === null) {
        throw new Error('User is not logged in')
      }
      const { fediAccountId } = request.params
      const { fediverseService } = fastify.diContainer.cradle

      await fediverseService.revoke(request.user.id, fediAccountId)
      await reply.send({})
    }
  })
}

export default userRoutes
