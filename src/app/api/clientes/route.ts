import { logger } from '@/lib/logger'
import { auth } from '@/auth'
import { NextRequest, NextResponse } from 'next/server'

import { prisma } from '@/lib/prisma'
import { customerSchema, normalizarClienteBody } from '@/lib/validations'
import { normalizeCuit, buildCuitWhereClause } from '@/lib/cuit-utils'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import { colppyEnsureCustomer } from '@/lib/colppy'
import { colppyRegistroActivo } from '@/lib/colppy-registro'
import { customerIdsPorCuit } from '@/lib/cuit-search'
import { claveClienteExterior, esClienteExterior, etiquetaIdFiscal } from '@/lib/cliente-exterior'
import { Prisma } from '@prisma/client'
import { parsePage, parseLimit } from '@/lib/pagination'

// GET /api/clientes - Listar clientes con filtros y paginación
export async function GET(request: NextRequest) {
  try {
    const session = await auth()
    if (!session) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const page = parsePage(searchParams.get('page'))
    const limit = parseLimit(searchParams.get('limit'), 50)
    const search = searchParams.get('search') || ''
    const status = searchParams.get('status') || ''
    const province = searchParams.get('province') || ''
    const taxCondition = searchParams.get('taxCondition') || ''
    const salesPersonId = searchParams.get('salesPersonId') || ''
    const balanceFilter = searchParams.get('balanceFilter') || '' // 'deudores' | 'aldia'
    const sortBy = searchParams.get('sortBy') || 'balance'
    const sortOrder = searchParams.get('sortOrder') || 'desc'

    const skip = (page - 1) * limit

    // Construir filtros
    const where: Record<string, unknown> = {}

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { businessName: { contains: search, mode: 'insensitive' } },
        { cuit: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ]
      // CUIT con o sin guiones ("20184212553" encuentra "20-18421255-3")
      const idsCuit = await customerIdsPorCuit(search)
      if (idsCuit?.length) (where.OR as unknown[]).push({ id: { in: idsCuit } })
    }

    if (status) {
      where.status = status
    }

    if (province) {
      where.province = province
    }

    if (taxCondition) {
      where.taxCondition = taxCondition
    }

    if (salesPersonId === 'sin_asignar') {
      where.salesPersonId = null
    } else if (salesPersonId) {
      where.salesPersonId = salesPersonId
    }

    if (balanceFilter === 'deudores') {
      where.balance = { gt: 0 }
    } else if (balanceFilter === 'aldia') {
      where.balance = { lte: 0 }
    }

    // Construir ordenamiento dinámico
    // Validar campos permitidos para ordenamiento
    const allowedSortFields = ['name', 'businessName', 'balance', 'createdAt', 'cuit', 'taxCondition']
    const validSortBy = allowedSortFields.includes(sortBy) ? sortBy : 'balance'
    const validSortOrder = sortOrder === 'asc' || sortOrder === 'desc' ? sortOrder : 'desc'

    // Obtener clientes con paginación
    const [customers, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [validSortBy]: validSortOrder },
        select: {
          id: true,
          name: true,
          businessName: true,
          cuit: true,
          taxIdExterior: true,
          country: true,
          taxCondition: true,
          email: true,
          phone: true,
          mobile: true,
          address: true,
          city: true,
          province: true,
          status: true,
          type: true,
          balance: true,
          creditLimit: true,
          creditCurrency: true,
          priceMultiplier: true,
          paymentTerms: true,
          createdAt: true,
          salesPerson: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      }),
      prisma.customer.count({ where }),
    ])

    return NextResponse.json({
      customers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    })
  } catch (error) {
    logger.error('Error fetching customers:', error)
    return NextResponse.json(
      { error: 'Error al obtener clientes' },
      { status: 500 }
    )
  }
}

// POST /api/clientes - Crear nuevo cliente
export async function POST(request: NextRequest) {
  try {
    const session = await auth()
    if (!session) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }

    const body = await request.json()

    // Validar datos
    const validatedData = customerSchema.parse(normalizarClienteBody(body))

    // Cliente del exterior: clave canónica en cuit, ID tal cual en taxIdExterior
    const exterior = esClienteExterior(validatedData)
    const taxIdExterior = exterior ? validatedData.cuit.trim() || null : null
    const normalizedCuit = exterior ? claveClienteExterior(validatedData.country, taxIdExterior) : normalizeCuit(validatedData.cuit)

    // Verificar si el CUIT / ID fiscal ya existe (CUIT: ambos formatos)
    const existingCustomer = exterior
      ? taxIdExterior
        ? await prisma.customer.findFirst({ where: { cuit: normalizedCuit! } })
        : null
      : normalizedCuit
        ? await prisma.customer.findFirst({ where: buildCuitWhereClause(normalizedCuit) })
        : null

    if (existingCustomer) {
      return NextResponse.json(
        { error: `Ya existe un cliente con este ${etiquetaIdFiscal(validatedData.country)}: ${existingCustomer.name}` },
        { status: 400 }
      )
    }

    // Crear cliente
    const customer = await prisma.customer.create({
      data: {
        name: validatedData.name,
        businessName: validatedData.businessName,
        type: validatedData.type,
        cuit: normalizedCuit || validatedData.cuit,
        taxIdExterior,
        taxCondition: exterior ? 'CLIENTE_EXTERIOR' : validatedData.taxCondition,
        email: validatedData.email || null,
        phone: validatedData.phone,
        mobile: validatedData.mobile,
        website: validatedData.website || null,
        address: validatedData.address,
        city: validatedData.city,
        province: validatedData.province,
        postalCode: validatedData.postalCode,
        country: validatedData.country,
        status: validatedData.status,
        creditLimit: validatedData.creditLimit,
        creditCurrency: validatedData.creditCurrency,
        paymentTerms: validatedData.paymentTerms,
        discount: validatedData.discount,
        priceMultiplier: validatedData.priceMultiplier,
        salesPersonId: validatedData.salesPersonId,
        notes: validatedData.notes,
      },
    })

    // Registrar actividad
    await prisma.activity.create({
      data: {
        type: 'CUSTOMER_CREATED',
        userId: session.user.id,
        entityType: 'customer',
        entityId: customer.id,
        customerId: customer.id,
        title: `Cliente creado: ${customer.name}`,
        description: `Se creó el cliente ${customer.name} (${customer.cuit})`,
      },
    })

    // Registrar auditoría
    logAudit({
      userId: session.user.id,
      userName: session.user.name || '',
      userEmail: session.user.email || '',
      action: 'CREATE',
      entity: 'CLIENT',
      entityId: customer.id,
      entityRef: customer.cuit,
      description: `Creó cliente ${customer.name} (${customer.cuit})`,
    });

    // Alta en Colppy (o vínculo si ya existía). Si falla, el cliente queda
    // creado en el ERP y se da de alta en Colppy con la primera factura.
    let colppy: { ok: boolean; creado?: boolean; idCliente?: string; error?: string; omitido?: 'exterior' | 'apagado' } = { ok: false }
    if (exterior) {
      // Clientes del exterior: solo en el ERP (la Factura E se carga a mano en Colppy)
      colppy = { ok: false, omitido: 'exterior' }
    } else if (!colppyRegistroActivo()) {
      // Registro en Colppy apagado (COLPPY_REGISTRO=0): el cliente vive solo en el ERP
      colppy = { ok: false, omitido: 'apagado' }
    } else if (customer.cuit.replace(/\D/g, '').length === 11) {
      try {
        const r = await colppyEnsureCustomer(customer)
        await prisma.customer.update({ where: { id: customer.id }, data: { colppyId: r.idCliente } })
        colppy = { ok: true, ...r }
      } catch (e) {
        logger.error(`[Clientes] Alta en Colppy de ${customer.name} (${customer.cuit}) falló`, e)
        colppy = { ok: false, error: (e as Error).message }
      }
    } else {
      colppy = { ok: false, error: 'Sin CUIT de 11 dígitos: no se sube a Colppy' }
    }

    return NextResponse.json({ ...customer, colppy }, { status: 201 })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Datos inválidos', details: error.issues },
        { status: 400 }
      )
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return NextResponse.json({ error: 'Ya existe un cliente con ese CUIT / ID fiscal' }, { status: 409 })
    }

    logger.error('Error creating customer:', error)
    return NextResponse.json(
      { error: 'Error al crear cliente' },
      { status: 500 }
    )
  }
}
