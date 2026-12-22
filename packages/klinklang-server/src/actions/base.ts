import type { User, Workflow } from '@mudkipme/klinklang-prisma'
import type { ActionContract, ActionExecutionContext } from './interfaces.ts'

export type WorkerType<T extends ActionContract> = new(
  input: T['input'],
  context: ActionExecutionContext
) => ActionWorker<T>

export abstract class ActionWorker<T extends ActionContract> {
  protected readonly input: T['input']
  protected readonly context: ActionExecutionContext

  public constructor (input: T['input'], context: ActionExecutionContext) {
    this.input = input
    this.context = context
  }

  protected get signal (): AbortSignal {
    return this.context.signal
  }

  protected async getWorkflow (): Promise<(Workflow & { user: User | null }) | null> {
    return await this.context.getWorkflow()
  }

  protected async log (
    message: string,
    level: 'debug' | 'info' | 'warn' | 'error' = 'info'
  ): Promise<void> {
    await this.context.log(message, level)
  }

  public abstract process (): Promise<T['output']> | T['output']
}
