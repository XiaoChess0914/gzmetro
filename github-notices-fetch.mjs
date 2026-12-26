import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { __test } from './_worker.js';

const DEFAULT_IMPORT_URL = 'https://gzmetro-live-0914.pages.dev/api/notices/import';

function localEnv() {
  const dataText = fs.readFileSync(new URL('./data.json', import.meta.url), 'utf8');
  return {
    ASSETS: {
      fetch: async (input) => {
        const raw = typeof input === 'string' ? input : String((input && input.url) || input);
        const u = new URL(raw, 'https://github-actions.local/');
        if (u.pathname.endsWith('/data.json')) {
          return new Response(dataText, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
        }
        return new Response('not found', { status: 404 });
      },
    },
    NOTICE_LIST_TIMEOUT_MS: process.env.NOTICE_LIST_TIMEOUT_MS || '20000',
    NOTICE_DETAIL_TIMEOUT_MS: process.env.NOTICE_DETAIL_TIMEOUT_MS || '15000',
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || '',
  };
}

export async function run(opts = {}) {
  const secret = String(opts.secret || process.env.NOTICE_IMPORT_SECRET || '').trim();
  if (!secret) throw new Error('缺少 NOTICE_IMPORT_SECRET（请检查 GitHub Actions secret）');
  const importUrl = String(opts.importUrl || process.env.NOTICE_IMPORT_URL || DEFAULT_IMPORT_URL).trim();
  if (!/^https?:\/\//.test(importUrl)) throw new Error('NOTICE_IMPORT_URL 必须是 http(s) 地址');

  const env = localEnv();
  const request = new Request('https://github-actions.local/notices', { headers: { 'User-Agent': 'gzmetro-github-actions' } });
  const crawl = await __test.crawlNotices(env, request);
  if (crawl.listError) throw new Error('官方公告列表抓取失败：' + crawl.listError);
  if (crawl.links && !crawl.detailRows) throw new Error('官方公告正文全部抓取失败');
  if (!crawl.items.length) {
    return { skipped: true, count: 0, links: crawl.links, detailRows: crawl.detailRows, reason: '没有匹配到当前公告，保留 D1 上次结果' };
  }

  const res = await fetch(importUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + secret,
      'User-Agent': 'gzmetro-github-actions',
    },
    body: JSON.stringify({ source: 'github-actions', items: crawl.items }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok || !data || data.ok !== true) {
    throw new Error('导入 Pages 失败 HTTP ' + res.status + ' ' + text.slice(0, 200));
  }
  return { skipped: false, count: data.count, received: data.received, written: data.written, links: crawl.links, detailRows: crawl.detailRows };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  run()
    .then((result) => console.log('NOTICES_IMPORTED ' + JSON.stringify(result)))
    .catch((err) => {
      console.error('NOTICES_IMPORT_FAILED ' + String((err && err.message) || err));
      process.exit(1);
    });
}
