/**
 * "Enviar" una factura / NC / ND de compra al motor contable propio
 * (MOTOR_CONTABLE=1), en vez de a Colppy. El id en el motor es
 * `ERP-FC-<id de PurchaseInvoice>`: reenviar no duplica.
 *
 * Sin columnas nuevas: el id del motor se guarda en
 * `PurchaseInvoice.colppyInvoiceId` (se distingue por el prefijo ERP-FC-) y la
 * fecha de registro en `colppySyncedAt`. Así las órdenes de pago encuentran la
 * factura del ERP igual que hoy.
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { reviewReasonLabel } from '@/lib/review-reasons'
import { MotorError, motorOperacion, motorStage } from './cliente'
import { armarCompraMotor, CompraMotorError, type OpcionesCompraMotor } from './compra'
import { actualizarSaldoProveedorMotor, asegurarProveedorMotor } from './terceros'

export class EnvioCompraError extends Error {
  constructor(message: string, public status: number, public extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'EnvioCompraError'
  }
}

export interface ResultadoEnvioCompra {
  success: true
  /** Id de la operación en el motor (queda en colppyInvoiceId) */
  colppyInvoiceId: string
  message: string
  iibbIncluido: boolean
  iibbTotal: string
  iibbJurisdicciones: number
  motor: true
  avisos: string[]
}

const PREFIJO = 'ERP-FC-'
export const esIdCompraMotor = (id: string | null | undefined) => String(id ?? '').startsWith(PREFIJO)

export async function enviarCompraAlMotor(id: string, user: { email?: string | null }): Promise<ResultadoEnvioCompra> {
  const actor = user.email || undefined
  const invoice = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: { supplier: true, items: { include: { product: { select: { sku: true, name: true } } }, orderBy: { createdAt: 'asc' } }, taxes: true, perceptions: true },
  })
  if (!invoice) throw new EnvioCompraError('Factura no encontrada', 404)
  if (invoice.colppyInvoiceId) {
    throw new EnvioCompraError(
      esIdCompraMotor(invoice.colppyInvoiceId) ? 'Esta factura ya está registrada en el sistema contable' : `Esta factura ya fue enviada a Colppy (ID: ${invoice.colppyInvoiceId})`,
      400
    )
  }
  if (invoice.requiresReview) {
    const motivo = reviewReasonLabel(invoice.reviewReason) || 'Revisar factura'
    throw new EnvioCompraError(
      `La factura ${invoice.invoiceNumber} requiere revisión manual antes de registrarse. Motivo: ${motivo}. Abrila, corregí el dato marcado y destildá el flag de revisión antes de reintentar.`,
      409,
      { reviewReason: invoice.reviewReason }
    )
  }
  if (String(invoice.supplier.taxId ?? '').replace(/\D/g, '').length !== 11) {
    throw new EnvioCompraError('El proveedor no tiene un CUIT válido cargado: es necesario para registrarlo en el sistema contable.', 400)
  }

  // NC: la factura de origen ("Ref: <número>" en la descripción) si ya está en el motor
  const opciones: OpcionesCompraMotor = {}
  if (invoice.invoiceType === 'NC') {
    const ref = /Ref:\s*(\S+)/.exec(invoice.description ?? '')?.[1]
    if (ref) {
      const origen = await prisma.purchaseInvoice.findFirst({ where: { invoiceNumber: ref, supplierId: invoice.supplierId }, select: { colppyInvoiceId: true } })
      if (esIdCompraMotor(origen?.colppyInvoiceId)) {
        opciones.documentoOrigen = origen!.colppyInvoiceId
        opciones.conDevolucion = /devoluci[oó]n/i.test(invoice.description ?? '')
      }
    }
  }

  let armado: ReturnType<typeof armarCompraMotor>
  let party: string
  try {
    party = await asegurarProveedorMotor(invoice.supplier, actor)
    armado = armarCompraMotor({ ...invoice, supplierName: invoice.supplier.legalName || invoice.supplier.name }, party, opciones)
  } catch (e) {
    if (e instanceof CompraMotorError) throw new EnvioCompraError(e.message, 422, { errores: e.errores })
    if (e instanceof MotorError) throw new EnvioCompraError(`No se pudo registrar en el sistema contable: ${e.message}`, e.status >= 500 ? 502 : 422)
    throw e
  }
  const { operacion } = armado
  const nombre = invoice.invoiceType === 'NC' ? 'Nota de crédito' : invoice.invoiceType === 'ND' ? 'Nota de débito' : 'Factura'

  const marcar = async () => {
    await prisma.purchaseInvoice.update({ where: { id }, data: { colppyInvoiceId: operacion.id, colppySyncedAt: new Date() } })
    await actualizarSaldoProveedorMotor(invoice.supplierId, party)
  }
  /** ¿Quedó confirmada en el motor una operación con este id? */
  const yaRegistrada = async () => {
    const op = await motorOperacion(operacion.id).catch(() => null)
    return op?.status === 'CONFIRMED' && !op.reversedBy
  }

  const r = await motorStage(operacion, actor)
  if (r.estado === 'OK') await marcar()
  else if (await yaRegistrada()) {
    // Reenvío de algo que ya había entrado (corte de red, o la factura se editó después)
    await marcar()
    armado.avisos.push('Ya estaba registrada en el sistema contable: se marcó como enviada.')
  } else if (r.estado === 'RECHAZADO') {
    throw new EnvioCompraError(`El sistema contable rechazó la ${nombre.toLowerCase()}: ${r.error}`, 422)
  } else {
    logger.error(`[Compras] Envío INCIERTO de ${operacion.id}: ${r.error}`)
    throw new EnvioCompraError(`No se sabe si el sistema contable la registró (${r.error}). Volvé a enviarla: no se duplica.`, 502)
  }

  logger.info(`[Compras] ${nombre} ${invoice.invoiceNumber} registrada en el motor contable (${operacion.id})`)
  const iibbTotal = armado.iibb.reduce((s, x) => s + x.importe, 0)
  let message = `${nombre} ${invoice.invoiceNumber} registrada en el sistema contable (asiento, cuenta corriente y stock).`
  if (iibbTotal > 0) {
    message += ` Incluye $${(iibbTotal / 100).toFixed(2)} en percepciones IIBB (${armado.iibb.length} jurisdicci${armado.iibb.length === 1 ? 'ón' : 'ones'}: ${armado.iibb.map((x) => x.jurisdiccion).join(', ')}).`
  }
  if (armado.avisos.length) message += ` ${armado.avisos.join(' ')}`
  return {
    success: true,
    colppyInvoiceId: operacion.id,
    message,
    iibbIncluido: iibbTotal > 0,
    iibbTotal: (iibbTotal / 100).toFixed(2),
    iibbJurisdicciones: armado.iibb.length,
    motor: true,
    avisos: armado.avisos,
  }
}
