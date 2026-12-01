'use client';

import { useState, useEffect } from 'react';
import { Star, BookOpen, Users, Calendar, Bookmark, PenLine, Trash2, Edit3, ShieldCheck, Layers } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { NavBar } from '@/components/NavBar';
import { FriendsActivity } from '@/components/FriendsActivity';
import { VibeBadge, DEFAULT_VIBES } from '@/components/VibeBadge';
import { Button } from '@/components/ui/Button';
import { AddToListModal, ReadingStatus } from '@/components/AddToListModal';
import { ReviewForm } from '@/components/ReviewForm';
import { EditBookModal } from '@/components/EditBookModal';
import { ReviewCard } from '@/components/ReviewCard';
import { createClient } from '@/lib/supabase/client';
import { translateCategory } from '@/lib/utils';
import type { Book, Profile, Vibe } from '@/lib/supabase/types';

// Types for reviews with relations
interface ReviewWithUser {
    id: string;
    user_id: string;
    rating: number;
    content: string | null;
    created_at: string;
    likes_count: number;
    comments_count: number;
    user: {
        id: string;
        username: string;
        display_name: string | null;
        avatar_url: string | null;
    };
    vibes: Vibe[];
}

function RatingStars({ rating, size = 16 }: { rating: number; size?: number }) {
    return (
        <div className="flex items-center gap-0.5">
            {[1, 2, 3, 4, 5].map((star) => (
                <Star
                    key={star}
                    size={size}
                    className={
                        star <= rating
                            ? 'text-yellow-500 fill-yellow-500'
                            : 'text-stone-200'
                    }
                />
            ))}
        </div>
    );
}

export function BookDetailClient({ id }: { id: string }) {
    const [book, setBook] = useState<Book | null>(null);
    const [siblingEditions, setSiblingEditions] = useState<Array<{
        id: string;
        title: string;
        publisher: string | null;
        published_year: number | null;
        page_count: number | null;
        isbn_13: string | null;
        language: string;
    }>>([]);
    const [reviews, setReviews] = useState<ReviewWithUser[]>([]);
    const [user, setUser] = useState<Profile | null>(null);
    const [loading, setLoading] = useState(true);
    const [supabase] = useState(() => createClient());

    // Social features state
    const [showAddToList, setShowAddToList] = useState(false);
    const [showReviewForm, setShowReviewForm] = useState(false);
    const [currentStatus, setCurrentStatus] = useState<ReadingStatus | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [editingReview, setEditingReview] = useState<ReviewWithUser | null>(null);
    const [availableVibes, setAvailableVibes] = useState<Vibe[]>(DEFAULT_VIBES);
    const [isEditModalOpen, setIsEditModalOpen] = useState(false);
    const router = useRouter();

    useEffect(() => {
        async function loadData() {
            setLoading(true);

            // 1. Fetch User (for NavBar)
            const { data: { user: authUser } } = await supabase.auth.getUser();
            if (authUser) {
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('*')
                    .eq('id', authUser.id)
                    .single();
                setUser(profile);

                // Check if user has this book in their list
                const { data: userBook } = await supabase
                    .from('user_books')
                    .select('status')
                    .eq('user_id', authUser.id)
                    .eq('book_id', id)
                    .single();

                if (userBook) {
                    // Map DB status to component status
                    const statusMap: Record<string, ReadingStatus> = {
                        'want_to_read': 'want-to-read',
                        'reading': 'reading',
                        'read': 'read',
                        'dnf': 'dnf'
                    };
                    setCurrentStatus(statusMap[userBook.status] || null);
                }

                // --- FRIEND ACTIVITY LOGIC (por Obra/Edição via API) ---
                try {
                    const friendsRes = await fetch(`/api/books/${id}/friends`);
                    if (friendsRes.ok) {
                        const friendsJson = await friendsRes.json();
                        const interactors = (friendsJson.friends || [])
                            .map((fb: any) => fb.user)
                            .filter(Boolean);
                        if (interactors.length > 0) {
                            setFriendActivity({
                                interactors,
                                count: interactors.length,
                                sampleStatus: friendsJson.friends[0].status,
                            });
                        }
                    }
                } catch {
                    // silencia erro não-crítico
                }
            }

            // 2. Fetch Canonical Book (Edition + Work + Sibling Editions + Alias resolution)
            let fetchedBook: Book | null = null;
            try {
                const bookRes = await fetch(`/api/books/${encodeURIComponent(id)}`);
                if (bookRes.ok) {
                    const data = await bookRes.json();
                    if (data.redirectTo && data.redirectTo !== id) {
                        router.replace(`/books/${data.redirectTo}`);
                        return;
                    }
                    fetchedBook = data.book || null;
                    setSiblingEditions(data.siblingEditions || []);
                }
            } catch (err) {
                console.error('Error fetching canonical book:', err);
            }

            if (fetchedBook) {
                setBook(fetchedBook);

                // 3. Fetch Reviews (por Obra para reunir avaliações de todas as edições)
                const reviewsQuery = supabase
                    .from('reviews')
                    .select(`
                        id, user_id, rating, content, created_at, likes_count, comments_count,
                        user:profiles!user_id(id, username, display_name, avatar_url),
                        vibes:vibes(*)
                    `)
                    .order('created_at', { ascending: false });

                const { data: reviewsData } = fetchedBook.work_id
                    ? await reviewsQuery.eq('work_id', fetchedBook.work_id)
                    : await reviewsQuery.eq('book_id', id);

                setReviews((reviewsData as any) || []);
            }

            // 4. Fetch Vibes
            const { data: vibesData } = await supabase
                .from('vibes')
                .select('*')
                .order('name');

            if (vibesData && vibesData.length > 0) {
                // Merge DB vibes with DEFAULT_VIBES to ensure new code-added vibes appear
                const dbIds = new Set(vibesData.map(v => v.id));
                const missingDefaults = DEFAULT_VIBES.filter(v => !dbIds.has(v.id));
                const allVibes = [...vibesData, ...missingDefaults].sort((a, b) => a.name.localeCompare(b.name));
                setAvailableVibes(allVibes);
            }

            setLoading(false);
        }

        loadData();
    }, [id, supabase]);

    // Friend Activity State
    const [friendActivity, setFriendActivity] = useState<{
        interactors: Profile[],
        count: number,
        sampleStatus: string
    } | null>(null);

    // Handle adding book to list
    const handleAddToList = async (status: ReadingStatus | null) => {
        if (!book) return;

        try {
            if (status === null) {
                // Remove from list
                const response = await fetch(`/api/user-books?book_id=${book.id}`, {
                    method: 'DELETE',
                });

                if (response.ok) {
                    setCurrentStatus(null);
                } else {
                    const data = await response.json();
                    console.error('Error removing from list:', data.error);
                }
            } else {
                // Add/Update list
                const response = await fetch('/api/user-books', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ book_id: book.id, status }),
                });

                if (response.ok) {
                    setCurrentStatus(status);
                } else {
                    const data = await response.json();
                    console.error('Error:', data.error);
                }
            }
        } catch (error) {
            console.error('Error updating status:', error);
        }
    };

    // Handle submitting review
    const handleSubmitReview = async (review: { rating: number; content: string; vibes: number[]; containsSpoilers: boolean }) => {
        if (!book) return;

        setIsSubmitting(true);
        try {
            const response = await fetch('/api/reviews', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    book_id: book.id,
                    rating: review.rating,
                    content: review.content,
                    vibes: review.vibes,
                    contains_spoilers: review.containsSpoilers,
                }),
            });

            if (response.ok) {
                setShowReviewForm(false);
                // Refresh reviews (por Obra)
                const q = supabase
                    .from('reviews')
                    .select(`
                        id, user_id, rating, content, created_at, likes_count, comments_count,
                        user:profiles!user_id(id, username, display_name, avatar_url)
                    `)
                    .order('created_at', { ascending: false });
                const { data: reviewsData } = book.work_id
                    ? await q.eq('work_id', book.work_id)
                    : await q.eq('book_id', book.id);
                setReviews((reviewsData as any) || []);

                // Also update book's current status to read
                setCurrentStatus('read');
                // Clear editing state if any
                setEditingReview(null);
            } else {
                const data = await response.json();
                throw new Error(data.error);
            }
        } catch (error) {
            console.error('Error submitting review:', error);
            throw error;
        } finally {
            setIsSubmitting(false);
        }
    };

    // Handle deleting review
    const handleDeleteReview = async (reviewId: string) => {
        if (!confirm('Tem certeza que deseja excluir este review?')) return;

        try {
            const response = await fetch(`/api/reviews?review_id=${reviewId}`, {
                method: 'DELETE',
            });

            if (response.ok) {
                // Remove from local state
                setReviews(prev => prev.filter(r => r.id !== reviewId));
            } else {
                const data = await response.json();
                console.error('Error deleting review:', data.error);
            }
        } catch (error) {
            console.error('Error deleting review:', error);
        }
    };

    if (loading) {
        return (
            <div className="min-h-screen bg-paper">
                <NavBar user={user} />
                <div className="pt-32 flex justify-center">
                    <div className="animate-pulse text-fade">Carregando livro...</div>
                </div>
            </div>
        );
    }

    if (!book) {
        return (
            <div className="min-h-screen bg-paper">
                <NavBar user={user} />
                <div className="pt-32 text-center">
                    <h1 className="text-2xl font-bold text-ink">Livro não encontrado</h1>
                    <Link href="/books" className="text-accent hover:underline mt-4 inline-block">
                        Voltar para a biblioteca
                    </Link>
                </div>
            </div>
        );
    }

    // Aggregate specific vibes from reviews (Dynamic, ignoring DEFAULT_VIBES ids)
    const vibeMap = new Map<number, Vibe & { count: number }>();

    reviews.forEach(review => {
        if (review.vibes) {
            review.vibes.forEach(vibe => {
                const existing = vibeMap.get(vibe.id) || { ...vibe, count: 0 };
                existing.count++;
                vibeMap.set(vibe.id, existing);
            });
        }
    });

    const topVibes = Array.from(vibeMap.values()).sort((a, b) => b.count - a.count);

    return (
        <div className="min-h-screen bg-paper">
            <NavBar user={user} />

            <main className="pt-20 pb-16 animate-fade-in">
                {/* Book Hero */}
                <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
                    {/* ... (Hero content omitted, unchanged) */}


                    <div className="flex flex-col lg:flex-row gap-8 lg:gap-12">
                        {/* Cover Image */}
                        <div className="flex-shrink-0 mx-auto lg:mx-0 relative group">
                            {book.cover_url ? (
                                <img
                                    src={book.cover_url}
                                    alt={book.title}
                                    className="w-64 h-auto rounded-2xl object-cover shadow-xl"
                                />
                            ) : (
                                <div className="w-64 h-96 rounded-2xl bg-stone-200 flex items-center justify-center text-fade">
                                    Sem capa
                                </div>
                            )}

                            {/* Author/Admin Edit Cover */}
                            {user && (user.role === 'admin' || user.id === book.added_by) && (
                                <button
                                    className="absolute top-2 right-2 bg-black/70 text-white p-2 rounded-full opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black"
                                    onClick={async () => {
                                        const newUrl = prompt('URL da nova capa (Alta Resolução):', book.cover_url || '');
                                        if (newUrl && newUrl !== book.cover_url) {
                                            const res = await fetch(`/api/books/${book.id}`, {
                                                method: 'PATCH',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ cover_url: newUrl, cover_thumbnail: newUrl }),
                                            });

                                            if (res.ok) {
                                                setBook({ ...book, cover_url: newUrl, cover_thumbnail: newUrl });
                                                alert('Capa atualizada!');
                                                router.refresh();
                                            } else {
                                                alert('Erro ao atualizar capa.');
                                            }
                                        }
                                    }}
                                    title="Trocar capa"
                                >
                                    <PenLine size={16} />
                                </button>
                            )}

                            {/* Author/Admin Controls */}
                            {user && (user.role === 'admin' || user.id === book.added_by) && (
                                <div className="absolute bottom-2 right-2 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                                    <button
                                        className="bg-stone-900/90 text-white p-2 rounded-full hover:scale-110 transition-transform shadow-lg backdrop-blur-sm"
                                        onClick={() => setIsEditModalOpen(true)}
                                        title="Editar Informações"
                                    >
                                        <Edit3 size={16} />
                                    </button>
                                    <button
                                        className="bg-red-600/90 text-white p-2 rounded-full hover:scale-110 transition-transform shadow-lg backdrop-blur-sm"
                                        onClick={async () => {
                                            if (confirm('Tem certeza que deseja EXCLUIR esta edição? Esta ação não pode ser desfeita.')) {
                                                const res = await fetch(`/api/books/${book.id}`, { method: 'DELETE' });
                                                if (!res.ok) {
                                                    const err = await res.json().catch(() => ({}));
                                                    alert('Erro ao excluir: ' + (err.error || 'Erro desconhecido'));
                                                } else {
                                                    alert('Livro excluído com sucesso!');
                                                    router.push('/books');
                                                    router.refresh();
                                                }
                                            }
                                        }}
                                        title="Excluir Livro"
                                    >
                                        <Trash2 size={16} />
                                    </button>
                                </div>
                            )}
                        </div>

                        <EditBookModal
                            book={book}
                            isOpen={isEditModalOpen}
                            onClose={() => setIsEditModalOpen(false)}
                            onUpdate={(updated) => setBook(updated)}
                        />

                        {/* Book Info */}
                        <div className="flex-1 text-center lg:text-left">
                            <div className="flex flex-wrap justify-center lg:justify-start gap-2 mb-4">
                                {book.categories && book.categories.map((category) => (
                                    <span key={category} className="text-xs text-fade uppercase tracking-wider font-semibold">
                                        {translateCategory(category)}
                                    </span>
                                ))}
                            </div>

                            <h1 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-bold text-ink leading-tight">
                                {book.title}
                            </h1>
                            {book.subtitle && (
                                <p className="mt-2 text-lg text-fade font-serif italic">{book.subtitle}</p>
                            )}

                            <p className="mt-4 text-xl">
                                por <span className="text-accent font-medium">{book.authors ? book.authors.join(', ') : 'Autor desconhecido'}</span>
                            </p>

                            <div className="mt-6 flex flex-wrap justify-center lg:justify-start items-center gap-6">
                                <div className="flex items-center gap-2">
                                    <RatingStars rating={book.avg_rating || 0} size={20} />
                                    <span className="text-2xl font-serif font-bold text-ink">
                                        {(book.avg_rating || 0).toFixed(1)}
                                    </span>
                                </div>
                                <div className="flex items-center gap-1 text-fade">
                                    <Users size={18} />
                                    <span>{book.ratings_count || 0} avaliações</span>
                                </div>
                                {(book.readers_count ?? 0) > 0 && (
                                    <div className="flex items-center gap-1 text-fade">
                                        <BookOpen size={18} />
                                        <span>{book.readers_count} {book.readers_count === 1 ? 'leitor leu' : 'leitores leram'} a obra</span>
                                    </div>
                                )}
                                {book.page_count && (
                                    <div className="flex items-center gap-1 text-fade">
                                        <BookOpen size={18} />
                                        <span>{book.page_count} páginas (esta edição)</span>
                                    </div>
                                )}
                            </div>

                            {/* Badge de confiabilidade do catálogo */}
                            <div className="mt-4 flex flex-wrap justify-center lg:justify-start gap-2">
                                <span
                                    className={`inline-flex items-center gap-1.5 text-xs px-3 py-1 rounded-full border ${
                                        book.confidence === 'high'
                                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                            : book.confidence === 'pending'
                                              ? 'bg-amber-50 text-amber-700 border-amber-200'
                                              : 'bg-stone-100 text-stone-700 border-stone-200'
                                    }`}
                                >
                                    <ShieldCheck size={13} />
                                    {book.confidence === 'high'
                                        ? 'Verificado por múltiplas fontes'
                                        : book.confidence === 'pending'
                                          ? 'Cadastro pendente de confirmação'
                                          : 'Catálogo verificado'}
                                </span>
                            </div>

                            <div className="mt-6 flex flex-wrap justify-center lg:justify-start gap-2">
                                {topVibes.map((vibe) => (
                                    <VibeBadge key={vibe.id} vibe={vibe} size="md" count={vibe.count} />
                                ))}
                            </div>

                            <div className="mt-8 flex flex-wrap justify-center lg:justify-start gap-4">
                                {user ? (
                                    <>
                                        <Button
                                            size="lg"
                                            className="btn-shimmer"
                                            onClick={() => setShowReviewForm(true)}
                                        >
                                            <PenLine size={18} className="mr-2" />
                                            Avaliar
                                        </Button>
                                        <Button
                                            variant={currentStatus ? 'secondary' : 'ghost'}
                                            size="lg"
                                            onClick={() => setShowAddToList(true)}
                                        >
                                            <Bookmark size={18} className="mr-2" fill={currentStatus ? 'currentColor' : 'none'} />
                                            {currentStatus === 'reading' ? 'Lendo' :
                                                currentStatus === 'read' ? 'Lido' :
                                                    currentStatus === 'want-to-read' ? 'Quero Ler' :
                                                        currentStatus === 'dnf' ? 'Abandonei' : 'Adicionar'}
                                        </Button>
                                    </>
                                ) : (
                                    <Link href="/login">
                                        <Button size="lg" className="btn-shimmer">
                                            Entre para avaliar
                                        </Button>
                                    </Link>
                                )}
                            </div>

                            <div className="mt-8 pt-6 border-t border-stone-200 flex flex-wrap justify-center lg:justify-start gap-6 text-sm text-fade">
                                {book.publisher && (
                                    <div>
                                        <span className="font-medium text-ink">Editora:</span> {book.publisher}
                                    </div>
                                )}
                                {book.published_date && (
                                    <div className="flex items-center gap-2">
                                        <Calendar size={16} />
                                        <span>{new Date(book.published_date).getFullYear()}</span>
                                    </div>
                                )}
                                {(book.isbn_13 || book.isbn) && (
                                    <div>
                                        <span className="font-medium text-ink">ISBN:</span> {book.isbn_13 || book.isbn}
                                    </div>
                                )}
                            </div>

                            {siblingEditions.length > 1 && (
                                <div className="mt-6 pt-4 border-t border-stone-100">
                                    <p className="text-xs font-medium uppercase tracking-wider text-fade mb-2 flex items-center justify-center lg:justify-start gap-1.5">
                                        <Layers size={14} />
                                        Outras edições desta obra ({siblingEditions.length})
                                    </p>
                                    <div className="flex flex-wrap justify-center lg:justify-start gap-2">
                                        {siblingEditions.map((ed) => (
                                            <Link
                                                key={ed.id}
                                                href={`/books/${ed.id}`}
                                                className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                                                    ed.id === book.id
                                                        ? 'border-accent bg-accent/10 text-accent font-medium'
                                                        : 'border-stone-200 text-fade hover:border-stone-300 hover:text-ink'
                                                }`}
                                            >
                                                {[
                                                    ed.publisher || 'Edição',
                                                    ed.published_year,
                                                    ed.page_count ? `${ed.page_count}p` : null,
                                                ]
                                                    .filter(Boolean)
                                                    .join(' • ')}
                                            </Link>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </section>

                {/* Friend Activity Banner */}
                {friendActivity && friendActivity.count > 0 && (
                    <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mb-8">
                        <div className="flex items-center gap-3 p-4 bg-stone-50 rounded-xl border border-stone-200 text-sm animate-fade-in shadow-sm">
                            <div className="flex -space-x-2">
                                {friendActivity.interactors.slice(0, 3).map((u, i) => (
                                    <div key={i} className="w-8 h-8 rounded-full border-2 border-white bg-stone-200 overflow-hidden relative">
                                        {u.avatar_url ? (
                                            <img src={u.avatar_url} alt="" className="w-full h-full object-cover" />
                                        ) : (
                                            <div className="w-full h-full flex items-center justify-center bg-accent text-white font-bold text-xs">
                                                {(u.display_name || u.username || '?')[0].toUpperCase()}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                            <div className="text-ink">
                                {friendActivity.count === 1 ? (
                                    <span>
                                        <strong>{friendActivity.interactors[0].display_name || friendActivity.interactors[0].username}</strong> leu/interagiu com este livro.
                                    </span>
                                ) : friendActivity.count === 2 ? (
                                    <span>
                                        <strong>{friendActivity.interactors[0].display_name || friendActivity.interactors[0].username}</strong> e <strong>{friendActivity.interactors[1].display_name || friendActivity.interactors[1].username}</strong> leram este livro.
                                    </span>
                                ) : friendActivity.count === 3 ? (
                                    <span>
                                        <strong>{friendActivity.interactors[0].display_name || friendActivity.interactors[0].username}</strong>, <strong>{friendActivity.interactors[1].display_name || friendActivity.interactors[1].username}</strong> e <strong>{friendActivity.interactors[2].display_name || friendActivity.interactors[2].username}</strong> leram este livro.
                                    </span>
                                ) : (
                                    <span>
                                        <strong>{friendActivity.interactors[0].display_name || friendActivity.interactors[0].username}</strong> e outros <strong>{friendActivity.count - 1} amigos</strong> leram este livro.
                                    </span>
                                )}
                            </div>
                        </div>
                    </section>
                )}

                {/* Description */}
                <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
                    <h2 className="font-serif text-2xl font-semibold text-ink mb-4">Sinopse</h2>
                    <div
                        className="text-fade leading-relaxed prose prose-stone max-w-none"
                        dangerouslySetInnerHTML={{ __html: book.description || 'Sem descrição disponível.' }}
                    />
                </section>

                {/* Friends Activity */}
                <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                    <FriendsActivity bookId={id} />
                </section>

                {/* Reviews */}
                <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
                    <div className="flex items-center justify-between mb-6">
                        <h2 className="font-serif text-2xl font-semibold text-ink">
                            Avaliações ({reviews.length})
                        </h2>
                        {user && (
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => setShowReviewForm(true)}
                            >
                                Escrever Review
                            </Button>
                        )}
                    </div>

                    {reviews.length > 0 ? (
                        <div className="space-y-6 stagger-children">
                            {reviews.map((review) => (
                                <ReviewCard
                                    key={review.id}
                                    review={review}
                                    currentUserId={user?.id}
                                    onEdit={() => {
                                        setEditingReview(review);
                                        setShowReviewForm(true);
                                    }}
                                    onDelete={() => handleDeleteReview(review.id)}
                                />
                            ))}
                        </div>
                    ) : (
                        <div className="card p-8 text-center text-fade italic">
                            Nenhuma avaliação ainda. Seja o primeiro a avaliar!
                        </div>
                    )}
                </section>
            </main>

            {/* Modals */}
            {
                book && (
                    <>
                        <AddToListModal
                            isOpen={showAddToList}
                            onClose={() => setShowAddToList(false)}
                            book={book}
                            currentStatus={currentStatus}
                            onSave={handleAddToList}
                        />

                        {showReviewForm && (
                            <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                                <div
                                    className="absolute inset-0 bg-black/50 backdrop-blur-sm"
                                    onClick={() => {
                                        setShowReviewForm(false);
                                        setEditingReview(null);
                                    }}
                                />
                                <div className="relative w-full max-w-lg bg-paper rounded-2xl shadow-2xl overflow-hidden max-h-[90vh] overflow-y-auto">
                                    <div className="flex items-center justify-between p-5 border-b border-stone-200">
                                        <h2 className="font-serif text-xl font-semibold text-ink">
                                            {editingReview ? 'Editar Review' : 'Escrever Review'}
                                        </h2>
                                        <button
                                            onClick={() => {
                                                setShowReviewForm(false);
                                                setEditingReview(null);
                                            }}
                                            className="p-2 text-fade hover:text-ink transition-colors"
                                        >
                                            ✕
                                        </button>
                                    </div>
                                    <div className="p-5">
                                        <ReviewForm
                                            key={editingReview?.id || 'new'}
                                            bookId={book.id}
                                            bookTitle={book.title}
                                            onSubmit={handleSubmitReview}
                                            isLoading={isSubmitting}
                                            isEditing={!!editingReview}
                                            initialRating={editingReview?.rating || 0}
                                            initialContent={editingReview?.content || ''}
                                            initialVibes={editingReview?.vibes?.map(v => v.id) || []}
                                            availableVibes={availableVibes}
                                        />
                                    </div>
                                </div>
                            </div>
                        )}
                    </>
                )}
        </div>
    );
}
