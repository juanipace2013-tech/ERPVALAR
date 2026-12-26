/**
 * Sincronización de facturas desde Colppy a la base local (tabla Invoice).
 * Lógica compartida entre POST /api/facturacion/sync-colppy (botón de la UI)
 * y scripts/sync-colppy-diario.ts (cron de las 9:00 en el VPS).
 *
 * - Pagina automáticamente TODOS los resultados de Colppy
 * - Importa FAV/NDV/NCV emitidas (ignora borradores y recibos)
 * - Crea facturas nuevas (por colppyId) y actualiza las existentes
 * - Auto-crea/vincula clientes por colppyId o CUIT
 * - Letra E (exportación, cargada a mano en Colppy): solo se vincula con la
 *   Factura E que emitió el ERP (colppyId o PV + número); nunca crea la
 *   factura ni un cliente por el CUIT país genérico
 */

import { prisma } from '@/lib/prisma'
import { getLocalDateString } from '@/lib/utils'
import type { InvoiceStatus } from '@prisma/client'
import {
  colppyLogin as colppyLoginCentral,
  getColppyConfig,
  md5Hash,
  callColppyAPI,
  fetchAllColppyPages,
  ColppyRateLimitError,
} from '@/lib/colppy'
import { mapColppyTaxCondition } from '@/lib/colppy-tax-map'
import { colppyLeerFacturaVenta, getCachedColppySession } from '@/lib/colppy'
import { logger } from '@/lib/logger'
import { vincularEnvioColppy } from '@/lib/facturacion/vincular-envio-colppy'
import { COLPPY_SYNC_MANUAL, notaCargadaEnColppy } from '@/lib/facturacion/colppy-manual'
import { FEX_CBTE, FEX_PUNTO_VENTA_PROD, esCbteExportacion, esCuitPaisArca } from '@/lib/arca/fex-params'
import { motorHabilitado } from '@/lib/motor/cliente'
import { actualizarCobroFacturasDesdeMotor } from '@/lib/motor/sincronizar'

const PAGE_SIZE = 500

const { user: COLPPY_USER, password: COLPPY_PASSWORD, idEmpresa: COLPPY_ID_EMPRESA } = getColppyConfig()
const COLPPY_PASSWORD_MD5 = md5Hash(COLPPY_PASSWORD)

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function callColppyWithRetry(
  payload: unknown,
  getNewSession: () => Promise<{ claveSesion: string; passwordMD5: string }>,
  updatePayloadSession: (payload: unknown, claveSesion: string) => unknown
): Promise<Record<string, unknown>> {
  try {
    return await callColppyAPI<Record<string, unknown>>(payload, 120000)
  } catch (firstError: unknown) {
    // Rate limit agotado (el wrapper ya esperó y reintentó 3 veces):
    // re-loguearse no ayuda, propagar directo.
    if (firstError instanceof ColppyRateLimitError) throw firstError

    const msg = firstError instanceof Error ? firstError.message : ''
    logger.warn(`[Colppy] Primer intento falló: ${msg.substring(0, 200)}. Re-autenticando...`)

    const { claveSesion } = await getNewSession()
    const updatedPayload = updatePayloadSession(payload, claveSesion)
    await sleep(2000)
    return await callColppyAPI<Record<string, unknown>>(updatedPayload, 120000)
  }
}

async function localColppyLogin(): Promise<string> {
  const session = await colppyLoginCentral()
  logger.info(`[Sync Colppy] Login OK, sesión: ${session.claveSesion.substring(0, 8)}...`)
  return session.claveSesion
}

// Mapeos de Colppy
const tipoFacturaMap: Record<string, string> = {
  '0': 'A', '1': 'B', '2': 'C', '3': 'E', '4': 'M', '5': 'T',
}

// Mapeo CORRECTO de idTipoComprobante de Colppy:
// La letra (A/B/C/E) viene de idTipoFactura, NO del idTipoComprobante
// 4=FAV, 5=NDV, 8=NCV, 9=REC, 51=FAV MiPyme, 52=NDV MiPyme, 53=NCV MiPyme
const tipoComprobanteLabel: Record<string, string> = {
  '4': 'FAV',   // Factura de Venta A
  '5': 'NCV',   // Nota de Crédito Venta A (totales NEGATIVOS en Colppy)
  '8': 'NDV',   // Nota de Débito Venta A (totales POSITIVOS en Colppy)
  '9': 'REC',   // Recibo A (se ignora)
  '10': 'FAV',  // Factura de Venta B
  '11': 'NCV',  // Nota de Crédito Venta B
  '12': 'NDV',  // Nota de Débito Venta B
  '13': 'REC',  // Recibo B (se ignora)
  '51': 'FAV',  // Factura MiPyme
  '52': 'NDV',  // ND MiPyme
  '53': 'NCV',  // NC MiPyme
}

// Notas de Crédito (NCV) → transactionType = CREDIT_NOTE, RESTAN del total
const CREDIT_NOTE_TIPOS = new Set(['5', '11', '53'])

// Notas de Débito (NDV) → transactionType = DEBIT_NOTE, SUMAN al total
const DEBIT_NOTE_TIPOS = new Set(['8', '12', '52'])

/**
 * Tipo de comprobante ARCA (1/6 FA-FB, 3/8 NC, 2/7 ND) segun clase y letra.
 * FCE MiPyME (Colppy 51/52/53) → 201/206, 203/208, 202/207: numeran aparte,
 * así que nunca se deben cruzar con la factura común del mismo número.
 * Letra E (exportación, WSFEX; en la v1 se carga a mano en Colppy con el
 * talonario E del PV 0010) → 19 Factura E, 21 NC E, 20 ND E.
 */
export function arcaCbteTipo(transactionType: string, letra: string, tipoCompColppy?: string): number | null {
  if (letra === 'E') {
    if (transactionType === 'SALE') return FEX_CBTE.FACTURA_E
    if (transactionType === 'CREDIT_NOTE') return FEX_CBTE.NOTA_CREDITO_E
    if (transactionType === 'DEBIT_NOTE') return FEX_CBTE.NOTA_DEBITO_E
    return null
  }
  const esB = letra === 'B' || letra === 'C'
  if (tipoCompColppy === '51' || tipoCompColppy === '52' || tipoCompColppy === '53') {
    if (transactionType === 'SALE') return esB ? 206 : 201
    if (transactionType === 'CREDIT_NOTE') return esB ? 208 : 203
    if (transactionType === 'DEBIT_NOTE') return esB ? 207 : 202
    return null
  }
  if (transactionType === 'SALE') return esB ? 6 : 1
  if (transactionType === 'CREDIT_NOTE') return esB ? 8 : 3
  if (transactionType === 'DEBIT_NOTE') return esB ? 7 : 2
  return null
}

/**
 * Qué escribe el sync sobre un comprobante emitido por el ERP (ARCA) que
 * encontró en Colppy. El ERP es la fuente fiscal; de Colppy solo interesa el
 * cobro y, para las FCE, que la hayan aprobado bien.
 *
 * - Status: cobrada → PAID; si Colppy ya no la ve cobrada (recibo anulado o
 *   re-imputado) vuelve a AUTHORIZED, el estado de una emitida impaga. Nunca
 *   PENDING: la limpieza de borradores usaba PENDING para borrar.
 * - Anulada por NC total del ERP (CANCELLED): no se tocan status ni saldo (en
 *   Colppy la NC no queda imputada a la factura).
 * - FCE MiPyME (201+): se carga como borrador y el usuario la aprueba tildando
 *   FCE. Es "OK" solo si quedó marcada FCE (is_fce de leer_facturaventa; el
 *   listado la sigue informando tipo 4) o como MiPyME (51/52/53), con el mismo
 *   número que el ERP; si no, ERROR con el motivo.
 * - Exportación (19/20/21, cargada a mano en Colppy): pasa de MANUAL a OK si
 *   en Colppy tiene letra E y el mismo PV + número que el ERP. Si no coincide
 *   puede ser un id de Colppy mal pegado: ERROR con el motivo y NO se tocan
 *   estado ni saldo (serían los de otra factura).
 */
export function resolverSyncArca(
  existing: {
    status: InvoiceStatus
    cbteTipo: number | null
    pointOfSale: number | null
    cbteNumero: number | null
    colppySyncStatus?: string | null
    colppySyncError?: string | null
  },
  colppy: { statusColppy: string; tipoComp: string; nroFactura: string; isFce?: boolean; letra?: string }
): { status: InvoiceStatus; actualizarSaldo: boolean; colppySyncStatus: string; colppySyncError: string | null } {
  const anulada = existing.status === 'CANCELLED'
  const status: InvoiceStatus = anulada
    ? existing.status
    : colppy.statusColppy === 'PAID'
      ? 'PAID'
      : existing.status === 'PAID' || existing.status === 'PENDING'
        ? 'AUTHORIZED'
        : existing.status

  if (esCbteExportacion(existing.cbteTipo)) {
    const m = colppy.nroFactura.match(/^(\d{4,5})-(\d{8})$/)
    const esperado = `${String(existing.pointOfSale ?? 0).padStart(4, '0')}-${String(existing.cbteNumero ?? 0).padStart(8, '0')}`
    const nroOk = !!m && Number(m[1]) === existing.pointOfSale && Number(m[2]) === existing.cbteNumero
    const letraOk = colppy.letra === undefined || colppy.letra === 'E'
    if (!nroOk || !letraOk) {
      return {
        status: existing.status,
        actualizarSaldo: false,
        colppySyncStatus: 'ERROR',
        colppySyncError: `Cargada en Colppy ${[
          !letraOk ? `con letra ${colppy.letra} (tiene que ser E)` : null,
          !nroOk ? `con el N° ${colppy.nroFactura || '?'} (tiene que ser ${esperado})` : null,
        ]
          .filter(Boolean)
          .join(' y ')}: corregirla en Colppy o revisar el id de Colppy vinculado (el próximo sync lo vuelve a revisar)`,
      }
    }
    return { status, actualizarSaldo: !anulada, colppySyncStatus: 'OK', colppySyncError: null }
  }

  let colppySyncStatus = 'OK'
  let colppySyncError: string | null = null
  if ((existing.cbteTipo ?? 0) >= 201) {
    const m = colppy.nroFactura.match(/^(\d{4,5})-(\d{8})$/)
    const esperado = `${String(existing.pointOfSale ?? 0).padStart(4, '0')}-${String(existing.cbteNumero ?? 0).padStart(8, '0')}`
    const tipoMipyme = ['51', '52', '53'].includes(colppy.tipoComp)
    // No se pudo saber si está tildada (falló leer_facturaventa): no se
    // marca nada, se vuelve a revisar en la próxima corrida.
    if (colppy.isFce === undefined && !tipoMipyme) {
      return {
        status,
        actualizarSaldo: !anulada,
        colppySyncStatus: existing.colppySyncStatus ?? 'BORRADOR_FCE',
        colppySyncError: existing.colppySyncError ?? null,
      }
    }
    const tipoOk = !!colppy.isFce || tipoMipyme
    const nroOk = !!m && Number(m[1]) === existing.pointOfSale && Number(m[2]) === existing.cbteNumero
    if (!tipoOk || !nroOk) {
      colppySyncStatus = 'ERROR'
      colppySyncError = `Aprobada en Colppy ${[
        !tipoOk ? 'sin tildar "Factura de crédito electrónica MiPyME (FCE)"' : null,
        !nroOk ? `con el N° ${colppy.nroFactura || '?'} (tiene que ser ${esperado})` : null,
      ]
        .filter(Boolean)
        .join(' y ')}: corregirla en Colppy (el próximo sync lo vuelve a revisar)`
    }
  }
  return { status, actualizarSaldo: !anulada, colppySyncStatus, colppySyncError }
}

function mapInvoiceType(idTipoFactura: string): 'A' | 'B' | 'C' | 'E' {
  const letter = tipoFacturaMap[idTipoFactura] || 'A'
  if (['A', 'B', 'C', 'E'].includes(letter)) return letter as 'A' | 'B' | 'C' | 'E'
  return 'A'
}

function mapInvoiceStatus(idEstadoFactura: string, saldo: number): string {
  if (idEstadoFactura === '5' || saldo <= 0) return 'PAID'
  return 'PENDING'
}

function mapPaymentStatus(idEstadoFactura: string, total: number, aplicado: number): string {
  if (idEstadoFactura === '5' || aplicado >= total) return 'PAID'
  if (aplicado > 0) return 'PARTIAL'
  return 'UNPAID'
}

interface ColppyClient {
  idCliente: string
  cuit: string
  name: string
  businessName: string
  taxCondition: string
  email: string
  phone: string
  address: string
  city: string
  province: string
}

async function fetchAllColppyClients(claveSesion: string, passwordMD5: string): Promise<ColppyClient[]> {
  try {
    // Paginado: un limit fijo corta silenciosamente el listado de clientes.
    const data = await fetchAllColppyPages<Record<string, unknown>>(async (start, limit) => {
      const payload = {
        auth: { usuario: COLPPY_USER, password: passwordMD5 },
        service: { provision: 'Cliente', operacion: 'listar_cliente' },
        parameters: {
          sesion: { usuario: COLPPY_USER, claveSesion },
          idEmpresa: COLPPY_ID_EMPRESA,
          start,
          limit,
          filter: [],
          order: [{ field: 'NombreFantasia', dir: 'asc' }],
        },
      }

      const response = await callColppyWithRetry(
        payload,
        async () => {
          const newSession = await localColppyLogin()
          return { claveSesion: newSession, passwordMD5 }
        },
        (p, newSession) => {
          const pl = p as typeof payload
          return { ...pl, parameters: { ...pl.parameters, sesion: { usuario: COLPPY_USER, claveSesion: newSession } } }
        }
      ) as { result?: { estado?: number }; response?: { success?: boolean; data?: Record<string, unknown>[] } }

      if (response.result?.estado !== 0 || !response.response?.success) {
        logger.warn('[Sync Colppy] Respuesta de clientes no exitosa:', response.result)
        throw new Error('Respuesta de clientes no exitosa')
      }

      return response.response.data || []
    })

    return data.map((c: Record<string, unknown>) => ({
      idCliente: String(c.idCliente || ''),
      cuit: String(c.CUIT || ''),
      name: String(c.NombreFantasia || c.RazonSocial || ''),
      businessName: String(c.RazonSocial || ''),
      taxCondition: mapColppyTaxCondition(c.idCondicionIva, `CUIT ${c.CUIT}`).taxCondition,
      email: String(c.Email || ''),
      phone: String(c.Telefono || ''),
      address: String(c.DirPostal || ''),
      city: String(c.DirPostalCiudad || ''),
      province: String(c.DirPostalProvincia || ''),
    }))
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown'
    logger.error(`[Sync Colppy] Error cargando clientes: ${msg.substring(0, 300)}`)
    return []
  }
}

/**
 * Obtiene TODAS las facturas de Colppy paginando automáticamente.
 * Si una página falla después del retry, devuelve las facturas obtenidas hasta
 * ese punto en vez de fallar completamente (degradación graceful).
 */
async function fetchAllColppyFacturas(
  claveSesionInicial: string,
  passwordMD5: string,
  dateFromStr: string,
  dateToStr: string
): Promise<{ facturas: Record<string, unknown>[]; partial: boolean; error?: string }> {
  const allFacturas: Record<string, unknown>[] = []
  let start = 0
  let hasMore = true
  let currentSession = claveSesionInicial

  while (hasMore) {
    const payload = {
      auth: { usuario: COLPPY_USER, password: passwordMD5 },
      service: { provision: 'FacturaVenta', operacion: 'listar_facturasventa' },
      parameters: {
        sesion: { usuario: COLPPY_USER, claveSesion: currentSession },
        idEmpresa: COLPPY_ID_EMPRESA,
        start,
        limit: PAGE_SIZE,
        filter: [
          { field: 'fechaFactura', op: '>=', value: dateFromStr },
          { field: 'fechaFactura', op: '<=', value: dateToStr },
        ],
        order: { field: ['idFactura'], order: 'desc' },
      },
    }

    try {
      const response = await callColppyWithRetry(
        payload,
        async () => {
          currentSession = await localColppyLogin()
          return { claveSesion: currentSession, passwordMD5 }
        },
        (p, newSession) => {
          const pl = p as typeof payload
          currentSession = newSession
          return { ...pl, parameters: { ...pl.parameters, sesion: { usuario: COLPPY_USER, claveSesion: newSession } } }
        }
      ) as { result?: { estado?: number; mensaje?: string }; response?: { success?: boolean; data?: Record<string, unknown>[]; total?: number } }

      if (response.result?.estado !== 0 || !response.response?.success) {
        const errorMsg = response.result?.mensaje || 'Error al obtener facturas de Colppy'
        if (allFacturas.length > 0) {
          logger.warn(`[Sync Colppy] Error en página ${Math.floor(start / PAGE_SIZE) + 1}: ${errorMsg}. Devolviendo ${allFacturas.length} facturas parciales.`)
          return { facturas: allFacturas, partial: true, error: errorMsg }
        }
        throw new Error(errorMsg)
      }

      const pageData = response.response?.data || []
      allFacturas.push(...pageData)

      logger.info(`[Sync Colppy] Página ${Math.floor(start / PAGE_SIZE) + 1}: ${pageData.length} facturas (total acumulado: ${allFacturas.length})`)

      if (pageData.length < PAGE_SIZE) {
        hasMore = false
      } else {
        start += PAGE_SIZE
        // Delay entre páginas para evitar rate limit de Colppy
        await sleep(1000)
      }
    } catch (pageError: unknown) {
      const msg = pageError instanceof Error ? pageError.message : 'Error desconocido'
      if (allFacturas.length > 0) {
        logger.warn(`[Sync Colppy] Error en página ${Math.floor(start / PAGE_SIZE) + 1}: ${msg}. Devolviendo ${allFacturas.length} facturas parciales.`)
        return { facturas: allFacturas, partial: true, error: msg }
      }
      throw pageError
    }
  }

  return { facturas: allFacturas, partial: false }
}

/**
 * Busca el tipo de cambio USD→ARS para una fecha dada en la tabla ExchangeRate.
 * Cache por fecha para evitar queries repetidos durante la sync.
 */
const exchangeRateCache = new Map<string, number>()

async function getExchangeRateForDate(dateStr: string): Promise<number> {
  if (exchangeRateCache.has(dateStr)) return exchangeRateCache.get(dateStr)!

  const d = new Date(dateStr)
  const rate = await prisma.exchangeRate.findFirst({
    where: {
      fromCurrency: 'USD',
      toCurrency: 'ARS',
      validFrom: { lte: d },
      OR: [
        { validUntil: null },
        { validUntil: { gte: d } },
      ],
    },
    orderBy: { validFrom: 'desc' },
  })

  const value = rate ? Number(rate.rate) : 0
  exchangeRateCache.set(dateStr, value)
  return value
}

const DEFAULT_EXCHANGE_RATE = 1420

export interface SyncColppyResumen {
  totalColppy: number
  created: number
  updated: number
  skipped: number
  linkedToQuote: number
  customersCreated: number
  customersLinkedByCuit: number
  errors: number
  errorDetails: string[]
  skipReasons: Record<string, number>
  porTipoComprobante: Record<string, number>
  rangoFechas: { desde: string; hasta: string }
  partial?: boolean
  partialReason?: string
}

export async function syncColppyFacturas(dateFrom: Date, dateTo: Date): Promise<SyncColppyResumen> {
  const dateFromStr = getLocalDateString(dateFrom)
  const dateToStr = getLocalDateString(dateTo)

  // Motor contable propio (MOTOR_CONTABLE=1): las facturas ya nacen en el ERP y
  // Colppy no se consulta. Lo único que queda de este sync es el estado de
  // cobro (saldo / pagada), que se toma del motor por número de comprobante.
  if (motorHabilitado()) {
    const r = await actualizarCobroFacturasDesdeMotor()
    return {
      totalColppy: 0,
      created: 0,
      updated: r.actualizadas,
      skipped: r.sinConfirmar.length,
      linkedToQuote: 0,
      customersCreated: 0,
      customersLinkedByCuit: 0,
      errors: r.errores.length,
      errorDetails: r.errores.slice(0, 50),
      skipReasons: r.sinConfirmar.length ? { 'Sin confirmar en el motor contable (no se tocan)': r.sinConfirmar.length } : {},
      porTipoComprobante: {},
      rangoFechas: { desde: dateFromStr, hasta: dateToStr },
    }
  }

  logger.info(`[Sync Colppy] Sincronizando facturas desde ${dateFromStr} hasta ${dateToStr}...`)

  // 1. Login a Colppy
  const claveSesion = await localColppyLogin()
  const passwordMD5 = COLPPY_PASSWORD_MD5

  // 2. Fetch TODAS las facturas de Colppy con paginación (con degradación graceful)
  const fetchResult = await fetchAllColppyFacturas(claveSesion, passwordMD5, dateFromStr, dateToStr)
  const colppyFacturas = fetchResult.facturas
  const fetchPartial = fetchResult.partial
  logger.info(`[Sync Colppy] Total: ${colppyFacturas.length} facturas obtenidas de Colppy${fetchPartial ? ' (PARCIAL - sesión expirada)' : ''}`)

  // 3. Obtener mapeo de clientes Colppy -> local (múltiples estrategias)
  const customers = await prisma.customer.findMany({
    select: { id: true, colppyId: true, cuit: true, name: true },
  })
  const customerByColppyId = new Map<string, string>()
  const customerByCuit = new Map<string, string>()
  for (const c of customers) {
    if (c.colppyId) customerByColppyId.set(c.colppyId, c.id)
    if (c.cuit) customerByCuit.set(c.cuit.replace(/\D/g, ''), c.id)
  }
  logger.info(`[Sync Colppy] Clientes locales: ${customers.length} total, ${customerByColppyId.size} con colppyId, ${customerByCuit.size} con CUIT`)

  const colppyClients = await fetchAllColppyClients(claveSesion, passwordMD5)
  const colppyClientMap = new Map(colppyClients.map((c) => [c.idCliente, c]))
  logger.info(`[Sync Colppy] Clientes Colppy cargados: ${colppyClients.length}`)

  // Con orderBy: sin él Postgres devuelve una fila cualquiera y el comodín
  // cambiaba de persona (el análisis de facturación lo identifica igual).
  const systemUser = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } })
  if (!systemUser) {
    throw new Error('No hay usuarios en el sistema')
  }

  // Pre-cargar cotizaciones ACCEPTED/CONVERTED para vincular con facturas importadas
  const quotesForMatching = await prisma.quote.findMany({
    where: {
      status: { in: ['ACCEPTED', 'CONVERTED'] },
      date: { gte: dateFrom },
    },
    select: { id: true, customerId: true, total: true, salesPersonId: true },
    orderBy: { date: 'desc' },
  })
  const quotesByCustomer = new Map<string, typeof quotesForMatching>()
  for (const q of quotesForMatching) {
    const existing = quotesByCustomer.get(q.customerId) || []
    existing.push(q)
    quotesByCustomer.set(q.customerId, existing)
  }

  // 4. Limpiar datos no válidos de syncs anteriores
  try {
    const deletedREC = await prisma.invoice.deleteMany({
      where: { colppyId: { not: null }, notes: { startsWith: 'REC ' } },
    })
    if (deletedREC.count > 0) {
      logger.info(`[Sync Colppy] Eliminados ${deletedREC.count} recibos (REC) de syncs anteriores`)
    }

    // (Hasta el 1/10/2026 acá se "limpiaban borradores": facturas PENDING cuyo
    // número no empezaba con "0003-0000". Desde que la numeración pasó la
    // 0003-00010000 eso borraba TODAS las facturas reales impagas, que el
    // mismo sync volvía a crear sin ítems ni cotización. El sync solo importa
    // comprobantes emitidos (ver filtro de estado), así que no hay borradores
    // que limpiar. Los envíos que quedaron sin factura se reparan con
    // scripts/reparar-envios-colppy.ts.)
  } catch (err) {
    logger.warn('[Sync Colppy] No se pudieron eliminar registros antiguos:', err instanceof Error ? err.message : err)
  }

  // 5. Procesar cada factura
  let created = 0
  let updated = 0
  let skipped = 0
  let linkedToQuote = 0
  let customersCreated = 0
  let customersLinkedByCuit = 0
  const errors: string[] = []
  const porTipoComprobante: Record<string, number> = {}
  const skipReasons: Record<string, number> = {}

  // Primera pasada: recolectar TCs de facturas USD para usar en facturas ARS
  const usdRatesByDate = new Map<string, number>()
  for (const f of colppyFacturas) {
    const rate = parseFloat(String(f.rate || '0'))
    if (rate > 1) {
      const fecha = String(f.fechaFactura || '').split(' ')[0]
      if (fecha) usdRatesByDate.set(fecha, rate)
    }
  }
  logger.info(`[Sync Colppy] TCs USD recolectados de ${usdRatesByDate.size} fechas distintas`)

  function findClosestUsdRate(dateStr: string): number {
    if (usdRatesByDate.has(dateStr)) return usdRatesByDate.get(dateStr)!
    const target = new Date(dateStr).getTime()
    let closestRate = 0
    let minDiff = Infinity
    for (const [d, r] of usdRatesByDate) {
      const diff = Math.abs(new Date(d).getTime() - target)
      if (diff < minDiff) {
        minDiff = diff
        closestRate = r
      }
    }
    return closestRate || DEFAULT_EXCHANGE_RATE
  }

  // Factura que el ERP mandó a Colppy (CotizacionFactura con el mismo id):
  // recupera cotización, número real e ítems. Best effort: no corta el sync.
  let vinculadasEnvio = 0
  const vincularConEnvio = async (inv: { id: string; colppyId: string | null; invoiceNumber: string; currency: string; quoteId: string | null }) => {
    if (!inv.colppyId) return
    try {
      const r = await prisma.$transaction((tx) =>
        vincularEnvioColppy(
          tx,
          { id: inv.id, colppyId: inv.colppyId!, invoiceNumber: inv.invoiceNumber, currency: inv.currency, quoteId: inv.quoteId },
          { systemUserId: systemUser.id }
        )
      )
      if (r.vinculado && (r.quoteCambiado || r.itemsCreados)) vinculadasEnvio++
    } catch (e) {
      logger.warn(`[Sync Colppy] No se pudo vincular la factura ${inv.invoiceNumber} con su envío: ${(e as Error).message}`)
    }
  }

  for (const f of colppyFacturas) {
    const idFactura = String(f.idFactura || '')
    if (!idFactura) {
      skipReasons['sin_idFactura'] = (skipReasons['sin_idFactura'] || 0) + 1
      skipped++; continue
    }

    // Solo importar facturas EMITIDAS: 3 = Aprobada, 5 = Cobrada, 6 =
    // Parcialmente Cobrada (antes se salteaba: esas facturas no existían en
    // el ERP). 1/2 = borrador, 4 = anulada.
    const idEstado = String(f.idEstadoFactura || '')
    if (idEstado !== '3' && idEstado !== '5' && idEstado !== '6') {
      skipReasons[`estado_${idEstado}`] = (skipReasons[`estado_${idEstado}`] || 0) + 1
      skipped++; continue
    }

    // Tipos aceptados: FAV(4,10,51), NCV(5,11,53), NDV(8,12,52). Ignorados: REC(9,13)
    const tipoComp = String(f.idTipoComprobante || '4')
    const tiposVenta = ['4', '5', '8', '10', '11', '12', '51', '52', '53']
    if (!tiposVenta.includes(tipoComp)) {
      skipReasons[`tipo_${tipoComp}`] = (skipReasons[`tipo_${tipoComp}`] || 0) + 1
      skipped++; continue
    }

    const idCliente = String(f.idCliente || '')

    // Factura/NC/ND E (exportación): en Colppy el cliente del exterior lleva el
    // "CUIT país" genérico de ARCA (55000000034 = cualquier persona jurídica de
    // Chile), que comparten todos los clientes de ese país. Nunca se vincula
    // ni se crea un cliente por ese CUIT (sería un cliente fantasma que junta
    // a todos): la E se engancha con la Factura E que emitió el ERP (por
    // colppyId o PV + número, más abajo) y usa su cliente. Nunca se importa
    // una E que el ERP no emitió.
    const letraColppy = mapInvoiceType(String(f.idTipoFactura || '0'))
    const pvColppy = Number(String(f.nroFactura || '').match(/^(\d{4,5})-\d{8}$/)?.[1] ?? NaN)
    const esExportacion = letraColppy === 'E' || pvColppy === FEX_PUNTO_VENTA_PROD
    if (esExportacion && letraColppy !== 'E') {
      // El PV 0010 es solo de exportación (en ARCA "Comprobantes de
      // Exportación - Web Services"): con otra letra está mal cargada.
      skipReasons['exportacion_letra_incorrecta'] = (skipReasons['exportacion_letra_incorrecta'] || 0) + 1
      skipped++
      errors.push(
        `Factura ${idFactura}: ${String(f.nroFactura)} está cargada en Colppy con letra ${letraColppy} en el PV ` +
          `${String(FEX_PUNTO_VENTA_PROD).padStart(4, '0')}, que es solo de exportación: tiene que ser letra E. No se importa.`
      )
      continue
    }

    // Estrategia de matching de cliente: 1) colppyId, 2) CUIT, 3) auto-crear.
    // Un CUIT país genérico de ARCA (cliente del exterior) nunca vincula ni crea.
    let localCustomerId = customerByColppyId.get(idCliente)
    const cuitEsPais = esCuitPaisArca(colppyClientMap.get(idCliente)?.cuit)

    if (!localCustomerId && !esExportacion && !cuitEsPais) {
      const colppyClient = colppyClientMap.get(idCliente)
      if (colppyClient?.cuit) {
        const cuitClean = colppyClient.cuit.replace(/\D/g, '')
        const matchedByCuit = customerByCuit.get(cuitClean)
        if (matchedByCuit) {
          localCustomerId = matchedByCuit
          customersLinkedByCuit++
          await prisma.customer.update({
            where: { id: matchedByCuit },
            data: { colppyId: idCliente },
          })
          customerByColppyId.set(idCliente, matchedByCuit)
        }
      }
    }

    if (!localCustomerId && !esExportacion && cuitEsPais) {
      skipReasons['cliente_cuit_pais'] = (skipReasons['cliente_cuit_pais'] || 0) + 1
    } else if (!localCustomerId && !esExportacion) {
      // Auto-crear cliente desde datos de Colppy
      const colppyClient = colppyClientMap.get(idCliente)
      if (colppyClient && colppyClient.cuit) {
        try {
          const upsertedCustomer = await prisma.customer.upsert({
            where: { cuit: colppyClient.cuit },
            update: {
              colppyId: idCliente,
              businessName: colppyClient.businessName || undefined,
              email: colppyClient.email || undefined,
              phone: colppyClient.phone || undefined,
              address: colppyClient.address || undefined,
              city: colppyClient.city || undefined,
              province: colppyClient.province || undefined,
            },
            create: {
              name: colppyClient.name || colppyClient.businessName || `Cliente Colppy ${idCliente}`,
              businessName: colppyClient.businessName || null,
              cuit: colppyClient.cuit,
              taxCondition: colppyClient.taxCondition as 'RESPONSABLE_INSCRIPTO' | 'MONOTRIBUTO' | 'EXENTO' | 'CONSUMIDOR_FINAL',
              email: colppyClient.email || null,
              phone: colppyClient.phone || null,
              address: colppyClient.address || null,
              city: colppyClient.city || null,
              province: colppyClient.province || null,
              colppyId: idCliente,
              notes: 'Auto-creado desde sync Colppy',
            },
          })
          localCustomerId = upsertedCustomer.id
          customerByColppyId.set(idCliente, upsertedCustomer.id)
          customerByCuit.set(colppyClient.cuit.replace(/\D/g, ''), upsertedCustomer.id)
          customersCreated++
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Unknown error'
          skipReasons['cliente_crear_error'] = (skipReasons['cliente_crear_error'] || 0) + 1
          errors.push(`Factura ${idFactura}: Error creando/actualizando cliente ${colppyClient.name}: ${msg}`)
        }
      } else {
        skipReasons['sin_cliente_colppy'] = (skipReasons['sin_cliente_colppy'] || 0) + 1
      }
    }

    if (!localCustomerId && !esExportacion) {
      skipped++
      continue
    }

    // Log de debug para NCV/NDV y facturas con total negativo
    const _totalDebug = parseFloat(String(f.totalFactura || '0'))
    const _labelDebug = tipoComprobanteLabel[tipoComp] || '?'
    if (_totalDebug < 0 || CREDIT_NOTE_TIPOS.has(tipoComp) || DEBIT_NOTE_TIPOS.has(tipoComp)) {
      logger.info(`[Sync Debug] ${String(f.nroFactura)} idTipoComprobante:${tipoComp} (${_labelDebug}) totalFactura:${_totalDebug} idMoneda:${String(f.idMoneda || 'null')} rate:${String(f.rate || 'null')} → ${CREDIT_NOTE_TIPOS.has(tipoComp) ? 'CREDIT_NOTE' : DEBIT_NOTE_TIPOS.has(tipoComp) ? 'DEBIT_NOTE' : 'SALE'}`)
    }

    // REGLA DEFINITIVA de moneda: rate > 1 → USD (el rate es el TC); rate 0/1/null → ARS
    const rawRate = parseFloat(String(f.rate || '0'))
    const esUSD = rawRate > 1

    // Colppy devuelve totalFactura SIEMPRE en ARS (moneda fiscal).
    const totalFacturaARS = parseFloat(String(f.totalFactura || '0'))
    const aplicadoARS = parseFloat(String(f.totalaplicado || '0'))
    const netoGravadoARS = parseFloat(String(f.netoGravado || '0'))
    const totalIVAARS = parseFloat(String(f.totalIVA || '0'))
    const fechaFactura = String(f.fechaFactura || getLocalDateString()).split(' ')[0]

    let monedaCode: string
    let tipoCambio: number
    let total: number
    let aplicado: number
    let subtotalVal: number
    let taxAmountVal: number

    if (esUSD) {
      monedaCode = 'USD'
      tipoCambio = rawRate
      total = Math.round((totalFacturaARS / tipoCambio) * 100) / 100
      aplicado = Math.round((aplicadoARS / tipoCambio) * 100) / 100
      subtotalVal = Math.round((netoGravadoARS / tipoCambio) * 100) / 100
      taxAmountVal = Math.round((totalIVAARS / tipoCambio) * 100) / 100
    } else {
      monedaCode = 'ARS'
      total = totalFacturaARS
      aplicado = aplicadoARS
      subtotalVal = netoGravadoARS
      taxAmountVal = totalIVAARS
      const tcDelDia = await getExchangeRateForDate(fechaFactura)
      tipoCambio = tcDelDia > 0 ? tcDelDia : findClosestUsdRate(fechaFactura)
    }

    const esNotaCredito = CREDIT_NOTE_TIPOS.has(tipoComp)
    const esNotaDebito = DEBIT_NOTE_TIPOS.has(tipoComp)

    // REGLA DE NEGOCIO: NDV (Notas de Débito) SIEMPRE son en ARS
    // Son por diferencia de cambio y nunca en USD, sin importar rate/idMoneda
    if (esNotaDebito && monedaCode === 'USD') {
      logger.info(`[Sync] NDV ${String(f.nroFactura)} forzada a ARS (era USD con rate=${rawRate}). Total ARS: ${totalFacturaARS}`)
      monedaCode = 'ARS'
      total = totalFacturaARS
      aplicado = aplicadoARS
      subtotalVal = netoGravadoARS
      taxAmountVal = totalIVAARS
      const tcDelDia = await getExchangeRateForDate(fechaFactura)
      tipoCambio = tcDelDia > 0 ? tcDelDia : findClosestUsdRate(fechaFactura)
    }

    if (esNotaCredito) {
      // NCV: Colppy envía totalFactura NEGATIVO, guardamos positivo
      total = Math.abs(total)
      aplicado = Math.abs(aplicado)
      subtotalVal = Math.abs(subtotalVal)
      taxAmountVal = Math.abs(taxAmountVal)
    }

    const saldo = Math.max(0, total - aplicado)
    const tipoLetra = tipoFacturaMap[String(f.idTipoFactura || '0')] || 'A'
    const compLabel = tipoComprobanteLabel[tipoComp] || 'FAV'

    let transactionType: 'SALE' | 'CREDIT_NOTE' | 'DEBIT_NOTE'
    if (esNotaCredito) {
      transactionType = 'CREDIT_NOTE'
    } else if (esNotaDebito) {
      transactionType = 'DEBIT_NOTE'
    } else {
      transactionType = 'SALE'
    }

    const tipoKey = `${compLabel} ${tipoLetra}`
    porTipoComprobante[tipoKey] = (porTipoComprobante[tipoKey] || 0) + 1

    // Intentar vincular con cotización existente por customerId + total similar (±5%)
    // Solo para FAV/NDV, no para notas de crédito
    let matchedQuoteId: string | null = null
    let matchedSalesPersonId: string | null = null
    if (!esNotaCredito && localCustomerId) {
      const customerQuotes = quotesByCustomer.get(localCustomerId)
      if (customerQuotes && total > 0) {
        const tolerance = 0.05 // 5%
        const match = customerQuotes.find((q) => {
          const quoteTotal = Number(q.total)
          if (quoteTotal === 0) return false
          const diff = Math.abs(quoteTotal - total) / quoteTotal
          return diff <= tolerance
        })
        if (match) {
          matchedQuoteId = match.id
          matchedSalesPersonId = match.salesPersonId
        }
      }
    }

    const invoiceData = {
      invoiceNumber: String(f.nroFactura || `COLPPY-${idFactura}`),
      invoiceType: mapInvoiceType(String(f.idTipoFactura || '0')),
      transactionType,
      quoteId: matchedQuoteId,
      // Si se vinculó con cotización, usar su vendedor; si no, fallback a usuario del sistema
      userId: matchedSalesPersonId || systemUser.id,
      status: mapInvoiceStatus(String(f.idEstadoFactura || '3'), saldo) as 'PENDING' | 'PAID',
      currency: monedaCode as 'ARS' | 'USD' | 'EUR',
      exchangeRate: tipoCambio > 0 ? tipoCambio : null,
      subtotal: subtotalVal,
      taxAmount: taxAmountVal,
      discount: 0,
      total,
      balance: saldo,
      paymentStatus: mapPaymentStatus(String(f.idEstadoFactura || '3'), total, aplicado) as 'UNPAID' | 'PARTIAL' | 'PAID',
      issueDate: new Date(fechaFactura + 'T12:00:00'), // T12:00 evita desfase UTC→AR timezone
      dueDate: new Date(String(f.fechaPago || fechaFactura).split(' ')[0] + 'T12:00:00'),
      cae: String(f.cae || '') || null,
      afipStatus: f.cae ? 'APPROVED' as const : 'PENDING' as const,
      colppyId: idFactura,
      notes: `${compLabel} ${tipoLetra} - Importado desde Colppy${matchedQuoteId ? ' (vinculado a cotización)' : ''}`,
    }

    try {
      let existing = await prisma.invoice.findFirst({ where: { colppyId: idFactura } })
      // Comprobante emitido por el ERP que quedo sin colppyId (alta fallida y
      // cargado a mano en Colppy, o reintento aun no corrido): vincular por
      // PV + tipo ARCA + numero.
      if (!existing) {
        const m = String(f.nroFactura || '').match(/^(\d{4,5})-(\d{8})$/)
        const cbteTipoArca = m ? arcaCbteTipo(transactionType, invoiceData.invoiceType, tipoComp) : null
        if (m && cbteTipoArca) {
          existing = await prisma.invoice.findFirst({
            where: { emitidaPor: 'ARCA', pointOfSale: Number(m[1]), cbteTipo: cbteTipoArca, cbteNumero: Number(m[2]) },
          })
        }
        if (existing && existing.colppyId && esExportacion) {
          // La Factura E del ERP ya está vinculada a OTRA factura de Colppy con
          // el mismo número: esta es una segunda carga a mano. No se toca nada.
          skipReasons['exportacion_duplicada_en_colppy'] = (skipReasons['exportacion_duplicada_en_colppy'] || 0) + 1
          skipped++
          errors.push(
            `Factura ${idFactura}: ${tipoKey} ${String(f.nroFactura)} parece cargada dos veces en Colppy ` +
              `(la ${existing.invoiceNumber} del ERP ya está vinculada a la factura ${existing.colppyId} de Colppy): anular la que sobra`
          )
          continue
        }
        if (existing && !existing.colppyId) {
          // Carga manual (Factura E) que nadie vinculó a mano antes del sync:
          // se vincula acá y la nota deja de decir "PENDIENTE de cargar"
          const manual = existing.colppySyncStatus === COLPPY_SYNC_MANUAL
          await prisma.invoice.update({
            where: { id: existing.id },
            data: { colppyId: idFactura, ...(manual ? { notes: notaCargadaEnColppy(existing.notes, idFactura) } : {}) },
          })
          await prisma.cotizacionFactura.updateMany({ where: { invoiceId: existing.id }, data: { colppyInvoiceId: idFactura } })
          if (manual) {
            logger.info(`[Sync Colppy] ${existing.invoiceNumber} (carga manual) vinculada por PV + número a la factura ${idFactura} de Colppy`)
          }
        }
      }

      if (existing && existing.emitidaPor === 'ARCA') {
        // Factura emitida por el ERP (ARCA) y cargada en Colppy como Aprobada:
        // el ERP es la fuente de verdad fiscal (número, CAE, importes). De
        // Colppy solo interesa lo que pasa DESPUÉS: cobros, saldo, estado.
        // FCE: el tilde "FCE MiPyME" no viene en el listado, solo en
        // leer_facturaventa (is_fce). Se consulta mientras no esté confirmada.
        let isFce: boolean | undefined
        if ((existing.cbteTipo ?? 0) >= 201 && existing.colppySyncStatus !== 'OK') {
          try {
            const det = await colppyLeerFacturaVenta(await getCachedColppySession(), idFactura)
            isFce = String(det?.is_fce ?? '') === '1'
          } catch (e) {
            logger.warn(`[Sync Colppy] No se pudo leer is_fce de ${idFactura}: ${(e as Error).message}`)
          }
        }
        const fceSinVerificar = (existing.cbteTipo ?? 0) >= 201 && existing.colppySyncStatus === 'OK'
        const r = resolverSyncArca(existing, {
          statusColppy: invoiceData.status,
          tipoComp,
          nroFactura: String(f.nroFactura || ''),
          // ya confirmada en una corrida anterior: no se vuelve a consultar
          isFce: fceSinVerificar ? true : isFce,
          letra: invoiceData.invoiceType,
        })
        const { status: statusArca, actualizarSaldo, colppySyncStatus: syncStatusArca, colppySyncError: syncErrorArca } = r

        await prisma.invoice.update({
          where: { id: existing.id },
          data: {
            status: statusArca,
            ...(actualizarSaldo ? { paymentStatus: invoiceData.paymentStatus, balance: invoiceData.balance } : {}),
            colppySyncStatus: syncStatusArca,
            colppySyncError: syncErrorArca,
          },
        })
        updated++
      } else if (existing) {
        // Actualizar (NO sobreescribir userId/quoteId para preservar asignación manual)
        await prisma.invoice.update({
          where: { id: existing.id },
          data: {
            // Graduar el borrador del ERP al número real del comprobante
            // cuando Colppy lo emite (mismo colppyId). Mantiene quoteId e
            // InvoiceItems del envío original.
            ...(existing.invoiceNumber.startsWith('BORRADOR-COLPPY-') && {
              invoiceNumber: invoiceData.invoiceNumber,
            }),
            transactionType: invoiceData.transactionType,
            status: invoiceData.status,
            paymentStatus: invoiceData.paymentStatus,
            balance: invoiceData.balance,
            total: invoiceData.total,
            subtotal: invoiceData.subtotal,
            taxAmount: invoiceData.taxAmount,
            currency: invoiceData.currency,
            exchangeRate: invoiceData.exchangeRate,
            cae: invoiceData.cae,
            afipStatus: invoiceData.afipStatus,
            notes: invoiceData.notes,
          },
        })
        updated++
        await vincularConEnvio({ ...existing, currency: invoiceData.currency, invoiceNumber: existing.invoiceNumber.startsWith('BORRADOR-COLPPY-') ? invoiceData.invoiceNumber : existing.invoiceNumber })
      } else if (esExportacion || !localCustomerId) {
        // E en Colppy sin la Factura E del ERP que la respalde: no se importa
        // (ni se crea su cliente). Casi siempre es un número mal cargado.
        skipReasons['exportacion_sin_factura_erp'] = (skipReasons['exportacion_sin_factura_erp'] || 0) + 1
        skipped++
        errors.push(
          esExportacion && transactionType === 'CREDIT_NOTE'
            ? // El ERP todavía no emite NC E (se hacen en RCEL): la comisión de la Factura E no se anula sola
              `Factura ${idFactura}: NC E ${String(f.nroFactura || '?')} está en Colppy y el ERP no importa NC E. ` +
                'Si anula una Factura E emitida por el ERP, anular A MANO su comisión (envío de la cotización): ' +
                'el ERP la va a mostrar cobrada por el saldo 0 de Colppy. No se importa.'
            : `Factura ${idFactura}: ${tipoKey} ${String(f.nroFactura || '?')} está en Colppy pero no coincide con ninguna Factura E ` +
                'emitida por el ERP (se busca por PV + número): revisar el número en Colppy o pegar su id en la factura del ERP. No se importa.'
        )
      } else {
        const nueva = await prisma.invoice.create({ data: { ...invoiceData, customerId: localCustomerId } })
        if (matchedQuoteId) linkedToQuote++
        created++
        await vincularConEnvio(nueva)
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error'
      errors.push(`Factura ${idFactura}: ${msg}`)
    }
  }

  logger.info(`[Sync Colppy] Resultado: ${created} creadas (${linkedToQuote} vinculadas a cotización), ${updated} actualizadas, ${skipped} omitidas, ${errors.length} errores, ${vinculadasEnvio} vinculadas a su envío del ERP`)
  logger.info(`[Sync Colppy] Clientes: ${customersCreated} creados, ${customersLinkedByCuit} vinculados por CUIT`)
  if (Object.keys(skipReasons).length > 0) {
    logger.info('[Sync Colppy] Razones de omisión:', JSON.stringify(skipReasons))
  }

  return {
    totalColppy: colppyFacturas.length,
    created,
    updated,
    skipped,
    linkedToQuote,
    customersCreated,
    customersLinkedByCuit,
    errors: errors.length,
    errorDetails: errors.slice(0, 20),
    skipReasons,
    porTipoComprobante,
    rangoFechas: { desde: dateFromStr, hasta: dateToStr },
    ...(fetchPartial ? {
      partial: true,
      partialReason: `Sesión de Colppy expiró durante la paginación. Se importaron ${colppyFacturas.length} facturas parciales. ${fetchResult.error || ''}`.trim(),
    } : {}),
  }
}
