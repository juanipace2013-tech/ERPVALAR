/**
 * Historial de cuentas corrientes de Colppy (hasta el corte con la contabilidad
 * propia), armado desde el diario contable bajado con
 * scripts/export-colppy-historial.ts. Puro: no toca la base ni la red.
 *
 * Cada renglón del diario sobre Deudores por Ventas (113100) o Proveedores
 * (211100) es un movimiento de la cuenta corriente de un tercero. El tercero se
 * resuelve por el comprobante (factura propia o factura a la que se aplica) y,
 * para anticipos sin aplicar, por el idTercero del diario.
 */

export type LadoHistorial = 'CLIENTE' | 'PROVEEDOR'
export type TipoHistorial = 'FACTURA' | 'NOTA_CREDITO' | 'NOTA_DEBITO' | 'COBRO' | 'PAGO' | 'OTRO'

export interface MovimientoDiario {
  idDiario: string
  idTabla: string | null
  idElemento: string | null
  fechaContable: string
  idPlanCuenta: string
  DebitoCredito: 'D' | 'C' | string
  Importe: string | number
  idTablaAplicado: string | null
  idElementoAplicado: string | null
  idTercero: string | null
}

export interface ComprobanteColppy {
  idFactura: string
  idTipoComprobante: string
  nroFactura: string | null
  valorCambio?: string | number | null
  descripcion?: string | null
  idCliente?: string
  idProveedor?: string
}

export interface TerceroColppy {
  id: string
  razonSocial: string
  cuit: string
}

export interface FilaHistorial {
  id: string
  lado: LadoHistorial
  colppyTerceroId: string
  cuit: string | null
  razonSocial: string | null
  fecha: string // YYYY-MM-DD
  tipo: TipoHistorial
  comprobante: string | null
  aplicadoA: string | null
  detalle: string | null
  debe: number
  haber: number
  tipoCambio: number | null
}

const CUENTA: Record<LadoHistorial, string> = { CLIENTE: '113100', PROVEEDOR: '211100' }
/** Tabla del diario de Colppy: comprobante y cancelación de cada lado */
const TABLA_DOC: Record<LadoHistorial, string> = { CLIENTE: '19', PROVEEDOR: '8' }
const TABLA_CANCELACION: Record<LadoHistorial, string> = { CLIENTE: '20', PROVEEDOR: '14' }

const r2 = (n: number) => Math.round(n * 100) / 100
export const soloDigitos = (v: unknown) => String(v ?? '').replace(/\D/g, '')

function tipoDeComprobante(lado: LadoHistorial, idTipoComprobante: string): TipoHistorial {
  // Ventas: 4/8 factura, 5 nota de crédito, 6 nota de débito. Compras: 1 factura, 2 NC, 3 ND.
  if (lado === 'CLIENTE') return idTipoComprobante === '5' ? 'NOTA_CREDITO' : idTipoComprobante === '6' ? 'NOTA_DEBITO' : 'FACTURA'
  return idTipoComprobante === '2' ? 'NOTA_CREDITO' : idTipoComprobante === '3' ? 'NOTA_DEBITO' : 'FACTURA'
}

export interface ResultadoHistorial {
  filas: FilaHistorial[]
  /** Renglones de la cuenta que no se pudieron asignar a un tercero (asientos manuales) */
  sinTercero: number
  /** Saldo por tercero (clientes: nos deben; proveedores: les debemos) */
  saldos: Map<string, number>
}

export function armarHistorial(
  lado: LadoHistorial,
  diario: MovimientoDiario[],
  comprobantes: ComprobanteColppy[],
  terceros: TerceroColppy[],
): ResultadoHistorial {
  const cuenta = CUENTA[lado]
  const tDoc = TABLA_DOC[lado]
  const tCanc = TABLA_CANCELACION[lado]
  const docs = new Map(comprobantes.map((c) => [String(c.idFactura), c]))
  const fichas = new Map(terceros.map((t) => [String(t.id), t]))
  const terceroDe = (c: ComprobanteColppy | undefined) => (c ? String((lado === 'CLIENTE' ? c.idCliente : c.idProveedor) ?? '') : '')
  const lineas = diario.filter((m) => m.idPlanCuenta === cuenta)

  // idTercero del diario → id del cliente/proveedor, aprendido de los renglones con comprobante
  const porTercero = new Map<string, string>()
  const docDe = (m: MovimientoDiario) =>
    m.idTabla === tDoc ? docs.get(String(m.idElemento)) : m.idTablaAplicado === tDoc ? docs.get(String(m.idElementoAplicado)) : undefined
  for (const m of lineas) {
    const p = terceroDe(docDe(m))
    if (p && m.idTercero) porTercero.set(String(m.idTercero), p)
  }

  const filas: FilaHistorial[] = []
  const saldos = new Map<string, number>()
  let sinTercero = 0
  for (const m of lineas) {
    const tercero = terceroDe(docDe(m)) || (m.idTercero ? porTercero.get(String(m.idTercero)) ?? '' : '')
    if (!tercero) {
      sinTercero++
      continue
    }
    const importe = r2(Number(m.Importe) || 0)
    const debe = m.DebitoCredito === 'D' ? importe : 0
    const haber = m.DebitoCredito === 'D' ? 0 : importe
    const propio = m.idTabla === tDoc ? docs.get(String(m.idElemento)) : undefined
    const aplicado = m.idTablaAplicado === tDoc ? docs.get(String(m.idElementoAplicado)) : undefined
    let tipo: TipoHistorial = 'OTRO'
    let comprobante: string | null = null
    if (propio) {
      tipo = tipoDeComprobante(lado, String(propio.idTipoComprobante))
      comprobante = propio.nroFactura || null
    } else if (m.idTabla === tCanc) {
      tipo = lado === 'CLIENTE' ? 'COBRO' : 'PAGO'
      comprobante = m.idElemento ? `${lado === 'CLIENTE' ? 'Cobro' : 'Pago'} ${m.idElemento}` : null
    }
    const ficha = fichas.get(tercero)
    const cuit = soloDigitos(ficha?.cuit)
    const tc = Number(propio?.valorCambio ?? aplicado?.valorCambio ?? 0)
    filas.push({
      id: String(m.idDiario),
      lado,
      colppyTerceroId: tercero,
      cuit: cuit.length === 11 ? cuit : null,
      razonSocial: ficha?.razonSocial?.trim() || null,
      fecha: String(m.fechaContable).slice(0, 10),
      tipo,
      comprobante,
      aplicadoA: aplicado && aplicado !== propio ? aplicado.nroFactura || null : null,
      detalle: (propio?.descripcion || '').trim().slice(0, 300) || null,
      debe,
      haber,
      tipoCambio: tc > 1 ? tc : null,
    })
    // Clientes: debe − haber (nos deben). Proveedores: haber − debe (les debemos).
    const signo = lado === 'CLIENTE' ? 1 : -1
    saldos.set(tercero, r2((saldos.get(tercero) ?? 0) + signo * (debe - haber)))
  }
  filas.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : Number(a.id) - Number(b.id)))
  return { filas, sinTercero, saldos }
}
