import {
  stateMachineDefinitionSchema,
  workflowBadRequestResponseSchema,
  workflowMutationResponseSchema,
  type StateMachineDefinition,
  type WorkflowCreateRequest,
  type WorkflowMetadata,
  type WorkflowUpdateRequest
} from '@mudkipme/klinklang-domain'
import React, { useCallback, useMemo, useState } from 'react'
import { Button } from '../../components/ui/button'
import { Checkbox } from '../../components/ui/checkbox'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { readJson } from '../../lib/api'
import { TriggerEditor, buildTriggerPayloads, buildTriggerDrafts } from './WorkflowTriggerEditor'

const DefinitionEditor = React.lazy(async () => {
  const module = await import('./editor/DefinitionEditor')
  return { default: module.DefinitionEditor }
})

interface WorkflowFormState {
  name: string
  isPrivate: boolean
  enabled: boolean
}

interface WorkflowEditPanelProps {
  mode?: 'edit' | 'create'
  workflowId?: string
  workflow: Pick<WorkflowMetadata, 'name' | 'isPrivate' | 'enabled' | 'triggers' | 'currentRevision'>
  definition: StateMachineDefinition
  onUpdated: (workflow: WorkflowMetadata, definition: StateMachineDefinition) => void
}

export const WorkflowEditPanel: React.FC<WorkflowEditPanelProps> = ({
  mode = 'edit',
  workflowId,
  workflow,
  definition,
  onUpdated
}) => {
  const initialForm = useMemo<WorkflowFormState>(() => ({
    name: workflow.name,
    isPrivate: workflow.isPrivate,
    enabled: workflow.enabled
  }), [workflow.enabled, workflow.isPrivate, workflow.name])

  const initialDefinitionText = useMemo(() => JSON.stringify(definition, null, 2), [definition])
  const initialTriggers = useMemo(() => buildTriggerDrafts(workflow.triggers), [workflow.triggers])

  const [formState, setFormState] = useState<WorkflowFormState>(initialForm)
  const [definitionText, setDefinitionText] = useState(initialDefinitionText)
  const [triggerDrafts, setTriggerDrafts] = useState(initialTriggers)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null)

  const parseDefinition = useCallback((): StateMachineDefinition | null => {
    try {
      const input: unknown = JSON.parse(definitionText)
      const parsed = stateMachineDefinitionSchema.safeParse(input)
      if (!parsed.success) {
        setSaveError(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'))
        return null
      }
      return parsed.data
    } catch (error) {
      setSaveError(`Definition JSON is invalid: ${error instanceof Error ? error.message : 'Unknown error'}`)
      return null
    }
  }, [definitionText])

  const isDirty = useMemo(() => {
    if (formState.name !== initialForm.name) {
      return true
    }
    if (formState.isPrivate !== initialForm.isPrivate) {
      return true
    }
    if (formState.enabled !== initialForm.enabled) {
      return true
    }
    if (definitionText.trim() !== initialDefinitionText.trim()) {
      return true
    }
    if (JSON.stringify(triggerDrafts) !== JSON.stringify(initialTriggers)) {
      return true
    }
    return false
  }, [definitionText, formState, initialDefinitionText, initialForm, initialTriggers, triggerDrafts])

  const canSubmit = useMemo(() => {
    if (mode === 'create') {
      return formState.name.trim().length > 0
    }
    return isDirty
  }, [formState.name, isDirty, mode])

  const resetForm = useCallback(() => {
    setFormState(initialForm)
    setDefinitionText(initialDefinitionText)
    setTriggerDrafts(initialTriggers)
    setSaveError(null)
    setSaveSuccess(null)
  }, [initialDefinitionText, initialForm, initialTriggers])

  const saveChanges = useCallback(async () => {
    setSaveError(null)
    setSaveSuccess(null)

    const definitionPayload = parseDefinition()
    if (definitionPayload === null) {
      return
    }

    const triggerResult = buildTriggerPayloads(triggerDrafts)
    if (triggerResult.error !== undefined) {
      setSaveError(triggerResult.error)
      return
    }

    const payload: WorkflowUpdateRequest = { expectedRevision: workflow.currentRevision }
    if (formState.name !== initialForm.name) {
      payload.name = formState.name
    }
    if (formState.isPrivate !== initialForm.isPrivate) {
      payload.isPrivate = formState.isPrivate
    }
    if (formState.enabled !== initialForm.enabled) {
      payload.enabled = formState.enabled
    }
    if (JSON.stringify(triggerDrafts) !== JSON.stringify(initialTriggers)) {
      payload.triggers = triggerResult.triggers
    }
    if (definitionText.trim() !== initialDefinitionText.trim()) {
      payload.definition = definitionPayload
    }

    if (mode === 'edit' && Object.keys(payload).length === 1) {
      setSaveSuccess('No changes to save.')
      return
    }

    if (mode === 'edit' && (workflowId === undefined || workflowId === '')) {
      setSaveError('Missing workflow id.')
      return
    }

    setSaving(true)
    try {
      const requestPayload: WorkflowCreateRequest | WorkflowUpdateRequest = mode === 'create'
        ? {
            name: formState.name,
            isPrivate: formState.isPrivate,
            enabled: formState.enabled,
            triggers: triggerResult.triggers,
            definition: definitionPayload
          }
        : payload
      const response = await fetch(
        mode === 'create' ? '/api/workflow' : `/api/workflow/${workflowId}`,
        {
          method: mode === 'create' ? 'POST' : 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestPayload)
        }
      )
      if (response.status === 401) {
        setSaveError(mode === 'create' ? 'Please log in to create workflow.' : 'Please log in to update workflow.')
        return
      }
      if (response.status === 403) {
        setSaveError(mode === 'create' ? 'You do not have permission to create workflows.' : 'You do not have permission to update this workflow.')
        return
      }
      if (response.status === 409) {
        setSaveError('This workflow changed after you opened it. Reload and try again.')
        return
      }
      if (!response.ok) {
        const errorData = workflowBadRequestResponseSchema.safeParse(await readJson(response).catch(() => null))
        if (errorData.success) {
          setSaveError(errorData.data.issues.join('\n'))
          return
        }
        setSaveError(
          mode === 'create'
            ? `Failed to create workflow (HTTP ${response.status}).`
            : `Failed to update workflow (HTTP ${response.status}).`
        )
        return
      }
      const data = workflowMutationResponseSchema.parse(await readJson(response))
      onUpdated(data.workflow, definitionPayload)
      setSaveSuccess(mode === 'create' ? 'Workflow created.' : 'Workflow updated.')
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : (mode === 'create' ? 'Failed to create workflow.' : 'Failed to update workflow.'))
    } finally {
      setSaving(false)
    }
  }, [
    definitionText,
    formState,
    initialDefinitionText,
    initialForm,
    initialTriggers,
    onUpdated,
    parseDefinition,
    triggerDrafts,
    mode,
    workflowId,
    workflow.currentRevision
  ])

  return (
    <div className='space-y-4 text-xs text-muted-foreground'>
      <div className='space-y-2'>
        <Label htmlFor='workflow-name'>Name</Label>
        <Input
          id='workflow-name'
          value={formState.name}
          onChange={(event) => {
            setFormState((prev) => ({ ...prev, name: event.target.value }))
          }}
        />
      </div>
      <div className='flex flex-col gap-3'>
        <label className='flex items-center gap-2 text-xs font-medium text-foreground' htmlFor='workflow-private'>
          <Checkbox
            id='workflow-private'
            checked={formState.isPrivate}
            onCheckedChange={(value) => {
              setFormState((prev) => ({ ...prev, isPrivate: Boolean(value) }))
            }}
          />
          Private workflow
        </label>
        <label className='flex items-center gap-2 text-xs font-medium text-foreground' htmlFor='workflow-enabled'>
          <Checkbox
            id='workflow-enabled'
            checked={formState.enabled}
            onCheckedChange={(value) => {
              setFormState((prev) => ({ ...prev, enabled: Boolean(value) }))
            }}
          />
          Enabled
        </label>
      </div>

      <TriggerEditor triggers={triggerDrafts} onChange={setTriggerDrafts} />

      <div className='space-y-2'>
        <Label>Definition (JSON)</Label>
        <div className='h-80 overflow-hidden rounded-md border'>
          <React.Suspense fallback={<p className='p-4 text-sm text-muted-foreground'>Loading JSON editor…</p>}>
            <DefinitionEditor value={definitionText} onChange={setDefinitionText} readOnly={saving} />
          </React.Suspense>
        </div>
      </div>

      {saveError !== null && <div className='text-xs text-destructive whitespace-pre-line'>{saveError}</div>}
      {saveSuccess !== null && <div className='text-xs text-emerald-600'>{saveSuccess}</div>}

      <div className='flex items-center gap-2'>
        <Button
          size='sm'
          onClick={() => {
            void saveChanges()
          }}
          disabled={saving || !canSubmit}
        >
          {saving ? 'Saving...' : (mode === 'create' ? 'Create workflow' : 'Save changes')}
        </Button>
        <Button size='sm' variant='outline' onClick={resetForm} disabled={saving}>
          Reset
        </Button>
      </div>
    </div>
  )
}
