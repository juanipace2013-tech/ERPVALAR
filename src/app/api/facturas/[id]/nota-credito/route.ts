/**
 * GET  /api/facturas/[id]/nota-credito — líneas de la factura con lo disponible
 *      para devolver (NC por unidades) y el contexto para la vista previa.
 * POST /api/facturas/[id]/nota-credito — emite una nota de crédito (ARCA) sobre
 * una factura emitida por el ERP y la registra en Colppy.
 *   body: { modo: 'UNIDADES', unidades: [{ index, cantidad }], pendienteEnCotizacion?: boolean, motivo? }
 *         (devolución; pendienteEnCotizacion = las unidades vuelven a pendiente de facturar, default no)
 *      o  { modo: 'IMPORTE', netoParcial, motivo? }                      (ajuste)
 *      o  { modo: 'TOTAL', motivo?, fceRechazada? }                      (anula la factura;
 *         fceRechazada = FCE MiPyME rechazada por el comprador: NC con anulación 'S')
 *   En los tres: fechaEmision? 'YYYY-MM-DD' (default hoy; hasta 5 días atrás, no anterior a la factura).
 *   modo es obligatorio: un comprobante fiscal no se emite deduciendo la intención.
 *   Comprobantes de exportación (E, tipos 19/20/21): 422, no admiten NC A/B
 *   (guard explícito en nota-credito-arca.ts, assertNoEsExportacion).
 */
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'
import {
  emitirNotaCredito,
  NotaCreditoError,
  obtenerLineasNcUnidades,
  type ModoNotaCredito,
} from '@/lib/facturacion/nota-credito-arca'
import { logAudit } from '@/lib/audit'
import { logger } from '@/lib/logger'

const MODOS: ModoNotaCredito[] = ['TOTAL', 'IMPORTE', 'UNIDADES']

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const { id } = await params
  try {
    const r = await obtenerLineasNcUnidades(id)
    if (!r) return NextResponse.json({ error: 'La factura no tiene el detalle de líneas para devolver por unidades' }, { status: 404 })
    return NextResponse.json(r)
  } catch (e) {
    // p. ej. comprobante de exportación (E): no admite NC A/B
    if (e instanceof NotaCreditoError) return NextResponse.json({ error: e.message }, { status: e.status })
    logger.error('[NC] Error cargando las líneas para NC por unidades', { invoiceId: id, error: (e as Error).message })
    return NextResponse.json({ error: 'No se pudieron cargar las líneas de la factura' }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const role = (session.user as { role?: string }).role
  if (role && !['ADMIN', 'GERENTE', 'CONTADOR'].includes(role)) {
    return NextResponse.json({ error: 'Sin permisos para emitir notas de crédito' }, { status: 403 })
  }
  const { id } = await params
  let body: { modo?: string; motivo?: string; netoParcial?: unknown; unidades?: unknown; pendienteEnCotizacion?: unknown; fceRechazada?: unknown; fechaEmision?: unknown } = {}
  try {
    const parsed = await request.json()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
  } catch {
    /* sin body */
  }

  // Validación del pedido: nada ambiguo llega a emitir un comprobante fiscal
  if (!MODOS.includes(body.modo as ModoNotaCredito)) {
    return NextResponse.json({ error: `Indicá el tipo de nota de crédito (UNIDADES, IMPORTE o TOTAL)` }, { status: 400 })
  }
  if (body.unidades !== undefined && !Array.isArray(body.unidades)) {
    return NextResponse.json({ error: 'unidades tiene que ser una lista de { index, cantidad }' }, { status: 400 })
  }
  const unidades = Array.isArray(body.unidades)
    ? (body.unidades as Array<{ index?: unknown; cantidad?: unknown }>).map((u) => ({
        index: typeof u?.index === 'number' ? u.index : NaN,
        cantidad: typeof u?.cantidad === 'number' ? u.cantidad : NaN,
      }))
    : undefined
  if (unidades?.some((u) => !Number.isInteger(u.index) || u.index < 0 || !Number.isFinite(u.cantidad) || u.cantidad < 0)) {
    return NextResponse.json({ error: 'Línea o cantidad inválida en la devolución' }, { status: 400 })
  }
  if (body.pendienteEnCotizacion !== undefined && typeof body.pendienteEnCotizacion !== 'boolean') {
    return NextResponse.json({ error: 'pendienteEnCotizacion tiene que ser true o false' }, { status: 400 })
  }
  if (body.fceRechazada !== undefined && typeof body.fceRechazada !== 'boolean') {
    return NextResponse.json({ error: 'fceRechazada tiene que ser true o false' }, { status: 400 })
  }
  if (body.fechaEmision !== undefined && typeof body.fechaEmision !== 'string') {
    return NextResponse.json({ error: 'fechaEmision tiene que ser una fecha AAAA-MM-DD' }, { status: 400 })
  }
  const netoParcial = body.netoParcial === undefined ? undefined : typeof body.netoParcial === 'number' ? body.netoParcial : NaN
  if (netoParcial !== undefined && !Number.isFinite(netoParcial)) {
    return NextResponse.json({ error: 'El neto del ajuste no es un número válido' }, { status: 400 })
  }

  try {
    const r = await emitirNotaCredito(id, {
      userId: session.user.id,
      motivo: typeof body.motivo === 'string' ? body.motivo : undefined,
      modo: body.modo as ModoNotaCredito | undefined,
      netoParcial,
      unidades,
      pendienteEnCotizacion: body.pendienteEnCotizacion === true,
      fceRechazada: body.fceRechazada === true,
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
      description: `Nota de crédito ${r.esTotal ? (body.fceRechazada === true ? 'total (anulación de FCE rechazada)' : 'total') : r.modo === 'UNIDADES' ? 'por unidades (devolución)' : 'parcial'} ${r.numero} (CAE ${r.cae}) por ${r.total}${body.fechaEmision ? ` con fecha ${body.fechaEmision}` : ''} sobre factura ${id}${body.motivo ? ` — ${body.motivo}` : ''}${r.colppyPendiente ? ' [PENDIENTE Colppy]' : r.colppyBorradorFce ? ' [BORRADOR FCE en Colppy]' : ''}${r.advertencias.length ? ` [${r.advertencias.join(' ')}]` : ''}`,
    })
    return NextResponse.json({
      ...r,
      pdfUrl: `/api/facturas/${r.invoiceId}/pdf`,
      message: `Nota de crédito ${r.numero} emitida (CAE ${r.cae})${r.colppyPendiente ? '. ATENCIÓN: no se pudo registrar en Colppy, reintentar.' : r.colppyBorradorFce ? '. En Colppy quedó como BORRADOR: tildá "Factura de crédito electrónica MiPyME (FCE)" y aprobala.' : r.colppyImputada ? ' y registrada en Colppy, aplicada a la factura' : ' y registrada en Colppy'}`,
    })
  } catch (e) {
    if (e instanceof NotaCreditoError) {
      return NextResponse.json({ error: e.message, ...(e.codigo ? { codigo: e.codigo } : {}) }, { status: e.status })
    }
    logger.error('[NC] Error emitiendo nota de crédito:', e)
    return NextResponse.json({ error: (e as Error).message || 'Error al emitir la nota de crédito' }, { status: 500 })
  }
}
