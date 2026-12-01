import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { NextResponse } from 'next/server';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';

// GET - Fetch user's books (Edition + aggregated Work metadata)
export async function GET(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');

    let query = supabase
        .from('user_books')
        .select(`
            id,
            status,
            current_page,
            progress_percent,
            added_at,
            started_at,
            finished_at,
            work_id,
            book:editions!book_id (
                *,
                work:works!editions_work_id_fkey (*)
            )
        `)
        .eq('user_id', user.id)
        .order('added_at', { ascending: false });

    if (status && status !== 'all') {
        query = query.eq('status', status);
    }

    const { data, error } = await query;

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const mapped = (data || []).map((row: any) => ({
        ...row,
        book: row.book ? mapEditionRowToBook(row.book) : null,
    }));

    return NextResponse.json({ books: mapped });
}

// POST - Add book (edition) to user's shelf
export async function POST(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { book_id, status } = body;

    if (!book_id || !status) {
        return NextResponse.json({ error: 'book_id and status are required' }, { status: 400 });
    }

    const statusMap: Record<string, string> = {
        'want-to-read': 'want_to_read',
        'reading': 'reading',
        'read': 'read',
        'dnf': 'dnf',
    };

    const dbStatus = statusMap[status] || status;

    // Resolve alias caso o book_id tenha sido mesclado
    const service = createServiceClient();
    const { data: resolvedId } = await service.rpc('resolve_catalog_alias', {
        p_entity_type: 'edition',
        p_id: book_id,
    });
    const canonicalEditionId = (resolvedId as string) || book_id;

    const { data: ed } = await service
        .from('editions')
        .select('id, work_id')
        .eq('id', canonicalEditionId)
        .single();

    if (!ed) {
        return NextResponse.json({ error: 'Edição não encontrada no catálogo' }, { status: 404 });
    }

    const { data, error } = await supabase
        .from('user_books')
        .upsert(
            {
                user_id: user.id,
                book_id: canonicalEditionId,
                work_id: ed.work_id,
                status: dbStatus,
                started_at: dbStatus === 'reading' ? new Date().toISOString() : null,
                finished_at: dbStatus === 'read' ? new Date().toISOString() : null,
            },
            { onConflict: 'user_id,book_id' }
        )
        .select()
        .single();

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const activityType =
        dbStatus === 'reading'
            ? 'user_started_reading'
            : dbStatus === 'read'
              ? 'user_finished_book'
              : 'user_added_to_list';

    await supabase.from('activity_feed').insert({
        user_id: user.id,
        activity_type: activityType,
        book_id: canonicalEditionId,
        is_public: true,
    });

    if (dbStatus === 'read') {
        await supabase.rpc('add_user_xp', { p_user_id: user.id, p_xp: 20 });
    }

    return NextResponse.json({ success: true, data });
}

// DELETE - Remove edition from shelf
export async function DELETE(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const bookId = searchParams.get('book_id');

    if (!bookId) {
        return NextResponse.json({ error: 'book_id is required' }, { status: 400 });
    }

    const { error } = await supabase
        .from('user_books')
        .delete()
        .eq('user_id', user.id)
        .eq('book_id', bookId);

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
}
