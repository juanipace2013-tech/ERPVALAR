/**
 * GET /api/motor/bimonetario?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
 * La contabilidad propia en pesos y en dólares (al tipo de cambio de la fecha de
 * cada asiento). Solo lectura, para control interno.
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { prisma } from '@/lib/prisma'
import { MotorError, motorGet, motorHabilitado } from '@/lib/motor/cliente'
import { armarBimonetario, cotizacionesPorFecha, type LibroDiarioMotor } from '@/lib/motor/bimonetario'

export const dynamic = 'force-dynamic'

const FECHA = /^\d{4}-\d{2}-\d{2}$/

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) {
    return NextResponse.json({ error: 'La contabilidad en dólares se ve acá cuando está prendida la contabilidad propia.', apagado: true }, { status: 409 })
  }
  const desde = req.nextUrl.searchParams.get('desde') || ''
  const hasta = req.nextUrl.searchParams.get('hasta') || ''
  if (!FECHA.test(desde) || !FECHA.test(hasta) || desde > hasta) return NextResponse.json({ error: 'Revisá las fechas: desde y hasta' }, { status: 400 })
  try {
    const [libro, tcs] = await Promise.all([
      motorGet<LibroDiarioMotor>(`/api/ledger-daily?to=${hasta}`),
      prisma.exchangeRate.findMany({ where: { fromCurrency: 'USD', toCurrency: 'ARS' }, select: { validFrom: true, rate: true, source: true } }),
    ])
    return NextResponse.json(armarBimonetario(libro, cotizacionesPorFecha(tcs), desde, hasta))
  } catch (e) {
    const status = e instanceof MotorError ? (e.status < 500 ? e.status : 502) : 500
    return NextResponse.json({ error: (e as Error).message }, { status })
  }
}
