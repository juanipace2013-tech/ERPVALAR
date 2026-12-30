/**
 * GET /api/tesoreria/cartera → cheques de terceros (en cartera, endosados,
 * depositados) y los bancos donde se pueden depositar. Sale del motor contable.
 * Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { motorHabilitado } from '@/lib/motor/cliente'
import { carteraMotor } from '@/lib/motor/cheques'

export async function GET() {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: 'La cartera de cheques se ve acá cuando está prendida la contabilidad propia' }, { status: 409 })
  try {
    return NextResponse.json(await carteraMotor())
  } catch (e) {
    logger.error('[Cheques] Error leyendo la cartera', { error: (e as Error).message })
    return NextResponse.json({ error: (e as Error).message }, { status: 502 })
  }
}
