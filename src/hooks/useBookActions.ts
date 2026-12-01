'use client';

import { useState, useCallback } from 'react';
import type { Book } from '@/lib/supabase/types';
import type { CleanBookData } from '@/lib/google-books';
import type { CatalogSearchCandidate } from '@/lib/catalog/types';

export type ReadingStatus = 'want-to-read' | 'reading' | 'read' | 'dnf';

interface UseBookActionsOptions {
    userId?: string;
}

export function useBookActions({ userId }: UseBookActionsOptions = {}) {
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    /**
     * Resolve uma edição existente ou ingere candidato externo sob demanda
     * via pipeline canônica (/api/catalog/select).
     */
    const addBookToDatabase = useCallback(
        async (bookData: CleanBookData | CatalogSearchCandidate | Book): Promise<Book | null> => {
            setIsLoading(true);
            setError(null);

            try {
                const candidate = bookData as Partial<CatalogSearchCandidate> &
                    Partial<CleanBookData> &
                    Partial<Book>;

                const payload = {
                    local_edition_id:
                        candidate.local_edition_id ||
                        (candidate.id && !candidate.source ? candidate.id : null),
                    source:
                        candidate.source && candidate.source !== 'local'
                            ? candidate.source
                            : typeof candidate.google_books_id === 'string' &&
                                candidate.google_books_id.startsWith('/')
                              ? 'open_library'
                              : 'google_books',
                    external_edition_id:
                        candidate.external_edition_id ??
                        (typeof candidate.google_books_id === 'string' &&
                        !candidate.google_books_id.startsWith('/works/')
                            ? candidate.google_books_id
                            : null),
                    external_work_id:
                        candidate.external_work_id ??
                        (typeof candidate.google_books_id === 'string' &&
                        candidate.google_books_id.startsWith('/works/')
                            ? candidate.google_books_id
                            : null),
                    isbn: candidate.isbn || null,
                    isbn_13: candidate.isbn_13 || null,
                    title: candidate.title,
                    subtitle: candidate.subtitle || null,
                    authors: candidate.authors || [],
                    publisher: candidate.publisher || null,
                    published_date: candidate.published_date || null,
                    description: candidate.description || null,
                    page_count: candidate.page_count || null,
                    page_count_is_edition_specific: candidate.page_count_is_edition_specific,
                    language: candidate.language || 'pt',
                    cover_url: candidate.cover_url || null,
                    cover_thumbnail: candidate.cover_thumbnail || null,
                    cover_resolution_score: candidate.cover_resolution_score,
                    categories: candidate.categories || [],
                    raw_payload: candidate.raw_payload || null,
                };

                const response = await fetch('/api/catalog/select', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });

                const data = await response.json();
                if (!response.ok || !data.book) {
                    throw new Error(data.error || 'Falha ao salvar livro no catálogo');
                }

                return data.book as Book;
            } catch (err) {
                console.error('addBookToDatabase error:', err);
                const message = err instanceof Error ? err.message : 'Failed to add book';
                setError(message);
                return null;
            } finally {
                setIsLoading(false);
            }
        },
        []
    );

    const updateReadingStatus = useCallback(
        async (bookId: string, status: ReadingStatus): Promise<boolean> => {
            if (!userId) {
                setError('Você precisa estar logado para atualizar o status');
                return false;
            }

            setIsLoading(true);
            setError(null);

            try {
                const res = await fetch('/api/user-books', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ book_id: bookId, status }),
                });

                if (!res.ok) {
                    const data = await res.json();
                    throw new Error(data.error || 'Failed to update status');
                }

                return true;
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Failed to update status';
                setError(message);
                return false;
            } finally {
                setIsLoading(false);
            }
        },
        [userId]
    );

    const submitReview = useCallback(
        async (
            bookId: string,
            review: {
                rating: number;
                content: string;
                vibeIds: number[];
                containsSpoilers: boolean;
            }
        ): Promise<boolean> => {
            if (!userId) {
                setError('Você precisa estar logado para avaliar');
                return false;
            }

            setIsLoading(true);
            setError(null);

            try {
                const res = await fetch('/api/reviews', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        book_id: bookId,
                        rating: review.rating,
                        content: review.content || null,
                        vibes: review.vibeIds,
                        contains_spoilers: review.containsSpoilers,
                    }),
                });

                if (!res.ok) {
                    const data = await res.json();
                    throw new Error(data.error || 'Failed to submit review');
                }

                return true;
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Failed to submit review';
                setError(message);
                return false;
            } finally {
                setIsLoading(false);
            }
        },
        [userId]
    );

    const toggleBookmark = useCallback(
        async (bookId: string, isCurrentlySaved = false): Promise<boolean> => {
            if (!userId) {
                setError('Você precisa estar logado');
                return false;
            }

            setIsLoading(true);
            setError(null);

            try {
                const res = isCurrentlySaved
                    ? await fetch(`/api/user-books?book_id=${encodeURIComponent(bookId)}`, {
                          method: 'DELETE',
                      })
                    : await fetch('/api/user-books', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ book_id: bookId, status: 'want-to-read' }),
                      });

                if (!res.ok) {
                    const data = await res.json();
                    throw new Error(data.error || 'Failed to toggle bookmark');
                }

                return true;
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Failed to toggle bookmark';
                setError(message);
                return false;
            } finally {
                setIsLoading(false);
            }
        },
        [userId]
    );

    return {
        isLoading,
        error,
        addBookToDatabase,
        updateReadingStatus,
        submitReview,
        toggleBookmark,
    };
}
