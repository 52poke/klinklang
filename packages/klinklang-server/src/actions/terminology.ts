import { diContainer } from '@fastify/awilix'
import { load } from 'cheerio'
import { z } from 'zod'
import { ActionWorker } from './base.ts'
import type { GetHTMLActionOutput } from './wiki.ts'

const terminologyTextsSchema = z.record(z.string(), z.string())

export const parseTerminologyInputSchema = z.object({
  text: z.string(),
  variants: z.object({
    'zh-hans': z.string().optional(),
    'zh-hant': z.string().optional()
  }).strict().optional(),
  entrySelector: z.string().min(1),
  idSelector: z.string().min(1).optional(),
  langSelectorMap: z.record(z.string(), z.string()).refine(map => typeof map.zh === 'string', {
    error: 'langSelectorMap.zh is required'
  })
}).strict()

export const parseTerminologyOutputSchema = z.array(z.object({
  id: z.number().int(),
  texts: terminologyTextsSchema
}).strict())

export const updateTerminologyInputSchema = z.object({
  category: z.string().min(1),
  list: parseTerminologyOutputSchema
}).strict()

export const updateTerminologyOutputSchema = z.null()

export type ParseTerminologyListActionInput = GetHTMLActionOutput & {
  entrySelector: string
  idSelector?: string
  langSelectorMap: { zh: string; [lang: string]: string }
}

export type ParseTerminologyListOutput = Array<{ id: number; texts: Record<string, string> }>

export interface ParseTerminologyListAction {
  input: ParseTerminologyListActionInput
  output: ParseTerminologyListOutput
}

export class ParseTerminologyWorker extends ActionWorker<ParseTerminologyListAction> {
  public process (): ParseTerminologyListOutput {
    const dict = new Map<number, Record<string, string>>()

    // load non-zh terminologies
    const $ = load(this.input.text)
    const { variants } = this.input
    const variantEntries = variants === undefined
      ? []
      : (['zh-hant', 'zh-hans'] as const)
          .filter((variant): variant is 'zh-hant' | 'zh-hans' => variants[variant] !== undefined)
    const hasVariants = variantEntries.length > 0

    $(this.input.entrySelector).each((index, line) => {
      const textId = this.input.idSelector === undefined
        ? index + 1
        : parseInt($(line).find(this.input.idSelector).text().trim(), 10)
      if (isNaN(textId)) {
        return
      }

      const texts: Record<string, string> = {}

      for (const lang of Object.keys(this.input.langSelectorMap)) {
        if (hasVariants && lang === 'zh') {
          continue
        }
        const text = $(line).find(this.input.langSelectorMap[lang]).text().trim()
        if (text !== '') {
          texts[lang] = text
        }
      }

      if (Object.keys(texts).length > 0) {
        dict.set(textId, texts)
      }
    })

    // load zh terminologies
    if (variants !== undefined && hasVariants) {
      for (const variant of variantEntries) {
        const html = variants[variant]
        if (html === undefined) {
          continue
        }
        const $ = load(html)

        $(this.input.entrySelector).each((index, line) => {
          const textId = this.input.idSelector === undefined
            ? index + 1
            : parseInt($(line).find(this.input.idSelector).text().trim(), 10)
          if (isNaN(textId)) {
            return
          }

          const text = $(line).find(this.input.langSelectorMap.zh).text().trim()
          if (text !== '') {
            const texts = dict.get(textId) ?? {}
            texts[variant] = text
            dict.set(textId, texts)
          }
        })
      }
    }

    return Array.from(dict.entries()).map(pair => ({ id: pair[0], texts: pair[1] }))
  }
}

export interface UpdateTerminologyActionInput {
  category: string
  list: ParseTerminologyListOutput
}

export interface UpdateTerminologyAction {
  input: UpdateTerminologyActionInput
  output: null
}

export class UpdateTerminologyWorker extends ActionWorker<UpdateTerminologyAction> {
  public async process (): Promise<null> {
    const { prisma, notification } = diContainer.cradle
    const records = this.input.list.flatMap(({ id, texts }) =>
      Object.entries(texts).map(([lang, text]) => ({
        textId: id,
        lang,
        category: this.input.category,
        text
      }))
    )

    await prisma.$transaction([
      prisma.terminology.deleteMany({ where: { category: this.input.category } }),
      ...(records.length > 0 ? [prisma.terminology.createMany({ data: records })] : [])
    ])
    await notification.sendMessage({ type: 'TERMINOLOGY_UPDATE' })
    return null
  }
}
