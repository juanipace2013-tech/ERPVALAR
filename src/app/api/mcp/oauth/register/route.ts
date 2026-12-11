/**
 * POST /api/mcp/oauth/register — registro dinámico de clientes (RFC 7591).
 * No guarda nada: el client_id es el registro firmado. Solo acepta los
 * callbacks de Claude y loopback (ver redirectUriPermitida).
 */
import { mcpEnabled, registrarCliente } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'invalid_client_metadata', error_description: 'JSON inválido' }, { status: 400 })
  }
  const r = registrarCliente(body)
  if ('error' in r) {
    return Response.json({ error: 'invalid_redirect_uri', error_description: r.error }, { status: 400 })
  }
  return Response.json(
    {
      client_id: r.client_id,
      client_name: r.client.name,
      redirect_uris: r.client.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } }
  )
}
