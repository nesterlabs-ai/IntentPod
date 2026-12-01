export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}