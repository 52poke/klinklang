import { diContainer } from '@fastify/awilix'
import type { EditRequest, EditResponse } from '../lib/mediawiki/api.ts'
import type MediaWikiClient from '../lib/mediawiki/client.ts'
import { z } from 'zod'
import { ActionWorker } from './base.ts'
import type { ActionContract } from './interfaces.ts'

export const getHTMLInputSchema = z.object({
  title: z.string().min(1).meta({ title: 'Page title', description: 'Wiki page to fetch.' }),
  variants: z.array(z.enum(['zh-hans', 'zh-hant'])).optional().meta({
    title: 'Language variants',
    description: 'Additional Chinese language variants to fetch.'
  })
}).strict()

export const getHTMLOutputSchema = z.object({
  text: z.string(),
  variants: z.object({
    'zh-hans': z.string().optional(),
    'zh-hant': z.string().optional()
  }).strict().optional()
}).strict()

export const getTextInputSchema = z.object({
  title: z.string().min(1)
}).strict()

export const getTextOutputSchema = z.object({
  text: z.string()
}).strict()

export const editWikiInputSchema = z.looseObject({
  title: z.string().min(1).optional(),
  pageid: z.number().int().positive().optional()
}).refine(input => input.title !== undefined || input.pageid !== undefined, {
  error: 'title or pageid is required'
})

export const editWikiOutputSchema = z.looseObject({
  edit: z.looseObject({
    result: z.string(),
    pageid: z.number().int(),
    title: z.string(),
    contentmodel: z.string(),
    nochange: z.boolean().optional(),
    oldrevid: z.number().int().optional(),
    newrevid: z.number().int().optional(),
    newtimestamp: z.string().optional()
  })
})

export interface GetHTMLActionInput {
  title: string
  variants?: Array<'zh-hans' | 'zh-hant'>
}

export interface GetHTMLActionOutput {
  text: string
  variants?: { 'zh-hans'?: string; 'zh-hant'?: string }
}

export interface GetHTMLAction {
  input: GetHTMLActionInput
  output: GetHTMLActionOutput
}

export abstract class WikiWorker<T extends ActionContract> extends ActionWorker<T> {
  #wikiClient?: MediaWikiClient
  protected async getWikiClient (): Promise<MediaWikiClient> {
    if (this.#wikiClient !== undefined) {
      return this.#wikiClient
    }
    const { wikiService } = diContainer.cradle
    const workflow = await this.getWorkflow()
    const client = workflow?.user === undefined || workflow.user === null
      ? wikiService.defaultClient
      : wikiService.getWikiClientOfUser(workflow.user)
    this.#wikiClient = client
    return client
  }
}

export class GetHTMLWorker extends WikiWorker<GetHTMLAction> {
  public async process (): Promise<GetHTMLActionOutput> {
    const client = await this.getWikiClient()
    const promise = client.parse(this.input.title, undefined, this.signal)
    const hansPromise = this.input.variants?.includes('zh-hans') === true
      ? client.parse(this.input.title, 'zh-hans', this.signal)
      : undefined
    const hantPromise = this.input.variants?.includes('zh-hant') === true
      ? client.parse(this.input.title, 'zh-hant', this.signal)
      : undefined
    const [pageDefault, pageHant, pageHans] = await Promise.all([
      promise,
      hantPromise,
      hansPromise
    ])
    const variants: { 'zh-hans'?: string; 'zh-hant'?: string } = {}
    if (pageHans !== undefined) {
      variants['zh-hans'] = pageHans.parse.text
    }
    if (pageHant !== undefined) {
      variants['zh-hant'] = pageHant.parse.text
    }
    return {
      text: pageDefault.parse.text,
      ...(Object.keys(variants).length > 0 ? { variants } : {})
    }
  }
}

export interface GetTextActionInput {
  title: string
}

export interface GetTextActionOutput {
  text: string
}

export interface GetTextAction {
  input: GetTextActionInput
  output: GetTextActionOutput
}

export class GetTextWorker extends WikiWorker<GetTextAction> {
  public async process (): Promise<GetTextActionOutput> {
    const client = await this.getWikiClient()
    const response = await client.queryRevision([this.input.title], this.signal)
    const mainSlot = response.query.pages.at(0)?.revisions?.at(0)?.slots.main
    return {
      text: mainSlot?.content ?? ''
    }
  }
}

export type EditWikiActionInput = EditRequest
export type EditWikiActionOutput = EditResponse

export interface EditWikiAction {
  input: EditWikiActionInput
  output: EditWikiActionOutput
}

export class EditWikiWorker extends WikiWorker<EditWikiAction> {
  public async process (): Promise<EditWikiActionOutput> {
    const client = await this.getWikiClient()
    return await client.edit({
      bot: true,
      ...this.input
    }, this.signal)
  }
}
