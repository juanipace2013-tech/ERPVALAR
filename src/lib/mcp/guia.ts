/**
 * Lo que Claude necesita saber para usar el conector. Resume
 * .claude/skills/presupuesto-valarg (SKILL.md + references/proveedores.md):
 * si cambia una regla de costo o de marca, actualizar los dos lados.
 */

export const INSTRUCCIONES = `Conector de SOLO LECTURA al ERP de Val Arg (válvulas e instrumentación industrial, Argentina). Sirve para armar y revisar cotizaciones: catálogo con precios de lista en USD, descuentos de marca, costos, stock, clientes y cotizaciones anteriores. No crea ni modifica nada: la cotización se carga después en el ERP.

Antes de armar un presupuesto, llamar a guia_cotizacion (reglas por marca y trampas conocidas).

Cómo buscar: ubicar la serie con buscar_productos (frase exacta entre comillas, sin filtrar por marca al principio), traer la serie con serie_productos para elegir la medida y confirmar con productos_por_codigo. Verificar siempre contra el nombre completo del producto (material, norma, temperatura, diámetro), no asumir por el código.

Precios: listaUSD es lista; netoUSD = lista × (1 − descuento de marca). El precio de venta al cliente = netoUSD × multiplicador del cliente (buscar_cliente). Todo en USD sin IVA. costoUSD es dato interno: no mostrarlo en textos pensados para el cliente.

Nunca inventar un precio, un costo ni un plazo: si no está en el ERP, decir que falta. Sin stock no se promete plazo: queda "a confirmar".`

export const GUIA_COTIZACION = `# Guía para cotizar en Val Arg

## Marcas y proveedores

| Marca en el ERP | Qué cubre | Lista / venta | Costo | Stock |
|---|---|---|---|---|
| GENEBRE | Válvulas industriales e hidrosanitarias: esféricas (roscadas, bridadas, 3 piezas), compuerta/globo/retención en bronce, inox, WCB y forjado A105 cl.800, mariposas wafer/lug, retención wafer, filtros Y, actuadores, electroválvulas, purgadores, reductoras de vapor | listaUSD; la venta sale de lista × multiplicador del cliente | Casi nunca cargado; referencia lista × 0,70 | stockPropio. Sin stock = importación: el plazo se le pide a GENEBRE |
| WINTERS | Manómetros, termómetros, transmisores, sellos, válvulas de aguja/manifold | Lista con 40% de descuento de marca (ya viene en descuentoMarcaPct / netoUSD) | lista × 0,35 | stockPropio + stockWintersBsAs (planilla semanal del depósito de Winters en Bs. As.; si no figura, no hay stock local) |
| FMQ (FAMIQ) | Acero inoxidable: válvulas industriales y sanitarias, clamp, accesorios | Lista ERP = costo × 1,40 | Negociado, en costoUSD | En vivo por sucursal: stock_en_vivo |
| CENI / JMH | Manómetros, termómetros e instrumentación nacional | Lista pública de la tienda | lista pública × 0,65 | En vivo: stock_en_vivo |
| CODITAL, ANC, BERMAD, ERA, IRRITEC, PMGROUP (Todoválvulas / Todoriego) | Agua y riego: PVC/PEAD, válvulas de aire, hidrantes, caudalímetros, electrofusión | Lista = precio de venta | lista × 0,65 | Solo stockPropio; consultar al proveedor |
| VALAR / VB (Válvulas Baumann) | Acero nacional: esclusas, globo y retención en WCB y forjado A105, clases 150 a 1500, bridadas, SW y NPT; hierro fundido en medidas grandes. Primera opción cuando GENEBRE no llega en clase o medida | Lista ERP | En costoUSD | Fabricación a pedido: plazo a confirmar |
| CEPEX, RAIN BIRD, ASTRAL, SAB | PVC/termoplástico, riego, piscinas | Lista ERP | — | stockPropio |

Prioridad: la línea principal se arma con GENEBRE antes que FMQ u otras marcas. Una baja por volumen de un proveedor vale solo para esa cotización: no es el costo del producto.

## Lo que no está en catálogo (pedir precio a otros proveedores)

- Válvulas de seguridad / alivio (LESER, Consolidated, API 526): Turbigas. Hace falta marca, modelo, entrada × salida, conexión, presión de set, de cierre y de servicio, fluido y temperatura. Sin presión de set, es lo primero a preguntarle al cliente.
- Aleaciones especiales (dúplex 2205, súper dúplex, titanio): WSV / Weidouli (China, FOB Shanghai, ~13 semanas).
- Bridas y accesorios de cañería: EMI.
- Fuera de la línea GENEBRE: acero aleado WC6 / F11 / F22 para vapor a más de ~425 °C, clase 300+ butt-weld, clase 600 y superiores en fundido, esféricas trunnion / API 6D, mariposas de alto rendimiento (doble/triple excéntrica), válvulas a diafragma, repuestos de una marca específica.

## Estados de cada ítem

- Equivalente: cumple medida, clase, extremos, material y condición de servicio.
- Alternativa: cumple la función pero difiere en algo que el cliente tiene que aceptar (diseño, material de internos, norma, marca distinta a la pedida). Escribir la diferencia en concreto.
- A confirmar: probablemente sirve pero falta un dato del cliente o del fabricante.
- Otro proveedor: no está en catálogo; anotar el motivo en una frase.

## Trampas conocidas

- SKU GENEBRE = código de la lista PDF sin el prefijo 001 ("0013028 04" → "3028 04"). Los dos últimos dígitos son la medida: 02=1/4", 03=3/8", 04=1/2", 05=3/4", 06=1", 07=1¼", 08=1½", 09=2", 10=2½", 11=3", 12=4", 13=5", 14=6", 16=8", 18=10", 20=12", 22=14", 24=16", 26=18", 28=20", 32=24". Verificarlo contra el nombre, que termina en «Diámetro X"».
- En pedidos argentinos "S.150" / "serie 150" es bridada ANSI 150.
- Electroválvulas GENEBRE (ej. 4020): la bobina (4808) y el conector (4801 08) van en líneas aparte.
- Esfera en V GENEBRE (2025V): solo hasta 2"; en medidas mayores, esfera estándar con posicionador, aclarándolo.
- Válvulas actuadas GENEBRE: usar conjuntos_genebre; el conjunto se cotiza en una línea (válvula + adicionales). Si piden un par o tensión que la tabla no cubre, queda a confirmar.
- Winters PFP: internos inox = AISI 316 aunque la ficha genérica diga 304.
- Límites de temperatura y presión: el nombre del producto suele traer el rango (ej. WCB "-20 +400 °C"); contrastarlo con la condición de servicio. Si el nombre no lo trae y el servicio es exigente, queda a confirmar con el fabricante.
- El catálogo tiene más marcas que las de la tabla: antes de mandar algo a otros proveedores, buscarlo por texto sin filtrar por marca.
- Multiplicador del cliente en 1,00 puede ser deliberado o que nunca se cargó: mirar las últimas cotizaciones del cliente y, si no coincide, preguntar.
- Si una cotización reciente del cliente parece el mismo pedido, traerla con ver_cotizacion y partir de ahí para no duplicar.

## Criterios

- Las cantidades son las del pedido: no redondear a caja ni agregar repuestos sin decirlo.
- Contar renglones y unidades contra el documento del cliente: un renglón perdido es el error más caro.
- Diferencias de centavos por redondeo no son un problema.
- Stock: "OK stock" si alcanza, "parcial (N de M)" o "sin stock". Sin stock no se inventa un plazo.
`
