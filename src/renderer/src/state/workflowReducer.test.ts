import { describe, expect, it } from 'vitest'
import { initialWorkflowState, workflowReducer, type WorkflowAction, type WorkflowState } from './workflowReducer'

function apply(actions: WorkflowAction[], from: WorkflowState = initialWorkflowState) {
  return actions.reduce(workflowReducer, from)
}

describe('workflowReducer', () => {
  it('starts on the pick screen with nothing in flight', () => {
    expect(initialWorkflowState).toEqual({
      screen: 'pick',
      phase: 'idle',
      message: 'Ready to open a local folder',
      error: null,
      isLoading: false
    })
  })

  it('walks a successful local scan through to the series browser', () => {
    const scanning = apply([{ type: 'scan-started' }])
    expect(scanning).toMatchObject({ phase: 'scanning', isLoading: true, error: null })

    const ready = apply([{ type: 'scan-succeeded' }, { type: 'loading-finished' }], scanning)
    expect(ready).toMatchObject({ screen: 'series', phase: 'series-ready', isLoading: false })
  })

  it('returns to the pick screen when a scan is canceled', () => {
    const canceled = apply([{ type: 'scan-started' }, { type: 'scan-canceled' }, { type: 'loading-finished' }])

    expect(canceled).toMatchObject({ screen: 'pick', phase: 'idle', message: 'Scan canceled', isLoading: false })
  })

  it('surfaces a scan failure without leaving the loading flag set', () => {
    const failed = apply([
      { type: 'scan-started' },
      { type: 'scan-failed', error: 'Could not scan the folder.' },
      { type: 'loading-finished' }
    ])

    expect(failed).toMatchObject({ phase: 'error', error: 'Could not scan the folder.', isLoading: false })
  })

  it('clears a stale error when a new series is opened', () => {
    const withError = apply([{ type: 'error-raised', error: 'previous failure' }])

    expect(apply([{ type: 'series-opening' }], withError)).toMatchObject({
      screen: 'viewer',
      phase: 'loading-series',
      error: null
    })
  })

  it('keeps a partial-load warning visible once the viewer is ready', () => {
    const partial = apply([
      { type: 'series-opening' },
      { type: 'series-loading', message: 'Preparing series for first image' },
      { type: 'error-raised', error: 'Loaded 8/10 instances.' },
      { type: 'viewer-ready', message: 'Viewer ready (8 images loaded)' }
    ])

    expect(partial).toMatchObject({
      phase: 'viewer-ready',
      message: 'Viewer ready (8 images loaded)',
      error: 'Loaded 8/10 instances.'
    })
  })

  it('leaves the message untouched when the viewer becomes ready without one', () => {
    const progressive = apply([
      { type: 'series-ready', message: 'Received studies are ready.', showSeriesScreen: true },
      { type: 'viewer-ready' }
    ])

    expect(progressive).toMatchObject({ phase: 'viewer-ready', message: 'Received studies are ready.' })
  })

  it('only moves to the series screen when asked', () => {
    const stayed = apply([{ type: 'series-opening' }, { type: 'series-ready', message: 'Incoming study is ready.' }])
    expect(stayed.screen).toBe('viewer')

    const moved = apply([{ type: 'series-ready', message: 'Receive complete.', showSeriesScreen: true }])
    expect(moved.screen).toBe('series')
  })

  it('reports a series load failure as an error phase', () => {
    const failed = apply([{ type: 'series-opening' }, { type: 'series-load-failed', error: 'decode failed' }])

    expect(failed).toMatchObject({
      phase: 'error',
      error: 'decode failed',
      message: 'Series load failed. Please choose another series or folder.'
    })
  })

  it('clears errors when returning to the pick screen', () => {
    const back = apply([{ type: 'error-raised', error: 'boom' }, { type: 'returned-to-pick' }])

    expect(back).toMatchObject({ screen: 'pick', phase: 'idle', error: null })
  })
})
