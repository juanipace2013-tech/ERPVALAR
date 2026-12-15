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

const llamar = async (body: unknown) => (await handleMcp(body, ctx)).body as Res

const post = (body: unknown, token?: string, extra: Record<string, string> = {}) =>
  POST(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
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
    const r = (await llamar(rpc('initialize', { protocolVersion: '2025-06-18' })))
    expect(r.result.protocolVersion).toBe('2025-06-18')
    expect(r.result.capabilities.tools).toBeDefined()
    expect(r.result.instructions).toContain('SOLO LECTURA')
    const vieja = (await llamar(rpc('initialize', { protocolVersion: '1999-01-01' })))
    expect(vieja.result.protocolVersion).toBe('2025-06-18')
  })

  it('las notificaciones no se responden', async () => {
    expect(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toEqual({ status: 202, body: null })
  })

  it('tools/list: todas de solo lectura y con schema de objeto', async () => {
    const r = (await llamar(rpc('tools/list')))
    expect(r.result.tools).toHaveLength(TOOLS.length)
    for (const t of r.result.tools) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true)
      expect(t.inputSchema.type, t.name).toBe('object')
    }
    const buscar = r.result.tools.find((t: { name: string }) => t.name === 'buscar_productos')
    expect(buscar.inputSchema.required).toEqual(['q'])
  })

  it('tools/call devuelve el JSON de la consulta', async () => {
    const r = (await llamar(rpc('tools/call', { name: 'buscar_productos', arguments: { q: 'esfera 1"' } })))
    expect(r.result.isError).toBeUndefined()
    expect(JSON.parse(r.result.content[0].text).resultados[0].sku).toBe('2232S 06')
  })

  it('argumentos inválidos y errores internos vuelven como isError sin filtrar detalle', async () => {
    const mal = (await llamar(rpc('tools/call', { name: 'buscar_productos', arguments: {} })))
    expect(mal.result.isError).toBe(true)
    const roto = (await llamar(rpc('tools/call', { name: 'stock_en_vivo', arguments: { skus: ['X'] } })))
    expect(roto.result.isError).toBe(true)
    expect(roto.result.content[0].text).not.toContain('prisma')
  })

  it('herramienta o método desconocido → error JSON-RPC', async () => {
    expect(((await llamar(rpc('tools/call', { name: 'borrar_todo' })))).error?.code).toBe(-32602)
    expect(((await llamar(rpc('resources/list')))).error?.code).toBe(-32601)
  })

  it('ninguna herramienta tiene nombre de escritura', () => {
    for (const t of TOOLS) expect(t.name).not.toMatch(/crear|editar|borrar|actualizar|eliminar|modificar/)
  })
})

describe('protocolo 2026-07-28 (el que usa Claude)', () => {
  const META = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const H = { 'MCP-Protocol-Version': '2026-07-28' }
  const token = () => emitirTokens('u1', 'cid').access_token

  it('server/discover describe el servidor sin saludo previo', async () => {
    const res = await post(rpc('server/discover', { _meta: META }), token(), { ...H, 'Mcp-Method': 'server/discover' })
    expect(res.status).toBe(200)
    const { result } = await res.json()
    expect(result.resultType).toBe('complete')
    expect(result.supportedVersions).toContain('2026-07-28')
    expect(result.capabilities.tools).toBeDefined()
    expect(result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('erp-valarg')
    expect(result.instructions).toContain('SOLO LECTURA')
    expect(result.ttlMs).toBeGreaterThan(0)
    expect(result.cacheScope).toBe('private')
  })

  it('tools/list y tools/call llevan resultType', async () => {
    const lista = await (await post(rpc('tools/list', { _meta: META }), token(), H)).json()
    expect(lista.result.resultType).toBe('complete')
    expect(lista.result.tools).toHaveLength(TOOLS.length)
    expect(lista.result.cacheScope).toBe('private')

    const llamada = await post(
      rpc('tools/call', { name: 'buscar_productos', arguments: { q: 'esfera' }, _meta: META }),
      token(),
      { ...H, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'buscar_productos' }
    )
    expect(llamada.status).toBe(200)
    const { result } = await llamada.json()
    expect(result.resultType).toBe('complete')
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.content[0].text).resultados[0].sku).toBe('2232S 06')
  })

  it('alcanza con el encabezado de versión aunque falte _meta', async () => {
    const r = await (await post(rpc('tools/list'), token(), H)).json()
    expect(r.result.resultType).toBe('complete')
  })

  it('método desconocido → 404 con -32601 (un cliente moderno no cae al saludo viejo)', async () => {
    const res = await post(rpc('resources/list', { _meta: META }), token(), H)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe(-32601)
  })

  it('versión no soportada → 400 con -32022 y la lista de soportadas', async () => {
    const res = await post(rpc('tools/list'), token(), { 'MCP-Protocol-Version': '2099-01-01' })
    expect(res.status).toBe(400)
    const { error } = await res.json()
    expect(error.code).toBe(-32022)
    expect(error.data.supported).toContain('2026-07-28')
    expect(error.data.requested).toBe('2099-01-01')
  })

  it('encabezados de ruteo que no coinciden con el cuerpo → 400 con -32020', async () => {
    const metodo = await post(rpc('tools/list', { _meta: META }), token(), { ...H, 'Mcp-Method': 'tools/call' })
    expect(metodo.status).toBe(400)
    expect((await metodo.json()).error.code).toBe(-32020)

    const nombre = await post(
      rpc('tools/call', { name: 'buscar_productos', arguments: { q: 'esfera' }, _meta: META }),
      token(),
      { ...H, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'ver_cotizacion' }
    )
    expect(nombre.status).toBe(400)
    expect((await nombre.json()).error.code).toBe(-32020)

    const version = await post(rpc('tools/list', { _meta: META }), token(), { 'MCP-Protocol-Version': '2025-06-18' })
    expect(version.status).toBe(400)
  })

  it('un cliente anterior sigue funcionando igual (initialize, sin resultType)', async () => {
    const res = await post(rpc('initialize', { protocolVersion: '2025-06-18' }), token(), { 'MCP-Protocol-Version': '2025-06-18' })
    expect(res.status).toBe(200)
    expect((await res.json()).result.protocolVersion).toBe('2025-06-18')
    const lista = await (await post(rpc('tools/list'), token(), { 'MCP-Protocol-Version': '2025-06-18' })).json()
    expect(lista.result.resultType).toBeUndefined()
    const desconocido = await post(rpc('resources/list'), token())
    expect(desconocido.status).toBe(200)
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
