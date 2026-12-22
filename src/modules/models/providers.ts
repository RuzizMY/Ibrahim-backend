import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import type { ProviderKind } from './schemas.js'

/**
 * §16.2 provider catalog: what the UI needs to render a source picker without
 * hardcoding provider knowledge in the frontend — auth requirement, default
 * endpoint, whether the endpoint is BYO (ollama / vLLM / any OpenAI-compatible
 * gateway), and whether the endpoint can enumerate its own models.
 *
 * Defaults are read from `config` at call time so a test (or an air-gapped
 * install) that repoints *_API_BASE sees the redirected endpoint.
 */

export type AuthRequirement = 'required' | 'optional' | 'none'

/** Wire format the driver speaks — the UI groups by it, nothing branches on it. */
export type ProviderApi =
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'gemini'
  | 'cohere'
  | 'hf'
  | 'replicate'
  | 'bedrock'
  | 'vertex'
  | 'azure_openai'

export interface ProviderMeta {
  kind: ProviderKind
  label: string
  api: ProviderApi
  auth: AuthRequirement
  /** '' when there is no sensible default and the model must carry `baseUrl` */
  defaultBaseUrl: string
  baseUrlRequired: boolean
  /** false for providers whose endpoint is fixed by the platform config */
  baseUrlEditable: boolean
  /** runs on infrastructure the customer owns — no vendor key, no egress */
  selfHosted: boolean
  /** the endpoint can enumerate model ids (drives the "Fetch models" picker) */
  canListModels: boolean
  /** PLAN_9 N0 — multi-turn `chat()` exists for this wire format (assistant model picker gate) */
  supportsChat: boolean
  /** native function/tool calling; false means the assistant falls back to prompted JSON */
  supportsTools: boolean
  /** token streaming over the chat path */
  supportsStreaming: boolean
  /** the endpoint serves an embeddings route (driver lands in N4) */
  supportsEmbeddings: boolean
  modelIdPlaceholder: string
  docsUrl: string
  note?: string
}

/**
 * PLAN_9 N0 (G2): what an endpoint can do beyond one-shot predict. Kept beside the
 * catalog rather than on every entry so a provider that gains a chat driver flips
 * one line here and the UI follows. Absent → no chat, and the picker says so.
 */
const CAPABILITIES: Partial<Record<ProviderKind, Omit<ChatCapabilities, 'supportsChat'>>> = {
  openai: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: true },
  openai_compatible: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: true },
  ollama: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: true },
  anthropic: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: false },
  gemini: { supportsTools: false, supportsStreaming: true, supportsEmbeddings: true },
  groq: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: false },
  together: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: true },
  openrouter: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: false },
  deepseek: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: false },
  mistral: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: true },
  xai: { supportsTools: true, supportsStreaming: true, supportsEmbeddings: false },
}

interface ChatCapabilities {
  supportsChat: boolean
  supportsTools: boolean
  supportsStreaming: boolean
  supportsEmbeddings: boolean
}

const NO_CHAT: ChatCapabilities = {
  supportsChat: false,
  supportsTools: false,
  supportsStreaming: false,
  supportsEmbeddings: false,
}

const capabilities = (kind: ProviderKind): ChatCapabilities => {
  const entry = CAPABILITIES[kind]
  return entry ? { supportsChat: true, ...entry } : NO_CHAT
}

type CatalogEntry = Omit<ProviderMeta, 'defaultBaseUrl' | keyof ChatCapabilities> & { base: () => string }

const ENTRIES: CatalogEntry[] = [
  {
    kind: 'openai',
    label: 'OpenAI',
    api: 'openai',
    auth: 'required',
    base: () => config.OPENAI_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'gpt-4o-mini',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
  },
  {
    kind: 'anthropic',
    label: 'Anthropic',
    api: 'anthropic',
    auth: 'required',
    base: () => config.ANTHROPIC_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'claude-sonnet-5',
    docsUrl: 'https://docs.anthropic.com/en/api/messages',
  },
  {
    kind: 'ollama',
    label: 'Ollama (self-hosted)',
    api: 'ollama',
    auth: 'none',
    base: () => config.OLLAMA_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: true,
    canListModels: true,
    modelIdPlaceholder: 'llama3.1:8b',
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
    note: 'Point Base URL at the Ollama host reachable from this platform (not the browser). An API key is only needed if the host sits behind a proxy that requires one.',
  },
  {
    kind: 'openai_compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai',
    auth: 'optional',
    base: () => '',
    baseUrlRequired: true,
    baseUrlEditable: true,
    selfHosted: true,
    canListModels: true,
    modelIdPlaceholder: 'meta-llama/Llama-3.1-8B-Instruct',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
    note: 'vLLM, LM Studio, llama.cpp server, LiteLLM, TGI, or any gateway serving /v1/chat/completions. Give the root URL, not the /v1 path.',
  },
  {
    kind: 'gemini',
    label: 'Google Gemini (AI Studio)',
    api: 'gemini',
    auth: 'required',
    base: () => config.GEMINI_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'gemini-2.0-flash',
    docsUrl: 'https://ai.google.dev/api/generate-content',
  },
  {
    kind: 'groq',
    label: 'Groq',
    api: 'openai',
    auth: 'required',
    base: () => config.GROQ_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'llama-3.3-70b-versatile',
    docsUrl: 'https://console.groq.com/docs/api-reference',
  },
  {
    kind: 'together',
    label: 'Together AI',
    api: 'openai',
    auth: 'required',
    base: () => config.TOGETHER_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    docsUrl: 'https://docs.together.ai/reference/chat-completions',
  },
  {
    kind: 'openrouter',
    label: 'OpenRouter',
    api: 'openai',
    auth: 'required',
    base: () => config.OPENROUTER_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'anthropic/claude-sonnet-4.5',
    docsUrl: 'https://openrouter.ai/docs/api-reference/chat-completion',
  },
  {
    kind: 'deepseek',
    label: 'DeepSeek',
    api: 'openai',
    auth: 'required',
    base: () => config.DEEPSEEK_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'deepseek-chat',
    docsUrl: 'https://api-docs.deepseek.com',
  },
  {
    kind: 'mistral',
    label: 'Mistral AI',
    api: 'openai',
    auth: 'required',
    base: () => config.MISTRAL_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'mistral-large-latest',
    docsUrl: 'https://docs.mistral.ai/api/',
  },
  {
    kind: 'xai',
    label: 'xAI (Grok)',
    api: 'openai',
    auth: 'required',
    base: () => config.XAI_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'grok-4',
    docsUrl: 'https://docs.x.ai/api',
  },
  {
    kind: 'cohere',
    label: 'Cohere',
    api: 'cohere',
    auth: 'required',
    base: () => config.COHERE_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'command-r-plus',
    docsUrl: 'https://docs.cohere.com/reference/chat',
  },
  {
    kind: 'azure_openai',
    label: 'Azure OpenAI',
    api: 'azure_openai',
    auth: 'required',
    base: () => config.AZURE_OPENAI_API_BASE,
    baseUrlRequired: config.AZURE_OPENAI_API_BASE === '',
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: true,
    modelIdPlaceholder: 'my-gpt4o-deployment',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai/reference',
    note: 'Base URL is the resource endpoint (https://<resource>.openai.azure.com). Model ID is the deployment name, not the model name.',
  },
  {
    kind: 'hf',
    label: 'Hugging Face',
    api: 'hf',
    auth: 'required',
    base: () => config.HF_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: false,
    modelIdPlaceholder: 'org/model-name',
    docsUrl: 'https://huggingface.co/docs/api-inference',
  },
  {
    kind: 'replicate',
    label: 'Replicate',
    api: 'replicate',
    auth: 'required',
    base: () => config.REPLICATE_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: false,
    modelIdPlaceholder: '<version id>',
    docsUrl: 'https://replicate.com/docs/reference/http',
  },
  {
    kind: 'bedrock',
    label: 'AWS Bedrock',
    api: 'bedrock',
    auth: 'required',
    base: () => config.BEDROCK_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: false,
    modelIdPlaceholder: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
    docsUrl: 'https://docs.aws.amazon.com/bedrock/latest/APIReference/',
    note: 'Bearer API-key auth only in this phase; SigV4-signed credentials land with phase-5 serving.',
  },
  {
    kind: 'vertex',
    label: 'Google Vertex AI',
    api: 'vertex',
    auth: 'required',
    base: () => config.VERTEX_API_BASE,
    baseUrlRequired: false,
    baseUrlEditable: true,
    selfHosted: false,
    canListModels: false,
    modelIdPlaceholder: 'projects/p/locations/us-central1/publishers/google/models/gemini-2.0-flash',
    docsUrl: 'https://cloud.google.com/vertex-ai/docs/reference/rest',
  },
]

const BY_KIND = new Map(ENTRIES.map((e) => [e.kind, e]))

export function providerMeta(kind: ProviderKind): ProviderMeta {
  const entry = BY_KIND.get(kind)
  if (!entry) throw errors.badRequest('unknown_provider', `Unknown model provider "${kind}"`)
  const { base, ...rest } = entry
  const defaultBaseUrl = base()
  return {
    ...rest,
    ...capabilities(kind),
    defaultBaseUrl,
    baseUrlRequired: rest.baseUrlRequired || defaultBaseUrl === '',
  }
}

export const providerCatalog = (): ProviderMeta[] => ENTRIES.map((e) => providerMeta(e.kind))

/** Per-model `baseUrl` wins; otherwise the platform default. Empty → 400, never a bad fetch. */
export function resolveBaseUrl(kind: ProviderKind, baseUrl?: string | null): string {
  const chosen = (baseUrl ?? '').trim() || providerMeta(kind).defaultBaseUrl
  if (!chosen) {
    throw errors.badRequest(
      'missing_base_url',
      `Provider "${kind}" needs a baseUrl — set it on the model source or configure the platform default`,
      { provider: kind },
    )
  }
  return chosen.replace(/\/+$/, '')
}
