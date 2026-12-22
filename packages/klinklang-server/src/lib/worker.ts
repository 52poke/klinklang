import { Worker } from 'bullmq'
import type { Logger } from 'pino'
import type { Config } from './config.ts'
import { WORKFLOW_QUEUE_NAME } from './queue.ts'
import type { WorkflowRunner } from './workflow-runner.ts'

export const getWorker = ({ config, logger, workflowRunner }: {
  config: Config
  logger: Logger
  workflowRunner: WorkflowRunner
}): Worker => {
  const worker = new Worker(
    WORKFLOW_QUEUE_NAME,
    async (job) => await workflowRunner.processJob(job),
    {
      connection: config.get('redis'),
      autorun: false,
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 }
    }
  )

  worker.on('failed', (job, err) => {
    logger.error(`job ${job?.id ?? ''} failed: ${err.message}`)
  })
  return worker
}
