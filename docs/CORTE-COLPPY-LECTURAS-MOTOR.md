# Salida de Colppy: lo que se LEE pasa al motor contable

Con `MOTOR_CONTABLE=1` todo lo que el ERP leía de Colppy (saldos, cuenta corriente, adeudadas, stock, estado de cobro) sale del motor contable propio. Sin la variable (default) **nada cambia**: sigue Colppy. Está fijado con tests (`tests/unit/motor-lecturas-rutas.test.ts`, `tests/unit/motor-lecturas.test.ts`).

Registrar ventas, NC, cobros, pagos y compras en el motor es otro trabajo (commits `6efa79c` y `ddaa8e1`).

## Variables

| Variable | Para qué |
|---|---|
| `MOTOR_CONTABLE=1` | Prende el motor (lecturas y registro). |
| `MOTOR_URL` | Default `http://127.0.0.1:4317`. Tiene que ser `127.0.0.1`, no `localhost`. |
| `MOTOR_SERVICE_KEY` | La misma clave con la que arranca el motor. |
| `MOTOR_FECHA_CORTE` | Default `2026-12-31`. Lo anterior se muestra como un solo renglón de saldo. |
| `COLPPY_REGISTRO=0` | Apaga el registro en Colppy (ventas y buscador de clientes). Va junto con `MOTOR_CONTABLE=1`. |

Se leen en cada pedido: alcanza con cambiar el `.env` y reiniciar la app (y tener deployado este código).

## Qué lee cada cosa en cada modo

| Qué | Archivo | Apagado (default) | Prendido |
|---|---|---|---|
| Ficha del cliente → Facturas adeudadas | `src/app/api/colppy/facturas/route.ts` | `listar_facturasventa` de Colppy por `idCliente` | `GET /api/pending` del motor por CUIT. Misma forma de datos; `idFactura` = id del comprobante en el motor (lo que usa el cobro). |
| Ficha del cliente → Cuenta corriente | `src/app/api/colppy/cuenta-corriente/route.ts` | Facturas de Colppy (cobros inferidos) | `GET /api/statement` del motor: un renglón "Saldo al 31/12/2026" y todo lo posterior. NC resta, ND suma. |
| Ficha del cliente sin vínculo a Colppy | `src/components/clientes/ClienteDetailTabs.tsx` | Cartel "no vinculado a Colppy" | Se muestra igual (se busca por CUIT; sin CUIT, por `C-ERP-<id>`). |
| Extracto del proveedor | `src/app/api/proveedores/[id]/account-statement/route.ts` | Facturas de compra y pagos cargados en el ERP | Saldo al corte + lo posterior, del motor. |
| Proveedor → Facturas adeudadas y saldo | `src/app/api/pagos-proveedores/adeudadas/route.ts` (hecho en `ddaa8e1`, `src/lib/motor/pagos.ts`) | `facturas_impagas_proveedor` de Colppy | Motor. Acá solo se ajustaron los textos del panel. |
| `Customer.balance` y `Supplier.balance` (cron 8:30) | `src/app/api/cron/sync-balances/route.ts` | `listar_cliente` / `listar_proveedor` por `colppyId` | `GET /api/balances` por CUIT (centavos → pesos). El que no figura queda en cero. Si el motor no devuelve ningún tercero, no se toca nada. |
| Botón "Sincronizar con Colppy" (Clientes) | `src/app/api/clientes/sync-colppy/route.ts` | Trae todos los clientes de Colppy | Solo refresca saldos desde el motor. |
| Abrir Proveedores → listado / botón "Traer de Colppy" | `src/app/api/proveedores/sync-colppy/route.ts` | Trae proveedores y saldos de Colppy | No va a Colppy: solo refresca saldos desde el motor. |
| Stock: `useColppyStock`, botón "Actualizar stock", refresco post-facturación | `src/lib/colppy-inventory.ts`, `src/app/api/colppy/inventario/route.ts` | `listar_itemsinventario` de Colppy | `GET /api/stock` del motor por SKU. Guarda `stockQuantity` y `averageCost`. Un SKU que no está en el motor no se pisa. |
| Stock hacia Mercado Libre (cron horario) | `src/lib/mercadolibre/listings.ts` | Colppy → ERP → ML | Motor → ERP → ML. Un stock negativo se publica como 0. |
| Sync de facturas (cron 9:00 y botón en Facturación → Análisis) | `src/lib/facturacion/sync-colppy.ts`, `scripts/sync-colppy-diario.ts` | Importa facturas de Colppy | No va a Colppy. Solo actualiza `Invoice.balance` / pagada desde el motor por número de comprobante, y refresca las liquidaciones de comisiones abiertas. |

### Estado de cobro: cuándo una factura pasa a "pagada"

Pendiente en el motor → saldo del motor (impaga o parcial). Si no figura pendiente, pasa a pagada **solo si se puede confirmar**:

- Registrada en el motor (`colppySyncStatus = MOTOR_OK`): pagada.
- Sin registrar todavía (`MOTOR_PENDIENTE` / `MOTOR_ERROR`): nunca se da por pagada.
- Anterior al corte: pagada, salvo que el motor tenga algún pendiente de ese cliente que no cruzó con ninguna factura del ERP (puede ser la misma con otro número).

Las que no se pueden confirmar quedan como están y se cuentan como "sin confirmar".

## Lo que NO se reemplazó

| Qué | Motivo |
|---|---|
| Saldo en el buscador de clientes (`/api/colppy/clientes`) | Ya lee `Customer.balance` con `COLPPY_REGISTRO=0`; ese saldo lo actualiza el cron desde el motor. Los dos interruptores van juntos. |
| `TabFacturas`, `TabPagos` y `/api/colppy/pagos` | Pantallas que no se usan (ninguna página las importa). |
| `/proveedores/[id]` → movimientos | Nunca leyó de Colppy (órdenes de compra y pagos del ERP). |
| `src/lib/colppy-item-lookup.ts`, `/api/facturas/[id]/colppy-id` | Son parte de registrar en Colppy; quedan apagados con `COLPPY_REGISTRO=0`. |
| `scripts/sync-colppy-inventory.ts`, `scripts/export-colppy-lab.ts` | Scripts manuales contra Colppy: no correrlos después del corte. |

## Consultas que le faltan al motor (no bloquean)

1. **Estado de cuenta con número y tipo de comprobante.** `GET /api/statement` no trae `reference` ni el tipo. Hoy se completa con `/api/pending` (lo pendiente) y un `GET /api/operation` por cada comprobante ya cancelado (tope 150 por consulta). Un comprobante cancelado sale con el id de la operación (`ERP-A0007-00000001`) en vez del número limpio.
2. **Cantidad de operaciones en borrador** en `/api/health`, para el tablero. Hoy el tablero cuenta lo pendiente del lado del ERP.

## Última sincronización de clientes y proveedores (antes del corte)

Después del corte el buscador solo ve los clientes y proveedores que están en la base del ERP. Hay que traerlos todos una última vez **con `MOTOR_CONTABLE` todavía apagado** (prendido, esos botones ya no van a Colppy):

1. Clientes → botón **Sincronizar con Colppy** (`POST /api/clientes/sync-colppy`). Crea los que falten y actualiza los existentes, por CUIT. No pisa vendedor ni notas.
2. Proveedores → Gestión → botón **Traer de Colppy** (`POST /api/proveedores/sync-colppy`). Igual, por CUIT.
3. Revisar el resultado de cada uno: los **omitidos** son los que en Colppy no tienen un CUIT de 11 dígitos (no se crean). Si alguno importa, cargarlo a mano en el ERP.
4. Última corrida del sync de facturas, para que el estado de cobro quede igual que Colppy al corte: `npx tsx scripts/sync-colppy-diario.ts 120`.

Los cuatro pasos leen de Colppy y escriben en la base de producción: correrlos desde el servidor, la noche del corte, después del último movimiento del día en Colppy.

## Procesos automáticos la noche del corte

| Proceso | Hoy | Qué hacer |
|---|---|---|
| `sync-balances` (8:30) | Saldos desde Colppy | Dejarlo. Con el motor prendido lee del motor. |
| `sync-colppy-diario.ts` (9:00) | Facturas desde Colppy + comisiones | Dejarlo. Con el motor prendido solo trae estado de cobro y refresca comisiones. |
| `sync-ml-stock` (cada hora) | **Pausado** desde septiembre | Sigue pausado. Reactivarlo recién cuando el stock de apertura del motor esté revisado: con el motor prendido publica en ML el stock del motor. |
| `motor-pendientes` (cada 10 min) | No existe | Agregarlo (reintenta ventas sin registrar; ver `6efa79c`). |
| Backup del motor (03:30) | No existe | Agregarlo (ver `DEPLOY.md` del motor). |
| Sync al abrir Proveedores → listado | Va a Colppy cada 10 min | Nada: con el motor prendido ya no va a Colppy. |

Orden sugerido: última sincronización (arriba) → cargar la apertura en el motor → `MOTOR_CONTABLE=1` + `COLPPY_REGISTRO=0` en el `.env` → reiniciar → abrir **Herramientas → Control motor contable** y mirar que el motor responda y que los saldos coincidan.

## Tablero de control

`/contabilidad/motor` (menú Herramientas → Control motor contable, solo ADMIN; `GET /api/motor/tablero`). Muestra si el motor responde y su período, cuántas operaciones del ERP faltan registrar (ventas pendientes o con error, cobros y pagos inciertos) y la diferencia ERP − motor para los 20 clientes y los 20 proveedores de mayor saldo. Funciona también con `MOTOR_CONTABLE` apagado (sirve para comparar antes de prender), siempre que estén `MOTOR_URL` y `MOTOR_SERVICE_KEY`.
