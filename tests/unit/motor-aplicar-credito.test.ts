import { describe, expect, it } from 'vitest'
import { armarAplicacionCredito } from '@/lib/motor/aplicar-credito'
import type { PendientesMotor } from '@/lib/motor/cliente'

const CLAVE = '0e5a40e0-1230-4c1d-9e57-3012202600f9'
const doc = (id: string, originalPending: number, extra: Record<string, unknown> = {}) =>
  ({ id, reference: id, kind: 'invoice', date: '2026-10-25', due: '2026-11-24', currency: 'ARS', rate: '1', total: originalPending, originalTotal: originalPending, pending: originalPending, originalPending, ...extra }) as unknown as PendientesMotor['documents'][number]
const cred = (id: string, originalUnapplied: number, extra: Record<string, unknown> = {}) =>
  ({ id, reference: id, kind: 'CREDIT_NOTE', date: '2026-10-25', currency: 'ARS', rate: '1', total: originalUnapplied, originalTotal: originalUnapplied, unapplied: originalUnapplied, originalUnapplied, ...extra }) as PendientesMotor['credits'][number]
const pendientes = (documents: PendientesMotor['documents'], credits: PendientesMotor['credits']): PendientesMotor => ({ party: 'C-30709667587', name: 'EXAR', tax_id: null, kind: 'CUSTOMER', documents, credits, balance: 0 })
const pedido = { idempotencyKey: CLAVE, credito: 'NC', documento: 'FC' }

describe('aplicar un saldo a favor a una factura', () => {
  it('anticipo: la NC de $ 1.210.000 baja la factura final de $ 3.630.000 a $ 2.420.000', () => {
    const a = armarAplicacionCredito(pedido, pendientes([doc('FC', 363000000)], [cred('NC', 121000000)]), '2026-12-30')
    expect(a.operacion).toEqual({ id: `ERP-APL-${CLAVE}`, kind: 'allocateCredit', data: { credit: 'NC', document: 'FC', amount: 121000000, date: '2026-12-30' } })
    expect(a).toMatchObject({ moneda: 'ARS', importe: 121000000, quedaCredito: 0, quedaFactura: 242000000 })
  })

  it('si el crédito es mayor que la factura, aplica solo el saldo de la factura', () => {
    const a = armarAplicacionCredito(pedido, pendientes([doc('FC', 50000)], [cred('NC', 121000)]), '2026-12-30')
    expect(a).toMatchObject({ importe: 50000, quedaCredito: 71000, quedaFactura: 0 })
  })

  it('la fecha nunca es anterior al crédito ni a la factura', () => {
    const a = armarAplicacionCredito(pedido, pendientes([doc('FC', 100, { date: '2027-01-08' })], [cred('NC', 100, { date: '2027-01-05' })]), '2027-01-04')
    expect(a.operacion.data.date).toBe('2027-01-08')
  })

  it('no cruza pesos con dólares ni usa comprobantes sin saldo', () => {
    expect(() => armarAplicacionCredito(pedido, pendientes([doc('FC', 100, { currency: 'USD' })], [cred('NC', 100)]), '2026-12-30')).toThrow(/pesos y la factura en dólares/)
    expect(() => armarAplicacionCredito(pedido, pendientes([doc('FC', 100)], []), '2026-12-30')).toThrow(/saldo a favor ya no está/)
    expect(() => armarAplicacionCredito(pedido, pendientes([], [cred('NC', 100)]), '2026-12-30')).toThrow(/ya no tiene saldo/)
    expect(() => armarAplicacionCredito({ ...pedido, idempotencyKey: 'x' }, pendientes([doc('FC', 100)], [cred('NC', 100)]), '2026-12-30')).toThrow(/clave/)
  })
})
