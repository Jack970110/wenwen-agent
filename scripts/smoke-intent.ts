import { retrieve } from '../src/rag/retrieve.js';
import { understandQuery } from '../src/rag/decompose.js';
import 'dotenv/config';

/** global 意图冒烟：验证摘要层候选合并进精排链路（临时脚本，验证后可删） */
async function main() {
  const q = process.argv[2] || '赵玖的性格成长弧线是怎样的？';
  const u = await understandQuery(q, { decompose: false });
  console.log('intent:', u.intent);
  const r = await retrieve(q, 3, undefined, u.intent);
  for (const c of r) console.log(`L${c.level}`, c.chapter, '| reranked:', c.reranked, '| score:', (c.rerankScore ?? c.vectorScore).toFixed(3));
}
main();
