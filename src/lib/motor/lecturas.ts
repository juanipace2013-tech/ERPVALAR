/**
 * Lecturas del motor contable con la MISMA forma de datos que hoy consumen las
 * pantallas que leían de Colppy (ficha del cliente, extracto del proveedor,
 * stock). Lo adeudado al proveedor lo arma src/lib/motor/pagos.ts. Todo lo de acá es armado de datos: no toca la base.
 *
 * Se usa solo con MOTOR_CONTABLE=1 (ver motorHabilitado en ./cliente).
 *
 * Signos (igual que el motor): en clientes, saldo positivo = nos deben; en
 * proveedores, positivo = les debemos. Una nota de crédito RESTA y una nota de
 * débito SUMA, en los dos casos.
 */
import { motorGet, motorPendientes, type CreditoMotor, type PendienteMotor, type PendientesMotor, type SaldoMotor } from './cliente'

/** Fecha de corte con Colppy: lo anterior entra al motor solo como saldo de apertura */
export function fechaCorteMotor(): string {
  const v = (process.env.MOTOR_FECHA_CORTE || '').trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '2026-12-31'
}

const pesos = (centavos: number | null | undefined) => Math.round(Number(centavos) || 0) / 100
const soloDigitos = (s: unknown) => String(s ?? '').replace(/\D/g, '')
const fechaAr = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso
}

/** Hoy en Argentina (UTC-3), YYYY-MM-DD */
export function hoyArgentina(ahora: Date = new Date()): string {
  return new Date(ahora.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10)
}

// ── Comprobantes ────────────────────────────────────────────────────────────

/**
 * Parte la referencia de un comprobante del motor. Los saldos de apertura
 * vienen como "<id tercero> <TIPO> <número>" (C-30710565038 FAV A 0003-00013881);
 * lo registrado desde el ERP trae solo el número (A0007-00000001).
 */
export function partirReferencia(reference: string | null | undefined): { tipo: string; numero: string } {
  const ref = String(reference ?? '').trim()
  const apertura = /^[CP]-(?:\d{11}|NOMBRE-\S+|COLPPY-\S+)\s+(.+)$/.exec(ref)
  if (!apertura) return { tipo: '', numero: ref }
  const partes = apertura[1].trim().split(/\s+/)
  const numero = partes.pop() || ''
  return { tipo: partes.join(' '), numero }
}

/**
 * Clave para cruzar un comprobante del motor con uno del ERP: punto de venta y
 * número sin ceros a la izquierda ("0007-00000012", "A0007-00000012" y
 * "FAV A 7-12" dan "7-12"). null si no se reconoce un número de comprobante.
 */
export function claveComprobante(texto: string | null | undefined): string | null {
  const m = /(\d{1,5})\s*-\s*(\d{1,8})\s*$/.exec(String(texto ?? '').trim())
  return m ? `${Number(m[1])}-${Number(m[2])}` : null
}

const ETIQUETA_DOC: Record<string, { cliente: string; proveedor: string }> = {
  invoice: { cliente: 'FAV', proveedor: 'FAC' },
  purchase: { cliente: 'FAC', proveedor: 'FAC' },
  debitNote: { cliente: 'NDV', proveedor: 'NDC' },
  opening: { cliente: 'Saldo inicial', proveedor: 'Saldo inicial' },
  document: { cliente: 'Comprobante', proveedor: 'Comprobante' },
}
const ETIQUETA_CREDITO: Record<string, { cliente: string; proveedor: string }> = {
  ADVANCE: { cliente: 'Anticipo', proveedor: 'Anticipo' },
  CREDIT_NOTE: { cliente: 'NCV', proveedor: 'NCC' },
  OPENING_CREDIT: { cliente: 'Saldo a favor inicial', proveedor: 'Saldo a favor inicial' },
}

function etiquetaDocumento(kind: string | undefined, reference: string | null | undefined, lado: 'cliente' | 'proveedor'): string {
  const { tipo } = partirReferencia(reference)
  if (tipo) return tipo
  return ETIQUETA_DOC[kind || 'document']?.[lado] ?? 'Comprobante'
}

// ── Ficha del cliente: facturas adeudadas ───────────────────────────────────

/** Misma forma que devuelve /api/colppy/facturas (ColppyFactura) */
export interface FacturaAdeudadaPantalla {
  idFactura: string
  numero: string
  tipo: string
  tipoComprobante: string
  tipoLabel: string
  fecha: string
  fechaVto: string
  total: number
  cobrado: number
  saldo: number
  estado: string
  moneda: string
  monedaLabel: string
  tipoCambio: number
  valorME: number
  condicionPago: string
  descripcion: string
  cae: string
  netoGravado: number
  totalIVA: number
}

function letraDe(numero: string, tipo: string): string {
  const deNumero = /^([ABCEM])\s*\d/.exec(numero)
  if (deNumero) return deNumero[1]
  const deTipo = /\b([ABCEM])$/.exec(tipo)
  return deTipo ? deTipo[1] : ''
}

function documentoAFactura(d: PendienteMotor): FacturaAdeudadaPantalla {
  const { numero } = partirReferencia(d.reference)
  const tipoLabel = etiquetaDocumento(d.kind, d.reference, 'cliente')
  const total = pesos(d.total)
  const saldo = pesos(d.pending)
  return {
    // Id del comprobante en el motor: es lo que hay que mandar al cobrar
    idFactura: d.id,
    numero: numero || d.id,
    tipo: letraDe(numero, tipoLabel),
    tipoComprobante: d.kind,
    tipoLabel,
    fecha: d.date,
    fechaVto: d.due || d.date,
    total,
    cobrado: Math.round((total - saldo) * 100) / 100,
    saldo,
    estado: 'Pendiente',
    moneda: d.currency,
    monedaLabel: d.currency,
    tipoCambio: Number(d.rate) || 1,
    valorME: d.currency === 'USD' ? pesos(d.originalTotal) : 0,
    condicionPago: '',
    descripcion: d.kind === 'opening' ? `Saldo al ${fechaAr(fechaCorteMotor())}` : '',
    cae: '',
    netoGravado: 0,
    totalIVA: 0,
  }
}

function creditoAFactura(c: CreditoMotor): FacturaAdeudadaPantalla {
  const { numero } = partirReferencia(c.reference)
  const total = pesos(c.total)
  const sinAplicar = pesos(c.unapplied)
  return {
    idFactura: c.id,
    numero: numero || c.id,
    tipo: letraDe(numero, ''),
    tipoComprobante: c.kind,
    tipoLabel: partirReferencia(c.reference).tipo || ETIQUETA_CREDITO[c.kind]?.cliente || 'Crédito',
    fecha: c.date,
    fechaVto: c.date,
    total,
    cobrado: Math.round((total - sinAplicar) * 100) / 100,
    // Crédito sin aplicar: saldo NEGATIVO (baja la deuda); la pestaña de adeudadas no lo lista
    saldo: -sinAplicar,
    estado: 'Pendiente',
    moneda: c.currency,
    monedaLabel: c.currency,
    tipoCambio: Number(c.rate) || 1,
    valorME: c.currency === 'USD' ? pesos(c.originalTotal) : 0,
    condicionPago: '',
    descripcion: 'Sin aplicar',
    cae: '',
    netoGravado: 0,
    totalIVA: 0,
  }
}

/** Comprobantes con saldo de un cliente (y créditos sin aplicar, en negativo) */
export function facturasAdeudadasDesdeMotor(p: PendientesMotor): FacturaAdeudadaPantalla[] {
  return [...(p.documents || []).map(documentoAFactura), ...(p.credits || []).map(creditoAFactura)]
}

// ── Cuenta corriente ────────────────────────────────────────────────────────

interface FilaEstadoMotor {
  id: string
  date: string
  /** Centavos de peso */
  amount: number
  currency?: string
  reference?: string | null
  kind?: string
  /** Número del recibo u orden de pago */
  number?: string | number | null
}

/** Respuesta de GET /api/statement?party=&date= (estado del tercero a una fecha) */
export interface EstadoCuentaMotor {
  party: { id: string; kind: 'CUSTOMER' | 'SUPPLIER' | 'GENERAL'; name: string }
  date: string
  documents: Array<FilaEstadoMotor & { due?: string; pending: number }>
  settlements: Array<FilaEstadoMotor & { unapplied: number }>
  credits: Array<FilaEstadoMotor & { unapplied: number }>
  /** Centavos de peso */
  balance: number
}

export const motorEstadoCuenta = (party: string, fecha: string) =>
  motorGet<EstadoCuentaMotor>(`/api/statement?party=${encodeURIComponent(party)}&date=${encodeURIComponent(fecha)}`)

/** Lo que se sabe de una operación además del estado de cuenta (número, tipo) */
export interface DetalleOperacion {
  kind?: string
  reference?: string | null
  number?: string | null
}

/** Misma forma que CCMovimiento de /api/colppy/cuenta-corriente */
export interface MovimientoCuentaCorriente {
  fecha: string
  tipo: string
  comprobante: string
  descripcion: string
  debe: number
  haber: number
  saldo: number
}

export interface CuentaCorrienteMotor {
  saldo: number
  /** Saldo al corte (apertura), en pesos */
  saldoApertura: number
  fechaCorte: string
  /** Más reciente primero; el último renglón es el saldo al corte */
  movimientos: MovimientoCuentaCorriente[]
  totalFacturas: number
  totalPagos: number
}

/**
 * Arma la cuenta corriente: un renglón con el saldo al corte y después todo lo
 * posterior. Los documentos (facturas y ND) van al DEBE y SUMAN; los recibos /
 * órdenes de pago y las notas de crédito van al HABER y RESTAN.
 *
 * @param alCorte estado del tercero a la fecha de corte
 * @param hoy     estado del tercero a hoy
 * @param detalles número y tipo de cada operación, cuando se conocen
 */
export function armarCuentaCorriente(
  alCorte: EstadoCuentaMotor,
  hoy: EstadoCuentaMotor,
  detalles: Map<string, DetalleOperacion> = new Map()
): CuentaCorrienteMotor {
  const corte = alCorte.date
  const lado: 'cliente' | 'proveedor' = hoy.party?.kind === 'SUPPLIER' ? 'proveedor' : 'cliente'
  const recibo = lado === 'cliente' ? 'REC' : 'OP'
  type Fila = MovimientoCuentaCorriente & { orden: number; centavos: number }
  const filas: Fila[] = []
  const numeroDe = (id: string, d: DetalleOperacion | undefined, propio?: string | null) =>
    partirReferencia(propio ?? d?.reference).numero || (d?.number ? String(d.number) : '') || id

  let totalFacturas = 0
  let totalPagos = 0
  for (const doc of hoy.documents || []) {
    if (doc.date <= corte) continue
    const d = detalles.get(doc.id)
    totalFacturas++
    filas.push({
      fecha: doc.date,
      tipo: etiquetaDocumento(doc.kind ?? d?.kind, doc.reference ?? d?.reference, lado),
      comprobante: numeroDe(doc.id, d, doc.reference),
      descripcion: doc.pending > 0 ? `Pendiente $ ${pesos(doc.pending).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` : 'Cancelado',
      debe: pesos(doc.amount),
      haber: 0,
      saldo: 0,
      orden: 0,
      centavos: doc.amount,
    })
  }
  for (const s of hoy.settlements || []) {
    if (s.date <= corte) continue
    const d = detalles.get(s.id)
    totalPagos++
    filas.push({
      fecha: s.date,
      tipo: recibo,
      comprobante: numeroDe(s.id, s.number != null ? { number: String(s.number) } : d),
      descripcion: s.unapplied > 0 ? `Sin aplicar $ ${pesos(s.unapplied).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` : lado === 'cliente' ? 'Cobro' : 'Pago',
      debe: 0,
      haber: pesos(s.amount),
      saldo: 0,
      orden: 1,
      centavos: -s.amount,
    })
  }
  for (const c of hoy.credits || []) {
    if (c.date <= corte) continue
    const d = detalles.get(c.id)
    filas.push({
      fecha: c.date,
      tipo: partirReferencia(c.reference ?? d?.reference).tipo || ETIQUETA_CREDITO[c.kind || 'CREDIT_NOTE']?.[lado] || 'NC',
      comprobante: numeroDe(c.id, d, c.reference),
      descripcion: c.unapplied > 0 ? `Sin aplicar $ ${pesos(c.unapplied).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` : 'Nota de crédito',
      debe: 0,
      haber: pesos(c.amount),
      saldo: 0,
      orden: 1,
      centavos: -c.amount,
    })
  }

  // Más antiguo primero; el mismo día, los comprobantes antes que los pagos
  filas.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.orden - b.orden))

  let acumulado = Math.round(alCorte.balance) || 0
  const apertura: MovimientoCuentaCorriente = {
    fecha: corte,
    tipo: 'SALDO',
    comprobante: '',
    descripcion: `Saldo al ${fechaAr(corte)} (lo anterior está en Colppy)`,
    debe: acumulado > 0 ? pesos(acumulado) : 0,
    haber: acumulado < 0 ? pesos(-acumulado) : 0,
    saldo: pesos(acumulado),
  }
  const movimientos: MovimientoCuentaCorriente[] = [apertura]
  for (const { orden: _o, centavos, ...mov } of filas) {
    acumulado += centavos
    movimientos.push({ ...mov, saldo: pesos(acumulado) })
  }

  // Si algo posterior al corte tocó un saldo anterior (una anulación), el
  // acumulado no cierra con el saldo real: se muestra como ajuste, no se esconde.
  const real = Math.round(hoy.balance) || 0
  if (real !== acumulado) {
    const dif = real - acumulado
    movimientos.push({
      fecha: hoy.date,
      tipo: 'AJUSTE',
      comprobante: '',
      descripcion: 'Ajuste sobre comprobantes anteriores al corte',
      debe: dif > 0 ? pesos(dif) : 0,
      haber: dif < 0 ? pesos(-dif) : 0,
      saldo: pesos(real),
    })
  }

  return {
    saldo: pesos(real),
    saldoApertura: pesos(alCorte.balance),
    fechaCorte: corte,
    movimientos: movimientos.reverse(),
    totalFacturas,
    totalPagos,
  }
}

/** Tope de consultas de detalle por cuenta corriente (cada una es un pedido al motor) */
const TOPE_DETALLES = 150

/**
 * Lee del motor la cuenta corriente de un tercero. El estado de cuenta trae el
 * número y el tipo de cada comprobante; con un motor anterior a ese cambio se
 * completan con lo pendiente (/api/pending) y con /api/operation.
 */
export async function cuentaCorrienteDesdeMotor(party: string, hoy: string = hoyArgentina()): Promise<CuentaCorrienteMotor> {
  const corte = fechaCorteMotor()
  const [alCorte, actual, pendientes] = await Promise.all([
    motorEstadoCuenta(party, corte),
    motorEstadoCuenta(party, hoy < corte ? corte : hoy),
    motorPendientes(party),
  ])
  const detalles = new Map<string, DetalleOperacion>()
  for (const d of pendientes.documents || []) detalles.set(d.id, { kind: d.kind, reference: d.reference })
  for (const c of pendientes.credits || []) detalles.set(c.id, c.kind === 'ADVANCE' ? { number: c.reference } : { reference: c.reference })

  const faltan = [...(actual.documents || []), ...(actual.settlements || []), ...(actual.credits || [])]
    .filter((f) => f.date > corte && !detalles.has(f.id) && !f.reference && f.number == null)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, TOPE_DETALLES)
  const TANDA = 10
  for (let i = 0; i < faltan.length; i += TANDA) {
    await Promise.all(
      faltan.slice(i, i + TANDA).map(async (f) => {
        try {
          const op = await motorGet<{ kind?: string; number?: string | number | null }>(`/api/operation?id=${encodeURIComponent(f.id)}`)
          detalles.set(f.id, { kind: op.kind, number: op.number != null ? String(op.number) : null })
        } catch {
          // Sin detalle: el renglón sale con el id de la operación
        }
      })
    )
  }
  return armarCuentaCorriente(alCorte, actual, detalles)
}

// ── Saldos ──────────────────────────────────────────────────────────────────

/** CUIT (11 dígitos) de un tercero del motor: del id C-<CUIT> / P-<CUIT> o de su ficha */
export function cuitDeTercero(s: Pick<SaldoMotor, 'party' | 'tax_id'>): string | null {
  const porId = /^[CP]-(\d{11})$/.exec(String(s.party ?? ''))
  if (porId) return porId[1]
  const d = soloDigitos(s.tax_id)
  return d.length === 11 ? d : null
}

/** Saldos del motor por CUIT, en pesos. Los terceros sin CUIT reconocible quedan en `sinCuit`. */
export function saldosPorCuit(saldos: SaldoMotor[]): { porCuit: Map<string, number>; sinCuit: SaldoMotor[] } {
  const porCuit = new Map<string, number>()
  const sinCuit: SaldoMotor[] = []
  for (const s of saldos || []) {
    const cuit = cuitDeTercero(s)
    if (!cuit) {
      sinCuit.push(s)
      continue
    }
    porCuit.set(cuit, Math.round(((porCuit.get(cuit) ?? 0) + pesos(s.balance)) * 100) / 100)
  }
  return { porCuit, sinCuit }
}

// ── Stock ───────────────────────────────────────────────────────────────────

export interface StockMotor {
  code: string
  name: string
  /** Milésimas */
  quantity: number
  /** Centavos */
  value: number
  /** Costo promedio por unidad en centavos; null sin stock o con stock negativo */
  unitCost: number | null
}

export const motorStock = () => motorGet<StockMotor[]>('/api/stock')

/** Cantidad del motor (milésimas) → unidades */
export const unidadesDeStock = (milesimas: number) => (Number(milesimas) || 0) / 1000
/** Costo del motor (centavos) → pesos; null si el motor no lo informa */
export const costoDeStock = (unitCost: number | null | undefined) => (unitCost == null ? null : pesos(unitCost))
