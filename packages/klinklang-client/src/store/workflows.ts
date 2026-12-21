import {
  workflowDetailResponseSchema,
  workflowInstanceResponseSchema,
  workflowInstancesResponseSchema,
  workflowListResponseSchema,
  workflowTriggerResponseSchema,
  type StateMachineDefinition,
  type WorkflowInstance,
  type WorkflowMetadata,
  type WorkflowTriggerRequest
} from '@mudkipme/klinklang-domain'
import { create } from 'zustand'
import { readJson } from '../lib/api'

export interface WorkflowListState {
  workflows: WorkflowMetadata[]
  loading: boolean
  error: string | null
  triggering: Record<string, boolean>
  lastTriggerResult: Record<string, string>
  payloadDrafts: Record<string, string>
  payloadErrors: Record<string, string>
  dialogOpen: Record<string, boolean>
  fetchWorkflows: () => Promise<void>
  triggerWorkflow: (workflowId: string, payloadText?: string) => Promise<boolean>
  setDialogOpen: (workflowId: string, open: boolean) => void
  setPayloadDraft: (workflowId: string, value: string) => void
  addWorkflow: (workflow: WorkflowMetadata) => void
}

const WORKFLOW_PAGE_SIZE = 200
let workflowListRequestId = 0

export const useWorkflowListStore = create<WorkflowListState>((set) => ({
  workflows: [],
  loading: false,
  error: null,
  triggering: {},
  lastTriggerResult: {},
  payloadDrafts: {},
  payloadErrors: {},
  dialogOpen: {},
  fetchWorkflows: async () => {
    workflowListRequestId += 1
    const requestId = workflowListRequestId
    set({ loading: true, error: null })
    try {
      const workflows: WorkflowMetadata[] = []
      const seen = new Set<string>()
      let offset = 0
      while (true) {
        const response = await fetch(`/api/workflow?offset=${offset}&limit=${WORKFLOW_PAGE_SIZE}`)
        if (requestId !== workflowListRequestId) {
          return
        }
        if (response.status === 401) {
          set({ error: 'Please log in to view workflows.', workflows: [], loading: false })
          return
        }
        if (!response.ok) {
          set({ error: `Failed to load workflows (HTTP ${response.status}).`, loading: false })
          return
        }
        const data = workflowListResponseSchema.parse(await readJson(response))
        if (requestId !== workflowListRequestId) {
          return
        }
        for (const workflow of data.workflows) {
          if (!seen.has(workflow.id)) {
            seen.add(workflow.id)
            workflows.push(workflow)
          }
        }
        if (data.workflows.length < WORKFLOW_PAGE_SIZE) {
          break
        }
        offset += data.workflows.length
      }
      set({ workflows, loading: false })
    } catch (err) {
      if (requestId !== workflowListRequestId) {
        return
      }
      set({ error: err instanceof Error ? err.message : 'Failed to load workflows.', loading: false })
    }
  },
  triggerWorkflow: async (workflowId: string, payloadText?: string): Promise<boolean> => {
    set((state) => ({
      triggering: { ...state.triggering, [workflowId]: true },
      lastTriggerResult: { ...state.lastTriggerResult, [workflowId]: '' },
      payloadErrors: { ...state.payloadErrors, [workflowId]: '' }
    }))
    try {
      let payloadBody: WorkflowTriggerRequest | undefined = undefined
      if (payloadText !== undefined && payloadText.trim() !== '') {
        try {
          const payload: unknown = JSON.parse(payloadText)
          payloadBody = { payload }
        } catch (error) {
          set((state) => ({
            payloadErrors: { ...state.payloadErrors, [workflowId]: 'Invalid JSON payload.' }
          }))
          return false
        }
      }

      const headers = payloadBody === undefined ? undefined : { 'Content-Type': 'application/json' }
      const body = payloadBody === undefined ? undefined : JSON.stringify(payloadBody)
      const response = await fetch(`/api/workflow/${workflowId}/trigger`, {
        method: 'POST',
        headers,
        body
      })
      if (!response.ok) {
        const message = response.status === 403
          ? 'Forbidden'
          : `Failed (HTTP ${response.status})`
        set((state) => ({
          lastTriggerResult: { ...state.lastTriggerResult, [workflowId]: message }
        }))
        return false
      }
      workflowTriggerResponseSchema.parse(await readJson(response))
      set((state) => ({
        lastTriggerResult: { ...state.lastTriggerResult, [workflowId]: 'Triggered' }
      }))
      return true
    } catch (err) {
      set((state) => ({
        lastTriggerResult: {
          ...state.lastTriggerResult,
          [workflowId]: err instanceof Error ? err.message : 'Trigger failed'
        }
      }))
      return false
    } finally {
      set((state) => ({
        triggering: { ...state.triggering, [workflowId]: false }
      }))
    }
  },
  setDialogOpen: (workflowId, open) => {
    set((state) => ({
      dialogOpen: { ...state.dialogOpen, [workflowId]: open }
    }))
  },
  setPayloadDraft: (workflowId, value) => {
    set((state) => ({
      payloadDrafts: { ...state.payloadDrafts, [workflowId]: value },
      payloadErrors: state.payloadErrors[workflowId] === ''
        ? state.payloadErrors
        : { ...state.payloadErrors, [workflowId]: '' }
    }))
  },
  addWorkflow: (workflow) => {
    set((state) => ({
      workflows: [workflow, ...state.workflows]
    }))
  }
}))

export interface WorkflowDetailState {
  workflowId: string | null
  workflow: WorkflowMetadata | null
  definition: StateMachineDefinition | null
  loading: boolean
  error: string | null
  fetchDetail: (workflowId: string) => Promise<void>
  setWorkflow: (workflow: WorkflowMetadata, definition: StateMachineDefinition) => void
  setError: (message: string | null) => void
  clear: () => void
}

export const useWorkflowDetailStore = create<WorkflowDetailState>((set, get) => ({
  workflowId: null,
  workflow: null,
  definition: null,
  loading: false,
  error: null,
  fetchDetail: async (workflowId: string) => {
    set({ loading: true, error: null, workflowId })
    try {
      const response = await fetch(`/api/workflow/${workflowId}/actions`)
      if (get().workflowId !== workflowId) {
        return
      }
      if (response.status === 401) {
        set({ error: 'Please log in to view workflow details.', definition: null, workflow: null, loading: false })
        return
      }
      if (!response.ok) {
        set({ error: `Failed to load workflow actions (HTTP ${response.status}).`, definition: null, workflow: null, loading: false })
        return
      }
      const data = workflowDetailResponseSchema.parse(await readJson(response))
      if (get().workflowId !== workflowId) {
        return
      }
      set({ definition: data.definition, workflow: data.workflow, loading: false })
    } catch (err) {
      if (get().workflowId !== workflowId) {
        return
      }
      set({ error: err instanceof Error ? err.message : 'Failed to load workflow actions.', definition: null, workflow: null, loading: false })
    }
  },
  setWorkflow: (workflow, definition) => {
    set({ workflow, definition })
  },
  setError: (message) => {
    set({ error: message })
  },
  clear: () => {
    set({ workflowId: null, workflow: null, definition: null, loading: false, error: null })
  }
}))

export interface WorkflowInstancesState {
  workflowId: string | null
  instances: WorkflowInstance[]
  loading: boolean
  mutating: Record<string, 'retry' | 'cancel' | undefined>
  lastUpdatedAt: number | null
  error: string | null
  fetchInstances: (workflowId: string, silent?: boolean) => Promise<void>
  retryInstance: (workflowId: string, instanceId: string) => Promise<boolean>
  cancelInstance: (workflowId: string, instanceId: string) => Promise<boolean>
  setError: (message: string | null) => void
  clear: () => void
}

export const useWorkflowInstancesStore = create<WorkflowInstancesState>((set, get) => ({
  workflowId: null,
  instances: [],
  loading: false,
  mutating: {},
  lastUpdatedAt: null,
  error: null,
  fetchInstances: async (workflowId: string, silent = false) => {
    const workflowChanged = get().workflowId !== workflowId
    set((state) => ({
      loading: !silent,
      error: null,
      workflowId,
      instances: workflowChanged ? [] : state.instances
    }))
    try {
      const response = await fetch(`/api/workflow/${workflowId}/instances`)
      if (get().workflowId !== workflowId) {
        return
      }
      if (response.status === 401) {
        set({ error: 'Please log in to view workflow instances.', instances: [], loading: false })
        return
      }
      if (!response.ok) {
        set((state) => ({
          error: `Failed to load workflow instances (HTTP ${response.status}).`,
          instances: silent ? state.instances : [],
          loading: false
        }))
        return
      }
      const data = workflowInstancesResponseSchema.parse(await readJson(response))
      if (get().workflowId !== workflowId) {
        return
      }
      set({ instances: data.instances, loading: false, lastUpdatedAt: Date.now() })
    } catch (err) {
      if (get().workflowId !== workflowId) {
        return
      }
      set((state) => ({
        error: err instanceof Error ? err.message : 'Failed to load workflow instances.',
        instances: silent ? state.instances : [],
        loading: false
      }))
    }
  },
  retryInstance: async (workflowId, instanceId) => {
    set((state) => ({ mutating: { ...state.mutating, [instanceId]: 'retry' }, error: null }))
    try {
      const response = await fetch(`/api/workflow/${workflowId}/instances/${instanceId}/retry`, { method: 'POST' })
      if (!response.ok) {
        set({ error: `Failed to retry workflow instance (HTTP ${response.status}).` })
        return false
      }
      const { instance } = workflowInstanceResponseSchema.parse(await readJson(response))
      set((state) => ({
        instances: state.instances.map(candidate => candidate.instanceId === instanceId ? instance : candidate),
        lastUpdatedAt: Date.now()
      }))
      return true
    } catch (err) {
      set({ error: err instanceof Error ? err.message : 'Failed to retry workflow instance.' })
      return false
    } finally {
      set((state) => ({ mutating: { ...state.mutating, [instanceId]: undefined } }))
    }
  },
  cancelInstance: async (workflowId, instanceId) => {
    set((state) => ({ mutating: { ...state.mutating, [instanceId]: 'cancel' }, error: null }))
    try {
      const response = await fetch(`/api/workflow/${workflowId}/instances/${instanceId}/cancel`, { method: 'POST' })
      if (!response.ok) {
        set({ error: `Failed to cancel workflow instance (HTTP ${response.status}).` })
        return false
      }
      const { instance } = workflowInstanceResponseSchema.parse(await readJson(response))
      set((state) => ({
        instances: state.instances.map(candidate => candidate.instanceId === instanceId ? instance : candidate),
        lastUpdatedAt: Date.now()
      }))
      return true
    } catch (err) {
      set({ error: err instanceof Error ? err.message : 'Failed to cancel workflow instance.' })
      return false
    } finally {
      set((state) => ({ mutating: { ...state.mutating, [instanceId]: undefined } }))
    }
  },
  setError: (message) => {
    set({ error: message })
  },
  clear: () => {
    set({ workflowId: null, instances: [], loading: false, mutating: {}, lastUpdatedAt: null, error: null })
  }
}))
