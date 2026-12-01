import { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { createServiceClient } from '@/lib/supabase/service';
import { isUuid } from '@/lib/catalog/normalization';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import { BookDetailClient } from '@/components/BookDetailClient';

const getBookForMetadata = cache(async (id: string) => {
    if (!isUuid(id)) return { book: null, canonicalId: id };
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        return { book: null, canonicalId: id };
    }

    const service = createServiceClient();
    const { data: resolvedId } = await service.rpc('resolve_catalog_alias', {
        p_entity_type: 'edition',
        p_id: id,
    });
    const canonicalId = (resolvedId as string) || id;

    const { data } = await service
        .from('editions')
        .select('*, work:works!editions_work_id_fkey(*)')
        .eq('id', canonicalId)
        .in('confidence', ['high', 'medium'])
        .maybeSingle();

    return {
        book: data ? mapEditionRowToBook(data) : null,
        canonicalId,
    };
});

type Props = {
    params: Promise<{ id: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
    const { id } = await params;
    const { book } = await getBookForMetadata(id);

    if (!book) {
        return {
            title: 'Livro não encontrado',
        };
    }

    return {
        title: book.title,
        description: `Leia reviews e veja detalhes de ${book.title} por ${book.authors?.join(', ')} no Lido.`,
        openGraph: {
            title: book.title,
            description: book.description || undefined,
            images: book.cover_url ? [book.cover_url] : [],
        },
    };
}

export default async function BookPage({ params }: Props) {
    const { id } = await params;
    const { canonicalId } = await getBookForMetadata(id);
    if (canonicalId && canonicalId !== id) {
        redirect(`/books/${canonicalId}`);
    }
    return <BookDetailClient id={id} />;
}
