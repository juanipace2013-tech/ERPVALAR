import { describe, it, expect, vi, beforeEach } from 'vitest'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ logger: { warn, info: vi.fn(), error: vi.fn() } }))

import { mapColppyTaxCondition } from '@/lib/colppy-tax-map'

describe('mapColppyTaxCondition', () => {
  beforeEach(() => warn.mockClear())

  it('mapea los IDs conocidos sin avisar', () => {
    expect(mapColppyTaxCondition('1')).toMatchObject({ taxCondition: 'RESPONSABLE_INSCRIPTO', isUnknown: false })
    expect(mapColppyTaxCondition(4)).toMatchObject({ taxCondition: 'MONOTRIBUTO', isUnknown: false })
    expect(warn).not.toHaveBeenCalled()
  })

  it('con ID vacío devuelve el fallback marcado como desconocido', () => {
    const r = mapColppyTaxCondition('', 'CUIT 30-00000001-1, cliente PRUEBA UNO')
    expect(r).toMatchObject({ taxCondition: 'CONSUMIDOR_FINAL', isUnknown: true })
  })

  it('avisa una sola vez por cliente aunque se relea el listado', () => {
    for (let i = 0; i < 5; i++) mapColppyTaxCondition('', 'CUIT 30-00000002-2, cliente PRUEBA DOS')
    expect(warn).toHaveBeenCalledTimes(1)
    mapColppyTaxCondition('', 'CUIT 30-00000003-3, cliente PRUEBA TRES')
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
