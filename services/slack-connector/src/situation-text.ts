/**
 * The sentence to send when the conversation agent cannot be reached.
 *
 * A duplicate of the answering service's renderer by design: this is the last
 * line of defence for a reply, so it must not depend on the service whose
 * absence it exists to cover.
 */
export function renderSituation(situation: {
  request: string; because?: string; next?: string; done?: string
}): string {
  const blocked = situation.because === undefined ? undefined
    : `${situation.because.charAt(0).toUpperCase()}${situation.because.slice(1)}`
      + `${situation.request ? `, so I could not ${situation.request}` : ''}.`
  return [situation.done, blocked, situation.next]
    .filter((part): part is string => part !== undefined && part.trim() !== '').join(' ')
}
