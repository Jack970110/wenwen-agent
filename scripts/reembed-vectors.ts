import 'dotenv/config';
import { pool, ensureSchema, contentHash } from '../src/rag/store.js';
import { embed } from '../src/rag/embed.js';
import { envPositive, mapPool } from '../src/rag/util.js';

/**
 * 全量重嵌入：把 PG chunks 表所有块的文本用当前模型重新 embedding 并原地更新。
 * 适用场景：存量向量由旧模型/旧配置算出（diag-embed.ts 判定不一致时执行）。
 * 免费档限流：批量 16 + 并发池 + 429 指数退避（embed.ts 内置）。
 * 幂等：重跑安全（覆盖写，文本未变则向量不变）。
 *
 * 用法：npx tsx scripts/reembed-vectors.ts
 */
async function main() {
  await ensureSchema();
  const rows = await pool.query('SELECT id, text FROM chunks ORDER BY id');
  const chunks = rows.rows as { id: number; text: string }[];
  console.log(`待重嵌入: ${chunks.length} 块`);

  const BATCH = 16;
  const CONCURRENCY = envPositive('EMBED_CONCURRENCY', 4);
  const batches: { id: number; text: string }[][] = [];
  for (let i = 0; i < chunks.length; i += BATCH) batches.push(chunks.slice(i, i + BATCH));

  let done = 0;
  const t0 = Date.now();
  await mapPool(batches, CONCURRENCY, async (batch) => {
    const vectors = await embed(batch.map((c) => c.text));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let j = 0; j < batch.length; j++) {
        await client.query('UPDATE chunks SET vector = $1::vector WHERE id = $2',
          [`[${vectors[j].join(',')}]`, batch[j].id]);
      }
      await client.query('COMMIT');
    } finally { client.release(); }
    done += batch.length;
    process.stdout.write(`\r  已重嵌入 ${done}/${chunks.length}`);
  });

  const ms = Date.now() - t0;
  const fingerprint = contentHash(String(chunks.length));
  console.log(`\n✅ 重嵌入完成（${(ms / 1000).toFixed(0)}s，指纹 ${fingerprint.slice(0, 8)}）`);
  console.log('建议重跑检索评测对比命中率: npx tsx scripts/eval-retrieval.ts');
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
