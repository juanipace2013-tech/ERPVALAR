/**
 * Inventario valuado a costo de reposición: cada artículo con existencia,
 * valuado a lo que cuesta reponerlo hoy, al tipo de cambio de la fecha elegida.
 *
 * Orden de fuentes por artículo:
 *  1. Precio de lista en dólares menos el descuento de compra de la marca
 *     (regla de Santiago, 30/12/2026: GENEBRE 30 %, WINTERS 65 %, JMH/CENI 35 %, FITTINOX 40 %,
 *     BERMAD 35 % por ser de Todoválvulas). DANFOSS (Cavalieri/BMS) no tiene
 *     regla: sale de la última factura.
 *  2. Costo en dólares cargado en el artículo (Todoválvulas y otras listas ya
 *     cargadas con su descuento).
 *  3. Última factura de compra cargada en el ERP: precio en pesos → dólares al
 *     tipo de cambio de esa fecha → pesos al tipo de cambio de cierre.
 *  4. Sin dato: queda al costo contable y se informa aparte, para que nadie
 *     tome el total como reposición completa.
 *
 * Funciones puras: los datos los junta `reposicion-datos.ts`.
 */
import ExcelJS from 'exceljs'
import { cotizacionDeFecha, type Cotizacion } from '@/lib/motor/bimonetario'

export type OrigenCosto = 'LISTA' | 'COSTO' | 'COMPRA' | 'SIN_DATO'
export const ORIGENES: OrigenCosto[] = ['LISTA', 'COSTO', 'COMPRA', 'SIN_DATO']

/** Descuento de compra sobre la lista en dólares, por marca (en %) */
export const DESCUENTO_COMPRA: Record<string, number> = { GENEBRE: 30, WINTERS: 65, JMH: 35, CENI: 35, FITTINOX: 40, BERMAD: 35 }

export interface ArticuloStock {
  sku: string
  nombre: string
  marca: string | null
  /** Unidades en existencia */
  cantidad: number
  /** Costo contable unitario en pesos (histórico); null si no se conoce */
  costoContable: number | null
  /** Costo en dólares cargado en el artículo */
  costoUsd: number | null
  /** Precio de lista en dólares */
  listaUsd: number | null
}

export interface UltimaCompra {
  /** AAAA-MM-DD */
  fecha: string
  /** Precio unitario neto de IVA, en la moneda de la factura */
  precio: number
  moneda: string
  /** Tipo de cambio de la factura (solo si no es en pesos) */
  tc: number
  comprobante: string
}

export interface FilaReposicion {
  sku: string
  nombre: string
  marca: string
  cantidad: number
  origen: OrigenCosto
  /** Dato del que sale el costo: "FC A00031-00293139 del 12/11/2026" o "Costo de lista" */
  detalle: string
  costoUsd: number | null
  costoReposicion: number | null
  valorReposicion: number
  costoContable: number | null
  valorContable: number
  diferencia: number
}

export interface InventarioReposicion {
  fecha: string
  tc: number
  /** Fecha de la cotización usada (puede ser anterior a `fecha`) */
  tcDeFecha: string
  /** De dónde salen cantidades y costo contable */
  fuente: 'MOTOR' | 'ERP'
  filas: FilaReposicion[]
  totales: {
    articulos: number
    valorReposicion: number
    valorContable: number
    diferencia: number
    valorUsd: number
    porOrigen: Record<OrigenCosto, { articulos: number; valorReposicion: number; valorContable: number }>
  }
  avisos: string[]
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const fechaAr = (iso: string) => iso.split('-').reverse().join('/')

export function armarInventarioReposicion(
  articulos: ArticuloStock[],
  compras: Map<string, UltimaCompra>,
  cotizaciones: Cotizacion[],
  fecha: string,
  fuente: 'MOTOR' | 'ERP'
): InventarioReposicion {
  const cots = cotizaciones.filter((c) => c.tc > 0).sort((a, b) => a.fecha.localeCompare(b.fecha))
  const cierre = cotizacionDeFecha(fecha, cots)
  if (!cierre) throw new Error('No hay ninguna cotización del dólar cargada')
  const avisos: string[] = []
  if (cierre.deFecha !== fecha) avisos.push(`No hay cotización del ${fechaAr(fecha)}: se usó la del ${fechaAr(cierre.deFecha)}.`)

  const filas: FilaReposicion[] = []
  for (const a of articulos) {
    if (!(a.cantidad > 0)) continue
    const compra = compras.get(a.sku)
    let origen: OrigenCosto = 'SIN_DATO'
    let detalle = 'Sin lista, costo ni compra: queda al costo contable'
    let costoUsd: number | null = null
    const dto = DESCUENTO_COMPRA[(a.marca || '').trim().toUpperCase()]
    if (dto != null && a.listaUsd && a.listaUsd > 0) {
      costoUsd = a.listaUsd * (1 - dto / 100)
      origen = 'LISTA'
      detalle = `Lista USD ${a.listaUsd.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} menos ${dto} %`
    } else if (a.costoUsd && a.costoUsd > 0) {
      costoUsd = a.costoUsd
      origen = 'COSTO'
      detalle = 'Costo en dólares cargado en el artículo'
    } else if (compra && compra.precio > 0) {
      const enPesos = compra.moneda === 'ARS'
      const tcCompra = enPesos ? cotizacionDeFecha(compra.fecha, cots)?.tc ?? 0 : 1
      if (tcCompra > 0) {
        costoUsd = enPesos ? compra.precio / tcCompra : compra.precio
        origen = 'COMPRA'
        detalle = `${compra.comprobante} del ${fechaAr(compra.fecha)}`
      }
    }
    const costoReposicion = costoUsd == null ? a.costoContable : r2(costoUsd * cierre.tc)
    const valorContable = r2(a.cantidad * (a.costoContable ?? 0))
    const valorReposicion = r2(a.cantidad * (costoReposicion ?? 0))
    filas.push({
      sku: a.sku,
      nombre: a.nombre,
      marca: a.marca || '',
      cantidad: a.cantidad,
      origen,
      detalle,
      costoUsd: costoUsd == null ? null : r2(costoUsd),
      costoReposicion,
      valorReposicion,
      costoContable: a.costoContable,
      valorContable,
      diferencia: r2(valorReposicion - valorContable),
    })
  }
  filas.sort((x, y) => y.valorReposicion - x.valorReposicion || x.sku.localeCompare(y.sku))

  const porOrigen: InventarioReposicion['totales']['porOrigen'] = {
    LISTA: { articulos: 0, valorReposicion: 0, valorContable: 0 },
    COSTO: { articulos: 0, valorReposicion: 0, valorContable: 0 },
    COMPRA: { articulos: 0, valorReposicion: 0, valorContable: 0 },
    SIN_DATO: { articulos: 0, valorReposicion: 0, valorContable: 0 },
  }
  let valorUsd = 0
  for (const f of filas) {
    const o = porOrigen[f.origen]
    o.articulos += 1
    o.valorReposicion = r2(o.valorReposicion + f.valorReposicion)
    o.valorContable = r2(o.valorContable + f.valorContable)
    if (f.costoUsd != null) valorUsd += f.cantidad * f.costoUsd
  }
  const valorReposicion = r2(filas.reduce((s, f) => s + f.valorReposicion, 0))
  const valorContable = r2(filas.reduce((s, f) => s + f.valorContable, 0))
  if (porOrigen.SIN_DATO.articulos) {
    avisos.push(
      `${porOrigen.SIN_DATO.articulos} artículos no tienen precio de lista con descuento de marca, costo en dólares ni compra cargada: quedan al costo contable. El total no es reposición completa.`
    )
  }
  const sinCosto = filas.filter((f) => f.costoReposicion == null).length
  if (sinCosto) avisos.push(`${sinCosto} artículos con existencia no tienen ningún costo: suman cero.`)

  return {
    fecha,
    tc: cierre.tc,
    tcDeFecha: cierre.deFecha,
    fuente,
    filas,
    totales: { articulos: filas.length, valorReposicion, valorContable, diferencia: r2(valorReposicion - valorContable), valorUsd: r2(valorUsd), porOrigen },
    avisos,
  }
}

export const ORIGEN: Record<OrigenCosto, string> = { LISTA: 'Lista menos descuento', COSTO: 'Costo en dólares', COMPRA: 'Última compra', SIN_DATO: 'Sin dato' }
export const nombreExcelReposicion = (fecha: string) => `Inventario a reposicion ${fecha.split('-').reverse().join('-')}.xlsx`

export async function excelReposicion(inv: InventarioReposicion): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Inventario')
  ws.addRow(['VAL ARG S.R.L. - Inventario valuado a costo de reposición'])
  ws.addRow([`Fecha: ${fechaAr(inv.fecha)}`, '', `Tipo de cambio: ${inv.tc} (BNA ${fechaAr(inv.tcDeFecha)})`])
  ws.addRow([`Cantidades y costo contable: ${inv.fuente === 'MOTOR' ? 'contabilidad propia' : 'ERP (sincronizado con Colppy)'}`])
  ws.addRow([])
  const cab = ws.addRow(['Código', 'Artículo', 'Marca', 'Cantidad', 'Origen del costo', 'Detalle', 'Costo USD', 'Costo reposición', 'Valor a reposición', 'Costo contable', 'Valor contable', 'Diferencia'])
  cab.font = { bold: true }
  for (const f of inv.filas) {
    ws.addRow([f.sku, f.nombre, f.marca, f.cantidad, ORIGEN[f.origen], f.detalle, f.costoUsd, f.costoReposicion, f.valorReposicion, f.costoContable, f.valorContable, f.diferencia])
  }
  const tot = ws.addRow(['', 'TOTAL', '', '', '', '', '', '', inv.totales.valorReposicion, '', inv.totales.valorContable, inv.totales.diferencia])
  tot.font = { bold: true }
  ws.columns.forEach((c, i) => {
    c.width = [18, 50, 14, 10, 22, 40, 12, 16, 18, 16, 18, 18][i] ?? 14
    if (i >= 6) c.numFmt = '#,##0.00'
  })
  ws.getRow(1).font = { bold: true, size: 13 }

  const res = wb.addWorksheet('Resumen')
  const c2 = res.addRow(['Origen del costo', 'Artículos', 'Valor a reposición', 'Valor contable'])
  c2.font = { bold: true }
  for (const k of ORIGENES) {
    const o = inv.totales.porOrigen[k]
    res.addRow([ORIGEN[k], o.articulos, o.valorReposicion, o.valorContable])
  }
  res.addRow(['TOTAL', inv.totales.articulos, inv.totales.valorReposicion, inv.totales.valorContable]).font = { bold: true }
  res.addRow([])
  for (const a of inv.avisos) res.addRow([a])
  res.columns.forEach((c, i) => {
    c.width = i === 0 ? 24 : 20
    if (i >= 2) c.numFmt = '#,##0.00'
  })
  return Buffer.from(await wb.xlsx.writeBuffer())
}
