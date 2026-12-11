// RFC 8414: dónde autorizar, canjear tokens y registrar clientes.
import { authorizationServerMetadata, mcpEnabled } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

export function GET() {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })
  return Response.json(authorizationServerMetadata(), { headers: { 'Cache-Control': 'no-store' } })
}
