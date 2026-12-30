/**
 * Arma el recibo de cobro para el motor contable (`kind: 'receipt'`) a partir
 * de lo que carga el usuario en "Agregar cobro". Función pura.
 *
 * Diferencias con Colppy (src/lib/cobros-colppy/alta-cobro.ts):
 * - Solo se mandan los comprobantes que se cobran (no todas las impagas).
 * - Una factura en dólares se aplica EN DÓLARES con el tipo de cambio del
 *   cobro (`rate`); la diferencia de cambio la calcula el motor.
 * - Importes en centavos enteros.
 * - El motor exige, en pesos y al centavo:
 *   medios = aplicado − retenciones (sin anticipos, descuentos ni intereses acá).
 */
import type { OperacionMotor } from './cliente'

export interface AplicacionCobroMotor {
  /** Id del comprobante en el motor (viene de /api/pending) */
  documento: string
  numero: string
  moneda: 'ARS' | 'USD'
  /** Saldo pendiente en la moneda del comprobante, en centavos */
  pendienteOriginal: number
  /**
   * Lo que se cobra, en la moneda del comprobante (pesos o dólares), en unidades
   * (no centavos): 1233741.6 o 790.86
   */
  importe: number
  /** Solo dólares: tipo de cambio al que se cobra */
  tcCobro?: number
}

export interface RetencionCobroMotor {
  tipo: 'IIBB' | 'Ganancias' | 'IVA' | 'SUSS'
  jurisdiccion?: string
  certificado: string
  importe: number
}

export type MedioCobroMotor =
  | { medio: 'Transferencia'; /** Id de la cuenta en el motor (GALICIA-ARS, MERCADOPAGO...) */ banco: string; importe: number }
  | { medio: 'Echeqs'; /** Banco emisor, texto libre */ banco: string; numero: string; /** YYYY-MM-DD */ fechaPago: string; importe: number; /** Cheque en papel; sin dato es e-cheq */ tipo?: 'FISICO' }

export interface PedidoReciboMotor {
  /** Clave de idempotencia del pedido (UUID del formulario) */
  idempotencyKey: string
  /** Id del cliente en el motor (C-<CUIT>) */
  cliente: string
  /** YYYY-MM-DD */
  fecha: string
  aplicaciones: AplicacionCobroMotor[]
  retenciones?: RetencionCobroMotor[]
  medios: MedioCobroMotor[]
  descripcion?: string
  /**
   * Centavos de peso que el cliente pagó de más (+) o de menos (−) y no se
   * reclaman (hasta $ 10): la factura queda saldada y van a la cuenta Redondeo.
   */
  redondeo?: number
}

/** Tope del redondeo de un recibo (el mismo que controla el motor), en centavos */
export const TOPE_REDONDEO_CENTAVOS = 1000

export class ReciboMotorError extends Error {
  constructor(public errores: string[]) {
    super(errores.join(' · '))
    this.name = 'ReciboMotorError'
  }
}

const centavos = (n: number) => Math.round((n + Number.EPSILON) * 100)
const KIND_RETENCION = { IIBB: 'RET_IIBB', Ganancias: 'RET_GCIAS', IVA: 'RET_IVA', SUSS: 'RET_SUSS' } as const

export interface ReciboMotorArmado {
  operacion: OperacionMotor
  /** En centavos de peso */
  aplicadoPesos: number
  retenciones: number
  totalACobrar: number
  totalCobrado: number
}

export function armarReciboMotor(p: PedidoReciboMotor): ReciboMotorArmado {
  const errores: string[] = []
  if (!/^[0-9a-f-]{36}$/i.test(p.idempotencyKey)) errores.push('Falta la clave del pedido')
  if (!p.cliente) errores.push('Falta el cliente')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fecha)) errores.push(`Fecha inválida: ${p.fecha}`)
  if (!p.aplicaciones.length) errores.push('No hay comprobantes para cobrar')

  let aplicadoPesos = 0
  const applications = p.aplicaciones.map((a) => {
    const amount = centavos(a.importe)
    if (!(amount > 0)) errores.push(`${a.numero}: importe inválido`)
    if (amount > a.pendienteOriginal) errores.push(`${a.numero}: se cobra más que el saldo`)
    if (a.moneda === 'USD') {
      const tc = Number(a.tcCobro)
      if (!(tc > 0)) {
        errores.push(`${a.numero}: falta el tipo de cambio del cobro`)
        return { document: a.documento, amount }
      }
      // Pesos que entran por esta factura: dólares × T/C del cobro, al centavo
      aplicadoPesos += Math.round(amount * tc) // centavos de dólar × T/C = centavos de peso
      return { document: a.documento, amount, rate: String(tc) }
    }
    aplicadoPesos += amount
    return { document: a.documento, amount }
  })

  const rets = p.retenciones ?? []
  const retentions = rets.map((r) => {
    const amount = centavos(r.importe)
    if (!(amount > 0)) errores.push(`Importe inválido en la retención de ${r.tipo}`)
    if (r.tipo === 'IIBB' && !r.jurisdiccion) errores.push('Falta la jurisdicción de la retención de IIBB')
    return {
      kind: KIND_RETENCION[r.tipo],
      ...(r.tipo === 'IIBB' ? { jurisdiction: String(r.jurisdiccion) } : {}),
      ...(r.certificado.trim() ? { certificate: r.certificado.trim().slice(0, 40) } : {}),
      amount,
    }
  })
  const retenciones = retentions.reduce((a, r) => a + r.amount, 0)

  if (!p.medios.length) errores.push('Falta el medio de cobro')
  const media = p.medios.map((m) => {
    const amount = centavos(m.importe)
    if (!(amount > 0)) errores.push('Importe inválido en un medio de cobro')
    if (m.medio === 'Echeqs') {
      if (!m.banco.trim()) errores.push('Falta el banco del e-cheq')
      if (!/^\d{1,15}$/.test(m.numero.trim())) errores.push('Número de e-cheq inválido')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(m.fechaPago)) errores.push('Falta la fecha de pago del e-cheq')
      // Entra a la cartera de cheques de terceros del motor
      return { kind: 'CHEQUE_TERCERO', number: m.numero.trim(), bank: m.banco.trim(), due: m.fechaPago, amount, ...(m.tipo === 'FISICO' ? { type: 'FISICO' } : {}) }
    }
    if (!m.banco) errores.push('Falta la cuenta del medio de cobro')
    return { kind: 'TRANSFERENCIA', bank: m.banco, amount }
  })
  const totalCobrado = media.reduce((a, m) => a + m.amount, 0)

  const redondeo = p.redondeo ?? 0
  if (!Number.isInteger(redondeo) || Math.abs(redondeo) > TOPE_REDONDEO_CENTAVOS) errores.push(`Redondeo inválido: hasta $ ${TOPE_REDONDEO_CENTAVOS / 100}`)
  const totalACobrar = aplicadoPesos - retenciones + redondeo
  if (aplicadoPesos > 0 && totalACobrar <= 0) errores.push('Las retenciones no pueden cubrir todo el cobro')
  // El motor exige la igualdad al centavo
  if (totalCobrado !== totalACobrar) {
    errores.push(`Los medios de cobro suman ${(totalCobrado / 100).toFixed(2)} y el total a cobrar es ${(totalACobrar / 100).toFixed(2)}`)
  }

  if (errores.length) throw new ReciboMotorError([...new Set(errores)])

  return {
    operacion: {
      id: `ERP-RC-${p.idempotencyKey}`,
      kind: 'receipt',
      // El orden de las claves es fijo: el motor compara el pedido como texto al reintentar
      data: {
        party: p.cliente,
        date: p.fecha,
        applications,
        retentions,
        media,
        ...(redondeo ? { rounding: redondeo } : {}),
        ...(p.descripcion?.trim() ? { description: p.descripcion.trim().slice(0, 200) } : {}),
      },
    },
    aplicadoPesos,
    retenciones,
    totalACobrar,
    totalCobrado,
  }
}
