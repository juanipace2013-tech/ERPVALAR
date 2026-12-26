/**
 * Cliente HTTP del motor contable propio (el "laboratorio", un servicio aparte
 * que corre en el mismo servidor y escucha solo en 127.0.0.1). Reemplaza a
 * Colppy desde el corte del 31/12/2026.
 *
 * Contrato (repo valarg-contabilidad, DEPLOY.md):
 * - Autenticación: `X-Service-Key` = MOTOR_SERVICE_KEY; `X-Actor` = mail del usuario.
 * - Escritura: `POST /api/stage {id, kind, data}` hace preparar + revisar +
 *   confirmar en un paso y es idempotente por `id` (un reintento no duplica).
 *   Importes en centavos enteros, cantidades en milésimas, fechas AAAA-MM-DD.
 * - Lecturas: `/api/balances`, `/api/pending`, `/api/stock`, `/api/checks`,
 *   `/api/banks`, `/api/operation`, `/api/health`.
 *
 * Mismo criterio que con Colppy: sin respuesta clara el resultado es INCIERTO
 * y NO se reintenta solo; como el alta es idempotente por id, reintentar con
 * el mismo id es seguro (lo decide quien llama).
 */

/** El motor se usa solo con MOTOR_CONTABLE=1 (default: apagado, todo sigue en Colppy) */
export function motorHabilitado(): boolean {
  return process.env.MOTOR_CONTABLE === '1'
}

export class MotorError extends Error {
  constructor(message: string, public status: number) {
    super(message)
    this.name = 'MotorError'
  }
}

function config() {
  const url = (process.env.MOTOR_URL || 'http://127.0.0.1:4317').replace(/\/+$/, '')
  const clave = process.env.MOTOR_SERVICE_KEY || ''
  if (!clave) throw new MotorError('Falta MOTOR_SERVICE_KEY', 500)
  return { url, clave }
}

const TIMEOUT_MS = 30_000

async function pedir(path: string, init: { method: 'GET' | 'POST'; body?: unknown; actor?: string }): Promise<Response> {
  const { url, clave } = config()
  return fetch(`${url}${path}`, {
    method: init.method,
    headers: {
      'X-Service-Key': clave,
      'X-Actor': init.actor || 'erp',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  })
}

/** Lectura del motor. Lanza MotorError si no responde bien. */
export async function motorGet<T>(path: string): Promise<T> {
  let r: Response
  try {
    r = await pedir(path, { method: 'GET' })
  } catch (e) {
    throw new MotorError(`El motor contable no responde: ${(e as Error).message}`, 502)
  }
  const d = await r.json().catch(() => null)
  if (!r.ok) throw new MotorError((d as { error?: string } | null)?.error || `El motor contable respondió ${r.status}`, r.status)
  return d as T
}

export interface OperacionMotor {
  /** Id propio del ERP: es la clave de idempotencia */
  id: string
  kind: string
  data: Record<string, unknown>
}

export type ResultadoStage =
  | { estado: 'OK'; id: string; duplicada: boolean; numero: string | null; avisos: Record<string, unknown> | null }
  /** El motor contestó que no (validación): no quedó nada registrado */
  | { estado: 'RECHAZADO'; error: string }
  /** No se sabe si quedó registrado: se puede reintentar con el MISMO id sin duplicar */
  | { estado: 'INCIERTO'; error: string }

/** Registra una operación en el motor (preparar + revisar + confirmar) */
export async function motorStage(op: OperacionMotor, actor?: string): Promise<ResultadoStage> {
  let r: Response
  try {
    r = await pedir('/api/stage', { method: 'POST', body: op, actor })
  } catch (e) {
    return { estado: 'INCIERTO', error: `El motor contable no respondió: ${(e as Error).message}` }
  }
  const d = (await r.json().catch(() => null)) as { id?: string; duplicate?: boolean; number?: string | number | null; context?: Record<string, unknown>; error?: string } | null
  if (r.ok && d?.id) {
    return { estado: 'OK', id: d.id, duplicada: !!d.duplicate, numero: d.number != null ? String(d.number) : null, avisos: d.context ?? null }
  }
  // 4xx = el motor entendió el pedido y lo rechazó; cualquier otra cosa es incierta
  if (r.status >= 400 && r.status < 500) return { estado: 'RECHAZADO', error: d?.error || `El motor contable rechazó el pedido (${r.status})` }
  return { estado: 'INCIERTO', error: d?.error || `El motor contable respondió ${r.status}` }
}

// ── Lecturas ────────────────────────────────────────────────────────────────

export interface SaldoMotor {
  party: string
  name: string
  tax_id: string | null
  /** Centavos de peso; en proveedores, positivo = se les debe */
  balance: number
  /** Saldo en la moneda de cada comprobante */
  currencyBalances?: Array<{ currency: string; balance: number }>
}

export interface PendienteMotor {
  id: string
  /** Número de comprobante */
  reference: string
  kind: string
  date: string
  due: string
  currency: 'ARS' | 'USD'
  rate: string | null
  /** Centavos en pesos (histórico) */
  total: number
  pending: number
  /** Centavos en la moneda del comprobante */
  originalTotal: number
  originalPending: number
}

/** Anticipo, nota de crédito o saldo a favor sin aplicar */
export interface CreditoMotor {
  id: string
  reference: string
  kind: 'ADVANCE' | 'CREDIT_NOTE' | 'OPENING_CREDIT'
  date: string
  currency: 'ARS' | 'USD'
  rate: string | null
  total: number
  originalTotal: number
  unapplied: number
  originalUnapplied: number
}

export interface PendientesMotor {
  party: string
  name: string
  tax_id: string | null
  kind: 'CUSTOMER' | 'SUPPLIER'
  documents: PendienteMotor[]
  credits: CreditoMotor[]
  /** Σ pending − Σ unapplied, en centavos de peso */
  balance: number
}

export interface BancoMotor {
  id: string
  name: string
  currency: 'ARS' | 'USD'
  /** Cuenta contable */
  account: string
  number?: string
  active: boolean
}

export const motorSaldos = (kind: 'CUSTOMER' | 'SUPPLIER') => motorGet<SaldoMotor[]>(`/api/balances?kind=${kind}`)
export const motorPendientes = (party: string) => motorGet<PendientesMotor>(`/api/pending?party=${encodeURIComponent(party)}`)
export const motorBancos = () => motorGet<BancoMotor[]>('/api/banks')
export const motorSalud = () => motorGet<{ ok: boolean; db?: string; period?: string }>('/api/health')

/** Id de la ficha de un tercero en el motor: C-<CUIT> / P-<CUIT> (solo dígitos) */
export function idTerceroMotor(tipo: 'CLIENTE' | 'PROVEEDOR', cuit: string): string {
  const digitos = String(cuit ?? '').replace(/\D/g, '')
  if (digitos.length !== 11) throw new MotorError(`CUIT inválido para el motor contable: ${cuit}`, 422)
  return `${tipo === 'CLIENTE' ? 'C' : 'P'}-${digitos}`
}
