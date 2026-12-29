/**
 * Numeración de recibos y órdenes de pago del motor contable: la deja
 * siguiendo a la de Colppy, para que el primer recibo y la primera OP de 2027
 * continúen el talonario (0001-000130xx / 0001-000055xx) en vez de arrancar en 1.
 *
 * Se corre UNA vez la noche del corte, después de cargar lo último en Colppy:
 *   npx tsx scripts/motor-numeracion.ts            (muestra qué haría)
 *   npx tsx scripts/motor-numeracion.ts --apply    (lo deja fijado en el motor)
 *   ... --recibo 13105 --op 5560                   (fija esos números sin consultar Colppy)
 *
 * Solo LEE de Colppy (próximo número de recibo y de OP) y escribe en el motor
 * que indique MOTOR_URL.
 */
import { colppyProximoNumeroRecibo } from '@/lib/cobros-colppy/colppy-cobros'
import { colppyProximoNumeroOp } from '@/lib/pagos-proveedores/colppy-pagos'
import { motorPost, motorSalud } from '@/lib/motor/cliente'

const APPLY = process.argv.includes('--apply')
const arg = (n: string) => {
  const i = process.argv.indexOf(n)
  return i > -1 ? process.argv[i + 1] : undefined
}

function numero(texto: string | undefined, nombre: string): number | null {
  if (texto === undefined) return null
  const n = Number(texto)
  if (!Number.isInteger(n) || n < 1 || n > 99_999_999) throw new Error(`${nombre} inválido: ${texto}`)
  return n
}

async function main() {
  const salud = await motorSalud()
  console.log(`Motor: ${process.env.MOTOR_URL || 'http://127.0.0.1:4317'} · base ${salud.db}`)

  let recibo = numero(arg('--recibo'), '--recibo')
  let op = numero(arg('--op'), '--op')
  let prefijoRecibo = '0001'
  let prefijoOp = '0001'
  if (recibo === null) {
    const r = await colppyProximoNumeroRecibo()
    prefijoRecibo = r.nroRecibo1
    recibo = Number(r.nroRecibo2)
  }
  if (op === null) {
    const o = await colppyProximoNumeroOp()
    prefijoOp = o.nroPago1
    op = Number(o.nroPago2)
  }
  const fmt = (p: string, n: number) => `${p}-${String(n).padStart(8, '0')}`
  console.log(`Próximo recibo:        ${fmt(prefijoRecibo, recibo)}`)
  console.log(`Próxima orden de pago: ${fmt(prefijoOp, op)}`)

  if (!APPLY) {
    console.log('\nNo se cambió nada. Para fijarlo en el motor: agregar --apply')
    return
  }
  await motorPost('/api/receipt-numbering', { prefix: prefijoRecibo, next: recibo }, 'erp-numeracion')
  await motorPost('/api/op-numbering', { prefix: prefijoOp, next: op }, 'erp-numeracion')
  console.log('\nListo: numeración fijada en el motor.')
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
