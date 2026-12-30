/**
 * Registro de las VENTAS del ERP (factura, nota de débito, nota de crédito,
 * Factura E y FCE, ya con CAE) en el motor contable propio.
 *
 * Solo con MOTOR_CONTABLE=1. Reglas:
 *   - Siempre DESPUÉS del CAE: se arma desde la factura ya guardada en la base.
 *   - Nunca tira abajo la emisión: los puntos de emisión llaman a
 *     registrarVentaEnMotorBg (en segundo plano, no lanza).
 *   - Nunca se pierde un registro: el estado queda en la factura
 *     (Invoice.colppySyncStatus = MOTOR_OK / MOTOR_PENDIENTE / MOTOR_ERROR y el
 *     detalle o los avisos en colppySyncError). Lo pendiente se reintenta con el
 *     botón de la factura y con /api/cron/motor-pendientes. El alta en el motor
 *     es idempotente por id (ERP-<número>), así que reintentar no duplica.
 *   - El aviso de venta sin stock NO es un error: el motor registra igual y deja
 *     el stock negativo (como Colppy). Se guarda como aviso en una MOTOR_OK.
 *
 * El estado se escribe solo si la factura no está siendo llevada por Colppy
 * (estado vacío, NO_APLICA o uno del motor). Con Colppy todavía prendido la
 * factura se registra igual en el motor, pero el estado sigue siendo el de Colppy.
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { colppyRegistroActivo, COLPPY_SYNC_NO_APLICA } from '@/lib/colppy-registro'
import { itemsColppyAResolver } from '@/lib/contabilidad/renglones-venta-lab'
import {
  MotorError,
  motorAsegurarTercero,
  motorGet,
  motorHabilitado,
  motorOperacion,
  motorPendientes,
  motorPost,
  motorStage,
  type OperacionMotor,
  type ResultadoStage,
} from './cliente'
import {
  MOTOR_ERROR,
  MOTOR_OK,
  MOTOR_PENDIENTE,
  documentoDeApertura,
  esEstadoMotor,
  fechaMotor,
  fichaClienteMotor,
  idAplicacionNcMotor,
  idVentaMotor,
  ncDevuelveMercaderia,
  operacionFacturaMotor,
  operacionNcPorImporteMotor,
  operacionNcSobreFacturaMotor,
  textoSinStock,
  type FacturaParaMotor,
} from './venta-datos'

export type EstadoRegistroMotor = 'OK' | 'PENDIENTE' | 'ERROR' | 'OMITIDA'

export interface ResultadoRegistroMotor {
  estado: EstadoRegistroMotor
  /** Advertencias que no impiden el registro (venta sin stock, NC sin aplicar…) */
  avisos: string[]
  error?: string
  /** El motor ya la tenía (reintento) */
  duplicada?: boolean
}

/** Fecha de corte con Colppy: lo anterior está en el motor solo como saldo de apertura */
export function fechaCorteVentasMotor(): string {
  const v = (process.env.MOTOR_FECHA_CORTE || '').trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '2026-12-31'
}

const TIPOS_VENTA = ['SALE', 'CREDIT_NOTE', 'DEBIT_NOTE']

/** El motor rechazó la NC sobre la factura por cómo están los renglones: se puede registrar por importe */
const RECHAZO_RENGLONES_NC = /no está en la factura original|no está en los renglones sin artículo|supera la cantidad facturada|requiere una factura de venta con renglones/i

/** Falla que impide seguir. `incierto` = no se sabe si quedó (se reintenta solo) */
class FallaMotor extends Error {
  constructor(message: string, public incierto: boolean) {
    super(message)
  }
}

function exigir(r: ResultadoStage): Extract<ResultadoStage, { estado: 'OK' }> {
  if (r.estado === 'OK') return r
  throw new FallaMotor(r.error, r.estado === 'INCIERTO')
}

const confirmada = (op: { status: string; reversedBy?: string } | null) => !!op && op.status === 'CONFIRMED' && !op.reversedBy

async function cargarFactura(invoiceId: string) {
  return prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      customer: { select: { id: true, name: true, businessName: true, cuit: true } },
      items: { include: { product: { select: { sku: true } } }, orderBy: { id: 'asc' } },
      relatedInvoice: { select: { id: true, invoiceNumber: true, issueDate: true, transactionType: true } },
      user: { select: { email: true } },
    },
  })
}
type FacturaCargada = NonNullable<Awaited<ReturnType<typeof cargarFactura>>>

/** SKU de cada ítem de Colppy de los renglones guardados (adicionales separados en facturas viejas) */
async function skusDeItemsColppy(inv: { items: unknown[]; colppyPayload?: unknown }): Promise<Map<number, string>> {
  const ids = itemsColppyAResolver([inv])
  if (!ids.length) return new Map()
  const productos = await prisma.product.findMany({ where: { colppyItemId: { in: ids } }, select: { sku: true, colppyItemId: true } })
  return new Map(productos.filter((p) => p.colppyItemId !== null).map((p) => [p.colppyItemId as number, p.sku] as [number, string]))
}

/** Da de alta en el motor los artículos que todavía no tiene (el catálogo lo manda el ERP) */
async function asegurarArticulos(articulos: Array<{ code: string; name: string; vat: string }>, actor: string, avisos: string[]) {
  for (const a of articulos) {
    let existe = false
    try {
      await motorGet(`/api/stock?code=${encodeURIComponent(a.code)}`)
      existe = true
    } catch (e) {
      if (!(e instanceof MotorError) || e.status !== 404) throw e
    }
    if (existe) continue
    try {
      await motorPost('/api/article', a, actor)
      avisos.push(`Artículo ${a.code} dado de alta en la contabilidad`)
    } catch (e) {
      // Otra factura lo dio de alta en el medio: sirve igual
      if (!(e instanceof MotorError && /ya existe/i.test(e.message))) throw e
    }
  }
}

/** ¿Puede este módulo escribir el estado de la factura? (no pisa uno que lleva Colppy) */
function estadoEsDelMotor(inv: { colppySyncStatus: string | null; colppyId: string | null }): boolean {
  const s = inv.colppySyncStatus
  if (!s || s === COLPPY_SYNC_NO_APLICA || esEstadoMotor(s)) return !inv.colppyId || esEstadoMotor(s)
  // Factura E: con Colppy apagado deja de ser "carga manual en Colppy"
  return s === 'MANUAL' && !inv.colppyId && !colppyRegistroActivo()
}

async function guardarEstado(inv: FacturaCargada, r: ResultadoRegistroMotor): Promise<void> {
  if (r.estado === 'OMITIDA' || !estadoEsDelMotor(inv)) return
  const estado = r.estado === 'OK' ? MOTOR_OK : r.estado === 'PENDIENTE' ? MOTOR_PENDIENTE : MOTOR_ERROR
  const texto = [r.error, ...r.avisos].filter(Boolean).join(' · ').slice(0, 2000) || null
  try {
    await prisma.invoice.update({ where: { id: inv.id }, data: { colppySyncStatus: estado, colppySyncError: texto } })
  } catch (e) {
    logger.error(`[Motor] No se pudo guardar el estado ${estado} de ${inv.invoiceNumber}: ${(e as Error).message}`)
  }
}

/** Registra la factura o nota de débito; devuelve los avisos */
async function registrarFactura(inv: FacturaCargada, f: FacturaParaMotor, actor: string, avisos: string[]): Promise<boolean> {
  const id = idVentaMotor(inv.invoiceNumber)
  // Ya está (reintento, o la registró el backfill): no se vuelve a mandar
  if (confirmada(await motorOperacion(id))) return true
  const skus = await skusDeItemsColppy(inv)
  let origenNd: string | null = null
  if (inv.transactionType === 'DEBIT_NOTE' && inv.relatedInvoice) {
    const idOrigen = idVentaMotor(inv.relatedInvoice.invoiceNumber)
    if (confirmada(await motorOperacion(idOrigen))) origenNd = idOrigen
  }
  const { op, articulos, avisos: avisosRenglones } = operacionFacturaMotor(f, skus, { origenNd })
  avisos.push(...avisosRenglones)
  await motorAsegurarTercero(fichaClienteMotor(f.customer), actor)
  await asegurarArticulos(articulos, actor, avisos)
  const r = exigir(await motorStage(op, actor))
  const sinStock = textoSinStock(r.avisos)
  if (sinStock) avisos.push(sinStock)
  return r.duplicada
}

/** ¿Todos los renglones de la factura van a Anticipo de Clientes? */
async function esFacturaDeAnticipo(invoiceId: string): Promise<boolean> {
  const items = await prisma.invoiceItem.findMany({ where: { invoiceId }, select: { cuentaContable: true } })
  return items.length > 0 && items.every((i) => i.cuentaContable === 'ANTICIPO_CLIENTES')
}

/** Registra la nota de crédito y la aplica a su factura */
async function registrarNotaCredito(inv: FacturaCargada, f: FacturaParaMotor, actor: string, avisos: string[], profundidad: number): Promise<boolean> {
  const idNc = idVentaMotor(inv.invoiceNumber)
  const origen = inv.relatedInvoice
  const ficha = fichaClienteMotor(f.customer)
  await motorAsegurarTercero(ficha, actor)

  // ¿La factura de origen está en el motor con sus renglones?
  let documento: string | null = null
  if (origen) {
    const idOrigen = idVentaMotor(origen.invoiceNumber)
    let opOrigen = await motorOperacion(idOrigen)
    if (!confirmada(opOrigen) && !opOrigen?.reversedBy && fechaMotor(origen.issueDate) > fechaCorteVentasMotor() && profundidad === 0) {
      // Factura posterior al corte que todavía no se registró: va primero
      const r = await registrarVentaEnMotor(origen.id, { actor, profundidad: 1 })
      if (r.estado !== 'OK') {
        throw new FallaMotor(`Primero hay que registrar la factura ${origen.invoiceNumber}: ${r.error ?? 'no se pudo registrar'}`, r.estado === 'PENDIENTE')
      }
      opOrigen = await motorOperacion(idOrigen)
    }
    if (confirmada(opOrigen)) documento = idOrigen
  }

  // NC de una factura de anticipo (todos sus renglones a Anticipo de Clientes):
  // los renglones de la NC revierten esa cuenta, no Ventas, y no hay mercadería
  const anticipo = origen ? await esFacturaDeAnticipo(origen.id) : false
  if (anticipo) f = { ...f, items: f.items.map((i) => ({ ...i, sku: null, product: null, cuentaContable: 'ANTICIPO_CLIENTES' })) }

  let duplicada = true
  if (!confirmada(await motorOperacion(idNc))) {
    duplicada = false
    const devuelve = anticipo ? false : ncDevuelveMercaderia(f)
    let registrada = false
    if (documento && (devuelve || anticipo)) {
      const skus = await skusDeItemsColppy(inv)
      const { op, avisos: avisosRenglones } = operacionNcSobreFacturaMotor(f, documento, skus)
      const r = await motorStage(op, actor)
      if (r.estado === 'OK') {
        registrada = true
        duplicada = r.duplicada
        avisos.push(...avisosRenglones)
      } else if (r.estado === 'RECHAZADO' && RECHAZO_RENGLONES_NC.test(r.error)) {
        avisos.push(`La contabilidad no aceptó la devolución por renglones (${r.error}): se registró por importe y la mercadería NO volvió al stock; ajustar el stock a mano`)
      } else {
        exigir(r)
      }
    } else if (devuelve) {
      avisos.push(
        origen
          ? `La factura ${origen.invoiceNumber} es anterior al corte: la nota de crédito se registró por importe y la mercadería devuelta NO entró al stock de la contabilidad; ajustar el stock a mano`
          : 'Nota de crédito sin factura asociada: se registró por importe, sin mover stock'
      )
    }
    if (!registrada) {
      const r = exigir(await motorStage(operacionNcPorImporteMotor(f, { anticipo }).op, actor))
      duplicada = r.duplicada
    }
  }

  // Aplicación a la factura (o a su saldo de apertura), hasta lo que tenga pendiente
  const idApl = idAplicacionNcMotor(inv.invoiceNumber)
  if (confirmada(await motorOperacion(idApl))) return duplicada
  if (!origen) {
    avisos.push('La nota de crédito quedó a favor del cliente, sin aplicar a ninguna factura')
    return duplicada
  }
  const pend = await motorPendientes(ficha.id)
  const credito = pend.credits.find((c) => c.id === idNc)
  const disponible = credito?.originalUnapplied ?? 0
  if (disponible <= 0) return duplicada // ya aplicada por otro camino
  const idDoc = documento ?? documentoDeApertura(pend.documents, origen.invoiceNumber)
  const doc = idDoc ? pend.documents.find((d) => d.id === idDoc) : undefined
  if (!doc) {
    avisos.push(
      documento
        ? `La factura ${origen.invoiceNumber} ya estaba cobrada: la nota de crédito queda a favor del cliente`
        : `No se encontró la factura ${origen.invoiceNumber} con saldo en la contabilidad: la nota de crédito queda a favor del cliente, sin aplicar`
    )
    return duplicada
  }
  const importe = Math.min(doc.originalPending, disponible)
  if (importe <= 0) return duplicada
  const fechaNc = fechaMotor(inv.issueDate)
  const aplicacion: OperacionMotor = {
    id: idApl,
    kind: 'allocateCredit',
    data: { credit: idNc, document: doc.id, amount: importe, date: doc.date > fechaNc ? doc.date : fechaNc },
  }
  const r = await motorStage(aplicacion, actor)
  if (r.estado === 'INCIERTO') throw new FallaMotor(`La nota de crédito quedó registrada pero no se sabe si se aplicó a la factura: ${r.error}`, true)
  if (r.estado === 'RECHAZADO') avisos.push(`La nota de crédito quedó registrada pero no se pudo aplicar a la factura ${origen.invoiceNumber} (${r.error}): aplicarla a mano en la contabilidad`)
  else if (importe < disponible) avisos.push('Parte de la nota de crédito queda a favor del cliente (la factura tenía menos saldo)')
  return duplicada
}

/**
 * Registra en el motor un comprobante de venta ya emitido. No lanza: devuelve
 * el resultado y deja el estado guardado en la factura.
 */
export async function registrarVentaEnMotor(
  invoiceId: string,
  opts: { actor?: string; profundidad?: number } = {},
): Promise<ResultadoRegistroMotor> {
  if (!motorHabilitado()) return { estado: 'OMITIDA', avisos: [], error: 'El motor contable está apagado (MOTOR_CONTABLE)' }
  let inv: FacturaCargada | null = null
  const avisos: string[] = []
  let resultado: ResultadoRegistroMotor
  try {
    inv = await cargarFactura(invoiceId)
    if (!inv) return { estado: 'OMITIDA', avisos, error: 'Factura no encontrada' }
    if (!TIPOS_VENTA.includes(inv.transactionType) || inv.afipStatus !== 'APPROVED' || !inv.cae) {
      return { estado: 'OMITIDA', avisos, error: 'No es un comprobante de venta con CAE' }
    }
    const actor = opts.actor || inv.user?.email || 'erp'
    const f = inv as unknown as FacturaParaMotor
    const duplicada =
      inv.transactionType === 'CREDIT_NOTE'
        ? await registrarNotaCredito(inv, f, actor, avisos, opts.profundidad ?? 0)
        : await registrarFactura(inv, f, actor, avisos)
    resultado = { estado: 'OK', avisos, duplicada }
  } catch (e) {
    const msg = (e as Error)?.message || String(e)
    // Sin respuesta clara del motor (caído, timeout, 5xx): queda pendiente y se reintenta solo.
    // Un rechazo (4xx) o un dato del ERP que no se puede traducir: error para revisar.
    const incierto = e instanceof FallaMotor ? e.incierto : e instanceof MotorError ? e.status >= 500 : false
    resultado = { estado: incierto ? 'PENDIENTE' : 'ERROR', avisos, error: msg }
  }
  if (inv) {
    await guardarEstado(inv, resultado)
    const n = inv.invoiceNumber
    if (resultado.estado === 'OK') logger.info(`[Motor] ${n} registrada${resultado.duplicada ? ' (ya estaba)' : ''}${avisos.length ? ` — avisos: ${avisos.join(' · ')}` : ''}`)
    else logger.error(`[Motor] ${n} ${resultado.estado}: ${resultado.error}`)
  }
  return resultado
}

/**
 * Para llamar después de emitir (ya con CAE y la factura guardada): no demora
 * la respuesta y no lanza. Con el motor apagado no hace nada.
 */
export function registrarVentaEnMotorBg(invoiceId: string | null | undefined, actor?: string | null): void {
  if (!invoiceId || !motorHabilitado()) return
  void registrarVentaEnMotor(invoiceId, { actor: actor || undefined }).catch((e) =>
    logger.error(`[Motor] Falló el registro en segundo plano de ${invoiceId}: ${(e as Error)?.message}`)
  )
}

/** ¿El reintento de esta factura es contra el motor (y no contra Colppy)? */
export function reintentoVaAlMotor(inv: { colppySyncStatus: string | null; colppyId: string | null }): boolean {
  return motorHabilitado() && estadoEsDelMotor(inv)
}

/** Inicio del día siguiente al corte, en hora de Argentina (UTC-3) */
function desdeElCorte(): Date {
  const d = new Date(`${fechaCorteVentasMotor()}T03:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d
}

export interface ResultadoPendientesMotor {
  revisadas: number
  ok: number
  pendientes: number
  errores: number
  detalle: Array<{ numero: string; estado: EstadoRegistroMotor; error?: string }>
}

/**
 * Reintenta lo que falta registrar en el motor: lo PENDIENTE, lo emitido después
 * del corte que quedó sin registrar (el proceso se cortó entre el CAE y el
 * registro) y, aparte, lo que está en ERROR (por si se corrigió la causa).
 * Primero las más viejas: una factura siempre va antes que su nota de crédito.
 */
export async function registrarPendientesMotor(opts: { limite?: number } = {}): Promise<ResultadoPendientesMotor> {
  const res: ResultadoPendientesMotor = { revisadas: 0, ok: 0, pendientes: 0, errores: 0, detalle: [] }
  if (!motorHabilitado()) return res
  const limite = opts.limite ?? 100
  const comunes = { transactionType: { in: TIPOS_VENTA as never }, afipStatus: 'APPROVED' as const, cae: { not: null } }
  const sinRegistrar = [COLPPY_SYNC_NO_APLICA, ...(colppyRegistroActivo() ? [] : ['MANUAL'])]
  const pendientes = await prisma.invoice.findMany({
    where: {
      ...comunes,
      OR: [
        { colppySyncStatus: MOTOR_PENDIENTE },
        { colppySyncStatus: { in: sinRegistrar }, colppyId: null, emitidaPor: 'ARCA', issueDate: { gte: desdeElCorte() } },
      ],
    },
    orderBy: [{ issueDate: 'asc' }, { createdAt: 'asc' }],
    take: limite,
    select: { id: true },
  })
  const conError = await prisma.invoice.findMany({
    where: { ...comunes, colppySyncStatus: MOTOR_ERROR },
    orderBy: [{ issueDate: 'asc' }, { createdAt: 'asc' }],
    take: Math.max(10, Math.floor(limite / 4)),
    select: { id: true },
  })
  for (const { id } of [...pendientes, ...conError]) {
    const r = await registrarVentaEnMotor(id)
    if (r.estado === 'OMITIDA') continue
    res.revisadas++
    if (r.estado === 'OK') res.ok++
    else {
      if (r.estado === 'PENDIENTE') res.pendientes++
      else res.errores++
      const numero = (await prisma.invoice.findUnique({ where: { id }, select: { invoiceNumber: true } }))?.invoiceNumber ?? id
      res.detalle.push({ numero, estado: r.estado, error: r.error })
    }
  }
  return res
}
