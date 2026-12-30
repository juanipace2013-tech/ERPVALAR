/**
 * Impuestos del mes con lo que el motor no sabe: la condición de IVA de cada
 * cliente, que está en el ERP. Lo usan las rutas de /api/contabilidad/impuestos.
 */
import { prisma } from '@/lib/prisma'
import { completarCondiciones, leerImpuestosMes, type ImpuestosMes } from './impuestos'

export async function impuestosDelMes(periodo: string): Promise<ImpuestosMes> {
  const datos = await leerImpuestosMes(periodo)
  const faltan = datos.documents.some((d) => d.side === 'sales' && !d.vatCondition.trim())
  if (!faltan) return completarCondiciones(datos, new Map())
  const clientes = await prisma.customer.findMany({ select: { cuit: true, taxCondition: true } })
  const porCuit = new Map<string, string>()
  for (const c of clientes) {
    const cuit = String(c.cuit ?? '').replace(/\D/g, '')
    if (cuit) porCuit.set(cuit, c.taxCondition)
  }
  return completarCondiciones(datos, porCuit)
}
