/* Versioned application shell only. Knowledge bodies live in IndexedDB, never duplicated here. */
const SHELL='clinical-shell-gemini-20261208-v5';
const ASSETS=['./','index.html','app.css','app.js','ie-guard.js','flowchart.js','hid-keyboard.js','hid-keyboard.css','downloads/%E7%97%85%E5%8E%86%E9%94%AE%E7%9B%98%E5%8A%A9%E6%89%8B.exe','downloads/Win7%E4%B8%B2%E5%8F%A3%E9%A9%B1%E5%8A%A8.inf','db.js','chunks.js','portable.js','search-core.js','search-worker.js','manifest.webmanifest','icons/icon.svg?v=20261111-white-plus','icons/icon-192.png?v=20261111-white-plus','icons/icon-512.png?v=20261111-white-plus','data/manifest.json','medication/core.js','medication/crypto.js','medication/seed.js','medication/hospital-drugs.js','medication/hospital-drugs.css','vendor/pinyin-pro.js','vendor/xlsx.full.min.js'];
self.addEventListener('install',e=>e.waitUntil((async()=>{const c=await caches.open(SHELL);await c.addAll(ASSETS);await self.skipWaiting();})()));
self.addEventListener('activate',e=>e.waitUntil((async()=>{for(const k of await caches.keys())if(k.startsWith('clinical-shell-')&&k!==SHELL)await caches.delete(k);await self.clients.claim();})()));
self.addEventListener('fetch',e=>{
 const u=new URL(e.request.url);if(u.origin!==location.origin||e.request.method!=='GET')return;
 if(e.request.mode==='navigate'){e.respondWith(fetch(e.request).then(async r=>{if(r.ok){const c=await caches.open(SHELL);await c.put('index.html',r.clone());}return r;}).catch(()=>caches.match('index.html')));return;}
 if(u.pathname.includes('/data/')&&!u.pathname.endsWith('/manifest.json'))return;
 e.respondWith((async()=>{const c=await caches.open(SHELL);try{const r=await fetch(e.request);if(r.ok)await c.put(e.request,r.clone());return r;}catch(err){const cached=await c.match(e.request)||await c.match(e.request,{ignoreSearch:true});if(cached)return cached;throw err;}})());
});
