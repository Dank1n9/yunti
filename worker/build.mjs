// 把 worker.template.js + page.html + admin.html 合成单文件 dist/worker.js
// 单文件方便本地 wrangler dev，也方便之后用 Cloudflare API 直接上传。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let out = readFileSync(join(here, 'src/worker.template.js'), 'utf8');

function inline(marker, file) {
  if (!out.includes(marker)) {
    console.error(`worker.template.js 里找不到占位符：${marker}`);
    process.exit(1);
  }
  const html = readFileSync(join(here, 'src', file), 'utf8');
  // JSON.stringify 之后把 </script 这类会提前闭合的序列转义掉
  const injected = JSON.stringify(html).replace(/<\/(script)/gi, '<\\/$1');
  out = out.replace(marker, injected);
}

inline("/*__PAGE_HTML__*/ ''", 'page.html');
inline("/*__ADMIN_HTML__*/ ''", 'admin.html');

mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist/worker.js'), out);
console.log(`worker/dist/worker.js  ${(out.length / 1024).toFixed(1)} KB`);
