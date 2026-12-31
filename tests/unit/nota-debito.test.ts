import { describe, expect, it } from 'vitest'
import { calcularNotaDebito, descripcionNotaDebito, netoDesdeDiferencia } from '@/lib/facturacion/nota-debito'
import { renglonesMotor } from '@/lib/motor/venta-datos'

describe('nota de débito', () => {
  it('calcula neto, IVA 21 % y total', () => {
    expect(calcularNotaDebito(100)).toEqual({ neto: 100, iva: 21, total: 121 })
  })

  it('rechaza importes en cero, negativos o inválidos', () => {
    expect(() => calcularNotaDebito(0)).toThrow(/mayor a cero/)
    expect(() => calcularNotaDebito(-5)).toThrow(/mayor a cero/)
    expect(() => calcularNotaDebito(Number.NaN)).toThrow(/mayor a cero/)
    expect(() => calcularNotaDebito(0.001)).toThrow(/mayor a cero/)
  })

  it('desde lo que faltó cobrar (con IVA) el total da esa misma diferencia', () => {
    const r = calcularNotaDebito(netoDesdeDiferencia(112.35))
    expect(r).toEqual({ neto: 92.85, iva: 19.5, total: 112.35 })
  })

  it('arma la descripción según el concepto', () => {
    expect(descripcionNotaDebito('DIFERENCIA_CAMBIO', 'A-0007-00000483', 'pago 2044411')).toBe(
      'Diferencia de cambio s/ Factura A-0007-00000483 - pago 2044411',
    )
    expect(descripcionNotaDebito('OTRO', 'A-0007-00000483')).toBe('Nota de débito s/ Factura A-0007-00000483')
  })

  it('en la contabilidad el renglón por diferencia de cambio va a la cuenta 541004', () => {
    const nd = {
      invoiceNumber: 'NDA-0007-00000001',
      subtotal: 92.85,
      taxAmount: 19.5,
      total: 112.35,
      items: [{ description: 'Diferencia de cambio s/ Factura A-0007-00000483', quantity: 1, unitPrice: 92.85, discount: 0, taxRate: 21, subtotal: 92.85, cuentaContable: 'DIFERENCIA_CAMBIO' }],
    } as unknown as Parameters<typeof renglonesMotor>[0]
    const r = renglonesMotor(nd, new Map(), { conArticulos: false })
    expect(r.lineas).toEqual([
      { account: '541004', name: 'Diferencia de cambio s/ Factura A-0007-00000483', vat: '21', quantity: 1000, price: 9285, discount: 0 },
    ])
    expect(r.declared).toEqual({ net: 9285, tax: 1950 })
  })
})
