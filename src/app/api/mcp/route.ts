/**
 * POST /api/mcp — servidor MCP del ERP (solo lectura) para conectar Claude.
 *
 * Público en el proxy: se autentica acá con el Bearer que emite
 * /api/mcp/oauth/token tras el login del ERP. Apagado sin MCP_ENABLED=1.
 */
import { logger } from '@/lib/logger'
import { mcpEnabled } from '@/lib/mcp/oauth'
import { noAutorizado, usuarioDelRequest } from '@/lib/mcp/auth'
import { handleMcp } from '@/lib/mcp/server'

export const dynamic = 'force-dynamic'
// stock_en_vivo consulta webs de proveedores
export const maxDuration = 60

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })

export async function POST(req: Request) {
  if (!mcpEnabled()) return json({ error: 'not_found' }, 404)
  const usuario = await usuarioDelRequest(req)
  if (!usuario) return noAutorizado()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }, 400)
  }
  const res = await handleMcp(body, { usuario: usuario.email, log: (l) => logger.info(l), headers: req.headers })
  if (res.body === null) return new Response(null, { status: res.status })
  return json(res.body, res.status)
}

// Sin estado: no hay stream SSE que abrir ni sesión que cerrar.
const noPermitido = () => {
  if (!mcpEnabled()) return json({ error: 'not_found' }, 404)
  return new Response(null, { status: 405, headers: { Allow: 'POST' } })
}
export const GET = noPermitido
export const DELETE = noPermitido
