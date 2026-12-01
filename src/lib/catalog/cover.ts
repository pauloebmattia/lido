/**
 * Normaliza e eleva a resolução de URLs de capas conhecidas (Google Books e Open Library).
 * Permite melhorar capas já salvas no banco sem precisar re-importar o catálogo.
 */
export function upgradeCoverUrl(url?: string | null): string | null {
    if (!url) return null;
    let upgraded = url.trim();
    if (!upgraded) return null;

    if (upgraded.startsWith('http://')) {
        upgraded = upgraded.replace(/^http:\/\//, 'https://');
    }

    // Google Books: remove efeito de dobra (&edge=curl) e força zoom=3 para alta resolução
    if (upgraded.includes('books.google.com/books/content')) {
        upgraded = upgraded.replace(/&edge=curl/gi, '');
        if (/([?&])zoom=\d+/i.test(upgraded)) {
            upgraded = upgraded.replace(/([?&])zoom=\d+/i, '$1zoom=3');
        } else {
            upgraded += (upgraded.includes('?') ? '&' : '?') + 'zoom=3';
        }
    }

    // Open Library: promove -S.jpg ou -M.jpg para -L.jpg
    if (upgraded.includes('covers.openlibrary.org/b/')) {
        upgraded = upgraded.replace(/-(S|M)\.jpg(\?.*)?$/i, '-L.jpg$2');
    }

    return upgraded;
}
