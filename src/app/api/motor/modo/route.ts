/**
 * GET /api/motor/modo — le dice a las pantallas si los saldos, la cuenta
 * corriente y el stock salen del motor contable propio (MOTOR_CONTABLE=1) o de
 * Colppy (default). No devuelve datos del negocio.
 */
import { auth } from '@/auth'
import { NextResponse } from 'next/server'
import { motorHabilitado } from '@/lib/motor/cliente'
import { fechaCorteMotor } from '@/lib/motor/lecturas'

export const dynamic = 'force-dynamic'

export async function GET() {
  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const motor = motorHabilitado()
  return NextResponse.json({ motor, ...(motor ? { fechaCorte: fechaCorteMotor() } : {}) })
}
