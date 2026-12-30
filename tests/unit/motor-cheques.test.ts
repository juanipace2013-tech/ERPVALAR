/**
 * Cartera de cheques de clientes: listado, depósito y endoso en la orden de pago.
 * Funciones puras, sin red.
 */
import { describe, expect, it } from 'vitest'
import type { BancoMotor, ChequeMotor } from '@/lib/motor/cliente'
import { armarDepositoCheques, chequesDesdeMotor, ChequesError, etiquetaCheque } from '@/lib/motor/cheques'
import { armarOrdenPagoMotor } from '@/lib/motor/pago'
import { plazoCheque } from '@/lib/motor/plazo-cheque'
import { cuentasDesdeBancos } from '@/lib/motor/terceros'

const CLAVE = '0b6f1c1e-5d0a-4b7e-9a57-3f1f8f2f9c11'
const BANCOS: BancoMotor[] = [
  { id: 'GALICIA-ARS', name: 'Banco Galicia', currency: 'ARS', account: '111200', active: true },
  { id: 'TARJETA-GALICIA', name: 'Tarjeta Galicia', currency: 'ARS', account: '111301', active: true },
]
const CUENTAS = cuentasDesdeBancos(BANCOS)
const cheque = (extra: Partial<ChequeMotor>): ChequeMotor => ({
  id: 'OPEN-1:C',
  number: '4851',
  bank: 'Banco de Galicia',
  due: '2027-01-07',
  amount: 65973425,
  status: 'EN_CARTERA',
  disposed_by: null,
  type: 'ECHEQ',
  origin_name: 'FUEGOTECNIC S R L',
  ...extra,
})
const CARTERA = chequesDesdeMotor([
  cheque({}),
  cheque({ id: 'OPEN-2:C', number: '48402461', amount: 66166835, due: '2027-01-18', type: 'FISICO', origin_name: 'SINFID S.A.' }),
  cheque({ id: 'OPEN-3:C', number: '19', amount: 100000, status: 'ENDOSADO', disposed_by: 'ERP-OP-x' }),
])

describe('plazo de 30 días para endosar o depositar', () => {
  it('con la fecha de pago cumplida sigue en plazo; avisa a 5 días y marca fuera de plazo', () => {
    expect(plazoCheque('2026-12-16', '2026-12-30')).toEqual({ limite: '2027-01-15', diasRestantes: 16, estado: 'EN_PLAZO' })
    expect(plazoCheque('2026-12-16', '2027-01-10').estado).toBe('POR_VENCER')
    expect(plazoCheque('2026-12-16', '2027-01-15')).toMatchObject({ diasRestantes: 0, estado: 'POR_VENCER' })
    expect(plazoCheque('2026-12-16', '2027-01-16').estado).toBe('VENCIDO')
    expect(plazoCheque('2027-01-31', '2026-12-30').estado).toBe('EN_PLAZO')
  })
})

describe('cartera de cheques', () => {
  it('pasa los cheques del motor a pesos, con tipo y de quién se recibió', () => {
    expect(CARTERA[0]).toEqual({ id: 'OPEN-1:C', numero: '4851', banco: 'Banco de Galicia', tipo: 'ECHEQ', cliente: 'FUEGOTECNIC S R L', vencimiento: '2027-01-07', importe: 659734.25, estado: 'EN_CARTERA' })
    expect(CARTERA[1].tipo).toBe('FISICO')
    expect(etiquetaCheque(CARTERA[0])).toBe('E-cheq Banco de Galicia N° 4851 de FUEGOTECNIC S R L (pago 07/01/2027)')
    expect(etiquetaCheque(CARTERA[1])).toBe('Cheque Banco de Galicia N° 48402461 de SINFID S.A. (pago 18/01/2027)')
  })

  it('depósito: banco por su id del motor y los cheques elegidos', () => {
    const d = armarDepositoCheques({ idempotencyKey: CLAVE, cuenta: 'Banco Galicia', fecha: '2027-01-07', cheques: ['OPEN-1:C', 'OPEN-2:C'] }, CARTERA, CUENTAS)
    expect(d.operacion).toEqual({ id: `ERP-DEP-${CLAVE}`, kind: 'checkDeposit', data: { bank: 'GALICIA-ARS', date: '2027-01-07', checks: ['OPEN-1:C', 'OPEN-2:C'] } })
    expect(d.total).toBe(1321402.6)
    const conNro = armarDepositoCheques({ idempotencyKey: CLAVE, cuenta: 'Banco Galicia', fecha: '2027-01-07', cheques: ['OPEN-1:C'], referencia: ' 23164987 ' }, CARTERA, CUENTAS)
    expect((conNro.operacion.data as { description?: string }).description).toBe('Depósito de cheques N° 23164987')
  })

  it('depósito: rechaza un cheque que ya salió, una tarjeta, repetidos y un pedido vacío', () => {
    const base = { idempotencyKey: CLAVE, cuenta: 'Banco Galicia', fecha: '2027-01-07', cheques: ['OPEN-1:C'] }
    expect(() => armarDepositoCheques({ ...base, cheques: ['OPEN-3:C'] }, CARTERA, CUENTAS)).toThrow(/ya no está en cartera/)
    expect(() => armarDepositoCheques({ ...base, cuenta: 'Tarjeta Galicia' }, CARTERA, CUENTAS)).toThrow(/no es un banco activo/)
    expect(() => armarDepositoCheques({ ...base, cheques: ['OPEN-1:C', 'OPEN-1:C'] }, CARTERA, CUENTAS)).toThrow(ChequesError)
    expect(() => armarDepositoCheques({ ...base, cheques: [] }, CARTERA, CUENTAS)).toThrow(/al menos un cheque/)
  })

  it('orden de pago con endoso: el cheque va por su id y el resto por transferencia', () => {
    const a = armarOrdenPagoMotor({
      idempotencyKey: CLAVE,
      proveedor: 'P-30626535697',
      fecha: '2027-01-05',
      aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 100000000, importe: 700000 }],
      medios: [
        { medio: 'Endoso', cheque: 'OPEN-1:C', importe: 659734.25 },
        { medio: 'Transferencia', banco: 'GALICIA-ARS', importe: 40265.75 },
      ],
    })
    expect((a.operacion.data as { media: unknown[] }).media).toEqual([
      { kind: 'CHEQUE_TERCERO', check: 'OPEN-1:C' },
      { kind: 'TRANSFERENCIA', bank: 'GALICIA-ARS', amount: 4026575 },
    ])
    expect(a.totalPagado).toBe(70000000)
  })

  it('orden de pago: el mismo cheque no se endosa dos veces', () => {
    expect(() =>
      armarOrdenPagoMotor({
        idempotencyKey: CLAVE,
        proveedor: 'P-1',
        fecha: '2027-01-05',
        aplicaciones: [{ documento: 'D', numero: 'N', pendiente: 100000000, importe: 200 }],
        medios: [
          { medio: 'Endoso', cheque: 'X', importe: 100 },
          { medio: 'Endoso', cheque: 'X', importe: 100 },
        ],
      })
    ).toThrow(/dos veces/)
  })
})
