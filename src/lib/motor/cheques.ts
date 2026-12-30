/**
 * Cartera de cheques de terceros (los que entregan los clientes), contra el
 * motor contable: listado y depósito en un banco. El endoso a un proveedor se
 * hace desde la orden de pago (src/lib/motor/pagos.ts).
 */
import { motorBancos, motorCheques, motorStage, type ChequeMotor, type OperacionMotor } from './cliente'
import { cuentasDesdeBancos, type CuentaMotor } from './terceros'

export interface ChequeCartera {
  id: string
  numero: string
  banco: string
  tipo: 'ECHEQ' | 'FISICO'
  /** De quién se recibió */
  cliente: string | null
  /** Fecha de pago, AAAA-MM-DD */
  vencimiento: string
  /** Pesos */
  importe: number
  estado: ChequeMotor['status']
}

export const NOMBRE_TIPO_CHEQUE: Record<ChequeCartera['tipo'], string> = { ECHEQ: 'E-cheq', FISICO: 'Cheque físico' }

export function chequesDesdeMotor(cheques: ChequeMotor[]): ChequeCartera[] {
  return cheques.map((c) => ({
    id: c.id,
    numero: c.number,
    banco: c.bank,
    tipo: c.type === 'FISICO' ? 'FISICO' : 'ECHEQ',
    cliente: c.origin_name || null,
    vencimiento: c.due,
    importe: c.amount / 100,
    estado: c.status,
  }))
}

/** "E-cheq Banco Galicia N° 4851 de FUEGOTECNIC (pago 07/01/2027)" */
export function etiquetaCheque(c: Pick<ChequeCartera, 'tipo' | 'banco' | 'numero' | 'cliente' | 'vencimiento'>): string {
  const [a, m, d] = c.vencimiento.split('-')
  return `${c.tipo === 'FISICO' ? 'Cheque' : 'E-cheq'} ${c.banco} N° ${c.numero}${c.cliente ? ` de ${c.cliente}` : ''} (pago ${d}/${m}/${a})`
}

export class ChequesError extends Error {
  constructor(
    message: string,
    public status = 422
  ) {
    super(message)
    this.name = 'ChequesError'
  }
}

export interface PedidoDeposito {
  idempotencyKey: string
  /** Nombre de la cuenta, como la muestra la pantalla */
  cuenta: string
  /** AAAA-MM-DD */
  fecha: string
  cheques: string[]
  /** N° de depósito o referencia del banco (opcional), como en Colppy */
  referencia?: string
}

/** Arma el depósito para el motor (`kind: 'checkDeposit'`). Función pura. */
export function armarDepositoCheques(p: PedidoDeposito, cartera: ChequeCartera[], cuentas: CuentaMotor[]): { operacion: OperacionMotor; total: number; cheques: ChequeCartera[] } {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.idempotencyKey)) throw new ChequesError('Falta la clave del pedido', 400)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fecha)) throw new ChequesError('Fecha de depósito inválida', 400)
  if (!p.cheques.length) throw new ChequesError('Elegí al menos un cheque', 400)
  if (new Set(p.cheques).size !== p.cheques.length) throw new ChequesError('Hay cheques repetidos', 400)
  const cuenta = cuentas.find((c) => c.nombre === p.cuenta && c.medio === 'Transferencia')
  if (!cuenta) throw new ChequesError(`"${p.cuenta}" no es un banco activo en pesos del sistema contable`)
  const porId = new Map(cartera.map((c) => [c.id, c]))
  const elegidos = p.cheques.map((id) => {
    const c = porId.get(id)
    if (!c || c.estado !== 'EN_CARTERA') throw new ChequesError(`El cheque ${c?.numero ?? id} ya no está en cartera`)
    return c
  })
  const referencia = (p.referencia ?? '').trim().slice(0, 40)
  const total = Math.round(elegidos.reduce((a, c) => a + c.importe * 100, 0)) / 100
  return {
    operacion: { id: `ERP-DEP-${p.idempotencyKey}`, kind: 'checkDeposit', data: { bank: cuenta.idMotor, date: p.fecha, checks: elegidos.map((c) => c.id), ...(referencia ? { description: `Depósito de cheques N° ${referencia}` } : {}) } },
    total,
    cheques: elegidos,
  }
}

export async function carteraMotor(): Promise<{ cheques: ChequeCartera[]; cuentas: string[] }> {
  const [cheques, bancos] = await Promise.all([motorCheques(), motorBancos()])
  return {
    cheques: chequesDesdeMotor(cheques),
    cuentas: cuentasDesdeBancos(bancos)
      .filter((c) => c.medio === 'Transferencia')
      .map((c) => c.nombre),
  }
}

export async function depositarChequesMotor(p: PedidoDeposito, actor?: string): Promise<{ total: number; cantidad: number }> {
  const [cheques, bancos] = await Promise.all([motorCheques('EN_CARTERA'), motorBancos()])
  const armado = armarDepositoCheques(p, chequesDesdeMotor(cheques), cuentasDesdeBancos(bancos))
  const r = await motorStage(armado.operacion, actor)
  if (r.estado === 'OK') return { total: armado.total, cantidad: armado.cheques.length }
  if (r.estado === 'RECHAZADO') throw new ChequesError(r.error)
  throw new ChequesError(`${r.error}. Volvé a tocar "Depositar": no se duplica.`, 503)
}
