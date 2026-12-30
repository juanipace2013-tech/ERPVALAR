/**
 * Asientos manuales en el motor contable propio (lo que en Colppy era "Nuevo
 * asiento a diario"): pago de SICORE, liquidación de IVA, IIBB, sueldos y
 * cargas sociales, gastos bancarios.
 *
 * El motor valida todo de nuevo (cuentas imputables, período abierto, que
 * balancee); acá se arma el pedido y se frena antes lo que se ve a simple vista.
 * Importes en pesos de este lado, en centavos enteros hacia el motor.
 */
import { motorGet, type OperacionMotor } from './cliente'

export interface CuentaMotor {
  code: string
  name: string
  type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE'
  bank: boolean
  /** false: la cuenta se mueve solo por su circuito (clientes, proveedores, mercaderías, cheques) */
  manual: boolean
  reason: string | null
}

export interface AsientoMotorResumen {
  id: string
  number: number
  date: string
  description: string
  /** En centavos */
  total: number
  reversed_by: string | null
}

export interface AsientoMotorDetalle extends Omit<AsientoMotorResumen, 'total'> {
  lines: Array<{ account: string; account_name: string; debit: number; credit: number; comment: string }>
}

export const motorPlanCuentas = () => motorGet<CuentaMotor[]>('/api/chart')
/** Los saldos de apertura también son asientos del motor, pero no se cargan ni se anulan desde acá */
const esApertura = (id: string) => id.startsWith('OPEN-')
export const motorAsientos = async () => (await motorGet<AsientoMotorResumen[]>('/api/journals')).filter((a) => !esApertura(a.id))
export const motorAsiento = (id: string) => motorGet<AsientoMotorDetalle>(`/api/journal?id=${encodeURIComponent(id)}`)

export interface LineaAsiento {
  cuenta: string
  /** En pesos; una sola de las dos */
  debe: number
  haber: number
  comentario?: string
}

export interface PedidoAsiento {
  /** UUID que genera la pantalla: un reintento con la misma clave no duplica */
  idempotencyKey: string
  /** AAAA-MM-DD */
  fecha: string
  descripcion: string
  lineas: LineaAsiento[]
}

const centavos = (n: number) => Math.round((n + Number.EPSILON) * 100)
const CLAVE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const idAsientoMotor = (clave: string) => `ERP-AS-${clave.toLowerCase()}`
export const esAsientoDelErp = (id: string) => /^ERP-AS-[0-9a-f-]{36}$/.test(id)

export interface AsientoArmado {
  operacion: OperacionMotor
  /** En centavos */
  total: number
}

/** Valida y arma el asiento para `motorStage`. Lanza Error con un mensaje para mostrar. */
export function armarAsientoMotor(p: PedidoAsiento, cuentas?: CuentaMotor[]): AsientoArmado {
  if (!CLAVE.test(p.idempotencyKey || '')) throw new Error('Falta la clave del asiento: recargá la pantalla')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fecha || '') || Number.isNaN(Date.parse(`${p.fecha}T00:00:00Z`))) throw new Error('La fecha no es válida')
  const descripcion = (p.descripcion || '').trim()
  if (!descripcion) throw new Error('Falta la descripción del asiento')
  if (descripcion.length > 500) throw new Error('La descripción admite hasta 500 caracteres')
  const lineas = (p.lineas || []).filter((l) => l.cuenta || l.debe || l.haber)
  if (lineas.length < 2) throw new Error('El asiento necesita al menos dos renglones')
  if (lineas.length > 100) throw new Error('El asiento admite hasta 100 renglones')
  let debe = 0
  let haber = 0
  const lines = lineas.map((l, i) => {
    const n = i + 1
    if (!l.cuenta) throw new Error(`Renglón ${n}: falta la cuenta`)
    const cuenta = cuentas?.find((c) => c.code === l.cuenta)
    if (cuentas && !cuenta) throw new Error(`Renglón ${n}: la cuenta ${l.cuenta} no existe o no es imputable`)
    if (cuenta && !cuenta.manual) throw new Error(`Renglón ${n}: ${cuenta.code} ${cuenta.name} no admite asientos manuales (${cuenta.reason})`)
    const d = centavos(Number(l.debe) || 0)
    const h = centavos(Number(l.haber) || 0)
    if (d < 0 || h < 0) throw new Error(`Renglón ${n}: los importes van en positivo`)
    if (d > 0 && h > 0) throw new Error(`Renglón ${n}: el importe va en el debe o en el haber, no en los dos`)
    if (d === 0 && h === 0) throw new Error(`Renglón ${n}: falta el importe`)
    debe += d
    haber += h
    const comentario = (l.comentario || '').trim()
    if (comentario.length > 500) throw new Error(`Renglón ${n}: el comentario admite hasta 500 caracteres`)
    return { account: l.cuenta, ...(d ? { debit: d } : { credit: h }), ...(comentario ? { comment: comentario } : {}) }
  })
  if (debe !== haber) {
    const dif = (Math.abs(debe - haber) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    throw new Error(`El asiento no balancea: hay una diferencia de $ ${dif} entre el debe y el haber`)
  }
  return { operacion: { id: idAsientoMotor(p.idempotencyKey), kind: 'journal', data: { date: p.fecha, description: descripcion, lines } }, total: debe }
}

/** Anulación de un asiento manual: contraasiento con la fecha indicada (el original no se borra) */
export function anulacionAsientoMotor(id: string, fecha: string, motivo: string): OperacionMotor {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '')) throw new Error('La fecha de la anulación no es válida')
  if (esApertura(id)) throw new Error('Un saldo de apertura no se anula desde acá')
  const reason = (motivo || '').trim()
  if (!reason) throw new Error('Falta el motivo de la anulación')
  return { id: `${id}:ANUL`, kind: 'reverse', data: { original: id, date: fecha, reason: reason.slice(0, 300) } }
}
