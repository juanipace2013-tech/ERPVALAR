/**
 * Régimen de retención de Ganancias del proveedor en el motor contable propio.
 * GET → { regimen, regimenes }   PUT { regimen } → lo cambia ('' = no retener).
 * Solo con MOTOR_CONTABLE=1. Roles: ADMIN, GERENTE, CONTADOR.
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireRole, ROLES } from '@/lib/authz'
import { logger } from '@/lib/logger'
import { idTerceroMotor, MotorError, motorFicha, motorHabilitado, motorPost } from '@/lib/motor/cliente'
import { asegurarProveedorMotor } from '@/lib/motor/terceros'
import { fichaConRegimen } from '@/lib/motor/retenciones-apertura'
import { motorRegimenesGanancias } from '@/lib/motor/regimen-ganancias'

export const dynamic = 'force-dynamic'

async function contexto(id: string) {
  const session = await auth()
  if (!session?.user?.id) return { error: NextResponse.json({ error: 'No autorizado' }, { status: 401 }) }
  const forbidden = requireRole(session, ROLES.FINANZAS)
  if (forbidden) return { error: forbidden }
  if (!motorHabilitado()) return { error: NextResponse.json({ error: 'La contabilidad propia está apagada', apagado: true }, { status: 409 }) }
  const proveedor = await prisma.supplier.findUnique({ where: { id }, select: { id: true, name: true, legalName: true, taxId: true } })
  if (!proveedor) return { error: NextResponse.json({ error: 'Proveedor inexistente' }, { status: 404 }) }
  if ((proveedor.taxId || '').replace(/\D/g, '').length !== 11) {
    return { error: NextResponse.json({ error: 'El proveedor no tiene CUIT cargado: sin CUIT no se le puede retener.', sinCuit: true }, { status: 422 }) }
  }
  return { session, proveedor }
}

const fallo = (e: unknown) => NextResponse.json({ error: (e as Error).message }, { status: e instanceof MotorError && e.status < 500 ? 400 : 502 })

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const c = await contexto((await params).id)
  if (c.error) return c.error
  try {
    const [regimenes, ficha] = await Promise.all([motorRegimenesGanancias(), motorFicha(idTerceroMotor('PROVEEDOR', c.proveedor.taxId!))])
    return NextResponse.json({ regimen: (ficha?.defaults?.retention_regime ?? '').trim(), regimenes })
  } catch (e) {
    return fallo(e)
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const c = await contexto((await params).id)
  if (c.error) return c.error
  const body = (await req.json().catch(() => null)) as { regimen?: unknown } | null
  if (typeof body?.regimen !== 'string') return NextResponse.json({ error: 'Falta el régimen' }, { status: 400 })
  const regimen = body.regimen.trim()
  const actor = c.session.user.email || c.session.user.id
  try {
    if (regimen && !(await motorRegimenesGanancias()).some((r) => r.code === regimen)) {
      return NextResponse.json({ error: `El régimen ${regimen} no existe en la contabilidad` }, { status: 400 })
    }
    // Un proveedor nuevo todavía no tiene ficha en el motor: se crea acá
    const party = await asegurarProveedorMotor(c.proveedor, actor)
    const ficha = await motorFicha(party)
    // Se manda la ficha entera: el motor pisa todos los valores por defecto juntos
    const cambio = fichaConRegimen(party, ficha?.defaults ?? null, regimen)
    if (cambio) {
      await motorPost('/api/party-defaults', cambio, actor)
      logger.info(`[proveedores] régimen de Ganancias de ${party}: "${ficha?.defaults?.retention_regime ?? ''}" → "${regimen}" por ${actor}`)
    }
    return NextResponse.json({ regimen, cambiado: !!cambio })
  } catch (e) {
    return fallo(e)
  }
}
