/**
 * Impuestos del mes: el paquete que se le manda a la contadora para las DDJJ de
 * IVA y de Convenio Multilateral. Los datos salen del motor contable
 * (GET /api/fiscal-month) y acá se arman, con el formato que hoy saca Colppy:
 *  - los 2 TXT de SIFERE (percepciones y retenciones de IIBB, ya vienen armados)
 *  - los 4 TXT del Libro IVA Digital (ya vienen armados)
 *  - Excel de percepciones de IIBB sufridas, con total por jurisdicción
 *  - Excel de retenciones de IIBB sufridas, con total por jurisdicción
 *  - Excel "Reporte Unificado" (IVA ventas y compras, retenciones y resumen de IVA)
 * Solo lectura. Los importes del motor vienen en centavos y con signo.
 */
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { motorGet } from './cliente'

export type DocFiscal = {
  id: string
  side: 'sales' | 'purchases'
  date: string
  credit: boolean
  reversal: boolean
  reference: string
  party: string
  cuit: string
  vatCondition: string
  docType: number | string | null
  currency: string
  rate: string
  total: number
  taxes: { vat: string; base: number; amount: number }[]
  extras: { kind: string; jurisdiction: string; amount: number }[]
}

export type RetFiscal = {
  op: string
  date: string
  number: string
  party: string
  cuit: string
  side: 'suffered' | 'issued'
  kind: string
  jurisdiction: string
  certificate: string
  regime: string
  amount: number
  total: number
}

type ArchivoMotor = { name: string; text: string; records: number }

export type ImpuestosMes = {
  period: string
  from: string
  to: string
  documents: DocFiscal[]
  retentions: RetFiscal[]
  sifere: { status: string; errors: { file: string; id: string; error: string }[]; files: ArchivoMotor[] }
  iva: { status: string; errors: { id: string; reference: string; error: string }[]; files: ArchivoMotor[] }
}

export const PERIODO = /^\d{4}-(0[1-9]|1[0-2])$/
export const leerImpuestosMes = (periodo: string) => motorGet<ImpuestosMes>(`/api/fiscal-month?period=${periodo}`)

const EMPRESA = 'VAL ARG S.R.L.'
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']
const pesos = (centavos: number) => Math.round(centavos) / 100
const suma = (ns: number[]) => ns.reduce((a, b) => a + b, 0)
/** "2027-01" → "01-2027", como nombra Colppy sus archivos. */
export const mesAnio = (periodo: string) => periodo.split('-').reverse().join('-')
export const nombreMes = (periodo: string) => `${MESES[Number(periodo.slice(5)) - 1]} ${periodo.slice(0, 4)}`

type Condicion = 'RI' | 'MONO' | 'CF' | 'OTROS'
const CONDICIONES: { clave: Condicion; corto: string; largo: string }[] = [
  { clave: 'RI', corto: 'Resp. Insc.', largo: 'Responsables Inscriptos' },
  { clave: 'MONO', corto: 'Monotributo', largo: 'Monotributistas' },
  { clave: 'CF', corto: 'Cons. Final / Exento', largo: 'Consumidor Final / Exentos' },
  { clave: 'OTROS', corto: 'Otros', largo: 'Otros' },
]

/** El motor guarda la condición de IVA como texto libre: se agrupa como lo hace Colppy. */
export function condicionIva(texto: string): Condicion {
  const t = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
  if (!t.trim()) return 'OTROS'
  if (/MONO/.test(t)) return 'MONO'
  if (/FINAL|EXENT|^CF$/.test(t)) return 'CF'
  if (/NO.?RESPONSABLE|NO.?INSC|EXTERIOR/.test(t)) return 'OTROS'
  if (/RESP\w*\.?.?INSC|^RI$/.test(t)) return 'RI'
  return 'OTROS'
}
/**
 * El motor no guarda la condición de IVA de los terceros que da de alta el ERP.
 * Se completa acá: en ventas con la del cliente en el ERP (por CUIT) y en compras
 * por la letra del comprobante (A = responsable inscripto, C = monotributo).
 */
export function completarCondiciones(d: ImpuestosMes, condicionPorCuit: Map<string, string>): ImpuestosMes {
  const documents = d.documents.map((doc) => {
    if (doc.vatCondition.trim()) return doc
    if (doc.side === 'sales') return { ...doc, vatCondition: condicionPorCuit.get(doc.cuit.replace(/\D/g, '')) ?? '' }
    const letra = partirReferencia(doc.reference).letra
    return { ...doc, vatCondition: letra === 'A' || letra === 'M' ? 'RESPONSABLE_INSCRIPTO' : letra === 'C' ? 'MONOTRIBUTO' : '' }
  })
  return { ...d, documents }
}

const condicionCorta = (texto: string) => CONDICIONES.find((c) => c.clave === condicionIva(texto))!.corto

/** "A0007-00000266" → letra A y "0007-00000266". */
export function partirReferencia(ref: string): { letra: string; numero: string } {
  const m = ref.trim().match(/^([A-Z])\s*-?\s*(\d.*)$/i)
  return m ? { letra: m[1].toUpperCase(), numero: m[2] } : { letra: '', numero: ref.trim() }
}
function tipoComprobante(d: DocFiscal): string {
  const { letra } = partirReferencia(d.reference)
  const base = d.reversal ? 'ANU' : d.side === 'sales' ? (d.credit ? 'NCV' : 'FAV') : d.credit ? 'NCC' : 'FAC'
  return letra ? `${base}-${letra}` : base
}
/** CUIT con guiones, como lo muestra Colppy: 30-65157075-8 */
export function cuitConGuiones(cuit: string): string {
  const d = cuit.replace(/\D/g, '')
  return d.length === 11 ? `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}` : cuit
}
const alicuota = (vat: string) => (Number.isFinite(Number(vat)) ? Number(vat) : 0)
const deExtra = (d: DocFiscal, kind: string) => d.extras.filter((x) => x.kind === kind)
const noGravado = (d: DocFiscal) => suma(deExtra(d, 'NO_GRAVADO').map((x) => x.amount)) + suma(d.taxes.filter((t) => alicuota(t.vat) === 0).map((t) => t.base))
const gravadas = (d: DocFiscal) => d.taxes.filter((t) => alicuota(t.vat) > 0)
const porFecha = <T extends { date: string }>(xs: T[]) => [...xs].sort((a, b) => a.date.localeCompare(b.date))

// ---------------------------------------------------------------- resumen

export type TotalJurisdiccion = { jurisdiccion: string; importe: number; cantidad: number }
export type ArchivoImpuestos = { id: string; nombre: string; detalle: string; registros: number; listo: boolean }
export type ResumenImpuestos = {
  periodo: string
  mes: string
  ventas: { comprobantes: number; neto: number; iva: number }
  compras: { comprobantes: number; neto: number; iva: number }
  iva: { debito: number; credito: number; saldoTecnico: number; retenciones: number; percepciones: number; saldo: number }
  percepcionesIibb: TotalJurisdiccion[]
  retencionesIibb: TotalJurisdiccion[]
  retenciones: { titulo: string; importe: number; cantidad: number }[]
  archivos: ArchivoImpuestos[]
  avisos: string[]
}

function agrupar(filas: { jurisdiccion: string; importe: number }[]): TotalJurisdiccion[] {
  const m = new Map<string, TotalJurisdiccion>()
  for (const f of filas) {
    const j = f.jurisdiccion || 'Sin jurisdicción'
    const t = m.get(j) ?? { jurisdiccion: j, importe: 0, cantidad: 0 }
    t.importe += f.importe
    t.cantidad += 1
    m.set(j, t)
  }
  return [...m.values()].sort((a, b) => a.jurisdiccion.localeCompare(b.jurisdiccion, 'es'))
}

const percIibb = (d: ImpuestosMes) =>
  porFecha(d.documents.filter((x) => x.side === 'purchases')).flatMap((doc) => deExtra(doc, 'PERC_IIBB').map((x) => ({ doc, jurisdiccion: x.jurisdiction, importe: x.amount })))
const retDe = (d: ImpuestosMes, side: RetFiscal['side'], kind: string) => porFecha(d.retentions.filter((r) => r.side === side && r.kind === kind))

/** Saldo de la DDJJ de IVA con la misma cuenta que el "Resumen IVA" de Colppy. */
function posicionIva(d: ImpuestosMes) {
  const ivaDe = (side: DocFiscal['side']) => suma(d.documents.filter((x) => x.side === side).flatMap((x) => x.taxes.map((t) => t.amount)))
  const debito = ivaDe('sales')
  const credito = ivaDe('purchases')
  const retenciones = suma(d.retentions.filter((r) => r.side === 'suffered' && r.kind === 'RET_IVA').map((r) => r.amount))
  const percepciones = suma(d.documents.filter((x) => x.side === 'purchases').flatMap((x) => deExtra(x, 'PERC_IVA').map((e) => e.amount)))
  const saldoTecnico = debito - credito
  return { debito, credito, saldoTecnico, retenciones, percepciones, saldo: saldoTecnico - retenciones - percepciones }
}

const DETALLE_TXT: Record<string, string> = {
  PercepcionesIIBB: 'SIFERE: percepciones de IIBB sufridas (TXT)',
  RetencionesIIBB: 'SIFERE: retenciones de IIBB sufridas (TXT)',
  LIBRO_IVA_DIGITAL_VENTAS_CBTE: 'Libro IVA Digital: ventas, comprobantes (TXT)',
  LIBRO_IVA_DIGITAL_VENTAS_ALICUOTAS: 'Libro IVA Digital: ventas, alícuotas (TXT)',
  LIBRO_IVA_DIGITAL_COMPRAS_CBTE: 'Libro IVA Digital: compras, comprobantes (TXT)',
  LIBRO_IVA_DIGITAL_COMPRAS_ALICUOTAS: 'Libro IVA Digital: compras, alícuotas (TXT)',
}
const IVA_TXT = ['VENTAS_CBTE', 'VENTAS_ALICUOTAS', 'COMPRAS_CBTE', 'COMPRAS_ALICUOTAS'].map((n) => `LIBRO_IVA_DIGITAL_${n}`)
const claveTxt = (nombre: string) => nombre.replace(/\.txt$/i, '').replace(/_SIFERE.*$/, '')

export function archivosDelMes(d: ImpuestosMes): ArchivoImpuestos[] {
  const p = mesAnio(d.period)
  const txt = (f: ArchivoMotor): ArchivoImpuestos => ({ id: `txt:${f.name}`, nombre: f.name, detalle: DETALLE_TXT[claveTxt(f.name)] ?? f.name, registros: f.records, listo: true })
  const ivaListos = new Map(d.iva.files.map((f) => [claveTxt(f.name), f]))
  return [
    ...d.sifere.files.map(txt),
    ...IVA_TXT.map((clave) => {
      const f = ivaListos.get(clave)
      return f ? txt(f) : { id: `txt:${clave}.txt`, nombre: `${clave}.txt`, detalle: DETALLE_TXT[clave], registros: 0, listo: false }
    }),
    { id: 'xlsx:percepciones', nombre: `PercIIBBSufridas_${p}.xlsx`, detalle: 'Percepciones de IIBB sufridas, con total por jurisdicción (Excel)', registros: percIibb(d).length, listo: true },
    { id: 'xlsx:retenciones', nombre: `RetIIBBSufridas_${p}.xlsx`, detalle: 'Retenciones de IIBB sufridas, con total por jurisdicción (Excel)', registros: retDe(d, 'suffered', 'RET_IIBB').length, listo: true },
    { id: 'xlsx:unificado', nombre: `Reporte Unificado ${p}.xlsx`, detalle: 'IVA ventas y compras, retenciones y resumen de IVA (Excel)', registros: d.documents.length, listo: true },
  ]
}

export function resumenImpuestos(d: ImpuestosMes): ResumenImpuestos {
  const lado = (side: DocFiscal['side']) => {
    const docs = d.documents.filter((x) => x.side === side)
    return { comprobantes: docs.length, neto: suma(docs.flatMap((x) => x.taxes.map((t) => t.base))) + suma(docs.map((x) => suma(deExtra(x, 'NO_GRAVADO').map((e) => e.amount)))), iva: suma(docs.flatMap((x) => x.taxes.map((t) => t.amount))) }
  }
  const grupo = (titulo: string, side: RetFiscal['side'], kind: string) => {
    const rs = retDe(d, side, kind)
    return { titulo, importe: suma(rs.map((r) => r.amount)), cantidad: rs.length }
  }
  const avisos = [
    ...d.sifere.errors.map((e) => `SIFERE ${e.file}: ${e.id ? e.id + ' — ' : ''}${e.error}`),
    ...d.iva.errors.map((e) => `Libro IVA Digital: ${e.reference || e.id}${e.reference || e.id ? ' — ' : ''}${e.error}`),
  ]
  return {
    periodo: d.period,
    mes: nombreMes(d.period),
    ventas: lado('sales'),
    compras: lado('purchases'),
    iva: posicionIva(d),
    percepcionesIibb: agrupar(percIibb(d)),
    retencionesIibb: agrupar(retDe(d, 'suffered', 'RET_IIBB').map((r) => ({ jurisdiccion: r.jurisdiction, importe: r.amount }))),
    retenciones: [
      grupo('Retenciones de IVA sufridas', 'suffered', 'RET_IVA'),
      grupo('Retenciones de Ganancias sufridas', 'suffered', 'RET_GCIAS'),
      grupo('Retenciones de SUSS sufridas', 'suffered', 'RET_SUSS'),
      grupo('Retenciones de Ganancias emitidas', 'issued', 'RET_GCIAS'),
      grupo('Retenciones de IIBB emitidas', 'issued', 'RET_IIBB'),
    ],
    archivos: archivosDelMes(d),
    avisos,
  }
}

// ---------------------------------------------------------------- hojas

export type Celda = string | number | null
export type Hoja = { nombre: string; filas: Celda[][]; anchos: number[]; encabezado?: number }

const titulo = (t: string, d: ImpuestosMes): Celda[][] => [[t], [EMPRESA], [`Desde: ${d.from} Hasta: ${d.to}`], []]

/** Percepciones o retenciones de IIBB agrupadas por jurisdicción, con su total. */
function hojaPorJurisdiccion(nombre: string, t: string, d: ImpuestosMes, columnas: string[], filas: { jurisdiccion: string; importe: number; celdas: Celda[] }[], anchos: number[]): Hoja {
  const out: Celda[][] = [...titulo(t, d), columnas]
  const vacias = columnas.length - 2
  for (const g of agrupar(filas)) {
    for (const f of filas.filter((x) => (x.jurisdiccion || 'Sin jurisdicción') === g.jurisdiccion)) out.push(f.celdas)
    out.push([...Array(vacias).fill(null), `Total ${g.jurisdiccion}`, pesos(g.importe)])
    out.push([])
  }
  out.push([...Array(vacias).fill(null), 'Total', pesos(suma(filas.map((f) => f.importe)))])
  return { nombre, filas: out, anchos, encabezado: 5 }
}

export function hojaPercepcionesIibb(d: ImpuestosMes): Hoja {
  const filas = percIibb(d).map(({ doc, jurisdiccion, importe }) => ({
    jurisdiccion,
    importe,
    celdas: [doc.date, partirReferencia(doc.reference).numero, doc.party, cuitConGuiones(doc.cuit), pesos(doc.total), jurisdiccion || 'Sin jurisdicción', pesos(importe)] as Celda[],
  }))
  return hojaPorJurisdiccion('IIBB Sufridas', 'Percepciones Sufridas Ingresos Brutos', d, ['Fecha Factura', 'Nro. Factura', 'Razón Social', 'CUIT', 'Total Factura', 'Jurisdicción', 'Importe Percibido'], filas, [14, 18, 40, 16, 16, 22, 18])
}

export function hojaRetencionesIibb(d: ImpuestosMes, side: RetFiscal['side'] = 'suffered'): Hoja {
  const sufridas = side === 'suffered'
  const filas = retDe(d, side, 'RET_IIBB').map((r) => ({
    jurisdiccion: r.jurisdiction,
    importe: r.amount,
    celdas: [r.date, r.number, r.party, cuitConGuiones(r.cuit), pesos(r.total), r.jurisdiction || 'Sin jurisdicción', r.certificate, pesos(r.amount)] as Celda[],
  }))
  return hojaPorJurisdiccion(
    sufridas ? 'IIBB Sufridas' : 'IIBB Emitidas',
    `Retenciones ${sufridas ? 'Sufridas' : 'Emitidas'} Ingresos Brutos`,
    d,
    [sufridas ? 'Fecha Cobro' : 'Fecha Pago', sufridas ? 'Nro. Recibo' : 'Nro. OP', 'Razón Social', 'CUIT', sufridas ? 'Total Cobrado' : 'Total Pagado', 'Jurisdicción', 'Nro. Certificado', 'Importe Retenido'],
    filas,
    [14, 16, 40, 16, 16, 22, 22, 18],
  )
}

function hojaRetenciones(nombre: string, t: string, d: ImpuestosMes, side: RetFiscal['side'], kind: string): Hoja {
  const sufridas = side === 'suffered'
  const rs = retDe(d, side, kind)
  const conRegimen = !sufridas
  const filas: Celda[][] = [
    ...titulo(t, d),
    [sufridas ? 'Fecha Cobro' : 'Fecha Pago', sufridas ? 'Nro. Recibo' : 'Nro. OP', 'Razón Social', 'CUIT', sufridas ? 'Total Cobrado' : 'Total Pago', ...(conRegimen ? ['Régimen'] : []), 'Nro. Certificado', 'Importe Retenido'],
    ...rs.map((r) => [r.date, r.number, r.party, cuitConGuiones(r.cuit), pesos(r.total), ...(conRegimen ? [r.regime] : []), r.certificate, pesos(r.amount)]),
    [...Array(conRegimen ? 6 : 5).fill(null), 'Total', pesos(suma(rs.map((r) => r.amount)))],
  ]
  return { nombre, filas, anchos: conRegimen ? [14, 16, 40, 16, 16, 12, 22, 18] : [14, 16, 40, 16, 16, 22, 18], encabezado: 5 }
}

const TASAS = [2.5, 5, 10.5, 17.1, 21, 27]

/** Listado de IVA: un renglón por alícuota y por jurisdicción de IIBB; el total va en el primero. */
export function hojaIva(d: ImpuestosMes, side: DocFiscal['side']): Hoja {
  const compras = side === 'purchases'
  const docs = porFecha(d.documents.filter((x) => x.side === side))
  const encabezado = compras
    ? ['Fecha Factura', 'Fecha Contable', 'Tipo', 'Comprobante', 'CUIT/DNI', 'Razón Social', 'Condición IVA', 'Neto', '%IVA', 'IVA', 'Jurisd. IIBB', 'Perc. IIBB', 'Perc. IVA', 'Total']
    : ['Fecha', 'Tipo', 'Comprobante', 'CUIT/DNI', 'Razón Social', 'Condición IVA', 'Neto', '%IVA', 'IVA', 'Perc. IVA', 'Jurisd. IIBB', 'Perc. IIBB', 'Total']
  const filas: Celda[][] = [...titulo(`Listado Iva ${compras ? 'Compras' : 'Ventas'}`, d), encabezado]
  let neto = 0
  let iva = 0
  let pIibb = 0
  let pIva = 0
  let total = 0
  const porCondicion = new Map<Condicion, { neto: number; tasas: Map<number, number> }>(CONDICIONES.map((c) => [c.clave, { neto: 0, tasas: new Map() }]))
  let netoNoGravado = 0
  for (const doc of docs) {
    const sinIva = noGravado(doc)
    const renglones: { base: number; tasa: number; iva: number }[] = [...(sinIva ? [{ base: sinIva, tasa: 0, iva: 0 }] : []), ...gravadas(doc).map((t) => ({ base: t.base, tasa: alicuota(t.vat), iva: t.amount }))]
    const jurisdicciones = deExtra(doc, 'PERC_IIBB')
    const percIva = suma([...deExtra(doc, 'PERC_IVA'), ...deExtra(doc, 'PERC_GCIAS'), ...deExtra(doc, 'PERC_OTRAS')].map((x) => x.amount))
    const n = Math.max(renglones.length, jurisdicciones.length, 1)
    const cond = porCondicion.get(condicionIva(doc.vatCondition))!
    for (let i = 0; i < n; i++) {
      const r = renglones[i]
      const j = jurisdicciones[i]
      const primero = i === 0
      const comunes: Celda[] = [tipoComprobante(doc), partirReferencia(doc.reference).numero, cuitConGuiones(doc.cuit), doc.party, condicionCorta(doc.vatCondition), r ? pesos(r.base) : null, r ? r.tasa : null, r ? pesos(r.iva) : null]
      const iibb: Celda[] = [j ? j.jurisdiction || 'Sin jurisdicción' : null, j ? pesos(j.amount) : primero ? 0 : null]
      const percepcionIva: Celda = primero ? pesos(percIva) : null
      const totalDoc: Celda = primero ? pesos(doc.total) : null
      filas.push(compras ? [doc.date, doc.date, ...comunes, ...iibb, percepcionIva, totalDoc] : [doc.date, ...comunes, percepcionIva, ...iibb, totalDoc])
      if (r) {
        neto += r.base
        iva += r.iva
        cond.neto += r.base
        if (r.tasa) cond.tasas.set(r.tasa, (cond.tasas.get(r.tasa) ?? 0) + r.iva)
        else netoNoGravado += r.base
      }
      if (j) pIibb += j.amount
    }
    pIva += percIva
    total += doc.total
  }
  const relleno = (k: number): Celda[] => Array(k).fill(null)
  filas.push(compras ? ['Totales', ...relleno(6), pesos(neto), null, pesos(iva), null, pesos(pIibb), pesos(pIva), pesos(total)] : ['Totales', ...relleno(5), pesos(neto), null, pesos(iva), pesos(pIva), null, pesos(pIibb), pesos(total)])
  filas.push([], [])
  filas.push(['Total por Condición de IVA', null, null, 'Neto', ...TASAS.map((t) => `${t}%`), 'Total IVA'])
  const totalTasas = new Map<number, number>()
  for (const c of CONDICIONES) {
    const v = porCondicion.get(c.clave)!
    for (const t of TASAS) totalTasas.set(t, (totalTasas.get(t) ?? 0) + (v.tasas.get(t) ?? 0))
    filas.push([`Total ${c.largo}`, null, null, pesos(v.neto), ...TASAS.map((t) => pesos(v.tasas.get(t) ?? 0)), pesos(suma([...v.tasas.values()]))])
  }
  filas.push(['Totales', null, null, pesos(neto), ...TASAS.map((t) => pesos(totalTasas.get(t) ?? 0)), pesos(iva)])
  filas.push([], ['Neto No Gravado', pesos(netoNoGravado)], ['Neto Gravado', pesos(neto - netoNoGravado)], ['Total Neto', pesos(neto)])
  filas.push([], ['Totales Percepciones IIBB', pesos(pIibb)], ['Totales Percepciones IVA', pesos(pIva)])
  return { nombre: compras ? 'Iva Compras' : 'Iva Ventas', filas, anchos: compras ? [13, 13, 9, 18, 15, 38, 16, 16, 7, 15, 18, 14, 14, 16] : [13, 9, 18, 15, 38, 16, 16, 7, 15, 14, 18, 14, 16], encabezado: 5 }
}

/** Resumen para la DDJJ de IVA: débito, crédito, restituciones (notas de crédito) e ingresos directos. */
export function hojaResumenIva(d: ImpuestosMes): Hoja {
  const filas: Celda[][] = [[`${EMPRESA} - Resumen para la DDJJ de IVA`], [nombreMes(d.period)], []]
  const bloque = (t: string, docs: DocFiscal[], signo: 1 | -1) => {
    filas.push([t, 'Tasa IVA', 'Monto Neto', 'Monto IVA', 'Monto Total'])
    let neto = 0
    let iva = 0
    for (const tasa of TASAS) {
      const ts = docs.flatMap((x) => x.taxes.filter((y) => alicuota(y.vat) === tasa))
      const n = signo * suma(ts.map((y) => y.base))
      const i = signo * suma(ts.map((y) => y.amount))
      neto += n
      iva += i
      if (n || i || tasa === 21) filas.push([null, tasa, pesos(n), pesos(i), pesos(n + i)])
    }
    const sinIva = signo * suma(docs.map(noGravado))
    if (sinIva) filas.push(['No gravado o exento', 0, pesos(sinIva), null, pesos(sinIva)])
    filas.push(['Total', null, pesos(neto + sinIva), pesos(iva), pesos(neto + sinIva + iva)], [])
    return iva
  }
  const de = (side: DocFiscal['side'], resta: boolean) => d.documents.filter((x) => x.side === side && (x.credit || x.reversal) === resta)
  const debito = bloque('Débito fiscal (ventas)', de('sales', false), 1)
  const restDebito = bloque('Restitución de débito fiscal (notas de crédito emitidas)', de('sales', true), -1)
  const credito = bloque('Crédito fiscal (compras)', de('purchases', false), 1)
  const restCredito = bloque('Restitución de crédito fiscal (notas de crédito recibidas)', de('purchases', true), -1)
  const p = posicionIva(d)
  const primerParrafo = debito - restDebito - credito + restCredito
  filas.push(
    ['Total débito fiscal', null, null, null, pesos(debito)],
    ['Total restitución de débito', null, null, null, pesos(-restDebito)],
    ['Total crédito fiscal', null, null, null, pesos(-credito)],
    ['Total restitución de crédito', null, null, null, pesos(restCredito)],
    ['Total primer párrafo (saldo técnico)', null, null, null, pesos(primerParrafo)],
    [],
    ['Ingresos directos'],
    ['Retenciones de IVA sufridas', null, null, null, pesos(-p.retenciones)],
    ['Percepciones de IVA sufridas', null, null, null, pesos(-p.percepciones)],
    [],
    ['Saldo DDJJ (positivo a ingresar / negativo a favor)', null, null, null, pesos(primerParrafo - p.retenciones - p.percepciones)],
    [],
    ['No incluye saldos a favor de períodos anteriores ni otros créditos a cuenta: los completa la contadora.'],
  )
  return { nombre: 'Resumen IVA', filas, anchos: [58, 10, 18, 18, 18] }
}

export function hojasUnificado(d: ImpuestosMes): Hoja[] {
  return [
    hojaIva(d, 'sales'),
    hojaIva(d, 'purchases'),
    hojaRetenciones('IVA Sufridas', 'Retenciones Sufridas IVA', d, 'suffered', 'RET_IVA'),
    hojaRetencionesIibb(d, 'suffered'),
    hojaRetenciones('SUSS Sufridas', 'Retenciones SUSS Sufridas', d, 'suffered', 'RET_SUSS'),
    hojaRetenciones('Ganancias Sufridas', 'Retenciones Ganancias Sufridas', d, 'suffered', 'RET_GCIAS'),
    hojaRetencionesIibb(d, 'issued'),
    hojaRetenciones('Ganancias Emitidas', 'Retenciones Ganancias Emitidas', d, 'issued', 'RET_GCIAS'),
    hojaResumenIva(d),
  ]
}

// ---------------------------------------------------------------- archivos

async function libro(hojas: Hoja[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  for (const h of hojas) {
    const ws = wb.addWorksheet(h.nombre)
    h.filas.forEach((f) => ws.addRow(f))
    h.anchos.forEach((a, i) => (ws.getColumn(i + 1).width = a))
    ws.getRow(1).font = { bold: true, size: 13 }
    if (h.encabezado) ws.getRow(h.encabezado).font = { bold: true }
    ws.eachRow((row) =>
      row.eachCell((c) => {
        if (typeof c.value === 'number' && ![0, ...TASAS].includes(c.value)) c.numFmt = '#,##0.00'
        if (typeof c.value === 'string' && /^Total/.test(c.value)) row.font = { bold: true }
      }),
    )
  }
  return Buffer.from(await wb.xlsx.writeBuffer())
}

export type Descarga = { nombre: string; tipo: string; contenido: Buffer }
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Arma el archivo pedido (id de `archivosDelMes`). null si no existe o todavía no se puede armar. */
export async function armarArchivo(d: ImpuestosMes, id: string): Promise<Descarga | null> {
  const a = archivosDelMes(d).find((x) => x.id === id)
  if (!a || !a.listo) return null
  if (id.startsWith('txt:')) {
    const f = [...d.sifere.files, ...d.iva.files].find((x) => x.name === a.nombre)
    // El Libro IVA Digital se importa en ANSI: las razones sociales con ñ o acentos van en latin1.
    return f ? { nombre: a.nombre, tipo: 'text/plain; charset=iso-8859-1', contenido: Buffer.from(f.text, 'latin1') } : null
  }
  const hojas = id === 'xlsx:percepciones' ? [hojaPercepcionesIibb(d)] : id === 'xlsx:retenciones' ? [hojaRetencionesIibb(d)] : hojasUnificado(d)
  return { nombre: a.nombre, tipo: XLSX, contenido: await libro(hojas) }
}

/** Todos los archivos listos del mes en un solo ZIP (el navegador frena varias descargas seguidas). */
export async function armarZip(d: ImpuestosMes): Promise<Descarga | null> {
  const zip = new JSZip()
  let n = 0
  for (const a of archivosDelMes(d).filter((x) => x.listo)) {
    const f = await armarArchivo(d, a.id)
    if (!f) continue
    zip.file(f.nombre, f.contenido)
    n++
  }
  if (!n) return null
  return { nombre: `Impuestos ${mesAnio(d.period)}.zip`, tipo: 'application/zip', contenido: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) }
}
