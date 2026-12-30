import { describe, it, expect } from 'vitest'
import { baseRetencionApertura, fichaConRegimen, mismaFactura } from '@/lib/motor/retenciones-apertura'

describe('retención de Ganancias en la apertura', () => {
  it('régimen: conserva el resto de la ficha y no reescribe si ya lo tiene', () => {
    expect(fichaConRegimen('P-30000000007', null, '78')).toEqual({ party: 'P-30000000007', expense_account: '', vat: '', payment_days: null, bank: '', cbu: '', retention_regime: '78' })
    const actual = { expense_account: '521103', vat: '21', retention_regime: '', payment_days: 30, bank: 'Galicia', cbu: '0070999020000012345678' }
    expect(fichaConRegimen('P-30000000007', actual, '78')).toEqual({ party: 'P-30000000007', ...actual, retention_regime: '78' })
    expect(fichaConRegimen('P-30000000007', { ...actual, retention_regime: '78' }, '78')).toBeNull()
  })

  it('mismo comprobante aunque cambien los ceros o venga con letra', () => {
    expect(mismaFactura('00031-00304305', '0031-00304305')).toBe(true)
    expect(mismaFactura('A 00031-00304305', '00031-00304305')).toBe(true)
    expect(mismaFactura('00031-00304305', '00031-00304306')).toBe(false)
    expect(mismaFactura('', '')).toBe(false)
  })

  it('base: neto gravado + no gravado en centavos; sin base si el total no es el mismo', () => {
    expect(baseRetencionApertura({ totalMotor: 12100000, totalOrigen: 121000, netoGravado: 100000, netoNoGravado: 0 })).toBe(10000000)
    expect(baseRetencionApertura({ totalMotor: 12400000, totalOrigen: 124000, netoGravado: 100000, netoNoGravado: 500 })).toBe(10050000)
    // Diferencia de centavos entre los dos sistemas: vale
    expect(baseRetencionApertura({ totalMotor: 12100001, totalOrigen: 121000, netoGravado: 100000, netoNoGravado: 0 })).toBe(10000000)
    expect(baseRetencionApertura({ totalMotor: 12100000, totalOrigen: 99000, netoGravado: 80000, netoNoGravado: 0 })).toBeNull()
    // Nunca más que el total del comprobante
    expect(baseRetencionApertura({ totalMotor: 12100000, totalOrigen: 121000, netoGravado: 130000, netoNoGravado: 0 })).toBe(12100000)
  })
})
