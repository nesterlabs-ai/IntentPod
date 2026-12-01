/**
 * Turns a situation into something a person would actually say.
 *
 * Every refusal in this system used to be a string literal at the place that
 * refused, which is why they all read like error codes: "This channel is not
 * linked to a Space project yet" answers a question nobody asked and never
 * mentions what the person was trying to do. Someone who has just pasted a
 * transcript wants to hear that the transcript is fine and the channel is the
 * problem, in that order.
 *
 * So the call site reports facts and this composes the sentence. The facts stay
 * authoritative — the model is given them and told to phrase them, and anything
 * it adds that looks like a command or an identifier is rejected, because a
 * confidently invented `@NesterAI link` argument is worse than a flat sentence.
 */

export interface Situation {
  /** What the person appears to want, said back to them in their terms. */
  request: string
  /**
   * The fact that stands in the way, stated plainly.
   *
   * Absent when nothing does: success goes through here too, so that a good
   * outcome is phrased with the same care as a refusal.
   */
  because?: string
  /** What they can do next, including any exact command. */
  next?: string
  /** What actually happened, when something did. */
  done?: string
}

export interface SituationModel {
  compose(situation: Situation, recent: readonly string[]): Promise<string>
}

/**
 * The sentence when there is no model, and the floor the composed one has to beat.
 *
 * Written to be a decent reply in its own right rather than a placeholder: a
 * model outage should cost fluency, not sense.
 */
export function renderSituation(situation: Situation): string {
  const blocked = situation.because === undefined ? undefined
    : `${capitalise(situation.because)}${situation.request ? `, so I could not ${situation.request}` : ''}.`
  return [situation.done, blocked, situation.next]
    .filter((part): part is string => part !== undefined && part.trim() !== '').join(' ')
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/**
 * Commands and identifiers the model may not invent.
 *
 * A reply that tells someone to run `@NesterAI link RETL` when nobody said
 * RETL sends them to the wrong project with confidence. Every backticked span
 * in the reply has to have appeared in the facts.
 */
function inventsCommands(text: string, situation: Situation): boolean {
  const supplied = [situation.request, situation.because, situation.next ?? '', situation.done ?? ''].join('\n')
  const quoted = text.match(/`[^`]{1,120}`/g) ?? []
  return quoted.some((span) => !supplied.includes(span.slice(1, -1)))
}

/**
 * A reply that cheers while reporting a blocker.
 *
 * Seen in the first live run: told that a channel was not linked, the model
 * wrote "Good news: nothing is blocking it now" and then gave the fix. The
 * prompt now forbids it, but a reply that contradicts the fact it was given is
 * worth catching outright rather than trusting an instruction to hold.
 */
const CLAIMS_NOTHING_BLOCKS = /\b(?:nothing(?:\s+\w+){0,2}\s+(?:is\s+)?(?:blocking|stopping|in the way)|no blockers?|you(?:'re| are) all set|good news)\b/i

function contradictsTheBlocker(text: string, situation: Situation): boolean {
  return situation.because !== undefined && CLAIMS_NOTHING_BLOCKS.test(text)
}

/**
 * Composes the reply, falling back to the rendered facts.
 *
 * Never throws: a phrasing failure must not turn into silence, which is the
 * failure this whole path exists to remove.
 */
export async function composeSituation(
  situation: Situation,
  options: { model?: SituationModel; recent?: readonly string[]; fallback?: string } = {}
): Promise<string> {
  // Some callers already have a sentence worth falling back to; rendering the
  // facts again would replace a good line with a worse one.
  const fallback = options.fallback ?? renderSituation(situation)
  if (!options.model) return fallback
  try {
    const text = (await options.model.compose(situation, options.recent ?? [])).trim()
    if (!text || text.length > 700 || inventsCommands(text, situation)
      || contradictsTheBlocker(text, situation)) return fallback
    return text
  } catch {
    return fallback
  }
}
