import { Agent, type Dispatcher } from 'undici'

class LongWaitAgent extends Agent {
  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    // fetch implementations may supply their own five-minute transport limit.
    // The caller's abort signal is the single deadline, including body reads.
    return super.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler)
  }
}

const dispatcher = new LongWaitAgent()

export const longWaitFetch: typeof fetch = (input, init) => {
  if (!init?.signal) throw new Error('long_wait_requires_abort_signal')
  const options: RequestInit & { dispatcher: Agent } = { ...init, dispatcher }
  return fetch(input, options)
}
