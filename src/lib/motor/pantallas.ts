/**
 * Datos del motor contable para las pantallas que antes leían de Colppy:
 * resuelve el tercero del ERP (por CUIT) y devuelve la forma que ya consume
 * cada pantalla. Lo llaman las rutas cuando MOTOR_CONTABLE=1.
 */
import { prisma } from '@/lib/prisma'
import { MotorError, idTerceroMotor, motorPendientes, type PendientesMotor } from './cliente'
import {
  cuentaCorrienteDesdeMotor,
  facturasAdeudadasDesdeMotor,
  fechaCorteMotor,
  type CuentaCorrienteMotor,
  type FacturaAdeudadaPantalla,
} from './lecturas'

export class TerceroMotorError extends Error {
  constructor(message: string, public status: number, public codigo: string) {
    super(message)
    this.name = 'TerceroMotorError'
  }
}

const soloDigitos = (s: unknown) => String(s ?? '').replace(/\D/g, '')

/** El motor contesta 400/404 cuando no conoce al tercero: es un tercero sin movimientos */
const esTerceroInexistente = (e: unknown) => e instanceof MotorError && (e.status === 400 || e.status === 404)

const SIN_MOVIMIENTOS = (party: string, kind: 'CUSTOMER' | 'SUPPLIER'): PendientesMotor => ({
  party,
  name: '',
  tax_id: null,
  kind,
  documents: [],
  credits: [],
  balance: 0,
})

async function pendientesOVacio(party: string, kind: 'CUSTOMER' | 'SUPPLIER'): Promise<PendientesMotor> {
  try {
    return await motorPendientes(party)
  } catch (e) {
    if (esTerceroInexistente(e)) return SIN_MOVIMIENTOS(party, kind)
    throw e
  }
}

async function cuentaCorrienteOVacia(party: string): Promise<CuentaCorrienteMotor> {
  try {
    return await cuentaCorrienteDesdeMotor(party)
  } catch (e) {
    if (esTerceroInexistente(e)) return { saldo: 0, saldoApertura: 0, fechaCorte: fechaCorteMotor(), movimientos: [], totalFacturas: 0, totalPagos: 0 }
    throw e
  }
}

/**
 * Id del cliente en el motor (C-<CUIT>). Se busca la ficha del ERP por su id o
 * por el id de Colppy guardado (lo que mandan las pantallas viejas); si no hay
 * ficha se usa el CUIT que venga en el pedido.
 */
export async function terceroDeCliente(p: { customerId?: string | null; colppyId?: string | null; cuit?: string | null }): Promise<string> {
  const claves = [p.customerId, p.colppyId].filter((x): x is string => !!x)
  let cuit = ''
  let idErp = ''
  if (claves.length) {
    const c = await prisma.customer.findFirst({
      where: { OR: claves.flatMap((k) => [{ id: k }, { colppyId: k }]) },
      select: { id: true, cuit: true },
    })
    cuit = soloDigitos(c?.cuit)
    idErp = c?.id ?? ''
  }
  if (cuit.length !== 11 && !idErp) cuit = soloDigitos(p.cuit)
  if (cuit.length === 11) return idTerceroMotor('CLIENTE', cuit)
  // Sin CUIT (consumidor final, exterior): las ventas lo registran como C-ERP-<id del ERP>
  if (idErp) return `C-ERP-${idErp}`
  throw new TerceroMotorError('No se encontró la ficha del cliente para consultar su cuenta', 422, 'SIN_CUIT')
}

export async function facturasClienteMotor(p: { customerId?: string | null; colppyId?: string | null; cuit?: string | null }): Promise<FacturaAdeudadaPantalla[]> {
  const party = await terceroDeCliente(p)
  return facturasAdeudadasDesdeMotor(await pendientesOVacio(party, 'CUSTOMER'))
}

export async function cuentaCorrienteClienteMotor(p: { customerId?: string | null; colppyId?: string | null; cuit?: string | null }): Promise<CuentaCorrienteMotor> {
  return cuentaCorrienteOVacia(await terceroDeCliente(p))
}

async function proveedorErp(supplierId: string) {
  const s = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true, legalName: true, taxId: true, balance: true } })
  if (!s) throw new TerceroMotorError('Proveedor no encontrado', 404, 'PROVEEDOR_INEXISTENTE')
  const cuit = soloDigitos(s.taxId)
  if (cuit.length !== 11) throw new TerceroMotorError('El proveedor no tiene un CUIT válido para consultar su cuenta', 422, 'SIN_CUIT')
  return { ...s, party: idTerceroMotor('PROVEEDOR', cuit) }
}

/** Extracto del proveedor con la forma de getSupplierAccountStatement (payment-accounting) */
export async function extractoProveedorMotor(supplierId: string, desde?: string | null, hasta?: string | null) {
  const s = await proveedorErp(supplierId)
  const cc = await cuentaCorrienteOVacia(s.party)
  // Más antiguo primero, como el extracto de siempre
  const todos = [...cc.movimientos].reverse().map((m) => ({
    date: `${m.fecha}T12:00:00`,
    type: m.tipo === 'SALDO' ? 'OPENING' : m.tipo === 'AJUSTE' ? 'ADJUSTMENT' : m.haber > 0 ? (m.tipo === 'OP' ? 'PAYMENT' : 'CREDIT_NOTE') : 'INVOICE',
    reference: m.comprobante,
    description: [m.tipo, m.descripcion].filter(Boolean).join(' · '),
    debit: m.debe,
    credit: m.haber,
    balance: m.saldo,
    fecha: m.fecha,
  }))
  const movements = todos.filter((m) => (!desde || m.fecha >= desde) && (!hasta || m.fecha <= hasta)).map(({ fecha: _f, ...m }) => m)
  const posteriores = movements.filter((m) => m.type !== 'OPENING')
  return {
    supplier: { id: s.id, name: s.name, taxId: s.taxId, balance: cc.saldo },
    movements,
    currentBalance: cc.saldo,
    totalInvoices: Math.round(posteriores.reduce((a, m) => a + m.debit, 0) * 100) / 100,
    totalPayments: Math.round(posteriores.reduce((a, m) => a + m.credit, 0) * 100) / 100,
    origen: 'motor' as const,
    fechaCorte: cc.fechaCorte,
    saldoApertura: cc.saldoApertura,
  }
}
