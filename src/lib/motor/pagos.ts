/**
 * Órdenes de pago a proveedores contra el motor contable propio
 * (MOTOR_CONTABLE=1). Misma pantalla y mismas protecciones que el circuito de
 * Colppy (src/lib/pagos-proveedores/registrar.ts): idempotencia por clave, un
 * alta a la vez, pedido guardado antes del alta, REGISTRADA / ERROR / INCIERTO.
 *
 * Diferencias:
 * - Impagas, bancos, chequeras y régimen de Ganancias salen del motor.
 * - La retención la sugiere el motor (`/api/ret-gcias`, RG 830 con el
 *   acumulado del mes); se puede corregir a mano o no retener, igual que hoy.
 * - El número de OP lo asigna el motor al registrar.
 * - El alta es idempotente por id (`ERP-OP-<clave>`): un INCIERTO se verifica
 *   con /api/operation.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { normalizarNroCheque, type MedioPago } from '@/lib/pagos-proveedores/alta-pago'
import { chequesDesdeMotor, etiquetaCheque, type ChequeCartera } from './cheques'
import {
  OrdenPagoError,
  REGISTRANDO_VENCE_MS,
  aplicarEnFacturasErp,
  chequesNoUsados,
  enExclusiva,
  marcarError,
  resultado,
  tomarOrden,
  validarFecha,
  type CalculoOrdenPago,
  type ImpagaParaPantalla,
  type PedidoOrdenPago,
  type PreparacionPago,
  type RegimenProveedor,
  type ResultadoOrdenPago,
} from '@/lib/pagos-proveedores/registrar'
import {
  MotorError,
  idTerceroMotor,
  motorCheques,
  motorChequeras,
  motorFicha,
  motorOperacion,
  motorPendientes,
  motorRetGanancias,
  motorStage,
  type ChequeraMotor,
  type FichaMotor,
  type OperacionMotor,
  type PendientesMotor,
  type SugerenciaRetGanancias,
} from './cliente'
import { armarOrdenPagoMotor, OrdenPagoMotorError, type MedioPagoMotor } from './pago'
import { actualizarSaldoProveedorMotor, asegurarProveedorMotor, cuentasMotor, fechaPantalla, numeroYTipo, type CuentaMotor } from './terceros'

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const centavos = (n: number) => Math.round((n + Number.EPSILON) * 100)

const TIPO_CREDITO = { ADVANCE: 'ANT', CREDIT_NOTE: 'NCC', OPENING_CREDIT: 'SAF' } as const

async function proveedorErp(supplierId: string) {
  const s = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true, legalName: true, taxId: true } })
  if (!s) throw new OrdenPagoError('Proveedor no encontrado', 'NO_ENCONTRADO', 404)
  if (String(s.taxId ?? '').replace(/\D/g, '').length !== 11) {
    throw new OrdenPagoError('El proveedor no tiene un CUIT válido: no se lo puede llevar al sistema contable', 'SIN_CUIT', 422)
  }
  return s
}

function comoOrdenPagoError(e: unknown, id?: string): OrdenPagoError {
  if (e instanceof OrdenPagoError) return id ? new OrdenPagoError(e.message, e.codigo, e.status, { ...e.extra, id }) : e
  if (e instanceof OrdenPagoMotorError) return new OrdenPagoError(e.message, 'VALIDACION', 422, { errores: e.errores, ...(id ? { id } : {}) })
  const msg = (e as Error).message
  if (e instanceof MotorError && e.status >= 400 && e.status < 500) return new OrdenPagoError(msg, 'VALIDACION', 422, id ? { id } : {})
  return new OrdenPagoError(`No se pudo leer el sistema contable: ${msg}`, 'MOTOR_LECTURA', 502, id ? { id } : {})
}

// ── Régimen y comprobantes ──────────────────────────────────────────────────

/** Régimen de Ganancias de la ficha del proveedor en el motor ("" = no se le retiene) */
export function codigoRegimen(ficha: FichaMotor | null): string {
  return String(ficha?.defaults?.retention_regime ?? '').trim()
}

export function regimenDesdeFicha(ficha: FichaMotor | null): RegimenProveedor {
  const c = codigoRegimen(ficha)
  if (!c) return { tipo: 'NINGUNO' }
  // El formulario trata como "78" a todo régimen con retención calculada; el código real va aparte
  return c === '78' ? { tipo: '78' } : { tipo: '78', codigo: c }
}

/** Comprobantes con saldo y créditos del proveedor, con la forma que usa el formulario */
export function impagasProveedorDesdeMotor(p: PendientesMotor): ImpagaParaPantalla[] {
  const docs: ImpagaParaPantalla[] = [...p.documents]
    .sort((a, b) => (a.due || a.date).localeCompare(b.due || b.date) || a.id.localeCompare(b.id))
    .map((d) => {
      const { numero, tipo } = numeroYTipo(d, 'PROVEEDOR')
      const saldo = r2(d.pending / 100)
      const motivo = d.currency !== 'ARS' ? 'Factura en dólares (todavía no desde el ERP)' : saldo > 0 ? null : 'Sin saldo'
      return {
        idFactura: d.id,
        nroFactura: numero,
        tipoComprobante: tipo,
        vencimiento: fechaPantalla(d.due || d.date),
        totalFactura: r2(d.total / 100),
        saldo,
        pagable: motivo === null,
        motivoNoPagable: motivo,
        descripcion: '',
      }
    })
  const creditos: ImpagaParaPantalla[] = p.credits.map((c) => ({
    idFactura: c.id,
    nroFactura: String(c.reference ?? '').trim() || c.id,
    tipoComprobante: TIPO_CREDITO[c.kind] ?? 'NCC',
    vencimiento: fechaPantalla(c.date),
    totalFactura: -r2(c.total / 100),
    saldo: -r2(c.unapplied / 100),
    pagable: false,
    motivoNoPagable: 'Saldo a nuestro favor: se aplica desde el sistema contable',
    descripcion: '',
  }))
  return [...docs, ...creditos]
}

// ── Facturas adeudadas (panel del proveedor) ────────────────────────────────

/**
 * Lo que se le debe al proveedor según el motor, con la forma de
 * facturasAdeudadas (Colppy). Solo lee: un proveedor que el motor todavía no
 * conoce (sin movimientos) devuelve la lista vacía. El saldo es el neto
 * (comprobantes menos saldos a nuestro favor).
 */
export async function facturasAdeudadasMotor(supplierId: string): Promise<{ colppyId: string; impagas: ImpagaParaPantalla[]; saldo: number }> {
  const s = await proveedorErp(supplierId)
  const party = idTerceroMotor('PROVEEDOR', String(s.taxId).replace(/\D/g, ''))
  try {
    const pendientes = await motorPendientes(party)
    return { colppyId: party, impagas: impagasProveedorDesdeMotor(pendientes), saldo: r2((Number(pendientes.balance) || 0) / 100) }
  } catch (e) {
    if (e instanceof MotorError && (e.status === 400 || e.status === 404)) return { colppyId: party, impagas: [], saldo: 0 }
    throw comoOrdenPagoError(e)
  }
}

// ── Preparar ────────────────────────────────────────────────────────────────

export async function prepararOrdenDePagoMotor(supplierId: string, fecha: string, actor?: string): Promise<PreparacionPago> {
  const s = await proveedorErp(supplierId)
  validarFecha(fecha)
  try {
    const party = await asegurarProveedorMotor(s, actor)
    const ficha = await motorFicha(party)
    const pendientes = await motorPendientes(party)
    const bancos = await cuentasMotor()
    const cheques = chequesDesdeMotor(await motorCheques('EN_CARTERA'))
    return {
      cheques,
      proveedor: { id: s.id, nombre: s.legalName || s.name, cuit: s.taxId || '', colppyId: party, regimen: regimenDesdeFicha(ficha) },
      impagas: impagasProveedorDesdeMotor(pendientes),
      bancos,
      // El detalle de los pagos del mes lo usa el motor al calcular la retención
      pagosDelMes: [],
      proximoNumero: 'Se asigna al guardar',
      altasHabilitadas: true,
    }
  } catch (e) {
    throw comoOrdenPagoError(e)
  }
}

// ── Cálculo (vista previa y registro usan el mismo) ─────────────────────────

/** Avisos genéricos del motor que no dicen nada de este pago */
const AVISO_GENERICO = /^(Cálculo para inscriptos|Verificar los parámetros vigentes)/
/** El motor lo manda con los importes en centavos: el ERP lo redacta de nuevo, en pesos */
const AVISO_ACUMULADO = /^Acumulado del mes con este proveedor/
const enPesos = (centavos: number) => `$ ${(centavos / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

interface CalculoMotor {
  calc: CalculoOrdenPago
  /** Texto del régimen para la retención ("78 - Enajenación...") */
  regimenTexto: string
  aplicaciones: Array<{ documento: string; numero: string; pendiente: number; importe: number }>
}

export async function calcularOrdenDePagoMotor(
  party: string,
  fecha: string,
  pagos: Record<string, number>,
  pendientes: PendientesMotor,
  ficha: FichaMotor | null,
  opciones: { retencionManual: number | null; sinRetencion: boolean },
  sugerir: typeof motorRetGanancias = motorRetGanancias
): Promise<CalculoMotor> {
  const avisos: string[] = []
  const porId = new Map(pendientes.documents.map((d) => [d.id, d]))
  const elegidas = Object.entries(pagos).filter(([, v]) => r2(v) > 0)
  if (!elegidas.length) throw new OrdenPagoError('Elegí al menos una factura', 'PEDIDO_INVALIDO', 422)
  const errores: string[] = []
  for (const [id, imp] of elegidas) {
    const d = porId.get(id)
    if (!d) {
      errores.push(`La factura ${id} ya no figura impaga en el sistema contable`)
      continue
    }
    const { numero } = numeroYTipo(d, 'PROVEEDOR')
    if (d.currency !== 'ARS') errores.push(`${numero}: factura en dólares (todavía no desde el ERP)`)
    if (centavos(imp) > d.pending) errores.push(`${numero}: se paga ${r2(imp)} y el saldo es ${r2(d.pending / 100)}`)
  }
  if (errores.length) throw new OrdenPagoError(errores.join(' · '), 'VALIDACION', 422, { errores })

  const aplicaciones = elegidas.map(([id, imp]) => {
    const d = porId.get(id)!
    return { documento: id, numero: numeroYTipo(d, 'PROVEEDOR').numero, pendiente: d.pending, importe: r2(imp), total: r2(d.total / 100), saldo: r2(d.pending / 100) }
  })
  const totalFacturas = r2(aplicaciones.reduce((a, x) => a + x.importe, 0))

  const regimen = codigoRegimen(ficha)
  let retencion: CalculoOrdenPago['retencion'] = null
  let regimenTexto = regimen
  let baseEstePago = 0
  if (!regimen && !ficha?.defaults) {
    avisos.push('El proveedor no tiene régimen de Ganancias cargado en el sistema contable: no se calcula retención. Si corresponde retenerle, cargá el régimen en su ficha.')
  }
  if (regimen && !opciones.sinRetencion) {
    const manual = opciones.retencionManual
    if (manual !== null && (!Number.isFinite(manual) || manual < 0)) throw new OrdenPagoError('Retención inválida', 'PEDIDO_INVALIDO', 422)
    let sug: SugerenciaRetGanancias | null = null
    try {
      sug = await sugerir({ party, date: fecha, applications: aplicaciones.map((a) => ({ document: a.documento, amount: centavos(a.importe) })), regime: regimen })
    } catch (e) {
      // El motor no puede calcular (pagos previos sin concepto, etc.): vale la retención puesta a mano
      if (!(e instanceof MotorError) || e.status >= 500) throw e
      if (manual === null) {
        throw new OrdenPagoError(`No se pudo calcular la retención de Ganancias: ${e.message}. Poné la retención a mano o tildá «No retener».`, 'RETENCION_MANUAL', 422)
      }
      avisos.push(`El sistema contable no pudo calcular la retención (${e.message}): se usa la puesta a mano.`)
    }
    const calculada = sug ? sug.suggested / 100 : 0
    const importe = manual !== null ? r2(manual) : calculada
    if (importe > totalFacturas) throw new OrdenPagoError('La retención supera lo que se paga', 'VALIDACION', 422)
    if (sug) {
      regimenTexto = sug.regime
      baseEstePago = sug.currentBase / 100
      avisos.push(...sug.warnings.filter((w) => !AVISO_GENERICO.test(w) && !AVISO_ACUMULADO.test(w)))
      if (sug.priorBase || sug.priorRetained) {
        avisos.push(`Este mes ya hubo pagos a este proveedor: base acumulada ${enPesos(sug.priorBase)} y retenido ${enPesos(sug.priorRetained)}. La retención de este pago ya descuenta lo retenido antes.`)
      }
    }
    retencion = {
      regimen,
      baseEstePago,
      basePrevia: sug ? sug.priorBase / 100 : 0,
      retenidoPrevio: sug ? sug.priorRetained / 100 : 0,
      baseAcumulada: sug ? sug.accumulatedBase / 100 : 0,
      retencion: calculada,
      minimoNoSujeto: sug ? sug.minimum / 100 : 0,
      alicuota: sug ? sug.rate / 10000 : 0,
      avisos: [],
      importe,
      corregida: manual !== null && Math.abs(r2(manual) - calculada) > 0.005,
    }
    if (retencion.corregida) avisos.push(`Retención corregida a mano: ${importe} (el cálculo daba ${calculada})`)
  }
  if (regimen && opciones.sinRetencion) avisos.push(`El proveedor tiene régimen ${regimen} y se eligió no retener`)

  const totalAPagar = r2(totalFacturas - (retencion?.importe ?? 0))
  return {
    calc: {
      // El neto por factura es la base de este pago repartida en proporción a lo que se paga
      aplicaciones: aplicaciones.map((a) => ({
        idFactura: a.documento,
        nroFactura: a.numero,
        totalFactura: a.total,
        saldo: a.saldo,
        importe: a.importe,
        neto: totalFacturas > 0 ? r2((baseEstePago * a.importe) / totalFacturas) : 0,
      })),
      totalFacturas,
      retencion,
      totalAPagar,
      avisos,
    },
    regimenTexto,
    aplicaciones: aplicaciones.map((a) => ({ documento: a.documento, numero: a.numero, pendiente: a.pendiente, importe: a.importe })),
  }
}

/** Vista previa: mismo cálculo que el registro, sin efectos */
export async function previsualizarOrdenDePagoMotor(p: Omit<PedidoOrdenPago, 'idempotencyKey' | 'medios' | 'descripcion'>, actor?: string): Promise<CalculoOrdenPago> {
  const s = await proveedorErp(p.supplierId)
  const fecha = validarFecha(p.fecha)
  try {
    const party = await asegurarProveedorMotor(s, actor)
    const ficha = await motorFicha(party)
    const pendientes = await motorPendientes(party)
    return (await calcularOrdenDePagoMotor(party, fecha, p.pagos, pendientes, ficha, p)).calc
  } catch (e) {
    throw comoOrdenPagoError(e)
  }
}

// ── Medios ──────────────────────────────────────────────────────────────────

export interface MedioResuelto {
  /** Lo que se guarda en la orden del ERP */
  erp: MedioPago & { codigo: string }
  motor: MedioPagoMotor
}

/** Pasa los medios del formulario (cuenta por nombre) a los del motor. Función pura. */
export function resolverMediosPago(medios: PedidoOrdenPago['medios'], cuentas: CuentaMotor[], chequeras: ChequeraMotor[], cartera: ChequeCartera[] = []): MedioResuelto[] {
  const porNombre = new Map(cuentas.map((c) => [c.nombre, c]))
  const enCartera = new Map(cartera.filter((c) => c.estado === 'EN_CARTERA').map((c) => [c.id, c]))
  return medios.map((m) => {
    if (m.endoso) {
      // Cheque de un cliente que se entrega al proveedor: va entero, por su importe
      const ch = enCartera.get(m.endoso.id)
      if (!ch) throw new OrdenPagoError('Un cheque elegido para endosar ya no está en cartera: actualizá la pantalla', 'VALIDACION', 422)
      if (Math.abs(r2(m.importe) - ch.importe) > 0.005) throw new OrdenPagoError(`El cheque ${ch.numero} se endosa por su importe completo (${ch.importe})`, 'VALIDACION', 422)
      return { erp: { medio: 'Endoso', cuenta: etiquetaCheque(ch), importe: ch.importe, codigo: '' }, motor: { medio: 'Endoso', cheque: ch.id, importe: ch.importe } }
    }
    const c = porNombre.get(m.cuenta)
    if (!c) throw new OrdenPagoError(`La cuenta "${m.cuenta}" no es un banco ni una tarjeta activa en pesos del sistema contable`, 'VALIDACION', 422)
    const importe = r2(m.importe)
    if (m.cheque) {
      // E-cheq propio: sale de un banco (no de una tarjeta) que tenga chequera
      if (c.medio !== 'Transferencia') throw new OrdenPagoError(`El e-cheq tiene que salir de un banco, no de "${m.cuenta}"`, 'VALIDACION', 422)
      const delBanco = chequeras.filter((q) => q.active && q.bank === c.idMotor)
      const chequera = delBanco.find((q) => q.kind === 'ECHEQ') ?? delBanco[0]
      if (!chequera) throw new OrdenPagoError(`"${m.cuenta}" no tiene una chequera activa en el sistema contable: cargala antes de emitir el e-cheq`, 'VALIDACION', 422)
      return {
        erp: { medio: 'Echeqs', cuenta: c.nombre, importe, codigo: c.cuentaContable, cheque: m.cheque },
        motor: { medio: 'Echeqs', chequera: chequera.id, numero: m.cheque.numero, fechaPago: m.cheque.fecha, importe },
      }
    }
    // Banco o tarjeta: en el motor las dos son una transferencia desde esa cuenta
    return { erp: { medio: c.medio, cuenta: c.nombre, importe, codigo: c.cuentaContable }, motor: { medio: 'Transferencia', banco: c.idMotor, importe } }
  })
}

// ── Registro ────────────────────────────────────────────────────────────────

export async function registrarOrdenDePagoMotor(p: PedidoOrdenPago, user: { id: string; email?: string | null }): Promise<ResultadoOrdenPago> {
  const s = await proveedorErp(p.supplierId)
  const fecha = validarFecha(p.fecha)
  const actor = user.email || undefined
  let party: string
  try {
    party = await asegurarProveedorMotor(s, actor)
  } catch (e) {
    throw comoOrdenPagoError(e)
  }

  return enExclusiva(async () => {
    // Con otra orden del proveedor sin confirmar no se arma otra: podría pagar dos veces las mismas facturas
    const pendiente = await prisma.supplierPaymentOrder.findFirst({
      where: {
        supplierId: p.supplierId,
        idempotencyKey: { not: p.idempotencyKey },
        OR: [
          { status: 'INCIERTO' },
          { status: 'REGISTRANDO', colppyRequest: { not: Prisma.DbNull } },
          { status: 'REGISTRANDO', updatedAt: { gte: new Date(Date.now() - REGISTRANDO_VENCE_MS) } },
        ],
      },
      select: { id: true, paymentNumber: true },
    })
    if (pendiente) {
      throw new OrdenPagoError(
        `Hay una orden de este proveedor${pendiente.paymentNumber ? ` (${pendiente.paymentNumber})` : ''} sin confirmar: verificala antes de armar otra`,
        'HAY_PENDIENTE',
        409,
        { id: pendiente.id }
      )
    }
    const tomada = await tomarOrden(p, user.id, party, fecha)
    if ('estado' in tomada) return tomada
    const id = tomada.id
    const idOperacion = `ERP-OP-${p.idempotencyKey}`

    const registrada = async (numero: string | null, respuesta: unknown) => {
      const o = await prisma.supplierPaymentOrder.update({
        where: { id },
        data: { status: 'REGISTRADA', paymentNumber: numero, colppyPaymentId: idOperacion, colppyResponse: respuesta as Prisma.InputJsonValue, registeredAt: new Date(), lastError: null },
      })
      await aplicarEnFacturasErp(id)
      await actualizarSaldoProveedorMotor(p.supplierId, party)
      logger.info(`[Pagos proveedores] OP ${numero ?? ''} registrada en el motor contable (${idOperacion})`)
      return resultado(o, false)
    }

    let operacion: OperacionMotor
    try {
      // Si un intento anterior con esta clave llegó a registrarse, no se arma de nuevo
      const previa = await motorOperacion(idOperacion)
      if (previa?.status === 'CONFIRMED' && !previa.reversedBy) {
        await prisma.supplierPaymentOrder.update({ where: { id }, data: { colppyRequest: { motor: { id: idOperacion }, recuperado: true } } })
        return await registrada(previa.number ?? null, previa)
      }
      if (previa && previa.status !== 'DRAFT') {
        throw new OrdenPagoError('Esta orden ya pasó por el sistema contable y fue anulada: volvé a armar el pago', 'VALIDACION', 422)
      }

      // Todo fresco del motor
      const ficha = await motorFicha(party)
      const pendientes = await motorPendientes(party)
      const { calc, regimenTexto, aplicaciones } = await calcularOrdenDePagoMotor(party, fecha, p.pagos, pendientes, ficha, p)
      const cartera = p.medios.some((m) => m.endoso) ? chequesDesdeMotor(await motorCheques('EN_CARTERA')) : []
      const medios = resolverMediosPago(p.medios, await cuentasMotor(), await motorChequeras(), cartera)
      await chequesNoUsados(medios.map((m) => m.erp), id)
      const armado = armarOrdenPagoMotor({
        idempotencyKey: p.idempotencyKey,
        proveedor: party,
        fecha,
        aplicaciones,
        regimenGanancias: codigoRegimen(ficha) || null,
        retencion: calc.retencion ? { regimen: regimenTexto, baseAcumulada: calc.retencion.baseAcumulada, importe: calc.retencion.importe } : null,
        medios: medios.map((m) => m.motor),
        descripcion: p.descripcion,
      })
      operacion = armado.operacion

      // Se guarda todo ANTES del alta
      await prisma.$transaction([
        prisma.supplierPaymentOrder.update({
          where: { id },
          data: {
            invoicesTotal: armado.totalFacturas / 100,
            retentionRegime: calc.retencion?.regimen ?? null,
            retentionBase: calc.retencion?.baseAcumulada ?? 0,
            retentionAmount: armado.retencion / 100,
            retentionCalc: calc.retencion?.retencion ?? 0,
            totalPaid: armado.totalPagado / 100,
            description: p.descripcion || null,
            paymentNumber: null,
            colppyRequest: { motor: operacion } as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.supplierPaymentApplication.createMany({
          data: calc.aplicaciones.map((a) => ({
            orderId: id,
            colppyInvoiceId: a.idFactura,
            invoiceNumber: a.nroFactura,
            invoiceTotal: a.totalFactura,
            previousBalance: a.saldo,
            amount: a.importe,
            netAmount: a.neto,
          })),
        }),
        prisma.supplierPaymentMedium.createMany({
          data: medios.map(({ erp: m }) => ({
            orderId: id,
            method: m.medio,
            accountName: m.cuenta,
            accountCode: m.codigo || null,
            amount: m.importe,
            chequeNumber: m.cheque ? normalizarNroCheque(m.cheque.numero) : null,
            chequeDate: m.cheque ? new Date(`${m.cheque.fecha}T00:00:00Z`) : null,
          })),
        }),
      ])
    } catch (e) {
      // Nada se mandó al motor todavía: queda ERROR y se puede reintentar
      const err = comoOrdenPagoError(e, id)
      await marcarError(id, err.message)
      throw err
    }

    const r = await motorStage(operacion, actor)
    if (r.estado === 'OK') return registrada(r.numero, r)
    if (r.estado === 'RECHAZADO') {
      const o = await prisma.supplierPaymentOrder.update({
        where: { id },
        data: { status: 'ERROR', lastError: `El sistema contable rechazó el pago: ${r.error}`.slice(0, 4000), colppyResponse: r as unknown as Prisma.InputJsonValue },
      })
      return resultado(o, false)
    }
    const o = await prisma.supplierPaymentOrder.update({
      where: { id },
      data: { status: 'INCIERTO', lastError: `Sin respuesta clara del sistema contable (puede haberse registrado): ${r.error}`.slice(0, 4000) },
    })
    logger.error(`[Pagos proveedores] Alta INCIERTA de la OP ${idOperacion}: ${r.error}`)
    return resultado(o, false)
  })
}

/**
 * Para una orden INCIERTA (o REGISTRANDO trabada): le pregunta al motor por la
 * operación `ERP-OP-<clave>`. Confirmada → REGISTRADA con su número; si no
 * está → ERROR (se puede volver a mandar con la misma clave, que no duplica).
 */
export async function verificarOrdenDePagoMotor(id: string, now = new Date()): Promise<ResultadoOrdenPago> {
  return enExclusiva(async () => {
    const o = await prisma.supplierPaymentOrder.findUnique({ where: { id } })
    if (!o) throw new OrdenPagoError('Orden no encontrada', 'NO_ENCONTRADO', 404)
    const vieja = o.updatedAt.getTime() < now.getTime() - REGISTRANDO_VENCE_MS

    /** Cambia el estado solo si nadie lo cambió desde que se leyó */
    const cambiar = async (data: Prisma.SupplierPaymentOrderUpdateManyMutationInput) => {
      const c = await prisma.supplierPaymentOrder.updateMany({ where: { id, status: o.status, updatedAt: o.updatedAt }, data })
      const actual = await prisma.supplierPaymentOrder.findUniqueOrThrow({ where: { id } })
      return { cambio: c.count === 1, actual }
    }

    if (o.status === 'REGISTRANDO' && o.colppyRequest === null) {
      if (!vieja) return resultado(o, true)
      const { actual } = await cambiar({ status: 'ERROR', lastError: 'Se cortó antes de mandar el alta al sistema contable: no se creó nada, se puede volver a armar' })
      return resultado(actual, false)
    }
    if (o.status !== 'INCIERTO' && !(o.status === 'REGISTRANDO' && vieja)) return resultado(o, true)

    const idOperacion = `ERP-OP-${o.idempotencyKey}`
    let op: Awaited<ReturnType<typeof motorOperacion>>
    try {
      op = await motorOperacion(idOperacion)
    } catch (e) {
      throw comoOrdenPagoError(e, id)
    }
    if (op?.status === 'CONFIRMED' && !op.reversedBy) {
      const { cambio, actual } = await cambiar({ status: 'REGISTRADA', paymentNumber: op.number ?? null, colppyPaymentId: idOperacion, registeredAt: now, lastError: null })
      if (cambio) {
        await aplicarEnFacturasErp(id)
        await actualizarSaldoProveedorMotor(o.supplierId, o.colppySupplierId)
      }
      return resultado(actual, !cambio)
    }
    const motivo = !op
      ? 'el sistema contable no tiene esta orden'
      : op.reversedBy
        ? `la orden ${op.number ?? ''} fue anulada en el sistema contable`
        : 'la orden quedó sin confirmar en el sistema contable'
    const { actual } = await cambiar({ status: 'ERROR', lastError: `Verificado: ${motivo}. No quedó registrada; se puede volver a intentar.` })
    return resultado(actual, false)
  })
}
