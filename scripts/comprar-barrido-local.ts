/**
 * Barrido de COMPR.AR desde una PC de la oficina.
 *
 * comprar.gob.ar no acepta conexiones desde el servidor de prod (IP de afuera),
 * así que el recorrido del portal corre acá y cada pliego se manda al ERP, que
 * filtra, clasifica y carga en /exiros (POST /api/cron/comprar-ingest).
 *
 * Uso:
 *   npx tsx scripts/comprar-barrido-local.ts            → barrido completo
 *   npx tsx scripts/comprar-barrido-local.ts --max 20   → tope de pliegos a abrir
 *   npx tsx scripts/comprar-barrido-local.ts --dry      → recorre y muestra, no guarda nada
 *
 * Config (del .env del repo): CRON_SECRET (el mismo de prod) y, opcional,
 * COMPRAR_ERP_URL (default https://crm.val-ar.com.ar).
 *
 * Lo corre la tarea programada de Windows "VALARG - Barrido COMPR.AR"
 * (scripts/comprar-barrido-local.cmd), que deja el log en logs/comprar-barrido.log.
 */

import 'dotenv/config'
import { barrerComprar, type ComprarStore } from '../src/lib/comprar/barrido'
import { esRenglonDeRubro } from '../src/lib/comprar/filtro'

const ERP = (process.env.COMPRAR_ERP_URL || 'https://crm.val-ar.com.ar').replace(/\/$/, '')
const SECRET = process.env.CRON_SECRET

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const iMax = args.indexOf('--max')
const maxDetalles = iMax >= 0 ? Number(args[iMax + 1]) || undefined : undefined

async function erp<T>(body: unknown): Promise<T> {
  let ultimo: unknown
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const res = await fetch(`${ERP}/api/cron/comprar-ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      })
      const texto = await res.text()
      if (res.status === 409) throw Object.assign(new Error('Ya hay una corrida en curso en el ERP'), { fatal: true })
      if (res.status === 400 || res.status === 401) {
        throw Object.assign(new Error(`ERP respondió ${res.status}: ${texto.slice(0, 300)}`), { fatal: true })
      }
      if (!res.ok) throw new Error(`ERP respondió ${res.status}: ${texto.slice(0, 300)}`)
      return JSON.parse(texto) as T
    } catch (e) {
      ultimo = e
      if ((e as { fatal?: boolean }).fatal) break
      await new Promise((r) => setTimeout(r, 5000 * intento))
    }
  }
  throw ultimo
}

const storeErp: ComprarStore = {
  async tanda(procesos) {
    return (await erp<{ vistos: string[] }>({ op: 'tanda', procesos })).vistos
  },
  async guardar(proc, det) {
    return (await erp<{ cargada: boolean }>({ op: 'proceso', proc, url: det.url, renglones: det.renglones })).cargada
  },
}

const storeDry: ComprarStore = {
  async tanda() {
    return []
  },
  async guardar(proc, det) {
    const relevantes = det.renglones.filter((r) => esRenglonDeRubro(r.descripcion))
    console.log(`  ${proc.numero}: ${det.renglones.length} renglones, ${relevantes.length} de rubro — ${proc.titulo.slice(0, 70)}`)
    return relevantes.length > 0
  },
}

async function main() {
  const sello = () => new Date().toLocaleString('sv-SE')
  console.log(`[${sello()}] Barrido COMPR.AR → ${dry ? 'DRY (no guarda)' : ERP}${maxDetalles ? ` (max ${maxDetalles})` : ''}`)

  if (dry) {
    console.log(JSON.stringify(await barrerComprar(storeDry, { maxDetalles }), null, 2))
    return
  }

  if (!SECRET) throw new Error('Falta CRON_SECRET en el .env')
  const { runId } = await erp<{ runId: string }>({ op: 'inicio' })
  try {
    const result = await barrerComprar(storeErp, { maxDetalles })
    await erp({ op: 'fin', runId, result })
    console.log(`[${sello()}] OK`, JSON.stringify(result))
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    await erp({ op: 'fin', runId, error }).catch(() => {})
    throw e
  }
}

main().catch((e) => {
  console.error(`[${new Date().toLocaleString('sv-SE')}] ERROR`, e instanceof Error ? e.message : e)
  process.exit(1)
})
