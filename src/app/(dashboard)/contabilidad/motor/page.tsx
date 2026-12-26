'use client'

/**
 * Tablero de control del motor contable propio (solo ADMIN): si el motor
 * responde, qué operaciones del ERP faltan registrar y si los saldos del ERP
 * coinciden con los del motor para los 20 clientes y proveedores de mayor saldo.
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, XCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatCurrency } from '@/lib/utils'
import type { FilaDiferencia, TableroMotor } from '@/lib/motor/tablero'

const fechaAr = (iso: string) => iso.split('-').reverse().join('/')

function Diferencias({ titulo, lado }: { titulo: string; lado: TableroMotor['clientes'] }) {
  const conDiferencia = lado.filas.filter((f) => Math.abs(f.diferencia) >= 1).length
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">{titulo}</CardTitle>
        <p className="text-sm text-muted-foreground">
          Total ERP {formatCurrency(lado.totalErp)}
          {lado.totalMotor !== null && ` · Total motor ${formatCurrency(lado.totalMotor)}`}
          {lado.filas.length > 0 && ` · ${conDiferencia === 0 ? 'sin diferencias en los 20 mayores' : `${conDiferencia} con diferencia`}`}
        </p>
      </CardHeader>
      <CardContent>
        {lado.error ? (
          <p className="text-sm text-red-700">No se pudieron leer los saldos del motor: {lado.error}</p>
        ) : lado.filas.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Sin saldos para comparar</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nombre</TableHead>
                  <TableHead>CUIT</TableHead>
                  <TableHead className="text-right">Saldo ERP</TableHead>
                  <TableHead className="text-right">Saldo motor</TableHead>
                  <TableHead className="text-right">Diferencia</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lado.filas.map((f: FilaDiferencia, i) => {
                  // Diferencias de centavos no son un problema
                  const difiere = Math.abs(f.diferencia) >= 1
                  return (
                    <TableRow key={`${f.cuit}-${i}`} className={difiere ? 'bg-amber-50' : ''}>
                      <TableCell className="max-w-[280px] truncate text-sm">{f.nombre}</TableCell>
                      <TableCell className="font-mono text-sm">{f.cuit || '—'}</TableCell>
                      <TableCell className="text-right font-mono text-sm">{f.erp === null ? 'sin ficha' : formatCurrency(f.erp)}</TableCell>
                      <TableCell className="text-right font-mono text-sm">{f.motor === null ? 'sin movimientos' : formatCurrency(f.motor)}</TableCell>
                      <TableCell className={`text-right font-mono text-sm font-semibold ${difiere ? 'text-amber-800' : 'text-green-700'}`}>
                        {difiere ? formatCurrency(f.diferencia) : '—'}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export default function TableroMotorPage() {
  const [datos, setDatos] = useState<TableroMotor | null>(null)
  const [error, setError] = useState('')
  const [cargando, setCargando] = useState(true)

  const cargar = useCallback(async () => {
    setCargando(true)
    setError('')
    try {
      const r = await fetch('/api/motor/tablero')
      const d = await r.json().catch(() => null)
      if (!r.ok) throw new Error(d?.error || (r.status === 403 ? 'Solo un administrador puede ver este tablero' : `Error HTTP ${r.status}`))
      setDatos(d)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setCargando(false)
    }
  }, [])

  useEffect(() => {
    cargar()
  }, [cargar])

  const p = datos?.pendientes
  const totalPendientes = p ? p.ventasPendientes + p.ventasConError + p.cobrosInciertos + p.pagosInciertos : 0

  return (
    <div className="space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold">Control del motor contable</h1>
          <p className="text-muted-foreground">Salud del motor, operaciones sin registrar y saldos ERP contra motor</p>
        </div>
        <Button variant="outline" onClick={cargar} disabled={cargando}>
          <RefreshCw className={`mr-2 h-4 w-4 ${cargando ? 'animate-spin' : ''}`} />
          Actualizar
        </Button>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {error}
        </div>
      )}

      {cargando && !datos && (
        <div className="flex justify-center py-16">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
        </div>
      )}

      {datos && (
        <>
          <div className="grid gap-3 md:grid-cols-3">
            <Card>
              <CardContent className="pt-5">
                <p className="text-xs text-muted-foreground">Motor contable</p>
                <p className={`mt-1 flex items-center gap-2 text-lg font-semibold ${datos.salud.ok ? 'text-green-700' : 'text-red-700'}`}>
                  {datos.salud.ok ? <CheckCircle2 className="h-5 w-5" /> : <XCircle className="h-5 w-5" />}
                  {datos.salud.ok ? 'Responde' : 'No responde'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {datos.salud.ok
                    ? datos.salud.periodo
                      ? `Período ${fechaAr(datos.salud.periodo.start)} a ${fechaAr(datos.salud.periodo.end)}${datos.salud.periodo.closed ? ' (CERRADO)' : ''}`
                      : 'Sin período abierto para hoy: no va a aceptar operaciones'
                    : datos.salud.error}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-5">
                <p className="text-xs text-muted-foreground">El ERP usa el motor</p>
                <p className={`mt-1 text-lg font-semibold ${datos.habilitado ? 'text-green-700' : 'text-gray-600'}`}>{datos.habilitado ? 'Sí' : 'No (sigue en Colppy)'}</p>
                <p className="mt-1 text-xs text-muted-foreground">Corte con Colppy: {fechaAr(datos.fechaCorte)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-5">
                <p className="text-xs text-muted-foreground">Operaciones sin registrar en el motor</p>
                <p className={`mt-1 text-lg font-semibold ${totalPendientes === 0 ? 'text-green-700' : 'text-amber-700'}`}>{totalPendientes}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Ventas pendientes {p?.ventasPendientes ?? 0} · ventas con error {p?.ventasConError ?? 0} · cobros inciertos {p?.cobrosInciertos ?? 0} · pagos inciertos {p?.pagosInciertos ?? 0}
                </p>
              </CardContent>
            </Card>
          </div>

          <Diferencias titulo="Clientes: los 20 de mayor saldo" lado={datos.clientes} />
          <Diferencias titulo="Proveedores: los 20 de mayor saldo" lado={datos.proveedores} />
        </>
      )}
    </div>
  )
}
