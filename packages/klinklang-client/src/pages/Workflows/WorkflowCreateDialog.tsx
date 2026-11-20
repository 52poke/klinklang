import type { StateMachineDefinition, WorkflowMetadata } from '@mudkipme/klinklang-domain'
import React, { useMemo, useState } from 'react'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '../../components/ui/dialog'
import { WorkflowEditPanel } from './WorkflowEditPanel'

interface WorkflowCreateDialogProps {
  userId?: string | null
  onCreated: (workflow: WorkflowMetadata) => void
}

const createDefaultDefinition = (): StateMachineDefinition => ({
  StartAt: 'Start',
  States: {
    Start: {
      Type: 'Succeed'
    }
  }
})

export const WorkflowCreateDialog: React.FC<WorkflowCreateDialogProps> = ({ userId, onCreated }) => {
  const [open, setOpen] = useState(false)
  const defaultWorkflow: WorkflowMetadata = useMemo(() => {
    const now = new Date().toISOString()
    return {
      id: '',
      name: '',
      isPrivate: false,
      enabled: true,
      triggers: [],
      currentRevision: 1,
      createdAt: now,
      updatedAt: now,
      userId: userId ?? null
    }
  }, [userId])
  const defaultDefinition = useMemo(() => createDefaultDefinition(), [])

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant='outline'>Create workflow</Button>
      </DialogTrigger>
      <DialogContent className='max-h-[85vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>Create workflow</DialogTitle>
          <DialogDescription>Define workflow metadata, triggers, and definition.</DialogDescription>
        </DialogHeader>
        <WorkflowEditPanel
          key={`create:${userId ?? ''}`}
          mode='create'
          workflow={defaultWorkflow}
          definition={defaultDefinition}
          onUpdated={(workflow) => {
            onCreated(workflow)
            setOpen(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
