import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { NextResponse } from 'next/server';

// GET - Fetch reviews (por Work agregada ou por Edição específica)
export async function GET(request: Request) {
    const supabase = await createClient();
    const { searchParams } = new URL(request.url);
    const bookId = searchParams.get('book_id');
    const workIdParam = searchParams.get('work_id');

    if (!bookId && !workIdParam) {
        return NextResponse.json({ error: 'book_id or work_id is required' }, { status: 400 });
    }

    let workId = workIdParam;
    if (!workId && bookId) {
        const service = createServiceClient();
        const { data: ed } = await service
            .from('editions')
            .select('work_id')
            .eq('id', bookId)
            .maybeSingle();
        workId = ed?.work_id || null;
    }

    let query = supabase
        .from('reviews')
        .select(`
            id,
            book_id,
            work_id,
            rating,
            content,
            contains_spoilers,
            likes_count,
            comments_count,
            created_at,
            user:profiles!user_id (
                id,
                username,
                display_name,
                avatar_url
            )
        `)
        .order('created_at', { ascending: false });

    if (workId) {
        query = query.eq('work_id', workId);
    } else if (bookId) {
        query = query.eq('book_id', bookId);
    }

    const { data, error } = await query;

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ reviews: data });
}

// POST - Create or update a review (1 review por usuário por Obra, registrando a Edição lida)
export async function POST(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { book_id, rating, content, vibes, contains_spoilers } = body;

    if (!book_id || !rating) {
        return NextResponse.json({ error: 'book_id and rating are required' }, { status: 400 });
    }

    if (rating < 1 || rating > 5) {
        return NextResponse.json({ error: 'Rating must be between 1 and 5' }, { status: 400 });
    }

    const service = createServiceClient();
    const { data: resolvedId } = await service.rpc('resolve_catalog_alias', {
        p_entity_type: 'edition',
        p_id: book_id,
    });
    const canonicalEditionId = (resolvedId as string) || book_id;

    const { data: editionRow } = await service
        .from('editions')
        .select('id, work_id')
        .eq('id', canonicalEditionId)
        .single();

    if (!editionRow) {
        return NextResponse.json({ error: 'Edição não encontrada no catálogo' }, { status: 404 });
    }

    // Checa se usuário já avaliou qualquer edição desta mesma Obra
    const { data: existing } = await supabase
        .from('reviews')
        .select('id')
        .eq('user_id', user.id)
        .eq('work_id', editionRow.work_id)
        .maybeSingle();

    if (existing) {
        const { data, error } = await supabase
            .from('reviews')
            .update({
                book_id: canonicalEditionId,
                rating,
                content: content || null,
                contains_spoilers: contains_spoilers || false,
                updated_at: new Date().toISOString(),
            })
            .eq('id', existing.id)
            .select()
            .single();

        if (error) {
            return NextResponse.json({ error: error.message }, { status: 500 });
        }

        if (Array.isArray(vibes)) {
            await supabase.from('review_vibes').delete().eq('review_id', existing.id);
            if (vibes.length > 0) {
                await supabase.from('review_vibes').insert(
                    vibes.map((vibe_id: number) => ({ review_id: existing.id, vibe_id }))
                );
            }
        }

        return NextResponse.json({ success: true, data, updated: true });
    }

    const { data, error } = await supabase
        .from('reviews')
        .insert({
            user_id: user.id,
            book_id: canonicalEditionId,
            work_id: editionRow.work_id,
            rating,
            content: content || null,
            contains_spoilers: contains_spoilers || false,
        })
        .select()
        .single();

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (vibes && vibes.length > 0) {
        await supabase.from('review_vibes').insert(
            vibes.map((vibe_id: number) => ({ review_id: data.id, vibe_id }))
        );
    }

    // Marca edição como lida na estante
    await supabase.from('user_books').upsert(
        {
            user_id: user.id,
            book_id: canonicalEditionId,
            work_id: editionRow.work_id,
            status: 'read',
            finished_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,book_id' }
    );

    // XP (indie bonus via early_access_books)
    try {
        const { data: indieBook } = await supabase
            .from('early_access_books')
            .select('id')
            .eq('book_id', canonicalEditionId)
            .maybeSingle();

        const isIndie = !!indieBook;
        const xpAmount = isIndie ? 25 : 10;
        const eventType = isIndie ? 'indie_review' : 'review';

        await supabase.rpc('add_xp', {
            p_user_id: user.id,
            p_event_type: eventType,
            p_xp: xpAmount,
            p_book_id: canonicalEditionId,
        });
    } catch (xpError) {
        console.error('Failed to award XP:', xpError);
    }

    return NextResponse.json({ success: true, data, created: true });
}

// DELETE - Delete a review
export async function DELETE(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const reviewId = searchParams.get('review_id');

    if (!reviewId) {
        return NextResponse.json({ error: 'review_id is required' }, { status: 400 });
    }

    const { error } = await supabase
        .from('reviews')
        .delete()
        .eq('id', reviewId)
        .eq('user_id', user.id);

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
}
