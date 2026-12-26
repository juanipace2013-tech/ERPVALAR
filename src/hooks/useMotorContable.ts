/**
 * Hook: ¿los saldos, la cuenta corriente y el stock salen del motor contable
 * propio? Lo decide el servidor (MOTOR_CONTABLE, ver /api/motor/modo). Mientras
 * no contesta vale false, que es el comportamiento de siempre (Colppy).
 */
import { useEffect, useState } from 'react'

let consulta: Promise<boolean> | null = null

function consultarModo(): Promise<boolean> {
  if (!consulta) {
    consulta = fetch('/api/motor/modo')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.motor === true)
      .catch(() => {
        // Sin respuesta no se cachea: la próxima pantalla vuelve a preguntar
        consulta = null
        return false
      })
  }
  return consulta
}

export function useMotorContable(): boolean {
  const [motor, setMotor] = useState(false)
  useEffect(() => {
    let vivo = true
    consultarModo().then((m) => {
      if (vivo) setMotor(m)
    })
    return () => {
      vivo = false
    }
  }, [])
  return motor
}
