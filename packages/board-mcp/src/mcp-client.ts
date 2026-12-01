export interface McpTool { name: string; inputSchema: Record<string, unknown>; description?: string }
export interface McpHttpConfig {
  endpoint: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxResponseBytes?: number
  allowInsecureHttp?: boolean
  allowedTools?: string[]
  /** Legacy Huly wraps structuredContent in result; generic mappings preserve native JSON. */
  unwrapStructuredResult?: boolean
}

export class McpError extends Error {
  constructor(public readonly code: string, message: string, public readonly outcomeUnknown = false, public readonly status?: number, public readonly providerTag?: string) {
    super(message); this.name = 'McpError'
  }
}

const PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])
export const HULY_DELIVERY_TOOLS = ['get_project', 'get_issue', 'list_issues', 'create_issue', 'update_issue', 'list_comments', 'add_comment', 'get_document', 'list_documents', 'get_tool_schema', 'invoke_tool']

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function decodeToolResult(value: unknown, unwrapStructuredResult = true): unknown {
  if (!record(value)) throw new McpError('invalid_response', 'MCP tool returned a non-object result')
  if (value.isError === true) throw new McpError('tool_error', 'MCP tool reported an operation failure', false, undefined, record(value._meta) && typeof value._meta.errorTag === 'string' ? value._meta.errorTag : undefined)
  if (value.structuredContent !== undefined) {
    const content = value.structuredContent
    // @firfi/huly-mcp 0.55.0 wraps its native wire value, including arrays, in result.
    return unwrapStructuredResult && record(content) && 'result' in content ? content.result : content
  }
  if (Array.isArray(value.content)) {
    const texts = value.content.filter((item): item is Record<string, unknown> => record(item) && item.type === 'text').map((item) => item.text).filter((item): item is string => typeof item === 'string')
    if (texts.length) {
      try { return JSON.parse(texts[0]!) } catch { throw new McpError('invalid_response', 'MCP tool did not return structured JSON') }
    }
  }
  throw new McpError('invalid_response', 'MCP tool returned no structured result')
}

/** Compatibility client for the initialize/session era used by the pinned Huly server. */
export class StreamableHttpMcpClient {
  private readonly endpoint: URL
  private readonly allowed: Set<string>
  private session?: string
  private protocol = '2025-06-18'
  private initialized?: Promise<void>
  private catalog?: Map<string, McpTool>
  private id = 0

  constructor(private readonly config: McpHttpConfig, private readonly fetchClient: typeof fetch = globalThis.fetch) {
    this.endpoint = new URL(config.endpoint)
    if (this.endpoint.username || this.endpoint.password || this.endpoint.hash || this.endpoint.search) throw new McpError('invalid_configuration', 'MCP endpoint must not contain credentials, query parameters or a fragment')
    if (this.endpoint.protocol !== 'https:' && !(config.allowInsecureHttp === true && this.endpoint.protocol === 'http:')) throw new McpError('invalid_configuration', 'MCP endpoint requires HTTPS or explicit internal HTTP configuration')
    if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300_000)) throw new McpError('invalid_configuration', 'Invalid MCP timeout')
    this.allowed = new Set(config.allowedTools ?? HULY_DELIVERY_TOOLS)
    for (const name of Object.keys(config.headers ?? {})) if (['host', 'content-type', 'content-length', 'mcp-session-id', 'mcp-protocol-version', 'accept'].includes(name.toLowerCase())) throw new McpError('invalid_configuration', 'MCP transport headers cannot be overridden')
  }

  async connect(): Promise<void> {
    this.initialized ??= this.initialize().catch((error) => { this.initialized = undefined; throw error })
    await this.initialized
  }

  private async initialize(): Promise<void> {
    const result = await this.rpc('initialize', { protocolVersion: this.protocol, capabilities: {}, clientInfo: { name: 'nesterai-coordinator', version: '0.1.0' } }, false)
    if (!record(result) || typeof result.protocolVersion !== 'string' || !PROTOCOLS.has(result.protocolVersion)) throw new McpError('unsupported_protocol', 'MCP selected an unsupported protocol version')
    this.protocol = result.protocolVersion
    await this.rpc('notifications/initialized', {}, false, true)
  }

  async listTools(refresh = false): Promise<McpTool[]> {
    await this.connect()
    if (!refresh && this.catalog) return [...this.catalog.values()]
    const tools = new Map<string, McpTool>()
    let cursor: string | undefined
    const cursors = new Set<string>()
    do {
      const result = await this.rpc('tools/list', cursor ? { cursor } : {}, false)
      if (!record(result) || !Array.isArray(result.tools)) throw new McpError('invalid_response', 'MCP tools/list returned no tool catalog')
      for (const item of result.tools) {
        if (!record(item) || typeof item.name !== 'string' || !record(item.inputSchema)) throw new McpError('invalid_response', 'MCP tool catalog contains an invalid schema')
        tools.set(item.name, item as unknown as McpTool)
      }
      if (tools.size > 5000) throw new McpError('response_limit', 'MCP tool catalog exceeds its configured bound')
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (cursor) { if (cursors.has(cursor) || cursors.size >= 100) throw new McpError('invalid_response', 'MCP tool catalog pagination did not converge'); cursors.add(cursor) }
    } while (cursor)
    this.catalog = tools
    return [...tools.values()]
  }

  async tool(name: string): Promise<McpTool> {
    if (!this.allowed.has(name)) throw new McpError('tool_not_allowed', 'MCP tool is outside the delivery allowlist')
    const tools = new Map((await this.listTools()).map((tool) => [tool.name, tool]))
    const native = tools.get(name)
    if (native) return native
    const lookup = tools.get('get_tool_schema')
    if (!lookup || !tools.has('invoke_tool')) throw new McpError('capability_unavailable', `MCP tool ${name} is not exposed by the server`)
    const properties = record(lookup.inputSchema.properties) ? lookup.inputSchema.properties : {}
    const field = ['name', 'toolName', 'tool'].find((key) => key in properties)
    if (!field) throw new McpError('capability_unavailable', 'MCP proxy schema lookup is incompatible')
    const result = await this.callNative(lookup, { [field]: name }, false)
    const candidate = record(result) && record(result.tool) ? result.tool : result
    if (!record(candidate) || !record(candidate.inputSchema)) throw new McpError('capability_unavailable', `MCP proxy returned no schema for ${name}`)
    return { name, inputSchema: candidate.inputSchema }
  }

  async call(name: string, args: Record<string, unknown>, mutation = false): Promise<unknown> {
    const tool = await this.tool(name)
    validateMcpSchema(tool.inputSchema, args)
    if (this.catalog?.has(name)) return this.callNative(tool, args, mutation)
    const proxy = this.catalog?.get('invoke_tool')
    if (!proxy) throw new McpError('capability_unavailable', 'MCP proxy invocation is unavailable')
    const properties = record(proxy.inputSchema.properties) ? proxy.inputSchema.properties : {}
    const nameField = ['name', 'toolName', 'tool'].find((key) => key in properties)
    const argsField = ['arguments', 'args', 'input', 'parameters'].find((key) => key in properties)
    if (!nameField || !argsField) throw new McpError('capability_unavailable', 'MCP proxy invocation schema is incompatible')
    const result = await this.callNative(proxy, { [nameField]: name, [argsField]: args }, mutation)
    return record(result) && result.toolName === name && 'result' in result ? result.result : result
  }

  private async callNative(tool: McpTool, args: Record<string, unknown>, mutation: boolean): Promise<unknown> {
    validateMcpSchema(tool.inputSchema, args)
    const result = await this.rpc('tools/call', { name: tool.name, arguments: args }, mutation)
    try { return decodeToolResult(result, this.config.unwrapStructuredResult !== false) } catch (error) {
      if (mutation) throw new McpError('outcome_unknown', 'MCP mutation returned no verifiable receipt; reconcile before retrying', true)
      throw error
    }
  }

  private async rpc(method: string, params: Record<string, unknown>, mutation: boolean, notification = false): Promise<unknown> {
    const id = notification ? undefined : ++this.id
    const signal = AbortSignal.timeout(this.config.timeoutMs ?? 15_000)
    let response: Response
    try {
      response = await this.fetchClient(this.endpoint, {
        method: 'POST', redirect: 'error', signal,
        headers: { ...this.config.headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': this.protocol, ...(this.session ? { 'mcp-session-id': this.session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params })
      })
    } catch {
      throw new McpError(mutation ? 'outcome_unknown' : 'transport_error', mutation ? 'MCP mutation delivery is uncertain; reconcile before retrying' : 'MCP request failed or timed out', mutation)
    }
    if (response.headers.get('mcp-session-id')) this.session = response.headers.get('mcp-session-id')!
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404 && this.session) { this.session = undefined; this.initialized = undefined; this.catalog = undefined }
      const denied = response.status === 401 || response.status === 403
      throw new McpError(denied ? 'authentication_failed' : mutation ? 'outcome_unknown' : 'http_error', denied ? 'MCP authentication or authorization failed' : 'MCP endpoint rejected the request', mutation && !denied, response.status)
    }
    if (notification && (response.status === 202 || response.status === 204)) { await response.body?.cancel(); return undefined }
    try {
      const result = await readRpcResponse(response, id, this.config.maxResponseBytes ?? 4 * 1024 * 1024)
      if (notification) return undefined
      if (!record(result) || result.jsonrpc !== '2.0' || result.id !== id) throw new McpError('invalid_response', 'MCP response identity is invalid')
      if (record(result.error)) throw new McpError('rpc_error', 'MCP request returned a protocol error')
      if (!('result' in result)) throw new McpError('invalid_response', 'MCP response contains no result')
      return result.result
    } catch (error) {
      if (mutation) throw new McpError('outcome_unknown', 'MCP mutation has no verified result; reconcile before retrying', true)
      if (error instanceof McpError) throw error
      throw new McpError('invalid_response', 'MCP response was incomplete or invalid')
    }
  }
}

async function readRpcResponse(response: Response, id: number | undefined, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new McpError('invalid_response', 'MCP endpoint returned no response body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const sse = (response.headers.get('content-type') ?? '').includes('text/event-stream')
  let size = 0, text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxBytes) throw new McpError('response_limit', 'MCP response exceeds its byte limit')
      text += decoder.decode(chunk.value, { stream: true })
      if (sse) {
        text = text.replace(/\r\n/g, '\n')
        let boundary: number
        while ((boundary = text.indexOf('\n\n')) >= 0) {
          const event = text.slice(0, boundary); text = text.slice(boundary + 2)
          const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
          if (!data) continue
          const value: unknown = JSON.parse(data)
          if (record(value) && value.id === id && ('result' in value || 'error' in value)) return value
        }
      }
    }
    text += decoder.decode()
    if (sse) throw new McpError('invalid_response', 'MCP event stream ended before its response')
    return JSON.parse(text)
  } finally { await reader.cancel().catch(() => undefined) }
}

/** Conservative JSON-schema validation for MCP tool arguments; unsupported assertions fail closed. */
export function validateMcpSchema(schema: Record<string, unknown>, value: unknown, path = 'arguments', root = schema, depth = 0): void {
  if (depth > 40) throw new McpError('invalid_schema', 'MCP argument schema exceeds its recursion bound')
  if (['$dynamicRef', '$recursiveRef', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas', 'unevaluatedProperties', 'contains', 'prefixItems', 'patternProperties', 'propertyNames'].some((key) => key in schema)) throw new McpError('unsupported_schema', 'MCP argument schema uses an unsupported validation assertion')
  if (typeof schema.$ref === 'string') {
    if (!schema.$ref.startsWith('#/')) throw new McpError('unsupported_schema', 'Only local MCP argument schema references are supported')
    let referenced: unknown = root
    for (const encoded of schema.$ref.slice(2).split('/')) {
      const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~')
      if (!record(referenced) || !Object.hasOwn(referenced, key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new McpError('invalid_schema', 'MCP argument schema reference is invalid')
      referenced = referenced[key]
    }
    if (!record(referenced)) throw new McpError('invalid_schema', 'MCP argument schema reference is invalid')
    validateMcpSchema(referenced, value, path, root, depth + 1)
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) throw new McpError('invalid_arguments', `MCP ${path} is outside the supported values`)
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) throw new McpError('invalid_arguments', `MCP ${path} is outside the supported values`)
  const accepts = (candidate: unknown) => { try { if (!record(candidate)) return false; validateMcpSchema(candidate, value, path, root, depth + 1); return true } catch (error) { if (error instanceof McpError && error.code === 'invalid_arguments') return false; throw error } }
  if (Array.isArray(schema.allOf)) for (const candidate of schema.allOf) { if (!record(candidate)) throw new McpError('invalid_schema', 'Invalid MCP schema intersection'); validateMcpSchema(candidate, value, path, root, depth + 1) }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(accepts)) throw new McpError('invalid_arguments', `MCP ${path} has an unsupported shape`)
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter(accepts).length !== 1) throw new McpError('invalid_arguments', `MCP ${path} has an ambiguous or unsupported shape`)
  if (Array.isArray(schema.type)) {
    if (!schema.type.some((type) => typeof type === 'string' && accepts({ ...schema, type }))) throw new McpError('invalid_arguments', `MCP ${path} has the wrong type`)
    return
  }
  const type = schema.type
  if (type === 'object' || type === undefined && record(value) && ('properties' in schema || 'required' in schema || 'additionalProperties' in schema)) {
    if (!record(value)) throw new McpError('invalid_arguments', `MCP ${path} must be an object`)
    const properties = record(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) for (const key of schema.required) if (typeof key === 'string' && !Object.hasOwn(value, key)) throw new McpError('invalid_arguments', `MCP ${path}.${key} is required`)
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key) && schema.additionalProperties === false) throw new McpError('invalid_arguments', `MCP ${path}.${key} is not supported`)
      if (properties[key] === false) throw new McpError('invalid_arguments', `MCP ${path}.${key} is prohibited`)
      if (record(properties[key])) validateMcpSchema(properties[key], item, `${path}.${key}`, root, depth + 1)
      else if (!Object.hasOwn(properties, key) && record(schema.additionalProperties)) validateMcpSchema(schema.additionalProperties, item, `${path}.${key}`, root, depth + 1)
    }
  } else if (type === 'array' || type === undefined && Array.isArray(value) && ('items' in schema || 'minItems' in schema || 'maxItems' in schema)) {
    if (!Array.isArray(value)) throw new McpError('invalid_arguments', `MCP ${path} must be an array`)
    if (typeof schema.minItems === 'number' && value.length < schema.minItems || typeof schema.maxItems === 'number' && value.length > schema.maxItems) throw new McpError('invalid_arguments', `MCP ${path} exceeds its collection bound`)
    if (schema.uniqueItems === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) throw new McpError('invalid_arguments', `MCP ${path} contains duplicate values`)
    if (schema.items === false && value.length) throw new McpError('invalid_arguments', `MCP ${path} cannot contain items`)
    if (record(schema.items)) value.forEach((item) => validateMcpSchema(schema.items as Record<string, unknown>, item, path, root, depth + 1))
  } else if (type === 'string' && typeof value !== 'string' || type === 'number' && (typeof value !== 'number' || !Number.isFinite(value)) || type === 'integer' && !Number.isSafeInteger(value) || type === 'boolean' && typeof value !== 'boolean' || type === 'null' && value !== null) throw new McpError('invalid_arguments', `MCP ${path} has the wrong type`)
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum || typeof schema.maximum === 'number' && value > schema.maximum || typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum || typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum || typeof schema.multipleOf === 'number' && (schema.multipleOf <= 0 || value / schema.multipleOf % 1 !== 0)) throw new McpError('invalid_arguments', `MCP ${path} is outside its numeric bound`)
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && [...value].length < schema.minLength || typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) throw new McpError('invalid_arguments', `MCP ${path} is outside its text bound`)
    if (typeof schema.pattern === 'string') {
      if (schema.pattern.length > 500) throw new McpError('unsupported_schema', 'MCP text pattern exceeds its validation bound')
      let expression: RegExp
      try { expression = new RegExp(schema.pattern, 'u') } catch { throw new McpError('invalid_schema', 'MCP argument text pattern is invalid') }
      if (!expression.test(value)) throw new McpError('invalid_arguments', `MCP ${path} does not match its supported text pattern`)
    }
  }
}
