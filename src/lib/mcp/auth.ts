import { prisma } from '@/lib/prisma'
import { ROLES, type Role } from '@/lib/authz'
import { baseUrl, bearer, verify, type TokenPayload } from './oauth'

export interface UsuarioMcp {
  id: string
  email: string
  cid: string
}

/** Usuario ACTIVO con rol operativo, o null. Se relee en cada llamada: una baja corta el conector. */
export async function usuarioHabilitado(userId: string): Promise<{ id: string; email: string } | null> {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true, status: true },
  })
  if (!u || u.status !== 'ACTIVE') return null
  if (!(ROLES.OPERATIVOS as readonly Role[]).includes(u.role as Role)) return null
  return { id: u.id, email: u.email }
}

export async function usuarioDelRequest(req: Request): Promise<UsuarioMcp | null> {
  const token = verify<TokenPayload>(bearer(req), 'access')
  if (!token) return null
  const u = await usuarioHabilitado(token.sub)
  return u && { ...u, cid: token.cid }
}

/** 401 que le indica al cliente MCP dónde descubrir el servidor de autorización. */
export function noAutorizado(): Response {
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'WWW-Authenticate': `Bearer resource_metadata="${baseUrl()}/.well-known/oauth-protected-resource"`,
    },
  })
}
