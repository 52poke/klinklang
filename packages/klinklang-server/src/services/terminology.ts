import type { PrismaClient, Terminology } from '@mudkipme/klinklang-prisma'
import { sortBy } from 'lodash-es'
import type { Logger } from 'pino'
import type { MessageType, Notification } from '../lib/notification.ts'

export interface TerminologyReplaceInput {
  sourceLng: string
  resultLng: string
  categories: string[]
  text: string
}

export interface TerminologySearchInput {
  sourceLng: string
  targetLng: string
  keywords: string[]
  categories?: string[]
  limit: number
}

export interface TerminologySearchResult {
  keyword: string
  total: number
  matches: Array<{ source: string; target: string; category: string }>
}

export interface TerminologyPair {
  source: string
  result: string
  category: string
}

interface ReplacementTrieNode {
  children: Map<number, ReplacementTrieNode>
  replacement?: string
}

const MAX_TRIE_CACHE_ENTRIES = 32

function normalizeTerm (term: string): string {
  return term.normalize('NFKC').trim().toLowerCase()
}

function buildReplacementTrie (pairs: TerminologyPair[]): ReplacementTrieNode {
  const root: ReplacementTrieNode = { children: new Map() }
  for (const item of pairs) {
    if (item.source === '' || item.result === '') {
      continue
    }
    let node = root
    for (let index = 0; index < item.source.length; index += 1) {
      const code = item.source.charCodeAt(index)
      let next = node.children.get(code)
      if (next === undefined) {
        next = { children: new Map() }
        node.children.set(code, next)
      }
      node = next
    }
    node.replacement ??= item.result
  }
  return root
}

function replaceWithTrie (text: string, root: ReplacementTrieNode): string {
  if (root.children.size === 0 || text === '') {
    return text
  }
  const parts: string[] = []
  let lastFlush = 0
  let index = 0
  while (index < text.length) {
    let node: ReplacementTrieNode | undefined = root
    let bestEnd = -1
    let bestReplacement: string | undefined = undefined
    for (let cursor = index; cursor < text.length; cursor += 1) {
      node = node.children.get(text.charCodeAt(cursor))
      if (node === undefined) {
        break
      }
      if (node.replacement !== undefined) {
        bestEnd = cursor + 1
        bestReplacement = node.replacement
      }
    }
    if (bestReplacement === undefined) {
      index += 1
    } else {
      if (index > lastFlush) {
        parts.push(text.slice(lastFlush, index))
      }
      parts.push(bestReplacement)
      index = bestEnd
      lastFlush = bestEnd
    }
  }
  if (lastFlush === 0) {
    return text
  }
  if (lastFlush < text.length) {
    parts.push(text.slice(lastFlush))
  }
  return parts.join('')
}

export class TerminologyService {
  #terminologyDataCache: Terminology[] | undefined
  readonly #trieCache = new Map<string, ReplacementTrieNode>()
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
    this.#trieCache.clear()
  }

  async replace (input: TerminologyReplaceInput): Promise<string> {
    if (input.categories.length === 0 || input.text === '') {
      return input.text
    }
    if (this.#terminologyDataCache === undefined) {
      await this.updateTerminologyCache()
    }
    const cacheKey = `${input.sourceLng}\0${input.resultLng}\0${Array.from(new Set(input.categories)).sort().join('\0')}`
    let trie = this.#trieCache.get(cacheKey)
    if (trie === undefined) {
      const pairs = await this.getTerminologyPairs(input.sourceLng, input.resultLng, input.categories)
      trie = buildReplacementTrie(pairs)
      if (this.#trieCache.size >= MAX_TRIE_CACHE_ENTRIES) {
        const oldestKey = this.#trieCache.keys().next().value
        if (oldestKey !== undefined) {
          this.#trieCache.delete(oldestKey)
        }
      }
      this.#trieCache.set(cacheKey, trie)
    }
    return replaceWithTrie(input.text, trie)
  }

  async getTerminologyPairs (
    sourceLng: string,
    resultLng: string,
    categories?: string[]
  ): Promise<TerminologyPair[]> {
    if (this.#terminologyDataCache === undefined) {
      await this.updateTerminologyCache()
    }
    const categorySet = categories === undefined ? undefined : new Set(categories)
    const terms = (this.#terminologyDataCache ?? []).filter(term =>
      (categorySet === undefined || categorySet.has(term.category))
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

    return Array.from(texts.values())
  }

  async search (input: TerminologySearchInput): Promise<TerminologySearchResult[]> {
    const pairs = await this.getTerminologyPairs(input.sourceLng, input.targetLng, input.categories)
    const candidates = pairs
      .filter(pair => pair.source.trim() !== '' && pair.result.trim() !== '')
      .map(pair => ({ pair, normalized: normalizeTerm(pair.source) }))

    return input.keywords.map(keyword => {
      const query = normalizeTerm(keyword)
      const matches = sortBy(
        candidates.filter(item => item.normalized.includes(query)),
        item => item.normalized.indexOf(query),
        item => item.normalized.length,
        item => item.pair.source,
        item => item.pair.category,
        item => item.pair.result
      )
      return {
        keyword,
        total: matches.length,
        matches: matches.slice(0, input.limit).map(({ pair }) => ({
          source: pair.source,
          target: pair.result,
          category: pair.category
        }))
      }
    })
  }
}
