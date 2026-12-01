import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { searchCatalog } from '@/lib/catalog/search';

export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const query = searchParams.get('q');
    const maxResults = parseInt(searchParams.get('limit') || '12', 10);
    const localOnly = searchParams.get('localOnly') === 'true';

    if (!query || query.trim().length < 2) {
        return NextResponse.json(
            { error: 'Query parameter "q" is required and must be at least 2 characters' },
            { status: 400 }
        );
    }

    try {
        const supabase = await createClient();
        const { data: { user } } = await supabase.auth.getUser();

        const results = await searchCatalog(query, {
            userId: user?.id ?? null,
            limit: maxResults,
            localOnly,
        });

        return NextResponse.json({
            query: query.trim(),
            count: results.length,
            books: results,
        });
    } catch (error) {
        console.error('Search API error:', error);
        return NextResponse.json(
            { error: 'Failed to search books.' },
            { status: 500 }
        );
    }
}
