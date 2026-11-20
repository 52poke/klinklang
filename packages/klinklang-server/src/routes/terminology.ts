import type { FastifyPluginCallbackZod } from '@fastify/type-provider-zod'
import { z } from 'zod'

const languageSchema = z.enum(['en', 'ja', 'zh-hans', 'zh-hant'])

const terminologySearchBodySchema = z.strictObject({
  sourceLng: languageSchema,
  targetLng: languageSchema,
  keywords: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  categories: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
  limit: z.int().min(1).max(50).default(10)
})

const terminologyReplaceBodySchema = z.object({
  sourceLng: z.string().min(1),
  resultLng: z.string().min(1),
  categories: z.array(z.string().min(1)),
  text: z.string()
}).strict()

const terminologyRoutes: FastifyPluginCallbackZod = (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/api/terminology/search',
    schema: {
      body: terminologySearchBodySchema
    },
    handler: async (request) => {
      const results = await fastify.diContainer.cradle.terminologyService.search(request.body)
      return { results }
    }
  })

  fastify.route({
    method: 'POST',
    url: '/api/terminology/replace',
    schema: {
      body: terminologyReplaceBodySchema
    },
    handler: async (request) => {
      const text = await fastify.diContainer.cradle.terminologyService.replace(request.body)
      return { text }
    }
  })
}

export default terminologyRoutes
