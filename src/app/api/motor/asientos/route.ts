/**
 * Asientos manuales en el motor contable propio.
 * GET  /api/motor/asientos            → { cuentas, asientos } (plan imputable y asientos cargados)
 * POST /api/motor/asientos            → carga un asiento { idempotencyKey, fecha, descripcion, lineas }
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { MotorError, motorHabilitado, motorStage } from '@/lib/motor/cliente'
import { armarAsientoMotor, motorAsientos, motorPlanCuentas, type PedidoAsiento } from '@/lib/motor/asientos'

export const dynamic = 'force-dynamic'

const APAGADO = 'Los asientos manuales se cargan acá cuando está prendida la contabilidad propia. Hoy se siguen cargando en Colppy.'

export async function GET() {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: APAGADO, apagado: true }, { status: 409 })
  try {
    const [cuentas, asientos] = await Promise.all([motorPlanCuentas(), motorAsientos()])
    return NextResponse.json({ cuentas, asientos })
  } catch (e) {
    const status = e instanceof MotorError && e.status < 500 ? e.status : 502
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}

export async function POST(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: APAGADO, apagado: true }, { status: 409 })

  const body = (await req.json().catch(() => null)) as PedidoAsiento | null
  if (!body) return NextResponse.json({ error: 'Pedido inválido' }, { status: 400 })
  let armado
  try {
    armado = armarAsientoMotor(body, await motorPlanCuentas())
  } catch (e) {
    const status = e instanceof MotorError ? 502 : 400
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
  const actor = session.user.email || session.user.id
  const r = await motorStage(armado.operacion, actor)
  if (r.estado === 'OK') {
    logger.info(`[asientos] ${armado.operacion.id} cargado por ${actor}${r.duplicada ? ' (ya estaba)' : ''}`)
    return NextResponse.json({ id: r.id, duplicado: r.duplicada })
  }
  if (r.estado === 'RECHAZADO') return NextResponse.json({ error: r.error }, { status: 400 })
  return NextResponse.json(
    { error: `No se pudo confirmar si el asiento quedó cargado (${r.error}). Volvé a tocar "Cargar asiento": no se duplica.`, incierto: true },
    { status: 502 }
  )
}
