import {
  stateMachineDefinitionSchema,
  type StateMachineDefinition,
  type WorkflowInstance as WorkflowInstanceData,
  type WorkflowStepExecution,
  type WorkflowTrigger
} from '@mudkipme/klinklang-domain'
import type { Workflow } from '@mudkipme/klinklang-prisma'
import { randomUUID } from 'node:crypto'
import type { ActionContract, ActionJobData } from '../actions/interfaces.ts'
import { getActionJobOptions } from '../actions/register.ts'
import {
  applyPassState,
  applyStateOutput,
  buildStateInput,
  getTaskState,
  interpretStateTransition
} from './asl.ts'
import {
  createQueuedStep,
  getFailStateReason,
  listInstanceRecords,
  loadInstanceRecord,
  MAX_CAS_ATTEMPTS,
  resolveInstanceDep,
  saveInstanceRecord,
  WorkflowInstanceConflictError,
  type PlannedTransition,
  type WorkflowInstanceDeps,
  type WorkflowInstanceStorageData
} from './workflow-execution.ts'

export type { PlannedTransition, WorkflowInstanceData, WorkflowInstanceDeps }
export { WorkflowInstanceConflictError }

class WorkflowInstance {
  public readonly workflowId: string
  public readonly instanceId: string
  public firstJobId: string
  public currentJobId?: string
  public currentStateName?: string
  public status: 'pending' | 'running' | 'failed' | 'completed' | 'cancelled'
  public readonly createdAt: Date
  public startedAt?: Date
  public completedAt?: Date
  public failureReason?: string
  public context: Record<string, unknown>
  public steps: WorkflowStepExecution[]
  public readonly trigger?: WorkflowTrigger
  #definition?: StateMachineDefinition
  #version: number
  #persisted: boolean
  readonly #deps?: Partial<WorkflowInstanceDeps>

  private constructor (
    data: WorkflowInstanceStorageData,
    persisted: boolean,
    deps?: Partial<WorkflowInstanceDeps>
  ) {
    this.workflowId = data.workflowId
    this.instanceId = data.instanceId
    this.firstJobId = data.firstJobId
    this.currentJobId = data.currentJobId
    this.currentStateName = data.currentStateName
    this.status = data.status
    this.createdAt = new Date(data.createdAt)
    this.startedAt = data.startedAt === undefined ? undefined : new Date(data.startedAt)
    this.completedAt = data.completedAt === undefined ? undefined : new Date(data.completedAt)
    this.failureReason = data.failureReason
    this.context = data.context
    this.steps = data.steps
    this.trigger = data.trigger
    this.#definition = data.definition
    this.#version = data.version
    this.#persisted = persisted
    this.#deps = deps
  }

  public toJSON (): WorkflowInstanceData {
    return {
      workflowId: this.workflowId,
      instanceId: this.instanceId,
      firstJobId: this.firstJobId,
      currentJobId: this.currentJobId,
      currentStateName: this.currentStateName,
      status: this.status,
      createdAt: this.createdAt.getTime(),
      startedAt: this.startedAt === undefined ? undefined : this.startedAt.getTime(),
      completedAt: this.completedAt === undefined ? undefined : this.completedAt.getTime(),
      failureReason: this.failureReason,
      trigger: this.trigger,
      context: this.context,
      steps: this.steps
    }
  }

  public async save (): Promise<void> {
    const nextVersion = this.#version + 1
    const data: WorkflowInstanceStorageData = {
      ...this.toJSON(),
      definition: this.#definition,
      version: nextVersion
    }
    await saveInstanceRecord(data, this.#persisted, this.#version, this.#deps)
    this.#version = nextVersion
    this.#persisted = true
  }

  public static async updateWithRetry<T> (
    workflowId: string,
    instanceId: string,
    mutate: (instance: WorkflowInstance) => Promise<{ save: boolean; result: T }> | { save: boolean; result: T },
    deps?: Partial<WorkflowInstanceDeps>
  ): Promise<{ instance: WorkflowInstance | null; result: T | undefined }> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const instance = await WorkflowInstance.getInstance(workflowId, instanceId, deps)
      if (instance === null) return { instance: null, result: undefined }
      const outcome = await mutate(instance)
      if (!outcome.save) return { instance, result: outcome.result }
      try {
        await instance.save()
        return { instance, result: outcome.result }
      } catch (error) {
        if (error instanceof WorkflowInstanceConflictError && attempt + 1 < MAX_CAS_ATTEMPTS) continue
        throw error
      }
    }
    throw new WorkflowInstanceConflictError(workflowId, instanceId)
  }

  public applyStarted (jobId?: string, stateName?: string): void {
    if (this.status === 'cancelled') throw new Error('WORKFLOW_INSTANCE_CANCELLED')
    const now = Date.now()
    this.currentJobId = jobId
    this.currentStateName = stateName ?? this.currentStateName
    this.status = 'running'
    this.startedAt ??= new Date(now)
    const step = jobId === undefined ? undefined : this.steps.find(candidate => candidate.jobId === jobId)
    if (step !== undefined) {
      step.status = 'running'
      step.startedAt ??= now
      step.attempts += 1
      step.logs.push({ timestamp: now, level: 'info', message: `Attempt ${step.attempts} started.` })
    }
  }

  public async started (jobId?: string, stateName?: string): Promise<void> {
    this.applyStarted(jobId, stateName)
    await this.save()
  }

  public async applyStepOutput (
    jobId: string | undefined,
    currentStateName: string,
    output: ActionContract['output']
  ): Promise<boolean> {
    if (this.status === 'cancelled') return false
    const definition = await this.getDefinition()
    const state = getTaskState(definition, currentStateName)
    this.context = applyStateOutput(state, this.context, output)
    const step = jobId === undefined ? undefined : this.steps.find(candidate => candidate.jobId === jobId)
    if (step !== undefined) {
      const now = Date.now()
      step.status = 'completed'
      step.output = output
      step.completedAt = now
      step.durationMs = Math.max(0, now - (step.startedAt ?? step.queuedAt))
      step.failureReason = undefined
      step.logs.push({ timestamp: now, level: 'info', message: 'Step completed.' })
    }
    return true
  }

  public applyFail (reason = 'Workflow execution failed.'): boolean {
    if (this.status === 'cancelled') return false
    this.completedAt = new Date()
    this.status = 'failed'
    this.failureReason = reason
    return true
  }

  public applyComplete (): boolean {
    if (this.status === 'cancelled') return false
    this.completedAt = new Date()
    this.status = 'completed'
    this.failureReason = undefined
    return true
  }

  public applyJobFailure (jobId: string | undefined, reason: string, willRetry: boolean): boolean {
    if (this.status === 'cancelled') return false
    const step = jobId === undefined ? undefined : this.steps.find(candidate => candidate.jobId === jobId)
    if (step !== undefined) {
      const now = Date.now()
      step.failureReason = reason
      step.logs.push({ timestamp: now, level: 'error', message: reason })
      if (willRetry) {
        step.status = 'queued'
        step.logs.push({ timestamp: now, level: 'warn', message: 'Retry scheduled by queue policy.' })
      } else {
        step.status = 'failed'
        step.completedAt = now
        step.durationMs = Math.max(0, now - (step.startedAt ?? step.queuedAt))
      }
    }
    if (willRetry) {
      this.status = 'pending'
      return true
    }
    return this.applyFail(reason)
  }

  public async recordJobFailure (jobId: string, reason: string, willRetry: boolean): Promise<void> {
    if (!this.applyJobFailure(jobId, reason, willRetry)) return
    await this.save()
  }

  public applyStepLog (
    jobId: string | undefined,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string
  ): boolean {
    const step = jobId === undefined ? undefined : this.steps.find(candidate => candidate.jobId === jobId)
    if (step === undefined) return false
    step.logs.push({ timestamp: Date.now(), level, message })
    return true
  }

  public async planNextTransition<T extends ActionContract> (
    currentStateName: string
  ): Promise<PlannedTransition<T>> {
    const definition = await this.getDefinition()
    const transition = interpretStateTransition(definition, {
      afterStateName: currentStateName,
      context: this.context,
      applyPassState
    })
    this.context = transition.context
    if (transition.status === 'task') {
      const jobData: ActionJobData<T> = {
        actionType: transition.state.Resource,
        input: buildStateInput(transition.state, this.context),
        workflowId: this.workflowId,
        instanceId: this.instanceId,
        stateName: transition.name
      }
      const jobId = randomUUID()
      this.steps.push(createQueuedStep(jobId, jobData))
      this.currentJobId = jobId
      this.currentStateName = transition.name
      this.status = 'pending'
      return { status: 'task', jobId, jobData }
    }
    this.currentStateName = transition.name
    if (transition.status === 'failed') {
      const reason = getFailStateReason(transition.state)
      this.applyFail(reason)
      return { status: 'failed', reason }
    }
    this.applyComplete()
    return { status: 'completed' }
  }

  public applyCancel (reason: string): string | undefined {
    if (this.status === 'completed' || this.status === 'failed' || this.status === 'cancelled') {
      throw new Error('WORKFLOW_INSTANCE_NOT_CANCELLABLE')
    }
    const now = Date.now()
    this.status = 'cancelled'
    this.failureReason = reason
    this.completedAt = new Date(now)
    const step = this.currentJobId === undefined
      ? undefined
      : this.steps.find(candidate => candidate.jobId === this.currentJobId)
    if (step !== undefined && (step.status === 'queued' || step.status === 'running')) {
      step.status = 'cancelled'
      step.failureReason = reason
      step.completedAt = now
      step.durationMs = Math.max(0, now - (step.startedAt ?? step.queuedAt))
      step.logs.push({ timestamp: now, level: 'warn', message: reason })
    }
    return this.currentJobId
  }

  public async prepareRetry (): Promise<{ jobId: string; jobData: ActionJobData<ActionContract> }> {
    if (this.status !== 'failed' || this.currentStateName === undefined) {
      throw new Error('WORKFLOW_INSTANCE_NOT_RETRYABLE')
    }
    const definition = await this.getDefinition()
    if (!Object.hasOwn(definition.States, this.currentStateName)) {
      throw new Error('WORKFLOW_INSTANCE_NOT_RETRYABLE')
    }
    const state = definition.States[this.currentStateName]
    if (state.Type !== 'Task') throw new Error('WORKFLOW_INSTANCE_NOT_RETRYABLE')
    const failedStep = this.steps.findLast(candidate =>
      candidate.stateName === this.currentStateName && candidate.status === 'failed'
    )
    const jobId = randomUUID()
    const jobData: ActionJobData<ActionContract> = {
      actionType: state.Resource,
      input: failedStep?.input ?? buildStateInput(state, this.context),
      workflowId: this.workflowId,
      instanceId: this.instanceId,
      stateName: this.currentStateName
    }
    this.steps.push(createQueuedStep(jobId, jobData, failedStep?.jobId))
    this.currentJobId = jobId
    this.status = 'pending'
    this.failureReason = undefined
    this.completedAt = undefined
    return { jobId, jobData }
  }

  public static async create (
    workflow: Workflow,
    trigger?: WorkflowTrigger,
    payload?: unknown,
    deps?: Partial<WorkflowInstanceDeps>
  ): Promise<WorkflowInstance> {
    if (workflow.definition === null) throw new Error('ERR_WORKFLOW_DEFINITION_NOT_FOUND')
    const definition = stateMachineDefinitionSchema.parse(workflow.definition)
    const transition = interpretStateTransition(definition, { context: { payload }, applyPassState })
    const instanceId = randomUUID()
    const jobId = randomUUID()
    const isTerminal = transition.status !== 'task'
    const jobData: ActionJobData<ActionContract> | undefined = transition.status === 'task'
      ? {
          actionType: transition.state.Resource,
          input: buildStateInput(transition.state, transition.context),
          workflowId: workflow.id,
          instanceId,
          stateName: transition.name
        }
      : undefined
    const instance = new WorkflowInstance({
      workflowId: workflow.id,
      instanceId,
      firstJobId: jobId,
      currentJobId: jobData === undefined ? undefined : jobId,
      currentStateName: transition.name,
      status: transition.status === 'task' ? 'pending' : transition.status,
      createdAt: Date.now(),
      completedAt: isTerminal ? Date.now() : undefined,
      failureReason: transition.status === 'failed' ? getFailStateReason(transition.state) : undefined,
      trigger,
      context: transition.context,
      steps: jobData === undefined ? [] : [createQueuedStep(jobId, jobData)],
      definition,
      version: 0
    }, false, deps)
    await instance.save()

    if (transition.status !== 'task') return instance
    const queue = resolveInstanceDep('queue', deps)
    try {
      await queue.add(transition.state.Resource, jobData, getActionJobOptions(transition.state.Resource, jobId))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await WorkflowInstance.updateWithRetry(workflow.id, instanceId, current => ({
        save: current.applyJobFailure(jobId, reason, false),
        result: undefined
      }), deps)
      throw error
    }
    return instance
  }

  public async cancel (reason = 'Cancelled by user.'): Promise<void> {
    const queue = resolveInstanceDep('queue', this.#deps)
    const { instance: cancelled, result: targetJobId } = await WorkflowInstance.updateWithRetry(
      this.workflowId,
      this.instanceId,
      current => ({ save: true, result: current.applyCancel(reason) }),
      this.#deps
    )
    if (cancelled === null) throw new Error('WORKFLOW_INSTANCE_NOT_FOUND')
    this.syncFrom(cancelled)
    if (targetJobId === undefined) return

    const job = await queue.getJob(targetJobId)
    if (job === undefined) return
    const jobState = await job.getState()
    const isActive = jobState === 'active'
    if (!isActive) await job.remove()
    const log = isActive
      ? { level: 'warn' as const, message: 'Active work could not be preempted; subsequent transitions are blocked.' }
      : { level: 'info' as const, message: 'Queued job removed.' }
    const { instance: logged } = await WorkflowInstance.updateWithRetry(
      this.workflowId,
      this.instanceId,
      current => ({ save: current.applyStepLog(targetJobId, log.level, log.message), result: undefined }),
      this.#deps
    )
    if (logged !== null) this.syncFrom(logged)
  }

  public async retry (): Promise<void> {
    const queue = resolveInstanceDep('queue', this.#deps)
    const { instance: updated, result: scheduled } = await WorkflowInstance.updateWithRetry(
      this.workflowId,
      this.instanceId,
      async current => ({ save: true, result: await current.prepareRetry() }),
      this.#deps
    )
    if (updated === null || scheduled === undefined) throw new Error('WORKFLOW_INSTANCE_NOT_FOUND')
    this.syncFrom(updated)

    try {
      await queue.add(
        scheduled.jobData.actionType,
        scheduled.jobData,
        getActionJobOptions(scheduled.jobData.actionType, scheduled.jobId)
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const { instance: failed } = await WorkflowInstance.updateWithRetry(
        this.workflowId,
        this.instanceId,
        current => ({ save: current.applyJobFailure(scheduled.jobId, reason, false), result: undefined }),
        this.#deps
      )
      if (failed !== null) this.syncFrom(failed)
      throw error
    }
  }

  public static async getInstancesOfWorkflow (
    workflowId: string,
    offset: number,
    limit: number,
    deps?: Partial<WorkflowInstanceDeps>
  ): Promise<WorkflowInstance[]> {
    const records = await listInstanceRecords(workflowId, offset, limit, deps)
    return records.map(record => new WorkflowInstance(record, true, deps))
  }

  public static async getInstance (
    workflowId: string,
    instanceId: string,
    deps?: Partial<WorkflowInstanceDeps>
  ): Promise<WorkflowInstance | null> {
    const record = await loadInstanceRecord(workflowId, instanceId, deps)
    return record === null ? null : new WorkflowInstance(record, true, deps)
  }

  private syncFrom (other: WorkflowInstance): void {
    this.firstJobId = other.firstJobId
    this.currentJobId = other.currentJobId
    this.currentStateName = other.currentStateName
    this.status = other.status
    this.startedAt = other.startedAt
    this.completedAt = other.completedAt
    this.failureReason = other.failureReason
    this.context = other.context
    this.steps = other.steps
    this.#definition = other.#definition
    this.#version = other.#version
    this.#persisted = other.#persisted
  }

  private async getDefinition (): Promise<StateMachineDefinition> {
    if (this.#definition !== undefined) return this.#definition
    const prisma = resolveInstanceDep('prisma', this.#deps)
    const workflow = await prisma.workflow.findUnique({ where: { id: this.workflowId } })
    if (workflow === null) throw new Error('ERR_WORKFLOW_NOT_FOUND')
    if (workflow.definition === null) throw new Error('ERR_WORKFLOW_DEFINITION_NOT_FOUND')
    this.#definition = stateMachineDefinitionSchema.parse(workflow.definition)
    return this.#definition
  }
}

export default WorkflowInstance
