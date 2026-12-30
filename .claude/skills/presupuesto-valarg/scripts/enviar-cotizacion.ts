/**
 * Envía una cotización por mail igual que el botón "Enviar" del ERP
 * (src/app/api/quotes/[id]/send-email/route.ts): plantilla estándar + PDF de la cotización
 * + fichas técnicas de los productos, y pasa el estado DRAFT → SENT. Sale desde ventas@.
 *
 * Se corre en producción con prod.sh:
 *   prod.sh enviar-cotizacion.ts envio.json              → simulación: no envía nada, pero GENERA el PDF
 *   prod.sh enviar-cotizacion.ts envio.json --confirmar  → envía
 *
 * envio.json:
 * {
 *   "numero": "VAL-2026-4925",
 *   "email": "cliente@empresa.com, otro@empresa.com",   // el primero va en Para, el resto en CC
 *   "mensaje": "texto opcional del vendedor",           // sin esto va solo la plantilla
 *   "usuarioEmail": "stejedor@val-ar.com.ar"            // quién figura en el cambio de estado
 * }
 *
 * REGLA: nunca sale un mail sin el PDF de la cotización. sendQuoteEmail se traga el error
 * del PDF y manda igual (pasó el 29/12/2026: fuera del server web el logo se precarga de
 * forma asíncrona y el generador arrancaba antes). Por eso acá se espera el logo y se genera
 * un PDF de prueba ANTES de enviar; si falla, el script corta sin mandar nada.
 */
import 'dotenv/config'
import { readFileSync } from 'fs'
import { readFile, stat } from 'fs/promises'
import path from 'path'
import { prisma } from '@/lib/prisma'
import { sendQuoteEmail } from '@/lib/email/send-quote-email'
import { getEmailConfig } from '@/lib/email/microsoft-graph'
import { updateQuoteStatus } from '@/lib/quote-workflow'

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const confirmar = process.argv.includes('--confirmar')
const AR = { timeZone: 'America/Argentina/Buenos_Aires' }

async function main() {
  const quote = await prisma.quote.findUnique({
    where: { quoteNumber: input.numero },
    include: { customer: true, salesPerson: true, items: { include: { product: true } } },
  })
  if (!quote) throw new Error(`No existe ${input.numero}`)
  const usuario = await prisma.user.findUnique({ where: { email: input.usuarioEmail } })
  if (!usuario) throw new Error(`No existe el usuario ${input.usuarioEmail}`)
  if (quote.validUntil && quote.validUntil < new Date()) throw new Error('La cotización está vencida')

  const emails = String(input.email ?? '').split(/[,;]/).map((e) => e.trim()).filter(Boolean)
  if (!emails.length || emails.some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) {
    throw new Error(`Destinatario inválido: "${input.email}"`)
  }

  // ── Fichas técnicas ──
  const fichas: Array<{ filename: string; contentBase64: string; contentType: string }> = []
  const vistos = new Set<string>()
  const sinFicha: string[] = []
  for (const it of quote.items) {
    const p = it.product
    if (!p) continue
    if (!p.technicalSheetUrl) { sinFicha.push(p.sku); continue }
    const filename = p.technicalSheetName || `Ficha-Tecnica-${p.sku}${path.extname(p.technicalSheetUrl)}`
    if (vistos.has(filename)) continue
    const file = path.join(process.cwd(), 'public', p.technicalSheetUrl)
    await stat(file)
    vistos.add(filename)
    fichas.push({ filename, contentBase64: (await readFile(file)).toString('base64'), contentType: 'application/pdf' })
  }

  // ── Control del PDF de la cotización (corta si no se puede generar) ──
  const logo = await import('@/lib/logo-base64')
  await logo.getLogo()
  for (let i = 0; i < 50 && !logo.LOGO_BASE64; i++) await new Promise((r) => setTimeout(r, 100))
  if (!logo.LOGO_BASE64.startsWith('data:image/png')) throw new Error('Logo no disponible: no se envía sin PDF')
  const { generateQuotePDF } = await import('@/lib/pdf/quote-generator')
  const prueba = await generateQuotePDF({
    quoteNumber: quote.quoteNumber,
    date: quote.date,
    validUntil: quote.validUntil || new Date(),
    customer: { name: quote.customer.name, taxId: quote.customer.cuit || undefined },
    salesPerson: { name: quote.salesPerson.name, email: quote.salesPerson.email || 'ventas@val-ar.com.ar' },
    items: quote.items.map((i) => ({
      itemNumber: String(i.itemNumber),
      code: i.product?.sku || i.manualSku || '',
      description: i.description || i.product?.name || 'Item',
      brand: i.product?.brand || i.manualBrand || '-',
      quantity: i.quantity,
      unitPrice: Number(i.unitPrice),
      totalPrice: Number(i.totalPrice),
      deliveryTime: i.deliveryTime || 'Inmediato',
      clientReference: i.clientReference,
      isAlternative: i.isAlternative,
    })),
    subtotal: Number(quote.subtotal),
    bonification: Number(quote.bonification || 0),
    total: Number(quote.total),
    exchangeRate: Number(quote.exchangeRate),
    moneda: 'USD',
    paymentTerms: quote.terms || '',
    validityDays: 30,
    pricesIncludeTax: quote.pricesIncludeTax,
  } as Parameters<typeof generateQuotePDF>[0])
  const pdfKb = Math.round((await prueba.arrayBuffer()).byteLength / 1024)
  if (pdfKb < 5) throw new Error(`El PDF de la cotización salió vacío (${pdfKb} KB): no se envía`)

  const resumen = {
    modo: confirmar ? 'ENVIAR' : 'SIMULACIÓN (no se envió nada)',
    numero: quote.quoteNumber,
    estado: quote.status,
    fechaEmision: quote.date.toLocaleDateString('es-AR', AR),
    validaHasta: quote.validUntil?.toLocaleDateString('es-AR', AR),
    cliente: quote.customer.name,
    vendedor: quote.salesPerson.email,
    de: getEmailConfig().from,
    para: emails[0],
    cc: emails.slice(1),
    mensaje: input.mensaje ?? null,
    total: Number(quote.total),
    items: quote.items.map((i) => ({ sku: i.product?.sku ?? i.manualSku, cant: i.quantity, unit: Number(i.unitPrice), plazo: i.deliveryTime })),
    adjuntos: [
      { archivo: `PDF de la cotización ${quote.quoteNumber}`, kb: pdfKb },
      ...fichas.map((f) => ({ archivo: f.filename, kb: Math.round((f.contentBase64.length * 3) / 4 / 1024) })),
    ],
    sinFicha,
  }

  if (!confirmar) {
    console.log(JSON.stringify(resumen, null, 1))
    return
  }

  if (quote.status === 'DRAFT') await updateQuoteStatus(quote.id, 'SENT', usuario.id)
  const r = await sendQuoteEmail({
    quoteId: quote.id,
    recipientEmail: emails[0],
    ccEmails: emails.length > 1 ? emails.slice(1) : undefined,
    message: input.mensaje || undefined,
    additionalAttachments: fichas,
  })
  console.log(JSON.stringify({ ...resumen, enviado: r.success, viewUrl: r.viewUrl }, null, 1))
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1 })
  .finally(() => prisma.$disconnect())
