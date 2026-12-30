'use client'

/**
 * En la fila de un saldo a favor del cliente (nota de crédito sin aplicar):
 * elegir una factura impaga y descontárselo. Caso típico: la nota de crédito
 * del anticipo contra la factura final.
 */
import { useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ImpagaCobroPantalla } from '@/lib/cobros-colppy/registrar'

const imp = (n: number) => n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function AplicarCredito({
  clienteId,
  credito,
  facturas,
  onAplicado,
}: {
  clienteId: string
  credito: ImpagaCobroPantalla
  /** Facturas impagas de la misma moneda que el saldo a favor */
  facturas: ImpagaCobroPantalla[]
  onAplicado: () => void | Promise<void>
}) {
  const [factura, setFactura] = useState('')
  const [aplicando, setAplicando] = useState(false)
  // Una clave por par crédito-factura: si se reintenta el mismo, no se aplica dos veces
  const claves = useRef<Record<string, string>>({})

  if (!facturas.length) return <span className="text-xs text-muted-foreground">Sin facturas impagas para descontarlo</span>

  const aplicar = async () => {
    if (!factura) return
    const clave = (claves.current[factura] ??= crypto.randomUUID())
    setAplicando(true)
    try {
      const r = await fetch('/api/cobros/aplicar-credito', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: clave, customerId: clienteId, credito: credito.idFactura, documento: factura }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) return toast.error(d.error || 'No se pudo aplicar el saldo a favor')
      const signo = d.moneda === 'USD' ? 'USD' : '$'
      toast.success(`Se descontaron ${signo} ${imp(d.importe / 100)} de la factura`)
      delete claves.current[factura]
      setFactura('')
      await onAplicado()
    } catch {
      toast.error('No se pudo confirmar si quedó aplicado. Volvé a tocar "Aplicar": no se aplica dos veces.')
    } finally {
      setAplicando(false)
    }
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <Select value={factura} onValueChange={setFactura}>
        <SelectTrigger className="h-8 w-44" aria-label={`Factura a la que se aplica ${credito.nroFactura}`}>
          <SelectValue placeholder="Aplicar a…" />
        </SelectTrigger>
        <SelectContent>
          {facturas.map((f) => (
            <SelectItem key={f.idFactura} value={f.idFactura}>
              {f.nroFactura} · {f.saldoUsd !== null ? `USD ${imp(f.saldoUsd)}` : `$ ${imp(f.saldo)}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button size="sm" className="h-8" disabled={!factura || aplicando} onClick={aplicar}>
        {aplicando && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
        Aplicar
      </Button>
    </div>
  )
}
