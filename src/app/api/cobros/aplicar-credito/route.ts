/**
 * POST /api/cobros/aplicar-credito { idempotencyKey, customerId, credito, documento }
 * Descuenta un saldo a favor del cliente (nota de crédito sin aplicar) de una
 * factura impaga, en el motor contable propio. No mueve plata.
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { CobroError } from '@/lib/cobros-colppy/registrar'
import { motorHabilitado } from '@/lib/motor/cliente'
import { aplicarCreditoMotor } from '@/lib/motor/cobros'

export async function POST(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return forbidden
  if (!motorHabilitado()) return NextResponse.json({ error: 'Los saldos a favor se aplican acá cuando está prendida la contabilidad propia' }, { status: 409 })

  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const texto = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 120 ? v : '')
  const customerId = texto(b?.customerId)
  const pedido = { idempotencyKey: texto(b?.idempotencyKey), credito: texto(b?.credito), documento: texto(b?.documento) }
  if (!customerId || !pedido.credito || !pedido.documento) return NextResponse.json({ error: 'Faltan el cliente, el saldo a favor o la factura' }, { status: 400 })
  try {
    return NextResponse.json(await aplicarCreditoMotor(customerId, pedido, { id: session.user.id, email: session.user.email }))
  } catch (e) {
    if (e instanceof CobroError) return NextResponse.json({ error: e.message, codigo: e.codigo }, { status: e.status })
    logger.error('[Cobros] Error aplicando saldo a favor', { customerId, error: (e as Error).message })
    return NextResponse.json({ error: (e as Error).message }, { status: 500 })
  }
}
