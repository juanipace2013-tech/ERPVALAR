import { notFound } from 'next/navigation'
import { auth } from '@/auth'
import { hasRole, ROLES } from '@/lib/authz'
import { mcpEnabled, validarPedidoAutorizacion } from '@/lib/mcp/oauth'
import { AutorizarClaude } from './autorizar'

export const dynamic = 'force-dynamic'

/**
 * Pantalla de consentimiento del conector MCP. El proxy ya exigió sesión
 * (sin sesión manda a /login y vuelve acá).
 */
export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  if (!mcpEnabled()) notFound()
  const sp = await searchParams
  const params: Record<string, string> = {}
  for (const [k, v] of Object.entries(sp)) if (typeof v === 'string') params[k] = v

  const session = await auth()
  const pedido = validarPedidoAutorizacion(params)
  const error =
    'error' in pedido
      ? pedido.error
      : !hasRole(session, ROLES.OPERATIVOS)
        ? 'Tu usuario no tiene permiso para conectar Claude al ERP.'
        : null

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-blue-50 via-white to-blue-100 px-4">
      <div className="w-full max-w-md rounded-lg border border-blue-100 bg-white p-6 shadow-xl">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/logo-valarg.png" alt="VAL ARG" className="mx-auto mb-4 h-12 object-contain" />
        {error || 'error' in pedido ? (
          <>
            <h1 className="text-center text-xl font-bold text-gray-900">No se puede conectar</h1>
            <p className="mt-3 text-center text-sm text-red-600">{error}</p>
          </>
        ) : (
          <AutorizarClaude
            params={params}
            cliente={pedido.client.name}
            destino={new URL(pedido.redirectUri).host}
            usuario={session?.user?.email ?? ''}
          />
        )}
      </div>
    </div>
  )
}
