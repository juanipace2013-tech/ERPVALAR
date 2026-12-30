/**
 * Aplicar un saldo a favor del cliente (nota de crédito sin aplicar, anticipo)
 * a una factura impaga, en el motor contable propio. Caso típico: la nota de
 * crédito de la factura de anticipo se descuenta de la factura final y el
 * cliente paga la diferencia. No mueve plata: baja la factura y consume el crédito.
 * Función pura; el motor valida todo de nuevo.
 */
import type { OperacionMotor, PendientesMotor } from './cliente'

export interface PedidoAplicacionCredito {
  /** UUID que genera la pantalla: un reintento no aplica dos veces */
  idempotencyKey: string
  /** Id del crédito en el motor (viene de /api/pending → credits) */
  credito: string
  /** Id de la factura en el motor (viene de /api/pending → documents) */
  documento: string
}

export interface AplicacionCreditoArmada {
  operacion: OperacionMotor
  moneda: 'ARS' | 'USD'
  /** Lo que se aplica, en centavos de la moneda de los comprobantes */
  importe: number
  /** Lo que queda de cada uno después de aplicar, en centavos de su moneda */
  quedaCredito: number
  quedaFactura: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `hoy`: AAAA-MM-DD. La aplicación lleva la fecha más nueva entre hoy, el crédito y la factura. */
export function armarAplicacionCredito(p: PedidoAplicacionCredito, pendientes: PendientesMotor, hoy: string): AplicacionCreditoArmada {
  if (!UUID.test(p.idempotencyKey || '')) throw new Error('Falta la clave del pedido: recargá la pantalla')
  const credito = pendientes.credits.find((c) => c.id === p.credito)
  if (!credito || credito.originalUnapplied <= 0) throw new Error('Ese saldo a favor ya no está disponible')
  const factura = pendientes.documents.find((d) => d.id === p.documento)
  if (!factura || factura.originalPending <= 0) throw new Error('Esa factura ya no tiene saldo')
  if (credito.currency !== factura.currency) {
    throw new Error(`El saldo a favor está en ${credito.currency === 'USD' ? 'dólares' : 'pesos'} y la factura en ${factura.currency === 'USD' ? 'dólares' : 'pesos'}: no se pueden cruzar`)
  }
  const importe = Math.min(credito.originalUnapplied, factura.originalPending)
  const fecha = [hoy, credito.date, factura.date].sort().at(-1)!
  return {
    operacion: { id: `ERP-APL-${p.idempotencyKey.toLowerCase()}`, kind: 'allocateCredit', data: { credit: credito.id, document: factura.id, amount: importe, date: fecha } },
    moneda: factura.currency,
    importe,
    quedaCredito: credito.originalUnapplied - importe,
    quedaFactura: factura.originalPending - importe,
  }
}
