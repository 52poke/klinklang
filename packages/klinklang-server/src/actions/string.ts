import safe from 'safe-regex'
import { z } from 'zod'
import { ActionWorker } from './base.ts'

export const regexpInputSchema = z.object({
  text: z.string().meta({ title: 'Text', 'x-ui-widget': 'textarea' }),
  pattern: z.string().meta({
    title: 'Pattern',
    description: 'A JavaScript-compatible safe regular expression.',
    'x-ui-widget': 'code'
  }),
  flags: z.string().optional().meta({ title: 'Flags', description: 'For example: g, i, m, s, u, or v.' })
}).strict().superRefine((input, context) => {
  try {
    const regex = new RegExp(input.pattern, input.flags)
    if (!safe(regex)) {
      context.addIssue({ code: 'custom', message: 'unsafe regular expression', path: ['pattern'] })
    }
  } catch (error) {
    context.addIssue({ code: 'custom', message: 'invalid regular expression', path: ['pattern'] })
  }
})

export const regexpOutputSchema = z.object({
  matches: z.union([
    z.array(z.string().nullable()),
    z.array(z.array(z.string().nullable()))
  ])
}).strict()

export interface RegExpActionInput {
  text: string
  pattern: string
  flags?: string
}

export interface RegExpActionOutput {
  matches: Array<string | null> | Array<Array<string | null>>
}

export interface RegExpAction {
  input: RegExpActionInput
  output: RegExpActionOutput
}

export class RegexWorker extends ActionWorker<RegExpAction> {
  public process (): RegExpActionOutput {
    const regex = new RegExp(this.input.pattern, this.input.flags)
    if (!safe(regex)) {
      throw new Error('UNSAFE_REGEX')
    }
    if (regex.global) {
      const allMatch = Array.from(this.input.text.matchAll(regex))
      return {
        matches: allMatch.map(result => Array.from(result, (value: string | undefined) => value ?? null))
      }
    }
    return {
      matches: Array.from(this.input.text.match(regex) ?? [], (value: string | undefined) => value ?? null)
    }
  }
}
