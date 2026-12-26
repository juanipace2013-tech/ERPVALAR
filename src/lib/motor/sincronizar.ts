/**
 * Copia al ERP lo que el motor contable sabe: saldos de clientes y proveedores
 * y el estado de cobro de las facturas. Reemplaza a los sync que leían de
 * Colppy cuando MOTOR_CONTABLE=1. Solo escribe en la base del ERP; al motor
 * solo le lee.
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { MotorError, idTerceroMotor, motorPendientes, motorSaldos, type PendienteMotor } from './cliente'
import { claveComprobante, fechaCorteMotor, hoyArgentina, motorEstadoCuenta, saldosPorCuit, type EstadoCuentaMotor } from './lecturas'

const soloDigitos = (s: unknown) => String(s ?? '').replace(/\D/g, '')
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

// ── Saldos ──────────────────────────────────────────────────────────────────

export interface ResumenSaldos {
  /** Terceros con movimientos en el motor */
  enMotor: number
  actualizados: number
  errores: number
  /** Terceros del motor que no tienen ficha en el ERP (por CUIT) */
  sinFicha: string[]
  /** true = el motor no devolvió ningún tercero y no se tocó nada */
  omitido?: boolean
}

interface FichaSaldo {
  id: string
  cuit: string | null
  balance: unknown
}

async function aplicarSaldos(
  tipo: 'CUSTOMER' | 'SUPPLIER',
  fichas: FichaSaldo[],
  guardar: (id: string, balance: number) => Promise<unknown>
): Promise<ResumenSaldos> {
  const { porCuit, sinCuit } = saldosPorCuit(await motorSaldos(tipo))
  // Un motor vacío (apertura sin cargar, base equivocada) no puede dejar todos los saldos en cero
  if (porCuit.size === 0 && sinCuit.length === 0) {
    logger.warn(`[Motor] Saldos ${tipo}: el motor no devolvió ningún tercero; no se toca ningún saldo`)
    return { enMotor: 0, actualizados: 0, errores: 0, sinFicha: [], omitido: true }
  }
  // Terceros sin CUIT (consumidor final, exterior): las ventas los registran como C-ERP-<id del ERP>
  const porIdErp = new Map<string, number>()
  const sinCruce: string[] = []
  for (const s of sinCuit) {
    const m = /^[CP]-ERP-(.+)$/.exec(s.party)
    if (m) porIdErp.set(m[1], r2((porIdErp.get(m[1]) ?? 0) + s.balance / 100))
    else sinCruce.push(s.party)
  }
  let actualizados = 0
  let errores = 0
  const vistos = new Set<string>()
  for (const f of fichas) {
    const cuit = soloDigitos(f.cuit)
    const conCuit = cuit.length === 11
    vistos.add(conCuit ? cuit : f.id)
    // Sin CUIT y sin ficha propia en el motor no hay cómo cruzarlo: no se toca
    if (!conCuit && !porIdErp.has(f.id)) continue
    // El tercero con CUIT que no figura en el motor está en cero
    const saldo = (conCuit ? porCuit.get(cuit) : porIdErp.get(f.id)) ?? 0
    if (Math.abs(Number(f.balance) - saldo) < 0.005) continue
    try {
      await guardar(f.id, saldo)
      actualizados++
    } catch {
      errores++
    }
  }
  const sinFicha = [...porCuit.keys(), ...porIdErp.keys()].filter((c) => !vistos.has(c)).concat(sinCruce)
  return { enMotor: porCuit.size + sinCuit.length, actualizados, errores, sinFicha }
}

/** Customer.balance ← saldo del motor (por CUIT) */
export async function sincronizarSaldosClientesDesdeMotor(): Promise<ResumenSaldos> {
  const fichas = await prisma.customer.findMany({ select: { id: true, cuit: true, balance: true } })
  return aplicarSaldos('CUSTOMER', fichas, (id, balance) => prisma.customer.update({ where: { id }, data: { balance } }))
}

/** Supplier.balance ← saldo del motor (por CUIT; positivo = les debemos) */
export async function sincronizarSaldosProveedoresDesdeMotor(): Promise<ResumenSaldos> {
  const fichas = await prisma.supplier.findMany({ select: { id: true, taxId: true, balance: true } })
  return aplicarSaldos(
    'SUPPLIER',
    fichas.map((s) => ({ id: s.id, cuit: s.taxId, balance: s.balance })),
    (id, balance) => prisma.supplier.update({ where: { id }, data: { balance } })
  )
}

// ── Estado de cobro de las facturas ─────────────────────────────────────────

export interface ResumenCobroFacturas {
  revisadas: number
  clientes: number
  /** Facturas a las que se les cambió saldo o estado */
  actualizadas: number
  /** De esas, las que pasaron a pagadas */
  pagadas: number
  /** No figuran como pendientes en el motor pero no se pudo confirmar que estén cobradas: no se tocan */
  sinConfirmar: string[]
  /** Clientes que el motor no conoce */
  sinTercero: number
  errores: string[]
}

interface FacturaErp {
  id: string
  invoiceNumber: string
  transactionType: string
  status: string
  currency: string
  total: unknown
  balance: unknown
  paymentStatus: string
  issueDate: Date
  paidDate: Date | null
  /** MOTOR_OK / MOTOR_PENDIENTE / MOTOR_ERROR: lo escribe el registro de ventas (src/lib/motor/ventas.ts) */
  colppySyncStatus?: string | null
  customerId?: string
  customer: { cuit: string | null } | null
}

export type CambioCobro =
  | { accion: 'nada' }
  | { accion: 'sinConfirmar' }
  | { accion: 'actualizar'; data: { balance: number; paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID'; status?: 'PAID' | 'PENDING'; paidDate?: Date | null } }

/**
 * Decide qué hacer con las facturas de UN cliente a partir de lo que el motor
 * tiene pendiente. Función pura.
 *
 * - Figura pendiente en el motor → saldo del motor (impaga o parcial).
 * - No figura pendiente → cobrada, SOLO si se puede confirmar:
 *   · anterior al corte: todo lo pendiente del motor cruzó con una factura del
 *     ERP (si quedó algo del motor sin cruzar, puede ser esta con otro número);
 *   · posterior al corte: la factura figura registrada en el motor (MOTOR_OK), o
 *     el estado de cuenta tiene un comprobante cancelado de la misma fecha y el
 *     mismo importe. Una que todavía no se registró (MOTOR_PENDIENTE / MOTOR_ERROR)
 *     nunca se da por cobrada.
 */
export function decidirCobroFacturas(
  facturas: FacturaErp[],
  pendientes: PendienteMotor[],
  estado: EstadoCuentaMotor | null,
  corte: string,
  ahora: Date = new Date()
): Map<string, CambioCobro> {
  const libres = [...pendientes]
  const cruce = new Map<string, PendienteMotor>()
  for (const f of facturas) {
    const clave = claveComprobante(f.invoiceNumber)
    if (!clave) continue
    const esNd = f.transactionType === 'DEBIT_NOTE'
    const candidatos = libres.filter((d) => claveComprobante(d.reference) === clave)
    const doc = candidatos.find((d) => (d.kind === 'debitNote') === esNd) ?? candidatos[0]
    if (!doc) continue
    cruce.set(f.id, doc)
    libres.splice(libres.indexOf(doc), 1)
  }
  const motorSinCruzar = libres.length > 0
  // Comprobantes ya cancelados del estado de cuenta, para confirmar lo posterior al corte
  const cancelados = (estado?.documents || []).filter((d) => d.date > corte && d.pending <= 0)

  const salida = new Map<string, CambioCobro>()
  for (const f of facturas) {
    const total = Number(f.total) || 0
    const doc = cruce.get(f.id)
    if (doc) {
      const enMonedaDelComprobante = f.currency !== 'ARS' && doc.currency === f.currency
      const saldo = r2(Math.min(total, (enMonedaDelComprobante ? doc.originalPending : doc.pending) / 100))
      const paymentStatus = saldo >= total - 0.005 ? 'UNPAID' : 'PARTIAL'
      const igual = Math.abs(Number(f.balance) - saldo) < 0.005 && f.paymentStatus === paymentStatus && f.status !== 'PAID'
      salida.set(
        f.id,
        igual
          ? { accion: 'nada' }
          : { accion: 'actualizar', data: { balance: saldo, paymentStatus, ...(f.status === 'PAID' ? { status: 'PENDING' as const, paidDate: null } : {}) } }
      )
      continue
    }
    if (f.paymentStatus === 'PAID' && Number(f.balance) < 0.005) {
      salida.set(f.id, { accion: 'nada' })
      continue
    }
    const fecha = hoyArgentina(f.issueDate)
    let confirmada: boolean
    if (f.colppySyncStatus === 'MOTOR_PENDIENTE' || f.colppySyncStatus === 'MOTOR_ERROR') {
      confirmada = false
    } else if (f.colppySyncStatus === 'MOTOR_OK') {
      confirmada = true
    } else if (fecha <= corte) {
      confirmada = !motorSinCruzar
    } else {
      const centavos = Math.round(total * 100)
      const i = cancelados.findIndex((d) => d.date === fecha && (d.amount === centavos || (d as { original?: number }).original === centavos))
      confirmada = i >= 0
      if (confirmada) cancelados.splice(i, 1)
    }
    salida.set(
      f.id,
      confirmada
        ? { accion: 'actualizar', data: { balance: 0, paymentStatus: 'PAID', status: 'PAID', paidDate: f.paidDate ?? ahora } }
        : { accion: 'sinConfirmar' }
    )
  }
  return salida
}

/** Cuánto para atrás se revisan las facturas ya pagadas (por si se anuló un cobro) */
const DIAS_PAGADAS = 60

/**
 * Invoice.balance / estado de pago ← motor, cruzando por número de comprobante.
 * Reemplaza la parte de "estado de cobro" del sync de facturas de Colppy.
 */
export async function actualizarCobroFacturasDesdeMotor(): Promise<ResumenCobroFacturas> {
  const corte = fechaCorteMotor()
  const desdePagadas = new Date(Date.now() - DIAS_PAGADAS * 24 * 3600 * 1000)
  const facturas = (await prisma.invoice.findMany({
    where: {
      transactionType: { in: ['SALE', 'DEBIT_NOTE'] },
      status: { notIn: ['CANCELLED', 'DRAFT'] },
      OR: [{ paymentStatus: { not: 'PAID' } }, { balance: { gt: 0 } }, { paidDate: { gte: desdePagadas } }],
    },
    select: {
      id: true,
      invoiceNumber: true,
      transactionType: true,
      status: true,
      currency: true,
      total: true,
      balance: true,
      paymentStatus: true,
      issueDate: true,
      paidDate: true,
      colppySyncStatus: true,
      customerId: true,
      customer: { select: { cuit: true } },
    },
  })) as FacturaErp[]

  // Por tercero del motor: C-<CUIT>, o C-ERP-<id> si el cliente no tiene CUIT
  // (misma regla que el registro de ventas, src/lib/motor/venta-datos.ts)
  const porCuit = new Map<string, FacturaErp[]>()
  for (const f of facturas) {
    const cuit = soloDigitos(f.customer?.cuit)
    const party = cuit.length === 11 ? idTerceroMotor('CLIENTE', cuit) : f.customerId ? `C-ERP-${f.customerId}` : null
    if (!party) continue
    porCuit.set(party, [...(porCuit.get(party) ?? []), f])
  }

  const res: ResumenCobroFacturas = { revisadas: 0, clientes: porCuit.size, actualizadas: 0, pagadas: 0, sinConfirmar: [], sinTercero: 0, errores: [] }
  const hoy = hoyArgentina()

  const procesar = async ([party, lista]: [string, FacturaErp[]]) => {
    try {
      let pendientes: PendienteMotor[]
      try {
        pendientes = (await motorPendientes(party)).documents || []
      } catch (e) {
        // 400/404 = el motor no conoce al tercero: no se puede afirmar nada de sus facturas
        if (e instanceof MotorError && (e.status === 400 || e.status === 404)) {
          res.sinTercero++
          return
        }
        throw e
      }
      // El estado de cuenta solo hace falta si hay algo posterior al corte que no figura pendiente
      const claves = new Set(pendientes.map((d) => claveComprobante(d.reference)))
      const hayPosterior = lista.some((f) => hoyArgentina(f.issueDate) > corte && !claves.has(claveComprobante(f.invoiceNumber)) && f.paymentStatus !== 'PAID' && !String(f.colppySyncStatus ?? '').startsWith('MOTOR_'))
      const estado = hayPosterior ? await motorEstadoCuenta(party, hoy < corte ? corte : hoy) : null
      for (const [id, cambio] of decidirCobroFacturas(lista, pendientes, estado, corte)) {
        res.revisadas++
        if (cambio.accion === 'sinConfirmar') {
          res.sinConfirmar.push(lista.find((f) => f.id === id)?.invoiceNumber ?? id)
        } else if (cambio.accion === 'actualizar') {
          await prisma.invoice.update({ where: { id }, data: cambio.data })
          res.actualizadas++
          if (cambio.data.paymentStatus === 'PAID') res.pagadas++
        }
      }
    } catch (e) {
      res.errores.push(`${party}: ${(e as Error).message}`)
    }
  }

  const grupos = [...porCuit.entries()]
  const TANDA = 5
  for (let i = 0; i < grupos.length; i += TANDA) await Promise.all(grupos.slice(i, i + TANDA).map(procesar))

  logger.info(
    `[Motor] Estado de cobro: ${res.revisadas} facturas de ${res.clientes} clientes; ${res.actualizadas} actualizadas (${res.pagadas} pagadas), ${res.sinConfirmar.length} sin confirmar, ${res.sinTercero} clientes sin ficha en el motor, ${res.errores.length} errores`
  )
  return res
}
