/**
 * Recorrido de COMPR.AR, sin base de datos: lista los procesos Publicados de
 * cada rubro, abre los pliegos que faltan revisar y le pasa cada uno a un
 * `ComprarStore`, que es quien decide qué guardar.
 *
 * Está separado de la persistencia porque comprar.gob.ar no acepta conexiones
 * desde el servidor de prod (IP de afuera, timeout de conexión): el recorrido
 * corre en una PC de la oficina (scripts/comprar-barrido-local.ts) y guarda
 * por HTTP en /api/cron/comprar-ingest. Este archivo no puede importar prisma.
 */

import { ComprarSession } from './client'
import type { ComprarRenglon } from './parser'

/** Rubros del buscador (ids del combo) que se barren por defecto. */
export const COMPRAR_RUBROS_DEFAULT: Record<string, string> = {
  '79982': 'Sanitarios, plomería y gas',
  '79978': 'Ferretería',
  '79984': 'Repuestos',
  '79992': 'Equipos',
  '79995': 'Herramientas',
  '79986': 'Materiales de construcción',
  '80017': 'Metalurgia',
}

/** Tope de pliegos que se abren por corrida (el resto queda para la siguiente). */
const MAX_DETALLES_DEFAULT = 150
const PAUSA_MS = 700

export interface ComprarSweepResult {
  rubros: number
  publicados: number // procesos distintos encontrados en el listado
  yaVistos: number
  revisados: number // pliegos abiertos en esta corrida
  conRubro: number // de los revisados, cuántos tienen renglones nuestros
  pendientes: number // quedaron sin abrir por el tope
  cargadas: string[] // números cargados en /exiros
  errores: string[]
}

/** Lo que se guarda de un proceso del listado (sin el HTML de la página). */
export interface ComprarProcesoDatos {
  numero: string
  titulo: string
  tipo: string | null
  apertura: Date | null
  uoc: string | null
  organismo: string | null
}

export interface ComprarStore {
  /**
   * Recibe una tanda del listado: devuelve los números ya revisados y, de paso,
   * refresca el cierre de los ya cargados si cambió la apertura (prórrogas).
   */
  tanda(procesos: { numero: string; apertura: Date | null }[]): Promise<string[]>
  /** Guarda un pliego revisado. Devuelve true si quedó cargado en /exiros. */
  guardar(proc: ComprarProcesoDatos, detalle: { url: string; renglones: ComprarRenglon[] }): Promise<boolean>
}

function rubrosConfigurados(): string[] {
  const env = (process.env.COMPRAR_RUBROS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return env.length ? env : Object.keys(COMPRAR_RUBROS_DEFAULT)
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function barrerComprar(
  store: ComprarStore,
  opts: { maxDetalles?: number; onError?: (contexto: string, error: unknown) => void } = {}
): Promise<ComprarSweepResult> {
  const maxDetalles = opts.maxDetalles ?? MAX_DETALLES_DEFAULT
  const avisar = opts.onError ?? ((contexto, error) => console.error(`[comprar] ${contexto}`, error))
  const rubros = rubrosConfigurados()
  const res: ComprarSweepResult = {
    rubros: rubros.length,
    publicados: 0,
    yaVistos: 0,
    revisados: 0,
    conRubro: 0,
    pendientes: 0,
    cargadas: [],
    errores: [],
  }

  const session = new ComprarSession()
  const ahora = Date.now()
  // Un proceso puede salir en varios rubros: se trata una sola vez por corrida.
  const tratados = new Set<string>()
  let rubrosOk = 0

  for (const rubro of rubros) {
    try {
      // El detalle solo se puede abrir mientras su página del listado es la
      // actual (ver ComprarSession.paginasPublicados): se resuelve tanda a tanda.
      for await (const tanda of session.paginasPublicados(rubro)) {
        const frescos = tanda.filter((p) => !tratados.has(p.numero))
        for (const p of frescos) tratados.add(p.numero)
        if (frescos.length === 0) continue

        const vistos = new Set(await store.tanda(frescos.map((p) => ({ numero: p.numero, apertura: p.apertura }))))
        res.yaVistos += vistos.size

        for (const proc of frescos) {
          if (vistos.has(proc.numero)) continue
          // Con la apertura ya pasada no hay nada para ofertar.
          if (proc.apertura && proc.apertura.getTime() <= ahora) continue
          if (res.revisados >= maxDetalles) {
            res.pendientes++
            continue
          }
          try {
            res.revisados++
            const det = await session.detalle(proc)
            const cargada = await store.guardar(
              {
                numero: proc.numero,
                titulo: proc.titulo,
                tipo: proc.tipo,
                apertura: proc.apertura,
                uoc: proc.uoc,
                organismo: proc.organismo,
              },
              det
            )
            if (cargada) {
              res.conRubro++
              res.cargadas.push(proc.numero)
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            avisar(`Falló el proceso ${proc.numero}`, e)
            res.errores.push(`${proc.numero}: ${msg}`)
          }
          await pausa(PAUSA_MS)
        }
      }
      rubrosOk++
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      avisar(`Falló el listado del rubro ${rubro}`, e)
      res.errores.push(`rubro ${rubro}: ${msg}`)
    }
    await pausa(PAUSA_MS)
  }

  res.publicados = tratados.size
  // Si no se pudo leer ningún rubro, que la corrida quede en ERROR y no en un OK vacío.
  if (rubrosOk === 0 && res.errores.length) {
    throw new Error(`COMPR.AR: no se pudo listar ningún rubro (${res.errores[0]})`)
  }
  return res
}
