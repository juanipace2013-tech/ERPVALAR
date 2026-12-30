/**
 * POST /api/tesoreria/cartera/depositar { idempotencyKey, cuenta, fecha, cheques: [id], referencia? }
 * Deposita cheques de la cartera en un banco (Banco contra Valores a Depositar).
 * Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { motorHabilitado } from '@/lib/motor/cliente'
import { ChequesError, depositarChequesMotor } from '@/lib/motor/cheques'

export async function POST(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: 'Los cheques se depositan acá cuando está prendida la contabilidad propia' }, { status: 409 })

  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const cheques = Array.isArray(b?.cheques) ? b.cheques.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 120).slice(0, 100) : []
  const pedido = { idempotencyKey: String(b?.idempotencyKey ?? ''), cuenta: String(b?.cuenta ?? '').slice(0, 120), fecha: String(b?.fecha ?? ''), cheques, referencia: String(b?.referencia ?? '') }
  try {
    const r = await depositarChequesMotor(pedido, session.user.email || undefined)
    logger.info(`[Cheques] Depósito de ${r.cantidad} cheque(s) por ${r.total} en ${pedido.cuenta}`)
    return NextResponse.json(r)
  } catch (e) {
    if (e instanceof ChequesError) return NextResponse.json({ error: e.message }, { status: e.status })
    logger.error('[Cheques] Error depositando', { error: (e as Error).message })
    return NextResponse.json({ error: (e as Error).message }, { status: 500 })
  }
}
