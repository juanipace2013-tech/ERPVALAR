/**
 * OAuth 2.1 mínimo para el conector MCP (Claude → ERP), sin tablas nuevas.
 *
 * Todo lo que se emite (client_id del registro dinámico, código de autorización,
 * access y refresh token) es un payload firmado con HMAC-SHA256: el servidor no
 * guarda nada. La identidad sale del login normal del ERP (con su 2FA), y en cada
 * llamada se relee el usuario de la base, así que dar de baja a un usuario le
 * corta el conector. Rotar NEXTAUTH_SECRET (o MCP_OAUTH_SECRET) invalida todos
 * los tokens emitidos.
 *
 * Apagado por defecto: solo responde con MCP_ENABLED=1.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'

export const ACCESS_TTL_S = 60 * 60 // 1 hora
export const REFRESH_TTL_S = 60 * 24 * 60 * 60 // 60 días
export const CODE_TTL_S = 5 * 60

export const MCP_PATH = '/api/mcp'
export const AUTHORIZE_PATH = '/oauth/authorize'
export const TOKEN_PATH = '/api/mcp/oauth/token'
export const REGISTER_PATH = '/api/mcp/oauth/register'

export function mcpEnabled(): boolean {
  return process.env.MCP_ENABLED === '1'
}

/** URL pública del ERP (detrás de nginx, req.url no sirve). */
export function baseUrl(): string {
  return (process.env.MCP_PUBLIC_URL || process.env.NEXTAUTH_URL || 'http://localhost:3000').replace(/\/+$/, '')
}

function key(): Buffer {
  const secret = process.env.MCP_OAUTH_SECRET || process.env.NEXTAUTH_SECRET
  if (!secret) throw new Error('Falta NEXTAUTH_SECRET (o MCP_OAUTH_SECRET) para firmar los tokens del conector MCP')
  // Clave derivada: un token del conector nunca sirve como cookie de sesión ni al revés.
  return createHash('sha256').update(`mcp-oauth-v1:${secret}`).digest()
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')

type Tipo = 'client' | 'code' | 'access' | 'refresh'

export interface ClientPayload {
  t: 'client'
  name: string
  redirect_uris: string[]
}
export interface CodePayload {
  t: 'code'
  sub: string
  cid: string // hash del client_id
  ru: string // redirect_uri
  cc: string // code_challenge (S256)
  jti: string
  exp: number
}
export interface TokenPayload {
  t: 'access' | 'refresh'
  sub: string
  cid: string
  exp: number
}
type Payload = ClientPayload | CodePayload | TokenPayload

export function sign(payload: Payload): string {
  const body = b64(JSON.stringify(payload))
  const mac = createHmac('sha256', key()).update(body).digest()
  return `${body}.${b64(mac)}`
}

/** Devuelve el payload si la firma es válida, el tipo coincide y no venció; si no, null. */
export function verify<T extends Payload>(token: string | null | undefined, tipo: T['t'] & Tipo): T | null {
  if (!token || token.length > 4096) return null
  const [body, mac, extra] = token.split('.')
  if (!body || !mac || extra !== undefined) return null
  const esperado = createHmac('sha256', key()).update(body).digest()
  let recibido: Buffer
  try {
    recibido = Buffer.from(mac, 'base64url')
  } catch {
    return null
  }
  if (recibido.length !== esperado.length || !timingSafeEqual(recibido, esperado)) return null
  let payload: Payload & { exp?: number }
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (payload.t !== tipo) return null
  if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) return null
  return payload as T
}

const now = () => Math.floor(Date.now() / 1000)
export const clientHash = (clientId: string) => createHash('sha256').update(clientId).digest('base64url').slice(0, 22)

// ---------- Registro dinámico de clientes ----------

/** Callbacks de Claude (web, escritorio y móvil pasan por el mismo). */
const REDIRECTS_CLAUDE = new Set(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'])

/**
 * Solo se aceptan los callbacks de Claude y loopback (clientes locales como
 * Claude Code). Cualquier otro destino podría llevarse un código de autorización.
 */
export function redirectUriPermitida(uri: string): boolean {
  if (REDIRECTS_CLAUDE.has(uri)) return true
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && !u.username
}

export function registrarCliente(body: unknown): { client_id: string; client: ClientPayload } | { error: string } {
  const b = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown }
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : []
  if (!uris.length || uris.length > 5) return { error: 'redirect_uris es obligatorio (máximo 5)' }
  const rechazada = uris.find((u) => !redirectUriPermitida(u))
  if (rechazada) return { error: `redirect_uri no permitida: ${rechazada.slice(0, 200)}` }
  const client: ClientPayload = {
    t: 'client',
    name: typeof b.client_name === 'string' ? b.client_name.slice(0, 80) : 'Cliente MCP',
    redirect_uris: uris,
  }
  return { client_id: sign(client), client }
}

export interface PedidoAutorizacion {
  client: ClientPayload
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string | null
}

/** Valida los parámetros de /oauth/authorize. Con error NO se redirige a ningún lado. */
export function validarPedidoAutorizacion(p: Record<string, string | undefined>): PedidoAutorizacion | { error: string } {
  const client = verify<ClientPayload>(p.client_id, 'client')
  if (!client) return { error: 'client_id inválido' }
  if (!p.redirect_uri || !client.redirect_uris.includes(p.redirect_uri) || !redirectUriPermitida(p.redirect_uri)) {
    return { error: 'redirect_uri no coincide con la registrada' }
  }
  if (p.response_type !== 'code') return { error: 'response_type debe ser "code"' }
  if (p.code_challenge_method !== 'S256' || !p.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) {
    return { error: 'Hace falta PKCE con code_challenge_method=S256' }
  }
  return {
    client,
    clientId: p.client_id!,
    redirectUri: p.redirect_uri,
    codeChallenge: p.code_challenge,
    state: p.state ?? null,
  }
}

// ---------- Código de autorización y tokens ----------

export function emitirCodigo(pedido: PedidoAutorizacion, userId: string): string {
  return sign({
    t: 'code',
    sub: userId,
    cid: clientHash(pedido.clientId),
    ru: pedido.redirectUri,
    cc: pedido.codeChallenge,
    jti: randomBytes(12).toString('base64url'),
    exp: now() + CODE_TTL_S,
  })
}

/** Códigos ya canjeados (un solo uso). En memoria: alcanza porque viven 5 minutos. */
const usados = new Map<string, number>()
function marcarUsado(jti: string, exp: number): boolean {
  const t = now()
  for (const [k, e] of usados) if (e < t) usados.delete(k)
  if (usados.has(jti)) return false
  usados.set(jti, exp)
  return true
}

export function emitirTokens(userId: string, cid: string) {
  return {
    access_token: sign({ t: 'access', sub: userId, cid, exp: now() + ACCESS_TTL_S }),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: sign({ t: 'refresh', sub: userId, cid, exp: now() + REFRESH_TTL_S }),
    scope: 'erp:read',
  }
}

export type ResultadoToken = { ok: true; userId: string; cid: string } | { ok: false; error: string; descripcion: string }

/** grant_type=authorization_code | refresh_token. No consulta la base: eso lo hace la ruta. */
export function canjear(p: Record<string, string | undefined>): ResultadoToken {
  if (p.grant_type === 'authorization_code') {
    const code = verify<CodePayload>(p.code, 'code')
    if (!code) return { ok: false, error: 'invalid_grant', descripcion: 'Código inválido o vencido' }
    if (!p.client_id || clientHash(p.client_id) !== code.cid || !verify<ClientPayload>(p.client_id, 'client')) {
      return { ok: false, error: 'invalid_client', descripcion: 'client_id no coincide' }
    }
    if (p.redirect_uri !== code.ru) return { ok: false, error: 'invalid_grant', descripcion: 'redirect_uri no coincide' }
    const challenge = createHash('sha256').update(p.code_verifier ?? '').digest('base64url')
    if (!p.code_verifier || challenge !== code.cc) {
      return { ok: false, error: 'invalid_grant', descripcion: 'code_verifier incorrecto' }
    }
    if (!marcarUsado(code.jti, code.exp)) return { ok: false, error: 'invalid_grant', descripcion: 'Código ya utilizado' }
    return { ok: true, userId: code.sub, cid: code.cid }
  }
  if (p.grant_type === 'refresh_token') {
    const rt = verify<TokenPayload>(p.refresh_token, 'refresh')
    if (!rt) return { ok: false, error: 'invalid_grant', descripcion: 'refresh_token inválido o vencido' }
    if (p.client_id && clientHash(p.client_id) !== rt.cid) {
      return { ok: false, error: 'invalid_client', descripcion: 'client_id no coincide' }
    }
    return { ok: true, userId: rt.sub, cid: rt.cid }
  }
  return { ok: false, error: 'unsupported_grant_type', descripcion: 'grant_type no soportado' }
}

export function bearer(req: Request): string | null {
  const h = req.headers.get('authorization') || ''
  return h.startsWith('Bearer ') ? h.slice(7).trim() || null : null
}

// ---------- Metadata de descubrimiento ----------

export function protectedResourceMetadata() {
  const base = baseUrl()
  return {
    resource: `${base}${MCP_PATH}`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    scopes_supported: ['erp:read'],
    resource_name: 'ERP Val Arg (solo lectura)',
  }
}

export function authorizationServerMetadata() {
  const base = baseUrl()
  return {
    issuer: base,
    authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
    token_endpoint: `${base}${TOKEN_PATH}`,
    registration_endpoint: `${base}${REGISTER_PATH}`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['erp:read'],
  }
}
