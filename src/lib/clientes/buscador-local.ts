/**
 * Buscador de clientes sobre la tabla Customer del ERP, con la MISMA forma de
 * datos que devuelve el buscador de Colppy (/api/colppy/clientes).
 *
 * Se usa cuando el registro en Colppy está apagado (COLPPY_REGISTRO=0, ver
 * src/lib/colppy-registro.ts): nueva cotización, duplicar cotización, nuevo
 * remito, el diálogo de facturar y la ficha del cliente siguen andando sin
 * llamar a Colppy.
 */
import { prisma } from '@/lib/prisma'
import { CONDICIONES_IVA } from '@/lib/constants'
import { etiquetaCondicionPago } from '@/lib/clientes/condicion-pago-cliente'
import { customerIdsPorCuit } from '@/lib/cuit-search'

/** Campos de Customer que necesita el buscador */
export interface ClienteLocalFila {
  id: string
  colppyId: string | null
  name: string
  businessName: string | null
  cuit: string
  taxCondition: string | null
  country?: string | null
  taxIdExterior?: string | null
  address: string | null
  city: string | null
  province: string | null
  postalCode: string | null
  phone: string | null
  mobile: string | null
  email: string | null
  balance: unknown
  priceMultiplier: unknown
  paymentTerms: number | null
}

const SELECT = {
  id: true,
  colppyId: true,
  name: true,
  businessName: true,
  cuit: true,
  taxCondition: true,
  country: true,
  taxIdExterior: true,
  address: true,
  city: true,
  province: true,
  postalCode: true,
  phone: true,
  mobile: true,
  email: true,
  balance: true,
  priceMultiplier: true,
  paymentTerms: true,
} as const

/** Customer del ERP → la forma que espera el buscador (ColppyCustomer del front) */
export function clienteLocalAFormaBuscador(c: ClienteLocalFila) {
  const exterior = c.taxCondition === 'CLIENTE_EXTERIOR'
  const etiquetaIva = CONDICIONES_IVA.find((x) => x.value === c.taxCondition)?.label || c.taxCondition || ''
  const dias = Number(c.paymentTerms) > 0 ? Number(c.paymentTerms) : 0
  return {
    // id del ERP: la ficha /clientes/[id] lo abre con datos locales
    id: c.id,
    colppyId: c.colppyId || '',
    name: c.name,
    businessName: c.businessName || c.name,
    cuit: c.cuit,
    taxCondition: c.taxCondition || '',
    taxConditionDisplay: exterior ? `Cliente del Exterior · ${c.country ?? ''}`.trim() : etiquetaIva,
    address: c.address || '',
    city: c.city || '',
    province: c.province || '',
    postalCode: c.postalCode || '',
    phone: c.phone || '',
    mobile: c.mobile || '',
    email: c.email || '',
    // Último saldo guardado en el ERP (no se consulta a Colppy)
    saldo: Number(c.balance) || 0,
    priceMultiplier: Number(c.priceMultiplier) || 1,
    paymentTerms: etiquetaCondicionPago(dias),
    paymentTermsDays: dias,
    ...(exterior ? { country: c.country ?? '', taxIdExterior: c.taxIdExterior ?? null } : {}),
    searchText: '',
  }
}

export type ClienteBuscador = ReturnType<typeof clienteLocalAFormaBuscador>

/**
 * Busca por nombre, razón social, CUIT (con o sin guiones), ID fiscal del
 * exterior o mail. Varios términos: tienen que coincidir todos ("dist buenos").
 */
export async function buscarClientesLocales(search: string, limit: number): Promise<ClienteBuscador[]> {
  const terms = search.trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return []
  const AND = await Promise.all(
    terms.map(async (t) => {
      // "30-71888774-3", "30718887743" o un tramo de dígitos encuentran el mismo CUIT
      const idsCuit = await customerIdsPorCuit(t)
      return {
        OR: [
          { name: { contains: t, mode: 'insensitive' as const } },
          { businessName: { contains: t, mode: 'insensitive' as const } },
          { cuit: { contains: t, mode: 'insensitive' as const } },
          { taxIdExterior: { contains: t, mode: 'insensitive' as const } },
          { email: { contains: t, mode: 'insensitive' as const } },
          ...(idsCuit?.length ? [{ id: { in: idsCuit } }] : []),
        ],
      }
    })
  )
  const rows = await prisma.customer.findMany({ where: { AND }, select: SELECT, orderBy: { name: 'asc' }, take: limit })
  return rows.map(clienteLocalAFormaBuscador)
}

/** Por id del ERP o por el id de Colppy guardado (links viejos /clientes/<idColppy>) */
export async function clienteLocalPorId(id: string): Promise<ClienteBuscador | null> {
  const row = await prisma.customer.findFirst({ where: { OR: [{ id }, { colppyId: id }] }, select: SELECT })
  return row ? clienteLocalAFormaBuscador(row) : null
}

export async function todosLosClientesLocales(): Promise<ClienteBuscador[]> {
  const rows = await prisma.customer.findMany({ select: SELECT, orderBy: { name: 'asc' } })
  return rows.map(clienteLocalAFormaBuscador)
}

export async function contarClientesLocales(): Promise<number> {
  return prisma.customer.count()
}
