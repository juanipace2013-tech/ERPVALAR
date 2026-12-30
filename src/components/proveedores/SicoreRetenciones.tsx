'use client'

/**
 * Retenciones de Ganancias practicadas en las órdenes de pago, por quincena o
 * mes, con la descarga del archivo para importar en SICORE.
 * API: GET /api/pagos-proveedores/sicore.
 */
import { useState } from 'react'
import { Download, Loader2, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatCurrency } from '@/lib/utils'

interface Fila {
  id: string
  proveedor: string
  fecha: string
  numeroOp: string
  cuit: string
  regimen: string
  base: number
  retencion: number
  problemas: string[]
  /** Datos de domicilio que le faltan al proveedor para el padrón de SICORE */
  faltantesPadron: string[]
}

const fechaCorta = (s: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : s
}

/** Mes en curso en Argentina, AAAA-MM */
function mesActual(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7)
}

export function SicoreRetenciones() {
  const [periodo, setPeriodo] = useState(mesActual)
  const [tramo, setTramo] = useState<'1' | '2' | 'mes'>('1')
  const [datos, setDatos] = useState<{ filas: Fila[]; total: number; clave: string } | null>(null)
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const clave = `${periodo}|${tramo}`
  const url = `/api/pagos-proveedores/sicore?periodo=${encodeURIComponent(periodo)}&tramo=${tramo}`
  const vigente = datos && datos.clave === clave ? datos : null
  const conProblemas = vigente ? vigente.filas.filter((f) => f.problemas.length) : []

  const ver = async () => {
    setCargando(true)
    setError(null)
    try {
      const r = await fetch(`${url}&formato=json`)
      const d = await r.json().catch(() => null)
      if (!r.ok) {
        setError(d?.error || `No se pudieron leer las retenciones (HTTP ${r.status})`)
        setDatos(null)
        return
      }
      setDatos({ filas: Array.isArray(d?.filas) ? d.filas : [], total: Number(d?.total) || 0, clave })
    } catch (e) {
      setError(`No se pudieron leer las retenciones: ${(e as Error).message}`)
    } finally {
      setCargando(false)
    }
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="mr-auto">
            <h2 className="font-semibold">Retenciones de Ganancias para SICORE</h2>
            <p className="text-xs text-muted-foreground">Las retenidas en las órdenes de pago del período. En SICORE se importan primero los proveedores y después las retenciones, una sola vez cada archivo.</p>
          </div>
          <div>
            <label className="block text-[11px] text-muted-foreground">Mes</label>
            <input type="month" value={periodo} onChange={(e) => setPeriodo(e.target.value)} className="h-9 rounded-md border border-input bg-background px-2 text-sm" />
          </div>
          <div>
            <label className="block text-[11px] text-muted-foreground">Período</label>
            <select value={tramo} onChange={(e) => setTramo(e.target.value as '1' | '2' | 'mes')} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
              <option value="1">1ª quincena (1 al 15)</option>
              <option value="2">2ª quincena (16 a fin de mes)</option>
              <option value="mes">Mes completo</option>
            </select>
          </div>
          <Button variant="outline" onClick={ver} disabled={cargando || !periodo}>
            {cargando ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Search className="mr-2 h-4 w-4" />}
            Ver
          </Button>
          {vigente && vigente.filas.length > 0 && conProblemas.length === 0 && (
            <>
              <Button asChild variant="outline" title="Padrón de los proveedores retenidos: se importa primero">
                <a href={`${url}&archivo=sujetos`}>
                  <Download className="mr-2 h-4 w-4" />
                  1. Proveedores
                </a>
              </Button>
              <Button asChild title="Retenciones del período: se importa después de los proveedores">
                <a href={url}>
                  <Download className="mr-2 h-4 w-4" />
                  2. Retenciones
                </a>
              </Button>
            </>
          )}
        </div>

        {error && <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
        {vigente && vigente.filas.length === 0 && <p className="text-sm text-muted-foreground">No hay retenciones de Ganancias en ese período.</p>}
        {conProblemas.length > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            Hay retenciones con datos incompletos: corregilas antes de descargar el archivo.
          </div>
        )}
        {vigente && vigente.filas.length > 0 && (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Fecha</TableHead>
                  <TableHead>Orden de pago</TableHead>
                  <TableHead>Proveedor</TableHead>
                  <TableHead>CUIT</TableHead>
                  <TableHead>Régimen</TableHead>
                  <TableHead className="text-right">Base</TableHead>
                  <TableHead className="text-right">Retención</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {vigente.filas.map((f) => (
                  <TableRow key={f.id} className={f.problemas.length ? 'bg-amber-50' : undefined}>
                    <TableCell className="whitespace-nowrap">{fechaCorta(f.fecha)}</TableCell>
                    <TableCell className="whitespace-nowrap font-mono">{f.numeroOp || '—'}</TableCell>
                    <TableCell>
                      {f.proveedor}
                      {f.problemas.length > 0 && <div className="text-xs text-amber-800">{f.problemas.join(' · ')}</div>}
                      {f.problemas.length === 0 && f.faltantesPadron?.length > 0 && (
                        <div className="text-xs text-muted-foreground">Para el padrón de SICORE le falta: {f.faltantesPadron.join(', ').replace(/sin /g, '')}</div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono">{f.cuit}</TableCell>
                    <TableCell>{f.regimen || '—'}</TableCell>
                    <TableCell className="whitespace-nowrap text-right">{formatCurrency(f.base)}</TableCell>
                    <TableCell className="whitespace-nowrap text-right font-semibold">{formatCurrency(f.retencion)}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell colSpan={6} className="text-right font-semibold">
                    Total retenido (a ingresar)
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right font-bold">{formatCurrency(vigente.total)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
