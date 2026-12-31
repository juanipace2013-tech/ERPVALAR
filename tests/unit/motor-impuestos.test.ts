import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/motor/cliente', () => ({ motorGet: vi.fn() }))

import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  archivosDelMes,
  completarCondiciones,
  armarArchivo,
  armarZip,
  condicionIva,
  hojaIva,
  hojaPercepcionesIibb,
  hojaResumenIva,
  hojaRetencionesIibb,
  hojasUnificado,
  partirReferencia,
  resumenImpuestos,
  type DocFiscal,
  type ImpuestosMes,
} from '@/lib/motor/impuestos'

const doc = (x: Partial<DocFiscal>): DocFiscal => ({
  id: 'D', side: 'purchases', date: '2027-01-05', credit: false, reversal: false, reference: 'A0031-00308151', party: 'GENEBRE DE ARGENTINA S.A.', cuit: '30-65157075-8',
  vatCondition: 'Responsable Inscripto', docType: 1, currency: 'ARS', rate: '1', total: 0, taxes: [], extras: [], ...x,
})

const MES: ImpuestosMes = {
  period: '2027-01', from: '2027-01-01', to: '2027-01-31',
  documents: [
    doc({ id: 'C1', total: 89390000, taxes: [{ vat: '21', base: 70000000, amount: 14700000 }], extras: [{ kind: 'PERC_IVA', jurisdiction: '', amount: 2100000 }, { kind: 'PERC_IIBB', jurisdiction: 'CABA', amount: 2100000 }, { kind: 'PERC_IIBB', jurisdiction: 'Buenos Aires', amount: 490000 }] }),
    doc({ id: 'C2', date: '2027-01-08', reference: 'A0031-00308152', total: 12310000, taxes: [{ vat: '21', base: 10000000, amount: 2100000 }], extras: [{ kind: 'PERC_IIBB', jurisdiction: 'Buenos Aires', amount: 210000 }] }),
    doc({ id: 'NC', date: '2027-01-09', credit: true, reference: 'A0032-00020956', total: -1231000, taxes: [{ vat: '21', base: -1000000, amount: -210000 }], extras: [{ kind: 'PERC_IIBB', jurisdiction: 'Buenos Aires', amount: -21000 }] }),
    doc({ id: 'V1', side: 'sales', date: '2027-01-04', reference: 'A0007-00000500', party: 'CLIENTE SA', cuit: '30-71056503-8', total: 72600000, taxes: [{ vat: '21', base: 60000000, amount: 12600000 }] }),
    doc({ id: 'V2', side: 'sales', date: '2027-01-06', reference: 'B0007-00000010', party: 'JUAN PEREZ', cuit: '20-11111111-2', vatCondition: 'Consumidor Final', total: 12100000, taxes: [{ vat: '21', base: 10000000, amount: 2100000 }] }),
  ],
  retentions: [
    { op: 'R1', date: '2027-01-10', number: '0001-00013200', party: 'CLIENTE SA', cuit: '30-71056503-8', side: 'suffered', kind: 'RET_IIBB', jurisdiction: 'Santa Fe', certificate: '0001-51770', regime: '', amount: 300000, total: 72600000 },
    { op: 'R1', date: '2027-01-10', number: '0001-00013200', party: 'CLIENTE SA', cuit: '30-71056503-8', side: 'suffered', kind: 'RET_IVA', jurisdiction: '', certificate: '910481900', regime: '', amount: 500000, total: 72600000 },
    { op: 'O1', date: '2027-01-12', number: '0001-00005600', party: 'TURBIGAS S A', cuit: '30-68592116-9', side: 'issued', kind: 'RET_GCIAS', jurisdiction: '', certificate: '906', regime: '78', amount: 181000, total: 11217000 },
  ],
  sifere: { status: 'READY', errors: [], files: [{ name: 'RetencionesIIBB_SIFERE_2027-01.txt', text: 'x\r\n', records: 1 }, { name: 'PercepcionesIIBB_SIFERE_2027-01.txt', text: 'a\r\nb\r\n', records: 2 }] },
  iva: { status: 'READY', errors: [], files: [{ name: 'LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt', text: 'COMPAÑIA\r\n', records: 1 }, { name: 'LIBRO_IVA_DIGITAL_VENTAS_ALICUOTAS.txt', text: '', records: 0 }, { name: 'LIBRO_IVA_DIGITAL_COMPRAS_CBTE.txt', text: '', records: 0 }, { name: 'LIBRO_IVA_DIGITAL_COMPRAS_ALICUOTAS.txt', text: '', records: 0 }] },
}

describe('impuestos del mes', () => {
  it('agrupa la condición de IVA y parte la referencia', () => {
    expect(condicionIva('Responsable Inscripto')).toBe('RI')
    expect(condicionIva('Monotributista')).toBe('MONO')
    expect(condicionIva('Consumidor Final')).toBe('CF')
    expect(condicionIva('Exento')).toBe('CF')
    expect(condicionIva('')).toBe('OTROS')
    expect(['RESPONSABLE_INSCRIPTO', 'Resp. Insc.', 'MONOTRIBUTO', 'CONSUMIDOR_FINAL', 'EXENTO', 'NO_RESPONSABLE', 'RESPONSABLE_NO_INSCRIPTO', 'CLIENTE_EXTERIOR'].map(condicionIva)).toEqual(['RI', 'RI', 'MONO', 'CF', 'CF', 'OTROS', 'OTROS', 'OTROS'])
    expect(partirReferencia('A0007-00000266')).toEqual({ letra: 'A', numero: '0007-00000266' })
    expect(partirReferencia('25040-57708200')).toEqual({ letra: '', numero: '25040-57708200' })
  })

  it('completa la condición de IVA que el motor no guarda: cliente por CUIT, proveedor por letra', () => {
    const sin: ImpuestosMes = { ...MES, documents: [doc({ id: 'A', vatCondition: '' }), doc({ id: 'C', vatCondition: '', reference: 'C00002-00008109' }), doc({ id: 'V', side: 'sales', vatCondition: '', cuit: '20-11111111-2', reference: 'B0007-00000010' }), doc({ id: 'X', side: 'sales', vatCondition: '', cuit: '30-99999999-9' })] }
    const r = completarCondiciones(sin, new Map([['20111111112', 'CONSUMIDOR_FINAL']]))
    expect(r.documents.map((x) => condicionIva(x.vatCondition))).toEqual(['RI', 'MONO', 'CF', 'OTROS'])
  })

  it('resume el IVA y las percepciones y retenciones de IIBB por jurisdicción', () => {
    const r = resumenImpuestos(MES)
    expect(r.mes).toBe('Enero 2027')
    expect(r.iva).toEqual({ debito: 14700000, credito: 16590000, saldoTecnico: -1890000, retenciones: 500000, percepciones: 2100000, saldo: -4490000 })
    expect(r.percepcionesIibb).toEqual([
      { jurisdiccion: 'Buenos Aires', importe: 679000, cantidad: 3 },
      { jurisdiccion: 'CABA', importe: 2100000, cantidad: 1 },
    ])
    expect(r.retencionesIibb).toEqual([{ jurisdiccion: 'Santa Fe', importe: 300000, cantidad: 1 }])
    expect(r.retenciones.find((x) => x.titulo === 'Retenciones de Ganancias emitidas')).toMatchObject({ importe: 181000, cantidad: 1 })
    expect(r.archivos.map((a) => a.nombre)).toEqual([
      'RetencionesIIBB_SIFERE_2027-01.txt', 'PercepcionesIIBB_SIFERE_2027-01.txt',
      'LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt', 'LIBRO_IVA_DIGITAL_VENTAS_ALICUOTAS.txt', 'LIBRO_IVA_DIGITAL_COMPRAS_CBTE.txt', 'LIBRO_IVA_DIGITAL_COMPRAS_ALICUOTAS.txt',
      'PercIIBBSufridas_01-2027.xlsx', 'RetIIBBSufridas_01-2027.xlsx', 'Reporte Unificado 01-2027.xlsx',
    ])
    expect(r.archivos.every((a) => a.listo)).toBe(true)
  })

  it('el Excel de percepciones de IIBB lleva el total de cada jurisdicción', () => {
    const filas = hojaPercepcionesIibb(MES).filas
    expect(filas[4]).toEqual(['Fecha Factura', 'Nro. Factura', 'Razón Social', 'CUIT', 'Total Factura', 'Jurisdicción', 'Importe Percibido'])
    expect(filas[5]).toEqual(['2027-01-05', '0031-00308151', 'GENEBRE DE ARGENTINA S.A.', '30-65157075-8', 893900, 'Buenos Aires', 4900])
    expect(filas[7]).toEqual(['2027-01-09', '0032-00020956', 'GENEBRE DE ARGENTINA S.A.', '30-65157075-8', -12310, 'Buenos Aires', -210])
    expect(filas[8]).toEqual([null, null, null, null, null, 'Total Buenos Aires', 6790])
    expect(filas.find((f) => f[5] === 'Total CABA')?.[6]).toBe(21000)
    expect(filas.at(-1)).toEqual([null, null, null, null, null, 'Total', 27790])
  })

  it('muestra el CUIT con guiones aunque el motor lo tenga sin ellos', () => {
    const mes: ImpuestosMes = { ...MES, documents: [doc({ id: 'C1', cuit: '30651570758', total: 100, extras: [{ kind: 'PERC_IIBB', jurisdiction: 'CABA', amount: 100 }] })] }
    expect(hojaPercepcionesIibb(mes).filas[5][3]).toBe('30-65157075-8')
    expect(hojaIva(mes, 'purchases').filas[5][4]).toBe('30-65157075-8')
  })

  it('el Excel de retenciones de IIBB lleva el certificado y el total por jurisdicción', () => {
    const filas = hojaRetencionesIibb(MES).filas
    expect(filas[5]).toEqual(['2027-01-10', '0001-00013200', 'CLIENTE SA', '30-71056503-8', 726000, 'Santa Fe', '0001-51770', 3000])
    expect(filas[6]).toEqual([null, null, null, null, null, null, 'Total Santa Fe', 3000])
  })

  it('el IVA compras abre un renglón por jurisdicción y pone el total en el primero', () => {
    const filas = hojaIva(MES, 'purchases').filas
    expect(filas[5]).toEqual(['2027-01-05', '2027-01-05', 'FAC-A', '0031-00308151', '30-65157075-8', 'GENEBRE DE ARGENTINA S.A.', 'Resp. Insc.', 700000, 21, 147000, 'CABA', 21000, 21000, 893900])
    expect(filas[6]).toEqual(['2027-01-05', '2027-01-05', 'FAC-A', '0031-00308151', '30-65157075-8', 'GENEBRE DE ARGENTINA S.A.', 'Resp. Insc.', null, null, null, 'Buenos Aires', 4900, null, null])
    expect(filas[8][2]).toBe('NCC-A')
    expect(filas[9]).toEqual(['Totales', null, null, null, null, null, null, 790000, null, 165900, null, 27790, 21000, 1004690])
  })

  it('el IVA ventas separa por condición y el resumen llega al saldo de la DDJJ', () => {
    const ventas = hojaIva(MES, 'sales').filas
    expect(ventas[5].slice(0, 3)).toEqual(['2027-01-04', 'FAV-A', '0007-00000500'])
    expect(ventas.find((f) => f[0] === 'Total Responsables Inscriptos')?.[3]).toBe(600000)
    expect(ventas.find((f) => f[0] === 'Total Consumidor Final / Exentos')?.[3]).toBe(100000)
    const resumen = hojaResumenIva(MES).filas
    expect(resumen.find((f) => f[0] === 'Total primer párrafo (saldo técnico)')?.[4]).toBe(-18900)
    expect(resumen.find((f) => String(f[0]).startsWith('Saldo DDJJ'))?.[4]).toBe(-44900)
  })

  it('arma los archivos: TXT en latin1 y Excel con sus hojas', async () => {
    expect(hojasUnificado(MES).map((h) => h.nombre)).toEqual(['Iva Ventas', 'Iva Compras', 'IVA Sufridas', 'IIBB Sufridas', 'SUSS Sufridas', 'Ganancias Sufridas', 'IIBB Emitidas', 'Ganancias Emitidas', 'Resumen IVA'])
    const txt = await armarArchivo(MES, 'txt:LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt')
    expect([...txt!.contenido]).toEqual([...Buffer.from('COMPAÑIA\r\n', 'latin1')])
    const xlsx = await armarArchivo(MES, 'xlsx:unificado')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(xlsx!.contenido as unknown as ArrayBuffer)
    expect(wb.worksheets).toHaveLength(9)
    expect(wb.getWorksheet('Iva Compras')!.getCell('N6').value).toBe(893900)
    expect(await armarArchivo(MES, 'xlsx:no-existe')).toBeNull()
  })

  it('"Bajar todos" arma un ZIP con cada archivo listo del mes', async () => {
    const zip = await armarZip(MES)
    expect(zip!.nombre).toMatch(/^Impuestos \d{2}-\d{4}\.zip$/)
    const dentro = Object.keys((await JSZip.loadAsync(zip!.contenido)).files).sort()
    expect(dentro).toEqual(archivosDelMes(MES).filter((x) => x.listo).map((x) => x.nombre).sort())
  })

  it('si al Libro IVA Digital le faltan datos, avisa y no ofrece esos TXT', async () => {
    const mes: ImpuestosMes = { ...MES, iva: { status: 'MISSING_DATA', errors: [{ id: 'C1', reference: 'A0031-00308151', error: 'CUIT faltante' }], files: [] } }
    const pendientes = archivosDelMes(mes).filter((a) => !a.listo)
    expect(pendientes.map((a) => a.nombre)).toEqual(['LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt', 'LIBRO_IVA_DIGITAL_VENTAS_ALICUOTAS.txt', 'LIBRO_IVA_DIGITAL_COMPRAS_CBTE.txt', 'LIBRO_IVA_DIGITAL_COMPRAS_ALICUOTAS.txt'])
    expect(resumenImpuestos(mes).avisos).toEqual(['Libro IVA Digital: A0031-00308151 — CUIT faltante'])
    expect(await armarArchivo(mes, 'txt:LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt')).toBeNull()
  })
})
