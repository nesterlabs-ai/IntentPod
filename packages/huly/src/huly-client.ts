export interface HulyDocumentAttributes {
  title: string
  content: unknown
  parent: string
  rank: string
}

export interface HulyDoc {
  _id: string
  [key: string]: unknown
}

export interface HulyClient {
  getAccount: () => Promise<{ uuid: string }>
  findOne: (
    objectClass: string,
    query: Record<string, unknown>,
    options?: Record<string, unknown>
  ) => Promise<HulyDoc | undefined>
  findAll: (
    objectClass: string,
    query: Record<string, unknown>,
    options?: Record<string, unknown>
  ) => Promise<HulyDoc[]>
  createDoc: (
    objectClass: string,
    space: string,
    attributes: Record<string, unknown>,
    id?: string
  ) => Promise<string>
  /**
   * Uploads markup and returns the blob reference Huly stores in collaborative
   * fields such as Document.content and Issue.description. Required because
   * api-client's own markup handling does not await the upload, so passing a
   * MarkupContent value into createDoc/updateDoc persists an empty object.
   */
  uploadMarkup: (
    objectClass: string,
    objectId: string,
    objectAttr: string,
    markup: string,
    format: 'markup' | 'html' | 'markdown'
  ) => Promise<string>
  fetchMarkup?: (
    objectClass: string,
    objectId: string,
    objectAttr: string,
    markup: string,
    format: 'markup' | 'html' | 'markdown'
  ) => Promise<string>
  /**
   * Replaces a collaborative field that already holds content. The collaborator
   * service rejects a second `createContent` for the same field with
   * "content already exists", so re-ingesting a meeting has to update in place
   * rather than upload again. The field keeps its existing blob reference, so
   * unlike uploadMarkup this needs no follow-up updateDoc.
   */
  updateMarkup?: (
    objectClass: string,
    objectId: string,
    objectAttr: string,
    markup: string,
    format: 'markup' | 'markdown'
  ) => Promise<void>
  updateDoc: (
    objectClass: string,
    space: string,
    objectId: string,
    operations: Record<string, unknown>,
    retrieve?: boolean
  ) => Promise<unknown>
  addCollection: (
    objectClass: string,
    space: string,
    attachedTo: string,
    attachedToClass: string,
    collection: string,
    attributes: Record<string, unknown>,
    id?: string
  ) => Promise<string>
  removeDoc?: (objectClass: string, space: string, objectId: string) => Promise<void>
  close: () => Promise<void>
}

export type HulyClientFactory = (
  url: string,
  options: { email: string; password: string; workspace: string }
) => Promise<HulyClient>

/**
 * Thin lazy-loaded adapter around @hcengineering/api-client. Keeping the
 * factory injectable makes tests unable to contact a Huly server accidentally.
 */
interface CollaborativeMarkupOperations {
  refUrl: string
  imageUrl: string
  collaborator?: { updateMarkup: (document: unknown, markup: string) => Promise<void> }
}

export const connectHuly: HulyClientFactory = async (url, options) => {
  const { createRequire } = await import('node:module')
  const load = createRequire(import.meta.url)
  const { connect } = load('@hcengineering/api-client') as {
    connect: (url: string, options: { email: string; password: string; workspace: string }) => Promise<unknown>
  }
  const client = await connect(url, options) as HulyClient & { markup?: CollaborativeMarkupOperations }

  // api-client exposes only createMarkup, which fails on a field that already has
  // content. The collaborator underneath it can update, so surface that here and
  // keep the rest of the codebase talking to one client interface.
  const markup = client.markup
  const collaborator = markup?.collaborator
  if (markup !== undefined && collaborator !== undefined) {
    const { makeCollabId } = load('@hcengineering/core') as {
      makeCollabId: (objectClass: string, objectId: string, objectAttr: string) => unknown
    }
    const { jsonToMarkup } = load('@hcengineering/text') as { jsonToMarkup: (value: unknown) => string }
    const { markdownToMarkup } = load('@hcengineering/text-markdown') as {
      markdownToMarkup: (value: string, options: { refUrl: string; imageUrl: string }) => unknown
    }
    client.updateMarkup = async (objectClass, objectId, objectAttr, value, format) => {
      const content = format === 'markup'
        ? value
        : jsonToMarkup(markdownToMarkup(value, { refUrl: markup.refUrl, imageUrl: markup.imageUrl }))
      await collaborator.updateMarkup(makeCollabId(objectClass, objectId, objectAttr), content)
    }
  }
  return client
}
