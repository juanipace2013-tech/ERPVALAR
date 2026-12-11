'use client'

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function AutorizarClaude({
  params,
  cliente,
  destino,
  usuario,
}: {
  params: Record<string, string>
  cliente: string
  destino: string
  usuario: string
}) {
  const [enviando, setEnviando] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const autorizar = async () => {
    setEnviando(true)
    setError(null)
    try {
      const res = await fetch('/api/mcp/oauth/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.redirect) {
        setError(data?.error || 'No se pudo autorizar. Recargá la página e intentá de nuevo.')
        setEnviando(false)
        return
      }
      window.location.assign(data.redirect)
    } catch {
      setError('No se pudo autorizar. Recargá la página e intentá de nuevo.')
      setEnviando(false)
    }
  }

  return (
    <>
      <h1 className="text-center text-xl font-bold text-gray-900">Conectar Claude al ERP</h1>
      <p className="mt-3 text-sm text-gray-700">
        <strong>{cliente}</strong> ({destino}) pide acceso de <strong>solo lectura</strong> con tu usuario{' '}
        <strong>{usuario}</strong>.
      </p>
      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-gray-700">
        <li>Catálogo: precios de lista, descuentos, costos y stock</li>
        <li>Clientes: datos fiscales, multiplicador y vendedor</li>
        <li>Cotizaciones anteriores con sus ítems</li>
      </ul>
      <p className="mt-3 text-sm text-gray-600">No puede crear ni modificar nada en el ERP.</p>
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      <div className="mt-5 flex gap-3">
        <Button variant="outline" className="flex-1" disabled={enviando} onClick={() => window.close()}>
          Cancelar
        </Button>
        <Button className="flex-1 bg-blue-600 text-white hover:bg-blue-700" disabled={enviando} onClick={autorizar}>
          {enviando ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Autorizar'}
        </Button>
      </div>
    </>
  )
}
