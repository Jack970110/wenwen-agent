import { DatabaseSync } from 'node:sqlite';
import { contentHash, createNovel, deleteNovel, findNovelByContentHash, insertChunks, setNovelStatus, updateNovelMeta, saveNovelMetaFromChunks, setNovelBookSummary, pool } from '../src/rag/store.js';
import type { NovelChunk } from '../src/rag/chunker.js';
import 'dotenv/config';

/**
 * 一次性迁移：SQLite（data/data.db）→ PostgreSQL + pgvector。
 * 向量是已算好的数据（bge-m3 1024 维），直接搬运不重新 embedding。
 * 幂等：按 content_hash 查重，已迁移的书跳过（可安全重跑）。
 *
 * 用法：npx tsx scripts/migrate-vectors.ts
 */

interface ChunkRow { chapter: string; idx: number; text: string; vector: string; level: number }

/** 从块文本出处前缀还原 NovelChunk 形状：`[全书第N章] 卷 · 章名\n正文` */
function toChunkShape(row: ChunkRow): NovelChunk {
  const first = row.text.slice(0, row.text.indexOf('\n') > 0 ? row.text.indexOf('\n') : 0);
  const m = /^\[全书第(\d+)章\]/.exec(first);
  const seg = /^\[第(\d+)段\]/.exec(first);
  return {
    globalChapter: m ? Number(m[1]) : (seg ? Number(seg[1]) : row.idx + 1),
    chapterLabel: row.chapter,
    index: row.idx,
    text: row.text,
  };
}

async function main() {
  const sqlite = new DatabaseSync('data/data.db');
  const novels = sqlite.prepare('SELECT * FROM novels ORDER BY created_at').all() as any[];
  console.log(`SQLite 中的书: ${novels.length} 本`);

  for (const n of novels) {
    const hash = n.content_hash ?? contentHash(n.full_text ?? n.title);
    const dup = await findNovelByContentHash(hash);
    if (dup) {
      console.log(`↩️  《${n.title}》已存在（${dup.id}），跳过`);
      continue;
    }

    const chunks = sqlite
      .prepare('SELECT chapter, idx, text, vector, level FROM chunks WHERE novel_id = ? ORDER BY level, idx')
      .all(n.id) as unknown as ChunkRow[];
    if (chunks.length === 0 && !n.full_text) {
      console.log(`⚠️  《${n.title}》无块无全文（半截数据），跳过`);
      continue;
    }

    // 幂等保护：先建临时行，失败整体回滚删除
    const novelId = await createNovel(n.title, n.owner, n.full_text ?? undefined, hash);
    try {
      await setNovelStatus(novelId, 'ingesting');

      for (const level of [0, 1, 2]) {
        const rows = chunks.filter((c) => c.level === level);
        if (rows.length === 0) continue;
        await insertChunks(novelId, rows.map((c) => ({ ...toChunkShape(c), vector: JSON.parse(c.vector) as number[] })), level);
      }

      // meta：老库有直接搬；没有则从 level 0 块反推
      const metaRows = chunks.filter((c) => c.level === 0);
      if (n.meta) {
        await updateNovelMeta(novelId, JSON.parse(n.meta));
      } else {
        await saveNovelMetaFromChunks(novelId, metaRows.map(toChunkShape));
      }

      if (n.book_summary) await setNovelBookSummary(novelId, n.book_summary);

      await setNovelStatus(novelId, 'ready');
      const byLevel = { 0: chunks.filter((c) => c.level === 0).length, 1: chunks.filter((c) => c.level === 1).length, 2: chunks.filter((c) => c.level === 2).length };
      console.log(`✅ 《${n.title}》→ ${novelId}（原文 ${byLevel[0]} 块，章摘要 ${byLevel[1]} 条，段摘要 ${byLevel[2]} 条）`);
    } catch (err) {
      await deleteNovel(novelId);
      throw err;
    }
  }

  await pool.end();
  console.log('迁移完成');
}

main().catch((err) => {
  console.error('迁移失败:', err);
  process.exit(1);
});
