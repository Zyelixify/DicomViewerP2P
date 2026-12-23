type LogMethod = 'debug' | 'warn' | 'error'

export type DevLogger = Record<LogMethod, (message: string, error?: unknown) => void>

// Main and renderer detect development mode differently, so the flag is injected
// rather than read here.
export function createDevLogger(isEnabled: boolean): DevLogger {
  const write = (method: LogMethod, message: string, error?: unknown) => {
    if (!isEnabled) {
      return
    }

    if (typeof error === 'undefined') {
      console[method](message)
      return
    }

    console[method](message, error)
  }

  return {
    debug: (message, error) => write('debug', message, error),
    warn: (message, error) => write('warn', message, error),
    error: (message, error) => write('error', message, error)
  }
}
