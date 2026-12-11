/**
 * POST /api/mcp/oauth/token — canjea el código de autorización (con PKCE) o un
 * refresh token. Antes de emitir, verifica que el usuario siga activo.
 */
import { canjear, emitirTokens, mcpEnabled } from '@/lib/mcp/oauth'
import { usuarioHabilitado } from '@/lib/mcp/auth'

export const dynamic = 'force-dynamic'

const error = (code: string, descripcion: string, status = 400) =>
  Response.json({ error: code, error_description: descripcion }, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(req: Request) {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })

  const params: Record<string, string> = {}
  try {
    if ((req.headers.get('content-type') || '').includes('application/json')) {
      for (const [k, v] of Object.entries((await req.json()) ?? {})) if (typeof v === 'string') params[k] = v
    } else {
      for (const [k, v] of new URLSearchParams(await req.text())) params[k] = v
    }
  } catch {
    return error('invalid_request', 'Cuerpo inválido')
  }

  const r = canjear(params)
  if (!r.ok) return error(r.error, r.descripcion)
  if (!(await usuarioHabilitado(r.userId))) return error('invalid_grant', 'El usuario ya no está habilitado')

  return Response.json(emitirTokens(r.userId, r.cid), { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } })
}
