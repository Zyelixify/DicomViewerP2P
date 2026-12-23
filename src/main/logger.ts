import { createDevLogger } from '../shared/devLogger'

export const devLogger = createDevLogger(process.env.NODE_ENV !== 'production')
