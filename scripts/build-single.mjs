// Windows 的 npm 脚本不认 `SINGLE=1 vite build`，用 Node 设环境变量再调 Vite。
// 保持单文件发布包的生成入口跨平台一致。
process.env.SINGLE = '1';
const { build } = await import('vite');
await build({ build: { outDir: 'release-build' } });
