/**
 * Terceros y saldos en el motor contable: antes de cualquier operación se
 * asegura la ficha (C-<CUIT> / P-<CUIT>, alta idempotente) y después de
 * registrar se copia el saldo del motor a Customer.balance / Supplier.balance.
 * También las cuentas de tesorería con la forma que usan los formularios.
 */
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import type { BancoColppy } from '@/lib/pagos-proveedores/colppy-pagos'
import { idTerceroMotor, motorAsegurarTercero, motorBancos, motorPendientes, type BancoMotor } from './cliente'

/** Asegura la ficha del cliente en el motor y devuelve su id (C-<CUIT>) */
export async function asegurarClienteMotor(c: { cuit: string; name: string; businessName?: string | null }, actor?: string): Promise<string> {
  const id = idTerceroMotor('CLIENTE', c.cuit)
  await motorAsegurarTercero({ id, kind: 'CUSTOMER', name: c.businessName || c.name, tax_id: c.cuit }, actor)
  return id
}

/** Asegura la ficha del proveedor en el motor y devuelve su id (P-<CUIT>) */
export async function asegurarProveedorMotor(s: { taxId: string | null; name: string; legalName?: string | null }, actor?: string): Promise<string> {
  const id = idTerceroMotor('PROVEEDOR', s.taxId ?? '')
  await motorAsegurarTercero({ id, kind: 'SUPPLIER', name: s.legalName || s.name, tax_id: s.taxId ?? undefined }, actor)
  return id
}

/** Copia a Customer.balance el saldo del motor (centavos → pesos). Nunca lanza. */
export async function actualizarSaldoClienteMotor(customerId: string, party: string): Promise<void> {
  try {
    const p = await motorPendientes(party)
    await prisma.customer.update({ where: { id: customerId }, data: { balance: p.balance / 100 } })
  } catch (e) {
    logger.warn(`[Motor] No se pudo actualizar el saldo del cliente ${customerId}: ${(e as Error).message}`)
  }
}

/** Copia a Supplier.balance el saldo del motor (centavos → pesos). Nunca lanza. */
export async function actualizarSaldoProveedorMotor(supplierId: string, party: string): Promise<void> {
  try {
    const p = await motorPendientes(party)
    await prisma.supplier.update({ where: { id: supplierId }, data: { balance: p.balance / 100 } })
  } catch (e) {
    logger.warn(`[Motor] No se pudo actualizar el saldo del proveedor ${supplierId}: ${(e as Error).message}`)
  }
}

// ── Cuentas de tesorería ────────────────────────────────────────────────────

/** En el motor una tarjeta de crédito es una cuenta de tesorería más: se la reconoce por el nombre */
const esTarjeta = (b: BancoMotor) => /tarjeta/i.test(`${b.id} ${b.name}`)

export interface CuentaMotor extends BancoColppy {
  /** Id de la cuenta en el motor: lo que va en `bank` de los medios */
  idMotor: string
}

/**
 * Cuentas activas en pesos, con la forma que usan los formularios de cobro y
 * de pago (`nombre` es lo que el formulario muestra y devuelve). Si dos cuentas
 * se llaman igual, el nombre lleva el id para distinguirlas.
 */
export function cuentasDesdeBancos(bancos: BancoMotor[]): CuentaMotor[] {
  const activas = bancos.filter((b) => b.active && b.currency === 'ARS')
  const repetidos = new Set(activas.map((b) => b.name).filter((n, i, a) => a.indexOf(n) !== i))
  return activas.map((b) => ({
    nombre: repetidos.has(b.name) ? `${b.name} (${b.id})` : b.name,
    cuentaContable: b.account,
    moneda: 'ARS',
    idBanco: b.id,
    idMotor: b.id,
    medio: esTarjeta(b) ? 'Tarjeta de Crédito' : 'Transferencia',
  }))
}

export async function cuentasMotor(): Promise<CuentaMotor[]> {
  return cuentasDesdeBancos(await motorBancos())
}

// ── Comprobantes pendientes ─────────────────────────────────────────────────

/** AAAA-MM-DD → DD-MM-AAAA (como muestran hoy las pantallas) */
export function fechaPantalla(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''))
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}

/**
 * Número y tipo a mostrar de un comprobante del motor. Los saldos de apertura
 * traen la referencia "<id tercero> <TIPO> <número>"
 * (C-30710565038 FAV A 0003-00013881); lo registrado desde el ERP, solo el número.
 */
export function numeroYTipo(d: { reference: string | null; id: string; kind: string }, lado: 'CLIENTE' | 'PROVEEDOR'): { numero: string; tipo: string } {
  const ref = String(d.reference ?? '').trim()
  const factura = lado === 'CLIENTE' ? 'FAV' : 'FAC'
  const debito = lado === 'CLIENTE' ? 'NDV' : 'NDC'
  const porDefecto = d.kind === 'debitNote' ? debito : factura
  const apertura = /^[CP]-(?:\d{11}|NOMBRE-\S+|COLPPY-\S+)\s+(.+)$/.exec(ref)
  if (!apertura) return { numero: ref || d.id, tipo: porDefecto }
  const partes = apertura[1].trim().split(/\s+/)
  const numero = partes.pop() || d.id
  const tipo = /^[A-Z]{3}$/.test(partes[0] ?? '') ? partes[0] : porDefecto
  return { numero, tipo }
}
