/**
 * POST /api/mcp/oauth/approve — el usuario logueado aprueba el pedido que le
 * mostró /oauth/authorize. Devuelve la URL de vuelta a Claude con el código.
 *
 * Requiere sesión del ERP (no es ruta pública en el proxy) y mismo origen.
 */
import { auth } from '@/auth'
import { hasRole, ROLES } from '@/lib/authz'
import { baseUrl, emitirCodigo, mcpEnabled, validarPedidoAutorizacion } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })

  const session = await auth()
  if (!session?.user?.id) return Response.json({ error: 'Sesión vencida: volvé a iniciar sesión' }, { status: 401 })
  if (!hasRole(session, ROLES.OPERATIVOS)) return Response.json({ error: 'Tu usuario no puede conectar Claude' }, { status: 403 })

  const origin = req.headers.get('origin')
  if (origin && origin !== new URL(baseUrl()).origin) return Response.json({ error: 'Origen inválido' }, { status: 403 })

  let params: Record<string, string | undefined>
  try {
    params = await req.json()
  } catch {
    return Response.json({ error: 'Pedido inválido' }, { status: 400 })
  }
  const pedido = validarPedidoAutorizacion(params)
  if ('error' in pedido) return Response.json({ error: pedido.error }, { status: 400 })

  const destino = new URL(pedido.redirectUri)
  destino.searchParams.set('code', emitirCodigo(pedido, session.user.id))
  if (pedido.state !== null) destino.searchParams.set('state', pedido.state)
  return Response.json({ redirect: destino.toString() }, { headers: { 'Cache-Control': 'no-store' } })
}
