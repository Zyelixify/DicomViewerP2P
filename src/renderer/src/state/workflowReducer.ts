import type { AppScreen, WorkflowPhase } from '../types/ui'

// Which screen is shown, how far the workflow has progressed, and what the user
// is told about it always change together, so they move as one state.
export type WorkflowState = {
  screen: AppScreen
  phase: WorkflowPhase
  message: string
  error: string | null
  isLoading: boolean
}

export type WorkflowAction =
  | { type: 'returned-to-pick' }
  | { type: 'scan-started' }
  | { type: 'scan-succeeded' }
  | { type: 'scan-canceled' }
  | { type: 'scan-failed'; error: string }
  | { type: 'loading-started' }
  | { type: 'loading-finished' }
  | { type: 'series-ready'; message: string; showSeriesScreen?: boolean }
  | { type: 'series-opening' }
  | { type: 'series-loading'; message: string }
  | { type: 'viewer-ready'; message?: string }
  | { type: 'series-load-failed'; error: string }
  | { type: 'error-raised'; error: string }
  | { type: 'errors-cleared' }

const IDLE_MESSAGE = 'Ready to open a local folder'

export const initialWorkflowState: WorkflowState = {
  screen: 'pick',
  phase: 'idle',
  message: IDLE_MESSAGE,
  error: null,
  isLoading: false
}

export function workflowReducer(state: WorkflowState, action: WorkflowAction): WorkflowState {
  switch (action.type) {
    case 'returned-to-pick':
      return { ...state, screen: 'pick', phase: 'idle', message: IDLE_MESSAGE, error: null }

    case 'scan-started':
      return {
        ...state,
        phase: 'scanning',
        message: 'Scanning folder and indexing studies…',
        error: null,
        isLoading: true
      }

    case 'scan-succeeded':
      return {
        ...state,
        screen: 'series',
        phase: 'series-ready',
        message: 'Studies are ready. Select a series to open.'
      }

    case 'scan-canceled':
      return { ...state, screen: 'pick', phase: 'idle', message: 'Scan canceled' }

    case 'scan-failed':
      return {
        ...state,
        phase: 'error',
        message: 'Scan failed. Verify folder access, then try again.',
        error: action.error
      }

    case 'loading-started':
      return { ...state, error: null, isLoading: true }

    case 'loading-finished':
      return { ...state, isLoading: false }

    case 'series-ready':
      return {
        ...state,
        screen: action.showSeriesScreen ? 'series' : state.screen,
        phase: 'series-ready',
        message: action.message
      }

    case 'series-opening':
      return {
        ...state,
        screen: 'viewer',
        phase: 'loading-series',
        message: 'Opening selected series…',
        error: null
      }

    case 'series-loading':
      return { ...state, phase: 'loading-series', message: action.message, error: null }

    // Keeps any error already on screen: a partially loaded series is still usable.
    case 'viewer-ready':
      return { ...state, phase: 'viewer-ready', message: action.message ?? state.message }

    case 'series-load-failed':
      return {
        ...state,
        phase: 'error',
        message: 'Series load failed. Please choose another series or folder.',
        error: action.error
      }

    case 'error-raised':
      return { ...state, error: action.error }

    case 'errors-cleared':
      return { ...state, error: null }
  }
}
