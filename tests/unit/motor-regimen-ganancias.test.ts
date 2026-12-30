import { describe, expect, it } from 'vitest'
import { nombreRegimen, reglaRegimen } from '@/lib/motor/regimen-ganancias'
import { fichaConRegimen } from '@/lib/motor/retenciones-apertura'

const r78 = { code: '78', name: 'Enajenación de bienes muebles y bienes de cambio', minimum: 22400000, rate: 200 }

describe('régimen de Ganancias del proveedor', () => {
  it('se muestra con código, nombre y la regla en pesos', () => {
    expect(nombreRegimen(r78)).toBe('78 · Enajenación de bienes muebles y bienes de cambio')
    expect(reglaRegimen(r78)).toBe('2 % sobre lo que supere $ 224.000,00 en el mes')
    expect(reglaRegimen({ ...r78, rate: 50, minimum: 1120000 })).toBe('0,5 % sobre lo que supere $ 11.200,00 en el mes')
  })

  it('sacar el régimen conserva el resto de la ficha', () => {
    const ficha = { expense_account: '520100', vat: '21', retention_regime: '78', payment_days: 30, bank: 'Galicia', cbu: '' }
    expect(fichaConRegimen('P-30651570758', ficha, '')).toEqual({ party: 'P-30651570758', ...ficha, retention_regime: '' })
    expect(fichaConRegimen('P-30651570758', ficha, '78')).toBeNull()
    expect(fichaConRegimen('P-30651570758', null, '')).toBeNull()
  })
})
