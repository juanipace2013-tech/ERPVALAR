import { describe, it, expect } from 'vitest'
import { archivoSicore, largoRegistroSicore, lineaSicore, problemasSicore, rangoSicore, type RetencionSicore } from '@/lib/pagos-proveedores/sicore'

const r: RetencionSicore = { fecha: '2027-01-05', numeroOp: '0001-00005610', importeComprobante: 21665336.3, regimen: '78', base: 17905236.61, retencion: 353624.73, cuit: '30-65157075-8' }

describe('archivo de retenciones para SICORE', () => {
  it('registro de ancho fijo con el diseño del instructivo de AFIP', () => {
    const l = lineaSicore(r)
    expect(l).toHaveLength(145)
    expect(largoRegistroSicore()).toBe(145)
    expect(l.slice(0, 2)).toBe('06')
    expect(l.slice(2, 12)).toBe('05/01/2027')
    expect(l.slice(12, 28)).toBe('000100005610    ')
    expect(l.slice(28, 44)).toBe('     21665336,30')
    expect(l.slice(44, 48)).toBe('0217')
    expect(l.slice(48, 51)).toBe('078')
    expect(l.slice(51, 52)).toBe('1')
    expect(l.slice(52, 66)).toBe('   17905236,61')
    expect(l.slice(66, 76)).toBe('05/01/2027')
    expect(l.slice(76, 79)).toBe('010')
    expect(l.slice(79, 93)).toBe('     353624,73')
    expect(l.slice(93, 99)).toBe('  0,00')
    expect(l.slice(99, 109)).toBe('          ')
    expect(l.slice(109, 111)).toBe('80')
    expect(l.slice(111, 131)).toBe('30651570758         ')
    expect(l.slice(131)).toBe('00000000000000')
  })

  it('código de impuesto de 3 dígitos (versiones viejas del aplicativo)', () => {
    const l = lineaSicore(r, { anchoImpuesto: 3 })
    expect(l).toHaveLength(144)
    expect(l.slice(44, 50)).toBe('217078')
  })

  it('archivo: ordenado por fecha y número, cada registro termina en CR+LF', () => {
    const t = archivoSicore([{ ...r, fecha: '2027-01-12', numeroOp: '0001-00005620' }, r])
    const lineas = t.split('\r\n')
    expect(lineas).toHaveLength(3)
    expect(lineas[2]).toBe('')
    expect(lineas[0].slice(12, 24)).toBe('000100005610')
    expect(lineas[1].slice(12, 24)).toBe('000100005620')
    expect(/^[\x20-\x7e\r\n]*$/.test(t)).toBe(true)
  })

  it('lo que no se puede informar se dice, no se inventa', () => {
    expect(problemasSicore(r)).toEqual([])
    expect(problemasSicore({ ...r, cuit: '', regimen: '', base: 0, numeroOp: '' })).toEqual(['sin número de orden de pago', 'el proveedor no tiene un CUIT de 11 dígitos', 'sin régimen de Ganancias', 'sin base de cálculo'])
    expect(() => lineaSicore({ ...r, base: 0 })).toThrow(/sin base de cálculo/)
  })

  it('quincenas y mes', () => {
    expect(rangoSicore('2027-01', '1')).toEqual({ desde: '2027-01-01', hasta: '2027-01-15' })
    expect(rangoSicore('2027-02', '2')).toEqual({ desde: '2027-02-16', hasta: '2027-02-28' })
    expect(rangoSicore('2028-02', 'mes')).toEqual({ desde: '2028-02-01', hasta: '2028-02-29' })
    expect(() => rangoSicore('2027-13', 'mes')).toThrow()
  })
})
