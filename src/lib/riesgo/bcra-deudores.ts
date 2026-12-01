/* eslint-disable @typescript-eslint/no-explicit-any -- respuestas crudas del BCRA, código movido tal cual desde /api/bcra/[cuit] */
/**
 * Central de Deudores del BCRA (API pública, sin clave): deudas del último
 * período, históricas y cheques rechazados de un CUIT.
 *
 * Lo usan /api/bcra/[cuit] (pantalla de análisis crediticio) y el monitor de
 * riesgo de la cartera (src/lib/riesgo/monitor.ts). Ambos comparten la cola
 * con cooldown global: el BCRA limita por IP.
 */
import { logger } from '@/lib/logger'

const BCRA_BASE = 'https://api.bcra.gob.ar/CentralDeDeudores/v1.0'
const GLOBAL_COOLDOWN_MS = 10000 // mínimo 10s entre consultas nuevas al BCRA
const FETCH_TIMEOUT_MS = 8000 // corte por intento (AbortController) para no quedar colgados
const MAX_RETRIES = 3 // intentos por endpoint del BCRA
const BACKOFF_BASE_MS = 500 // backoff exponencial: 500ms, 1s, 2s

export type Semaforo = 'verde' | 'amarillo' | 'rojo'

export interface BcraResumen {
  situacionPeor: number
  montoTotalDeuda: number
  cantidadEntidades: number
  cantidadChequesRechazados: number
  semaforo: Semaforo
}

export interface BcraData {
  cuit: string
  denominacion: string
  /** true = el CUIT no figura en el BCRA (los tres registros dieron 404) */
  noData: boolean
  deudas: any
  historicas: any
  cheques: any
  resumen: BcraResumen
}

export type BcraConsulta =
  | { tipo: 'ok'; data: BcraData }
  /** El BCRA rechazó el CUIT por validación (400): no cachear */
  | { tipo: 'cuit-invalido'; detalle: unknown }
  /** Caída / rate-limit después de los reintentos */
  | { tipo: 'caido'; motivo: string; error?: unknown }

// ── Rate limit global ────────────────────────────────────────────────────────
let lastBcraCallTime = 0
let queuePromise: Promise<void> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const p = queuePromise.then(async () => {
    const now = Date.now()
    const elapsed = now - lastBcraCallTime
    if (elapsed < GLOBAL_COOLDOWN_MS) {
      const wait = GLOBAL_COOLDOWN_MS - elapsed
      logger.info(`[BCRA] Rate limit: esperando ${wait}ms antes de la próxima consulta`)
      await sleep(wait)
    }
  })

  const result = p.then(fn).finally(() => {
    lastBcraCallTime = Date.now()
  })

  queuePromise = result.then(() => {}, () => {})

  return result
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function normalizeCuit(cuit: string): string {
  return cuit.replace(/[-.\s]/g, '').slice(0, 11)
}

export function formatCuit(cuit: string): string {
  const c = normalizeCuit(cuit)
  return `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}`
}

export function calcularSemaforo(situacionPeor: number, cantidadCheques: number): Semaforo {
  if (situacionPeor >= 4) return 'rojo'
  if (situacionPeor >= 2 || cantidadCheques > 0) return 'amarillo'
  return 'verde'
}

/**
 * Fetch al BCRA con timeout por intento (AbortController) y retry/backoff.
 * Clasificación de respuestas (NO todo es error):
 *  - 200: OK → devolver para cachear.
 *  - 400: CUIT rechazado por el BCRA (validación) → NO reintentar, NO cachear.
 *  - 404: el CUIT no tiene datos → respuesta VÁLIDA "sin datos", NO reintentar.
 *  - 429 (rate-limit por IP) / 5xx (incluye el 500 documentado) / red / TLS / timeout
 *    → transitorios: reintentar con backoff y, si se agotan, lanzar (→ fallback a cache).
 */
async function fetchBCRAWithRetry(url: string, maxRetries = MAX_RETRIES): Promise<any> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      let response: Response
      try {
        response = await fetch(url, {
          headers: { 'Accept': 'application/json' },
          signal: controller.signal,
          cache: 'no-store',
        })
      } finally {
        clearTimeout(timeout)
      }

      // 404 = el CUIT no tiene datos. Respuesta válida, no error → no reintentar.
      if (response.status === 404) {
        logger.info(`[BCRA] ${url} → 404 (sin datos)`)
        return { status: 404, errorMessages: ['Sin información'] }
      }

      // 400 = CUIT rechazado por validación del propio BCRA → no reintentar, no cachear.
      if (response.status === 400) {
        logger.warn(`[BCRA] ${url} → 400 (CUIT inválido para el BCRA)`)
        return { status: 400, errorMessages: ['CUIT inválido para el BCRA'] }
      }

      // 429 (rate-limit por IP) y 5xx (incluye el 500 documentado) → transitorios: reintentar.
      if (response.status === 429 || response.status >= 500) {
        logger.warn(`[BCRA] Intento ${attempt + 1}/${maxRetries} → ${response.status}, reintentando...`)
        if (attempt < maxRetries - 1) await sleep(BACKOFF_BASE_MS * Math.pow(2, attempt))
        continue
      }

      const text = await response.text()
      if (!text) {
        logger.warn(`[BCRA] Respuesta vacía de ${url}`)
        return { status: response.status, errorMessages: ['Respuesta vacía del BCRA'] }
      }

      return JSON.parse(text)
    } catch (error: any) {
      // Red / TLS / timeout (abort) → transitorios: reintentar.
      logger.warn(`[BCRA] Intento ${attempt + 1}/${maxRetries} → Error: ${error.message}`)
      if (attempt < maxRetries - 1) {
        await sleep(BACKOFF_BASE_MS * Math.pow(2, attempt))
      }
    }
  }
  throw new Error(`BCRA API no disponible después de ${maxRetries} intentos`)
}

/**
 * Consulta los tres registros del BCRA para un CUIT (11 dígitos, ya
 * normalizado) y arma el resultado con resumen y semáforo. No cachea ni
 * guarda historial: eso lo decide quien llama.
 */
export async function consultarCentralDeudores(cuit: string): Promise<BcraConsulta> {
  let deudas: any
  let historicas: any
  let cheques: any

  try {
    ;({ deudas, historicas, cheques } = await enqueue(async () => {
      // Las 3 consultas son independientes → en paralelo dentro del mismo turno
      // de la cola (el cooldown global se aplica una sola vez al grupo)
      const [d, h, c] = await Promise.all([
        fetchBCRAWithRetry(`${BCRA_BASE}/Deudas/${cuit}`),
        fetchBCRAWithRetry(`${BCRA_BASE}/Deudas/Historicas/${cuit}`),
        fetchBCRAWithRetry(`${BCRA_BASE}/Deudas/ChequesRechazados/${cuit}`),
      ])
      return { deudas: d, historicas: h, cheques: c }
    }))
  } catch (error) {
    return { tipo: 'caido', motivo: 'Error después de reintentos', error }
  }

  // ── 400 del BCRA = CUIT rechazado por validación: error nuestro, NO cachear, NO stale ──
  if (deudas?.status === 400) {
    logger.warn(`[BCRA] 400 del BCRA para ${cuit} — no se cachea`)
    return { tipo: 'cuit-invalido', detalle: deudas?.errorMessages }
  }

  // ── "Sin datos": el CUIT no figura en ninguno de los tres registros (todos 404) ──
  const noData =
    deudas?.status === 404 &&
    historicas?.status === 404 &&
    cheques?.status === 404

  // ── Verificar si todas las llamadas fallaron por error transitorio (no 404) ──
  const allFailed =
    deudas?.status >= 400 &&
    historicas?.status >= 400 &&
    cheques?.status >= 400

  if (allFailed && !noData) {
    // Algún 5xx/429 quedó como status >= 400 en las tres → tratar como caída
    return { tipo: 'caido', motivo: 'Todas las llamadas fallaron' }
  }

  // ── Deudas: extraer entidades del período más reciente ──
  const periodos: any[] =
    deudas?.status === 200 ? (deudas?.results?.periodos ?? []) : []

  const periodosOrdenados = [...periodos].sort((a, b) =>
    a.periodo.localeCompare(b.periodo)
  )
  const periodoActual = periodosOrdenados[periodosOrdenados.length - 1]
  const entidadesRaw: any[] = periodoActual?.entidades ?? []

  logger.info(
    `[BCRA] Periodo actual=${periodoActual?.periodo}, entidades=${entidadesRaw.length}`
  )

  const entidadesMapped = entidadesRaw.map((e: any) => ({
    entidad: typeof e.entidad === 'number' ? e.entidad : 0,
    entidadNombre: typeof e.entidad === 'string' ? e.entidad : undefined,
    situacion: e.situacion,
    monto: e.monto,
    diasAtrasoPago: e.diasAtrasoPago === 'N/A' ? null : e.diasAtrasoPago,
    refinanciaciones: e.refinanciaciones,
    recategorizacionObligacion: e.recategorizacionOblig,
    situacionJuridica: e.situacionJuridica,
    procesoJudicial: e.procesoJud,
  }))

  const situacionPeor =
    entidadesMapped.length > 0
      ? Math.max(...entidadesMapped.map((e: any) => Number(e.situacion) || 1))
      : 0

  const montoTotalDeuda = entidadesMapped.reduce(
    (sum: number, e: any) => sum + (Number(e.monto) || 0),
    0
  )

  // ── Cheques rechazados ──
  const causalesRaw: any[] =
    cheques?.status === 200 ? (cheques?.results?.causales ?? []) : []

  let cantidadChequesRechazados = 0
  for (const causal of causalesRaw) {
    for (const ent of causal.entidades ?? []) {
      cantidadChequesRechazados += (ent.detalle ?? []).length
    }
  }

  const causalesTransformed = causalesRaw.map((c: any) => ({
    descripcionCausal: c.causal ?? '',
    entidades: (c.entidades ?? []).flatMap((ent: any) =>
      (ent.detalle ?? []).map((d: any) => ({
        entidad: typeof ent.entidad === 'number' ? ent.entidad : 0,
        entidadNombre:
          typeof ent.entidad === 'string'
            ? ent.entidad
            : ent.denomJuridica ?? undefined,
        numeroCheque: String(d.nroCheque ?? ''),
        fechaRechazo: d.fechaRechazo ?? null,
        monto: d.monto ?? null,
        moneda: 'ARS',
        pagado: d.fechaPago != null,
        fechaPago: d.fechaPago ?? null,
      }))
    ),
  }))

  // ── Semáforo ──
  const semaforo: Semaforo =
    situacionPeor === 0 && cantidadChequesRechazados === 0
      ? 'verde'
      : calcularSemaforo(situacionPeor, cantidadChequesRechazados)

  const denominacion =
    deudas?.results?.denominacion ||
    historicas?.results?.denominacion ||
    cheques?.results?.denominacion ||
    ''

  // ── Construir respuesta ──
  const deudasTransformed =
    deudas?.status === 200
      ? {
          status: deudas.status,
          results: {
            denominacion: deudas.results?.denominacion,
            periodoInformacion: periodoActual?.periodo,
            entidades: entidadesMapped,
          },
        }
      : deudas

  const chequesTransformed =
    cheques?.status === 200
      ? {
          status: cheques.status,
          results: {
            denominacion: cheques.results?.denominacion,
            causales: causalesTransformed,
          },
        }
      : cheques

  logger.info(
    `[BCRA] Result: semaforo=${semaforo}, deuda=$${montoTotalDeuda}, entidades=${entidadesMapped.length}`
  )

  return {
    tipo: 'ok',
    data: {
      cuit: formatCuit(cuit),
      denominacion,
      noData, // true = el CUIT no figura en el BCRA (todos 404); se cachea para no reconsultar
      deudas: deudasTransformed,
      historicas,
      cheques: chequesTransformed,
      resumen: {
        situacionPeor,
        montoTotalDeuda,
        cantidadEntidades: entidadesMapped.length,
        cantidadChequesRechazados,
        semaforo,
      },
    },
  }
}
