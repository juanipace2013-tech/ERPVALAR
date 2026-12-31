'use client'

/**
 * Historial de la cuenta corriente en Colppy (hasta el corte con la
 * contabilidad propia). Se abre a pedido: no carga nada hasta que se despliega.
 */
import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChevronDown, ChevronRight, History, Loader2 } from 'lucide-react'
import { formatNumber, formatDateAR } from '@/lib/utils'

interface Movimiento {
  id: string
  fecha: string
  tipo: string
  comprobante: string | null
  aplicadoA: string | null
  detalle: string | null
  debe: number
  haber: number
  saldo: number
  tipoCambio: number | null
}

const TIPO: Record<string, string> = {
  FACTURA: 'Factura',
  NOTA_CREDITO: 'Nota de crédito',
  NOTA_DEBITO: 'Nota de débito',
  COBRO: 'Cobro',
  PAGO: 'Pago',
  OTRO: 'Ajuste',
}

interface Props {
  lado: 'CLIENTE' | 'PROVEEDOR'
  cuit?: string | null
  colppyId?: string | null
}

export default function HistorialColppy({ lado, cuit, colppyId }: Props) {
  const [abierto, setAbierto] = useState(false)
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState('')
  const [movs, setMovs] = useState<Movimiento[] | null>(null)
  const [anio, setAnio] = useState('')

  const cuitLimpio = (cuit || '').replace(/\D/g, '')
  const puede = cuitLimpio.length === 11 || !!colppyId

  const abrir = async () => {
    const nuevo = !abierto
    setAbierto(nuevo)
    if (!nuevo || movs || cargando) return
    setCargando(true)
    setError('')
    try {
      const q = new URLSearchParams({ lado })
      if (cuitLimpio.length === 11) q.set('cuit', cuitLimpio)
      else if (colppyId) q.set('colppyId', colppyId)
      const r = await fetch(`/api/historial-colppy?${q}`)
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || 'No se pudo leer el historial')
      const lista: Movimiento[] = d.movimientos
      setMovs(lista)
      if (lista.length) setAnio(lista[lista.length - 1].fecha.slice(0, 4))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setCargando(false)
    }
  }

  const anios = useMemo(() => [...new Set((movs ?? []).map((m) => m.fecha.slice(0, 4)))].sort().reverse(), [movs])
  const visibles = useMemo(() => (movs ?? []).filter((m) => !anio || m.fecha.startsWith(anio)).reverse(), [movs, anio])

  if (!puede) return null
  return (
    <div className="rounded-md border bg-white">
      <button type="button" onClick={abrir} className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium hover:bg-gray-50">
        {abierto ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        <History className="h-4 w-4 text-gray-500" />
        Historial en Colppy (hasta el 31/12/2026)
        {movs && <span className="ml-auto text-xs font-normal text-gray-500">{movs.length} movimientos</span>}
      </button>
      {abierto && (
        <div className="border-t p-4">
          {cargando && (
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Cargando…
            </div>
          )}
          {error && <p className="text-sm text-red-700">{error}</p>}
          {movs && movs.length === 0 && <p className="text-sm text-gray-500">No hay movimientos guardados de Colppy para {lado === 'CLIENTE' ? 'este cliente' : 'este proveedor'}.</p>}
          {movs && movs.length > 0 && (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant={anio === '' ? 'default' : 'outline'} onClick={() => setAnio('')}>
                  Todo
                </Button>
                {anios.map((a) => (
                  <Button key={a} type="button" size="sm" variant={anio === a ? 'default' : 'outline'} onClick={() => setAnio(a)}>
                    {a}
                  </Button>
                ))}
              </div>
              <div className="max-h-[480px] overflow-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Tipo</TableHead>
                      <TableHead>Comprobante</TableHead>
                      <TableHead>Aplicado a</TableHead>
                      <TableHead className="text-right">Debe</TableHead>
                      <TableHead className="text-right">Haber</TableHead>
                      <TableHead className="text-right">Saldo</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibles.map((m) => (
                      <TableRow key={m.id}>
                        <TableCell className="whitespace-nowrap">{formatDateAR(m.fecha)}</TableCell>
                        <TableCell>{TIPO[m.tipo] ?? m.tipo}</TableCell>
                        <TableCell className="font-mono text-xs" title={m.detalle ?? undefined}>
                          {m.comprobante ?? '—'}
                          {m.tipoCambio ? <span className="ml-2 text-gray-500">TC {formatNumber(m.tipoCambio)}</span> : null}
                        </TableCell>
                        <TableCell className="font-mono text-xs">{m.aplicadoA ?? ''}</TableCell>
                        <TableCell className="text-right">{m.debe ? formatNumber(m.debe) : ''}</TableCell>
                        <TableCell className="text-right">{m.haber ? formatNumber(m.haber) : ''}</TableCell>
                        <TableCell className="text-right font-medium">{formatNumber(m.saldo)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <p className="mt-2 text-xs text-gray-500">Importes en pesos, tal como quedaron en Colppy. El saldo es el acumulado a cada movimiento.</p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
