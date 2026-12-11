import { createHash } from 'crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  canjear,
  emitirCodigo,
  emitirTokens,
  redirectUriPermitida,
  registrarCliente,
  sign,
  validarPedidoAutorizacion,
  verify,
  type PedidoAutorizacion,
  type TokenPayload,
} from '@/lib/mcp/oauth'

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'
const verifier = 'v'.repeat(64)
const challenge = createHash('sha256').update(verifier).digest('base64url')

beforeAll(() => {
  process.env.NEXTAUTH_SECRET = 'secreto-de-tests'
  delete process.env.MCP_OAUTH_SECRET
})

function pedido(): PedidoAutorizacion {
  const reg = registrarCliente({ client_name: 'Claude', redirect_uris: [CLAUDE] })
  if ('error' in reg) throw new Error(reg.error)
  const p = validarPedidoAutorizacion({
    client_id: reg.client_id,
    redirect_uri: CLAUDE,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'abc',
  })
  if ('error' in p) throw new Error(p.error)
  return p
}

describe('redirect_uri', () => {
  it('acepta los callbacks de Claude y loopback', () => {
    expect(redirectUriPermitida(CLAUDE)).toBe(true)
    expect(redirectUriPermitida('https://claude.com/api/mcp/auth_callback')).toBe(true)
    expect(redirectUriPermitida('http://localhost:6274/oauth/callback')).toBe(true)
    expect(redirectUriPermitida('http://127.0.0.1:51234/cb')).toBe(true)
  })
  it('rechaza cualquier otro destino', () => {
    for (const u of [
      'https://evil.example/cb',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'https://claude.ai/otra',
      'https://localhost/cb',
      'http://localhost@evil.example/cb',
      'http://localhost.evil.example/cb',
      'javascript:alert(1)',
      'no es url',
    ]) {
      expect(redirectUriPermitida(u), u).toBe(false)
    }
  })
  it('el registro falla si alguna redirect_uri no está permitida', () => {
    expect(registrarCliente({ redirect_uris: [CLAUDE, 'https://evil.example/cb'] })).toHaveProperty('error')
    expect(registrarCliente({})).toHaveProperty('error')
  })
})

describe('firma', () => {
  it('rechaza tokens alterados, de otro tipo, vencidos o firmados con otra clave', () => {
    const t = emitirTokens('user-1', 'cid')
    expect(verify<TokenPayload>(t.access_token, 'access')?.sub).toBe('user-1')
    // Un refresh no sirve como access ni al revés
    expect(verify(t.refresh_token, 'access')).toBeNull()
    expect(verify(t.access_token, 'refresh')).toBeNull()

    const [body, mac] = t.access_token.split('.')
    const otro = Buffer.from(JSON.stringify({ t: 'access', sub: 'admin', cid: 'cid', exp: 9999999999 })).toString('base64url')
    expect(verify(`${otro}.${mac}`, 'access')).toBeNull()
    expect(verify(`${body}.`, 'access')).toBeNull()
    expect(verify('', 'access')).toBeNull()

    expect(verify(sign({ t: 'access', sub: 'u', cid: 'c', exp: 1 }), 'access')).toBeNull()

    process.env.NEXTAUTH_SECRET = 'otra-clave'
    expect(verify(t.access_token, 'access')).toBeNull()
    process.env.NEXTAUTH_SECRET = 'secreto-de-tests'
  })
})

describe('authorize', () => {
  it('exige cliente registrado, redirect_uri registrada y PKCE S256', () => {
    const p = pedido()
    const base = {
      client_id: p.clientId,
      redirect_uri: CLAUDE,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }
    expect(validarPedidoAutorizacion(base)).not.toHaveProperty('error')
    expect(validarPedidoAutorizacion({ ...base, client_id: 'inventado' })).toHaveProperty('error')
    expect(validarPedidoAutorizacion({ ...base, redirect_uri: 'http://localhost:1/cb' })).toHaveProperty('error')
    expect(validarPedidoAutorizacion({ ...base, code_challenge_method: 'plain' })).toHaveProperty('error')
    expect(validarPedidoAutorizacion({ ...base, code_challenge: undefined })).toHaveProperty('error')
    expect(validarPedidoAutorizacion({ ...base, response_type: 'token' })).toHaveProperty('error')
  })
})

describe('canje', () => {
  const canjeBase = (p: PedidoAutorizacion, code: string) => ({
    grant_type: 'authorization_code',
    code,
    client_id: p.clientId,
    redirect_uri: CLAUDE,
    code_verifier: verifier,
  })

  it('código válido → usuario; segundo uso rechazado', () => {
    const p = pedido()
    const code = emitirCodigo(p, 'user-1')
    const r = canjear(canjeBase(p, code))
    expect(r).toMatchObject({ ok: true, userId: 'user-1' })
    expect(canjear(canjeBase(p, code))).toMatchObject({ ok: false, error: 'invalid_grant' })
  })

  it('rechaza verifier incorrecto, otro cliente, otra redirect_uri y código vencido', () => {
    const p = pedido()
    expect(canjear({ ...canjeBase(p, emitirCodigo(p, 'u')), code_verifier: 'x'.repeat(64) })).toMatchObject({ ok: false })
    expect(canjear({ ...canjeBase(p, emitirCodigo(p, 'u')), code_verifier: undefined })).toMatchObject({ ok: false })
    expect(canjear({ ...canjeBase(p, emitirCodigo(p, 'u')), redirect_uri: 'http://localhost:1/cb' })).toMatchObject({ ok: false })

    const otro = registrarCliente({ client_name: 'Otro', redirect_uris: [CLAUDE] })
    if ('error' in otro) throw new Error()
    expect(canjear({ ...canjeBase(p, emitirCodigo(p, 'u')), client_id: otro.client_id })).toMatchObject({
      ok: false,
      error: 'invalid_client',
    })

    vi.useFakeTimers()
    const code = emitirCodigo(p, 'u')
    vi.advanceTimersByTime(6 * 60 * 1000)
    expect(canjear(canjeBase(p, code))).toMatchObject({ ok: false, error: 'invalid_grant' })
    vi.useRealTimers()
  })

  it('refresh token: renueva; un access token no sirve como refresh', () => {
    const t = emitirTokens('user-1', 'cid')
    expect(canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).toMatchObject({ ok: true, userId: 'user-1' })
    expect(canjear({ grant_type: 'refresh_token', refresh_token: t.access_token })).toMatchObject({ ok: false })
    expect(canjear({ grant_type: 'password' })).toMatchObject({ ok: false, error: 'unsupported_grant_type' })
  })
})
