import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { NextResponse } from 'next/server';

// GET - Get friends' activity on a Work (across all editions of that Work)
export async function GET(
    _request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id: bookId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ friends: [], reviews: [] });
    }

    const { data: following } = await supabase
        .from('follows')
        .select('following_id')
        .eq('follower_id', user.id);

    if (!following || following.length === 0) {
        return NextResponse.json({ friends: [], reviews: [] });
    }

    const followingIds = following.map((f) => f.following_id);

    const service = createServiceClient();
    const { data: ed } = await service
        .from('editions')
        .select('work_id')
        .eq('id', bookId)
        .maybeSingle();

    const filterCol = ed?.work_id ? 'work_id' : 'book_id';
    const filterVal = ed?.work_id || bookId;

    const [{ data: friendsActivity }, { data: friendsReviews }] = await Promise.all([
        supabase
            .from('user_books')
            .select(`
                status,
                user:profiles!user_id (
                    id,
                    username,
                    display_name,
                    avatar_url
                )
            `)
            .eq(filterCol, filterVal)
            .in('user_id', followingIds),
        supabase
            .from('reviews')
            .select(`
                rating,
                content,
                user:profiles!user_id (
                    id,
                    username,
                    display_name,
                    avatar_url
                )
            `)
            .eq(filterCol, filterVal)
            .in('user_id', followingIds),
    ]);

    return NextResponse.json({
        friends: friendsActivity || [],
        reviews: friendsReviews || [],
    });
}
