import { afterEach, expect, it, vi } from 'vitest'
import { withQuestionAcknowledgement } from '../src/question-acknowledgement.js'

afterEach(() => vi.useRealTimers())

it('does not add a receipt to a fast answer', async () => {
  vi.useFakeTimers()
  const acknowledge = vi.fn()
  expect(await withQuestionAcknowledgement(async () => 'answer', acknowledge, vi.fn())).toBe('answer')
  await vi.advanceTimersByTimeAsync(3_000)
  expect(acknowledge).not.toHaveBeenCalled()
})

it('acknowledges a slow question once and preserves receipt-before-answer ordering', async () => {
  vi.useFakeTimers()
  let finishAnswer!: (answer: string) => void
  let finishReceipt!: () => void
  const acknowledge = vi.fn(() => new Promise<void>((resolve) => { finishReceipt = resolve }))
  const completed = vi.fn()
  const result = withQuestionAcknowledgement(() => new Promise<string>((resolve) => { finishAnswer = resolve }), acknowledge, vi.fn()).then(completed)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(acknowledge).toHaveBeenCalledOnce()
  finishAnswer('answer')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(acknowledge).toHaveBeenCalledOnce()
  expect(completed).not.toHaveBeenCalled()
  finishReceipt()
  await result
  expect(completed).toHaveBeenCalledWith('answer')
})

it('logs a failed receipt without discarding the answer', async () => {
  vi.useFakeTimers()
  let finish!: (answer: string) => void
  const failure = new Error('Slack unavailable')
  const onFailure = vi.fn()
  const result = withQuestionAcknowledgement(() => new Promise<string>((resolve) => { finish = resolve }), async () => { throw failure }, onFailure)
  await vi.advanceTimersByTimeAsync(2_000)
  finish('answer')
  expect(await result).toBe('answer')
  expect(onFailure).toHaveBeenCalledWith(failure)
})
