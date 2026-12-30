/**
 * Arma una factura, nota de débito o nota de crédito de COMPRA para el motor
 * contable (`kind: 'purchase'` / `'purchaseCredit'`) a partir de la factura de
 * compra del ERP. Función pura.
 *
 * - Importes en centavos, cantidades en milésimas, T/C como texto.
 * - Renglón con artículo (SKU del producto vinculado) o con cuenta de gasto
 *   (la cuenta elegida en el ERP, por su código del plan de cuentas).
 * - El precio del renglón ya viene con el descuento aplicado (así lo guarda el
 *   ERP): no se manda descuento general.
 * - IVA declarado por alícuota (el de la factura), percepciones por
 *   jurisdicción en `extras`.
 * - El total tiene que cerrar con el de la factura: hasta 10 centavos de
 *   redondeo se reparten en los renglones; más de $1 de diferencia es error.
 */
import { cuentaGasto } from '@/lib/compras/cuentas-colppy'
import { resolveJurisdiccionIIBB } from '@/lib/jurisdicciones-iibb'
import type { OperacionMotor } from './cliente'

type Numero = number | string | { toString(): string }

export interface CompraErp {
  id: string
  invoiceNumber: string
  /** FA (factura), NC (nota de crédito) o ND (nota de débito) */
  invoiceType: string
  invoiceDate: Date
  dueDate: Date
  currency: string
  exchangeRate: Numero
  netAmount: Numero
  notTaxedAmount: Numero
  exemptAmount: Numero
  taxAmount: Numero
  total: Numero
  description?: string | null
  supplierName?: string | null
  items: Array<{
    description: string
    quantity: Numero
    unitPrice: Numero
    subtotal: Numero
    taxRate: Numero
    /** Cuenta de gasto (nombre, como en el selector del ERP); null = renglón de artículo */
    colppyAccount?: string | null
    product?: { sku: string | null; name?: string | null } | null
  }>
  taxes: Array<{ rate: Numero; taxAmount: Numero }>
  perceptions: Array<{ perceptionType: string; jurisdiction: string | null; amount: Numero }>
}

export interface OpcionesCompraMotor {
  /** Solo NC: id en el motor de la factura de origen (ERP-FC-...), si está registrada ahí */
  documentoOrigen?: string | null
  /** Solo NC con factura de origen: hay devolución física (repone/saca stock) */
  conDevolucion?: boolean
}

export class CompraMotorError extends Error {
  constructor(public errores: string[]) {
    super(errores.join(' · '))
    this.name = 'CompraMotorError'
  }
}

const num = (v: Numero | null | undefined) => Math.abs(Number(v ?? 0)) || 0
const centavos = (v: Numero | null | undefined) => Math.round((num(v) + Number.EPSILON) * 100)
const fechaIso = (d: Date) => d.toISOString().slice(0, 10)

const ALICUOTAS: Record<string, { clave: string; puntos: number }> = {
  '21': { clave: '21', puntos: 2100 },
  '10.5': { clave: '10.5', puntos: 1050 },
  '27': { clave: '27', puntos: 2700 },
  '0': { clave: '0', puntos: 0 },
}

const TIPO_PERCEPCION: Record<string, string> = { IIBB: 'PERC_IIBB', IVA: 'PERC_IVA', Ganancias: 'PERC_GCIAS' }

interface Renglon {
  article?: string
  account?: string
  name: string
  vat: string
  quantity: number
  price: number
  net?: number
}

/** Neto del renglón como lo calcula el motor: cantidad (milésimas) × precio (centavos) */
const bruto = (l: { quantity: number; price: number }) => Math.round((l.quantity * l.price) / 1000)
const netoDe = (l: Renglon) => l.net ?? bruto(l)
/** Lo que el motor deja apartar el neto informado de cantidad × precio */
const margen = (l: { quantity: number }) => Math.max(1, Math.ceil(l.quantity / 1000))

/** Código de comprobante de ARCA según la letra y el tipo (factura, nota de débito, nota de crédito) */
const CODIGO_COMPROBANTE: Record<string, { FC: number; ND: number; NC: number }> = {
  A: { FC: 1, ND: 2, NC: 3 },
  B: { FC: 6, ND: 7, NC: 8 },
  C: { FC: 11, ND: 12, NC: 13 },
}

/**
 * Datos fiscales de la compra para el Libro IVA Digital: tipo, punto de venta y
 * número, sacados del número de comprobante ("A00031-00293139"). Si el número
 * no tiene ese formato devuelve null: la compra se registra igual y el Libro
 * IVA avisa que falta identificarla.
 */
export function fiscalCompra(invoiceNumber: string, tipo: 'FC' | 'ND' | 'NC', sinIva: boolean): Record<string, unknown> | null {
  const m = invoiceNumber.trim().toUpperCase().match(/^([ABC])\s*-?\s*(\d{1,5})-(\d{1,20})$/)
  if (!m) return null
  const pointOfSale = Number(m[2])
  const number = String(BigInt(m[3]))
  if (!pointOfSale || number === '0') return null
  // Con importes no gravados o al 0 % el Libro IVA pide el código de operación: N = no gravado
  return { docType: CODIGO_COMPROBANTE[m[1]][tipo], pointOfSale, number, ...(sinIva ? { operation: 'N' } : {}) }
}

export interface CompraMotorArmada {
  operacion: OperacionMotor
  /** Total del comprobante en el motor, en centavos de su moneda */
  total: number
  /** Percepciones de IIBB por jurisdicción, en centavos */
  iibb: Array<{ jurisdiccion: string; importe: number }>
  avisos: string[]
}

export function armarCompraMotor(inv: CompraErp, proveedor: string, opciones: OpcionesCompraMotor = {}): CompraMotorArmada {
  const errores: string[] = []
  const avisos: string[] = []
  const tipo = inv.invoiceType === 'NC' ? 'NC' : inv.invoiceType === 'ND' ? 'ND' : 'FC'
  if (!proveedor) errores.push('Falta el proveedor')
  if (!inv.invoiceNumber || inv.invoiceNumber.length > 40) errores.push('Número de comprobante inválido')
  if (inv.currency !== 'ARS' && inv.currency !== 'USD') errores.push(`Moneda no admitida: ${inv.currency}`)
  const tc = Number(inv.exchangeRate)
  if (inv.currency === 'USD' && !(tc > 1)) errores.push('Falta el tipo de cambio de la factura en dólares')
  if (!inv.items.length) errores.push('La factura no tiene renglones')

  const conOrigen = tipo === 'NC' && !!opciones.documentoOrigen

  // ── Renglones ──
  const lines: Renglon[] = []
  inv.items.forEach((it, i) => {
    const etiqueta = `Renglón ${i + 1} (${String(it.description ?? '').slice(0, 40)})`
    const alicuota = ALICUOTAS[String(Number(it.taxRate))]
    if (!alicuota) {
      errores.push(`${etiqueta}: alícuota de IVA no admitida (${String(it.taxRate)} %)`)
      return
    }
    const quantity = Math.round(num(it.quantity) * 1000)
    const price = centavos(it.unitPrice)
    if (!(quantity > 0)) {
      errores.push(`${etiqueta}: cantidad inválida`)
      return
    }
    const base = { name: String(it.description || it.product?.name || 'Sin descripción').trim().slice(0, 200), vat: alicuota.clave, quantity, price }
    // El subtotal de la factura manda sobre cantidad × precio redondeado, dentro de lo que acepta el motor
    const subtotal = centavos(it.subtotal)
    const net = subtotal > 0 && Math.abs(subtotal - bruto(base)) <= margen(base) ? { net: subtotal } : {}

    if (it.colppyAccount) {
      const cuenta = cuentaGasto(it.colppyAccount)
      if (!cuenta) {
        errores.push(`${etiqueta}: la cuenta "${it.colppyAccount}" no está en el plan de cuentas`)
        return
      }
      lines.push({ account: cuenta.codigo, ...base, ...net })
      return
    }
    const sku = String(it.product?.sku ?? '').trim()
    if (!sku) {
      errores.push(`${etiqueta}: no está vinculado a un artículo ni tiene cuenta de gasto. Vinculalo a un artículo o elegí la cuenta.`)
      return
    }
    if (tipo === 'ND') {
      errores.push(`${etiqueta}: una nota de débito no mueve stock, va con cuenta de gasto y sin artículo`)
      return
    }
    if (tipo === 'NC' && !conOrigen) {
      errores.push(
        `${etiqueta}: la nota de crédito tiene artículos y su factura de origen no está en el sistema contable. Imputá el renglón a una cuenta (por ejemplo Costo de Mercaderia Vendida) o cargala desde el sistema contable.`
      )
      return
    }
    lines.push({ article: sku.slice(0, 60), ...base, ...net })
  })

  // ── Percepciones ──
  const porClave = new Map<string, { kind: string; jurisdiction?: string; amount: number }>()
  for (const p of inv.perceptions) {
    const amount = centavos(p.amount)
    if (!(amount > 0)) continue
    const kind = TIPO_PERCEPCION[p.perceptionType] ?? (/iibb|ingresos/i.test(p.perceptionType) ? 'PERC_IIBB' : 'PERC_OTRAS')
    const crudo = String(p.jurisdiction ?? '').trim()
    const jurisdiction = kind === 'PERC_IIBB' ? (resolveJurisdiccionIIBB(crudo) || crudo || 'Sin informar').slice(0, 60) : undefined
    const clave = `${kind}|${jurisdiction ?? ''}`
    const previa = porClave.get(clave)
    if (previa) previa.amount += amount
    else porClave.set(clave, { kind, ...(jurisdiction ? { jurisdiction } : {}), amount })
  }
  const extras = [...porClave.values()]
  if (conOrigen && extras.length) errores.push('Una nota de crédito sobre una factura no lleva percepciones: cargala desde el sistema contable')

  if (errores.length) throw new CompraMotorError([...new Set(errores)])

  // ── Cierre contra la cabecera de la factura ──
  const suma = () => lines.reduce((s, l) => s + netoDe(l), 0)
  const gravado = centavos(inv.netAmount)
  const noGravado = centavos(inv.notTaxedAmount) + centavos(inv.exemptAmount)
  // Lo no gravado/exento puede venir como renglones al 0 % o solo en la cabecera
  let objetivo = gravado + noGravado
  if (noGravado > 0 && Math.abs(gravado - suma()) < Math.abs(objetivo - suma())) {
    objetivo = gravado
    if (conOrigen) throw new CompraMotorError(['La nota de crédito tiene importes no gravados fuera de los renglones: cargala desde el sistema contable'])
    extras.push({ kind: 'NO_GRAVADO', amount: noGravado })
  }
  // Hasta 10 centavos de redondeo se reparten de a uno en los renglones más grandes
  let falta = objetivo - suma()
  if (falta !== 0 && Math.abs(falta) <= 10) {
    const orden = [...lines].sort((a, b) => netoDe(b) - netoDe(a))
    for (let vuelta = 0; vuelta < 3 && falta !== 0; vuelta++) {
      for (const l of orden) {
        if (falta === 0) break
        const nuevo = netoDe(l) + Math.sign(falta)
        if (nuevo < 0 || Math.abs(nuevo - bruto(l)) > margen(l)) continue
        l.net = nuevo
        falta -= Math.sign(falta)
      }
    }
  }

  // ── IVA por alícuota ──
  const bases = new Map<string, number>()
  for (const l of lines) bases.set(l.vat, (bases.get(l.vat) ?? 0) + netoDe(l))
  const calculado = (vat: string) => Math.round(((bases.get(vat) ?? 0) * ALICUOTAS[vat].puntos) / 10000)
  const gravadas = [...bases.keys()].filter((v) => v !== '0')
  const declarado = new Map<string, number>()
  for (const t of inv.taxes) {
    const a = ALICUOTAS[String(Number(t.rate))]
    const amount = centavos(t.taxAmount)
    if (!a || a.clave === '0' || !(amount > 0)) continue
    if (!bases.has(a.clave)) {
      avisos.push(`La factura declara IVA ${a.clave} % pero no tiene renglones con esa alícuota: no se tomó`)
      continue
    }
    declarado.set(a.clave, (declarado.get(a.clave) ?? 0) + amount)
  }
  // Sin desglose guardado y con una sola alícuota: el IVA de la cabecera
  if (!declarado.size && gravadas.length === 1 && centavos(inv.taxAmount) > 0) declarado.set(gravadas[0], centavos(inv.taxAmount))
  const taxes = gravadas.filter((v) => declarado.has(v)).map((v) => ({ vat: v, amount: declarado.get(v)! }))
  for (const t of taxes) {
    if (Math.abs(t.amount - calculado(t.vat)) > 100) {
      throw new CompraMotorError([`El IVA ${t.vat} % de la factura (${(t.amount / 100).toFixed(2)}) no coincide con el de los renglones (${(calculado(t.vat) / 100).toFixed(2)}): revisá la carga`])
    }
  }
  const iva = gravadas.reduce((s, v) => s + (declarado.get(v) ?? calculado(v)), 0)

  const total = suma() + iva + extras.reduce((s, x) => s + x.amount, 0)
  const totalFactura = centavos(inv.total)
  const diferencia = total - totalFactura
  if (Math.abs(diferencia) > 100) {
    throw new CompraMotorError([
      `Los renglones, el IVA y las percepciones suman ${(total / 100).toFixed(2)} y el total de la factura es ${(totalFactura / 100).toFixed(2)}: revisá la carga antes de enviarla`,
    ])
  }
  if (diferencia !== 0) avisos.push(`En el sistema contable queda por ${(total / 100).toFixed(2)} (la factura dice ${(totalFactura / 100).toFixed(2)})`)

  // ── Operación ──
  const date = fechaIso(inv.invoiceDate)
  const due = fechaIso(inv.dueDate) > date ? fechaIso(inv.dueDate) : date
  const rate = inv.currency === 'USD' ? String(tc) : '1'
  const descripcion = `${tipo} ${inv.invoiceNumber}${inv.supplierName ? ` · ${inv.supplierName}` : ''}`.slice(0, 200)
  const id = `ERP-FC-${inv.id}`
  const iibb = extras.filter((x) => x.kind === 'PERC_IIBB').map((x) => ({ jurisdiccion: x.jurisdiction ?? '', importe: x.amount }))
  const sinIva = extras.some((x) => x.kind === 'NO_GRAVADO') || lines.some((l) => l.vat === '0')
  const datosFiscales = fiscalCompra(inv.invoiceNumber, tipo, sinIva)
  const fiscal = datosFiscales ? { fiscal: datosFiscales } : {}

  if (tipo === 'NC') {
    const reason = (String(inv.description ?? '').trim() || descripcion).slice(0, 200)
    const data = conOrigen
      ? { document: opciones.documentoOrigen!, date, reference: inv.invoiceNumber, ...(inv.currency === 'USD' ? { rate } : {}), restock: opciones.conDevolucion === true, lines, taxes, reason, ...fiscal }
      : { party: proveedor, currency: inv.currency, date, reference: inv.invoiceNumber, rate, restock: false, lines, taxes, ...(extras.length ? { extras } : {}), reason, ...fiscal }
    return { operacion: { id, kind: 'purchaseCredit', data }, total, iibb, avisos }
  }
  return {
    operacion: {
      id,
      kind: 'purchase',
      data: { party: proveedor, date, due, currency: inv.currency, rate, reference: inv.invoiceNumber, lines, taxes, extras, description: descripcion, ...(tipo === 'ND' ? { debit: true } : {}), ...fiscal },
    },
    total,
    iibb,
    avisos,
  }
}
