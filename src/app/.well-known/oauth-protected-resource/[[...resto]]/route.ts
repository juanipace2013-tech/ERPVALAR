// RFC 9728. Los clientes MCP la piden con o sin el path del recurso (/api/mcp) como sufijo.
import { mcpEnabled, protectedResourceMetadata } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

export function GET() {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })
  return Response.json(protectedResourceMetadata(), { headers: { 'Cache-Control': 'no-store' } })
}
