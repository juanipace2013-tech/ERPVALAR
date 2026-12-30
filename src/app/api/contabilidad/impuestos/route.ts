/**
 * GET /api/contabilidad/impuestos?periodo=AAAA-MM
 * Resumen de impuestos del mes (IVA, percepciones y retenciones de IIBB por
 * jurisdicción) y la lista de archivos para la contadora. Sale del motor contable.
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { MotorError, motorHabilitado } from '@/lib/motor/cliente'
import { PERIODO, resumenImpuestos } from '@/lib/motor/impuestos'
import { impuestosDelMes } from '@/lib/motor/impuestos-datos'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) {
    return NextResponse.json({ error: 'Los impuestos del mes se bajan acá cuando está prendida la contabilidad propia. Hasta entonces salen de Colppy.', apagado: true }, { status: 409 })
  }
  const periodo = req.nextUrl.searchParams.get('periodo') || ''
  if (!PERIODO.test(periodo)) return NextResponse.json({ error: 'Elegí el mes' }, { status: 400 })
  try {
    return NextResponse.json(resumenImpuestos(await impuestosDelMes(periodo)))
  } catch (e) {
    const status = e instanceof MotorError ? (e.status < 500 ? e.status : 502) : 500
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}
