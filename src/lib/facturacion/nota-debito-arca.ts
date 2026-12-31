/**
 * Nota de débito de venta emitida por el ERP (ARCA WSFE) sobre una factura que
 * también emitió el ERP.
 *
 * Flujo:
 *   1. Emite la ND en ARCA asociada a la factura (misma letra).
 *   2. La guarda como Invoice (transactionType DEBIT_NOTE, relatedInvoiceId) con
 *      su saldo pendiente: es deuda nueva del cliente, la factura no se toca.
 *   3. La registra en la contabilidad propia (motor contable). El renglón va a
 *      "Diferencia de Cambio" o a Ventas según el concepto.
 *
 * Mientras el registro en Colppy está prendido las ND se siguen haciendo en
 * Colppy (como hasta ahora): el ERP no las emite para no duplicar el circuito.
 * No cubre FCE MiPyME ni comprobantes de exportación (E).
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { colppyRegistroActivo, COLPPY_SYNC_NO_APLICA } from '@/lib/colppy-registro'
import { archivarFacturaEnSharePointBg } from '@/lib/sharepoint/facturas-emitidas'
import { registrarVentaEnMotorBg } from '@/lib/motor/ventas'
import { getArcaConfig } from '@/lib/arca/config'
import {
  EmisionInciertaError,
  emitirComprobante,
  mensajeEmisionIncierta,
  receptorDesdeCondicion,
  type EmisionResult,
  type LetraComprobante,
} from '@/lib/arca/emitir'
import { buildQrUrl, toCbteFch } from '@/lib/arca/wsfe'
import { esCbteExportacion } from '@/lib/arca/fex-params'
import { resolverFechaNc } from '@/lib/facturacion/fecha-nc'
import {
  calcularNotaDebito,
  CUENTA_ND_DIFERENCIA_CAMBIO,
  descripcionNotaDebito,
  type ConceptoNotaDebito,
  type MonedaNotaDebito,
} from '@/lib/facturacion/nota-debito'

export interface EmitirNotaDebitoOpts {
  userId: string
  concepto: ConceptoNotaDebito
  /** Neto de la ND, en la moneda elegida. Sobre el neto va IVA 21 %. */
  neto: number
  /** FACTURA (default): misma moneda y tipo de cambio de la factura. PESOS: en pesos aunque la factura sea en dólares. */
  moneda?: MonedaNotaDebito
  motivo?: string
  /** YYYY-MM-DD; default hoy. Mismos límites que la nota de crédito. */
  fechaEmision?: string
}

export interface NotaDebitoResult {
  ok: true
  invoiceId: string
  numero: string
  cae: string
  caeVencimiento: Date
  total: number
  moneda: string
}

export class NotaDebitoError extends Error {
  /** codigo: 'ARCA_INCIERTO' = se pidió el CAE y ARCA no lo confirmó (no reintentar) */
  constructor(message: string, public readonly status = 400, public readonly codigo?: string) {
    super(message)
    this.name = 'NotaDebitoError'
  }
}

export const MENSAJE_ND_CON_COLPPY =
  'Mientras Colppy siga registrando las ventas, la nota de débito se hace en Colppy como hasta ahora. Desde el ERP se emiten cuando la contabilidad pasa al sistema propio.'

/** Una sola emisión de ND por factura a la vez (doble clic, dos pestañas) */
const ndEnCurso = new Set<string>()

export async function emitirNotaDebito(invoiceId: string, opts: EmitirNotaDebitoOpts): Promise<NotaDebitoResult> {
  if (ndEnCurso.has(invoiceId)) {
    throw new NotaDebitoError('Ya se está emitiendo una nota de débito sobre esta factura; esperá unos segundos', 409)
  }
  ndEnCurso.add(invoiceId)
  try {
    return await emitirNotaDebitoInterno(invoiceId, opts)
  } finally {
    ndEnCurso.delete(invoiceId)
  }
}

async function emitirNotaDebitoInterno(invoiceId: string, opts: EmitirNotaDebitoOpts): Promise<NotaDebitoResult> {
  if (colppyRegistroActivo()) throw new NotaDebitoError(MENSAJE_ND_CON_COLPPY, 409)

  const inv = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: { customer: { select: { id: true, name: true, cuit: true, taxCondition: true } } },
  })
  if (!inv) throw new NotaDebitoError('Factura no encontrada', 404)
  if (esCbteExportacion(inv.cbteTipo)) {
    throw new NotaDebitoError('La nota de débito sobre un comprobante de exportación (E) todavía no está disponible en el ERP', 422)
  }
  if (inv.emitidaPor !== 'ARCA' || !inv.cae || !inv.pointOfSale || !inv.cbteTipo || !inv.cbteNumero) {
    throw new NotaDebitoError('Solo se pueden emitir notas de débito sobre facturas emitidas por el ERP (ARCA)')
  }
  if (inv.transactionType !== 'SALE') throw new NotaDebitoError('El comprobante no es una factura de venta')
  if (inv.status === 'CANCELLED') throw new NotaDebitoError('La factura está anulada')
  if (inv.cbteTipo >= 201) {
    throw new NotaDebitoError('La nota de débito sobre una Factura de Crédito MiPyME (FCE) todavía no está disponible en el ERP', 422)
  }
  if (opts.concepto !== 'DIFERENCIA_CAMBIO' && opts.concepto !== 'OTRO') throw new NotaDebitoError('Indicá el concepto de la nota de débito')

  let importes
  try {
    importes = calcularNotaDebito(Number(opts.neto))
  } catch (e) {
    throw new NotaDebitoError((e as Error).message)
  }
  const { neto, iva, total } = importes

  const letra = (inv.invoiceType === 'A' || inv.invoiceType === 'B' || inv.invoiceType === 'C' ? inv.invoiceType : 'B') as LetraComprobante
  const { receptor } = receptorDesdeCondicion(inv.customer.taxCondition, inv.docNro || inv.customer.cuit)
  if (inv.docTipo) receptor.docTipo = inv.docTipo
  if (inv.docNro) receptor.docNro = inv.docNro

  // Moneda: la de la factura, salvo que se pida en pesos
  const esUsd = inv.currency === 'USD' && opts.moneda !== 'PESOS'
  const cotizacion = esUsd ? Number(inv.exchangeRate ?? 0) : 1
  if (esUsd && !(cotizacion > 0)) throw new NotaDebitoError('La factura en USD no tiene tipo de cambio registrado')
  const cfg = getArcaConfig()

  let fecha: Date
  try {
    fecha = resolverFechaNc(opts.fechaEmision, new Date(), inv.issueDate)
  } catch (e) {
    throw new NotaDebitoError((e as Error).message.replace(/nota de crédito/g, 'nota de débito'))
  }

  // 1. ARCA
  let em: EmisionResult
  try {
    em = await emitirComprobante({
      clase: 'NOTA_DEBITO',
      letra,
      fecha,
      receptor,
      moneda: esUsd ? 'USD' : 'ARS',
      cotizacion: esUsd ? cotizacion : undefined,
      cancelaEnMonedaExtranjera: false,
      importes: {
        netoGravado: neto,
        netoNoGravado: 0,
        exento: 0,
        iva: [{ alicuota: '21', baseImponible: neto, importe: iva }],
        total,
      },
      asociados: [
        { Tipo: inv.cbteTipo, PtoVta: inv.pointOfSale, Nro: inv.cbteNumero, Cuit: cfg.cuit, CbteFch: toCbteFch(inv.issueDate) },
      ],
    })
  } catch (e) {
    // Se pidió el CAE y ARCA no lo confirmó: la ND pudo quedar autorizada. Nunca reintentar.
    if (e instanceof EmisionInciertaError) {
      const mensaje = mensajeEmisionIncierta(e)
      logger.error(`[ARCA_INCIERTO] ${mensaje}`, { invoiceId, factura: inv.invoiceNumber, cbteTipo: e.cbteTipo, puntoVenta: e.puntoVenta, numero: e.numero, total, error: e.message })
      throw new NotaDebitoError(mensaje, 502, 'ARCA_INCIERTO')
    }
    throw e
  }
  if (!em.ok) throw new NotaDebitoError(`ARCA rechazó la nota de débito: ${em.mensaje}`, 422)

  const qrUrl = buildQrUrl({
    fecha: em.fecha,
    cuit: cfg.cuit,
    ptoVta: em.puntoVenta,
    tipoCmp: em.cbteTipo,
    nroCmp: em.numero,
    importe: total,
    moneda: esUsd ? 'DOL' : 'PES',
    ctz: cotizacion,
    tipoDocRec: receptor.docTipo,
    nroDocRec: receptor.docNro,
    codAut: em.cae,
  })
  const numeroErp = `ND${letra}-${em.numeroFormateado}`
  const motivo = (opts.motivo || '').trim()
  const descripcion = descripcionNotaDebito(opts.concepto, inv.invoiceNumber, motivo)

  // 2. Guardar: deuda nueva del cliente, la factura queda como está
  const nd = await prisma.invoice.create({
    data: {
      invoiceNumber: numeroErp,
      invoiceType: letra,
      transactionType: 'DEBIT_NOTE',
      customerId: inv.customerId,
      quoteId: null, // no es facturación de la cotización
      userId: opts.userId,
      status: 'AUTHORIZED',
      currency: esUsd ? 'USD' : 'ARS',
      exchangeRate: esUsd ? inv.exchangeRate : 1,
      subtotal: neto,
      taxAmount: iva,
      discount: 0,
      total,
      balance: total,
      issueDate: fecha,
      dueDate: fecha,
      paymentStatus: 'UNPAID',
      afipStatus: 'APPROVED',
      cae: em.cae,
      caeExpiration: em.caeVencimiento,
      emitidaPor: 'ARCA',
      pointOfSale: em.puntoVenta,
      cbteTipo: em.cbteTipo,
      cbteNumero: em.numero,
      docTipo: receptor.docTipo,
      docNro: receptor.docNro,
      qrUrl,
      arcaObservaciones: em.observaciones.length ? em.observaciones.map((o) => `[${o.Code}] ${o.Msg}`).join(' · ') : null,
      relatedInvoiceId: inv.id,
      notes: `Nota de débito s/ ${inv.invoiceNumber} — ${opts.concepto === 'DIFERENCIA_CAMBIO' ? 'diferencia de cambio' : 'ajuste'}${motivo ? ` — ${motivo}` : ''}. CAE ${em.cae}.`,
      colppySyncStatus: COLPPY_SYNC_NO_APLICA,
      items: {
        create: [
          {
            description: descripcion,
            quantity: 1,
            unitPrice: neto,
            discount: 0,
            taxRate: 21,
            subtotal: neto,
            cuentaContable: opts.concepto === 'DIFERENCIA_CAMBIO' ? CUENTA_ND_DIFERENCIA_CAMBIO : null,
          },
        ],
      },
    },
  })

  archivarFacturaEnSharePointBg(nd.id)
  // 3. Contabilidad propia (MOTOR_CONTABLE=1), en segundo plano
  registrarVentaEnMotorBg(nd.id)

  return { ok: true, invoiceId: nd.id, numero: em.numeroFormateado, cae: em.cae, caeVencimiento: em.caeVencimiento, total, moneda: esUsd ? 'USD' : 'ARS' }
}
