import * as utils from './utils.js'
import { AbortableAsyncIterator, parseJSON } from './utils.js'
import 'whatwg-fetch'

import type {
  ChatSession,
  ChatRequest,
  ChatResponse,
  Config,
  CopyRequest,
  CreateRequest,
  DeleteRequest,
  EmbedRequest,
  EmbedResponse,
  EmbeddingsRequest,
  EmbeddingsResponse,
  ErrorResponse,
  Fetch,
  GenerateRequest,
  GenerateResponse,
  ListResponse,
  Message,
  ProgressResponse,
  PullRequest,
  PushRequest,
  ShowRequest,
  ShowResponse,
  StatusResponse,
  SystemOneRequest,
  SystemOneResponse,
  WebSearchRequest,
  WebSearchResponse,
  WebFetchRequest,
  WebFetchResponse,
  VersionResponse,
} from './interfaces.js'
import { defaultHost } from './constant.js'

/**
 * Parses an Ollama keep_alive value into milliseconds for comparison.
 * Numbers are expressed in seconds; strings may carry a unit suffix
 * ("300ms", "1.5h", "2h45m", ...). A value of -1 keeps the model loaded
 * indefinitely and therefore compares as the largest possible duration.
 * @param keepAlive - The keep_alive value.
 * @returns The duration in milliseconds, or undefined when keepAlive is undefined.
 */
const keepAliveToMs = (keepAlive?: string | number): number | undefined => {
  if (keepAlive === undefined) {
    return undefined
  }
  if (typeof keepAlive === 'number') {
    return keepAlive === -1 ? Infinity : keepAlive * 1000
  }
  if (keepAlive.trim() === '-1') {
    return Infinity
  }
  const durationPattern = /(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(ms|s|m|h)?/g
  const unitToMs: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000
  }
  let totalMs = 0
  let matched = false
  for (const match of keepAlive.matchAll(durationPattern)) {
    const value = Number.parseFloat(match[1])
    const unit = match[2] ?? 's'
    if (Number.isNaN(value)) {
      continue
    }
    totalMs += value * unitToMs[unit]
    matched = true
  }
  return matched ? totalMs : undefined
}

/**
 * Returns whichever keep_alive value represents the longer duration, so a
 * short request can never lower the keep_alive already granted to a session.
 */
const maxKeepAlive = (
  current: string | number | undefined,
  candidate: string | number | undefined
): string | number | undefined => {
  if (candidate === undefined) {
    return current
  }
  if (current === undefined) {
    return candidate
  }
  const currentMs = keepAliveToMs(current)
  const candidateMs = keepAliveToMs(candidate)
  if (currentMs === undefined) {
    return candidate
  }
  if (candidateMs === undefined) {
    return current
  }
  return candidateMs > currentMs ? candidate : current
}

export class Ollama {
  protected readonly config: Config
  protected readonly fetch: Fetch
  protected readonly ongoingStreamedRequests: AbortableAsyncIterator<object>[] = []
  // Client-side conversation state, keyed by ChatRequest.session_id.
  protected readonly chatSessions: Map<string, ChatSession> = new Map()

  constructor(config?: Partial<Config>) {
    this.config = {
      host: '',
      headers: config?.headers
    }

    if (!config?.proxy) {
      this.config.host = utils.formatHost(config?.host ?? defaultHost)
    }

    this.fetch = config?.fetch ?? fetch
  }

  // Abort ongoing streamed requests. When sessionId is provided only the
  // requests belonging to that session are aborted; otherwise every ongoing
  // streamed request is aborted.
  public abort(sessionId?: string) {
    const remaining: AbortableAsyncIterator<object>[] = []
    for (const request of this.ongoingStreamedRequests) {
      if (sessionId === undefined || request.sessionId === sessionId) {
        request.abort()
      } else {
        remaining.push(request)
      }
    }
    this.ongoingStreamedRequests.length = 0
    this.ongoingStreamedRequests.push(...remaining)
  }

  /**
   * Returns the tracked state of a chat session, or undefined when the
   * session_id has not been used.
   * @param sessionId - The session identifier passed to chat().
   * @returns The session history and keep_alive ceiling.
   */
  public getSession(sessionId: string): ChatSession | undefined {
    return this.chatSessions.get(sessionId)
  }

  /**
   * Processes a request to the Ollama server. If the request is streamable, it will return a
   * AbortableAsyncIterator that yields the response messages. Otherwise, it will return the response
   * object.
   * @param endpoint {string} - The endpoint to send the request to.
   * @param request {object} - The request object to send to the endpoint.
   * @protected {T | AbortableAsyncIterator<T>} - The response object or a AbortableAsyncIterator that yields
   * response messages.
   * @throws {Error} - If the response body is missing or if the response is an error.
   * @returns {Promise<T | AbortableAsyncIterator<T>>} - The response object or a AbortableAsyncIterator that yields the streamed response.
   */
  protected async processStreamableRequest<T extends object>(
    endpoint: string,
    request: { stream?: boolean } & Record<string, any>,
    streamOptions?: {
      sessionId?: string
      onMessage?: (message: T) => void
      onAbort?: () => void
      onComplete?: () => void
    }
  ): Promise<T | AbortableAsyncIterator<T>> {
    request.stream = request.stream ?? false
    // session_id is a client-only concept; the Ollama API must not receive it.
    delete request.session_id
    const host = `${this.config.host}/api/${endpoint}`
    if (request.stream) {
      const abortController = new AbortController()
      const response = await utils.post(this.fetch, host, request, {
        signal: abortController.signal,
        headers: this.config.headers
      })

      if (!response.body) {
        throw new Error('Missing body')
      }

      const itr = parseJSON<T | ErrorResponse>(response.body)
      const abortableAsyncIterator = new AbortableAsyncIterator(
        abortController,
        itr,
        () => {
          const tracked = abortableAsyncIterator as unknown as AbortableAsyncIterator<object>
          const i = this.ongoingStreamedRequests.indexOf(tracked)
          if (i > -1) {
            this.ongoingStreamedRequests.splice(i, 1)
          }
        },
        streamOptions
      )
      this.ongoingStreamedRequests.push(abortableAsyncIterator as unknown as AbortableAsyncIterator<object>)
      return abortableAsyncIterator
    }
    const response = await utils.post(this.fetch, host, request, {
      headers: this.config.headers
    })
    return await response.json()
  }

/**
 * Encodes an image to base64 if it is a Uint8Array.
 * @param image {Uint8Array | string} - The image to encode.
 * @returns {Promise<string>} - The base64 encoded image.
 */
async encodeImage(image: Uint8Array | string): Promise<string> {
  if (typeof image !== 'string') {
    // image is Uint8Array, convert it to base64
    const uint8Array = new Uint8Array(image);
    let byteString = '';
    const len = uint8Array.byteLength;
    for (let i = 0; i < len; i++) {
      byteString += String.fromCharCode(uint8Array[i]);
    }
    return btoa(byteString);
  }
  // the string may be base64 encoded
  return image;
}

  generate(
    request: GenerateRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<GenerateResponse>>
  generate(request: GenerateRequest & { stream?: false }): Promise<GenerateResponse>
  /**
   * Generates a response from a text prompt.
   * @param request {GenerateRequest} - The request object.
   * @returns {Promise<GenerateResponse | AbortableAsyncIterator<GenerateResponse>>} - The response object or
   * an AbortableAsyncIterator that yields response messages.
   */
  async generate(
    request: GenerateRequest,
  ): Promise<GenerateResponse | AbortableAsyncIterator<GenerateResponse>> {
    if (request.images) {
      request.images = await Promise.all(request.images.map(this.encodeImage.bind(this)))
    }
    return this.processStreamableRequest<GenerateResponse>('generate', request)
  }

  chat(
    request: ChatRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<ChatResponse>>
  chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse>
  /**
   * Chats with the model. The request object can contain messages with images that are either
   * Uint8Arrays or base64 encoded strings. The images will be base64 encoded before sending the
   * request.
   * @param request {ChatRequest} - The request object.
   * @returns {Promise<ChatResponse | AbortableAsyncIterator<ChatResponse>>} - The response object or an
   * AbortableAsyncIterator that yields response messages.
   */
  async chat(
    request: ChatRequest,
  ): Promise<ChatResponse | AbortableAsyncIterator<ChatResponse>> {
    if (request.messages) {
      for (const message of request.messages) {
        if (message.images) {
          message.images = await Promise.all(
            message.images.map(this.encodeImage.bind(this)),
          )
        }
      }
    }
    const sessionId = request.session_id
    if (sessionId === undefined) {
      return this.processStreamableRequest<ChatResponse>('chat', request)
    }

    const session = this.chatSessions.get(sessionId) ?? { messages: [] }

    // Record the new user turns first so they survive an aborted reply.
    if (request.messages) {
      session.messages.push(...request.messages)
    }

    // Keep the longest keep_alive seen in the session; a short request must
    // never shorten the model's lifetime already granted to this session.
    session.keep_alive = maxKeepAlive(session.keep_alive, request.keep_alive)
    this.chatSessions.set(sessionId, session)

    // Replay only complete history. Messages flagged incomplete are kept for
    // display but are not sent back to the model.
    const outgoingMessages = session.messages.filter(
      (message) => message.incomplete !== true
    )
    const outgoingRequest: ChatRequest = {
      ...request,
      messages: outgoingMessages,
      keep_alive: session.keep_alive
    }

    if (!request.stream) {
      const response = await this.processStreamableRequest<ChatResponse>(
        'chat',
        outgoingRequest as Record<string, any>
      )
      if (response instanceof AbortableAsyncIterator) {
        return response
      }
      session.messages.push(response.message)
      return response
    }

    const assistantMessage: Message = { role: 'assistant', content: '' }
    let receivedChunk = false

    const mergeToolCalls = (target: Message, incoming: Message): void => {
      if (!incoming.tool_calls) {
        return
      }
      target.tool_calls = target.tool_calls ?? []
      for (const toolCall of incoming.tool_calls) {
        const existing = target.tool_calls.find(
          (entry) =>
            entry.function.name === toolCall.function.name &&
            Boolean(toolCall.function.arguments)
        )
        if (existing) {
          existing.function.arguments = {
            ...existing.function.arguments,
            ...toolCall.function.arguments
          }
        } else {
          target.tool_calls.push(toolCall)
        }
      }
    }

    return this.processStreamableRequest<ChatResponse>(
      'chat',
      outgoingRequest as Record<string, any>,
      {
        sessionId,
        onMessage: (chunk: ChatResponse) => {
          receivedChunk = true
          const incoming = chunk.message
          assistantMessage.content += incoming.content ?? ''
          if (incoming.thinking) {
            assistantMessage.thinking =
              (assistantMessage.thinking ?? '') + incoming.thinking
          }
          mergeToolCalls(assistantMessage, incoming)
        },
        onAbort: () => {
          // Leave the partial reply visible in history, but mark it so the
          // next turn does not treat it as a completed assistant message.
          if (!receivedChunk) {
            return
          }
          const partial: Message = { ...assistantMessage, incomplete: true }
          session.messages.push(partial)
        },
        onComplete: () => {
          session.messages.push({ ...assistantMessage })
        }
      }
    )
  }

  create(
    request: CreateRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<ProgressResponse>>
  create(request: CreateRequest & { stream?: false }): Promise<ProgressResponse>
  /**
   * Creates a new model from a stream of data.
   * @param request {CreateRequest} - The request object.
   * @returns {Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>>} - The response object or a stream of progress responses.
   */
  async create(
    request: CreateRequest
  ): Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>> {
    return this.processStreamableRequest<ProgressResponse>('create', {
      ...request
    })
  }

  pull(
    request: PullRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<ProgressResponse>>
  pull(request: PullRequest & { stream?: false }): Promise<ProgressResponse>
  /**
   * Pulls a model from the Ollama registry. The request object can contain a stream flag to indicate if the
   * response should be streamed.
   * @param request {PullRequest} - The request object.
   * @returns {Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>>} - The response object or
   * an AbortableAsyncIterator that yields response messages.
   */
  async pull(
    request: PullRequest,
  ): Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>> {
    return this.processStreamableRequest<ProgressResponse>('pull', {
      name: request.model,
      stream: request.stream,
      insecure: request.insecure,
    })
  }

  push(
    request: PushRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<ProgressResponse>>
  push(request: PushRequest & { stream?: false }): Promise<ProgressResponse>
  /**
   * Pushes a model to the Ollama registry. The request object can contain a stream flag to indicate if the
   * response should be streamed.
   * @param request {PushRequest} - The request object.
   * @returns {Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>>} - The response object or
   * an AbortableAsyncIterator that yields response messages.
   */
  async push(
    request: PushRequest,
  ): Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>> {
    return this.processStreamableRequest<ProgressResponse>('push', {
      name: request.model,
      stream: request.stream,
      insecure: request.insecure,
    })
  }

  /**
   * Deletes a model from the server. The request object should contain the name of the model to
   * delete.
   * @param request {DeleteRequest} - The request object.
   * @returns {Promise<StatusResponse>} - The response object.
   */
  async delete(request: DeleteRequest): Promise<StatusResponse> {
    await utils.del(
      this.fetch,
      `${this.config.host}/api/delete`,
      { name: request.model },
      { headers: this.config.headers }
    )
    return { status: 'success' }
  }

  /**
   * Copies a model from one name to another. The request object should contain the name of the
   * model to copy and the new name.
   * @param request {CopyRequest} - The request object.
   * @returns {Promise<StatusResponse>} - The response object.
   */
  async copy(request: CopyRequest): Promise<StatusResponse> {
    await utils.post(this.fetch, `${this.config.host}/api/copy`, { ...request }, {
      headers: this.config.headers
    })
    return { status: 'success' }
  }

  /**
   * Lists the models on the server.
   * @returns {Promise<ListResponse>} - The response object.
   * @throws {Error} - If the response body is missing.
   */
  async list(): Promise<ListResponse> {
    const response = await utils.get(this.fetch, `${this.config.host}/api/tags`, {
      headers: this.config.headers
    })
    return (await response.json()) as ListResponse
  }

  /**
   * Shows the metadata of a model. The request object should contain the name of the model.
   * @param request {ShowRequest} - The request object.
   * @returns {Promise<ShowResponse>} - The response object.
   */
  async show(request: ShowRequest): Promise<ShowResponse> {
    const response = await utils.post(this.fetch, `${this.config.host}/api/show`, {
      ...request,
    }, {
      headers: this.config.headers
    })
    return (await response.json()) as ShowResponse
  }

  /**
   * Embeds text input into vectors.
   * @param request {EmbedRequest} - The request object.
   * @returns {Promise<EmbedResponse>} - The response object.
   */
    async embed(request: EmbedRequest): Promise<EmbedResponse> {
      const response = await utils.post(this.fetch, `${this.config.host}/api/embed`, {
        ...request,
      }, {
        headers: this.config.headers
      })
      return (await response.json()) as EmbedResponse
    }

  /**
   * Score choice, noul, and score questions. Images, shared by all questions, are base64 encoded
   * before sending; only models that accept images (such as Clef) support them. Returns JSON
   * without streaming.
   */
  async systemone(request: SystemOneRequest): Promise<SystemOneResponse> {
    const images = request.images?.length
      ? await Promise.all(request.images.map(this.encodeImage.bind(this)))
      : undefined
    const response = await utils.post(this.fetch, `${this.config.host}/v1/systemone`, {
      ...request,
      images,
    }, {
      headers: this.config.headers
    })
    return (await response.json()) as SystemOneResponse
  }

  /**
   * Embeds a text prompt into a vector.
   * @param request {EmbeddingsRequest} - The request object.
   * @returns {Promise<EmbeddingsResponse>} - The response object.
   */
  async embeddings(request: EmbeddingsRequest): Promise<EmbeddingsResponse> {
    const response = await utils.post(this.fetch, `${this.config.host}/api/embeddings`, {
      ...request,
    }, {
      headers: this.config.headers
    })
    return (await response.json()) as EmbeddingsResponse
  }

  /**
   * Lists the running models on the server
   * @returns {Promise<ListResponse>} - The response object.
   * @throws {Error} - If the response body is missing.
   */
  async ps(): Promise<ListResponse> {
    const response = await utils.get(this.fetch, `${this.config.host}/api/ps`, {
      headers: this.config.headers
    })
    return (await response.json()) as ListResponse
  }

  /**
   * Returns the Ollama server version.
   * @returns {Promise<VersionResponse>} - The server version object.
   */
  async version(): Promise<VersionResponse> {
    const response = await utils.get(this.fetch, `${this.config.host}/api/version`, {
      headers: this.config.headers,
    })
    return (await response.json()) as VersionResponse
  }

  /**
   * Performs web search using the Ollama web search API
   * @param request {WebSearchRequest} - The search request containing query and options
   * @returns {Promise<WebSearchResponse>} - The search results
   * @throws {Error} - If the request is invalid or the server returns an error
   */
  async webSearch(request: WebSearchRequest): Promise<WebSearchResponse> {
    if (!request.query || request.query.length === 0) {
      throw new Error('Query is required')
    }
    const response = await utils.post(this.fetch, `https://ollama.com/api/web_search`, { ...request }, {
      headers: this.config.headers
    })
    return (await response.json()) as WebSearchResponse
  }

  /**
   * Fetches a single page using the Ollama web fetch API
   * @param request {WebFetchRequest} - The fetch request containing a URL
   * @returns {Promise<WebFetchResponse>} - The fetch result
   * @throws {Error} - If the request is invalid or the server returns an error
   */
  async webFetch(request: WebFetchRequest): Promise<WebFetchResponse> {
    if (!request.url || request.url.length === 0) {
      throw new Error('URL is required')
    }
    const response = await utils.post(this.fetch, `https://ollama.com/api/web_fetch`, { ...request }, { headers: this.config.headers })
    return (await response.json()) as WebFetchResponse
  }
}

export default new Ollama()

// export all types from the main entry point so that packages importing types dont need to specify paths
export * from './interfaces.js'

export type { AbortableAsyncIterator }
