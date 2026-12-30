/**
 * GET  /api/motor/asientos/[id] → detalle del asiento manual (renglones)
 * POST /api/motor/asientos/[id] → lo anula con un contraasiento { fecha, motivo }
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { MotorError, motorHabilitado, motorStage } from '@/lib/motor/cliente'
import { anulacionAsientoMotor, motorAsiento } from '@/lib/motor/asientos'

export const dynamic = 'force-dynamic'

async function permiso() {
  const session = await auth()
  if (!session?.user?.id) return { error: NextResponse.json({ error: 'No autorizado' }, { status: 401 }) }
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return { error: forbidden }
  if (!motorHabilitado()) return { error: NextResponse.json({ error: 'La contabilidad propia está apagada' }, { status: 409 }) }
  return { session }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const p = await permiso()
  if (p.error) return p.error
  const { id } = await params
  try {
    return NextResponse.json(await motorAsiento(id))
  } catch (e) {
    const status = e instanceof MotorError && e.status < 500 ? 404 : 502
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const p = await permiso()
  if (p.error) return p.error
  const { id } = await params
  const body = (await req.json().catch(() => null)) as { fecha?: string; motivo?: string } | null
  let operacion
  try {
    // Solo asientos manuales: si el id no es de uno, el motor contesta que no existe
    await motorAsiento(id)
    operacion = anulacionAsientoMotor(id, body?.fecha || '', body?.motivo || '')
  } catch (e) {
    const status = e instanceof MotorError && e.status >= 500 ? 502 : 400
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
  const actor = p.session.user.email || p.session.user.id
  const r = await motorStage(operacion, actor)
  if (r.estado === 'OK') {
    logger.info(`[asientos] ${id} anulado por ${actor}`)
    return NextResponse.json({ id: r.id })
  }
  return NextResponse.json({ error: r.error }, { status: r.estado === 'RECHAZADO' ? 400 : 502 })
}
