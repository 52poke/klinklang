import { Queue } from 'bullmq'
import type { Config } from './config.ts'

export const WORKFLOW_QUEUE_NAME = 'klinklang-queue'

export const getQueue = ({ config }: { config: Config }): Queue =>
  new Queue(WORKFLOW_QUEUE_NAME, {
    connection: config.get('redis')
  })
