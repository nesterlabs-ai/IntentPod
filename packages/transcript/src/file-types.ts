/**
 * Which attachments are accepted, and why the rest are not.
 *
 * Restricted deliberately: a transcript is text, and every other thing someone
 * drops in a channel — a spreadsheet, a deck, a screenshot — would otherwise be
 * parsed as a meeting and fail in a way that reads like a bug rather than a
 * refusal.
 */

/**
 * A refusal as two facts rather than one sentence.
 *
 * The reply is composed elsewhere, in the assistant's voice and with the thread
 * in view, so what belongs here is what is true — not the wording.
 */
export interface Refusal {
  /** What is true that blocks it. */
  because: string
  /** What the person can do instead. */
  next: string
}

export type AcceptedFile = { accept: true; needsExtraction: boolean } | ({ accept: false } & Refusal)

const PLAIN = new Set(['txt', 'text', 'vtt', 'srt', 'md', 'markdown'])
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp', 'tiff', 'svg'])
/**
 * Word documents are a zip of XML, not text.
 *
 * Downloading one as text yields binary, which would fail parsing with an error
 * about the transcript rather than about the format — so it is named as
 * extracted from the archive. Legacy binary .doc requires conversion.
 */
const WORD = new Set(['docx'])

export function acceptFile(filename: string, mimetype?: string): AcceptedFile {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? ''
  if (PLAIN.has(extension)) return { accept: true, needsExtraction: false }
  if (WORD.has(extension)) return { accept: true, needsExtraction: true }
  // Slack sometimes reports a snippet with no extension at all; its mimetype is
  // then the only signal, and text is text whatever it is called.
  if (extension === '' && (mimetype ?? '').startsWith('text/')) return { accept: true, needsExtraction: false }
  // Named separately because it is the commonest thing people attach alongside
  // a transcript — a screenshot of the attendee list — and "I cannot read .png
  // files" reads like a fault where "I cannot read images yet" reads like a
  // limit.
  const image = IMAGE.has(extension) || (mimetype ?? '').startsWith('image/')
  return {
    accept: false,
    because: image
      ? 'I cannot read images yet, so I could not get anything from that'
      : extension === ''
        ? 'I can only read text transcripts, and I cannot tell what that file is'
        : `I cannot read .${extension} files`,
    next: image
      ? 'Type it out or paste the text instead and I will use it.'
      : 'Attach a .txt, .vtt or .srt transcript, or paste it straight into this thread.'
  }
}

/**
 * Text from a .docx, which is a zip whose word/document.xml holds the content.
 *
 * Paragraph tags become newlines before the markup is stripped, because a
 * transcript's line breaks are what separate one speaker from the next and
 * flattening them loses the structure the parser depends on.
 */
export function textFromDocxXml(documentXml: string): string {
  return documentXml
    .replace(/<w:p\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:tab\b[^>]*\/>/g, ' ')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
