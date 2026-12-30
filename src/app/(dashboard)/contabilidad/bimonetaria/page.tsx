'use client'

/**
 * Contabilidad en pesos y en dólares, para control interno. Los dólares salen de
 * convertir cada asiento al tipo de cambio de su fecha. Solo lectura.
 */
import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getLocalDateString } from '@/lib/utils'
import type { Bimonetario, FilaBimonetaria, Importes, TipoCuenta } from '@/lib/motor/bimonetario'

const imp = (n: number) => n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fechaAr = (iso: string) => iso.split('-').reverse().join('/')
const rojo = (n: number) => (n < 0 ? 'text-red-600' : '')

type Leido = Bimonetario | { error: string }

async function pedir(desde: string, hasta: string): Promise<Leido> {
  try {
    const r = await fetch(`/api/motor/bimonetario?desde=${desde}&hasta=${hasta}`)
    const d = await r.json()
    return r.ok ? d : { error: d.error || 'No se pudo leer la contabilidad' }
  } catch {
    return { error: 'No se pudo leer la contabilidad' }
  }
}

function Tarjeta({ titulo, v, nota }: { titulo: string; v: Importes; nota?: string }) {
  return (
    <Card>
      <CardContent className="space-y-1 py-4">
        <div className="text-xs font-medium uppercase text-muted-foreground">{titulo}</div>
        <div className={`text-lg font-semibold ${rojo(v.pesos)}`}>$ {imp(v.pesos)}</div>
        <div className={`text-sm font-medium text-emerald-700 ${rojo(v.dolares)}`}>USD {imp(v.dolares)}</div>
        {nota && <div className="text-xs text-muted-foreground">{nota}</div>}
      </CardContent>
    </Card>
  )
}

function Seccion({ titulo, filas, total }: { titulo: string; filas: FilaBimonetaria[]; total: Importes }) {
  if (!filas.length) return null
  return (
    <>
      <TableRow className="bg-muted/60">
        <TableCell colSpan={2} className="font-semibold">{titulo}</TableCell>
        <TableCell className="text-right font-semibold">{imp(total.pesos)}</TableCell>
        <TableCell className="text-right font-semibold">{imp(total.dolares)}</TableCell>
        <TableCell />
      </TableRow>
      {filas.map((f) => (
        <TableRow key={f.code}>
          <TableCell className="font-mono text-xs">{f.code}</TableCell>
          <TableCell>{f.name}</TableCell>
          <TableCell className={`text-right ${rojo(f.pesos)}`}>{imp(f.pesos)}</TableCell>
          <TableCell className={`text-right ${rojo(f.dolares)}`}>{imp(f.dolares)}</TableCell>
          <TableCell className="text-right text-muted-foreground">{f.tcPromedio ? imp(f.tcPromedio) : '—'}</TableCell>
        </TableRow>
      ))}
    </>
  )
}

function Cuadro({ titulo, secciones, datos }: { titulo: string; secciones: Array<[string, TipoCuenta, Importes]>; datos: FilaBimonetaria[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{titulo}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-24">Cuenta</TableHead>
                <TableHead>Nombre</TableHead>
                <TableHead className="text-right">Pesos</TableHead>
                <TableHead className="text-right">Dólares</TableHead>
                <TableHead className="text-right">T/C promedio</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {secciones.map(([nombre, tipo, total]) => (
                <Seccion key={tipo} titulo={nombre} filas={datos.filter((f) => f.type === tipo)} total={total} />
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

export default function ContabilidadBimonetariaPage() {
  const hoy = getLocalDateString()
  const [desde, setDesde] = useState(`${hoy.slice(0, 4)}-01-01`)
  const [hasta, setHasta] = useState(hoy)
  const [datos, setDatos] = useState<Bimonetario | null>(null)
  const [aviso, setAviso] = useState<string | null>(null)
  const [cargando, setCargando] = useState(true)

  const aplicar = useCallback((d: Leido) => {
    if ('error' in d) {
      setAviso(d.error)
      setDatos(null)
    } else {
      setAviso(null)
      setDatos(d)
    }
    setCargando(false)
  }, [])

  useEffect(() => {
    let vivo = true
    const h = getLocalDateString()
    pedir(`${h.slice(0, 4)}-01-01`, h).then((d) => vivo && aplicar(d))
    return () => {
      vivo = false
    }
  }, [aplicar])

  const ver = () => {
    setCargando(true)
    pedir(desde, hasta).then(aplicar)
  }

  const t = datos?.totales
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Contabilidad en pesos y en dólares</h1>
        <p className="text-sm text-muted-foreground">
          Para control interno. La contabilidad es la de pesos; los dólares salen de convertir cada asiento al dólar BNA de su fecha.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div>
          <Label htmlFor="desde">Resultados desde</Label>
          <Input id="desde" type="date" className="w-44" value={desde} onChange={(e) => setDesde(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="hasta">Saldos al</Label>
          <Input id="hasta" type="date" className="w-44" value={hasta} onChange={(e) => setHasta(e.target.value)} />
        </div>
        <Button onClick={ver} disabled={cargando || !desde || !hasta}>
          {cargando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Ver
        </Button>
      </div>

      {aviso && (
        <Card>
          <CardContent className="py-8 text-sm text-muted-foreground">{aviso}</CardContent>
        </Card>
      )}

      {datos && t && (
        <>
          {datos.fechasSinCotizacion.length > 0 && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              Hay asientos anteriores al primer tipo de cambio cargado ({datos.fechasSinCotizacion.map(fechaAr).join(', ')}): se convirtieron con el más viejo que hay.
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Tarjeta titulo={`Activo al ${fechaAr(datos.hasta)}`} v={t.activo} />
            <Tarjeta titulo={`Pasivo al ${fechaAr(datos.hasta)}`} v={t.pasivo} />
            <Tarjeta
              titulo="Patrimonio neto"
              v={{ pesos: t.patrimonio.pesos + t.resultadoAcumulado.pesos, dolares: t.patrimonio.dolares + t.resultadoAcumulado.dolares }}
              nota="Incluye el resultado todavía no asignado"
            />
            <Tarjeta titulo="Resultado del período" v={t.resultadoPeriodo} nota={`${fechaAr(datos.desde)} al ${fechaAr(datos.hasta)}`} />
          </div>

          <Cuadro
            titulo={`Saldos al ${fechaAr(datos.hasta)}`}
            datos={datos.patrimoniales}
            secciones={[
              ['Activo', 'ASSET', t.activo],
              ['Pasivo', 'LIABILITY', t.pasivo],
              ['Patrimonio neto', 'EQUITY', t.patrimonio],
            ]}
          />
          <Cuadro
            titulo={`Resultados del ${fechaAr(datos.desde)} al ${fechaAr(datos.hasta)}`}
            datos={datos.resultados}
            secciones={[
              ['Ingresos', 'INCOME', t.ingresos],
              ['Egresos', 'EXPENSE', t.egresos],
            ]}
          />

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Tipo de cambio usado en cada fecha con asientos</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2 text-sm">
              {datos.cotizaciones.length === 0 && <span className="text-muted-foreground">Sin asientos en el período.</span>}
              {datos.cotizaciones.map((c) => (
                <span key={c.fecha} className="rounded border px-2 py-1" title={c.deFecha === c.fecha ? 'Cotización de ese día' : `Última cargada: ${fechaAr(c.deFecha)}`}>
                  {fechaAr(c.fecha)} · <span className="font-medium">{imp(c.tc)}</span>
                </span>
              ))}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
