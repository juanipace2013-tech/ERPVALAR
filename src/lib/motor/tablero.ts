/**
 * Tablero de control del motor contable: salud del motor, operaciones del ERP
 * que faltan registrar y diferencias de saldo ERP vs motor para los terceros
 * de mayor saldo. Solo lee (del motor y de la base del ERP).
 */
import { prisma } from '@/lib/prisma'
import { motorGet, motorHabilitado, motorSaldos, type SaldoMotor } from './cliente'
import { cuitDeTercero, fechaCorteMotor } from './lecturas'

const soloDigitos = (s: unknown) => String(s ?? '').replace(/\D/g, '')
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

export interface FilaDiferencia {
  nombre: string
  cuit: string
  /** null = el tercero no tiene ficha en el ERP */
  erp: number | null
  /** null = el tercero no figura en el motor (para el motor está en cero) */
  motor: number | null
  diferencia: number
}

export interface FichaErpSaldo {
  id: string
  nombre: string
  cuit: string | null
  balance: number
}

/**
 * Los `tope` terceros de mayor saldo (mirando el del ERP y el del motor) con
 * su diferencia ERP − motor. Función pura.
 */
export function diferenciasDeSaldo(fichas: FichaErpSaldo[], saldosMotor: SaldoMotor[], tope = 20): FilaDiferencia[] {
  const filas = new Map<string, FilaDiferencia>()
  for (const f of fichas) {
    const cuit = soloDigitos(f.cuit)
    const clave = cuit.length === 11 ? cuit : `ERP-${f.id}`
    const previa = filas.get(clave)
    // Dos fichas del ERP con el mismo CUIT: el motor tiene una sola cuenta, se suman
    filas.set(clave, { nombre: previa?.nombre ?? f.nombre, cuit: cuit.length === 11 ? cuit : '', erp: r2((previa?.erp ?? 0) + f.balance), motor: null, diferencia: 0 })
  }
  for (const s of saldosMotor) {
    const cuit = cuitDeTercero(s)
    const clave = cuit ?? s.party.replace(/^[CP]-/, '')
    const saldo = r2((Number(s.balance) || 0) / 100)
    const fila = filas.get(clave)
    if (fila) fila.motor = r2((fila.motor ?? 0) + saldo)
    else filas.set(clave, { nombre: s.name || s.party, cuit: cuit ?? '', erp: null, motor: saldo, diferencia: 0 })
  }
  for (const f of filas.values()) f.diferencia = r2((f.erp ?? 0) - (f.motor ?? 0))
  return [...filas.values()]
    .filter((f) => Math.abs(f.erp ?? 0) >= 0.005 || Math.abs(f.motor ?? 0) >= 0.005)
    .sort((a, b) => Math.max(Math.abs(b.erp ?? 0), Math.abs(b.motor ?? 0)) - Math.max(Math.abs(a.erp ?? 0), Math.abs(a.motor ?? 0)))
    .slice(0, tope)
}

interface SaludMotor {
  ok: boolean
  db?: string
  period?: { start: string; end: string; closed: boolean } | null
}

export interface TableroMotor {
  habilitado: boolean
  fechaCorte: string
  salud: { ok: boolean; error?: string; base?: string; periodo?: { start: string; end: string; closed: boolean } | null; ms?: number }
  /** Operaciones del ERP que todavía no quedaron registradas en el motor */
  pendientes: { ventasPendientes: number; ventasConError: number; cobrosInciertos: number; pagosInciertos: number }
  clientes: { filas: FilaDiferencia[]; error?: string; totalErp: number; totalMotor: number | null }
  proveedores: { filas: FilaDiferencia[]; error?: string; totalErp: number; totalMotor: number | null }
}

const sumaMotor = (s: SaldoMotor[]) => r2(s.reduce((a, x) => a + (Number(x.balance) || 0), 0) / 100)

/** De esos CUIT, cuáles tienen ficha en el ERP (el CUIT puede estar guardado con o sin guiones) */
async function cuitsConFicha(kind: 'CUSTOMER' | 'SUPPLIER', cuits: string[]): Promise<Set<string>> {
  const conGuiones = (c: string) => `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}`
  const variantes = cuits.flatMap((c) => [c, conGuiones(c)])
  const filas =
    kind === 'CUSTOMER'
      ? (await prisma.customer.findMany({ where: { cuit: { in: variantes } }, select: { cuit: true } })).map((c) => c.cuit)
      : (await prisma.supplier.findMany({ where: { taxId: { in: variantes } }, select: { taxId: true } })).map((s) => s.taxId)
  return new Set(filas.map(soloDigitos))
}

export async function armarTableroMotor(): Promise<TableroMotor> {
  const t0 = Date.now()
  let salud: TableroMotor['salud']
  try {
    const h = await motorGet<SaludMotor>('/api/health')
    salud = { ok: !!h.ok, base: h.db, periodo: h.period ?? null, ms: Date.now() - t0 }
  } catch (e) {
    salud = { ok: false, error: (e as Error).message }
  }

  const [ventasPendientes, ventasConError, cobrosInciertos, pagosInciertos, clientesErp, proveedoresErp] = await Promise.all([
    prisma.invoice.count({ where: { colppySyncStatus: 'MOTOR_PENDIENTE' } }),
    prisma.invoice.count({ where: { colppySyncStatus: 'MOTOR_ERROR' } }),
    prisma.customerCollection.count({ where: { status: 'INCIERTO' } }),
    prisma.supplierPaymentOrder.count({ where: { status: 'INCIERTO' } }),
    prisma.customer.findMany({ where: { balance: { not: 0 } }, select: { id: true, name: true, businessName: true, cuit: true, balance: true } }),
    prisma.supplier.findMany({ where: { balance: { not: 0 } }, select: { id: true, name: true, legalName: true, taxId: true, balance: true } }),
  ])

  const fichasClientes: FichaErpSaldo[] = clientesErp.map((c) => ({ id: c.id, nombre: c.businessName || c.name, cuit: c.cuit, balance: Number(c.balance) || 0 }))
  const fichasProveedores: FichaErpSaldo[] = proveedoresErp.map((s) => ({ id: s.id, nombre: s.legalName || s.name, cuit: s.taxId, balance: Number(s.balance) || 0 }))
  const totalErp = (f: FichaErpSaldo[]) => r2(f.reduce((a, x) => a + x.balance, 0))

  const lado = async (kind: 'CUSTOMER' | 'SUPPLIER', fichas: FichaErpSaldo[]) => {
    if (!salud.ok) return { filas: [], error: 'El motor no responde', totalErp: totalErp(fichas), totalMotor: null }
    try {
      const saldos = await motorSaldos(kind)
      const filas = diferenciasDeSaldo(fichas, saldos)
      // Arriba solo se leyeron las fichas con saldo: un tercero del motor que
      // tiene ficha en el ERP con saldo cero no es "sin ficha", es $0
      const sinSaldoErp = filas.filter((f) => f.erp === null && f.cuit)
      if (sinSaldoErp.length) {
        const conFicha = await cuitsConFicha(kind, sinSaldoErp.map((f) => f.cuit))
        for (const f of sinSaldoErp) if (conFicha.has(f.cuit)) f.erp = 0
      }
      return { filas, totalErp: totalErp(fichas), totalMotor: sumaMotor(saldos) }
    } catch (e) {
      return { filas: [], error: (e as Error).message, totalErp: totalErp(fichas), totalMotor: null }
    }
  }

  return {
    habilitado: motorHabilitado(),
    fechaCorte: fechaCorteMotor(),
    salud,
    pendientes: { ventasPendientes, ventasConError, cobrosInciertos, pagosInciertos },
    clientes: await lado('CUSTOMER', fichasClientes),
    proveedores: await lado('SUPPLIER', fichasProveedores),
  }
}
