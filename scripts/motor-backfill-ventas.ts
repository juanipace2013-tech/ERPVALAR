/**
 * Backfill: registra en el motor contable propio las ventas (facturas, notas de
 * débito y notas de crédito con CAE) emitidas desde una fecha que el motor
 * todavía no tiene. Sirve si el corte se hace unos días después del 1/1: lo
 * facturado en el medio entra de una vez.
 *
 * Por defecto es una PRUEBA: solo lista qué registraría. Con --apply registra.
 * El alta es idempotente (id ERP-<número>): se puede correr las veces que haga falta.
 *
 * Uso (en el servidor, con el .env del ERP: MOTOR_CONTABLE=1, MOTOR_URL, MOTOR_SERVICE_KEY):
 *   npx tsx scripts/motor-backfill-ventas.ts --desde 2027-01-01
 *   npx tsx scripts/motor-backfill-ventas.ts --desde 2027-01-01 --hasta 2027-01-05 --apply
 *
 * Fechas en hora de Argentina; --hasta es inclusivo. Va en orden de emisión
 * (cada factura antes que su nota de crédito).
 */
import 'dotenv/config'
import { prisma } from '../src/lib/prisma'
import { motorHabilitado, motorOperacion, motorSalud } from '../src/lib/motor/cliente'
import { registrarVentaEnMotor } from '../src/lib/motor/ventas'
import { idVentaMotor, idAplicacionNcMotor } from '../src/lib/motor/venta-datos'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const esFecha = (s: string | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s)
/** 00:00 de Argentina (UTC-3) de un día AAAA-MM-DD */
const inicioDiaAR = (dia: string) => new Date(`${dia}T03:00:00Z`)

async function main() {
  const desde = arg('desde')
  const hasta = arg('hasta')
  const apply = process.argv.includes('--apply')
  if (!esFecha(desde) || (hasta !== undefined && !esFecha(hasta))) {
    throw new Error('Uso: --desde AAAA-MM-DD [--hasta AAAA-MM-DD] [--apply]')
  }
  if (!motorHabilitado()) throw new Error('MOTOR_CONTABLE no está en 1: el motor contable está apagado')
  const salud = await motorSalud()
  console.log(`Motor contable: ${salud.ok ? 'responde' : 'NO responde'} (${salud.db ?? ''})`)
  console.log(apply ? 'MODO REAL (--apply): se registra en el motor' : 'MODO PRUEBA: no se registra nada (agregar --apply para registrar)')

  const finExclusivo = hasta ? new Date(inicioDiaAR(hasta).getTime() + 24 * 3600 * 1000) : undefined
  const facturas = await prisma.invoice.findMany({
    where: {
      transactionType: { in: ['SALE', 'CREDIT_NOTE', 'DEBIT_NOTE'] },
      afipStatus: 'APPROVED',
      cae: { not: null },
      issueDate: { gte: inicioDiaAR(desde), ...(finExclusivo ? { lt: finExclusivo } : {}) },
    },
    orderBy: [{ issueDate: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, invoiceNumber: true, transactionType: true, issueDate: true, total: true, currency: true, colppySyncStatus: true, relatedInvoiceId: true },
  })
  console.log(`${facturas.length} comprobantes de venta con CAE desde ${desde}${hasta ? ` hasta ${hasta}` : ''}`)

  let yaEstaban = 0, registradas = 0, pendientes = 0, errores = 0, faltan = 0
  for (const f of facturas) {
    const op = await motorOperacion(idVentaMotor(f.invoiceNumber))
    let esta = !!op && op.status === 'CONFIRMED'
    // Una NC con factura asociada está completa recién cuando también se intentó aplicarla
    // (registrarVentaEnMotor retoma la aplicación si faltaba; si no hay nada que aplicar, no hace nada)
    const ncSinAplicar = esta && f.transactionType === 'CREDIT_NOTE' && !!f.relatedInvoiceId && f.colppySyncStatus !== 'MOTOR_OK' && !(await motorOperacion(idAplicacionNcMotor(f.invoiceNumber)))
    if (ncSinAplicar) esta = false
    if (esta) {
      yaEstaban++
      continue
    }
    const etiqueta = `${f.invoiceNumber} (${f.transactionType}, ${f.currency} ${f.total}, ${f.issueDate.toISOString().slice(0, 10)})`
    if (!apply) {
      faltan++
      console.log(`  FALTA  ${etiqueta}`)
      continue
    }
    const r = await registrarVentaEnMotor(f.id, { actor: 'backfill-erp' })
    if (r.estado === 'OK') {
      registradas++
      console.log(`  OK     ${etiqueta}${r.avisos.length ? `  AVISOS: ${r.avisos.join(' · ')}` : ''}`)
    } else {
      if (r.estado === 'PENDIENTE') pendientes++
      else errores++
      console.log(`  ${r.estado.padEnd(6)} ${etiqueta}: ${r.error}`)
    }
  }
  console.log(
    apply
      ? `Listo: ${registradas} registradas, ${yaEstaban} ya estaban, ${pendientes} pendientes (el motor no respondió), ${errores} con error.`
      : `Prueba: faltan registrar ${faltan}; ${yaEstaban} ya están en el motor. Nada fue modificado.`
  )
  if (errores || pendientes) process.exitCode = 1
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
