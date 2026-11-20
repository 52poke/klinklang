import { diContainer, fastifyAwilixPlugin } from '@fastify/awilix'
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod'
import type { PrismaClient } from '@mudkipme/klinklang-prisma'
import { asValue } from 'awilix'
import { fastify } from 'fastify'
import { deepEqual, equal } from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pino } from 'pino'
import { httpErrorHandler } from '../src/lib/http-errors.ts'
import type { Notification } from '../src/lib/notification.ts'
import terminologyRoutes from '../src/routes/terminology.ts'
import { TerminologyService } from '../src/services/terminology.ts'

const terms = [
  { category: 'move', textId: 1, lang: 'en', text: 'Psycho Cut' },
  { category: 'move', textId: 1, lang: 'zh-hans', text: '精神利刃' },
  { category: 'pokemon', textId: 1, lang: 'en', text: 'Cutiefly' },
  { category: 'pokemon', textId: 1, lang: 'zh-hans', text: '萌虻' },
  { category: 'move', textId: 2, lang: 'en', text: 'Cut' },
  { category: 'move', textId: 2, lang: 'zh-hans', text: '居合斩' },
  { category: 'move', textId: 2, lang: 'zh-hant', text: '居合斬' },
  { category: 'character', textId: 1, lang: 'en', text: 'Red' },
  { category: 'character', textId: 1, lang: 'zh-hans', text: '赤红' },
  { category: 'anime-character', textId: 1, lang: 'en', text: 'Red' },
  { category: 'anime-character', textId: 1, lang: 'zh-hans', text: '小智' },
  { category: 'item', textId: 1, lang: 'en', text: 'Red Orb' },
  { category: 'item', textId: 1, lang: 'zh-hans', text: '' }
]

const app = fastify()
const url = '/api/terminology/search'
const languages = { sourceLng: 'en', targetLng: 'zh-hans' }

before(async () => {
  const service = new TerminologyService({
    prisma: { terminology: { findMany: async () => await Promise.resolve(terms) } } as unknown as PrismaClient,
    notification: new EventTarget() as Notification,
    logger: pino({ enabled: false })
  })
  diContainer.register({ terminologyService: asValue(service) })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  app.setErrorHandler(httpErrorHandler)
  await app.register(fastifyAwilixPlugin)
  await app.register(terminologyRoutes)
})

after(async () => {
  await app.close()
})

void test('public search groups normalized keywords in order and preserves distinct meanings', async () => {
  const response = await app.inject({
    method: 'POST', url, payload: { ...languages, keywords: [' ＣＵＴ ', 'unknown', 'red'] }
  })
  equal(response.statusCode, 200)
  deepEqual(response.json(), { results: [
    { keyword: 'ＣＵＴ', total: 3, matches: [
      { source: 'Cut', target: '居合斩', category: 'move' },
      { source: 'Cutiefly', target: '萌虻', category: 'pokemon' },
      { source: 'Psycho Cut', target: '精神利刃', category: 'move' }
    ] },
    { keyword: 'unknown', total: 0, matches: [] },
    { keyword: 'red', total: 2, matches: [
      { source: 'Red', target: '小智', category: 'anime-character' },
      { source: 'Red', target: '赤红', category: 'character' }
    ] }
  ] })
})

void test('search filters by category before applying the per-keyword limit', async () => {
  const response = await app.inject({
    method: 'POST', url, payload: { ...languages, keywords: ['cut', 'psy'], categories: ['move'], limit: 1 }
  })
  deepEqual(response.json(), { results: [
    { keyword: 'cut', total: 2, matches: [{ source: 'Cut', target: '居合斩', category: 'move' }] },
    { keyword: 'psy', total: 1, matches: [{ source: 'Psycho Cut', target: '精神利刃', category: 'move' }] }
  ] })
})

void test('search excludes entries missing the requested script variant', async () => {
  const response = await app.inject({
    method: 'POST', url, payload: { sourceLng: 'en', targetLng: 'zh-hant', keywords: ['cut'] }
  })
  deepEqual(response.json(), { results: [
    { keyword: 'cut', total: 1, matches: [{ source: 'Cut', target: '居合斬', category: 'move' }] }
  ] })
})

void test('search rejects invalid languages, keywords and limits', async () => {
  for (const invalid of [
    { sourceLng: 'xx' }, { keywords: [] }, { keywords: ['  '] }, { keywords: Array(51).fill('a') },
    { keywords: ['a'.repeat(201)] }, { limit: 0 }, { limit: 51 }
  ]) {
    const response = await app.inject({
      method: 'POST', url, payload: { ...languages, keywords: ['cut'], ...invalid }
    })
    equal(response.statusCode, 400)
    equal(response.json<{ error: string }>().error, 'INVALID_REQUEST')
  }
})

void test('replacement still uses the longest matching term', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/terminology/replace',
    payload: { sourceLng: 'en', resultLng: 'zh-hans', categories: ['move', 'pokemon'], text: 'Cutiefly used Cut.' }
  })
  deepEqual(response.json(), { text: '萌虻 used 居合斩.' })
})
