import { describe, it, expect, vi } from 'vitest'

/**
 * Armado de las lecturas del motor contable propio (funciones puras): lo que
 * antes se leía de Colppy sale del motor con la misma forma de datos.
 */

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

import {
  armarCuentaCorriente,
  claveComprobante,
  cuitDeTercero,
  facturasAdeudadasDesdeMotor,
  partirReferencia,
  saldosPorCuit,
  type EstadoCuentaMotor,
} from '@/lib/motor/lecturas'
import { decidirCobroFacturas } from '@/lib/motor/sincronizar'
import { diferenciasDeSaldo } from '@/lib/motor/tablero'
import type { PendienteMotor, PendientesMotor } from '@/lib/motor/cliente'

const CLIENTE = 'C-30710565038'

const doc = (p: Partial<PendienteMotor> & { id: string; reference: string }): PendienteMotor => ({
  kind: 'invoice',
  date: '2027-01-04',
  due: '2027-02-03',
  currency: 'ARS',
  rate: '1',
  total: 100000,
  pending: 100000,
  originalTotal: 100000,
  originalPending: 100000,
  ...p,
})

describe('referencias de comprobantes', () => {
  it('separa tipo y número en los saldos de apertura y deja igual lo registrado por el ERP', () => {
    expect(partirReferencia('C-30710565038 FAV A 0003-00013881')).toEqual({ tipo: 'FAV A', numero: '0003-00013881' })
    expect(partirReferencia('A0007-00000001')).toEqual({ tipo: '', numero: 'A0007-00000001' })
    expect(partirReferencia(null)).toEqual({ tipo: '', numero: '' })
  })

  it('la clave de cruce ignora letra, tipo y ceros a la izquierda', () => {
    expect(claveComprobante('A0007-00000012')).toBe('7-12')
    expect(claveComprobante('0007-00000012')).toBe('7-12')
    expect(claveComprobante('C-30710565038 FAV A 0007-00000012')).toBe('7-12')
    expect(claveComprobante('sin número')).toBeNull()
  })
})

describe('facturas adeudadas del cliente', () => {
  const pendientes: PendientesMotor = {
    party: CLIENTE,
    name: 'CLIENTE SA',
    tax_id: '30-71056503-8',
    kind: 'CUSTOMER',
    balance: 0,
    documents: [
      doc({ id: 'ERP-A0007-00000001', reference: 'A0007-00000001', total: 36300000, pending: 20000000 }),
      doc({ id: 'AP-1', reference: `${CLIENTE} FAV A 0003-00013881`, kind: 'opening', date: '2026-12-31', due: '2026-12-15', total: 5000000, pending: 5000000 }),
      doc({ id: 'ERP-A0007-00000002', reference: 'A0007-00000002', currency: 'USD', rate: '1450', total: 145000000, pending: 145000000, originalTotal: 100000, originalPending: 100000 }),
    ],
    credits: [{ id: 'RC-1', reference: '0001-00012600', kind: 'ADVANCE', date: '2027-01-05', currency: 'ARS', rate: '1', total: 700000, originalTotal: 700000, unapplied: 700000, originalUnapplied: 700000 }],
  }

  it('centavos → pesos, con el id del motor para cobrar y el saldo de apertura con su tipo', () => {
    const f = facturasAdeudadasDesdeMotor(pendientes)
    expect(f[0]).toMatchObject({ idFactura: 'ERP-A0007-00000001', numero: 'A0007-00000001', tipo: 'A', tipoLabel: 'FAV', total: 363000, cobrado: 163000, saldo: 200000, fechaVto: '2027-02-03' })
    expect(f[1]).toMatchObject({ idFactura: 'AP-1', numero: '0003-00013881', tipoLabel: 'FAV A', tipo: 'A', saldo: 50000 })
    expect(f[1].descripcion).toContain('31/12/2026')
  })

  it('una factura en dólares muestra el total en pesos y el valor en dólares', () => {
    const usd = facturasAdeudadasDesdeMotor(pendientes)[2]
    expect(usd).toMatchObject({ moneda: 'USD', tipoCambio: 1450, total: 1450000, valorME: 1000 })
  })

  it('un anticipo sin aplicar va con saldo negativo (la pestaña de adeudadas no lo lista)', () => {
    const credito = facturasAdeudadasDesdeMotor(pendientes)[3]
    expect(credito).toMatchObject({ idFactura: 'RC-1', tipoLabel: 'Anticipo', saldo: -7000 })
  })
})

describe('cuenta corriente', () => {
  const party = { id: CLIENTE, kind: 'CUSTOMER' as const, name: 'CLIENTE SA' }
  const alCorte: EstadoCuentaMotor = { party, date: '2026-12-31', documents: [], settlements: [], credits: [], balance: 5000000 }
  const hoy: EstadoCuentaMotor = {
    party,
    date: '2027-01-20',
    documents: [
      { id: 'AP-1', date: '2026-12-31', amount: 5000000, pending: 5000000 },
      { id: 'ERP-A0007-00000001', date: '2027-01-04', amount: 10000000, pending: 0 },
      { id: 'ERP-ND-1', date: '2027-01-10', amount: 300000, pending: 300000 },
    ],
    settlements: [{ id: 'RC-1', date: '2027-01-08', amount: 10000000, unapplied: 0 }],
    credits: [{ id: 'ERP-NC-1', date: '2027-01-12', amount: 200000, unapplied: 200000, kind: 'CREDIT_NOTE' }],
    // 50.000 + 100.000 + 3.000 − 100.000 − 2.000
    balance: 5100000,
  }
  const detalles = new Map([
    ['ERP-A0007-00000001', { kind: 'invoice', reference: 'A0007-00000001' }],
    ['ERP-ND-1', { kind: 'debitNote', reference: 'A0007-00000003' }],
    ['RC-1', { number: '0001-00012600' }],
    ['ERP-NC-1', { reference: 'A0007-00000002' }],
  ])

  it('un renglón con el saldo al corte y después lo posterior, más reciente primero', () => {
    const cc = armarCuentaCorriente(alCorte, hoy, detalles)
    expect(cc.saldoApertura).toBe(50000)
    expect(cc.saldo).toBe(51000)
    expect(cc.movimientos).toHaveLength(5)
    const apertura = cc.movimientos[cc.movimientos.length - 1]
    expect(apertura).toMatchObject({ fecha: '2026-12-31', tipo: 'SALDO', debe: 50000, haber: 0, saldo: 50000 })
    expect(apertura.descripcion).toContain('31/12/2026')
    // Lo anterior al corte no se repite como movimiento (ya está en el saldo)
    expect(cc.movimientos.some((m) => m.comprobante === 'AP-1')).toBe(false)
  })

  it('la nota de crédito RESTA (haber) y la nota de débito SUMA (debe)', () => {
    const cc = armarCuentaCorriente(alCorte, hoy, detalles)
    const [nc, nd, recibo, factura] = cc.movimientos
    expect(nc).toMatchObject({ tipo: 'NCV', comprobante: 'A0007-00000002', debe: 0, haber: 2000, saldo: 51000 })
    expect(nd).toMatchObject({ tipo: 'NDV', comprobante: 'A0007-00000003', debe: 3000, haber: 0, saldo: 53000 })
    expect(recibo).toMatchObject({ tipo: 'REC', comprobante: '0001-00012600', debe: 0, haber: 100000, saldo: 50000 })
    expect(factura).toMatchObject({ tipo: 'FAV', comprobante: 'A0007-00000001', debe: 100000, haber: 0, saldo: 150000 })
    expect(cc.totalFacturas).toBe(2)
    expect(cc.totalPagos).toBe(1)
  })

  it('proveedor: la factura suma lo que le debemos y la orden de pago resta', () => {
    const prov = { id: 'P-30626535697', kind: 'SUPPLIER' as const, name: 'PROVEEDOR' }
    const cc = armarCuentaCorriente(
      { party: prov, date: '2026-12-31', documents: [], settlements: [], credits: [], balance: 0 },
      {
        party: prov,
        date: '2027-01-20',
        documents: [{ id: 'COMPRA-1', date: '2027-01-05', amount: 800000, pending: 300000 }],
        settlements: [{ id: 'OP-1', date: '2027-01-15', amount: 500000, unapplied: 0 }],
        credits: [],
        balance: 300000,
      },
      new Map([['COMPRA-1', { kind: 'purchase', reference: 'A0001-00004321' }]])
    )
    expect(cc.saldo).toBe(3000)
    expect(cc.movimientos[0]).toMatchObject({ tipo: 'OP', haber: 5000, saldo: 3000 })
    expect(cc.movimientos[1]).toMatchObject({ tipo: 'FAC', debe: 8000, saldo: 8000 })
  })

  it('si el saldo real no cierra con lo posterior al corte, lo muestra como ajuste (no lo esconde)', () => {
    const cc = armarCuentaCorriente(alCorte, { ...hoy, balance: 5000000 }, detalles)
    expect(cc.saldo).toBe(50000)
    expect(cc.movimientos[0]).toMatchObject({ tipo: 'AJUSTE', haber: 1000, saldo: 50000 })
  })
})

describe('saldos por CUIT', () => {
  it('toma el CUIT del id C-/P- o de la ficha, y pasa centavos a pesos', () => {
    expect(cuitDeTercero({ party: 'P-30626535697', tax_id: null })).toBe('30626535697')
    expect(cuitDeTercero({ party: 'un-uuid', tax_id: '30-62653569-7' })).toBe('30626535697')
    expect(cuitDeTercero({ party: 'C-ERP-abc', tax_id: '' })).toBeNull()
    const { porCuit, sinCuit } = saldosPorCuit([
      { party: 'C-30710565038', name: 'A', tax_id: null, balance: 12345678 },
      { party: 'C-ERP-abc', name: 'CF', tax_id: '', balance: 100 },
    ])
    expect(porCuit.get('30710565038')).toBe(123456.78)
    expect(sinCuit.map((s) => s.party)).toEqual(['C-ERP-abc'])
  })
})

describe('estado de cobro de las facturas', () => {
  const CORTE = '2026-12-31'
  const factura = (p: Record<string, unknown>) => ({
    id: 'f1',
    invoiceNumber: 'A0007-00000001',
    transactionType: 'SALE',
    status: 'AUTHORIZED',
    currency: 'ARS',
    total: 1000,
    balance: 1000,
    paymentStatus: 'UNPAID',
    issueDate: new Date('2027-01-04T12:00:00-03:00'),
    paidDate: null,
    colppySyncStatus: 'MOTOR_OK',
    customer: { cuit: '30-71056503-8' },
    ...p,
  })

  it('pendiente en el motor por menos del total → pago parcial con el saldo del motor', () => {
    const r = decidirCobroFacturas([factura({})], [doc({ id: 'ERP-A0007-00000001', reference: 'A0007-00000001', pending: 40000 })], null, CORTE)
    expect(r.get('f1')).toEqual({ accion: 'actualizar', data: { balance: 400, paymentStatus: 'PARTIAL' } })
  })

  it('registrada en el motor y sin saldo pendiente → pagada', () => {
    const r = decidirCobroFacturas([factura({})], [], null, CORTE, new Date('2027-01-20T12:00:00Z'))
    expect(r.get('f1')).toEqual({ accion: 'actualizar', data: { balance: 0, paymentStatus: 'PAID', status: 'PAID', paidDate: new Date('2027-01-20T12:00:00Z') } })
  })

  it('todavía no registrada en el motor → NUNCA se da por cobrada', () => {
    for (const estado of ['MOTOR_PENDIENTE', 'MOTOR_ERROR']) {
      expect(decidirCobroFacturas([factura({ colppySyncStatus: estado })], [], null, CORTE).get('f1')).toEqual({ accion: 'sinConfirmar' })
    }
  })

  it('posterior al corte y sin marca del motor: solo pagada si el estado de cuenta tiene el comprobante cancelado', () => {
    const f = factura({ colppySyncStatus: 'NO_APLICA' })
    expect(decidirCobroFacturas([f], [], null, CORTE).get('f1')).toEqual({ accion: 'sinConfirmar' })
    const estado: EstadoCuentaMotor = {
      party: { id: CLIENTE, kind: 'CUSTOMER', name: '' },
      date: '2027-01-20',
      documents: [{ id: 'X', date: '2027-01-04', amount: 100000, pending: 0 }],
      settlements: [],
      credits: [],
      balance: 0,
    }
    expect(decidirCobroFacturas([f], [], estado, CORTE).get('f1')).toMatchObject({ accion: 'actualizar', data: { paymentStatus: 'PAID' } })
  })

  it('anterior al corte: pagada si no figura pendiente, salvo que el motor tenga algo sin cruzar', () => {
    const vieja = factura({ invoiceNumber: 'A0003-00013881', issueDate: new Date('2026-11-10T12:00:00-03:00'), colppySyncStatus: null })
    expect(decidirCobroFacturas([vieja], [], null, CORTE).get('f1')).toMatchObject({ accion: 'actualizar', data: { paymentStatus: 'PAID' } })
    // Hay un pendiente en el motor con otro número: puede ser esta misma factura → no se toca
    const otro = doc({ id: 'AP-9', reference: `${CLIENTE} FAV A 0003-00099999`, kind: 'opening' })
    expect(decidirCobroFacturas([vieja], [otro], null, CORTE).get('f1')).toEqual({ accion: 'sinConfirmar' })
    // Y si figura pendiente (saldo de apertura), queda impaga
    const suyo = doc({ id: 'AP-1', reference: `${CLIENTE} FAV A 0003-00013881`, kind: 'opening' })
    expect(decidirCobroFacturas([vieja], [suyo], null, CORTE).get('f1')).toEqual({ accion: 'nada' })
  })

  it('una pagada que vuelve a figurar pendiente (cobro anulado) se reabre', () => {
    const pagada = factura({ status: 'PAID', paymentStatus: 'PAID', balance: 0, paidDate: new Date() })
    const r = decidirCobroFacturas([pagada], [doc({ id: 'ERP-A0007-00000001', reference: 'A0007-00000001' })], null, CORTE)
    expect(r.get('f1')).toEqual({ accion: 'actualizar', data: { balance: 1000, paymentStatus: 'UNPAID', status: 'PENDING', paidDate: null } })
  })
})

describe('tablero: diferencias de saldo ERP vs motor', () => {
  it('cruza por CUIT, ordena por mayor saldo y marca lo que falta de cada lado', () => {
    const filas = diferenciasDeSaldo(
      [
        { id: 'a', nombre: 'GRANDE SA', cuit: '30-71056503-8', balance: 500000 },
        { id: 'b', nombre: 'CHICO SRL', cuit: '30626535697', balance: 1000 },
      ],
      [
        { party: 'C-30710565038', name: 'GRANDE SA', tax_id: null, balance: 49000000 },
        { party: 'C-20123456786', name: 'SOLO EN MOTOR', tax_id: null, balance: 30000000 },
      ]
    )
    expect(filas.map((f) => f.nombre)).toEqual(['GRANDE SA', 'SOLO EN MOTOR', 'CHICO SRL'])
    expect(filas[0]).toMatchObject({ erp: 500000, motor: 490000, diferencia: 10000 })
    expect(filas[1]).toMatchObject({ erp: null, motor: 300000, diferencia: -300000 })
    expect(filas[2]).toMatchObject({ erp: 1000, motor: null, diferencia: 1000 })
  })

  it('devuelve como mucho los 20 de mayor saldo', () => {
    const fichas = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, nombre: `C${i}`, cuit: `3071056${String(1000 + i)}`, balance: i + 1 }))
    const filas = diferenciasDeSaldo(fichas, [])
    expect(filas).toHaveLength(20)
    expect(filas[0].erp).toBe(30)
  })
})
