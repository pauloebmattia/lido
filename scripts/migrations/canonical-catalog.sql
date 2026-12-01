-- =============================================================================
-- LIDO - Canonical Book Catalog Migration (Works / Editions / External IDs / Aliases)
-- =============================================================================
-- Execute este script no SQL Editor do Supabase Dashboard.
-- É idempotente e preserva os IDs existentes em `books` como `editions.id`,
-- mantendo links (/books/[id]) e dados existentes intactos.
-- =============================================================================

BEGIN;

-- =============================================================================
-- 0. EXTENSÕES
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "unaccent";

-- =============================================================================
-- 1. FUNÇÕES DE NORMALIZAÇÃO (100% IMMUTABLE para colunas GENERATED STORED)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.normalize_catalog_text(
  p_text TEXT,
  p_strip_subtitle BOOLEAN DEFAULT FALSE,
  p_strip_leading_article BOOLEAN DEFAULT FALSE
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_res TEXT;
BEGIN
  IF p_text IS NULL OR BTRIM(p_text) = '' THEN
    RETURN '';
  END IF;

  v_res := BTRIM(p_text);

  -- Remove subtítulo antes de normalizar pontuação (ex: "Dom Casmurro: Edição Comentada")
  IF p_strip_subtitle THEN
    v_res := REGEXP_REPLACE(v_res, U&'\005Cs*[:\005C-\2013\2014]\005Cs+.*$', '', 'g');
  END IF;

  -- Remove diacríticos comuns (PT/ES/FR/EN) de forma determinística, IMMUTABLE e 100% ASCII-safe
  v_res := LOWER(v_res);
  v_res := REPLACE(v_res, U&'\00E6', 'ae');
  v_res := REPLACE(v_res, U&'\0153', 'oe');
  v_res := REPLACE(v_res, U&'\00DF', 'ss');
  v_res := TRANSLATE(
    v_res,
    U&'\00E1\00E0\00E3\00E2\00E4\00E9\00E8\00EA\00EB\00ED\00EC\00EE\00EF\00F3\00F2\00F5\00F4\00F6\00FA\00F9\00FB\00FC\00E7\00F1\00FD\00FF',
    'aaaaaeeeeiiiiooooouuuucnyy'
  );

  -- Mantém apenas alfanuméricos e espaços simples
  v_res := REGEXP_REPLACE(v_res, '[^a-z0-9\s]', ' ', 'g');
  v_res := REGEXP_REPLACE(v_res, '\s+', ' ', 'g');
  v_res := BTRIM(v_res);

  -- Remove artigos iniciais comuns para chave fuzzy
  IF p_strip_leading_article THEN
    v_res := REGEXP_REPLACE(
      v_res,
      '^(o|a|os|as|um|uma|uns|umas|the|an|el|la|los|las|un|una|le|les)\s+',
      '',
      'i'
    );
  END IF;

  RETURN BTRIM(v_res);
END;
$$;

-- Converte ISBN-10 em ISBN-13 e ignora placeholders legados ("GBOOKS-...", "OPENLIBRARY-...")
CREATE OR REPLACE FUNCTION public.normalize_isbn13(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_clean TEXT;
  v_core TEXT;
  v_sum INTEGER := 0;
  v_i INTEGER;
  v_check INTEGER;
  v_expected_check INTEGER;
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_raw ~* '^(GBOOKS|OPENLIBRARY)-' THEN
    RETURN NULL;
  END IF;

  v_clean := UPPER(REGEXP_REPLACE(p_raw, '[^0-9Xx]', '', 'g'));

  -- ISBN-13 válido
  IF LENGTH(v_clean) = 13 AND v_clean ~ '^(978|979)[0-9]{10}$' THEN
    v_sum := 0;
    FOR v_i IN 1..12 LOOP
      v_sum := v_sum + (SUBSTRING(v_clean FROM v_i FOR 1)::INTEGER * CASE WHEN v_i % 2 = 1 THEN 1 ELSE 3 END);
    END LOOP;
    v_expected_check := (10 - (v_sum % 10)) % 10;
    IF v_expected_check = SUBSTRING(v_clean FROM 13 FOR 1)::INTEGER THEN
      RETURN v_clean;
    END IF;
    RETURN NULL;
  END IF;

  -- ISBN-10 -> ISBN-13
  IF LENGTH(v_clean) = 10 AND v_clean ~ '^[0-9]{9}[0-9X]$' THEN
    v_sum := 0;
    FOR v_i IN 1..9 LOOP
      v_sum := v_sum + (SUBSTRING(v_clean FROM v_i FOR 1)::INTEGER * (11 - v_i));
    END LOOP;
    IF SUBSTRING(v_clean FROM 10 FOR 1) = 'X' THEN
      v_sum := v_sum + 10;
    ELSE
      v_sum := v_sum + SUBSTRING(v_clean FROM 10 FOR 1)::INTEGER;
    END IF;
    IF v_sum % 11 <> 0 THEN
      RETURN NULL;
    END IF;

    v_core := '978' || SUBSTRING(v_clean FROM 1 FOR 9);
    v_sum := 0;
    FOR v_i IN 1..12 LOOP
      v_sum := v_sum + (SUBSTRING(v_core FROM v_i FOR 1)::INTEGER * CASE WHEN v_i % 2 = 1 THEN 1 ELSE 3 END);
    END LOOP;
    v_check := (10 - (v_sum % 10)) % 10;
    RETURN v_core || v_check::TEXT;
  END IF;

  RETURN NULL;
END;
$$;

-- =============================================================================
-- 2. TIPOS ENUM DO CATÁLOGO CANÔNICO
-- =============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'catalog_confidence') THEN
    CREATE TYPE public.catalog_confidence AS ENUM ('high', 'medium', 'low', 'pending');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'catalog_source') THEN
    CREATE TYPE public.catalog_source AS ENUM (
      'google_books',
      'open_library',
      'hardcover',
      'wikidata',
      'user_manual',
      'indie_upload'
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'catalog_entity_type') THEN
    CREATE TYPE public.catalog_entity_type AS ENUM ('work', 'edition');
  END IF;
END $$;

-- =============================================================================
-- 3. TABELAS PRINCIPAIS: WORKS, EDITIONS, EXTERNAL_IDS, ALIASES, CACHE E FILA
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.works (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  canonical_title TEXT NOT NULL,
  authors TEXT[] NOT NULL DEFAULT '{}',
  primary_author TEXT NOT NULL DEFAULT '',

  normalized_title TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(canonical_title, TRUE, TRUE)
  ) STORED,
  normalized_primary_author TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(primary_author, FALSE, FALSE)
  ) STORED,

  description TEXT,
  categories TEXT[] NOT NULL DEFAULT '{}',
  original_language TEXT DEFAULT 'pt',
  first_publish_year INTEGER,
  default_edition_id UUID,

  confidence public.catalog_confidence NOT NULL DEFAULT 'pending',
  verified_by public.catalog_source[] NOT NULL DEFAULT '{}',
  source_count INTEGER NOT NULL DEFAULT 0,
  field_provenance JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- Estatísticas agregadas no nível da Obra
  readers_count INTEGER NOT NULL DEFAULT 0,
  currently_reading_count INTEGER NOT NULL DEFAULT 0,
  want_to_read_count INTEGER NOT NULL DEFAULT 0,
  avg_rating DECIMAL(3,2) NOT NULL DEFAULT 0,
  ratings_count INTEGER NOT NULL DEFAULT 0,
  reviews_count INTEGER NOT NULL DEFAULT 0,

  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.editions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  work_id UUID NOT NULL REFERENCES public.works(id) ON DELETE RESTRICT,

  isbn_13 TEXT UNIQUE CHECK (isbn_13 IS NULL OR isbn_13 ~ '^[0-9]{13}$'),
  isbn_10 TEXT CHECK (isbn_10 IS NULL OR isbn_10 ~ '^[0-9]{9}[0-9X]$'),

  title TEXT NOT NULL,
  subtitle TEXT,
  authors TEXT[] NOT NULL DEFAULT '{}',
  primary_author TEXT NOT NULL DEFAULT '',

  normalized_title TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(title, TRUE, TRUE)
  ) STORED,
  normalized_primary_author TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(primary_author, FALSE, FALSE)
  ) STORED,

  publisher TEXT,
  normalized_publisher TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(publisher, FALSE, FALSE)
  ) STORED,
  published_date DATE,
  published_year INTEGER,
  page_count INTEGER CHECK (page_count IS NULL OR page_count > 0),
  language TEXT NOT NULL DEFAULT 'pt',
  format TEXT,

  cover_url TEXT,
  cover_thumbnail TEXT,
  cover_resolution_score INTEGER NOT NULL DEFAULT 0,

  categories TEXT[] NOT NULL DEFAULT '{}',
  description TEXT,

  confidence public.catalog_confidence NOT NULL DEFAULT 'pending',
  verified_by public.catalog_source[] NOT NULL DEFAULT '{}',
  source_count INTEGER NOT NULL DEFAULT 0,
  manual_confirmations_count INTEGER NOT NULL DEFAULT 0,
  field_provenance JSONB NOT NULL DEFAULT '{}'::jsonb,

  is_indie BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_works_default_edition'
  ) THEN
    ALTER TABLE public.works
      ADD CONSTRAINT fk_works_default_edition
      FOREIGN KEY (default_edition_id) REFERENCES public.editions(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.external_ids (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source public.catalog_source NOT NULL,
  external_id TEXT NOT NULL,
  entity_type public.catalog_entity_type NOT NULL,
  work_id UUID REFERENCES public.works(id) ON DELETE CASCADE,
  edition_id UUID REFERENCES public.editions(id) ON DELETE CASCADE,
  isbn_13_reported TEXT CHECK (isbn_13_reported IS NULL OR isbn_13_reported ~ '^[0-9]{13}$'),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_external_source_id UNIQUE (source, external_id),
  CONSTRAINT chk_external_target CHECK (
    (entity_type = 'work' AND work_id IS NOT NULL)
    OR (entity_type = 'edition' AND edition_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS public.aliases (
  entity_type public.catalog_entity_type NOT NULL,
  old_id UUID NOT NULL,
  canonical_id UUID NOT NULL,
  reason TEXT,
  merged_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  merged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  PRIMARY KEY (entity_type, old_id),
  CHECK (old_id <> canonical_id)
);

CREATE TABLE IF NOT EXISTS public.source_payloads (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source public.catalog_source NOT NULL,
  external_id TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,

  UNIQUE (source, external_id)
);

CREATE TABLE IF NOT EXISTS public.enrichment_queue (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  edition_id UUID NOT NULL REFERENCES public.editions(id) ON DELETE CASCADE,
  work_id UUID NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
  isbn_13 TEXT,
  target_sources public.catalog_source[] NOT NULL DEFAULT ARRAY['open_library'::public.catalog_source, 'google_books'::public.catalog_source, 'hardcover'::public.catalog_source],
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (edition_id)
);

-- Índices trigram / FTS / lookup
CREATE INDEX IF NOT EXISTS idx_works_norm_title_trgm ON public.works USING gin (normalized_title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_works_norm_author_trgm ON public.works USING gin (normalized_primary_author gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_works_fts ON public.works USING gin (
  to_tsvector('portuguese', coalesce(canonical_title, '') || ' ' || coalesce(primary_author, ''))
);
CREATE INDEX IF NOT EXISTS idx_works_confidence ON public.works (confidence);

CREATE INDEX IF NOT EXISTS idx_editions_work ON public.editions (work_id);
CREATE INDEX IF NOT EXISTS idx_editions_isbn10 ON public.editions (isbn_10) WHERE isbn_10 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_editions_norm_title_trgm ON public.editions USING gin (normalized_title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_editions_norm_author_trgm ON public.editions USING gin (normalized_primary_author gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_editions_confidence_lang ON public.editions (confidence, language);
CREATE INDEX IF NOT EXISTS idx_editions_fts ON public.editions USING gin (
  to_tsvector('portuguese', coalesce(title, '') || ' ' || coalesce(primary_author, '') || ' ' || coalesce(publisher, ''))
);

CREATE INDEX IF NOT EXISTS idx_external_ids_edition ON public.external_ids (edition_id) WHERE edition_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_external_ids_work ON public.external_ids (work_id) WHERE work_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_aliases_canonical ON public.aliases (entity_type, canonical_id);
CREATE INDEX IF NOT EXISTS idx_enrichment_ready ON public.enrichment_queue (status, next_retry_at)
  WHERE status IN ('pending', 'failed');

-- =============================================================================
-- 4. BACKFILL SEGURO A PARTIR DA TABELA LEGADA `public.books` (SE EXISTIR)
-- =============================================================================
DO $$
DECLARE
  v_books_relkind CHAR;
  rec RECORD;
  v_work_id UUID;
  v_norm_title TEXT;
  v_norm_author TEXT;
  v_isbn13 TEXT;
  v_isbn10 TEXT;
  v_clean_isbn TEXT;
  v_source public.catalog_source;
  v_confidence public.catalog_confidence;
  v_is_indie BOOLEAN;
  v_ext_id TEXT;
BEGIN
  SELECT c.relkind INTO v_books_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'books';

  IF v_books_relkind = 'r' THEN
    FOR rec IN
      SELECT b.*, EXISTS (SELECT 1 FROM public.early_access_books ea WHERE ea.book_id = b.id) AS has_early_access
      FROM public.books b
      ORDER BY b.created_at ASC
    LOOP
      -- Se edição já foi migrada em execução anterior, pula
      IF EXISTS (SELECT 1 FROM public.editions WHERE id = rec.id) THEN
        CONTINUE;
      END IF;

      v_norm_title := public.normalize_catalog_text(rec.title, TRUE, TRUE);
      v_norm_author := public.normalize_catalog_text(COALESCE(rec.authors[1], ''), FALSE, FALSE);
      v_is_indie := rec.has_early_access;

      -- Determina fonte provável
      IF v_is_indie THEN
        v_source := 'indie_upload';
      ELSIF rec.google_books_id IS NOT NULL AND (
        rec.google_books_id LIKE '/works/%'
        OR rec.google_books_id LIKE '/books/%'
        OR rec.google_books_id LIKE 'ol-%'
        OR COALESCE(rec.isbn, '') LIKE 'OPENLIBRARY-%'
      ) THEN
        v_source := 'open_library';
      ELSIF rec.google_books_id IS NOT NULL THEN
        v_source := 'google_books';
      ELSE
        v_source := 'user_manual';
      END IF;

      -- Confiabilidade inicial do legado
      IF rec.is_verified THEN
        v_confidence := 'medium';
      ELSIF v_source IN ('google_books', 'open_library') THEN
        v_confidence := 'medium';
      ELSE
        v_confidence := 'pending';
      END IF;

      -- Tenta agrupar em Work já existente pelo título+autor normalizados (exceto indie)
      v_work_id := NULL;
      IF NOT v_is_indie AND v_norm_title <> '' THEN
        SELECT w.id INTO v_work_id
        FROM public.works w
        WHERE w.normalized_title = v_norm_title
          AND (v_norm_author = '' OR w.normalized_primary_author = v_norm_author)
        ORDER BY w.created_at ASC
        LIMIT 1;
      END IF;

      IF v_work_id IS NULL THEN
        v_work_id := uuid_generate_v4();
        INSERT INTO public.works (
          id, canonical_title, authors, primary_author,
          description, categories, original_language,
          first_publish_year, default_edition_id,
          confidence, verified_by, source_count,
          avg_rating, ratings_count, reviews_count,
          created_by, created_at, updated_at
        ) VALUES (
          v_work_id,
          rec.title,
          COALESCE(rec.authors, '{}'),
          COALESCE(rec.authors[1], ''),
          rec.description,
          COALESCE(rec.categories, '{}'),
          COALESCE(rec.language, 'pt'),
          CASE WHEN rec.published_date IS NOT NULL THEN EXTRACT(YEAR FROM rec.published_date)::INTEGER ELSE NULL END,
          NULL,
          v_confidence,
          ARRAY[v_source],
          CASE WHEN v_source = 'user_manual' THEN 0 ELSE 1 END,
          COALESCE(rec.avg_rating, 0),
          COALESCE(rec.ratings_count, 0),
          COALESCE(rec.reviews_count, 0),
          rec.added_by,
          COALESCE(rec.created_at, NOW()),
          COALESCE(rec.updated_at, NOW())
        );
      ELSE
        -- Acumula fonte na Work existente se for outra fonte
        UPDATE public.works
        SET
          verified_by = CASE
            WHEN NOT (v_source = ANY(verified_by)) THEN ARRAY_APPEND(verified_by, v_source)
            ELSE verified_by
          END,
          source_count = GREATEST(source_count, CARDINALITY(
            CASE WHEN NOT (v_source = ANY(verified_by)) THEN ARRAY_APPEND(verified_by, v_source) ELSE verified_by END
          )),
          confidence = CASE
            WHEN CARDINALITY(verified_by) >= 2 OR (NOT (v_source = ANY(verified_by)) AND CARDINALITY(verified_by) >= 1 AND v_source IN ('google_books','open_library','hardcover','wikidata'))
              THEN 'high'::public.catalog_confidence
            ELSE confidence
          END
        WHERE id = v_work_id;
      END IF;

      -- Normaliza ISBN (e limpa falsos "GBOOKS-..." / "OPENLIBRARY-...")
      v_isbn13 := public.normalize_isbn13(rec.isbn);
      v_clean_isbn := CASE
        WHEN rec.isbn IS NOT NULL AND rec.isbn !~* '^(GBOOKS|OPENLIBRARY)-'
          THEN UPPER(REGEXP_REPLACE(rec.isbn, '[^0-9Xx]', '', 'g'))
        ELSE NULL
      END;
      v_isbn10 := CASE
        WHEN v_clean_isbn IS NOT NULL AND LENGTH(v_clean_isbn) = 10 AND v_clean_isbn ~ '^[0-9]{9}[0-9X]$'
          THEN v_clean_isbn
        ELSE NULL
      END;

      -- Evita conflito se dois registros legados já tinham mesmo ISBN-13
      IF v_isbn13 IS NOT NULL AND EXISTS (SELECT 1 FROM public.editions WHERE isbn_13 = v_isbn13) THEN
        DECLARE
          v_existing_ed_id UUID;
        BEGIN
          SELECT id INTO v_existing_ed_id FROM public.editions WHERE isbn_13 = v_isbn13 LIMIT 1;
          INSERT INTO public.aliases (entity_type, old_id, canonical_id, reason)
          VALUES ('edition', rec.id, v_existing_ed_id, 'legacy_duplicate_isbn13_backfill')
          ON CONFLICT DO NOTHING;

          -- Atualiza referências para o registro canônico
          UPDATE public.user_books SET book_id = v_existing_ed_id WHERE book_id = rec.id
            AND NOT EXISTS (SELECT 1 FROM public.user_books ub2 WHERE ub2.user_id = user_books.user_id AND ub2.book_id = v_existing_ed_id);
          DELETE FROM public.user_books WHERE book_id = rec.id;

          UPDATE public.list_items SET book_id = v_existing_ed_id WHERE book_id = rec.id
            AND NOT EXISTS (SELECT 1 FROM public.list_items li2 WHERE li2.list_id = list_items.list_id AND li2.book_id = v_existing_ed_id);
          DELETE FROM public.list_items WHERE book_id = rec.id;

          UPDATE public.reviews SET book_id = v_existing_ed_id WHERE book_id = rec.id;
          UPDATE public.activity_feed SET book_id = v_existing_ed_id WHERE book_id = rec.id;
          UPDATE public.early_access_books SET book_id = v_existing_ed_id WHERE book_id = rec.id;
          UPDATE public.xp_events SET book_id = v_existing_ed_id WHERE book_id = rec.id;
          CONTINUE;
        END;
      END IF;

      -- Insere edição preservando `books.id`
      INSERT INTO public.editions (
        id, work_id, isbn_13, isbn_10,
        title, subtitle, authors, primary_author,
        publisher, published_date, published_year, page_count, language,
        cover_url, cover_thumbnail, cover_resolution_score,
        categories, description,
        confidence, verified_by, source_count,
        is_indie, created_by, created_at, updated_at
      ) VALUES (
        rec.id,
        v_work_id,
        v_isbn13,
        v_isbn10,
        rec.title,
        rec.subtitle,
        COALESCE(rec.authors, '{}'),
        COALESCE(rec.authors[1], ''),
        rec.publisher,
        rec.published_date,
        CASE WHEN rec.published_date IS NOT NULL THEN EXTRACT(YEAR FROM rec.published_date)::INTEGER ELSE NULL END,
        CASE WHEN rec.page_count IS NOT NULL AND rec.page_count > 0 THEN rec.page_count ELSE NULL END,
        COALESCE(rec.language, 'pt'),
        rec.cover_url,
        rec.cover_thumbnail,
        CASE WHEN rec.cover_url IS NOT NULL THEN 500 WHEN rec.cover_thumbnail IS NOT NULL THEN 200 ELSE 0 END,
        COALESCE(rec.categories, '{}'),
        rec.description,
        v_confidence,
        ARRAY[v_source],
        CASE WHEN v_source = 'user_manual' THEN 0 ELSE 1 END,
        v_is_indie,
        rec.added_by,
        COALESCE(rec.created_at, NOW()),
        COALESCE(rec.updated_at, NOW())
      );

      UPDATE public.works
      SET default_edition_id = COALESCE(default_edition_id, rec.id)
      WHERE id = v_work_id;

      -- Migra external_ids
      IF rec.google_books_id IS NOT NULL AND BTRIM(rec.google_books_id) <> '' THEN
        v_ext_id := BTRIM(rec.google_books_id);
        IF v_source = 'open_library' AND v_ext_id LIKE '/works/%' THEN
          INSERT INTO public.external_ids (source, external_id, entity_type, work_id, isbn_13_reported)
          VALUES ('open_library', v_ext_id, 'work', v_work_id, v_isbn13)
          ON CONFLICT (source, external_id) DO NOTHING;
        ELSIF v_source = 'open_library' THEN
          INSERT INTO public.external_ids (source, external_id, entity_type, work_id, edition_id, isbn_13_reported)
          VALUES ('open_library', v_ext_id, 'edition', v_work_id, rec.id, v_isbn13)
          ON CONFLICT (source, external_id) DO NOTHING;
        ELSIF v_source = 'google_books' THEN
          INSERT INTO public.external_ids (source, external_id, entity_type, work_id, edition_id, isbn_13_reported)
          VALUES ('google_books', v_ext_id, 'edition', v_work_id, rec.id, v_isbn13)
          ON CONFLICT (source, external_id) DO NOTHING;
        END IF;
      END IF;
    END LOOP;

    -- Remove views antigas que dependem de public.books antes de renomear
    DROP VIEW IF EXISTS public.trending_books;
    DROP VIEW IF EXISTS public.user_feed;

    -- Troca FKs de `books(id)` -> `editions(id)` antes de renomear `books`
    PERFORM 1;
  END IF;
END $$;

-- =============================================================================
-- 5. REWIRE DAS FOREIGN KEYS + WORK_ID EM REVIEWS & USER_BOOKS
-- =============================================================================
-- Adiciona work_id em user_books e reviews (1 review por usuário por Obra)
ALTER TABLE public.user_books
  ADD COLUMN IF NOT EXISTS work_id UUID REFERENCES public.works(id) ON DELETE CASCADE;

ALTER TABLE public.reviews
  ADD COLUMN IF NOT EXISTS work_id UUID REFERENCES public.works(id) ON DELETE CASCADE;

-- Drop de FKs antigas apontando para books
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT
      conrelid::regclass AS tbl,
      conname
    FROM pg_constraint
    WHERE contype = 'f'
      AND confrelid = 'public.books'::regclass
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', r.tbl, r.conname);
  END LOOP;
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

-- Popula work_id em user_books e reviews a partir de editions
UPDATE public.user_books ub
SET work_id = e.work_id
FROM public.editions e
WHERE ub.book_id = e.id AND ub.work_id IS DISTINCT FROM e.work_id;

UPDATE public.reviews r
SET work_id = e.work_id
FROM public.editions e
WHERE r.book_id = e.id AND r.work_id IS DISTINCT FROM e.work_id;

-- Deduplica reviews caso o mesmo usuário tenha avaliado 2 edições da mesma obra no passado
DELETE FROM public.reviews r
USING (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id, work_id
           ORDER BY updated_at DESC, created_at DESC
         ) AS rn
  FROM public.reviews
  WHERE work_id IS NOT NULL
) dup
WHERE r.id = dup.id AND dup.rn > 1;

-- Recria FKs apontando para `public.editions(id)`
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_books_book_id_editions_fkey') THEN
    ALTER TABLE public.user_books
      ADD CONSTRAINT user_books_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reviews_book_id_editions_fkey') THEN
    ALTER TABLE public.reviews
      ADD CONSTRAINT reviews_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'list_items_book_id_editions_fkey') THEN
    ALTER TABLE public.list_items
      ADD CONSTRAINT list_items_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'activity_feed_book_id_editions_fkey') THEN
    ALTER TABLE public.activity_feed
      ADD CONSTRAINT activity_feed_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'early_access_books_book_id_editions_fkey') THEN
    ALTER TABLE public.early_access_books
      ADD CONSTRAINT early_access_books_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'xp_events_book_id_editions_fkey') THEN
    ALTER TABLE public.xp_events
      ADD CONSTRAINT xp_events_book_id_editions_fkey
      FOREIGN KEY (book_id) REFERENCES public.editions(id) ON DELETE SET NULL;
  END IF;
END $$;

-- Unique por usuário+Obra em reviews (mantendo index em book_id)
ALTER TABLE public.reviews DROP CONSTRAINT IF EXISTS reviews_user_id_book_id_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reviews_user_id_work_id_key') THEN
    ALTER TABLE public.reviews ADD CONSTRAINT reviews_user_id_work_id_key UNIQUE (user_id, work_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_books_work ON public.user_books (work_id);
CREATE INDEX IF NOT EXISTS idx_reviews_work ON public.reviews (work_id);

-- Preserva `books` antigo como backup e cria VIEW `public.books` compatível (somente leitura)
DO $$
DECLARE
  v_books_relkind CHAR;
BEGIN
  SELECT c.relkind INTO v_books_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'books';

  IF v_books_relkind = 'r' THEN
    ALTER TABLE public.books RENAME TO books_legacy_backup;
  END IF;
END $$;

CREATE OR REPLACE VIEW public.books
WITH (security_invoker = true) AS
SELECT
  e.id,
  e.work_id,
  e.isbn_13 AS isbn,
  e.isbn_13,
  e.isbn_10,
  (
    SELECT ex.external_id
    FROM public.external_ids ex
    WHERE ex.edition_id = e.id AND ex.source = 'google_books'
    LIMIT 1
  ) AS google_books_id,
  e.title,
  e.subtitle,
  e.authors,
  e.publisher,
  e.published_date,
  COALESCE(e.description, w.description) AS description,
  e.page_count,
  e.language,
  e.cover_url,
  e.cover_thumbnail,
  CASE WHEN CARDINALITY(e.categories) > 0 THEN e.categories ELSE w.categories END AS categories,
  w.avg_rating,
  w.ratings_count,
  w.reviews_count,
  w.readers_count,
  w.currently_reading_count,
  w.want_to_read_count,
  e.confidence,
  e.verified_by,
  e.is_indie,
  e.created_by AS added_by,
  (e.confidence IN ('high', 'medium')) AS is_verified,
  e.created_at,
  e.updated_at
FROM public.editions e
JOIN public.works w ON w.id = e.work_id;

-- =============================================================================
-- 6. TRIGGERS: SYNC WORK_ID + ESTATÍSTICAS AGREGADAS NA OBRA + INDIE APPROVAL
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sync_work_id_from_edition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF NEW.book_id IS NOT NULL THEN
    SELECT work_id INTO NEW.work_id
    FROM public.editions
    WHERE id = NEW.book_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_books_sync_work ON public.user_books;
CREATE TRIGGER trg_user_books_sync_work
  BEFORE INSERT OR UPDATE OF book_id ON public.user_books
  FOR EACH ROW EXECUTE FUNCTION public.sync_work_id_from_edition();

DROP TRIGGER IF EXISTS trg_reviews_sync_work ON public.reviews;
CREATE TRIGGER trg_reviews_sync_work
  BEFORE INSERT OR UPDATE OF book_id ON public.reviews
  FOR EACH ROW EXECUTE FUNCTION public.sync_work_id_from_edition();

-- Recalcula estatísticas de reviews na WORK (substitui update_book_stats)
CREATE OR REPLACE FUNCTION public.recalculate_work_review_stats(p_work_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF p_work_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.works SET
    avg_rating = COALESCE((SELECT AVG(rating)::DECIMAL(3,2) FROM public.reviews WHERE work_id = p_work_id), 0),
    ratings_count = (SELECT COUNT(*) FROM public.reviews WHERE work_id = p_work_id),
    reviews_count = (SELECT COUNT(*) FROM public.reviews WHERE work_id = p_work_id AND content IS NOT NULL AND BTRIM(content) <> ''),
    updated_at = NOW()
  WHERE id = p_work_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_book_stats()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.recalculate_work_review_stats(NEW.work_id);
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM public.recalculate_work_review_stats(NEW.work_id);
    IF OLD.work_id IS DISTINCT FROM NEW.work_id THEN
      PERFORM public.recalculate_work_review_stats(OLD.work_id);
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.recalculate_work_review_stats(OLD.work_id);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS on_review_change ON public.reviews;
CREATE TRIGGER on_review_change
  AFTER INSERT OR UPDATE OR DELETE ON public.reviews
  FOR EACH ROW EXECUTE FUNCTION public.update_book_stats();

-- Recalcula leitores na WORK ("quantas pessoas leram este livro")
CREATE OR REPLACE FUNCTION public.recalculate_work_reading_stats(p_work_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF p_work_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.works SET
    readers_count = (SELECT COUNT(DISTINCT user_id) FROM public.user_books WHERE work_id = p_work_id AND status = 'read'),
    currently_reading_count = (SELECT COUNT(DISTINCT user_id) FROM public.user_books WHERE work_id = p_work_id AND status = 'reading'),
    want_to_read_count = (SELECT COUNT(DISTINCT user_id) FROM public.user_books WHERE work_id = p_work_id AND status = 'want_to_read'),
    updated_at = NOW()
  WHERE id = p_work_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_user_books_work_stats()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.recalculate_work_reading_stats(NEW.work_id);
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM public.recalculate_work_reading_stats(NEW.work_id);
    IF OLD.work_id IS DISTINCT FROM NEW.work_id THEN
      PERFORM public.recalculate_work_reading_stats(OLD.work_id);
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.recalculate_work_reading_stats(OLD.work_id);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS on_user_books_work_stats ON public.user_books;
CREATE TRIGGER on_user_books_work_stats
  AFTER INSERT OR UPDATE OR DELETE ON public.user_books
  FOR EACH ROW EXECUTE FUNCTION public.trg_user_books_work_stats();

-- Backfill inicial de contadores de leitura por obra
UPDATE public.works w
SET
  readers_count = COALESCE((SELECT COUNT(DISTINCT ub.user_id) FROM public.user_books ub WHERE ub.work_id = w.id AND ub.status = 'read'), 0),
  currently_reading_count = COALESCE((SELECT COUNT(DISTINCT ub.user_id) FROM public.user_books ub WHERE ub.work_id = w.id AND ub.status = 'reading'), 0),
  want_to_read_count = COALESCE((SELECT COUNT(DISTINCT ub.user_id) FROM public.user_books ub WHERE ub.work_id = w.id AND ub.status = 'want_to_read'), 0),
  avg_rating = COALESCE((SELECT AVG(r.rating)::DECIMAL(3,2) FROM public.reviews r WHERE r.work_id = w.id), 0),
  ratings_count = COALESCE((SELECT COUNT(*) FROM public.reviews r WHERE r.work_id = w.id), 0),
  reviews_count = COALESCE((SELECT COUNT(*) FROM public.reviews r WHERE r.work_id = w.id AND r.content IS NOT NULL AND BTRIM(r.content) <> ''), 0);

-- Promoção automática quando livro Indie (early_access_books) é aprovado pelo Admin
CREATE OR REPLACE FUNCTION public.promote_approved_indie_edition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_work_id UUID;
BEGIN
  IF NEW.is_approved = TRUE AND (OLD.is_approved IS DISTINCT FROM TRUE) THEN
    UPDATE public.editions
    SET
      confidence = CASE WHEN confidence IN ('pending', 'low') THEN 'medium'::public.catalog_confidence ELSE confidence END,
      verified_by = CASE WHEN NOT ('indie_upload'::public.catalog_source = ANY(verified_by)) THEN ARRAY_APPEND(verified_by, 'indie_upload'::public.catalog_source) ELSE verified_by END,
      source_count = GREATEST(source_count, 1),
      updated_at = NOW()
    WHERE id = NEW.book_id
    RETURNING work_id INTO v_work_id;

    IF v_work_id IS NOT NULL THEN
      UPDATE public.works
      SET
        confidence = CASE WHEN confidence IN ('pending', 'low') THEN 'medium'::public.catalog_confidence ELSE confidence END,
        verified_by = CASE WHEN NOT ('indie_upload'::public.catalog_source = ANY(verified_by)) THEN ARRAY_APPEND(verified_by, 'indie_upload'::public.catalog_source) ELSE verified_by END,
        source_count = GREATEST(source_count, 1),
        updated_at = NOW()
      WHERE id = v_work_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_indie_approved_promote ON public.early_access_books;
CREATE TRIGGER on_indie_approved_promote
  AFTER UPDATE OF is_approved ON public.early_access_books
  FOR EACH ROW EXECUTE FUNCTION public.promote_approved_indie_edition();

-- Recria Views compatíveis
CREATE OR REPLACE VIEW public.trending_books
WITH (security_invoker = true) AS
SELECT
  b.*,
  COUNT(r.id) AS recent_reviews,
  AVG(r.rating) AS recent_avg_rating
FROM public.books b
LEFT JOIN public.reviews r ON b.work_id = r.work_id
  AND r.created_at > NOW() - INTERVAL '7 days'
WHERE b.confidence IN ('high', 'medium')
GROUP BY
  b.id, b.work_id, b.isbn, b.isbn_13, b.isbn_10, b.google_books_id,
  b.title, b.subtitle, b.authors, b.publisher, b.published_date,
  b.description, b.page_count, b.language, b.cover_url, b.cover_thumbnail,
  b.categories, b.avg_rating, b.ratings_count, b.reviews_count,
  b.readers_count, b.currently_reading_count, b.want_to_read_count,
  b.confidence, b.verified_by, b.is_indie, b.added_by, b.is_verified,
  b.created_at, b.updated_at
HAVING COUNT(r.id) > 0
ORDER BY recent_reviews DESC, recent_avg_rating DESC
LIMIT 20;

CREATE OR REPLACE VIEW public.user_feed
WITH (security_invoker = true) AS
SELECT
  af.*,
  p.username,
  p.display_name,
  p.avatar_url,
  e.title AS book_title,
  e.cover_thumbnail AS book_cover
FROM public.activity_feed af
JOIN public.profiles p ON af.user_id = p.id
LEFT JOIN public.editions e ON af.book_id = e.id
WHERE af.is_public = true
ORDER BY af.created_at DESC;

-- =============================================================================
-- 7. FUNÇÕES RPC DE BUSCA, DETECÇÃO DE DUPLICATAS E MERGE (ALIASES)
-- =============================================================================

-- Resolve alias recursivo (com proteção contra ciclos)
CREATE OR REPLACE FUNCTION public.resolve_catalog_alias(
  p_entity_type public.catalog_entity_type,
  p_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
DECLARE
  v_curr UUID := p_id;
  v_next UUID;
  v_depth INTEGER := 0;
BEGIN
  IF p_id IS NULL THEN
    RETURN NULL;
  END IF;

  WHILE v_depth < 10 LOOP
    SELECT canonical_id INTO v_next
    FROM public.aliases
    WHERE entity_type = p_entity_type AND old_id = v_curr;

    EXIT WHEN v_next IS NULL OR v_next = v_curr;
    v_curr := v_next;
    v_depth := v_depth + 1;
  END LOOP;

  RETURN v_curr;
END;
$$;

-- Busca local híbrida (ISBN-13 + pg_trgm + FTS português) respeitando visibilidade
CREATE OR REPLACE FUNCTION public.search_catalog_editions(
  p_query TEXT,
  p_user_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 12
)
RETURNS TABLE (
  edition_id UUID,
  work_id UUID,
  isbn_13 TEXT,
  isbn_10 TEXT,
  title TEXT,
  subtitle TEXT,
  authors TEXT[],
  publisher TEXT,
  published_date DATE,
  page_count INTEGER,
  language TEXT,
  cover_url TEXT,
  cover_thumbnail TEXT,
  categories TEXT[],
  description TEXT,
  confidence public.catalog_confidence,
  verified_by public.catalog_source[],
  is_indie BOOLEAN,
  readers_count INTEGER,
  avg_rating DECIMAL,
  ratings_count INTEGER,
  reviews_count INTEGER,
  match_score REAL
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
DECLARE
  v_isbn13 TEXT;
  v_norm_q TEXT;
  v_tsq tsquery;
BEGIN
  v_isbn13 := public.normalize_isbn13(p_query);
  v_norm_q := public.normalize_catalog_text(p_query, FALSE, TRUE);
  v_tsq := websearch_to_tsquery('portuguese', p_query);

  RETURN QUERY
  SELECT
    e.id AS edition_id,
    e.work_id,
    e.isbn_13,
    e.isbn_10,
    e.title,
    e.subtitle,
    e.authors,
    e.publisher,
    e.published_date,
    e.page_count,
    e.language,
    e.cover_url,
    e.cover_thumbnail,
    CASE WHEN CARDINALITY(e.categories) > 0 THEN e.categories ELSE w.categories END AS categories,
    COALESCE(e.description, w.description) AS description,
    e.confidence,
    e.verified_by,
    e.is_indie,
    w.readers_count,
    w.avg_rating,
    w.ratings_count,
    w.reviews_count,
    (
      CASE WHEN v_isbn13 IS NOT NULL AND e.isbn_13 = v_isbn13 THEN 10.0 ELSE 0.0 END
      + GREATEST(
          similarity(e.normalized_title, v_norm_q),
          similarity(w.normalized_title, v_norm_q),
          similarity(e.normalized_primary_author, v_norm_q) * 0.9
        ) * 2.0
      + COALESCE(ts_rank(to_tsvector('portuguese', coalesce(e.title, '') || ' ' || coalesce(e.primary_author, '')), v_tsq), 0.0)
      + CASE WHEN e.confidence = 'high' THEN 0.2 WHEN e.confidence = 'medium' THEN 0.1 ELSE 0.0 END
    )::REAL AS match_score
  FROM public.editions e
  JOIN public.works w ON w.id = e.work_id
  WHERE
    (
      e.confidence IN ('high', 'medium')
      OR (p_user_id IS NOT NULL AND e.created_by = p_user_id)
    )
    AND (
      (v_isbn13 IS NOT NULL AND e.isbn_13 = v_isbn13)
      OR (
        v_norm_q <> '' AND (
          e.normalized_title % v_norm_q
          OR w.normalized_title % v_norm_q
          OR e.normalized_primary_author % v_norm_q
          OR e.normalized_title LIKE '%' || v_norm_q || '%'
          OR e.normalized_primary_author LIKE '%' || v_norm_q || '%'
          OR to_tsvector('portuguese', coalesce(e.title, '') || ' ' || coalesce(e.primary_author, '')) @@ v_tsq
        )
      )
    )
  ORDER BY match_score DESC, w.readers_count DESC, e.created_at DESC
  LIMIT GREATEST(1, LEAST(p_limit, 50));
END;
$$;

-- Busca fuzzy para prevenção de duplicatas na entrada manual ("Você quis dizer...?")
-- Inclui `pending` de outros usuários para evitar duplicatas, mas retorna apenas metadados bibliográficos seguros.
CREATE OR REPLACE FUNCTION public.find_duplicate_candidates(
  p_title TEXT,
  p_author TEXT DEFAULT '',
  p_limit INTEGER DEFAULT 6
)
RETURNS TABLE (
  edition_id UUID,
  work_id UUID,
  isbn_13 TEXT,
  title TEXT,
  authors TEXT[],
  publisher TEXT,
  published_year INTEGER,
  page_count INTEGER,
  cover_thumbnail TEXT,
  confidence public.catalog_confidence,
  similarity_score REAL
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
DECLARE
  v_norm_title TEXT := public.normalize_catalog_text(p_title, TRUE, TRUE);
  v_norm_author TEXT := public.normalize_catalog_text(COALESCE(p_author, ''), FALSE, FALSE);
BEGIN
  IF v_norm_title = '' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    e.id AS edition_id,
    e.work_id,
    e.isbn_13,
    e.title,
    e.authors,
    e.publisher,
    e.published_year,
    e.page_count,
    e.cover_thumbnail,
    e.confidence,
    (
      similarity(e.normalized_title, v_norm_title) * 0.65
      + CASE
          WHEN v_norm_author = '' THEN similarity(e.normalized_title, v_norm_title) * 0.35
          ELSE similarity(e.normalized_primary_author, v_norm_author) * 0.35
        END
    )::REAL AS similarity_score
  FROM public.editions e
  WHERE
    similarity(e.normalized_title, v_norm_title) >= 0.42
    AND (
      v_norm_author = ''
      OR e.normalized_primary_author = ''
      OR similarity(e.normalized_primary_author, v_norm_author) >= 0.35
    )
  ORDER BY similarity_score DESC, (e.confidence IN ('high', 'medium')) DESC
  LIMIT GREATEST(1, LEAST(p_limit, 20));
END;
$$;

-- Busca fuzzy de Works para pipeline de ingestão/upsert
CREATE OR REPLACE FUNCTION public.find_fuzzy_work_match(
  p_title TEXT,
  p_primary_author TEXT DEFAULT ''
)
RETURNS TABLE (
  work_id UUID,
  canonical_title TEXT,
  primary_author TEXT,
  title_sim REAL,
  author_sim REAL,
  combined_score REAL
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
DECLARE
  v_norm_title TEXT := public.normalize_catalog_text(p_title, TRUE, TRUE);
  v_norm_author TEXT := public.normalize_catalog_text(COALESCE(p_primary_author, ''), FALSE, FALSE);
BEGIN
  IF v_norm_title = '' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    w.id AS work_id,
    w.canonical_title,
    w.primary_author,
    similarity(w.normalized_title, v_norm_title)::REAL AS title_sim,
    CASE
      WHEN v_norm_author = '' OR w.normalized_primary_author = '' THEN 0.5::REAL
      ELSE similarity(w.normalized_primary_author, v_norm_author)::REAL
    END AS author_sim,
    (
      similarity(w.normalized_title, v_norm_title) * 0.60
      + CASE
          WHEN v_norm_author = '' OR w.normalized_primary_author = '' THEN 0.20
          ELSE similarity(w.normalized_primary_author, v_norm_author) * 0.40
        END
    )::REAL AS combined_score
  FROM public.works w
  WHERE
    similarity(w.normalized_title, v_norm_title) >= 0.72
    AND (
      v_norm_author = ''
      OR w.normalized_primary_author = ''
      OR similarity(w.normalized_primary_author, v_norm_author) >= 0.60
    )
  ORDER BY combined_score DESC, w.source_count DESC
  LIMIT 3;
END;
$$;

-- Merge de edições duplicadas sem perder histórico do usuário
CREATE OR REPLACE FUNCTION public.merge_editions(
  p_old_edition_id UUID,
  p_canonical_edition_id UUID,
  p_reason TEXT DEFAULT 'manual_duplicate_merge',
  p_admin_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_old_work_id UUID;
  v_new_work_id UUID;
BEGIN
  p_old_edition_id := public.resolve_catalog_alias('edition', p_old_edition_id);
  p_canonical_edition_id := public.resolve_catalog_alias('edition', p_canonical_edition_id);

  IF p_old_edition_id = p_canonical_edition_id THEN
    RETURN;
  END IF;

  SELECT work_id INTO v_old_work_id FROM public.editions WHERE id = p_old_edition_id;
  SELECT work_id INTO v_new_work_id FROM public.editions WHERE id = p_canonical_edition_id;

  IF v_old_work_id IS NULL OR v_new_work_id IS NULL THEN
    RAISE EXCEPTION 'Edição não encontrada para merge (% -> %)', p_old_edition_id, p_canonical_edition_id;
  END IF;

  INSERT INTO public.aliases (entity_type, old_id, canonical_id, reason, merged_by)
  VALUES ('edition', p_old_edition_id, p_canonical_edition_id, p_reason, p_admin_id)
  ON CONFLICT (entity_type, old_id) DO NOTHING;

  UPDATE public.external_ids
  SET edition_id = p_canonical_edition_id, work_id = v_new_work_id
  WHERE edition_id = p_old_edition_id;

  -- Evita colisão de UNIQUE(user_id, book_id) em user_books e list_items
  DELETE FROM public.user_books ub_old
  USING public.user_books ub_new
  WHERE ub_old.book_id = p_old_edition_id
    AND ub_new.book_id = p_canonical_edition_id
    AND ub_old.user_id = ub_new.user_id;

  UPDATE public.user_books
  SET book_id = p_canonical_edition_id, work_id = v_new_work_id
  WHERE book_id = p_old_edition_id;

  DELETE FROM public.list_items li_old
  USING public.list_items li_new
  WHERE li_old.book_id = p_old_edition_id
    AND li_new.book_id = p_canonical_edition_id
    AND li_old.list_id = li_new.list_id;

  UPDATE public.list_items SET book_id = p_canonical_edition_id WHERE book_id = p_old_edition_id;

  -- Deduplica reviews caso haja colisão na mesma Work
  DELETE FROM public.reviews r_old
  USING public.reviews r_new
  WHERE r_old.book_id = p_old_edition_id
    AND r_old.user_id = r_new.user_id
    AND r_new.work_id = v_new_work_id;

  UPDATE public.reviews SET book_id = p_canonical_edition_id, work_id = v_new_work_id WHERE book_id = p_old_edition_id;
  UPDATE public.activity_feed SET book_id = p_canonical_edition_id WHERE book_id = p_old_edition_id;
  UPDATE public.early_access_books SET book_id = p_canonical_edition_id WHERE book_id = p_old_edition_id;
  UPDATE public.xp_events SET book_id = p_canonical_edition_id WHERE book_id = p_old_edition_id;
  DELETE FROM public.enrichment_queue WHERE edition_id = p_old_edition_id;

  -- Atualiza default_edition_id se apontava para a antiga
  UPDATE public.works SET default_edition_id = p_canonical_edition_id WHERE default_edition_id = p_old_edition_id;

  DELETE FROM public.editions WHERE id = p_old_edition_id;

  -- Se a obra antiga ficou sem edições, cria alias de work também
  IF v_old_work_id <> v_new_work_id AND NOT EXISTS (SELECT 1 FROM public.editions WHERE work_id = v_old_work_id) THEN
    INSERT INTO public.aliases (entity_type, old_id, canonical_id, reason, merged_by)
    VALUES ('work', v_old_work_id, v_new_work_id, p_reason, p_admin_id)
    ON CONFLICT (entity_type, old_id) DO NOTHING;

    UPDATE public.external_ids SET work_id = v_new_work_id WHERE work_id = v_old_work_id;
    DELETE FROM public.works WHERE id = v_old_work_id;
  END IF;

  PERFORM public.recalculate_work_reading_stats(v_new_work_id);
  PERFORM public.recalculate_work_review_stats(v_new_work_id);
END;
$$;

-- =============================================================================
-- 8. ROW LEVEL SECURITY (RLS) DO CATÁLOGO CANÔNICO
-- =============================================================================
ALTER TABLE public.works ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.editions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_payloads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enrichment_queue ENABLE ROW LEVEL SECURITY;

-- Policies para works
DROP POLICY IF EXISTS "works_select_policy" ON public.works;
CREATE POLICY "works_select_policy" ON public.works
  FOR SELECT USING (
    confidence IN ('high', 'medium')
    OR created_by = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

DROP POLICY IF EXISTS "works_admin_write_policy" ON public.works;
CREATE POLICY "works_admin_write_policy" ON public.works
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  ) WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

-- Policies para editions
DROP POLICY IF EXISTS "editions_select_policy" ON public.editions;
CREATE POLICY "editions_select_policy" ON public.editions
  FOR SELECT USING (
    confidence IN ('high', 'medium')
    OR created_by = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

-- Apenas admins alteram diretamente via browser; usuários normais passam pelas rotas/RPCs canônicas
DROP POLICY IF EXISTS "editions_admin_write_policy" ON public.editions;
CREATE POLICY "editions_admin_write_policy" ON public.editions
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  ) WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

-- external_ids & aliases são públicos em leitura
DROP POLICY IF EXISTS "external_ids_select_policy" ON public.external_ids;
CREATE POLICY "external_ids_select_policy" ON public.external_ids FOR SELECT USING (true);

DROP POLICY IF EXISTS "aliases_select_policy" ON public.aliases;
CREATE POLICY "aliases_select_policy" ON public.aliases FOR SELECT USING (true);

-- source_payloads & enrichment_queue restritos a admins (service_role ignora RLS)
DROP POLICY IF EXISTS "source_payloads_admin_policy" ON public.source_payloads;
CREATE POLICY "source_payloads_admin_policy" ON public.source_payloads
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

DROP POLICY IF EXISTS "enrichment_queue_admin_policy" ON public.enrichment_queue;
CREATE POLICY "enrichment_queue_admin_policy" ON public.enrichment_queue
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = auth.uid() AND (role = 'admin' OR level >= 10)
    )
  );

COMMIT;
