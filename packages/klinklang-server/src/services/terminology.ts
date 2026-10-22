import type { PrismaClient, Terminology } from '@mudkipme/klinklang-prisma'
import type { Logger } from 'pino'
import type { MessageType, Notification } from '../lib/notification.ts'

export interface TerminologyReplaceInput {
  sourceLng: string
  resultLng: string
  categories: string[]
  text: string
}

export interface TerminologyPair {
  source: string
  result: string
  category: string
}

export class TerminologyService {
  #terminologyDataCache: Terminology[] | undefined
  readonly #prisma: PrismaClient
  readonly #notification: Notification
  readonly #logger: Logger

  constructor ({ prisma, notification, logger }: { prisma: PrismaClient; notification: Notification; logger: Logger }) {
    this.#prisma = prisma
    this.#notification = notification
    this.#logger = logger
    notification.addEventListener('notification', this.#handleMessage)
  }

  readonly #handleMessage = (e: Event): void => {
    const evt = e as CustomEvent<MessageType>
    if (evt.detail.type === 'TERMINOLOGY_UPDATE' && this.#terminologyDataCache !== undefined) {
      this.updateTerminologyCache().catch((err: unknown) => {
        this.#logger.error(err)
      })
    }
  }

  dispose (): void {
    this.#notification.removeEventListener('notification', this.#handleMessage)
  }

  async updateTerminologyCache (): Promise<void> {
    this.#terminologyDataCache = await this.#prisma.terminology.findMany()
  }

  async replace (input: TerminologyReplaceInput): Promise<string> {
    const sorted = await this.getTerminologyPairs(input.sourceLng, input.resultLng, input.categories)
    let result = input.text
    for (const item of sorted) {
      if (item.source === '' || item.result === '') {
        continue
      }
      result = result.split(item.source).join(item.result)
    }
    return result
  }

  async getTerminologyPairs (
    sourceLng: string,
    resultLng: string,
    categories?: string[]
  ): Promise<TerminologyPair[]> {
    if (this.#terminologyDataCache === undefined) {
      await this.updateTerminologyCache()
    }
    const terms = (this.#terminologyDataCache ?? []).filter(term =>
      (categories === undefined || categories.includes(term.category))
      && (term.lang === sourceLng || term.lang === resultLng)
    )

    const texts = new Map<string, TerminologyPair>()
    for (const term of terms) {
      const key = `${term.category}:${term.textId}`
      const item = texts.get(key) ?? { source: '', result: '', category: term.category }
      if (term.lang === sourceLng) {
        item.source = term.text
      }
      if (term.lang === resultLng) {
        item.result = term.text
      }
      texts.set(key, item)
    }

    return Array.from(texts.values()).sort((lhs, rhs) => rhs.source.length - lhs.source.length)
  }

  async lookupTerminology (
    sourceLng: string,
    resultLng: string,
    terms: string[]
  ): Promise<Array<{ term: string; matches: Array<{ source: string; target: string; category: string }> }>> {
    const pairs = await this.getTerminologyPairs(sourceLng, resultLng)
    const normalize = (term: string): string => term.normalize('NFKC').trim().toLowerCase()
    return terms.map(term => ({
      term,
      matches: pairs
        .filter(item => item.source !== '' && item.result !== '' && normalize(item.source) === normalize(term))
        .map(item => ({ source: item.source, target: item.result, category: item.category }))
    }))
  }
}
