// 属性检定口径：与旧 webRoomCheck 一致，主持端只负责生成骰点。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-dice-'));
const bundle = join(temp, 'dice.cjs');
await build({
  stdin: { contents: `export * from './src/rules/dice';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
after(() => rm(temp, { recursive: true, force: true }));
const api = createRequire(import.meta.url)(bundle);

test('D20：区值 + 骰点 ≥ 20；1 / 20 是自然极值', () => {
  const at = (raw, rolls, effect = 'normal') => api.resolveAttributeCheck(raw, 20, effect, rolls);
  assert.equal(api.checkThreshold(60, 20), 8);
  assert.equal(at(60, [7]).segment, 'failure');
  assert.equal(at(60, [8]).segment, 'success');
  assert.equal(at(60, [1]).segment, 'critical-failure');
  assert.equal(at(60, [20]).segment, 'critical-success');
  assert.equal(at(60, [8]).total, 8 + 12);
});

test('D100：原始属性直接加；1–5 大失败、96–99 大成功、100 是 ???', () => {
  const at = (raw, rolls) => api.resolveAttributeCheck(raw, 100, 'normal', rolls);
  assert.equal(api.checkThreshold(60, 100), 40);
  assert.equal(at(60, [39]).segment, 'failure');
  assert.equal(at(60, [40]).segment, 'success');
  assert.equal(at(60, [5]).segment, 'critical-failure');
  assert.equal(at(60, [96]).segment, 'critical-success');
  assert.equal(at(60, [100]).segment, 'unknown');
  assert.equal(at(60, [40]).total, 40 + 60);
});

test('优势取高、劣势取低；记录保留两颗骰', () => {
  const adv = api.resolveAttributeCheck(60, 20, 'advantage', [5, 18]);
  assert.equal(adv.used, 18);
  assert.deepEqual(adv.rolls, [5, 18]);
  const dis = api.resolveAttributeCheck(60, 20, 'disadvantage', [5, 18]);
  assert.equal(dis.used, 5);
  assert.equal(dis.segment, 'failure');
});

test('crypto 骰点始终落在面数范围内', () => {
  for (const sides of [4, 6, 8, 10, 12, 20, 100]) {
    for (let i = 0; i < 50; i++) {
      const v = api.rollDie(sides);
      assert.ok(v >= 1 && v <= sides, `${v} 不在 d${sides}`);
    }
  }
});
