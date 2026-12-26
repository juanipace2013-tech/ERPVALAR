/**
 * GET /api/motor/tablero — datos del tablero de control del motor contable
 * (/contabilidad/motor). Solo ADMIN. Solo lectura.
 */
import { auth } from '@/auth'
import { NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { armarTableroMotor } from '@/lib/motor/tablero'

export const dynamic = 'force-dynamic'

export async function GET() {
  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.ADMIN)
  if (forbidden) return forbidden
  try {
    return NextResponse.json(await armarTableroMotor())
  } catch (e) {
    logger.error('[Motor] Error armando el tablero:', e)
    return NextResponse.json({ error: (e as Error).message || 'Error al armar el tablero' }, { status: 500 })
  }
}
