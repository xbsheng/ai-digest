import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ai-digest-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('../scripts/', import.meta.url), join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'astro.config.mjs'), "export default { base: '/ai-digest' };");
  const date = new Date().toISOString().slice(0, 10);
  const day = join(root, 'data', date.replaceAll('-', '/') + '.json');
  mkdirSync(dirname(day), { recursive: true });
  return {
    root, date, day,
    run(script, mock, args = []) {
      const preload = join(root, 'mock.mjs');
      writeFileSync(preload, `globalThis.fetch = ${mock.toString()};`);
      return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(root, 'scripts', script), ...args], {
        env: { PATH: process.env.PATH, REDDIT_CLIENT_ID: 'fixture', REDDIT_CLIENT_SECRET: 'fixture',
          AI_BASE_URL: 'https://ai.example.test', AI_API_KEY: 'fixture' },
        encoding: 'utf8',
      });
    },
  };
}

test('a complete upstream outage fails without changing the daily and seen files', (t) => {
  const f = fixture(t);
  const original = '{"items":[]}';
  writeFileSync(f.day, original);
  const seen = join(f.root, 'data', '_seen.json');
  writeFileSync(seen, '[]\n');
  const result = f.run('fetch.mjs', async () => new Response('unavailable', { status: 503 }));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /arxiv: HTTP 503/);
  assert.equal(readFileSync(f.day, 'utf8'), original);
  assert.equal(readFileSync(seen, 'utf8'), '[]\n');
});

test('authenticated Reddit and HN duplicates produce one new item, then zero on rerun', (t) => {
  const f = fixture(t);
  const mock = async (url, { headers }) => {
    const { hostname, pathname } = new URL(url);
    if (pathname === '/api/v1/access_token') return Response.json({ access_token: 'token' });
    if (hostname === 'oauth.reddit.com' && headers.Authorization === 'Bearer token') {
      return Response.json({ data: { children: [{ data: { title: 'Test AI!', permalink: '/r/test/1' } }] } });
    }
    if (hostname === 'hn.algolia.com') return Response.json({ hits: [{ title: 'Test AI', objectID: '1' }] });
    return new Response('unavailable', { status: 503 });
  };
  const first = f.run('fetch.mjs', mock);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /本次新增 1 条/);
  const items = JSON.parse(readFileSync(f.day, 'utf8')).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].source, 'reddit/r/MachineLearning');
  const second = f.run('fetch.mjs', mock);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /本次新增 0 条/);
  assert.deepEqual(JSON.parse(readFileSync(f.day, 'utf8')).items, items);
});

test('a non-array AI details response still produces a daily report and fallback page', (t) => {
  const f = fixture(t);
  writeFileSync(f.day, JSON.stringify({ items: [
    { title: 'Test AI', source: 'hackernews', url: 'https://example.test/article', score: 1, comments: 0 },
  ] }));
  const result = f.run('summarize.mjs', async (_url, { body }) => {
    const content = JSON.parse(body).response_format
      ? '{"details":{}}'
      : '## 今日要点\n\n- **Test AI**（HN）：测试 [原文](https://example.test/article)';
    return Response.json({ choices: [{ message: { content } }] });
  }, ['daily', f.date]);
  assert.equal(result.status, 0, result.stderr);
  const daily = readFileSync(join(f.root, 'src/content/daily', f.date.replaceAll('-', '/') + '.md'), 'utf8');
  const slug = daily.match(/\/ai-digest\/items\/([a-f0-9]+)\//)?.[1];
  assert.ok(slug, daily);
  assert.match(readFileSync(join(f.root, 'src/content/items', slug + '.md'), 'utf8'), /AI 详述未生成/);
});
