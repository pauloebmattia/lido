'use client';

import { useState, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
    ArrowLeft,
    BookOpen,
    Loader2,
    Save,
    AlertCircle,
    Search,
    CheckCircle2,
    Sparkles,
    Barcode,
} from 'lucide-react';
import Link from 'next/link';
import { NavBar } from '@/components/NavBar';
import { Button } from '@/components/ui/Button';
import { createClient } from '@/lib/supabase/client';
import type { Profile } from '@/lib/supabase/types';

type ManualStep = 'isbn' | 'details' | 'duplicates';

interface DuplicateSuggestion {
    edition_id: string;
    work_id: string;
    isbn_13: string | null;
    title: string;
    authors: string[];
    publisher: string | null;
    published_year: number | null;
    page_count: number | null;
    cover_thumbnail: string | null;
    confidence: 'high' | 'medium' | 'low' | 'pending';
    similarity_score: number;
}

export default function ManualAddPage() {
    return (
        <Suspense
            fallback={
                <div className="min-h-screen bg-paper flex items-center justify-center">
                    <Loader2 className="animate-spin" />
                </div>
            }
        >
            <ManualAddContent />
        </Suspense>
    );
}

function ManualAddContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const initialQuery = searchParams.get('q')?.trim() || '';
    const looksLikeIsbn = /^[0-9Xx\-\s]{10,17}$/.test(initialQuery) && initialQuery.replace(/[^0-9Xx]/g, '').length >= 10;

    const [isLoading, setIsLoading] = useState(true);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [user, setUser] = useState<Profile | null>(null);
    const [step, setStep] = useState<ManualStep>('isbn');

    // Step 1: ISBN primeiro
    const [isbn, setIsbn] = useState(looksLikeIsbn ? initialQuery : '');
    const [isbnNotFoundInfo, setIsbnNotFoundInfo] = useState(false);

    // Step 2: Formulário manual (apenas se ISBN não resolveu)
    const [title, setTitle] = useState(looksLikeIsbn ? '' : initialQuery);
    const [authors, setAuthors] = useState('');
    const [publisher, setPublisher] = useState('');
    const [pageCount, setPageCount] = useState('');
    const [publishedDate, setPublishedDate] = useState('');
    const [language, setLanguage] = useState('pt');
    const [coverUrl, setCoverUrl] = useState('');
    const [description, setDescription] = useState('');

    // Step 3: Sugestões "Você quis dizer...?"
    const [suggestions, setSuggestions] = useState<DuplicateSuggestion[]>([]);
    const [error, setError] = useState('');

    const [supabase] = useState(() => createClient());

    useEffect(() => {
        async function fetchUser() {
            const { data: { user: authUser } } = await supabase.auth.getUser();
            if (authUser) {
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('*')
                    .eq('id', authUser.id)
                    .single();
                setUser(profile);
            }
            setIsLoading(false);
        }
        fetchUser();
    }, [supabase]);

    const handleIsbnCheck = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) {
            setError('Você precisa estar logado para adicionar livros.');
            return;
        }
        setIsSubmitting(true);
        setError('');
        setIsbnNotFoundInfo(false);

        try {
            const res = await fetch('/api/catalog/manual', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'check_isbn', isbn }),
            });
            const data = await res.json();

            if (!res.ok) {
                setError(data.error || 'Erro ao verificar ISBN.');
                return;
            }

            if ((data.status === 'resolved_local' || data.status === 'ingested_from_isbn') && data.book?.id) {
                router.push(`/books/add?edition_id=${encodeURIComponent(data.book.id)}`);
                return;
            }

            setIsbnNotFoundInfo(true);
            setStep('details');
        } catch {
            setError('Erro ao consultar fontes externas pelo ISBN.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleDetailsCheck = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) {
            setError('Você precisa estar logado para adicionar livros.');
            return;
        }

        setIsSubmitting(true);
        setError('');

        try {
            const res = await fetch('/api/catalog/manual', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'check_duplicates',
                    isbn: isbn || null,
                    title,
                    authors,
                }),
            });
            const data = await res.json();

            if (!res.ok) {
                setError(data.error || 'Verifique título e autor.');
                return;
            }

            if (data.status === 'resolved_local' || data.status === 'ingested_from_isbn') {
                router.push(`/books/add?edition_id=${encodeURIComponent(data.book.id)}`);
                return;
            }

            if (data.status === 'duplicates_found' && data.suggestions?.length > 0) {
                setSuggestions(data.suggestions);
                setStep('duplicates');
                return;
            }

            // Sem duplicatas -> cria direto como `pending`
            await createPendingBook();
        } catch {
            setError('Erro ao checar duplicidades no catálogo.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleConfirmExisting = async (editionId: string) => {
        setIsSubmitting(true);
        setError('');
        try {
            const res = await fetch('/api/catalog/manual', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'confirm_existing', edition_id: editionId }),
            });
            const data = await res.json();
            if (!res.ok || !data.book?.id) {
                setError(data.error || 'Erro ao selecionar edição existente.');
                return;
            }
            router.push(`/books/add?edition_id=${encodeURIComponent(data.book.id)}`);
        } catch {
            setError('Erro ao reutilizar edição.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const createPendingBook = async () => {
        setIsSubmitting(true);
        setError('');

        try {
            const res = await fetch('/api/catalog/manual', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'create_pending',
                    confirmNotDuplicate: true,
                    isbn: isbn || null,
                    title,
                    authors,
                    publisher,
                    page_count: pageCount,
                    published_date: publishedDate,
                    language,
                    cover_url: coverUrl,
                    description,
                }),
            });

            const data = await res.json();
            if (!res.ok || !data.book?.id) {
                throw new Error(data.error || 'Erro ao cadastrar livro.');
            }

            router.push(`/books/add?edition_id=${encodeURIComponent(data.book.id)}`);
        } catch (err: any) {
            console.error(err);
            setError(err.message || 'Erro ao adicionar livro.');
        } finally {
            setIsSubmitting(false);
        }
    };

    if (isLoading) {
        return (
            <div className="min-h-screen bg-paper flex items-center justify-center">
                <Loader2 className="animate-spin" />
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-paper">
            <NavBar user={user} />

            <main className="pt-24 pb-16">
                <div className="max-w-2xl mx-auto px-4">
                    <Link href="/books" className="inline-flex items-center text-fade hover:text-ink mb-6">
                        <ArrowLeft size={18} className="mr-2" />
                        Voltar para o catálogo
                    </Link>

                    <div className="bg-white rounded-2xl shadow-sm p-8 border border-stone-100">
                        <div className="flex items-center gap-3 mb-6">
                            <div className="p-3 bg-accent/10 rounded-xl text-accent">
                                <BookOpen size={24} />
                            </div>
                            <div>
                                <h1 className="text-2xl font-serif font-bold text-ink">
                                    Adicionar Livro ao Catálogo
                                </h1>
                                <p className="text-fade text-sm">
                                    Primeiro verificamos por ISBN e títulos parecidos para evitar duplicatas.
                                </p>
                            </div>
                        </div>

                        {error && (
                            <div className="mb-6 bg-red-50 text-red-600 p-4 rounded-xl flex items-center gap-3 text-sm">
                                <AlertCircle size={18} />
                                {error}
                            </div>
                        )}

                        {/* ETAPA 1: PEDIR ISBN PRIMEIRO */}
                        {step === 'isbn' && (
                            <form onSubmit={handleIsbnCheck} className="space-y-5">
                                <div className="p-4 bg-stone-50 rounded-xl border border-stone-200 text-sm text-stone-700 flex gap-3">
                                    <Barcode size={20} className="text-accent flex-shrink-0 mt-0.5" />
                                    <div>
                                        <strong>Tem o ISBN?</strong> Em segundos localizamos sua edição exata
                                        (número de páginas, editora e capa) nas bases oficiais. No Brasil, o ISBN
                                        geralmente começa com <code className="font-mono">978-85</code> ou{' '}
                                        <code className="font-mono">978-65</code>.
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-ink mb-1">
                                        ISBN-10 ou ISBN-13
                                    </label>
                                    <input
                                        value={isbn}
                                        onChange={(e) => setIsbn(e.target.value)}
                                        className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none font-mono"
                                        placeholder="Ex: 978-85-359-0277-8"
                                        required
                                    />
                                </div>

                                <div className="flex flex-col sm:flex-row gap-3 justify-between pt-2">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setError('');
                                            setStep('details');
                                        }}
                                        className="text-sm text-fade hover:text-ink underline text-left"
                                    >
                                        Não tenho o ISBN / Livro sem ISBN
                                    </button>
                                    <Button type="submit" isLoading={isSubmitting}>
                                        <Search size={16} className="mr-2" />
                                        Buscar pelo ISBN
                                    </Button>
                                </div>
                            </form>
                        )}

                        {/* ETAPA 2: DETALHES + CHECAGEM FUZZY */}
                        {step === 'details' && (
                            <form onSubmit={handleDetailsCheck} className="space-y-5">
                                {isbnNotFoundInfo && (
                                    <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-800">
                                        Não encontramos automaticamente o ISBN <strong className="font-mono">{isbn}</strong>.
                                        Preencha os dados abaixo para checar parecidos no catálogo.
                                    </div>
                                )}

                                <div>
                                    <label className="block text-sm font-medium text-ink mb-1">Título *</label>
                                    <input
                                        value={title}
                                        onChange={(e) => setTitle(e.target.value)}
                                        className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none"
                                        placeholder="Ex: Dom Casmurro"
                                        required
                                    />
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-ink mb-1">
                                        Autor(es) * (separados por vírgula)
                                    </label>
                                    <input
                                        value={authors}
                                        onChange={(e) => setAuthors(e.target.value)}
                                        className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none"
                                        placeholder="Ex: Machado de Assis"
                                        required
                                    />
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                                    <div>
                                        <label className="block text-sm font-medium text-ink mb-1">Editora</label>
                                        <input
                                            value={publisher}
                                            onChange={(e) => setPublisher(e.target.value)}
                                            className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none"
                                            placeholder="Ex: Companhia das Letras"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-sm font-medium text-ink mb-1">Páginas</label>
                                        <input
                                            type="number"
                                            min={1}
                                            value={pageCount}
                                            onChange={(e) => setPageCount(e.target.value)}
                                            className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none"
                                            placeholder="Ex: 256"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-sm font-medium text-ink mb-1">Ano / Data</label>
                                        <input
                                            value={publishedDate}
                                            onChange={(e) => setPublishedDate(e.target.value)}
                                            className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none"
                                            placeholder="Ex: 1899"
                                        />
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-sm font-medium text-ink mb-1">Idioma</label>
                                        <select
                                            value={language}
                                            onChange={(e) => setLanguage(e.target.value)}
                                            className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none bg-white"
                                        >
                                            <option value="pt">Português (pt)</option>
                                            <option value="en">Inglês (en)</option>
                                            <option value="es">Espanhol (es)</option>
                                            <option value="fr">Francês (fr)</option>
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-sm font-medium text-ink mb-1">URL da Capa (Opcional)</label>
                                        <input
                                            value={coverUrl}
                                            onChange={(e) => setCoverUrl(e.target.value)}
                                            className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none font-mono text-xs"
                                            placeholder="https://..."
                                        />
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-sm font-medium text-ink mb-1">Sinopse</label>
                                    <textarea
                                        value={description}
                                        onChange={(e) => setDescription(e.target.value)}
                                        className="w-full px-4 py-3 rounded-xl border border-stone-200 focus:border-accent focus:outline-none h-28 resize-none"
                                        placeholder="Breve descrição do livro..."
                                    />
                                </div>

                                <div className="pt-2 flex justify-between">
                                    <Button type="button" variant="ghost" onClick={() => setStep('isbn')}>
                                        Voltar ao ISBN
                                    </Button>
                                    <Button type="submit" isLoading={isSubmitting}>
                                        <Search size={16} className="mr-2" />
                                        Verificar e Continuar
                                    </Button>
                                </div>
                            </form>
                        )}

                        {/* ETAPA 3: "VOCÊ QUIS DIZER...?" */}
                        {step === 'duplicates' && (
                            <div className="space-y-5">
                                <div className="p-4 bg-sky-50 border border-sky-200 rounded-xl text-sm text-sky-900 flex gap-3">
                                    <Sparkles size={20} className="text-sky-600 flex-shrink-0 mt-0.5" />
                                    <div>
                                        <strong>Você quis dizer um destes livros?</strong> Encontramos edições parecidas
                                        já cadastradas no Lido. Reutilizá-las mantém todas as avaliações e leitores
                                        juntos.
                                    </div>
                                </div>

                                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl overflow-hidden">
                                    {suggestions.map((sug) => (
                                        <div
                                            key={sug.edition_id}
                                            className="p-4 flex items-center justify-between gap-4 hover:bg-stone-50"
                                        >
                                            <div className="flex items-center gap-3 min-w-0">
                                                {sug.cover_thumbnail ? (
                                                    <img
                                                        src={sug.cover_thumbnail}
                                                        alt={sug.title}
                                                        className="w-10 h-14 object-cover rounded shadow-sm flex-shrink-0"
                                                    />
                                                ) : (
                                                    <div className="w-10 h-14 bg-stone-100 rounded flex items-center justify-center text-[10px] text-fade flex-shrink-0">
                                                        Livro
                                                    </div>
                                                )}
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-2">
                                                        <p className="font-medium text-ink truncate">{sug.title}</p>
                                                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-stone-100 text-stone-600">
                                                            {sug.confidence === 'pending' ? 'Pendente' : 'No catálogo'}
                                                        </span>
                                                    </div>
                                                    <p className="text-xs text-fade truncate">
                                                        {sug.authors?.join(', ')}
                                                    </p>
                                                    <p className="text-xs text-stone-400">
                                                        {[
                                                            sug.publisher,
                                                            sug.published_year,
                                                            sug.page_count ? `${sug.page_count} págs.` : null,
                                                            sug.isbn_13 ? `ISBN ${sug.isbn_13}` : null,
                                                        ]
                                                            .filter(Boolean)
                                                            .join(' • ')}
                                                    </p>
                                                </div>
                                            </div>

                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                onClick={() => handleConfirmExisting(sug.edition_id)}
                                                disabled={isSubmitting}
                                            >
                                                <CheckCircle2 size={14} className="mr-1" />
                                                Usar este
                                            </Button>
                                        </div>
                                    ))}
                                </div>

                                <div className="flex flex-col sm:flex-row justify-between gap-3 pt-2">
                                    <Button type="button" variant="ghost" onClick={() => setStep('details')}>
                                        Editar dados
                                    </Button>
                                    <Button onClick={createPendingBook} isLoading={isSubmitting}>
                                        <Save size={16} className="mr-2" />
                                        Nenhum desses — cadastrar como pendente
                                    </Button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </main>
        </div>
    );
}
