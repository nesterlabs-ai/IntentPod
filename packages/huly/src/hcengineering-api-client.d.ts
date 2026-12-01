declare module '@hcengineering/api-client' {
  export class MarkupContent {
    readonly content: string
    readonly kind: 'markup' | 'html' | 'markdown'
  }

  export function markdown(content: string): MarkupContent

  export interface PlatformClient {
    getAccount(): Promise<{ uuid: string }>
    findOne(
      objectClass: string,
      query: Record<string, unknown>
    ): Promise<{ _id: string } | undefined>
    findAll(
      objectClass: string,
      query: Record<string, unknown>,
      options?: Record<string, unknown>
    ): Promise<Array<{ _id: string }>>
    createDoc(
      objectClass: string,
      space: string,
      attributes: Record<string, unknown>,
      id?: string
    ): Promise<string>
    fetchMarkup(
      objectClass: string,
      objectId: string,
      objectAttr: string,
      markup: string,
      format: 'markup' | 'html' | 'markdown'
    ): Promise<string>
    updateDoc(
      objectClass: string,
      space: string,
      objectId: string,
      operations: Record<string, unknown>,
      retrieve?: boolean
    ): Promise<unknown>
    addCollection(
      objectClass: string,
      space: string,
      attachedTo: string,
      attachedToClass: string,
      collection: string,
      attributes: Record<string, unknown>,
      id?: string
    ): Promise<string>
    removeDoc(objectClass: string, space: string, objectId: string): Promise<void>
    close(): Promise<void>
  }

  export function connect(
    url: string,
    options: { email: string; password: string; workspace: string }
  ): Promise<PlatformClient>
}
