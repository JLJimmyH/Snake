// 組出要上傳到 Cloudflare 的 dist/：網站本身＋雲端筆記本的前端（含 Yjs）＋離線外殼。
// 只複製列出來的檔案，node_modules、測試、.env 之類的絕不會跟著出去。wrangler deploy／dev 會自動先跑這支。
import { cpSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { build } from 'esbuild';

const SITE = ['index.html', 'privacy.html', 'css', 'js'];
const CLOUD = ['manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
rmSync('dist', { recursive: true, force: true });
for (const path of SITE) cpSync(path, `dist/${path}`, { recursive: true });
for (const file of CLOUD) cpSync(`cloud/${file}`, `dist/${file}`);
await build({ entryPoints: ['js/cloud.js'], outfile: 'dist/cloud-assets/cloud.js', bundle: true, minify: true, format: 'esm', target: ['es2022'], sourcemap: true, logLevel: 'warning' });

// 這個標記讓前端知道自己是雲端版（js/cloud-api.js）。Access 擋著的網站，manifest 要帶 cookie 才抓得到
const html = readFileSync('dist/index.html', 'utf8').replace('<title>', `<meta name="snake-cloud" content="1">
<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">
<link rel="apple-touch-icon" href="icon-180.png">
<title>`);
writeFileSync('dist/index.html', html);

const BUILD = /<meta name="build" content="(\w+)">/.exec(html)[1];
const imports = Object.values(JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1]).imports).map(path => path.replace('./', '/'));
// cloud.js 已經包含的、只在打包時用到的不用存
const skip = /^\/js\/(cloud|cloud-model)\.js/;
const files = ['/', '/' + /href="(css\/style\.css\?v=\w+)"/.exec(html)[1], ...imports.filter(path => !skip.test(path)), `/cloud-assets/cloud.js?v=${BUILD}`, '/manifest.webmanifest', '/icon-192.png'];
for (const path of files.slice(1)) readFileSync('dist' + path.split('?')[0]);  // 少了任何一個就停下來
writeFileSync('dist/sw.js', readFileSync('cloud/sw.js', 'utf8').replace('__BUILD__', BUILD).replace('__FILES__', JSON.stringify(files)));
console.log(`dist/ ready: ${readdirSync('dist').join(', ')}（build ${BUILD}，離線外殼 ${files.length} 個檔案）`);
