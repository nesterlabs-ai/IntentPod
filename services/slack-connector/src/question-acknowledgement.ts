/** Fast answers need no extra message; slow answers must not look like a lost event. */
export async function withQuestionAcknowledgement<T>(
  answer: () => Promise<T>,
  acknowledge: () => Promise<void>,
  onFailure: (error: unknown) => void
): Promise<T> {
  let pending: Promise<void> | undefined
  const timer = setTimeout(() => {
    pending = Promise.resolve().then(acknowledge).catch(onFailure)
  }, 2_000)
  try {
    return await answer()
  } finally {
    clearTimeout(timer)
    // Preserve message order if the answer finishes while Slack accepts the receipt.
    await pending
  }
}
