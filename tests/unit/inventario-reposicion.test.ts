import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { armarInventarioReposicion, excelReposicion, type ArticuloStock, type UltimaCompra } from '@/lib/inventario/reposicion'

const COTS = [
  { fecha: '2026-06-01', tc: 1000 },
  { fecha: '2026-12-29', tc: 1600 },
]
const art = (a: Partial<ArticuloStock>): ArticuloStock => ({ sku: 'A', nombre: 'Art', marca: 'GENEBRE', cantidad: 10, costoContable: 800, costoUsd: null, ...a })
const compra = (c: Partial<UltimaCompra>): UltimaCompra => ({ fecha: '2026-06-10', precio: 1000, moneda: 'ARS', tc: 1, comprobante: 'FC A00031-00000001', ...c })

describe('inventario a reposición', () => {
  it('lleva la última compra en pesos al dólar de su fecha y de ahí al de cierre', () => {
    const inv = armarInventarioReposicion([art({})], new Map([['A', compra({})]]), COTS, '2026-12-31', 'ERP')
    const f = inv.filas[0]
    expect(f.origen).toBe('COMPRA')
    expect(f.costoUsd).toBe(1)
    expect(f.costoReposicion).toBe(1600)
    expect(f.valorReposicion).toBe(16000)
    expect(f.valorContable).toBe(8000)
    expect(inv.totales.diferencia).toBe(8000)
    expect(inv.tcDeFecha).toBe('2026-12-29')
    expect(inv.avisos[0]).toContain('29/12/2026')
  })

  it('una compra en dólares no se convierte dos veces', () => {
    const inv = armarInventarioReposicion([art({})], new Map([['A', compra({ moneda: 'USD', precio: 5 })]]), COTS, '2026-12-29', 'ERP')
    expect(inv.filas[0].costoReposicion).toBe(8000)
    expect(inv.avisos).toEqual([])
  })

  it('sin compra usa el costo en dólares del artículo, y sin nada queda al contable con aviso', () => {
    const inv = armarInventarioReposicion([art({ sku: 'L', costoUsd: 2 }), art({ sku: 'S' }), art({ sku: 'Z', cantidad: 0 })], new Map(), COTS, '2026-12-29', 'MOTOR')
    const l = inv.filas.find((f) => f.sku === 'L')!
    const s = inv.filas.find((f) => f.sku === 'S')!
    expect(l.origen).toBe('LISTA')
    expect(l.valorReposicion).toBe(32000)
    expect(s.origen).toBe('SIN_DATO')
    expect(s.valorReposicion).toBe(8000)
    expect(inv.filas).toHaveLength(2)
    expect(inv.totales.porOrigen.SIN_DATO.articulos).toBe(1)
    expect(inv.avisos.join(' ')).toContain('no es reposición completa')
    expect(inv.totales.valorReposicion).toBe(40000)
  })

  it('falla si no hay ninguna cotización', () => {
    expect(() => armarInventarioReposicion([art({})], new Map(), [], '2026-12-29', 'ERP')).toThrow(/cotización/)
  })

  it('el Excel trae todas las filas y el total', async () => {
    const inv = armarInventarioReposicion([art({}), art({ sku: 'B', costoUsd: 3 })], new Map([['A', compra({})]]), COTS, '2026-12-29', 'ERP')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await excelReposicion(inv)) as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('Inventario')!
    expect(ws.getRow(6).getCell(1).value).toBe('B')
    expect(ws.getRow(8).getCell(9).value).toBe(64000)
    expect(wb.getWorksheet('Resumen')!.getRow(2).getCell(2).value).toBe(1)
  })
})
