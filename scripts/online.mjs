// 线上带团：一台机器起转发服务器，顺便把编辑器页面发给玩家。
// 玩法：主持人双击启动 → 浏览器打开本机地址 → 开线上房间 → 把房间码/玩家链接发给玩家（别的电脑也能开）。
import { build } from 'esbuild';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { networkInterfaces } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const port = Number(argOf('port', process.env.PORT ?? 8787));
const htmlArg = argOf('html', process.env.APP_HTML ?? join(root, 'release-build', 'index.html'));
const htmlPath = resolve(process.cwd(), htmlArg);
const skipOpen = process.argv.includes('--no-open');

const exists = async (p) => access(p).then(() => true, () => false);
// 仓库里第一次 npm run online 时还没有构建产物：顺手建一次，省得人先猜要跑什么。
if (!await exists(htmlPath)) {
  console.log('还没构建过页面，先跑一次 npm run build:single…');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const built = spawnSync(npm, ['run', 'build:single'], { cwd: root, stdio: 'inherit' });
  if (built.status !== 0 || !await exists(htmlPath)) {
    console.error(`构建没成。手动跑 npm run build:single 后重试（现在找的是 ${htmlPath}）。`);
    process.exit(1);
  }
}

// 把 server/ 打成一个临时 Node 包再跑，省得另配一套构建。
const temp = await mkdtemp(join(tmpdir(), 'ts-online-run-'));
const bundle = join(temp, 'server.cjs');
await build({
  entryPoints: [join(root, 'server/index.ts')],
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const { startServer } = createRequire(import.meta.url)(bundle);
const server = await startServer({ port, host: '0.0.0.0', appHtmlPath: htmlPath });

// 局域网地址：玩家用这个打开玩家链接。
const lan = Object.values(networkInterfaces()).flat()
  .filter((n) => n && n.family === 'IPv4' && !n.internal)
  .map((n) => n.address);
const host = `http://${lan[0] ?? '127.0.0.1'}:${server.port}`;

console.log('');
console.log(`  线上带团已启动：${host}`);
console.log(`  主持人：在浏览器打开上面这个地址 → 「线上房间」→ 开一个线上房间`);
console.log(`  玩家  ：主持人在「线上房间」里发房间码或玩家链接，在别的电脑/手机上打开就能进`);
if (lan.length > 1) console.log(`  （这台机器还有：${lan.slice(1).map((ip) => `http://${ip}:${server.port}`).join('  ')}）`);
console.log('  关掉：Ctrl+C');
console.log('');

if (!skipOpen) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', host] : [host];
  try { spawn(opener, args, { detached: true, stdio: 'ignore' }).unref(); } catch { /* 打不开就算了，用户可以自己点链接 */ }
}

const stop = async () => {
  await server.close();
  await rm(temp, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
