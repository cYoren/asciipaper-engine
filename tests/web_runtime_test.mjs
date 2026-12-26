// Browser checks for wallpapers/lib/asciipaper.js outcome honesty (issue #16).
// No npm packages. Run through tests/test_web_runtime.py, which skips when Chromium or Node is missing.
import {createServer} from 'node:http';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {resolve, dirname, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = process.env.RUNTIME || resolve(ROOT, 'wallpapers/lib/asciipaper.js');
const CHROMIUM = process.env.CHROMIUM || 'chromium';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAXklEQVR4nBXKMQEEMQgAsCqpEpSghPFVoAQlGLpPh2w55/y+S5AUzbCccwWCpGiGvS+EQJAUzbDxQgoESdEMmy+UQJAUzbD1QgsESdEM2y+MQJAUzbDzwgoESdEMyx+KIpRB7zLdVgAAAABJRU5ErkJggg==', 'base64');

const GOOD = `vec4 cell(vec2 uv){float l=.5+.5*sin(u_time+uv.x*6.0);return vec4(vec3(l),l);}`;
const MEDIA_SHADER = `uniform sampler2D media;uniform vec2 mediaSize;vec4 cell(vec2 uv){vec4 c=texture2D(media,uv);return vec4(c.rgb,c.r*0.7+0.3);}`;
const PLAIN = `vec4 cell(vec2 uv){return vec4(1.0,1.0,1.0,0.5);}`;
const COORDS = `// defaults: {"kept":0.2,"gone":0}\nuniform float kept;uniform float gone;uniform float removed;\nvec4 cell(vec2 uv){return vec4(1.0,1.0,1.0,clamp(kept*0.5+gone*0.5+removed*0.5,0.0,1.0));}`;
const look = {charset:' .:-=+*#%@', cell:8, aspect:.55, background:'#000000', uniforms:{speed:1}};

async function startImageServer(withCors) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'image/png');
    if (withCors) res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(PNG);
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return server;
}

const corsServer = await startImageServer(false);
const corsPort = corsServer.address().port;
const specs = {
  '/specs/good.json': {title:'Good', shader:GOOD, charset:' .:-=+*#%@', cell:8, aspect:.55, background:'#000000', uniforms:{speed:1}},
  '/specs/media.json': {title:'Media', media:'/image.png', shader:MEDIA_SHADER, ...look},
  '/specs/media-a.json': {title:'Media A', media:'/image.png', shader:MEDIA_SHADER, ...look},
  '/specs/media-b.json': {title:'Media B', media:'/image.png?v=2', shader:MEDIA_SHADER, ...look},
  '/specs/plain.json': {title:'Plain', shader:PLAIN, ...look},
  ...Object.fromEntries(['2588', '2587', '258c', '2595', '2598', '259a', '259f'].map(code => [`/specs/block-${code}.json`,
    {title:'Block', shader:PLAIN, ...look, charset:String.fromCodePoint(parseInt(code, 16)).repeat(2), cell:10, aspect:.3}])),
  '/specs/plain-scene.json': {title:'Plain', scene:'flow', shader:PLAIN, ...look},
  '/specs/broken-glsl.json': {title:'Broken', shader:'vec4 cell(vec2 uv){ this is not glsl }', ...look},
  '/specs/missing-media.json': {title:'Missing', media:'/missing.png', shader:MEDIA_SHADER, ...look},
  '/specs/cors-media.json': {title:'Cors', media:`http://127.0.0.1:${corsPort}/image.png`, shader:MEDIA_SHADER, ...look},
  '/specs/missing-shader.json': {title:'No Shader', shader:'/missing.glsl', ...look},
};

const fixture = `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#000}canvas{display:block;width:320px;height:180px}</style>
<script>
window.__asciipaperThumbnail=true;
window.__errors=[];
addEventListener('error', e => window.__errors.push(String(e.message || (e.error && e.error.message) || e.error || 'error')));
let queue=[], clock=1000;
performance.now=()=>clock;
const step = ms => { clock += ms; const now = queue; queue = []; for (const f of now) f(clock); };
</script>
<script src="/asciipaper.js"></script>
<script>
const nativeReport = window.reportError ? window.reportError.bind(window) : e => setTimeout(() => { throw e; });
window.__reported = [];
window.reportError = error => { window.__reported.push(String((error && error.message) || error)); nativeReport(error); };
window.requestAnimationFrame = f => { queue.push(f); return queue.length; };
window.cancelAnimationFrame = () => {};
window.__step = step;
</script>`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/preview') {
      res.setHeader('Content-Type', 'text/html');
      res.end(fixture);
      return;
    }
    if (url.pathname === '/asciipaper.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await readFile(RUNTIME));
      return;
    }
    if (url.pathname === '/media.glsl') {
      res.setHeader('Content-Type', 'text/plain');
      res.end(await readFile(resolve(ROOT, 'wallpapers/lib/media.glsl')));
      return;
    }
    if (url.pathname === '/image.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(PNG);
      return;
    }
    if (url.pathname === '/specs/coords.json') {
      const state = url.searchParams.get('state');
      const body = {title:'Coords', shader:COORDS, charset:' @', cell:8, aspect:.55, background:'#000000',
        uniforms: state === '2' ? {} : {kept:0.8, gone:0.4, removed:0.7}};
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
      return;
    }
    if (specs[url.pathname]) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(specs[url.pathname]));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(resolve('/tmp/opencode/', 'web-runtime-test-'));
let browser, ws;
const errors = [];
try {
  browser = spawn(CHROMIUM, ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'], {stdio:['ignore', 'ignore', 'pipe']});
  const endpoint = await new Promise((ok, no) => {
    let log = '';
    const timer = setTimeout(() => no(Error('Chromium startup timed out')), 15000);
    browser.stderr.on('data', b => {
      log += b;
      const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); ok(match[1]); }
    });
    browser.once('error', e => { clearTimeout(timer); no(e); });
  });
  const pages = await (await fetch('http://' + new URL(endpoint).host + '/json/list')).json();
  ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 30000);
    pending.set(id, {resolve, reject, timer});
    ws.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  // A headless page may count as hidden, and the renderer refuses to save an image from a hidden page.
  await call('Emulation.setFocusEmulationEnabled', {enabled: true});
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', {width: 640, height: 360, deviceScaleFactor: 1, mobile: false});

  const tests = [
    ['spec and shader HTTP errors are clear', `(async()=>{
      const url = ${JSON.stringify(base)};
      let specError = 'resolved';
      try { await asciipaper.load(url + '/specs/missing-spec.json'); } catch (e) { specError = String(e.message || e); }
      if (!/404/.test(specError) || !/spec/i.test(specError)) throw Error('unclear spec error: ' + specError);
      let shaderError = 'resolved';
      try { await asciipaper.load(url + '/specs/missing-shader.json'); } catch (e) { shaderError = String(e.message || e); }
      if (!/404/.test(shaderError) || !/shader/i.test(shaderError)) throw Error('unclear shader error: ' + shaderError);
      return true;
    })()`],
    ['missing and cross-origin media reject visibly', `(async()=>{
      let missing = 'resolved';
      try { await asciipaper.load('/specs/missing-media.json'); } catch (e) { missing = String(e.message || e); }
      if (!/media failed/i.test(missing)) throw Error('missing media did not reject: ' + missing);
      if (document.querySelectorAll('#asciipaper-media').length) throw Error('failed media element left in DOM');
      let cors = 'resolved';
      try { await asciipaper.load('/specs/cors-media.json'); } catch (e) { cors = String(e.message || e); }
      if (!/media failed/i.test(cors)) throw Error('cross-origin media did not reject: ' + cors);
      if (document.querySelectorAll('#asciipaper-media').length) throw Error('failed media element left in DOM');
      return true;
    })()`],
    ['tainted media logs an error and stops the heartbeat', `(async()=>{
      const img = document.createElement('img');
      Object.assign(img, {id:'asciipaper-media', hidden:true, src:'http://127.0.0.1:${corsPort}/image.png'});
      document.body.append(img);
      await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(Error('image did not load')); });
      asciipaper.spec({media:true, glsl:${JSON.stringify(MEDIA_SHADER)}, charset:' .:-=+*#%@'});
      window.__step(33); window.__step(33); window.__step(33);
      if (asciipaper.beat !== 0) throw Error('heartbeat advanced while nothing drew: ' + asciipaper.beat);
      if (!window.__reported.some(e => /media cannot be read/i.test(e)))
        throw Error('taint error not reported: ' + JSON.stringify(window.__reported));
      if (window.__reported.filter(e => /media cannot be read/i.test(e)).length !== 1) throw Error('one problem was reported on every frame');
      return true;
    })()`],
    ['missing WebGL context throws a clear error and cleans up', `(async()=>{
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = () => null;
      let message = 'no error';
      try { asciipaper.ascii({glsl:'vec4 cell(vec2 uv){return vec4(0.0);}'}); }
      catch (e) { message = String(e.message || e); }
      finally { HTMLCanvasElement.prototype.getContext = original; }
      if (!/WebGL is unavailable/i.test(message)) throw Error('unclear WebGL error: ' + message);
      if (document.querySelectorAll('canvas').length) throw Error('failed canvas left in DOM');
      return true;
    })()`],
    ['empty charset and numeric config follow engine limits', `(async()=>{
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'width:320px;height:180px;display:block';
      document.body.append(canvas);
      const scene = asciipaper.ascii({canvas, charset:'', glsl:'vec4 cell(vec2 uv){return vec4(0.5);}',
        cell:0, aspect:-1, maxCells:0, period:0, pace:0, time:0, fill:5, weight:5000});
      window.__step(1000/30); window.__step(1000/30);
      if (!Number.isFinite(scene.time) || scene.time <= 0) throw Error('period/pace produced bad time: ' + scene.time);
      if (scene.time > 0.02) throw Error('pace was not clamped to 0.05: ' + scene.time);
      if (!(scene.cols >= 2 && scene.rows >= 2)) throw Error('grid collapsed: ' + scene.cols + 'x' + scene.rows);
      scene.destroy();
      return true;
    })()`],
    ['one live scene tears down on reload', `(async()=>{
      const first = await asciipaper.load('/specs/media.json');
      const firstCanvas = document.querySelector('canvas');
      const firstMedia = document.getElementById('asciipaper-media');
      if (typeof first.destroy !== 'function') throw Error('scene has no destroy method');
      window.__step(33);
      const before = first.time;
      const second = await asciipaper.load('/specs/media.json');
      if (document.querySelectorAll('#asciipaper-media').length !== 1)
        throw Error('media elements: ' + document.querySelectorAll('#asciipaper-media').length);
      if (document.querySelectorAll('canvas').length !== 1)
        throw Error('canvases: ' + document.querySelectorAll('canvas').length);
      if (document.body.contains(firstCanvas)) throw Error('old canvas still in DOM');
      if (document.body.contains(firstMedia)) throw Error('old media still in DOM');
      window.__step(33); window.__step(33);
      if (first.time !== before) throw Error('old scene kept drawing: ' + before + ' -> ' + first.time);
      if (!(second.time > 0)) throw Error('new scene did not draw');
      let rejected = false;
      try { await first.capture(); } catch (e) { rejected = true; }
      if (!rejected) throw Error('destroyed scene still captures');
      return true;
    })()`],
    ['live is set only after a successful compile', `(async()=>{
      let failed = false;
      try { await asciipaper.load('/specs/broken-glsl.json'); } catch (e) { failed = true; }
      if (!failed) throw Error('broken shader loaded');
      if (await asciipaper.patch('/specs/broken-glsl.json'))
        throw Error('patch reported success after a failed compile');
      return true;
    })()`],
    ['patch rejects media and scene changes and resets removed uniforms', `(async()=>{
      const scene = await asciipaper.load('/specs/coords.json?state=1');
      window.__step(33);
      if (scene.uniforms.kept !== 0.8 || scene.uniforms.removed !== 0.7)
        throw Error('initial uniforms wrong: ' + JSON.stringify(scene.uniforms));
      if (!await asciipaper.patch('/specs/coords.json?state=2')) throw Error('uniform-only patch refused');
      window.__step(33);
      if (scene.uniforms.kept !== 0.2) throw Error('removed uniform did not return to default: ' + scene.uniforms.kept);
      if ('removed' in scene.uniforms) throw Error('removed uniform persisted in scene.uniforms');
      await asciipaper.load('/specs/media-a.json');
      if (await asciipaper.patch('/specs/media-b.json')) throw Error('patch accepted a different media file');
      await asciipaper.load('/specs/plain.json');
      if (await asciipaper.patch('/specs/plain-scene.json')) throw Error('patch accepted a different scene');
      return true;
    })()`],
    ['a file read from disk has status 0 and still loads', `(async()=>{
      const real = window.fetch;
      window.fetch = async (...args) => { const r = await real(...args); return {ok:false, status:0, json:() => r.json(), text:() => r.text()}; };
      try { await asciipaper.load('/specs/good.json'); } finally { window.fetch = real; }
      return true;
    })()`],
    ['block characters fill their part of the cell, whatever the font', `(async()=>{
      for (const [name, part] of Object.entries({2588:1, 2587:.875, '258c':.5, 2595:.125, 2598:.25, '259a':.5, '259f':.75})) {
        await asciipaper.load('/specs/block-' + name + '.json');
        const shot = asciipaper.capture(); window.__step(33);
        const image = await createImageBitmap(await shot), c = document.createElement('canvas');
        c.width = image.width; c.height = image.height;
        const g = c.getContext('2d'); g.drawImage(image, 0, 0);
        const px = g.getImageData(0, 0, c.width, c.height).data;
        let sum = 0; for (let i = 0; i < px.length; i += 4) sum += px[i];
        const light = sum / (px.length / 4) / 255;
        if (Math.abs(light - part) > (part === 1 ? .002 : .02)) throw Error(name + ' covers ' + light + ' of its cell, not ' + part);
      }
      return true;
    })()`],
    ['one bad frame does not stop the wallpaper', `(async()=>{
      await asciipaper.load('/specs/good.json');
      window.__step(33);
      const draw = WebGLRenderingContext.prototype.drawArrays, before = asciipaper.beat;
      WebGLRenderingContext.prototype.drawArrays = () => { throw Error('hiccup'); };
      window.__step(33);
      WebGLRenderingContext.prototype.drawArrays = draw;
      if (asciipaper.beat !== before) throw Error('a failed frame counted as healthy');
      window.__step(33);
      if (asciipaper.beat <= before) throw Error('the wallpaper never came back');
      return true;
    })()`],
    ['capture times out, restores paused, and normal capture works', `(async()=>{
      await asciipaper.load('/specs/good.json');
      window.__step(33);
      asciipaper.set({paused:true});
      const pending = asciipaper.capture();
      const outcome = await Promise.race([
        pending.then(() => ({ok:true}), e => ({error:String(e.message || e)})),
        new Promise(ok => setTimeout(() => ok({hung:true}), 12000)),
      ]);
      if (outcome.hung) throw Error('capture hung');
      if (!/timed out/i.test(outcome.error || '')) throw Error('unexpected capture result: ' + JSON.stringify(outcome));
      if (!asciipaper.options.paused) throw Error('paused was not restored after timeout');
      const again = asciipaper.capture();
      window.__step(33);
      const blob = await again;
      if (!blob || !blob.size) throw Error('capture returned no image');
      if (!asciipaper.options.paused) throw Error('paused was not restored after capture');
      return true;
    })()`],
  ];

  const failures = [];
  for (const [name, expression] of tests) {
    try {
      await call('Page.navigate', {url: base + '/preview'});
      for (let i = 0; i < 100; i++) {
        const ready = await evaluate('document.readyState');
        if (ready === 'complete' && await evaluate('typeof window.__step === "function"')) break;
        await new Promise(r => setTimeout(r, 20));
      }
      await evaluate(expression);
      console.log('PASS', name);
    } catch (error) {
      failures.push(name + ': ' + String(error));
      console.log('FAIL', name, String(error));
    }
  }
  if (failures.length) throw Error(failures.join('\n'));
  if (errors.length) console.log('browser exceptions:', errors.length);
} finally {
  ws?.close();
  browser?.kill();
  server.closeAllConnections(); server.close();
  corsServer.closeAllConnections(); corsServer.close();
  if (browser) await new Promise(ok => { if (browser.exitCode !== null) ok(); else browser.once('exit', ok); });
  await rm(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
}
