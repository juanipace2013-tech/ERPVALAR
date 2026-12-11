/**
 * Consulta de SOLO LECTURA al ERP para armar presupuestos.
 * Se corre en producción con prod.sh:  prod.sh consultar-erp.ts entrada.json
 * Las consultas viven en src/lib/erp-consultas.ts (las mismas que usa el conector MCP):
 * este script solo arma la tanda. Corre contra el código DEPLOYADO, así que una consulta
 * nueva en esa lib recién sirve acá después del deploy.
 *
 * entrada.json (todas las claves son opcionales):
 * {
 *   "skus":     ["2232S 06", "2229A18"],          // código exacto (tolera espacios y mayúsculas)
 *   "prefijos": ["2232S", "PFQ"],                 // toda la serie: SKU que empieza con...
 *   "marcaPrefijos": "GENEBRE",                   // opcional: limita "prefijos" a una marca (los códigos
 *                                                 // numéricos cortos chocan con otras marcas)
 *   "compacto": true,                             // nombres cortados a 90 caracteres: para explorar series
 *                                                 // grandes sin recibir cientos de KB; pedir el nombre
 *                                                 // completo de los códigos elegidos antes de decidir
 *   "conjuntos": ["2528A 12"],                    // válvula GENEBRE → actuadores y dados de la tabla oficial
 *                                                 // de conjuntos armados (neumático, eléctrico, reductor)
 *   "textos":   [{ "q": "esclusa \"clase 600\" SW", "marca": "GENEBRE", "limite": 40 }],
 *                                                 // todas las palabras de q en SKU/nombre/descripción, sin
 *                                                 // acentos; entre comillas = frase exacta (evita que
 *                                                 // "clase 600" matchee "API 600")
 *   "cotizaciones": ["VAL-2026-3330"],            // cotización anterior con sus ítems (qué se ofreció y a cuánto)
 *   "clientes": ["EXAR", "30-70966758-7"],        // por nombre, razón social o CUIT
 *   "stockVivo": ["CODIGO-FAMIQ", "CODIGO-JMH"],  // stock en vivo en la web de FAMIQ / JMH (lento)
 *   "marcas": true,                               // resumen de marcas cargadas y descuentos de marca
 *   "vendedores": true
 * }
 */
import 'dotenv/config'
import { readFileSync } from 'fs'
import { prisma } from '@/lib/prisma'
import * as erp from '@/lib/erp-consultas'

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const compacto: boolean = !!input.compacto

async function main() {
  const out: Record<string, unknown> = {}

  if (input.skus?.length) out.skus = await erp.productosPorCodigo(input.skus, { compacto })

  if (input.prefijos?.length) {
    const res: Record<string, unknown> = {}
    for (const pref of input.prefijos as string[]) {
      res[pref] = await erp.serieProductos(pref, { marca: input.marcaPrefijos, compacto })
    }
    out.prefijos = res
  }

  if (input.textos?.length) {
    const res: unknown[] = []
    for (const t of input.textos as { q: string; marca?: string; limite?: number }[]) {
      res.push({ busqueda: t, ...(await erp.buscarProductos(t.q, { marca: t.marca, limite: t.limite, compacto })) })
    }
    out.textos = res
  }

  if (input.clientes?.length) {
    const res: Record<string, unknown> = {}
    for (const q of input.clientes as string[]) res[q] = await erp.buscarClientes(q)
    out.clientes = res
  }

  if (input.conjuntos?.length) {
    const res: Record<string, unknown> = {}
    for (const sku of input.conjuntos as string[]) res[sku] = await erp.conjuntosGenebre(sku, { compacto })
    out.conjuntos = res
  }

  if (input.cotizaciones?.length) out.cotizaciones = await erp.verCotizaciones(input.cotizaciones)

  if (input.stockVivo?.length) out.stockVivo = await erp.stockEnVivo(input.stockVivo)

  if (input.marcas) Object.assign(out, await erp.marcasYDescuentos())

  if (input.vendedores) {
    out.vendedores = await prisma.user.findMany({
      where: { isVendedor: true, status: 'ACTIVE' },
      select: { name: true, email: true },
    })
  }

  out.tipoCambio = await erp.tipoCambio()

  console.log(JSON.stringify(out, null, 1))
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
