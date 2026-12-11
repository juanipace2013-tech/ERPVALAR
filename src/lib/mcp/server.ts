/**
 * Servidor MCP del ERP (solo lectura) sobre HTTP "streamable" sin estado:
 * cada POST trae un mensaje JSON-RPC y se contesta con JSON. No hay sesiones,
 * SSE ni herramientas que escriban.
 */
import { z } from 'zod'
import * as erp from '@/lib/erp-consultas'
import { GUIA_COTIZACION, INSTRUCCIONES } from './guia'

const VERSIONES = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

interface Tool<S extends z.ZodType = z.ZodType> {
  name: string
  title: string
  description: string
  schema: S
  run: (args: z.infer<S>) => Promise<unknown>
}
const tool = <S extends z.ZodType>(t: Tool<S>) => t as unknown as Tool

const marca = z.string().max(60).optional().describe('Limitar a una marca exacta del ERP, ej. "GENEBRE", "WINTERS", "FMQ"')

export const TOOLS: Tool[] = [
  tool({
    name: 'buscar_productos',
    title: 'Buscar productos por texto',
    description:
      'Busca en el catálogo (SKU, nombre y descripción) productos ACTIVOS que contengan TODAS las palabras, sin importar acentos ni mayúsculas. ' +
      'Una frase entre comillas se busca exacta: «esclusa "clase 600" SW» evita que matchee "API 600". ' +
      'Devuelve lista USD, descuento de marca, neto, costo y stock. Es la forma de ubicar la serie; después traer la serie completa con serie_productos.',
    schema: z.object({
      q: z.string().min(2).max(200).describe('Palabras a buscar'),
      marca,
      limite: z.number().int().min(1).max(200).optional().describe('Máximo de resultados (40 por defecto)'),
      compacto: z.boolean().optional().describe('Corta los nombres a 90 caracteres, para explorar sin recibir de más'),
    }),
    run: (a) => erp.buscarProductos(a.q, a),
  }),
  tool({
    name: 'productos_por_codigo',
    title: 'Productos por código exacto',
    description:
      'Trae productos por SKU exacto (tolera espacios y mayúsculas: "2232S06" = "2232S 06"). Hasta 50 códigos por llamada. ' +
      'null en un código = no existe en el ERP. Usarlo para confirmar el nombre completo, precio y stock de los códigos elegidos.',
    schema: z.object({ skus: z.array(z.string().min(1).max(60)).min(1).max(50) }),
    run: (a) => erp.productosPorCodigo(a.skus),
  }),
  tool({
    name: 'serie_productos',
    title: 'Serie completa por prefijo de SKU',
    description:
      'Todos los productos cuyo SKU empieza con el prefijo (hasta 200), ordenados por SKU: sirve para elegir la medida dentro de una serie (ej. "2232S", "PFQ"). ' +
      'Los prefijos numéricos cortos chocan entre marcas: pasar "marca".',
    schema: z.object({
      prefijo: z.string().min(2).max(40),
      marca,
      compacto: z.boolean().optional().describe('Corta los nombres a 90 caracteres'),
    }),
    run: (a) => erp.serieProductos(a.prefijo, a),
  }),
  tool({
    name: 'buscar_cliente',
    title: 'Buscar cliente',
    description:
      'Busca clientes por nombre, razón social o CUIT (11 dígitos, con o sin guiones). Devuelve condición de IVA, multiplicador de precios, vendedor asignado y las últimas 4 cotizaciones (con qué multiplicador y condiciones se le viene cotizando).',
    schema: z.object({ q: z.string().min(2).max(120) }),
    run: (a) => erp.buscarClientes(a.q),
  }),
  tool({
    name: 'ver_cotizacion',
    title: 'Ver cotización con sus ítems',
    description:
      'Trae una o más cotizaciones por número (ej. "VAL-2026-3330") con todos sus ítems: código, cantidad, lista, descuento, multiplicador, precio unitario, plazo y referencia del cliente.',
    schema: z.object({ numeros: z.array(z.string().min(3).max(40)).min(1).max(10) }),
    run: (a) => erp.verCotizaciones(a.numeros),
  }),
  tool({
    name: 'conjuntos_genebre',
    title: 'Conjunto armado GENEBRE (válvula + actuador)',
    description:
      'Para una válvula GENEBRE, devuelve los actuadores (neumático, eléctrico, reductor) y dados de acople de la tabla oficial de conjuntos armados, con precio y stock. null = la tabla no tiene conjunto para ese código.',
    schema: z.object({ sku: z.string().min(2).max(60) }),
    run: (a) => erp.conjuntosGenebre(a.sku),
  }),
  tool({
    name: 'stock_en_vivo',
    title: 'Stock en vivo FAMIQ / JMH',
    description:
      'Consulta el stock en la web del proveedor para códigos FMQ (FAMIQ, por sucursal) o CENI/JMH. Es lento: pedir solo los códigos que no se cubren con stock propio (máximo 10). null = el código no tiene vínculo con ninguna de las dos webs.',
    schema: z.object({ skus: z.array(z.string().min(1).max(60)).min(1).max(10) }),
    run: (a) => erp.stockEnVivo(a.skus),
  }),
  tool({
    name: 'marcas_y_descuentos',
    title: 'Marcas del catálogo y descuentos de marca',
    description: 'Resumen de marcas cargadas (cantidad de artículos y cuántos tienen precio de lista) y los descuentos de marca vigentes.',
    schema: z.object({}),
    run: () => erp.marcasYDescuentos(),
  }),
  tool({
    name: 'tipo_cambio',
    title: 'Tipo de cambio USD',
    description: 'Último tipo de cambio USD→ARS cargado en el ERP (billete venta BNA del día hábil anterior).',
    schema: z.object({}),
    run: () => erp.tipoCambio(),
  }),
  tool({
    name: 'guia_cotizacion',
    title: 'Guía para cotizar en Val Arg',
    description:
      'Reglas de la casa: qué cubre cada marca, cómo se calcula el precio y el costo, de dónde sale el stock, qué va a otros proveedores y las trampas conocidas (armado del SKU GENEBRE, etc.). Leerla antes de armar un presupuesto.',
    schema: z.object({}),
    run: async () => GUIA_COTIZACION,
  }),
]

type Id = string | number | null
interface RpcRequest {
  jsonrpc?: string
  id?: Id
  method?: string
  params?: Record<string, unknown>
}
const ok = (id: Id, result: unknown) => ({ jsonrpc: '2.0', id, result })
const fail = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

export interface McpContext {
  /** Queda en el log de cada llamada. */
  usuario: string
  log?: (linea: string) => void
}

async function handleOne(msg: RpcRequest, ctx: McpContext): Promise<object | null> {
  const esNotificacion = msg.id === undefined
  const id = msg.id ?? null
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return esNotificacion ? null : fail(id, -32600, 'Solicitud JSON-RPC inválida')
  }
  if (esNotificacion) return null // notifications/initialized, cancelled, etc.

  switch (msg.method) {
    case 'initialize': {
      const pedida = String(msg.params?.protocolVersion ?? '')
      return ok(id, {
        protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'erp-valarg', title: 'ERP Val Arg', version: '1.0.0' },
        instructions: INSTRUCCIONES,
      })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: z.toJSONSchema(t.schema),
          annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        })),
      })
    case 'tools/call': {
      const t = TOOLS.find((x) => x.name === msg.params?.name)
      if (!t) return fail(id, -32602, `Herramienta desconocida: ${String(msg.params?.name)}`)
      const args = t.schema.safeParse(msg.params?.arguments ?? {})
      if (!args.success) {
        return ok(id, { isError: true, content: [{ type: 'text', text: `Argumentos inválidos: ${z.prettifyError(args.error)}` }] })
      }
      const t0 = Date.now()
      try {
        const data = await t.run(args.data)
        ctx.log?.(`[MCP] ${ctx.usuario} ${t.name} ${JSON.stringify(args.data).slice(0, 300)} ${Date.now() - t0}ms`)
        const text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 1)
        return ok(id, { content: [{ type: 'text', text }] })
      } catch (e) {
        ctx.log?.(`[MCP] ${ctx.usuario} ${t.name} ERROR ${e instanceof Error ? e.message : String(e)}`)
        // El detalle queda en el log del servidor; al modelo no le sirve un stack de Prisma.
        return ok(id, { isError: true, content: [{ type: 'text', text: 'Error consultando el ERP. Reintentar; si sigue, avisar.' }] })
      }
    }
    default:
      return fail(id, -32601, `Método no soportado: ${msg.method}`)
  }
}

/** Procesa el cuerpo de un POST. null = no hay nada que responder (202). */
export async function handleMcp(body: unknown, ctx: McpContext): Promise<object | object[] | null> {
  if (Array.isArray(body)) {
    if (!body.length || body.length > 20) return fail(null, -32600, 'Lote inválido')
    const res = (await Promise.all(body.map((m) => handleOne(m ?? {}, ctx)))).filter((r): r is object => r !== null)
    return res.length ? res : null
  }
  if (!body || typeof body !== 'object') return fail(null, -32600, 'Solicitud JSON-RPC inválida')
  return handleOne(body as RpcRequest, ctx)
}
