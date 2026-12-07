/**
 * Barrido de COMPR.AR: recorre los procesos Publicados de los rubros que
 * pueden traer válvulas/instrumentos, abre los que todavía no se revisaron,
 * filtra los renglones de nuestro rubro y carga en /exiros (plataforma
 * COMPRAR) solo los procesos que tienen alguno.
 *
 * Todo se lee del buscador público: no hay login ni cuenta que se bloquee.
 * Ofertar sigue siendo manual, con el usuario de proveedor.
 */

import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { clasificarLicitacion } from '@/lib/exiros/clasificar'
import type { ExirosVeredicto } from '@/lib/exiros/constants'
import { ComprarSession, type ComprarProcesoEnPagina } from './client'
import { esRenglonDeRubro, nombreItem } from './filtro'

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

function rubrosConfigurados(): string[] {
  const env = (process.env.COMPRAR_RUBROS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return env.length ? env : Object.keys(COMPRAR_RUBROS_DEFAULT)
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Abre el pliego, filtra renglones y persiste. Devuelve true si se cargó en /exiros. */
async function revisarProceso(session: ComprarSession, proc: ComprarProcesoEnPagina): Promise<boolean> {
  const det = await session.detalle(proc)
  const relevantes = det.renglones.filter((r) => esRenglonDeRubro(r.descripcion))

  if (relevantes.length > 0) {
    const items = relevantes.map((r) => ({
      nro: r.nro,
      descCorta: nombreItem(r.descripcion),
      descLarga: r.descripcion,
      cantidad: r.cantidad,
      unidad: r.unidad,
    }))

    const resumen = `${relevantes.length} de ${det.renglones.length} renglones son de nuestro rubro.`
    let veredicto: ExirosVeredicto = 'REVISAR'
    let confianza: number | null = null
    let razon = `${resumen} (Sin análisis de IA.)`
    try {
      const c = await clasificarLicitacion({
        titulo: proc.titulo,
        empresa: proc.organismo,
        items,
        contexto:
          `Compra del Estado nacional publicada en COMPR.AR (${proc.tipo ?? 'proceso'}). ` +
          `El pliego tiene ${det.renglones.length} renglones; acá van solo los ${relevantes.length} que un filtro ` +
          `por palabras clave marcó como posibles de nuestro rubro (el resto es de otros rubros y se puede ` +
          `cotizar por renglón, así que no cuenta en contra). Evaluá únicamente estos renglones: ` +
          `COTIZAR si tenemos producto para ellos, DECLINAR si en realidad no son de nuestro rubro ` +
          `(ej: válvula de un vehículo, termómetro clínico).`,
      })
      veredicto = c.veredicto
      confianza = c.confianza
      razon = `${resumen} ${c.razon}`
    } catch (e) {
      logger.error(`[comprar] No se pudo clasificar ${proc.numero}`, e)
    }

    await prisma.exirosLicitacion.upsert({
      where: { numero: proc.numero },
      // Si ya existía (se borró el "visto" a mano), no se pisa nada.
      update: {},
      create: {
        numero: proc.numero,
        plataforma: 'COMPRAR',
        linkPortal: det.url,
        titulo: proc.titulo,
        empresa: proc.organismo,
        comprador: proc.uoc,
        cierre: proc.apertura,
        veredicto,
        confianza,
        razon,
        origen: 'sweep',
        items: { create: items },
      },
    })
  }

  await prisma.comprarProcesoVisto.upsert({
    where: { numero: proc.numero },
    update: {},
    create: {
      numero: proc.numero,
      titulo: proc.titulo,
      organismo: proc.organismo,
      apertura: proc.apertura,
      renglones: det.renglones.length,
      relevantes: relevantes.length,
    },
  })

  return relevantes.length > 0
}

export async function sweepComprar(opts: { maxDetalles?: number } = {}): Promise<ComprarSweepResult> {
  const maxDetalles = opts.maxDetalles ?? MAX_DETALLES_DEFAULT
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
        const numeros = frescos.map((p) => p.numero)

        const vistos = new Set(
          (
            await prisma.comprarProcesoVisto.findMany({
              where: { numero: { in: numeros } },
              select: { numero: true },
            })
          ).map((v) => v.numero)
        )
        res.yaVistos += vistos.size

        // Prórrogas: si cambió la apertura de un proceso ya cargado, se refresca el cierre.
        const cargadas = await prisma.exirosLicitacion.findMany({
          where: { plataforma: 'COMPRAR', numero: { in: numeros } },
          select: { id: true, numero: true, cierre: true },
        })
        for (const lic of cargadas) {
          const apertura = frescos.find((p) => p.numero === lic.numero)?.apertura
          if (apertura && lic.cierre?.getTime() !== apertura.getTime()) {
            await prisma.exirosLicitacion.update({ where: { id: lic.id }, data: { cierre: apertura } })
          }
        }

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
            if (await revisarProceso(session, proc)) {
              res.conRubro++
              res.cargadas.push(proc.numero)
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            logger.error(`[comprar] Falló el proceso ${proc.numero}`, e)
            res.errores.push(`${proc.numero}: ${msg}`)
          }
          await pausa(PAUSA_MS)
        }
      }
      rubrosOk++
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      logger.error(`[comprar] Falló el listado del rubro ${rubro}`, e)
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
