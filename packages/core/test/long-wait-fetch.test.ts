import { Agent, type Dispatcher } from 'undici'
import { describe, expect, it, vi } from 'vitest'
import { longWaitFetch } from '../src/long-wait-fetch.js'

describe('long-held HTTP requests', () => {
  it('uses the caller deadline instead of a hidden five-minute transport deadline', async () => {
    const signal = AbortSignal.timeout(900_000)
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const dispatch = vi.spyOn(Agent.prototype, 'dispatch').mockReturnValue(true)
    try {
      await longWaitFetch('http://answering.test/v1/answer', { signal })
      const init = fetch.mock.calls[0]![1] as RequestInit & { dispatcher: Agent }
      expect(init.signal).toBe(signal)
      init.dispatcher.dispatch({ origin: 'http://answering.test', path: '/v1/answer', method: 'POST', headersTimeout: 300_000, bodyTimeout: 300_000 }, {} as Dispatcher.DispatchHandler)
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ headersTimeout: 0, bodyTimeout: 0 }), expect.anything())
      expect(() => longWaitFetch('http://answering.test')).toThrow('long_wait_requires_abort_signal')
    } finally {
      fetch.mockRestore()
      dispatch.mockRestore()
    }
  })
})
