import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { esProvinciaCaba, leyendaIibbCabaDe } from '@/lib/facturacion/factura-pdf-data'
import { leyendaIibbCaba } from '@/lib/pdf/factura-generator'

describe('leyenda de Ingresos Brutos CABA (Res. AGIP 169/26)', () => {
  afterEach(() => {
    delete process.env.IIBB_CABA_ALICUOTA
    delete process.env.IIBB_CABA_CONVENIO
  })

  it('arma el texto con la alícuota en formato argentino y la línea de Convenio', () => {
    expect(leyendaIibbCaba(3, true)).toEqual(['ALÍCUOTA ISIB CABA 3,00%', 'APLICABLE SOBRE INGRESOS BRUTOS ATRIBUIDOS A CABA'])
    expect(leyendaIibbCaba(3.5, false)).toEqual(['ALÍCUOTA ISIB CABA 3,50%'])
  })

  it('reconoce CABA escrita de varias formas', () => {
    for (const p of ['CABA', 'C.A.B.A.', 'Capital Federal', 'Ciudad Autónoma de Buenos Aires']) expect(esProvinciaCaba(p)).toBe(true)
    for (const p of ['Buenos Aires', 'Córdoba', '', null]) expect(esProvinciaCaba(p)).toBe(false)
  })

  it('sin alícuota configurada no imprime nada', () => {
    expect(leyendaIibbCabaDe('CABA')).toBeNull()
  })

  it('con alícuota: solo para clientes de CABA', () => {
    process.env.IIBB_CABA_ALICUOTA = '3,5'
    expect(leyendaIibbCabaDe('CABA')).toEqual(['ALÍCUOTA ISIB CABA 3,50%', 'APLICABLE SOBRE INGRESOS BRUTOS ATRIBUIDOS A CABA'])
    expect(leyendaIibbCabaDe('Buenos Aires')).toBeNull()
    process.env.IIBB_CABA_CONVENIO = '0'
    expect(leyendaIibbCabaDe('Capital Federal')).toEqual(['ALÍCUOTA ISIB CABA 3,50%'])
  })
})
