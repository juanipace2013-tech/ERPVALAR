import { describe, expect, it } from 'vitest'
import { fechaMinimaNc, resolverFechaNc } from '@/lib/facturacion/fecha-nc'
import { fechaYmdLocal } from '@/lib/facturacion/factura-directa-form'

const hoy = new Date(2026, 11, 1, 9, 50) // 1/12/2026
const factura = new Date(2026, 10, 27, 15, 0) // 27/11/2026

describe('resolverFechaNc', () => {
  it('sin fecha usa hoy a las 12:00', () => {
    const f = resolverFechaNc(undefined, hoy, factura)
    expect(fechaYmdLocal(f)).toBe('2026-12-01')
    expect(f.getHours()).toBe(12)
  })

  it('acepta una fecha del mes anterior dentro de los 5 días', () => {
    expect(fechaYmdLocal(resolverFechaNc('2026-11-30', hoy, factura))).toBe('2026-11-30')
    expect(fechaYmdLocal(resolverFechaNc('2026-11-27', hoy, factura))).toBe('2026-11-27')
  })

  it('rechaza una fecha futura', () => {
    expect(() => resolverFechaNc('2026-12-02', hoy, factura)).toThrow(/posterior a hoy/)
  })

  it('rechaza una fecha anterior a la factura', () => {
    expect(() => resolverFechaNc('2026-11-26', hoy, factura)).toThrow(/anterior a la de la factura \(27\/11\/2026\)/)
  })

  it('rechaza más de 5 días hacia atrás', () => {
    const facturaVieja = new Date(2026, 10, 10)
    expect(() => resolverFechaNc('2026-11-25', hoy, facturaVieja)).toThrow(/26\/11\/2026/)
    expect(fechaYmdLocal(resolverFechaNc('2026-11-26', hoy, facturaVieja))).toBe('2026-11-26')
  })

  it('rechaza formatos y fechas inexistentes', () => {
    expect(() => resolverFechaNc('30/11/2026', hoy, factura)).toThrow(/no es válida/)
    expect(() => resolverFechaNc('2026-11-31', hoy, factura)).toThrow(/no es válida/)
  })
})

describe('fechaMinimaNc', () => {
  it('es la fecha de la factura si es más reciente que hoy − 5 días', () => {
    expect(fechaMinimaNc(hoy, factura)).toBe('2026-11-27')
  })
  it('es hoy − 5 días si la factura es más vieja', () => {
    expect(fechaMinimaNc(hoy, new Date(2026, 9, 1))).toBe('2026-11-26')
  })
})
