import { describe, expect, it } from 'vitest'
import { armarBimonetario, cotizacionDeFecha, cotizacionesPorFecha, type LibroDiarioMotor } from '@/lib/motor/bimonetario'

const cots = [
  { fecha: '2027-01-04', tc: 1000 },
  { fecha: '2027-01-11', tc: 2000 },
]
const libro: LibroDiarioMotor = {
  accounts: [
    { code: '111200', name: 'Banco', type: 'ASSET' },
    { code: '211100', name: 'Proveedores', type: 'LIABILITY' },
    { code: '310000', name: 'Capital', type: 'EQUITY' },
    { code: '410100', name: 'Ventas', type: 'INCOME' },
    { code: '510000', name: 'Gastos', type: 'EXPENSE' },
  ],
  rows: [
    // 4/1 a $1.000: aporte de $ 1.000.000 = USD 1.000
    { date: '2027-01-04', account: '111200', debit: 100000000, credit: 0 },
    { date: '2027-01-04', account: '310000', debit: 0, credit: 100000000 },
    // 8/1 (sigue el T/C del 4/1): venta cobrada de $ 500.000 = USD 500
    { date: '2027-01-08', account: '111200', debit: 50000000, credit: 0 },
    { date: '2027-01-08', account: '410100', debit: 0, credit: 50000000 },
    // 11/1 a $2.000: gasto a pagar de $ 200.000 = USD 100
    { date: '2027-01-11', account: '510000', debit: 20000000, credit: 0 },
    { date: '2027-01-11', account: '211100', debit: 0, credit: 20000000 },
  ],
}

describe('contabilidad bimonetaria', () => {
  it('toma la cotización de la fecha o la última anterior', () => {
    expect(cotizacionDeFecha('2027-01-04', cots)).toEqual({ tc: 1000, deFecha: '2027-01-04', anterior: true })
    expect(cotizacionDeFecha('2027-01-10', cots)).toEqual({ tc: 1000, deFecha: '2027-01-04', anterior: true })
    expect(cotizacionDeFecha('2027-02-01', cots)?.tc).toBe(2000)
    expect(cotizacionDeFecha('2026-12-31', cots)).toEqual({ tc: 1000, deFecha: '2027-01-04', anterior: false })
  })

  it('convierte cada asiento al tipo de cambio de su fecha y el libro en dólares balancea', () => {
    const b = armarBimonetario(libro, cots, '2027-01-01', '2027-01-31')
    const t = b.totales
    expect(t.activo).toEqual({ pesos: 1500000, dolares: 1500 })
    expect(t.pasivo).toEqual({ pesos: 200000, dolares: 100 })
    expect(t.patrimonio).toEqual({ pesos: 1000000, dolares: 1000 })
    expect(t.resultadoPeriodo).toEqual({ pesos: 300000, dolares: 400 })
    for (const m of ['pesos', 'dolares'] as const) expect(t.activo[m]).toBeCloseTo(t.pasivo[m] + t.patrimonio[m] + t.resultadoAcumulado[m], 2)
    expect(b.patrimoniales.find((f) => f.code === '111200')).toMatchObject({ pesos: 1500000, dolares: 1500, tcPromedio: 1000 })
    expect(b.cotizaciones).toEqual([
      { fecha: '2027-01-04', tc: 1000, deFecha: '2027-01-04' },
      { fecha: '2027-01-08', tc: 1000, deFecha: '2027-01-04' },
      { fecha: '2027-01-11', tc: 2000, deFecha: '2027-01-11' },
    ])
    expect(b.fechasSinCotizacion).toEqual([])
  })

  it('los resultados son del período y los saldos acumulados a la fecha', () => {
    const b = armarBimonetario(libro, cots, '2027-01-10', '2027-01-31')
    expect(b.resultados.map((f) => f.code)).toEqual(['510000'])
    expect(b.totales.resultadoPeriodo).toEqual({ pesos: -200000, dolares: -100 })
    expect(b.totales.resultadoAcumulado).toEqual({ pesos: 300000, dolares: 400 })
    const corte = armarBimonetario(libro, cots, '2027-01-01', '2027-01-08')
    expect(corte.totales.pasivo).toEqual({ pesos: 0, dolares: 0 })
    expect(corte.totales.activo.dolares).toBe(1500)
  })

  it('avisa los asientos anteriores a la primera cotización y no arma nada sin cotizaciones', () => {
    const viejo = { ...libro, rows: [{ date: '2026-12-31', account: '111200', debit: 100000, credit: 0 }, { date: '2026-12-31', account: '310000', debit: 0, credit: 100000 }] }
    expect(armarBimonetario(viejo, cots, '2026-01-01', '2027-01-31').fechasSinCotizacion).toEqual(['2026-12-31'])
    expect(() => armarBimonetario(libro, [], '2027-01-01', '2027-01-31')).toThrow(/tipo de cambio/)
  })

  it('una cotización por fecha: gana la del BNA sobre la manual', () => {
    const d = (s: string) => new Date(s)
    expect(
      cotizacionesPorFecha([
        { validFrom: d('2026-09-16T15:00:00Z'), rate: '1400', source: 'MANUAL' },
        { validFrom: d('2026-09-16T00:00:00Z'), rate: '1415.5', source: 'BNA' },
        { validFrom: d('2026-09-15T10:00:00Z'), rate: '1390', source: 'MANUAL' },
        { validFrom: d('2026-09-15T18:00:00Z'), rate: '1395', source: 'MANUAL' },
        { validFrom: d('2026-09-14T00:00:00Z'), rate: '0', source: 'BNA' },
      ])
    ).toEqual([
      { fecha: '2026-09-15', tc: 1395 },
      { fecha: '2026-09-16', tc: 1415.5 },
    ])
  })
})
