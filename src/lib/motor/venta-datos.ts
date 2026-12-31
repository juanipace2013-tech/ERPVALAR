/**
 * Traduce un comprobante de VENTA del ERP (factura, nota de débito o nota de
 * crédito, ya con CAE) a la operación que entiende el motor contable.
 *
 * Solo armado de datos: no toca la base ni la red (lo usa ./ventas.ts y los
 * tests). Mismas reglas que el importador del motor (importar-colppy.js,
 * saleOperations), que ya se validó al centavo en la corrida en paralelo.
 *
 * Unidades del motor: importes en centavos enteros, cantidades en milésimas,
 * descuentos en centésimas de punto, tipo de cambio como texto, fechas
 * AAAA-MM-DD, IVA '21' | '10.5' | '27' | '0'.
 */
import { renglonesVentaLab, type RenglonVentaLab } from '@/lib/contabilidad/renglones-venta-lab'
import type { OperacionMotor } from './cliente'

/** Estados del registro en el motor (se guardan en Invoice.colppySyncStatus) */
export const MOTOR_OK = 'MOTOR_OK'
export const MOTOR_PENDIENTE = 'MOTOR_PENDIENTE'
export const MOTOR_ERROR = 'MOTOR_ERROR'
export const ESTADOS_MOTOR = [MOTOR_OK, MOTOR_PENDIENTE, MOTOR_ERROR]
export const esEstadoMotor = (s: string | null | undefined) => !!s && ESTADOS_MOTOR.includes(s)

/** Cuenta de ingresos para renglones sin artículo y NC por importe (Ventas del plan del motor) */
export function cuentaVentasMotor(): string {
  return (process.env.MOTOR_CUENTA_VENTAS || '').trim() || '410100'
}

/** "Diferencia de Cambio" del plan del motor: renglón de una nota de débito por diferencia de cambio */
export function cuentaDiferenciaCambioMotor(): string {
  return (process.env.MOTOR_CUENTA_DIFERENCIA_CAMBIO || '').trim() || '541004'
}

/** Pasivo "Anticipo de Clientes" del plan del motor: renglones de una factura de anticipo */
export function cuentaAnticipoClientesMotor(): string {
  return (process.env.MOTOR_CUENTA_ANTICIPO_CLIENTES || '').trim() || '216100'
}

export interface FacturaParaMotor {
  id: string
  invoiceNumber: string
  transactionType: string
  currency: string
  exchangeRate: unknown
  subtotal: unknown
  taxAmount: unknown
  total: unknown
  issueDate: Date
  dueDate: Date
  cae: string | null
  caeExpiration?: Date | null
  pointOfSale: number | null
  cbteTipo: number | null
  cbteNumero: number | null
  docTipo: number | null
  docNro: string | null
  notes?: string | null
  colppyPayload?: unknown
  customer: { id: string; name: string; businessName?: string | null; cuit?: string | null }
  items: Array<{
    sku?: string | null
    product?: { sku: string } | null
    description?: string | null
    quantity: unknown
    unitPrice: unknown
    discount: unknown
    taxRate: unknown
    subtotal: unknown
    lineaFactura?: number | null
    cuentaContable?: string | null
  }>
}

type LineaArticulo = { article: string; vat?: string; quantity: number; price: number; discount: number }
type LineaCuenta = { account: string; name: string; vat: string; quantity: number; price: number; discount: number }
export type LineaMotor = LineaArticulo | LineaCuenta

const num = (v: unknown) => Number(v ?? 0) || 0
const centavos = (v: unknown) => Math.round(num(v) * 100)
const soloDigitos = (v: unknown) => String(v ?? '').replace(/\D/g, '')

const fmtAR = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' })
/** Fecha del comprobante en hora de Argentina (una factura de las 22:30 del 31 es del 31) */
export const fechaMotor = (d: Date) => fmtAR.format(d)

const ALICUOTAS: Record<string, string> = { '21': '21', '10.5': '10.5', '27': '27', '0': '0' }
function claveIva(alicuota: number, numero: string): string {
  const k = ALICUOTAS[String(alicuota)]
  if (!k) throw new Error(`Alícuota de IVA no admitida en ${numero}: ${alicuota}`)
  return k
}

/** Id de la operación en el motor: estable, es la clave de idempotencia */
export const idVentaMotor = (invoiceNumber: string) => `ERP-${invoiceNumber}`
/** Id de la aplicación de una NC a su factura */
export const idAplicacionNcMotor = (ncNumber: string) => `ERP-${ncNumber}-APL`

/**
 * Ficha del cliente en el motor.
 *   - Con CUIT/CUIL (11 dígitos): C-<CUIT>, igual que la apertura y los cobros.
 *   - Sin CUIT (consumidor final, cliente del exterior): C-ERP-<id del cliente
 *     en el ERP>. Es estable y hay una ficha por cliente.
 */
export function idClienteMotor(c: { id: string; cuit?: string | null }): string {
  const d = soloDigitos(c.cuit)
  return d.length === 11 ? `C-${d}` : `C-ERP-${c.id}`
}

export function fichaClienteMotor(c: FacturaParaMotor['customer']): { id: string; kind: 'CUSTOMER'; name: string; tax_id?: string } {
  const d = soloDigitos(c.cuit)
  const name = (c.businessName || c.name || '').trim().slice(0, 120) || 'Cliente sin nombre'
  return { id: idClienteMotor(c), kind: 'CUSTOMER', name, ...(d.length === 11 ? { tax_id: `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}` } : {}) }
}

/** Moneda y tipo de cambio del comprobante, como los pide el motor */
export function monedaMotor(f: Pick<FacturaParaMotor, 'currency' | 'exchangeRate' | 'invoiceNumber'>): { currency: 'ARS' | 'USD'; rate: string } {
  if (f.currency === 'ARS') return { currency: 'ARS', rate: '1' }
  if (f.currency !== 'USD') throw new Error(`Moneda no admitida por el motor contable en ${f.invoiceNumber}: ${f.currency}`)
  const tc = num(f.exchangeRate)
  if (!(tc > 0)) throw new Error(`${f.invoiceNumber} está en dólares y no tiene tipo de cambio guardado`)
  return { currency: 'USD', rate: String(tc) }
}

/** Datos fiscales del comprobante (los necesita el Libro IVA Digital del motor) */
export function fiscalMotor(f: FacturaParaMotor): Record<string, unknown> {
  if (!f.cbteTipo || !f.pointOfSale || !f.cbteNumero || !f.cae) {
    throw new Error(`${f.invoiceNumber} no tiene completos los datos de ARCA (tipo, punto de venta, número, CAE)`)
  }
  const doc = soloDigitos(f.docNro)
  // Factura E (19), ND E (20), NC E (21): operación de exportación
  const exportacion = [19, 20, 21].includes(f.cbteTipo)
  return {
    docType: f.cbteTipo,
    pointOfSale: f.pointOfSale,
    number: String(f.cbteNumero),
    cae: f.cae,
    ...(f.caeExpiration ? { caeDue: fechaMotor(f.caeExpiration) } : {}),
    ...(f.docTipo != null ? { receiverDocType: f.docTipo } : {}),
    ...(f.docNro ? { receiverDoc: String(f.docNro) } : {}),
    ...((f.docTipo === 80 || f.docTipo === 86) && doc.length === 11 ? { cuit: doc } : {}),
    ...(exportacion ? { operation: 'X' } : {}),
  }
}

export interface RenglonesMotor {
  lineas: LineaMotor[]
  declared: { net: number; tax: number }
  /** SKU de los artículos que mueve el comprobante, con nombre y alícuota para darlos de alta si faltan */
  articulos: Array<{ code: string; name: string; vat: string }>
  avisos: string[]
}

/**
 * Renglones del comprobante para el motor.
 * `conArticulos=false` manda todo a la cuenta de ventas (nota de débito: no mueve stock).
 * `conIva=false` arma renglones de NC sobre una factura (el motor toma la alícuota de la factura).
 */
export function renglonesMotor(
  f: FacturaParaMotor,
  skuPorItemColppy: Map<number, string>,
  opts: { conArticulos?: boolean; ivaEnArticulos?: boolean } = {},
): RenglonesMotor {
  const conArticulos = opts.conArticulos ?? true
  const ivaEnArticulos = opts.ivaEnArticulos ?? true
  const cuenta = cuentaVentasMotor()
  const avisos: string[] = []
  const filas: RenglonVentaLab[] = renglonesVentaLab(f, skuPorItemColppy).filter((r) => r.cantidad > 0)
  const declared = { net: centavos(f.subtotal), tax: centavos(f.taxAmount) }
  const total = centavos(f.total)

  // Ventas con el precio con IVA incluido (Mercado Libre, factura B): la suma de renglones da el
  // total y no el neto. El precio se lleva a neto.
  const suma = filas.reduce((s, r) => s + centavos(r.subtotal), 0)
  const tolSuma = 1 + filas.reduce((s, r) => s + Math.max(1, Math.ceil(r.cantidad)), 0)
  const conIvaIncluido = filas.length > 0 && Math.abs(suma - total) <= tolSuma && Math.abs(suma - total) < Math.abs(suma - declared.net)

  const articulos = new Map<string, { code: string; name: string; vat: string }>()
  const lineas: LineaMotor[] = filas.map((r) => {
    const vat = claveIva(r.alicuota, f.invoiceNumber)
    const price = conIvaIncluido ? Math.round((r.precioUnitario * 100) / (1 + r.alicuota / 100)) : centavos(r.precioUnitario)
    const base = { quantity: Math.round(r.cantidad * 1000), price, discount: Math.round(r.dtoPct * 100) }
    // Factura de anticipo: el renglón va al pasivo Anticipo de Clientes, sin artículo ni stock
    if (r.cuenta === 'ANTICIPO_CLIENTES') {
      return { account: cuentaAnticipoClientesMotor(), name: (r.descripcion || f.invoiceNumber).trim().slice(0, 200) || f.invoiceNumber, vat, ...base }
    }
    // Nota de débito por diferencia de cambio: a la cuenta de diferencias de cambio
    if (r.cuenta === 'DIFERENCIA_CAMBIO') {
      return { account: cuentaDiferenciaCambioMotor(), name: (r.descripcion || f.invoiceNumber).trim().slice(0, 200) || f.invoiceNumber, vat, ...base }
    }
    const sku = conArticulos ? r.sku.trim() : ''
    if (sku) {
      if (!articulos.has(sku)) articulos.set(sku, { code: sku, name: (r.descripcion || sku).slice(0, 200), vat })
      return ivaEnArticulos ? { article: sku, vat, ...base } : { article: sku, ...base }
    }
    if (conArticulos) avisos.push(`"${(r.descripcion || '').slice(0, 60)}" no tiene artículo: va a ventas sin mover stock`)
    return { account: cuenta, name: (r.descripcion || f.invoiceNumber).trim().slice(0, 200) || f.invoiceNumber, vat, ...base }
  })

  // Descuento general de la cotización: los renglones están a precio de lista y el neto con CAE
  // trae el descuento. Los precios se llevan a la proporción del neto (el centavo lo cierra `declared`).
  if (!conIvaIncluido && lineas.length && declared.net > 0) {
    const bruto = lineas.reduce((s, l) => s + Math.round(((l.price * l.quantity) / 1000) * (10000 - l.discount) / 10000), 0)
    const tol = 1 + lineas.reduce((s, l) => s + Math.max(1, Math.ceil(l.quantity / 1000)), 0)
    if (bruto - declared.net > tol && declared.net / bruto >= 0.5) {
      const ratio = declared.net / bruto
      for (const l of lineas) l.price = Math.round(l.price * ratio)
    }
  }
  return { lineas, declared, articulos: [...articulos.values()], avisos }
}

/** Factura o nota de débito de venta */
export function operacionFacturaMotor(
  f: FacturaParaMotor,
  skuPorItemColppy: Map<number, string>,
  opts: { origenNd?: string | null } = {},
): { op: OperacionMotor; articulos: RenglonesMotor['articulos']; avisos: string[] } {
  const debito = f.transactionType === 'DEBIT_NOTE'
  const r = renglonesMotor(f, skuPorItemColppy, { conArticulos: !debito })
  if (!r.lineas.length) throw new Error(`${f.invoiceNumber} no tiene renglones para registrar en el motor contable`)
  const { currency, rate } = monedaMotor(f)
  const date = fechaMotor(f.issueDate)
  const vto = fechaMotor(f.dueDate)
  const nombre = (f.customer.businessName || f.customer.name || '').slice(0, 80)
  return {
    op: {
      id: idVentaMotor(f.invoiceNumber),
      kind: 'invoice',
      data: {
        party: idClienteMotor(f.customer),
        date,
        due: vto < date ? date : vto,
        currency,
        rate,
        reference: f.invoiceNumber,
        lines: r.lineas,
        declared: r.declared,
        ...(debito ? { debit: true, ...(opts.origenNd ? { origin: opts.origenNd } : {}) } : {}),
        description: `${debito ? 'Nota de débito' : 'Factura'} ${f.invoiceNumber} · ${nombre}`.slice(0, 200),
        fiscal: fiscalMotor(f),
      },
    },
    articulos: r.articulos,
    avisos: r.avisos,
  }
}

/** ¿La NC devuelve mercadería? (total o por unidades; la NC por importe no) */
export function ncDevuelveMercaderia(nc: FacturaParaMotor): boolean {
  const m = /^Nota de crédito (TOTAL|POR UNIDADES|PARCIAL)/.exec(nc.notes ?? '')
  if (m) return m[1] !== 'PARCIAL'
  return nc.items.some((i) => !!(i.sku || i.product?.sku) || i.lineaFactura != null)
}

/**
 * Nota de crédito SOBRE una factura que el motor tiene con renglones: lleva los
 * renglones devueltos y, si vuelve mercadería, la reingresa al stock al costo
 * con que salió.
 */
export function operacionNcSobreFacturaMotor(
  nc: FacturaParaMotor,
  documentoMotor: string,
  skuPorItemColppy: Map<number, string>,
): { op: OperacionMotor; avisos: string[] } {
  const r = renglonesMotor(nc, skuPorItemColppy, { ivaEnArticulos: false })
  if (!r.lineas.length) throw new Error(`${nc.invoiceNumber} no tiene renglones para registrar en el motor contable`)
  const { rate } = monedaMotor(nc)
  return {
    op: {
      id: idVentaMotor(nc.invoiceNumber),
      kind: 'invoiceCredit',
      data: {
        document: documentoMotor,
        date: fechaMotor(nc.issueDate),
        reference: nc.invoiceNumber,
        rate,
        restock: r.lineas.some((l) => 'article' in l),
        lines: r.lineas,
        reason: `Nota de crédito ${nc.invoiceNumber} (ERP)`,
        declared: r.declared,
        fiscal: fiscalMotor(nc),
      },
    },
    avisos: r.avisos,
  }
}

/**
 * Nota de crédito SIN factura de origen en el motor (por importe, o sobre una
 * factura anterior al corte): va a la cuenta de ventas, un renglón por
 * alícuota, y se aplica después al comprobante con allocateCredit.
 */
export function operacionNcPorImporteMotor(nc: FacturaParaMotor, opts: { anticipo?: boolean } = {}): { op: OperacionMotor } {
  // NC de una factura de anticipo: revierte el pasivo Anticipo de Clientes, no Ventas
  const cuenta = opts.anticipo ? cuentaAnticipoClientesMotor() : cuentaVentasMotor()
  const { currency, rate } = monedaMotor(nc)
  const declared = { net: centavos(nc.subtotal), tax: centavos(nc.taxAmount) }
  const nombre = `Nota de crédito ${nc.invoiceNumber}`
  let lines: LineaCuenta[]
  // Una sola alícuota que cierre con el IVA del CAE (lo normal)
  const unica = [21, 10.5, 27, 0].find((a) => Math.abs(Math.round((declared.net * a) / 100) - declared.tax) <= 1)
  if (unica !== undefined) {
    lines = [{ account: cuenta, name: nombre, vat: ALICUOTAS[String(unica)], quantity: 1000, price: declared.net, discount: 0 }]
  } else {
    // Varias alícuotas: el neto de cada una sale de los renglones de la NC
    const porIva = new Map<string, number>()
    for (const it of nc.items) {
      const vat = claveIva(num(it.taxRate), nc.invoiceNumber)
      porIva.set(vat, (porIva.get(vat) ?? 0) + centavos(it.subtotal))
    }
    if (porIva.size < 2) throw new Error(`El IVA de ${nc.invoiceNumber} no cierra con ninguna alícuota: registrar la nota de crédito a mano en el motor contable`)
    lines = [...porIva].map(([vat, neto]) => ({ account: cuenta, name: `${nombre} (IVA ${vat} %)`, vat, quantity: 1000, price: neto, discount: 0 }))
  }
  return {
    op: {
      id: idVentaMotor(nc.invoiceNumber),
      kind: 'invoiceCredit',
      data: {
        party: idClienteMotor(nc.customer),
        currency,
        date: fechaMotor(nc.issueDate),
        reference: nc.invoiceNumber,
        rate,
        restock: false,
        lines,
        reason: `Nota de crédito ${nc.invoiceNumber} (ERP)`,
        declared,
        fiscal: fiscalMotor(nc),
      },
    },
  }
}

/** "0007-00000123" a partir del número del ERP ("A-0007-00000123", "NCA-0007-…") */
export function numeroSinLetra(invoiceNumber: string): string | null {
  const m = /(\d{4,5})-(\d{8})\s*$/.exec(invoiceNumber)
  return m ? `${m[1].padStart(4, '0')}-${m[2]}` : null
}

/**
 * Comprobante de apertura (saldo al corte) de una factura anterior al corte.
 * La apertura guarda la referencia como "<id tercero> <TIPO> <número>".
 * Devuelve null si no hay o si hay más de uno con ese número.
 */
export function documentoDeApertura(
  documentos: Array<{ id: string; reference: string | null; kind: string }>,
  invoiceNumber: string,
): string | null {
  const nro = numeroSinLetra(invoiceNumber)
  if (!nro) return null
  const sinCeros = (s: string) => s.replace(/^0+/, '')
  const [pv, n] = nro.split('-')
  const iguales = documentos.filter((d) => {
    const m = /(\d{1,5})-(\d{1,8})\s*$/.exec(String(d.reference ?? ''))
    return !!m && sinCeros(m[1]) === sinCeros(pv) && sinCeros(m[2]) === sinCeros(n)
  })
  const apertura = iguales.filter((d) => d.kind === 'opening')
  const candidatos = apertura.length ? apertura : iguales
  return candidatos.length === 1 ? candidatos[0].id : null
}

/** Texto del aviso de venta sin stock que devuelve el motor (no es un error) */
export function textoSinStock(avisos: Record<string, unknown> | null | undefined): string | null {
  const lista = (avisos as { sinStock?: Array<{ article: string; vende: number; habia: number }> } | null | undefined)?.sinStock
  if (!Array.isArray(lista) || !lista.length) return null
  const u = (milesimas: number) => String(Math.round(Number(milesimas) || 0) / 1000).replace('.', ',')
  return `Sin stock en la contabilidad (queda negativo): ${lista.map((s) => `${s.article} (vende ${u(s.vende)}, había ${u(s.habia)})`).join('; ')}`
}
