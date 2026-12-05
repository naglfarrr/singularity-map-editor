// 只有立面图的家具在假俯视里不能补一块整脚印的顶面。
// 这里直接调用 drawVolumeObject，确认占位顶图/没有顶图时走 billboard：
// 立面按内容比例画、底边贴 base、不再画整块底色顶面；有真顶图时仍是原来的盒子。
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-volume-frontonly-'));
const bundle = join(temp, 'volume.cjs');
await build({
  stdin: { contents: `export * from './src/scene/volume';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const api = createRequire(import.meta.url)(bundle);
after(() => rm(temp, { recursive: true, force: true }));

const img = (w, h, tag) => ({ naturalWidth: w, naturalHeight: h, width: w, height: h, tag });

/** drawTextureRect 有源裁剪时用九参数 drawImage，没有时用五参数；测试只关心目标矩形。 */
function destOf(args) {
  return args.length === 9
    ? { x: args[5], y: args[6], w: args[7], h: args[8] }
    : { x: args[1], y: args[2], w: args[3], h: args[4] };
}

function recorder() {
  const state = { globalAlpha: 1, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1 };
  const stack = [];
  const calls = { fillRect: [], strokeRect: [], drawImage: [] };
  const ctx = new Proxy(state, {
    get(t, p) {
      if (p === 'save') return () => stack.push({ ...t });
      if (p === 'restore') return () => { if (stack.length) Object.assign(t, stack.pop()); };
      if (p === 'fillRect') return (...args) => calls.fillRect.push({ style: t.fillStyle, alpha: t.globalAlpha, args });
      if (p === 'strokeRect') return (...args) => calls.strokeRect.push({ style: t.strokeStyle, args });
      if (p === 'drawImage') return (...args) => calls.drawImage.push({ alpha: t.globalAlpha, args });
      if (p === 'createLinearGradient') return () => ({ addColorStop() {} });
      if (p in t) return t[p];
      return () => undefined;
    },
    set(t, p, v) { t[p] = v; return true; },
  });
  return { ctx, calls };
}

const bench = {
  id: 'bench', kind: 'object', x: 2, y: 2, w: 2, h: 1, name: '长椅', height: 1, artHeight: 1,
  color: '#b08968', icon: '', states: ['默认'], state: 0, notes: '', hidden: false, secrets: [], media: [],
};

// 2×1 脚印、artHeight=1：base=96，脚印宽=64，立面高=32，旧顶面会画成 [64,32,64,32]。
const BASE = 96;
const OLD_ROOF = { x: 64, y: 32, w: 64, h: 32 };

test('顶图是 1×1 占位时，只画 billboard，不补整脚印顶面', () => {
  const placeholder = img(1, 1, 'placeholder');
  const front = img(100, 50, 'front');
  const { ctx, calls } = recorder();
  api.drawVolumeObject(ctx, bench, false, 1, 1,
    { mediaId: 'blank-top', frontMediaId: 'front-art' },
    (id) => id === 'blank-top' ? placeholder : id === 'front-art' ? front : null);

  const fronts = calls.drawImage.filter((c) => c.args[0] === front);
  assert.equal(fronts.length, 1, '立面图要画出来');
  const { x, y, w, h } = destOf(fronts[0].args);
  assert.equal(y + h, BASE, '立面底边贴在脚印底边');
  assert.ok(Math.abs(w / h - 2) < 1e-6, '立面按内容比例缩放，不是拉满整块正面');
  assert.ok(Math.abs(x + w / 2 - (64 + 32)) < 1e-6, '水平居中在脚印里');

  assert.ok(!calls.fillRect.some((c) =>
    c.style === '#b08968' && c.args[2] === OLD_ROOF.w && c.args[3] === OLD_ROOF.h),
  '不能再用物件底色铺整块顶面');

  const lip = calls.fillRect.find((c) => c.args[2] === w && c.args[3] < 6 && c.args[1] < y);
  assert.ok(lip, '顶上加一条很薄的厚度条');
});

test('标了 topMissing、顶图加载不到时也走 billboard', () => {
  const front = img(100, 50, 'front');
  const { ctx, calls } = recorder();
  api.drawVolumeObject(ctx, bench, false, 1, 1,
    { mediaId: 'missing-top', frontMediaId: 'front-art', topMissing: true },
    (id) => id === 'front-art' ? front : null);

  assert.equal(calls.drawImage.filter((c) => c.args[0] === front).length, 1);
  assert.ok(!calls.fillRect.some((c) =>
    c.style === '#b08968' && c.args[2] === OLD_ROOF.w && c.args[3] === OLD_ROOF.h));
});

test('有真实顶图时仍按原来的体积盒子画：顶面和立面都要有', () => {
  const top = img(100, 50, 'top');
  const front = img(100, 50, 'front');
  const { ctx, calls } = recorder();
  api.drawVolumeObject(ctx, bench, false, 1, 1,
    { mediaId: 'real-top', frontMediaId: 'front-art' },
    (id) => id === 'real-top' ? top : id === 'front-art' ? front : null);

  assert.ok(calls.fillRect.some((c) =>
    c.style === '#b08968' && c.args[0] === OLD_ROOF.x && c.args[1] === OLD_ROOF.y
      && c.args[2] === OLD_ROOF.w && c.args[3] === OLD_ROOF.h),
  '真顶图物件还该有整块顶面');
  assert.equal(calls.drawImage.filter((c) => c.args[0] === top).length, 1);
  assert.equal(calls.drawImage.filter((c) => c.args[0] === front).length, 1);
});

test('完全没贴图的色块盒保持原样', () => {
  const { ctx, calls } = recorder();
  api.drawVolumeObject(ctx, bench, false, 1, 1, undefined, () => null);
  assert.ok(calls.fillRect.some((c) =>
    c.style === '#b08968' && c.args[2] === OLD_ROOF.w && c.args[3] === OLD_ROOF.h),
  '没有立面可画时仍是原来的色块体积');
});
