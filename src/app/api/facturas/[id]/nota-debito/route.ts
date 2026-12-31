/**
 * POST /api/facturas/[id]/nota-debito — emite una nota de débito (ARCA) sobre
 * una factura emitida por el ERP y la registra en la contabilidad propia.
 *   body: { concepto: 'DIFERENCIA_CAMBIO' | 'OTRO', neto: number, moneda?: 'FACTURA' | 'PESOS',
 *           motivo?: string, fechaEmision?: 'YYYY-MM-DD' }
 * Con el registro en Colppy prendido responde 409 (las ND se hacen en Colppy).
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import { emitirNotaDebito, NotaDebitoError } from '@/lib/facturacion/nota-debito-arca'
import type { ConceptoNotaDebito, MonedaNotaDebito } from '@/lib/facturacion/nota-debito'
import { logAudit } from '@/lib/audit'
import { logger } from '@/lib/logger'

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const role = (session.user as { role?: string }).role
  if (role && !['ADMIN', 'GERENTE', 'CONTADOR'].includes(role)) {
    return NextResponse.json({ error: 'Sin permisos para emitir notas de débito' }, { status: 403 })
  }
  const { id } = await params
  let body: { concepto?: unknown; neto?: unknown; moneda?: unknown; motivo?: unknown; fechaEmision?: unknown } = {}
  try {
    const parsed = await request.json()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
  } catch {
    /* sin body */
  }

  // Nada ambiguo llega a emitir un comprobante fiscal
  if (body.concepto !== 'DIFERENCIA_CAMBIO' && body.concepto !== 'OTRO') {
    return NextResponse.json({ error: 'Indicá el concepto de la nota de débito (DIFERENCIA_CAMBIO u OTRO)' }, { status: 400 })
  }
  if (typeof body.neto !== 'number' || !Number.isFinite(body.neto) || !(body.neto > 0)) {
    return NextResponse.json({ error: 'El neto de la nota de débito no es un número válido' }, { status: 400 })
  }
  if (body.moneda !== undefined && body.moneda !== 'FACTURA' && body.moneda !== 'PESOS') {
    return NextResponse.json({ error: 'moneda tiene que ser FACTURA o PESOS' }, { status: 400 })
  }
  if (body.fechaEmision !== undefined && typeof body.fechaEmision !== 'string') {
    return NextResponse.json({ error: 'fechaEmision tiene que ser una fecha AAAA-MM-DD' }, { status: 400 })
  }

  try {
    const r = await emitirNotaDebito(id, {
      userId: session.user.id,
      concepto: body.concepto as ConceptoNotaDebito,
      neto: body.neto,
      moneda: body.moneda as MonedaNotaDebito | undefined,
      motivo: typeof body.motivo === 'string' ? body.motivo : undefined,
      fechaEmision: body.fechaEmision as string | undefined,
    })
    logAudit({
      userId: session.user.id,
      userName: session.user.name || '',
      userEmail: session.user.email || '',
      action: 'CREATE',
      entity: 'INVOICE',
      entityId: r.invoiceId,
      entityRef: r.numero,
      description: `Nota de débito ${r.numero} (CAE ${r.cae}) por ${r.moneda} ${r.total} sobre factura ${id} — ${body.concepto}${typeof body.motivo === 'string' && body.motivo ? ` — ${body.motivo}` : ''}`,
    })
    return NextResponse.json({ ...r, pdfUrl: `/api/facturas/${r.invoiceId}/pdf`, message: `Nota de débito ${r.numero} emitida (CAE ${r.cae})` })
  } catch (e) {
    if (e instanceof NotaDebitoError) {
      return NextResponse.json({ error: e.message, ...(e.codigo ? { codigo: e.codigo } : {}) }, { status: e.status })
    }
    logger.error('[ND] Error emitiendo nota de débito:', e)
    return NextResponse.json({ error: (e as Error).message || 'Error al emitir la nota de débito' }, { status: 500 })
  }
}
