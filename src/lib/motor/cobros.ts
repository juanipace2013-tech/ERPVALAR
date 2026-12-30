/**
 * Recibos de cobro a clientes contra el motor contable propio (MOTOR_CONTABLE=1).
 * Misma pantalla y mismas protecciones que el circuito de Colppy
 * (src/lib/cobros-colppy/registrar.ts): idempotencia por clave, un alta a la
 * vez, pedido guardado antes del alta y estados REGISTRADA / ERROR / INCIERTO.
 *
 * Diferencias:
 * - Las impagas, los créditos y las cuentas salen del motor; el id de cada
 *   comprobante es el id del documento en el motor (texto).
 * - El número de recibo lo asigna el motor al registrar.
 * - El alta es idempotente por id (`ERP-RC-<clave>`): un INCIERTO se verifica
 *   con /api/operation y reintentar con la misma clave no duplica.
 * - El formulario manda las facturas en dólares en pesos al T/C de la factura:
 *   acá se pasan a dólares y se aplican al T/C del cobro.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { getExchangeRate } from '@/lib/currency'
import {
  CobroError,
  REGISTRANDO_VENCE_MS,
  enExclusiva,
  hoyAr,
  resultado,
  tomarCobro,
  validarFechaCobro,
  type ImpagaCobroPantalla,
  type PedidoCobro,
  type PreparacionCobro,
  type ResultadoCobro,
} from '@/lib/cobros-colppy/registrar'
import { MotorError, motorOperacion, motorPendientes, motorStage, type OperacionMotor, type PendientesMotor } from './cliente'
import { armarAplicacionCredito, type AplicacionCreditoArmada, type PedidoAplicacionCredito } from './aplicar-credito'
import { armarReciboMotor, ReciboMotorError, type AplicacionCobroMotor, type MedioCobroMotor, type PedidoReciboMotor } from './cobro'
import { actualizarSaldoClienteMotor, asegurarClienteMotor, cuentasMotor, fechaPantalla, numeroYTipo, type CuentaMotor } from './terceros'

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const centavos = (n: number) => Math.round((n + Number.EPSILON) * 100)

const TIPO_CREDITO = { ADVANCE: 'ANT', CREDIT_NOTE: 'NCV', OPENING_CREDIT: 'SAF' } as const

async function clienteErp(customerId: string) {
  const c = await prisma.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, businessName: true, cuit: true } })
  if (!c) throw new CobroError('Cliente no encontrado', 'NO_ENCONTRADO', 404)
  if (String(c.cuit ?? '').replace(/\D/g, '').length !== 11) {
    throw new CobroError('El cliente no tiene un CUIT válido: no se lo puede llevar al sistema contable', 'SIN_CUIT', 422)
  }
  return c
}

/** Errores del motor con el formato de los errores de cobros */
function comoCobroError(e: unknown, id?: string): CobroError {
  if (e instanceof CobroError) return id ? new CobroError(e.message, e.codigo, e.status, { ...e.extra, id }) : e
  if (e instanceof ReciboMotorError) return new CobroError(e.message, 'VALIDACION', 422, { errores: e.errores, ...(id ? { id } : {}) })
  const msg = (e as Error).message
  if (e instanceof MotorError && e.status >= 400 && e.status < 500) return new CobroError(msg, 'VALIDACION', 422, id ? { id } : {})
  return new CobroError(`No se pudo leer el sistema contable: ${msg}`, 'MOTOR_LECTURA', 502, id ? { id } : {})
}

// ── Preparar ────────────────────────────────────────────────────────────────

/** Comprobantes con saldo y créditos del cliente, con la forma que usa el formulario */
export function impagasDesdeMotor(p: PendientesMotor): ImpagaCobroPantalla[] {
  const docs: ImpagaCobroPantalla[] = [...p.documents]
    .sort((a, b) => (a.due || a.date).localeCompare(b.due || b.date) || a.id.localeCompare(b.id))
    .map((d) => {
      const { numero, tipo } = numeroYTipo(d, 'CLIENTE')
      const tc = d.currency === 'USD' ? Number(d.rate) : 0
      const enDolares = d.currency === 'USD' && tc > 0
      const saldoUsd = d.originalPending / 100
      const saldo = enDolares ? r2(saldoUsd * tc) : r2(d.pending / 100)
      return {
        idFactura: d.id,
        nroFactura: numero,
        tipoComprobante: tipo,
        vencimiento: fechaPantalla(d.due || d.date),
        totalFactura: enDolares ? r2((d.originalTotal / 100) * tc) : r2(d.total / 100),
        saldo,
        moneda: enDolares ? 'USD' : 'ARS',
        tcFactura: enDolares ? tc : null,
        saldoUsd: enDolares ? saldoUsd : null,
        cobrable: saldo > 0 && (d.currency === 'ARS' || enDolares),
        motivoNoCobrable: saldo > 0 ? (d.currency === 'ARS' || enDolares ? null : 'Factura en dólares sin tipo de cambio') : 'Sin saldo',
        descripcion: '',
        monedaMotor: d.currency,
      }
    })
  const creditos: ImpagaCobroPantalla[] = p.credits.map((c) => ({
    idFactura: c.id,
    nroFactura: String(c.reference ?? '').trim() || c.id,
    tipoComprobante: TIPO_CREDITO[c.kind] ?? 'NCV',
    vencimiento: fechaPantalla(c.date),
    totalFactura: -r2(c.total / 100),
    saldo: -r2(c.unapplied / 100),
    moneda: 'ARS',
    tcFactura: null,
    saldoUsd: null,
    cobrable: false,
    motivoNoCobrable: 'Saldo a favor del cliente: se descuenta de una factura con "Aplicar"',
    descripcion: '',
    credito: { moneda: c.currency },
  }))
  return [...docs, ...creditos]
}

export async function prepararCobroMotor(customerId: string, actor?: string): Promise<PreparacionCobro> {
  const c = await clienteErp(customerId)
  try {
    const party = await asegurarClienteMotor(c, actor)
    const pendientes = await motorPendientes(party)
    // Para cobrar: bancos y billeteras (una tarjeta de crédito no recibe cobros)
    const cuentas = (await cuentasMotor()).filter((x) => x.medio === 'Transferencia')
    const tcDia = await getExchangeRate('USD', 'ARS').catch(() => null)
    return {
      cliente: { id: c.id, nombre: c.businessName || c.name, cuit: c.cuit, colppyId: party },
      impagas: impagasDesdeMotor(pendientes),
      cuentas,
      tcDia: tcDia && tcDia > 0 ? tcDia : null,
      proximoNumero: 'Se asigna al guardar',
      altasHabilitadas: true,
    }
  } catch (e) {
    throw comoCobroError(e)
  }
}

/** Aplica un saldo a favor del cliente a una de sus facturas impagas (no mueve plata) */
export async function aplicarCreditoMotor(
  customerId: string,
  pedido: PedidoAplicacionCredito,
  user: { id: string; email?: string | null }
): Promise<{ importe: number; moneda: 'ARS' | 'USD'; quedaCredito: number; quedaFactura: number }> {
  const c = await clienteErp(customerId)
  let armada: AplicacionCreditoArmada
  let party: string
  try {
    party = await asegurarClienteMotor(c, user.email || undefined)
    armada = armarAplicacionCredito(pedido, await motorPendientes(party), hoyAr())
  } catch (e) {
    if (e instanceof MotorError || e instanceof CobroError) throw comoCobroError(e)
    throw new CobroError((e as Error).message, 'VALIDACION', 422)
  }
  const r = await motorStage(armada.operacion, user.email || user.id)
  if (r.estado === 'RECHAZADO') throw new CobroError(r.error, 'VALIDACION', 422)
  if (r.estado === 'INCIERTO') throw new CobroError(`No se pudo confirmar si quedó aplicado (${r.error}). Volvé a tocar "Aplicar": no se aplica dos veces.`, 'INCIERTO', 502)
  logger.info(`[Cobros] ${armada.operacion.id}: crédito ${pedido.credito} aplicado a ${pedido.documento} por ${user.email || user.id}`)
  await actualizarSaldoClienteMotor(c.id, party)
  return { importe: armada.importe, moneda: armada.moneda, quedaCredito: armada.quedaCredito, quedaFactura: armada.quedaFactura }
}

// ── Armado del recibo desde el pedido del formulario ────────────────────────

export interface FilaAplicacionCobro {
  idFactura: string
  nroFactura: string
  tipoComprobante: string
  /** En pesos (dólares al T/C de la factura), como lo guarda el circuito de Colppy */
  totalFactura: number
  saldo: number
  importe: number
  moneda: 'ARS' | 'USD'
  tcFactura: number | null
  tcCobro: number | null
}

export interface ReciboDesdeFormulario {
  pedido: PedidoReciboMotor
  filas: FilaAplicacionCobro[]
  medios: Array<{ medio: 'Transferencia' | 'Echeqs'; cuenta: string; codigo: string | null; importe: number }>
}

const MILLON = BigInt(1000000)

/** centavos de dólar × T/C → centavos de peso, con el mismo redondeo que el motor */
function convertir(centavosUsd: number, tc: string): bigint {
  const [ent, dec = ''] = tc.split('.')
  const unidades = BigInt(ent) * MILLON + BigInt(dec.padEnd(6, '0').slice(0, 6) || '0')
  return (BigInt(centavosUsd) * unidades + MILLON / BigInt(2)) / MILLON
}

/**
 * T/C (hasta 6 decimales) con el que `centavosUsd` da exactamente `objetivo`
 * centavos de peso; null si no existe (importes muy grandes).
 */
export function tcQueCierra(centavosUsd: number, objetivo: number): number | null {
  if (!(centavosUsd > 0) || !(objetivo > 0)) return null
  const base = Math.round((objetivo / centavosUsd) * 1e6)
  for (const paso of [0, 1, -1, 2, -2]) {
    const tc = (base + paso) / 1e6
    const texto = tc.toFixed(6)
    // Tiene que dar lo mismo con la cuenta del motor y con la de armarReciboMotor
    if (convertir(centavosUsd, texto) === BigInt(objetivo) && Math.round(centavosUsd * Number(texto)) === objetivo) return Number(texto)
  }
  return null
}

/**
 * Pasa el pedido del formulario (facturas en dólares expresadas en pesos al
 * T/C de la factura, cuentas por nombre) al pedido del recibo para el motor.
 * Función pura.
 */
export function reciboDesdeFormulario(p: PedidoCobro, fecha: string, party: string, pendientes: PendientesMotor, cuentas: CuentaMotor[]): ReciboDesdeFormulario {
  const errores: string[] = []
  const porId = new Map(pendientes.documents.map((d) => [d.id, d]))
  const filas: FilaAplicacionCobro[] = []
  const aplicaciones: AplicacionCobroMotor[] = []

  for (const [id, importe] of Object.entries(p.cobros)) {
    const d = porId.get(id)
    if (!d) {
      errores.push(`El comprobante ${id} ya no figura impago en el sistema contable`)
      continue
    }
    const { numero, tipo } = numeroYTipo(d, 'CLIENTE')
    if (d.currency === 'USD') {
      const tcFactura = Number(d.rate)
      if (!(tcFactura > 0)) {
        errores.push(`${numero}: la factura en dólares no tiene tipo de cambio`)
        continue
      }
      const saldo = r2((d.originalPending / 100) * tcFactura)
      if (importe > saldo + 0.005) errores.push(`${numero}: se cobra ${importe} y el saldo es ${saldo}`)
      // Si se cobra todo el saldo, los dólares exactos del comprobante
      let usd = Math.abs(importe - saldo) < 0.01 ? d.originalPending : Math.round((importe / tcFactura) * 100)
      if (Math.abs(usd - d.originalPending) <= 1) usd = d.originalPending
      const tcCobro = p.tcCobro[id] ?? tcFactura
      aplicaciones.push({ documento: d.id, numero, moneda: 'USD', pendienteOriginal: d.originalPending, importe: usd / 100, tcCobro })
      filas.push({ idFactura: id, nroFactura: numero, tipoComprobante: tipo, totalFactura: r2((d.originalTotal / 100) * tcFactura), saldo, importe: r2(importe), moneda: 'USD', tcFactura, tcCobro })
    } else {
      aplicaciones.push({ documento: d.id, numero, moneda: 'ARS', pendienteOriginal: d.originalPending, importe })
      filas.push({ idFactura: id, nroFactura: numero, tipoComprobante: tipo, totalFactura: r2(d.total / 100), saldo: r2(d.pending / 100), importe: r2(importe), moneda: 'ARS', tcFactura: null, tcCobro: null })
    }
  }

  const porNombre = new Map(cuentas.filter((c) => c.medio === 'Transferencia').map((c) => [c.nombre, c]))
  const mediosMotor: MedioCobroMotor[] = []
  const medios: ReciboDesdeFormulario['medios'] = []
  for (const m of p.medios) {
    if (m.medio === 'Echeqs') {
      mediosMotor.push({ medio: 'Echeqs', banco: String(m.banco ?? ''), numero: String(m.numero ?? ''), fechaPago: String(m.fechaPago ?? ''), importe: m.importe, ...(m.fisico ? { tipo: 'FISICO' as const } : {}) })
      const [a, me, dd] = String(m.fechaPago).split('-')
      medios.push({ medio: 'Echeqs', cuenta: `${m.fisico ? 'Cheque' : 'E-cheq'} ${m.banco} N° ${m.numero} (pago ${dd}/${me}/${a})`, codigo: null, importe: r2(m.importe) })
      continue
    }
    const c = porNombre.get(m.cuenta)
    if (!c) {
      errores.push(`La cuenta "${m.cuenta}" no es una cuenta activa en pesos del sistema contable`)
      continue
    }
    mediosMotor.push({ medio: 'Transferencia', banco: c.idMotor, importe: m.importe })
    medios.push({ medio: 'Transferencia', cuenta: c.nombre, codigo: c.cuentaContable || null, importe: r2(m.importe) })
  }
  if (errores.length) throw new CobroError(errores.join(' · '), 'VALIDACION', 422, { errores })

  // Lo que entró en pesos manda. El redondeo que declara el formulario (lo que
  // el cliente pagó de más o de menos, hasta $ 10) va a la cuenta Redondeo. El
  // formulario además calcula la diferencia de cambio con otro redondeo: si aun
  // así no cierra por centavos, se ajusta el T/C de la factura en dólares más
  // grande; lo que no se pueda (≤ 10 centavos) se suma al redondeo.
  const totalMedios = p.medios.reduce((a, m) => a + centavos(m.importe), 0)
  const totalRetenciones = p.retenciones.reduce((a, r) => a + centavos(r.importe), 0)
  const pesosDe = (a: AplicacionCobroMotor) => (a.moneda === 'USD' ? Math.round(centavos(a.importe) * Number(a.tcCobro)) : centavos(a.importe))
  const natural = aplicaciones.reduce((s, a) => s + pesosDe(a), 0)
  let redondeo = centavos(p.redondeo ?? 0)
  let diferencia = totalMedios + totalRetenciones - natural - redondeo
  if (diferencia !== 0) {
    const enUsd = aplicaciones.filter((a) => a.moneda === 'USD').sort((a, b) => b.importe - a.importe)
    // Hasta un centavo de dólar por factura (lo que se pierde al pasar los pesos a dólares)
    const tolerancia = enUsd.reduce((s, a) => s + Math.ceil(Number(a.tcCobro)) + 1, 0)
    if (enUsd.length && Math.abs(diferencia) <= tolerancia) {
      const a = enUsd[0]
      const tc = tcQueCierra(centavos(a.importe), pesosDe(a) + diferencia)
      if (tc !== null) {
        a.tcCobro = tc
        diferencia = 0
      } else if (Math.abs(diferencia) <= 10) {
        redondeo += diferencia
        diferencia = 0
      }
    }
  }

  return {
    pedido: {
      idempotencyKey: p.idempotencyKey,
      cliente: party,
      fecha,
      aplicaciones,
      retenciones: p.retenciones.map((r) => ({ tipo: r.tipo, ...(r.tipo === 'IIBB' ? { jurisdiccion: r.jurisdiccion } : {}), certificado: r.certificado, importe: r.importe })),
      medios: mediosMotor,
      descripcion: p.descripcion,
      ...(redondeo ? { redondeo } : {}),
    },
    filas,
    medios,
  }
}

/**
 * Lo que se guarda en `colppyRequest`: la operación mandada al motor más las
 * filas que ya lee el listado de recibos (tipo de comprobante, tipos de cambio
 * y retenciones), con las mismas claves que el pedido a Colppy.
 */
export function pedidoGuardado(operacion: OperacionMotor, r: ReciboDesdeFormulario, p: PedidoCobro) {
  return {
    motor: operacion,
    ...(r.pedido.redondeo ? { redondeo: r.pedido.redondeo / 100 } : {}),
    cobros: r.filas.map((f) => ({
      idFactura: f.idFactura,
      tipoComprobante: f.tipoComprobante,
      currency: f.moneda === 'USD' ? 'USD' : null,
      rate: f.tcFactura,
      tcCobroRate: f.tcCobro,
    })),
    retsufridas: p.retenciones.filter((x) => x.tipo === 'IIBB').map((x) => ({ jurisdiccion: x.jurisdiccion, nroCertificado: x.certificado, importeRet: x.importe })),
    retsufridasotras: p.retenciones.filter((x) => x.tipo !== 'IIBB').map((x) => ({ tipoRetencion: x.tipo, nroCertificado: x.certificado, importeRet: x.importe })),
  }
}

// ── Registro ────────────────────────────────────────────────────────────────

export async function registrarCobroMotor(p: PedidoCobro, user: { id: string; email?: string | null }): Promise<ResultadoCobro> {
  const c = await clienteErp(p.customerId)
  const fecha = validarFechaCobro(p.fecha)
  const actor = user.email || undefined
  let party: string
  try {
    party = await asegurarClienteMotor(c, actor)
  } catch (e) {
    throw comoCobroError(e)
  }

  return enExclusiva(async () => {
    // Con otro cobro del cliente sin confirmar no se arma otro: podría cobrar dos veces lo mismo
    const pendiente = await prisma.customerCollection.findFirst({
      where: {
        customerId: p.customerId,
        idempotencyKey: { not: p.idempotencyKey },
        OR: [
          { status: 'INCIERTO' },
          { status: 'REGISTRANDO', colppyRequest: { not: Prisma.DbNull } },
          { status: 'REGISTRANDO', updatedAt: { gte: new Date(Date.now() - REGISTRANDO_VENCE_MS) } },
        ],
      },
      select: { id: true, receiptNumber: true },
    })
    if (pendiente) {
      throw new CobroError(
        `Hay un cobro de este cliente${pendiente.receiptNumber ? ` (${pendiente.receiptNumber})` : ''} sin confirmar: verificalo antes de armar otro`,
        'HAY_PENDIENTE',
        409,
        { id: pendiente.id }
      )
    }
    const tomada = await tomarCobro(p, user.id, party, fecha)
    if ('estado' in tomada) return tomada
    const id = tomada.id
    const idOperacion = `ERP-RC-${p.idempotencyKey}`

    /** Deja el cobro REGISTRADO con el número del motor y actualiza el saldo del cliente */
    const registrada = async (numero: string | null, respuesta: unknown, aplicado?: Prisma.Decimal | number) => {
      const o = await prisma.customerCollection.update({
        where: { id },
        data: { status: 'REGISTRADA', receiptNumber: numero, colppyCobroId: idOperacion, colppyResponse: respuesta as Prisma.InputJsonValue, registeredAt: new Date(), lastError: null },
      })
      logger.info(`[Cobros] Recibo ${numero ?? ''} registrado en el motor contable (${idOperacion})${aplicado !== undefined ? `, aplicado ${String(aplicado)}` : ''}`)
      await actualizarSaldoClienteMotor(p.customerId, party)
      return resultado(o, false)
    }

    let operacion: OperacionMotor
    try {
      // Si un intento anterior con esta clave llegó a registrarse, no se arma de nuevo
      const previa = await motorOperacion(idOperacion)
      if (previa?.status === 'CONFIRMED' && !previa.reversedBy) {
        await prisma.customerCollection.update({ where: { id }, data: { colppyRequest: { motor: { id: idOperacion }, recuperado: true } } })
        return await registrada(previa.number ?? null, previa)
      }
      if (previa && previa.status !== 'DRAFT') {
        throw new CobroError('Este recibo ya pasó por el sistema contable y fue anulado: volvé a armar el cobro', 'VALIDACION', 422)
      }

      // Todo fresco del motor
      const pendientes = await motorPendientes(party)
      const cuentas = await cuentasMotor()
      const armado = reciboDesdeFormulario(p, fecha, party, pendientes, cuentas)
      const recibo = armarReciboMotor(armado.pedido)
      operacion = recibo.operacion

      // Se guarda todo ANTES del alta
      await prisma.$transaction([
        prisma.customerCollection.update({
          where: { id },
          data: {
            appliedTotal: r2(armado.filas.reduce((a, f) => a + f.importe, 0)),
            totalCollected: recibo.totalCobrado / 100,
            description: p.descripcion || null,
            receiptNumber: null,
            colppyRequest: pedidoGuardado(operacion, armado, p) as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.customerCollectionApplication.createMany({
          data: armado.filas.map((f) => ({
            collectionId: id,
            colppyInvoiceId: f.idFactura,
            invoiceNumber: f.nroFactura,
            invoiceTotal: f.totalFactura,
            previousBalance: f.saldo,
            amount: f.importe,
          })),
        }),
        prisma.customerCollectionMedium.createMany({
          data: armado.medios.map((m) => ({ collectionId: id, method: m.medio, accountName: m.cuenta, accountCode: m.codigo, amount: m.importe })),
        }),
      ])
    } catch (e) {
      // Nada se mandó al motor todavía: queda ERROR y se puede reintentar
      const err = comoCobroError(e, id)
      await prisma.customerCollection.update({ where: { id }, data: { status: 'ERROR', lastError: err.message.slice(0, 4000) } })
      throw err
    }

    const r = await motorStage(operacion, actor)
    if (r.estado === 'OK') return registrada(r.numero, r)
    if (r.estado === 'RECHAZADO') {
      const o = await prisma.customerCollection.update({
        where: { id },
        data: { status: 'ERROR', lastError: `El sistema contable rechazó el cobro: ${r.error}`.slice(0, 4000), colppyResponse: r as unknown as Prisma.InputJsonValue },
      })
      return resultado(o, false)
    }
    const o = await prisma.customerCollection.update({
      where: { id },
      data: { status: 'INCIERTO', lastError: `Sin respuesta clara del sistema contable (puede haberse registrado): ${r.error}`.slice(0, 4000) },
    })
    logger.error(`[Cobros] Alta INCIERTA del recibo ${idOperacion}: ${r.error}`)
    return resultado(o, false)
  })
}

/**
 * Para un cobro INCIERTO (o REGISTRANDO trabado): le pregunta al motor por la
 * operación `ERP-RC-<clave>`.
 * - Confirmada → REGISTRADA con su número.
 * - No existe (o quedó en borrador / anulada) → ERROR: se puede volver a mandar
 *   con la misma clave, que no duplica.
 */
export async function verificarCobroMotor(id: string, now = new Date()): Promise<ResultadoCobro> {
  return enExclusiva(async () => {
    const o = await prisma.customerCollection.findUnique({ where: { id } })
    if (!o) throw new CobroError('Cobro no encontrado', 'NO_ENCONTRADO', 404)
    const vieja = o.updatedAt.getTime() < now.getTime() - REGISTRANDO_VENCE_MS

    /** Cambia el estado solo si nadie lo cambió desde que se leyó */
    const cambiar = async (data: Prisma.CustomerCollectionUpdateManyMutationInput) => {
      await prisma.customerCollection.updateMany({ where: { id, status: o.status, updatedAt: o.updatedAt }, data })
      return prisma.customerCollection.findUniqueOrThrow({ where: { id } })
    }

    if (o.status === 'REGISTRANDO' && o.colppyRequest === null) {
      if (!vieja) return resultado(o, true)
      return resultado(await cambiar({ status: 'ERROR', lastError: 'Se cortó antes de mandar el alta al sistema contable: no se creó nada, se puede volver a armar' }), false)
    }
    if (o.status !== 'INCIERTO' && !(o.status === 'REGISTRANDO' && vieja)) return resultado(o, true)

    const idOperacion = `ERP-RC-${o.idempotencyKey}`
    let op: Awaited<ReturnType<typeof motorOperacion>>
    try {
      op = await motorOperacion(idOperacion)
    } catch (e) {
      throw comoCobroError(e, id)
    }
    if (op?.status === 'CONFIRMED' && !op.reversedBy) {
      const actual = await cambiar({ status: 'REGISTRADA', receiptNumber: op.number ?? null, colppyCobroId: idOperacion, registeredAt: now, lastError: null })
      if (actual.status === 'REGISTRADA') await actualizarSaldoClienteMotor(o.customerId, o.colppyCustomerId)
      return resultado(actual, false)
    }
    const motivo = !op
      ? 'el sistema contable no tiene este recibo'
      : op.reversedBy
        ? `el recibo ${op.number ?? ''} fue anulado en el sistema contable`
        : 'el recibo quedó sin confirmar en el sistema contable'
    return resultado(await cambiar({ status: 'ERROR', lastError: `Verificado: ${motivo}. No quedó registrado; se puede volver a intentar.` }), false)
  })
}
