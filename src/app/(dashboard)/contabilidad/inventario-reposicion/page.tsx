'use client'

/**
 * Inventario valuado a costo de reposición, para el cierre: cada artículo con
 * existencia valuado a lista menos el descuento de compra de la marca, al tipo
 * de cambio de la fecha.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getLocalDateString } from '@/lib/utils'
import { ORIGEN, ORIGENES, type InventarioReposicion, type OrigenCosto } from '@/lib/inventario/reposicion'

const imp = (n: number | null) => (n == null ? '—' : n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const pesos = (n: number) => `$ ${imp(n)}`
const cant = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 3 })
const fechaAr = (iso: string) => iso.split('-').reverse().join('/')
const TOPE = 300

export default function InventarioReposicionPage() {
  const [fecha, setFecha] = useState(getLocalDateString())
  const [inv, setInv] = useState<InventarioReposicion | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cargando, setCargando] = useState(true)
  const [buscar, setBuscar] = useState('')
  const [origen, setOrigen] = useState<OrigenCosto | 'TODOS'>('TODOS')

  const leer = useCallback(async (f: string) => {
    setCargando(true)
    try {
      const r = await fetch(`/api/contabilidad/inventario-reposicion?fecha=${f}`)
      const d = await r.json()
      if (r.ok) {
        setInv(d)
        setError(null)
      } else setError(d.error || 'No se pudo armar el inventario')
    } catch {
      setError('No se pudo armar el inventario')
    } finally {
      setCargando(false)
    }
  }, [])

  useEffect(() => {
    let vivo = true
    fetch(`/api/contabilidad/inventario-reposicion?fecha=${getLocalDateString()}`)
      .then(async (r) => ({ ok: r.ok, d: await r.json() }))
      .then(({ ok, d }) => {
        if (!vivo) return
        if (ok) setInv(d)
        else setError(d.error || 'No se pudo armar el inventario')
      })
      .catch(() => vivo && setError('No se pudo armar el inventario'))
      .finally(() => vivo && setCargando(false))
    return () => {
      vivo = false
    }
  }, [])

  const filas = useMemo(() => {
    if (!inv) return []
    const t = buscar.trim().toLowerCase()
    return inv.filas.filter((f) => (origen === 'TODOS' || f.origen === origen) && (!t || f.sku.toLowerCase().includes(t) || f.nombre.toLowerCase().includes(t) || f.marca.toLowerCase().includes(t)))
  }, [inv, buscar, origen])

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Inventario a reposición</h1>
          <p className="text-sm text-muted-foreground">Cada artículo con existencia, valuado a lista menos el descuento de compra, al dólar de la fecha.</p>
        </div>
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="fecha">Tipo de cambio del</Label>
            <Input id="fecha" type="date" className="w-44" value={fecha} onChange={(e) => setFecha(e.target.value)} />
          </div>
          <Button variant="outline" disabled={cargando || !fecha} onClick={() => leer(fecha)}>
            {cargando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Calcular
          </Button>
          {inv && (
            <Button asChild>
              <a href={`/api/contabilidad/inventario-reposicion?fecha=${inv.fecha}&formato=xlsx`}>
                <Download className="mr-2 h-4 w-4" /> Bajar Excel
              </a>
            </Button>
          )}
        </div>
      </div>

      {error && (
        <Card>
          <CardContent className="py-6 text-sm text-red-700">{error}</CardContent>
        </Card>
      )}

      {!inv && cargando && (
        <div className="flex items-center gap-2 py-16 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Calculando el inventario…
        </div>
      )}

      {inv && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">Valor a reposición</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-bold">{pesos(inv.totales.valorReposicion)}</p>
                <p className="text-xs text-muted-foreground">{inv.totales.articulos} artículos con existencia</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">Valor contable</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-bold">{pesos(inv.totales.valorContable)}</p>
                <p className="text-xs text-muted-foreground">{inv.fuente === 'MOTOR' ? 'Costo de la contabilidad propia' : 'Costo del ERP (Colppy)'}</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">Diferencia</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-bold">{pesos(inv.totales.diferencia)}</p>
                <p className="text-xs text-muted-foreground">Reposición menos contable</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">Dólar usado</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-bold">$ {imp(inv.tc)}</p>
                <p className="text-xs text-muted-foreground">Cotización del {fechaAr(inv.tcDeFecha)}</p>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">De dónde sale el costo</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Origen</TableHead>
                    <TableHead className="text-right">Artículos</TableHead>
                    <TableHead className="text-right">Valor a reposición</TableHead>
                    <TableHead className="text-right">Valor contable</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ORIGENES.map((k) => (
                    <TableRow key={k}>
                      <TableCell>{ORIGEN[k]}</TableCell>
                      <TableCell className="text-right">{inv.totales.porOrigen[k].articulos}</TableCell>
                      <TableCell className="text-right">{pesos(inv.totales.porOrigen[k].valorReposicion)}</TableCell>
                      <TableCell className="text-right">{pesos(inv.totales.porOrigen[k].valorContable)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {inv.avisos.map((a) => (
                <p key={a} className="text-sm text-amber-700">
                  {a}
                </p>
              ))}
              <p className="text-xs text-muted-foreground">Las cantidades son las de hoy: el informe no reconstruye existencias de fechas pasadas.</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle className="text-lg">Artículos</CardTitle>
                <div className="flex gap-2">
                  <select className="h-9 rounded-md border border-input bg-background px-2 text-sm" aria-label="Origen del costo" value={origen} onChange={(e) => setOrigen(e.target.value as OrigenCosto | 'TODOS')}>
                    <option value="TODOS">Todos los orígenes</option>
                    {ORIGENES.map((k) => (
                      <option key={k} value={k}>
                        {ORIGEN[k]}
                      </option>
                    ))}
                  </select>
                  <Input className="h-9 w-64" placeholder="Buscar código, artículo o marca" value={buscar} onChange={(e) => setBuscar(e.target.value)} />
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Artículo</TableHead>
                      <TableHead className="text-right">Cantidad</TableHead>
                      <TableHead>Origen del costo</TableHead>
                      <TableHead className="text-right">Costo USD</TableHead>
                      <TableHead className="text-right">Costo reposición</TableHead>
                      <TableHead className="text-right">Valor a reposición</TableHead>
                      <TableHead className="text-right">Valor contable</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filas.slice(0, TOPE).map((f) => (
                      <TableRow key={f.sku}>
                        <TableCell className="max-w-[320px]">
                          <span className="font-medium">{f.sku}</span>
                          <span className="block truncate text-xs text-muted-foreground" title={f.nombre}>
                            {f.marca ? `${f.marca} · ` : ''}
                            {f.nombre}
                          </span>
                        </TableCell>
                        <TableCell className="text-right">{cant(f.cantidad)}</TableCell>
                        <TableCell>
                          <Badge variant={f.origen === 'SIN_DATO' ? 'destructive' : 'secondary'}>{ORIGEN[f.origen]}</Badge>
                          <span className="block text-xs text-muted-foreground">{f.detalle}</span>
                        </TableCell>
                        <TableCell className="text-right">{imp(f.costoUsd)}</TableCell>
                        <TableCell className="text-right">{imp(f.costoReposicion)}</TableCell>
                        <TableCell className="text-right font-medium">{imp(f.valorReposicion)}</TableCell>
                        <TableCell className="text-right">{imp(f.valorContable)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {filas.length > TOPE && (
                <p className="pt-3 text-xs text-muted-foreground">
                  Se muestran los {TOPE} de mayor valor de {filas.length}. El Excel los trae todos.
                </p>
              )}
              {filas.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">No hay artículos para ese filtro.</p>}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
