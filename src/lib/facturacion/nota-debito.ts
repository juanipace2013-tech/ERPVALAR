/**
 * Nota de débito de venta: cálculo y validación del pedido (sin dependencias,
 * lo usan la pantalla y el servidor).
 *
 * Una ND agrega deuda al cliente sobre una factura ya emitida. El caso típico
 * es la diferencia de cambio: el cliente pagó una factura en dólares a un tipo
 * de cambio menor al pactado y se le debita la diferencia, con IVA.
 */

export type ConceptoNotaDebito = 'DIFERENCIA_CAMBIO' | 'OTRO'
/** Moneda de la ND: la de la factura, o pesos (solo cambia algo si la factura es en dólares) */
export type MonedaNotaDebito = 'FACTURA' | 'PESOS'

export const CONCEPTOS_ND: Array<{ valor: ConceptoNotaDebito; nombre: string }> = [
  { valor: 'DIFERENCIA_CAMBIO', nombre: 'Diferencia de cambio' },
  { valor: 'OTRO', nombre: 'Otro ajuste (precio, intereses, gastos)' },
]

/** Cuenta del renglón de la ND (InvoiceItem.cuentaContable); null = Ventas */
export const CUENTA_ND_DIFERENCIA_CAMBIO = 'DIFERENCIA_CAMBIO'

const r2 = (n: number) => Math.round(n * 100) / 100

export interface ImportesNd {
  neto: number
  iva: number
  total: number
}

/** Neto + IVA 21 % de la nota de débito. Lanza Error si el neto no sirve. */
export function calcularNotaDebito(neto: number): ImportesNd {
  if (!Number.isFinite(neto) || !(neto > 0)) throw new Error('El neto de la nota de débito tiene que ser mayor a cero')
  const n = r2(neto)
  if (!(n > 0)) throw new Error('El neto de la nota de débito tiene que ser mayor a cero')
  const iva = r2(n * 0.21)
  return { neto: n, iva, total: r2(n + iva) }
}

/**
 * Neto de una ND por diferencia de cambio a partir de lo que faltó cobrar
 * (importe final, con IVA): lo que el cliente termina pagando es exactamente
 * esa diferencia.
 */
export function netoDesdeDiferencia(diferenciaConIva: number): number {
  if (!Number.isFinite(diferenciaConIva) || !(diferenciaConIva > 0)) throw new Error('La diferencia tiene que ser mayor a cero')
  return r2(diferenciaConIva / 1.21)
}

export function descripcionNotaDebito(concepto: ConceptoNotaDebito, numeroFactura: string, motivo?: string): string {
  const base = concepto === 'DIFERENCIA_CAMBIO' ? 'Diferencia de cambio' : 'Nota de débito'
  const m = (motivo || '').trim()
  return `${base} s/ Factura ${numeroFactura}${m ? ` - ${m}` : ''}`.slice(0, 200)
}
