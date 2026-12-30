/**
 * Contabilidad bimonetaria, solo para control interno: el mismo libro en pesos
 * del motor contable, llevado a dólares al tipo de cambio de la FECHA de cada
 * asiento (dólar billete venta BNA que tiene cargado el ERP ese día).
 *
 * Los pesos son la contabilidad; los dólares son una lectura. Como cada asiento
 * balancea en pesos y se convierte entero al mismo tipo de cambio, el libro en
 * dólares también balancea. Funciones puras.
 */

export type TipoCuenta = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE'

export interface LibroDiarioMotor {
  accounts: Array<{ code: string; name: string; type: TipoCuenta }>
  /** Centavos de peso, agrupados por fecha y cuenta */
  rows: Array<{ date: string; account: string; debit: number; credit: number }>
}

/** Pesos por dólar vigentes desde `fecha` (AAAA-MM-DD) */
export interface Cotizacion {
  fecha: string
  tc: number
}

export interface FilaBimonetaria {
  code: string
  name: string
  type: TipoCuenta
  /** Con el signo natural de la cuenta (activo y egresos al debe; pasivo, patrimonio e ingresos al haber) */
  pesos: number
  dolares: number
  /** Pesos por dólar que resultan del saldo; null si no tiene sentido (saldo chico o signos cruzados) */
  tcPromedio: number | null
}

export interface Importes {
  pesos: number
  dolares: number
}

export interface Bimonetario {
  desde: string
  hasta: string
  /** Activo, pasivo y patrimonio: saldo acumulado a `hasta` */
  patrimoniales: FilaBimonetaria[]
  /** Ingresos y egresos: lo del período `desde`–`hasta` */
  resultados: FilaBimonetaria[]
  totales: {
    activo: Importes
    pasivo: Importes
    patrimonio: Importes
    /** Ingresos − egresos desde el inicio del libro hasta `hasta` (todavía no asignado al patrimonio) */
    resultadoAcumulado: Importes
    ingresos: Importes
    egresos: Importes
    /** Ingresos − egresos del período */
    resultadoPeriodo: Importes
  }
  /** Tipo de cambio usado en cada fecha con movimientos */
  cotizaciones: Array<{ fecha: string; tc: number; deFecha: string }>
  /** Fechas con asientos anteriores a la primera cotización cargada: se usó la más vieja */
  fechasSinCotizacion: string[]
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const DEUDORA: Record<TipoCuenta, boolean> = { ASSET: true, EXPENSE: true, LIABILITY: false, EQUITY: false, INCOME: false }

/** Cotización vigente en una fecha: la última cargada en esa fecha o antes. `cots` ordenadas por fecha. */
export function cotizacionDeFecha(fecha: string, cots: Cotizacion[]): { tc: number; deFecha: string; anterior: boolean } | null {
  if (!cots.length) return null
  let elegida: Cotizacion | null = null
  for (const c of cots) {
    if (c.fecha > fecha) break
    elegida = c
  }
  return elegida ? { tc: elegida.tc, deFecha: elegida.fecha, anterior: true } : { tc: cots[0].tc, deFecha: cots[0].fecha, anterior: false }
}

export function armarBimonetario(libro: LibroDiarioMotor, cotizaciones: Cotizacion[], desde: string, hasta: string): Bimonetario {
  const cots = cotizaciones.filter((c) => c.tc > 0).sort((a, b) => a.fecha.localeCompare(b.fecha))
  if (!cots.length) throw new Error('No hay ningún tipo de cambio cargado para convertir a dólares')
  const cuentas = new Map(libro.accounts.map((a) => [a.code, a]))
  const usadas = new Map<string, { tc: number; deFecha: string }>()
  const sinCotizacion = new Set<string>()
  // Por cuenta: acumulado a `hasta` y, aparte, lo del período
  const acum = new Map<string, { pesos: number; dolares: number; pesosPer: number; dolaresPer: number }>()

  for (const m of libro.rows) {
    if (m.date > hasta) continue
    let c = usadas.get(m.date)
    if (!c) {
      const x = cotizacionDeFecha(m.date, cots)!
      if (!x.anterior) sinCotizacion.add(m.date)
      c = { tc: x.tc, deFecha: x.deFecha }
      usadas.set(m.date, c)
    }
    const cuenta = cuentas.get(m.account)
    const signo = DEUDORA[cuenta?.type ?? 'ASSET'] ? 1 : -1
    const pesos = (signo * (m.debit - m.credit)) / 100
    const a = acum.get(m.account) ?? { pesos: 0, dolares: 0, pesosPer: 0, dolaresPer: 0 }
    a.pesos += pesos
    a.dolares += pesos / c.tc
    if (m.date >= desde) {
      a.pesosPer += pesos
      a.dolaresPer += pesos / c.tc
    }
    acum.set(m.account, a)
  }

  const fila = (code: string, pesos: number, dolares: number): FilaBimonetaria => {
    const c = cuentas.get(code)
    const p = r2(pesos)
    const d = r2(dolares)
    return { code, name: c?.name ?? code, type: c?.type ?? 'ASSET', pesos: p, dolares: d, tcPromedio: Math.abs(d) >= 1 && p / d > 0 ? r2(p / d) : null }
  }
  const patrimoniales: FilaBimonetaria[] = []
  const resultados: FilaBimonetaria[] = []
  const suma = (): Importes => ({ pesos: 0, dolares: 0 })
  const t = { activo: suma(), pasivo: suma(), patrimonio: suma(), resultadoAcumulado: suma(), ingresos: suma(), egresos: suma(), resultadoPeriodo: suma() }
  const mas = (x: Importes, p: number, d: number) => {
    x.pesos += p
    x.dolares += d
  }
  for (const [code, a] of [...acum].sort((x, y) => x[0].localeCompare(y[0]))) {
    const tipo = cuentas.get(code)?.type ?? 'ASSET'
    if (tipo === 'INCOME' || tipo === 'EXPENSE') {
      const s = tipo === 'INCOME' ? 1 : -1
      mas(t.resultadoAcumulado, s * a.pesos, s * a.dolares)
      mas(tipo === 'INCOME' ? t.ingresos : t.egresos, a.pesosPer, a.dolaresPer)
      mas(t.resultadoPeriodo, s * a.pesosPer, s * a.dolaresPer)
      if (Math.abs(a.pesosPer) >= 0.005) resultados.push(fila(code, a.pesosPer, a.dolaresPer))
    } else {
      mas(tipo === 'ASSET' ? t.activo : tipo === 'LIABILITY' ? t.pasivo : t.patrimonio, a.pesos, a.dolares)
      if (Math.abs(a.pesos) >= 0.005 || Math.abs(a.dolares) >= 0.005) patrimoniales.push(fila(code, a.pesos, a.dolares))
    }
  }
  for (const x of Object.values(t)) {
    x.pesos = r2(x.pesos)
    x.dolares = r2(x.dolares)
  }
  return {
    desde,
    hasta,
    patrimoniales,
    resultados,
    totales: t,
    cotizaciones: [...usadas].filter(([f]) => f >= desde).map(([fecha, c]) => ({ fecha, ...c })).sort((a, b) => a.fecha.localeCompare(b.fecha)),
    fechasSinCotizacion: [...sinCotizacion].sort(),
  }
}

/**
 * Cotizaciones del ERP → una por fecha. El mismo día gana la del BNA sobre la manual,
 * y entre iguales la última cargada. `filas` en cualquier orden.
 */
export function cotizacionesPorFecha(filas: Array<{ validFrom: Date; rate: unknown; source: string }>): Cotizacion[] {
  const porFecha = new Map<string, { tc: number; bna: boolean; t: number }>()
  for (const f of filas) {
    const tc = Number(f.rate)
    if (!(tc > 0)) continue
    const fecha = f.validFrom.toISOString().slice(0, 10)
    const nueva = { tc, bna: f.source === 'BNA', t: f.validFrom.getTime() }
    const actual = porFecha.get(fecha)
    if (!actual || (nueva.bna && !actual.bna) || (nueva.bna === actual.bna && nueva.t >= actual.t)) porFecha.set(fecha, nueva)
  }
  return [...porFecha].map(([fecha, c]) => ({ fecha, tc: c.tc })).sort((a, b) => a.fecha.localeCompare(b.fecha))
}
