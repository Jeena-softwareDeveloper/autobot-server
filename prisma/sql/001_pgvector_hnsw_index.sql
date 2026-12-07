CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_embedding ON "KnowledgeChunk" USING hnsw (embedding vector_cosine_ops);
