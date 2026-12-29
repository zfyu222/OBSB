import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
await mkdir('.test-build', { recursive: true });
await build({ entryPoints: ['tests/browser-entry.mjs'], outfile: '.test-build/browser-host.js', bundle: true, format: 'esm', platform: 'browser' });
const bundle = await readFile('dist/obsb-tasks/main.js', 'utf8');
await writeFile('.test-build/production.html', `<!doctype html><meta charset="utf-8"><title>OBSB Tasks · production bundle fixture</title><link rel="stylesheet" href="../styles.css"><style>
:root{--interactive-accent:#526cd6;--text-on-accent:#ffffff;--text-normal:#1f2937;--text-muted:#64748b;--text-faint:#94a3b8;--text-error:#dc2626;--text-accent:#4258be;--background-primary:#ffffff;--background-secondary:#f5f6f9;--background-modifier-border:#e2e6ee;--background-modifier-hover:rgba(15,23,42,0.055);--background-modifier-active-hover:rgba(82,108,214,0.1);--font-ui-small:13px;--font-ui-medium:14px;--font-smallest:11.5px;--font-monospace:ui-monospace,SFMono-Regular,Menlo,monospace}
.theme-dark{--interactive-accent:#7b93f5;--text-on-accent:#0f172a;--text-normal:#e5e7eb;--text-muted:#9ca3af;--text-faint:#6b7280;--text-error:#f87171;--text-accent:#9bb0fa;--background-primary:#181a20;--background-secondary:#20232b;--background-modifier-border:#303542;--background-modifier-hover:rgba(255,255,255,0.065);--background-modifier-active-hover:rgba(123,147,245,0.16)}
*{box-sizing:border-box}html,body{height:100%;margin:0;font:13.5px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:var(--background-primary);color:var(--text-normal)}button,input,select,textarea{font:inherit;color:inherit}button{cursor:pointer}.obsb-tasks{height:100vh}
.fixture-theme-btn{position:fixed;left:12px;bottom:14px;z-index:200;height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--background-modifier-border);background:color-mix(in srgb,var(--background-primary) 92%,transparent);backdrop-filter:blur(10px);color:var(--text-muted);font-size:12px;box-shadow:0 4px 12px rgba(0,0,0,0.1)}
.fixture-theme-btn:hover{color:var(--text-normal)}
</style><body class="theme-light"><button type="button" class="fixture-theme-btn" id="fixtureThemeBtn">深色主题</button><script>
const b=document.getElementById('fixtureThemeBtn');
if(new URLSearchParams(location.search).get('theme')==='dark'){document.body.className='theme-dark';b.textContent='浅色主题';}
b.onclick=()=>{const d=document.body.classList.toggle('theme-dark');document.body.classList.toggle('theme-light',!d);b.textContent=d?'浅色主题':'深色主题';};
window.releaseBundle=${JSON.stringify(bundle).replace(/</g, '\\u003c')};
</script><script type="module" src="browser-host.js"></script></body>`);
console.log('Prepared .test-build/production.html using the exact release main.js');
