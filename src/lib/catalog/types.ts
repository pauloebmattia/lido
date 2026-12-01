export type CatalogConfidence = 'high' | 'medium' | 'low' | 'pending';

export type CatalogSource =
    | 'google_books'
    | 'open_library'
    | 'hardcover'
    | 'wikidata'
    | 'user_manual'
    | 'indie_upload';

export type CatalogEntityType = 'work' | 'edition';

export interface FieldProvenanceEntry {
    source: CatalogSource;
    votes?: CatalogSource[];
    isbn_confirmed?: boolean;
    edition_specific?: boolean;
    resolution_score?: number;
    updated_at?: string;
}

export interface WorkRecord {
    id: string;
    canonical_title: string;
    authors: string[];
    primary_author: string;
    normalized_title?: string;
    normalized_primary_author?: string;
    description: string | null;
    categories: string[];
    original_language: string;
    first_publish_year: number | null;
    default_edition_id: string | null;
    confidence: CatalogConfidence;
    verified_by: CatalogSource[];
    source_count: number;
    field_provenance: Record<string, FieldProvenanceEntry>;
    readers_count: number;
    currently_reading_count: number;
    want_to_read_count: number;
    avg_rating: number;
    ratings_count: number;
    reviews_count: number;
    created_by: string | null;
    created_at: string;
    updated_at: string;
}

export interface EditionRecord {
    id: string;
    work_id: string;
    isbn_13: string | null;
    isbn_10: string | null;
    title: string;
    subtitle: string | null;
    authors: string[];
    primary_author: string;
    publisher: string | null;
    published_date: string | null;
    published_year: number | null;
    page_count: number | null;
    language: string;
    format: string | null;
    cover_url: string | null;
    cover_thumbnail: string | null;
    cover_resolution_score: number;
    categories: string[];
    description: string | null;
    confidence: CatalogConfidence;
    verified_by: CatalogSource[];
    source_count: number;
    manual_confirmations_count: number;
    field_provenance: Record<string, FieldProvenanceEntry>;
    is_indie: boolean;
    created_by: string | null;
    created_at: string;
    updated_at: string;
    work?: WorkRecord | null;
}

export interface CatalogCandidateInput {
    source: CatalogSource;
    externalEditionId?: string | null;
    externalWorkId?: string | null;
    rawPayload?: Record<string, unknown> | null;
    isbnRaw?: string | string[] | null;
    title: string;
    subtitle?: string | null;
    authors: string[];
    publisher?: string | null;
    publishedDate?: string | null;
    pageCount?: number | null;
    pageCountIsEditionSpecific?: boolean;
    language?: string | null;
    format?: string | null;
    coverUrl?: string | null;
    coverThumbnail?: string | null;
    coverResolutionScore?: number;
    categories?: string[];
    description?: string | null;
    isIndie?: boolean;
    actorUserId?: string | null;
}

export interface CatalogSearchCandidate {
    // Identificadores canônicos (presente se já existir no catálogo local)
    local_edition_id: string | null;
    local_work_id: string | null;
    // Proveniência
    source: CatalogSource | 'local';
    external_edition_id: string | null;
    external_work_id: string | null;
    confidence: CatalogConfidence;
    verified_by: CatalogSource[];
    // Dados bibliográficos normalizados
    isbn: string | null;
    isbn_13: string | null;
    isbn_10: string | null;
    title: string;
    subtitle: string | null;
    authors: string[];
    publisher: string | null;
    published_date: string | null;
    description: string | null;
    page_count: number | null;
    page_count_is_edition_specific?: boolean;
    language: string;
    cover_url: string | null;
    cover_thumbnail: string | null;
    cover_resolution_score?: number;
    categories: string[];
    is_indie?: boolean;
    // Métricas agregadas da Obra (se já existir no catálogo)
    readers_count?: number;
    avg_rating?: number;
    ratings_count?: number;
    reviews_count?: number;
    // Cache bruto opcional para ingestão sob demanda sem nova chamada à API
    raw_payload?: Record<string, unknown> | null;
    // Campo legado opcional para compatibilidade de componentes antigos
    google_books_id: string;
}

export interface UpsertCatalogResult {
    editionId: string;
    workId: string;
    confidence: CatalogConfidence;
    verifiedBy: CatalogSource[];
    matchedBy:
        | 'alias_resolved'
        | 'external_id'
        | 'isbn_13'
        | 'fuzzy_work_same_edition'
        | 'fuzzy_work_new_edition'
        | 'created_new';
    edition: EditionRecord;
    work: WorkRecord;
}
