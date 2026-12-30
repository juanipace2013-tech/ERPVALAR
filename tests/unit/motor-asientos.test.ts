import { describe, expect, it } from 'vitest'
import { anulacionAsientoMotor, armarAsientoMotor, esAsientoDelErp, idAsientoMotor, type CuentaMotor, type PedidoAsiento } from '@/lib/motor/asientos'

const CLAVE = '0e5a40e0-1230-4c1d-9e57-3012202600c1'
const cuenta = (code: string, name: string, extra: Partial<CuentaMotor> = {}): CuentaMotor => ({ code, name, type: 'ASSET', bank: false, manual: true, reason: null, ...extra })
const CUENTAS = [
  cuenta('111200', 'Cta Cte Banco Galicia', { bank: true }),
  cuenta('114108', 'Ret Imp a las Ganancias a depositar'),
  cuenta('113100', 'Deudores Por Ventas', { manual: false, reason: 'Se mueve con facturas y cobros' }),
]
const pedido = (extra: Partial<PedidoAsiento> = {}): PedidoAsiento => ({
  idempotencyKey: CLAVE,
  fecha: '2027-01-20',
  descripcion: ' Pago SICORE 1ª quincena 01/2027 ',
  lineas: [
    { cuenta: '114108', debe: 1111288.81, haber: 0 },
    { cuenta: '111200', debe: 0, haber: 1111288.81, comentario: 'VEP 123' },
  ],
  ...extra,
})

describe('asiento manual para el motor', () => {
  it('arma el pago de SICORE en centavos, con id propio del ERP', () => {
    const { operacion, total } = armarAsientoMotor(pedido(), CUENTAS)
    expect(total).toBe(111128881)
    expect(operacion).toEqual({
      id: `ERP-AS-${CLAVE}`,
      kind: 'journal',
      data: {
        date: '2027-01-20',
        description: 'Pago SICORE 1ª quincena 01/2027',
        lines: [
          { account: '114108', debit: 111128881 },
          { account: '111200', credit: 111128881, comment: 'VEP 123' },
        ],
      },
    })
    expect(esAsientoDelErp(idAsientoMotor(CLAVE))).toBe(true)
  })

  it('ignora los renglones vacíos y no arrastra errores de coma flotante', () => {
    const { total } = armarAsientoMotor(
      pedido({
        lineas: [
          { cuenta: '114108', debe: 0.1, haber: 0 },
          { cuenta: '114108', debe: 0.2, haber: 0 },
          { cuenta: '', debe: 0, haber: 0 },
          { cuenta: '111200', debe: 0, haber: 0.3 },
        ],
      }),
      CUENTAS
    )
    expect(total).toBe(30)
  })

  it('frena lo que no balancea y dice la diferencia en pesos', () => {
    expect(() => armarAsientoMotor(pedido({ lineas: [{ cuenta: '114108', debe: 1000, haber: 0 }, { cuenta: '111200', debe: 0, haber: 900.5 }] }), CUENTAS)).toThrow('diferencia de $ 99,50')
  })

  it('frena cuentas que no admiten asientos manuales, inexistentes y renglones mal cargados', () => {
    const con = (lineas: PedidoAsiento['lineas']) => () => armarAsientoMotor(pedido({ lineas }), CUENTAS)
    expect(con([{ cuenta: '113100', debe: 10, haber: 0 }, { cuenta: '111200', debe: 0, haber: 10 }])).toThrow(/Deudores Por Ventas no admite asientos manuales \(Se mueve con facturas y cobros\)/)
    expect(con([{ cuenta: '999999', debe: 10, haber: 0 }, { cuenta: '111200', debe: 0, haber: 10 }])).toThrow(/999999 no existe/)
    expect(con([{ cuenta: '114108', debe: 10, haber: 10 }, { cuenta: '111200', debe: 0, haber: 10 }])).toThrow(/en el debe o en el haber/)
    expect(con([{ cuenta: '114108', debe: 0, haber: 0 }, { cuenta: '111200', debe: 0, haber: 10 }])).toThrow(/Renglón 1: falta el importe/)
    expect(con([{ cuenta: '', debe: 10, haber: 0 }, { cuenta: '111200', debe: 0, haber: 10 }])).toThrow(/Renglón 1: falta la cuenta/)
    expect(con([{ cuenta: '114108', debe: 10, haber: 0 }])).toThrow(/al menos dos renglones/)
  })

  it('pide clave, fecha y descripción', () => {
    expect(() => armarAsientoMotor(pedido({ idempotencyKey: 'x' }), CUENTAS)).toThrow(/clave/)
    expect(() => armarAsientoMotor(pedido({ fecha: '20/01/2027' }), CUENTAS)).toThrow(/fecha/)
    expect(() => armarAsientoMotor(pedido({ descripcion: '  ' }), CUENTAS)).toThrow(/descripción/)
  })

  it('la anulación es un contraasiento con motivo', () => {
    expect(anulacionAsientoMotor(`ERP-AS-${CLAVE}`, '2027-01-21', ' Importe mal ')).toEqual({ id: `ERP-AS-${CLAVE}:ANUL`, kind: 'reverse', data: { original: `ERP-AS-${CLAVE}`, date: '2027-01-21', reason: 'Importe mal' } })
    expect(() => anulacionAsientoMotor('X', '2027-01-21', '')).toThrow(/motivo/)
  })
})
