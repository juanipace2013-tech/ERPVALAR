/**
 * Persistencia del barrido de COMPR.AR: filtra los renglones de nuestro rubro
 * y carga en /exiros (plataforma COMPRAR) solo los procesos que tienen alguno.
 *
 * El recorrido del portal está en ./barrido.ts. Este store lo usan el cron
 * /api/cron/comprar-sync (recorrido en el mismo servidor) y
 * /api/cron/comprar-ingest (recorrido en una PC de la oficina, porque
 * comprar.gob.ar no responde desde el servidor de prod).
 *
 * Todo se lee del buscador público: no hay login ni cuenta que se bloquee.
 * Ofertar sigue siendo manual, con el usuario de proveedor.
 */

import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { clasificarLicitacion } from '@/lib/exiros/clasificar'
import type { ExirosVeredicto } from '@/lib/exiros/constants'
import { barrerComprar, type ComprarStore, type ComprarSweepResult } from './barrido'
import { esRenglonDeRubro, nombreItem } from './filtro'

export { COMPRAR_RUBROS_DEFAULT, type ComprarSweepResult } from './barrido'

export const comprarDbStore: ComprarStore = {
  async tanda(procesos) {
    const numeros = procesos.map((p) => p.numero)
    if (numeros.length === 0) return []

    const vistos = await prisma.comprarProcesoVisto.findMany({
      where: { numero: { in: numeros } },
      select: { numero: true },
    })

    // Prórrogas: si cambió la apertura de un proceso ya cargado, se refresca el cierre.
    const cargadas = await prisma.exirosLicitacion.findMany({
      where: { plataforma: 'COMPRAR', numero: { in: numeros } },
      select: { id: true, numero: true, cierre: true },
    })
    for (const lic of cargadas) {
      const apertura = procesos.find((p) => p.numero === lic.numero)?.apertura
      if (apertura && lic.cierre?.getTime() !== apertura.getTime()) {
        await prisma.exirosLicitacion.update({ where: { id: lic.id }, data: { cierre: apertura } })
      }
    }

    return vistos.map((v) => v.numero)
  },

  async guardar(proc, det) {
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
  },
}

/** Recorrido y guardado en el mismo proceso (requiere llegar a comprar.gob.ar). */
export function sweepComprar(opts: { maxDetalles?: number } = {}): Promise<ComprarSweepResult> {
  return barrerComprar(comprarDbStore, {
    ...opts,
    onError: (contexto, error) => logger.error(`[comprar] ${contexto}`, error),
  })
}
