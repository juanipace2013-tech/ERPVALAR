/**
 * Arma la orden de pago para el motor contable (`kind: 'paymentOrder'`).
 * Función pura. Importes en centavos enteros; el motor exige al centavo:
 *   medios = aplicado − retenciones.
 *
 * Alcance (el mismo que el circuito de Colppy): facturas en pesos, retención
 * de Ganancias, transferencia desde un banco, e-cheq propio o tarjeta de
 * crédito (en el motor la tarjeta es una transferencia a la cuenta de la tarjeta).
 */
import type { OperacionMotor } from './cliente'

export interface AplicacionPagoMotor {
  /** Id del comprobante en el motor (viene de /api/pending) */
  documento: string
  numero: string
  /** Saldo pendiente en centavos */
  pendiente: number
  /** Lo que se paga, en pesos (no centavos) */
  importe: number
}

export type MedioPagoMotor =
  | { medio: 'Transferencia'; /** Id de la cuenta en el motor (banco o tarjeta) */ banco: string; importe: number }
  | { medio: 'Echeqs'; /** Id de la chequera en el motor */ chequera: string; /** Número del e-cheq emitido en el banco */ numero: string; /** YYYY-MM-DD */ fechaPago: string; importe: number }
  | { medio: 'Endoso'; /** Id del cheque de terceros en el motor */ cheque: string; importe: number }

export interface PedidoOrdenPagoMotor {
  idempotencyKey: string
  /** Id del proveedor en el motor (P-<CUIT>) */
  proveedor: string
  /** YYYY-MM-DD */
  fecha: string
  aplicaciones: AplicacionPagoMotor[]
  /** Concepto RG 830 del pago ("78", "30"); va aunque no se retenga, para el acumulado del mes */
  regimenGanancias?: string | null
  retencion?: { /** "78 - Enajenación de bienes muebles..." */ regimen: string; /** Base acumulada del mes, en pesos */ baseAcumulada: number; importe: number } | null
  medios: MedioPagoMotor[]
  descripcion?: string
}

export class OrdenPagoMotorError extends Error {
  constructor(public errores: string[]) {
    super(errores.join(' · '))
    this.name = 'OrdenPagoMotorError'
  }
}

const centavos = (n: number) => Math.round((n + Number.EPSILON) * 100)

export interface OrdenPagoMotorArmada {
  operacion: OperacionMotor
  /** En centavos de peso */
  totalFacturas: number
  retencion: number
  totalPagado: number
}

export function armarOrdenPagoMotor(p: PedidoOrdenPagoMotor): OrdenPagoMotorArmada {
  const errores: string[] = []
  if (!/^[0-9a-f-]{36}$/i.test(p.idempotencyKey)) errores.push('Falta la clave del pedido')
  if (!p.proveedor) errores.push('Falta el proveedor')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fecha)) errores.push(`Fecha inválida: ${p.fecha}`)
  if (!p.aplicaciones.length) errores.push('No hay facturas para pagar')

  const applications = p.aplicaciones.map((a) => {
    const amount = centavos(a.importe)
    if (!(amount > 0)) errores.push(`${a.numero}: importe inválido`)
    if (amount > a.pendiente) errores.push(`${a.numero}: se paga más que el saldo`)
    return { document: a.documento, amount }
  })
  const totalFacturas = applications.reduce((s, a) => s + a.amount, 0)

  const regimen = String(p.regimenGanancias ?? '').trim()
  if (regimen && !/^\d+$/.test(regimen)) errores.push('Régimen de retención inválido')
  let retencion = 0
  const retentions: Array<Record<string, unknown>> = []
  if (p.retencion && centavos(p.retencion.importe) > 0) {
    retencion = centavos(p.retencion.importe)
    if (!regimen) errores.push('Falta el régimen de la retención de Ganancias')
    if (retencion > totalFacturas) errores.push('La retención supera lo que se paga')
    const base = centavos(p.retencion.baseAcumulada)
    retentions.push({ kind: 'RET_GCIAS', regime: p.retencion.regimen || regimen, ...(base > 0 ? { base } : {}), amount: retencion })
  } else if (p.retencion && p.retencion.importe < 0) errores.push('La retención no puede ser negativa')

  if (!p.medios.length) errores.push('Falta el medio de pago')
  const cheques = new Set<string>()
  const endosados = new Set<string>()
  const media = p.medios.map((m) => {
    const amount = centavos(m.importe)
    if (!(amount > 0)) errores.push('Importe inválido en un medio de pago')
    if (m.medio === 'Endoso') {
      if (!m.cheque) errores.push('Falta el cheque a endosar')
      else if (endosados.has(m.cheque)) errores.push('El mismo cheque está dos veces en la orden')
      endosados.add(m.cheque)
      // El importe es el del cheque: el motor lo toma de la cartera
      return { kind: 'CHEQUE_TERCERO', check: m.cheque, amount }
    }
    if (m.medio === 'Echeqs') {
      const numero = m.numero.trim()
      if (!m.chequera) errores.push('Falta la chequera del e-cheq')
      if (!/^\d{1,8}$/.test(numero) || /^0+$/.test(numero)) errores.push('E-cheq: número inválido (hasta 8 dígitos)')
      else if (cheques.has(`${m.chequera}|${numero}`)) errores.push(`E-cheq ${numero} repetido en la misma orden`)
      cheques.add(`${m.chequera}|${numero}`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(m.fechaPago)) errores.push(`E-cheq ${numero}: fecha de pago inválida`)
      else if (m.fechaPago < p.fecha) errores.push(`E-cheq ${numero}: la fecha de pago no puede ser anterior a la de la orden`)
      // Con fecha de pago posterior es diferido: el banco se acredita recién cuando lo debitan
      return { kind: 'CHEQUE_PROPIO', checkbook: m.chequera, due: m.fechaPago, amount, number: numero, ...(m.fechaPago > p.fecha ? { deferred: true } : {}) }
    }
    if (!m.banco) errores.push('Falta la cuenta del medio de pago')
    return { kind: 'TRANSFERENCIA', bank: m.banco, amount }
  })
  const totalPagado = media.reduce((s, m) => s + m.amount, 0)
  const totalAPagar = totalFacturas - retencion
  if (totalFacturas > 0 && totalAPagar <= 0) errores.push('La retención no puede cubrir todo el pago')
  if (totalPagado !== totalAPagar) {
    errores.push(`Los medios de pago suman ${(totalPagado / 100).toFixed(2)} y el total a pagar es ${(totalAPagar / 100).toFixed(2)}`)
  }

  if (errores.length) throw new OrdenPagoMotorError([...new Set(errores)])

  return {
    operacion: {
      id: `ERP-OP-${p.idempotencyKey}`,
      kind: 'paymentOrder',
      data: {
        party: p.proveedor,
        date: p.fecha,
        applications,
        retentions,
        // El cheque endosado va sin importe: el motor usa el del cheque
        media: media.map((m) => (m.kind === 'CHEQUE_TERCERO' ? { kind: m.kind, check: m.check } : m)),
        ...(p.descripcion?.trim() ? { description: p.descripcion.trim().slice(0, 200) } : {}),
        ...(regimen ? { incomeTaxRegime: regimen } : {}),
      },
    },
    totalFacturas,
    retencion,
    totalPagado,
  }
}
