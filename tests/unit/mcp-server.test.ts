import { beforeEach, describe, expect, it, vi } from 'vitest'

const prismaMock = vi.hoisted(() => ({ user: { findUnique: vi.fn() } }))
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('@/lib/erp-consultas', () => ({
  buscarProductos: vi.fn(async (q: string) => ({ totalCoincidencias: 1, resultados: [{ sku: '2232S 06', q }] })),
  productosPorCodigo: vi.fn(async () => ({})),
  serieProductos: vi.fn(async () => []),
  buscarClientes: vi.fn(async () => []),
  verCotizaciones: vi.fn(async () => []),
  conjuntosGenebre: vi.fn(async () => null),
  stockEnVivo: vi.fn(async () => {
    throw new Error('detalle interno de prisma')
  }),
  marcasYDescuentos: vi.fn(async () => ({})),
  tipoCambio: vi.fn(async () => null),
}))

import { POST, GET } from '@/app/api/mcp/route'
import { GET as protectedResource } from '@/app/.well-known/oauth-protected-resource/[[...resto]]/route'
import { handleMcp, TOOLS } from '@/lib/mcp/server'
import { emitirTokens } from '@/lib/mcp/oauth'

const ctx = { usuario: 'tests@val-ar.com.ar' }
const rpc = (method: string, params?: unknown, id: number | undefined = 1) => ({ jsonrpc: '2.0', id, method, params })
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { result?: any; error?: { code: number } }

const post = (body: unknown, token?: string) =>
  POST(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
  )

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'secreto-de-tests'
  process.env.NEXTAUTH_URL = 'https://erp.example'
  process.env.MCP_ENABLED = '1'
  prismaMock.user.findUnique.mockReset()
  prismaMock.user.findUnique.mockResolvedValue({ id: 'u1', email: 'tests@val-ar.com.ar', role: 'ADMIN', status: 'ACTIVE' })
})

describe('protocolo MCP', () => {
  it('initialize negocia versión y anuncia tools', async () => {
    const r = (await handleMcp(rpc('initialize', { protocolVersion: '2025-06-18' }), ctx)) as Res
    expect(r.result.protocolVersion).toBe('2025-06-18')
    expect(r.result.capabilities.tools).toBeDefined()
    expect(r.result.instructions).toContain('SOLO LECTURA')
    const vieja = (await handleMcp(rpc('initialize', { protocolVersion: '1999-01-01' }), ctx)) as Res
    expect(vieja.result.protocolVersion).toBe('2025-06-18')
  })

  it('las notificaciones no se responden', async () => {
    expect(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeNull()
  })

  it('tools/list: todas de solo lectura y con schema de objeto', async () => {
    const r = (await handleMcp(rpc('tools/list'), ctx)) as Res
    expect(r.result.tools).toHaveLength(TOOLS.length)
    for (const t of r.result.tools) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true)
      expect(t.inputSchema.type, t.name).toBe('object')
    }
    const buscar = r.result.tools.find((t: { name: string }) => t.name === 'buscar_productos')
    expect(buscar.inputSchema.required).toEqual(['q'])
  })

  it('tools/call devuelve el JSON de la consulta', async () => {
    const r = (await handleMcp(rpc('tools/call', { name: 'buscar_productos', arguments: { q: 'esfera 1"' } }), ctx)) as Res
    expect(r.result.isError).toBeUndefined()
    expect(JSON.parse(r.result.content[0].text).resultados[0].sku).toBe('2232S 06')
  })

  it('argumentos inválidos y errores internos vuelven como isError sin filtrar detalle', async () => {
    const mal = (await handleMcp(rpc('tools/call', { name: 'buscar_productos', arguments: {} }), ctx)) as Res
    expect(mal.result.isError).toBe(true)
    const roto = (await handleMcp(rpc('tools/call', { name: 'stock_en_vivo', arguments: { skus: ['X'] } }), ctx)) as Res
    expect(roto.result.isError).toBe(true)
    expect(roto.result.content[0].text).not.toContain('prisma')
  })

  it('herramienta o método desconocido → error JSON-RPC', async () => {
    expect(((await handleMcp(rpc('tools/call', { name: 'borrar_todo' }), ctx)) as Res).error?.code).toBe(-32602)
    expect(((await handleMcp(rpc('resources/list'), ctx)) as Res).error?.code).toBe(-32601)
  })

  it('ninguna herramienta tiene nombre de escritura', () => {
    for (const t of TOOLS) expect(t.name).not.toMatch(/crear|editar|borrar|actualizar|eliminar|modificar/)
  })
})

describe('POST /api/mcp', () => {
  it('sin token → 401 con resource_metadata', async () => {
    const res = await post(rpc('tools/list'))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://erp.example/.well-known/oauth-protected-resource"'
    )
  })

  it('token válido → responde; notificación → 202', async () => {
    const { access_token } = emitirTokens('u1', 'cid')
    const res = await post(rpc('ping'), access_token)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, access_token)).status).toBe(202)
  })

  it('refresh token, usuario dado de baja o sin rol operativo → 401', async () => {
    const t = emitirTokens('u1', 'cid')
    expect((await post(rpc('ping'), t.refresh_token)).status).toBe(401)

    prismaMock.user.findUnique.mockResolvedValue({ id: 'u1', email: 'x', role: 'ADMIN', status: 'INACTIVE' })
    expect((await post(rpc('ping'), t.access_token)).status).toBe(401)
    prismaMock.user.findUnique.mockResolvedValue({ id: 'u1', email: 'x', role: 'CONTADOR', status: 'ACTIVE' })
    expect((await post(rpc('ping'), t.access_token)).status).toBe(401)
    prismaMock.user.findUnique.mockResolvedValue(null)
    expect((await post(rpc('ping'), t.access_token)).status).toBe(401)
  })

  it('apagado sin MCP_ENABLED=1', async () => {
    delete process.env.MCP_ENABLED
    const { access_token } = emitirTokens('u1', 'cid')
    expect((await post(rpc('ping'), access_token)).status).toBe(404)
    expect(GET().status).toBe(404)
    expect(protectedResource().status).toBe(404)
  })

  it('metadata apunta al ERP público', async () => {
    expect(await protectedResource().json()).toMatchObject({
      resource: 'https://erp.example/api/mcp',
      authorization_servers: ['https://erp.example'],
    })
  })
})
