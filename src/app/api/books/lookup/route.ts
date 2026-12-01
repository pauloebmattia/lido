import { NextRequest, NextResponse } from 'next/server';
import { GET as getBookByRouteParam } from '../[id]/route';

/**
 * GET /api/books/lookup?id=...&source=...
 * Evita erros de 404 do Next.js App Router quando `external_id` contém `/` (ex: `/books/OL123M`).
 */
export async function GET(request: NextRequest) {
    const id = request.nextUrl.searchParams.get('id');
    if (!id) {
        return NextResponse.json({ error: 'Book ID is required' }, { status: 400 });
    }
    return getBookByRouteParam(request, { params: Promise.resolve({ id }) });
}
