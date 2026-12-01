/**
 * Fecha de emisión de una nota de crédito elegida por el usuario (como en
 * Colppy), p. ej. para que una NC hecha el 1° salga con fecha del mes anterior.
 *
 * Límites (los valida ARCA igual; acá se cortan antes de pedir el CAE):
 *   - no puede ser futura;
 *   - hasta 5 días corridos hacia atrás (tope de ARCA para productos);
 *   - no puede ser anterior a la factura que acredita.
 * Además ARCA exige que no sea anterior a la última NC de la misma letra ya
 * emitida en el punto de venta (error 10016): eso solo lo sabe ARCA y, si
 * pasa, la rechaza sin emitir nada.
 */
import { fechaDesdeYmd, fechaYmdLocal } from '@/lib/facturacion/factura-directa-form'

/** Días corridos hacia atrás que acepta ARCA para un comprobante de productos */
export const DIAS_ATRAS_NC = 5

const DIA_MS = 24 * 60 * 60 * 1000

function formatoAr(ymd: string): string {
  const [y, m, d] = ymd.split('-')
  return `${d}/${m}/${y}`
}

/** Primer día elegible para la NC (YYYY-MM-DD): el mayor entre hoy − 5 días y la fecha de la factura. */
export function fechaMinimaNc(hoy: Date, fechaFactura: Date): string {
  const limite = fechaYmdLocal(new Date(fechaDesdeYmd(fechaYmdLocal(hoy)).getTime() - DIAS_ATRAS_NC * DIA_MS))
  const factura = fechaYmdLocal(fechaFactura)
  return factura > limite ? factura : limite
}

/**
 * Valida la fecha elegida y la devuelve como Date a las 12:00 locales (misma
 * convención que fechaComprobanteDirecta: CbteFch y QR dan el mismo día).
 * Sin fecha (o la de hoy): hoy. Lanza Error con el motivo si no es válida.
 */
export function resolverFechaNc(ymd: string | undefined | null, hoy: Date, fechaFactura: Date): Date {
  const hoyYmd = fechaYmdLocal(hoy)
  if (ymd == null || ymd === '') return fechaDesdeYmd(hoyYmd)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) throw new Error('La fecha de la nota de crédito no es válida')
  const fecha = fechaDesdeYmd(ymd)
  if (Number.isNaN(fecha.getTime()) || fechaYmdLocal(fecha) !== ymd) throw new Error('La fecha de la nota de crédito no es válida')
  if (ymd > hoyYmd) throw new Error('La fecha de la nota de crédito no puede ser posterior a hoy')
  const facturaYmd = fechaYmdLocal(fechaFactura)
  if (ymd < facturaYmd) {
    throw new Error(`La fecha de la nota de crédito no puede ser anterior a la de la factura (${formatoAr(facturaYmd)})`)
  }
  const minima = fechaMinimaNc(hoy, fechaFactura)
  if (ymd < minima) {
    throw new Error(`ARCA acepta hasta ${DIAS_ATRAS_NC} días hacia atrás: la fecha más antigua posible es ${formatoAr(minima)}`)
  }
  return fecha
}
