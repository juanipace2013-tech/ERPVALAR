'use client'

/**
 * Régimen de retención de Ganancias del proveedor (lo que en Colppy se elegía
 * en su ficha). Solo aparece con la contabilidad propia prendida.
 */
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useMotorContable } from '@/hooks/useMotorContable'
import { nombreRegimen, reglaRegimen, type RegimenGanancias as Regimen } from '@/lib/motor/regimen-ganancias'

const SIN = 'sin-retencion'

type Estado = { regimen: string; regimenes: Regimen[] } | { error: string } | null

export function RegimenGanancias({ supplierId }: { supplierId: string }) {
  const motor = useMotorContable()
  const [estado, setEstado] = useState<Estado>(null)
  const [elegido, setElegido] = useState(SIN)
  const [guardando, setGuardando] = useState(false)

  useEffect(() => {
    if (!motor) return
    let vivo = true
    fetch(`/api/proveedores/${supplierId}/regimen-ganancias`)
      .then(async (r) => ({ ok: r.ok, status: r.status, d: await r.json().catch(() => ({})) }))
      .then(({ ok, status, d }) => {
        if (!vivo) return
        // 403: el rol no maneja retenciones; no se muestra nada
        if (status === 403) return
        if (!ok) return setEstado({ error: d.error || 'No se pudo leer el régimen de Ganancias' })
        setEstado(d)
        setElegido(d.regimen || SIN)
      })
      .catch(() => vivo && setEstado({ error: 'No se pudo leer el régimen de Ganancias' }))
    return () => {
      vivo = false
    }
  }, [motor, supplierId])

  if (!motor || !estado) return null

  const guardar = async () => {
    if ('error' in estado) return
    setGuardando(true)
    try {
      const regimen = elegido === SIN ? '' : elegido
      const r = await fetch(`/api/proveedores/${supplierId}/regimen-ganancias`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ regimen }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) return toast.error(d.error || 'No se pudo guardar el régimen')
      setEstado({ ...estado, regimen })
      toast.success(regimen ? `Régimen ${regimen} guardado` : 'Guardado: no se le retiene Ganancias')
    } catch {
      toast.error('No se pudo guardar el régimen')
    } finally {
      setGuardando(false)
    }
  }

  const actual = 'error' in estado ? null : estado.regimenes.find((r) => r.code === elegido)
  const sinCambios = !('error' in estado) && (estado.regimen || SIN) === elegido

  return (
    <Card className="border-blue-200">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Retención de Ganancias</CardTitle>
      </CardHeader>
      <CardContent>
        {'error' in estado ? (
          <p className="text-sm text-muted-foreground">{estado.error}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Select value={elegido} onValueChange={setElegido}>
              <SelectTrigger className="w-full sm:w-[420px]" aria-label="Régimen de retención de Ganancias">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SIN}>No retener</SelectItem>
                {estado.regimenes.map((r) => (
                  <SelectItem key={r.code} value={r.code}>
                    {nombreRegimen(r)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button onClick={guardar} disabled={guardando || sinCambios}>
              {guardando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Guardar
            </Button>
            <p className="w-full text-sm text-muted-foreground">
              {actual ? `Al pagarle se retiene el ${reglaRegimen(actual)}.` : 'Las órdenes de pago a este proveedor no retienen Ganancias.'}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
