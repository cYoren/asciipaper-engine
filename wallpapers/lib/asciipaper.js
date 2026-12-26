// asciipaper runtime: frame pacing, pointer input, host settings and a GPU ASCII renderer.
// The asciipaper host (and Lively export) injects this file before the page runs, with the user's
// settings in window.__asciipaperOptions. Pages include it too so they also work in a plain browser;
// the second load is a no-op. Docs: ../../README.md#write-your-own
(() => {
  if (window.asciipaper?.ascii) return;
  const here = document.currentScript?.src || location.href;   // lib/ (for media.glsl)

  const options = Object.assign({fps: 30, idleFps: 20, quality: 1, pointer: 1, speed: .7, clicks: false, paused: false},
                                window.__asciipaperOptions);
  const pointer = {x: .5, y: .5, vx: 0, vy: 0, down: false, inside: false, moved: -1e9, clicks: []};
  // Host-fed reactivity (audio level, tilt): a host page or app posts {type:'paper-reactive'}; with
  // no host both stay 0 and shaders that read them render as if the feature were off.
  const reactive = {x: 0, y: 0, audio: 0};
  addEventListener('message', e => {
    if (e.source !== parent || e.data?.type !== 'paper-reactive') return;
    for (const k of ['x', 'y', 'audio']) reactive[k] = Math.max(k === 'audio' ? 0 : -2, Math.min(k === 'audio' ? 1 : 2, Number(e.data[k]) || 0));
  });

  // ---- Frame pacing. Pages keep calling requestAnimationFrame as usual; callbacks run at `fps`
  // while the pointer is active, `idleFps` otherwise, and not at all while paused. When idle we wait
  // on a timer (instead of skipping vsyncs), so a 120 Hz monitor costs no more than a 60 Hz one.
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  const callbacks = new Map();
  let nextId = 1, timer = 0, pending = 0, last = 0;
  const active = () => performance.now() - pointer.moved < 2000;
  const rate = () => active() ? options.fps : options.idleFps;
  function flush(now) {
    pending = 0;
    if (document.hidden || options.paused) return;
    last = now;
    const run = [...callbacks.values()]; callbacks.clear();
    for (const callback of run) try { callback(now); } catch (error) { reportError(error); }
  }
  // WebKit dispatches pointer events only at rendering updates, so while the pointer is active we
  // tick every vsync (callbacks still run at `fps`); on the timer alone most pointermoves are dropped.
  function tick(now) {
    pending = 0;
    if (now - last >= 1000 / rate() - 2) flush(now); else schedule();
  }
  function schedule() {
    if (timer || pending || document.hidden || options.paused || !callbacks.size) return;
    if (active()) { pending = nativeRaf(tick); return; }
    const wait = last + 1000 / rate() - performance.now();
    const go = () => { timer = 0; pending = nativeRaf(flush); };
    if (wait > 0) timer = setTimeout(go, wait); else go();
  }
  function reschedule() {
    clearTimeout(timer); timer = 0;
    if (pending) nativeCancel(pending); pending = 0;
    const el = document.getElementById('asciipaper-media');
    if (el?.pause) {
      if (document.hidden || options.paused) el.pause(); else el.play().catch(() => {});
    }
    schedule();
  }
  addEventListener('visibilitychange', reschedule);
  window.requestAnimationFrame = callback => { const id = nextId++; callbacks.set(id, callback); schedule(); return id; };
  window.cancelAnimationFrame = id => { callbacks.delete(id); };

  // ---- Pointer state, for shaders and scripts. Coordinates are 0..1 from the top left.
  addEventListener('pointermove', e => {
    const now = performance.now(), dt = Math.max(.001, (now - pointer.moved) / 1000);
    const x = e.clientX / innerWidth, y = e.clientY / innerHeight;
    if (dt < .25) { pointer.vx += ((x - pointer.x) / dt - pointer.vx) * .5; pointer.vy += ((y - pointer.y) / dt - pointer.vy) * .5; }
    const wasIdle = now - pointer.moved >= 2000;
    Object.assign(pointer, {x, y, inside: true, moved: now});
    if (wasIdle) reschedule();                          // wake from idle rate right away
  }, {capture: true, passive: true});
  addEventListener('pointerdown', e => {
    pointer.down = true;
    pointer.clicks.unshift({x: e.clientX / innerWidth, y: e.clientY / innerHeight, time: performance.now()});
    pointer.clicks.length = Math.min(pointer.clicks.length, 8);
  }, {capture: true, passive: true});
  addEventListener('pointerup', () => { pointer.down = false; }, {capture: true, passive: true});
  addEventListener('pointerout', e => {
    if (!e.relatedTarget) { pointer.inside = pointer.down = false; pointer.vx = pointer.vy = 0; }
  }, {capture: true, passive: true});

  // ---- Host settings. `quality` scales devicePixelRatio, so canvases that follow it render fewer pixels.
  const dprDescriptor = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  const realDpr = () => dprDescriptor?.get ? dprDescriptor.get.call(window) : dprDescriptor?.value || 1;
  let configuredDpr = null;
  function set(next) {
    Object.assign(options, next);
    options.fps = Math.max(1, Math.min(60, Number(options.fps) || 30));
    options.idleFps = Math.max(1, Math.min(options.fps, Number(options.idleFps) || options.fps));
    options.quality = Math.max(.5, Math.min(2, Number(options.quality) || 1));
    options.pointer = Math.max(0, Math.min(2, Number(options.pointer) || 0));
    options.speed = Math.max(.1, Math.min(2, Number(options.speed) || 1));   // calm < 1 < lively
    options.paused = !!options.paused;
    options.clicks = !!options.clicks;   // click effects (ripples) are opt-in
    const dpr = realDpr() * options.quality;
    if (dpr !== configuredDpr) {
      configuredDpr = dpr;
      try { Object.defineProperty(window, 'devicePixelRatio', {configurable: true, get: () => configuredDpr}); } catch (_) {}
      dispatchEvent(new Event('resize'));
    }
    reschedule();
    dispatchEvent(new CustomEvent('asciipaper-settings', {detail: {...options}}));
  }

  // ---- ascii(config): a two pass WebGL renderer. Pass 1 runs your `cell()` GLSL once per character
  // cell into a cols x rows texture; pass 2 draws each cell's glyph from an atlas. Per frame the CPU only
  // sets uniforms, so a full screen of characters costs about as much as one quad.
  const HEADER = `precision highp float;
varying vec2 v_uv;
uniform float u_time, u_aspect, u_down, u_strength, u_idle, u_audio;
uniform vec2 u_grid, u_size, u_pointer, u_velocity, u_tilt;
uniform vec3 u_clicks[8];
uniform sampler2D u_data;
`;
  const QUAD = 'attribute vec2 p;varying vec2 v_uv;void main(){v_uv=p;gl_Position=vec4(p*2.0-1.0,0,1);}';
  // Pass 1 also applies the look's `dither` (an ordered pattern over the cells) and `palette` (nearest colour).
  const CELL_MAIN = `
uniform sampler2D u_lut;uniform float u_glyphs,u_useLut,u_dither,u_paletteSize,u_interact,u_interactStrength,u_interactRadius;uniform vec3 u_palette[16];
float ap_reach;
vec2 ap_interact(vec2 uv){ap_reach=0.0;if(u_interact<0.5)return uv;
vec2 k=vec2(u_aspect,1.0),q=(uv-u_pointer)*k,dir=q/max(length(q),1e-4)/k;float d=length(q),r=max(u_interactRadius,0.02);
float on=u_strength*u_interactStrength*clamp(1.5-u_idle*0.5,0.0,1.0);ap_reach=on*smoothstep(r,0.0,d);
if(u_interact<1.5)return uv;if(u_interact<2.5)return u_pointer+(uv-u_pointer)*(1.0-0.5*ap_reach);
if(u_interact<3.5)return uv-dir*ap_reach*r*0.35;if(u_interact<4.5)return uv+dir*ap_reach*r*0.35;
if(u_interact<5.5){float t=ap_reach*2.5;return u_pointer+mat2(cos(t),sin(t),-sin(t),cos(t))*q/k;}
return uv+dir*sin(d*60.0-u_time*6.0)*0.012*on*smoothstep(r*2.0,0.0,d);}
float ap_b2(vec2 a){a=floor(a);return fract(a.x*0.5+a.y*a.y*0.75);}
float ap_b4(vec2 a){return ap_b2(0.5*a)*0.25+ap_b2(a);}
float ap_b8(vec2 a){return ap_b4(0.5*a)*0.25+ap_b2(a);}
float ap_dither(vec2 a){float m=u_dither;
if(m<1.5)return ap_b2(a);if(m<2.5)return ap_b4(a);if(m<3.5)return ap_b8(a);if(m<4.5)return ap_b8(0.5*a)*0.25+ap_b2(a);
if(m<5.5)return clamp(length(fract(a/4.0)-0.5)*1.41,0.0,1.0);if(m<6.5)return fract(length(a-u_grid*0.5)/4.0);
if(m<7.5)return fract(a.y/4.0);if(m<8.5)return fract(a.x/4.0);if(m<9.5)return fract((a.x+a.y)/4.0);
if(m<10.5)return fract(sin(dot(floor(a),vec2(12.9898,78.233)))*43758.5453);
return fract(52.9829189*fract(dot(floor(a),vec2(0.06711056,0.00583715))));}
void main(){vec2 uv=vec2(v_uv.x,1.0-v_uv.y);uv=clamp((uv-0.5)/(1.0+u_audio*0.08)+0.5+u_tilt*0.06,0.0,1.0);
vec4 c=cell(ap_interact(uv));float l=clamp(c.a*(1.0+u_audio*0.5),0.0,1.0);vec3 rgb=clamp(c.rgb*(1.0+u_audio*0.5),0.0,1.0);
if(u_interact>0.5&&u_interact<1.5){l=clamp(l+ap_reach*0.45,0.0,1.0);rgb=clamp(rgb+ap_reach*0.25,0.0,1.0);}
if(u_dither>0.5){float t=ap_dither(gl_FragCoord.xy)-0.5;if(l>0.0)l=clamp(l+t/max(u_glyphs-1.0,1.0),0.0,1.0);
if(u_paletteSize>0.5)rgb=clamp(rgb+t*pow(max(u_paletteSize-1.0,1.0),-0.333),0.0,1.0);}
if(u_paletteSize>0.5){vec3 best=u_palette[0];float bd=1e9;for(int i=0;i<16;i++){if(float(i)>=u_paletteSize)break;
vec3 e=rgb-u_palette[i];float d=dot(e*e,vec3(0.3,0.59,0.11));if(d<bd){bd=d;best=u_palette[i];}}rgb=best;}
float g=u_useLut>0.5?texture2D(u_lut,vec2((floor(l*255.0+0.5)+0.5)/256.0,0.5)).a*255.0:floor(l*(u_glyphs-1.0)+0.5);
gl_FragColor=vec4(g/255.0,rgb);}`;
  // Pass 2: `fill` (0..1) lays each glyph's colour faintly behind it, scaled by its density, so pictures read
  // through the gaps; `shape` draws pixels, tiles, dots, LEGO… instead of glyphs; fxA/B/C are the post effects.
  const GLYPHS = `precision highp float;varying vec2 v_uv;uniform sampler2D cells,atlas;uniform vec2 grid,cell,atlasSize;uniform float tile,pad,fill,glyphs,shape,time;uniform vec3 bg;uniform vec4 fxA,fxB,fxC,fxD,fxE;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
vec4 at(vec2 p){return texture2D(cells,(floor(p*grid)+0.5)/grid);}
float inside(float d){return clamp(0.5-d,0.0,1.0);}
float lum(vec4 e){return dot(e.gba,vec3(0.299,0.587,0.114))*min(e.r*255.0,1.0);}
float box(vec2 q,vec2 h){vec2 d=abs(q)-h;return length(max(d,0.0))+min(max(d.x,d.y),0.0);}
vec3 cmyk(vec2 px){vec3 col=bg;vec4 ang=vec4(0.26,1.31,0.0,0.79);float s=min(cell.x,cell.y)*0.9;
for(int k=0;k<4;k++){float a=ang[k];mat2 r=mat2(cos(a),-sin(a),sin(a),cos(a));vec2 q=r*px,c=(floor(q/s)+0.5)*s;
vec3 rgb=at((c*r)/(grid*cell)).gba;float K=1.0-max(max(rgb.r,rgb.g),rgb.b);vec4 ink=vec4((1.0-rgb-K)/max(1.0-K,0.001),K);
float dot_=inside(length(q-c)-s*0.55*sqrt(ink[k]));
vec3 tone=k==0?vec3(0.0,0.68,0.94):k==1?vec3(0.93,0.0,0.55):k==2?vec3(1.0,0.95,0.0):vec3(0.1);col*=mix(vec3(1.0),tone,dot_);}
return col;}
vec3 draw(vec2 p){vec4 d=at(p);vec2 l=fract(vec2(p.x,1.0-p.y)*grid);float g=floor(d.r*255.0+0.5),v=g/max(glyphs-1.0,1.0),s=floor(shape+0.5);
vec3 under=bg+d.gba*fill*v,c=d.gba;
if(s<0.5){float cols=floor(atlasSize.x/tile+0.5),row=floor((g+0.5)/cols);vec2 uv=(vec2((g-row*cols)*tile,row*(ceil(cell.y)+pad*2.0))+pad+l*cell)/atlasSize;return mix(under,c,texture2D(atlas,uv).a);}
if(s>11.5&&s<12.5)return cmyk(p*grid*cell);
vec2 q=(l-0.5)*cell;float r=min(cell.x,cell.y)*0.5,gap=max(1.0,r*0.12),k=0.0;
if(g<0.5&&s!=4.0)return under;
if(s>12.5){vec2 id=floor(p*grid);
if(s<13.5){vec2 u=l-0.5;if(hash(id)>0.5)u.x=-u.x;float d=min(abs(length(u-0.5)-0.5),abs(length(u+0.5)-0.5));k=inside(d*r*2.0-max(0.7,r*0.45*v));}
else if(s<14.5){vec2 a=abs(q);k=inside(max(a.x*0.866+a.y*0.5,a.y)-r*1.05*sqrt(v));}
else if(s<15.5){vec2 x=p*grid*cell;float sp=max(4.0,r*1.2),w=0.6;
k=inside(abs(mod(x.x+x.y,sp)-sp*0.5)-w)*step(0.15,v);k=max(k,inside(abs(mod(x.x-x.y,sp)-sp*0.5)-w)*step(0.4,v));
k=max(k,inside(abs(mod(x.y,sp)-sp*0.5)-w)*step(0.65,v));k=max(k,inside(abs(mod(x.x,sp)-sp*0.5)-w)*step(0.85,v));}
else if(s<16.5){k=inside(min(abs(q.x-q.y),abs(q.x+q.y))*0.707-max(0.8,r*0.2))*inside(box(q,vec2(r*0.78)));c*=0.85+0.3*hash(id+0.5);}
else{for(int i=0;i<6;i++){float fi=float(i);if(hash(id+fi*7.1)<v*1.1){vec2 o=vec2(hash(id+fi*3.3),hash(id+fi*5.7))-0.5;k=max(k,inside(length(q-o*cell*0.8)-max(0.8,r*0.2)));}}}
return mix(under,c,k);}
if(s<1.5)return c;
if(s<2.5||s>10.5){k=inside(box(q,cell*0.5-gap));
if(s>10.5){vec2 id=floor(p*grid);c+=pow(max(0.0,sin(time*2.0+hash(id)*6.283)),24.0)*inside(length(q+r*0.35)-r*0.25)*0.9;}}
else if(s<3.5)k=inside(length(q)-r*1.15*sqrt(v));
else if(s<4.5){k=inside(length(q)-r*0.78);c=max(c*(0.12+0.88*v),vec3(0.05));}
else if(s<5.5){k=inside(box(q,cell*0.5-gap*0.6));float st=length(q)-r*0.5;
c*=(1.0-0.35*inside(abs(st)-gap*0.5))*(1.0+0.3*inside(st)*clamp(-(q.x+q.y)/r,0.0,1.0));}
else if(s<6.5){float a=r*v*1.1,t=max(1.0,r*0.28);k=inside(min(box(q,vec2(a,t)),box(q,vec2(t,a))));}
else if(s<7.5)k=inside((abs(q.x)+abs(q.y)-r*1.3*v)*0.707);
else if(s<8.5)k=inside(abs(q.x)-cell.x*0.5*v);
else if(s<9.5)k=inside(abs(q.x+q.y)*0.707-r*0.75*v);
else{float h=r*(0.35+0.6*v);k=inside(box(q,vec2(h)));c*=q.y<-h*0.35?1.25:q.x>h*0.35?0.62:1.0;}
return mix(under,c,k);}
void main(){vec2 p=v_uv;
if(fxE.y>0.0){p.x=0.5-abs(p.x-0.5);if(fxE.y>0.5)p.y=0.5-abs(p.y-0.5);}
float roll=fxD.y>0.0?smoothstep(0.05,0.0,abs(p.y-fract(1.0-time*0.06))):0.0;
if(fxD.y>0.0)p.x+=(hash(vec2(floor(p.y*grid.y*2.0),floor(time*8.0)))-0.5)*0.012*fxD.y*(0.2+roll*5.0);
if(fxB.y>0.0){float t=floor(time*9.0),band=floor(p.y*18.0+hash(vec2(t,3.0))*6.0);if(hash(vec2(band,t))<fxB.y*0.35)p.x=fract(p.x+(hash(vec2(t,band))-0.5)*0.12*fxB.y);}
vec3 col=draw(p);
float split=fxA.w+fxD.y*0.6;
if(split>0.0){float o=split*6.0/(grid.x*cell.x);col.r=draw(p+vec2(o,0.0)).r;col.b=draw(p-vec2(o,0.0)).b;}
if(fxB.z>0.0){vec3 b=vec3(0.0);for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){vec4 e=texture2D(cells,(floor(p*grid)+vec2(float(i),float(j))+0.5)/grid);
b+=e.gba*min(e.r*255.0,1.0)/(1.0+float(i*i+j*j));}col+=b*fxB.z*0.22;}
if(fxD.z>0.0){vec3 st=vec3(0.0);float n=1.0+floor(hash(vec2(floor(p.x*grid.x),1.0))*12.0*fxD.z*(0.6+0.4*sin(time*0.4+p.x*9.0)));
for(int i=1;i<=16;i++){if(float(i)>n)break;vec4 e=at(p+vec2(0.0,float(i)/grid.y));if(lum(e)>1.0-fxD.z*0.75)st=max(st,e.gba*(1.0-float(i)/(n+1.0)));}col=max(col,st);}
if(fxD.x>0.0||fxE.x>0.0){vec2 dx=vec2(1.0/grid.x,0.0),dy=vec2(0.0,1.0/grid.y);float gx=lum(at(p+dx))-lum(at(p-dx)),gy=lum(at(p+dy))-lum(at(p-dy));
col=bg+(col-bg)*(1.0+length(vec2(gx,gy))*fxD.x*3.0);col*=1.0+(gx-gy)*fxE.x*1.4;}
if(fxD.w>0.0){vec3 b=vec3(0.0);for(int i=-2;i<=2;i++)for(int j=-2;j<=2;j++){vec4 e=at(p+vec2(float(i),float(j))*1.5/grid);b+=e.gba*min(e.r*255.0,1.0)+bg*(1.0-min(e.r*255.0,1.0));}
col=mix(col,b/25.0,smoothstep(0.12,0.42,abs(v_uv.y-0.5))*fxD.w);}
if(fxC.w>0.0){float n=mix(10.0,2.0,fxC.w);col=floor(clamp(col,0.0,1.0)*n+0.5)/n;}
if(fxC.x!=0.0){float y=dot(col,vec3(0.299,0.587,0.114));col=mix(vec3(y),col,1.0+fxC.x);}
if(fxC.y!=0.0){float a=fxC.y*6.283;vec3 k=vec3(0.57735);col=col*cos(a)+cross(k,col)*sin(a)+k*dot(k,col)*(1.0-cos(a));}
if(fxA.y>0.0)col*=1.0-fxA.y*0.55*(0.5+0.5*cos(gl_FragCoord.y*2.094));
if(fxA.x>0.0)col*=1.0-fxA.x*smoothstep(0.35,1.0,length(v_uv-0.5)*1.41);
if(fxB.x>0.0)col+=(hash(gl_FragCoord.xy+fract(time*7.0)*91.0)-0.5)*fxB.x*0.35;
if(fxB.w>0.0)col=mix(col,vec3(0.82),step(1.0-fxB.w*0.004,hash(floor(gl_FragCoord.xy/2.0)+floor(time*12.0)*7.31)));
if(fxC.z>0.0)col*=1.0-fxC.z*0.12*hash(vec2(floor(time*20.0),5.0));
if(fxD.y>0.0)col+=roll*fxD.y*0.25*hash(gl_FragCoord.xy*0.37+time);
if(fxE.z>0.0){vec2 a=vec2(0.15+0.12*sin(time*0.13),0.85+0.08*cos(time*0.17)),b=vec2(0.9+0.06*cos(time*0.11),0.1+0.1*sin(time*0.09));
vec3 leak=vec3(1.0,0.42,0.12)*smoothstep(0.75,0.0,length((v_uv-a)*vec2(1.4,1.0)))+vec3(0.95,0.2,0.45)*smoothstep(0.6,0.0,length((v_uv-b)*vec2(1.4,1.0)))*0.7;
col=1.0-(1.0-col)*(1.0-clamp(leak*0.55*fxE.z,0.0,1.0));}
gl_FragColor=vec4(clamp(col,0.0,1.0),1.0);}`;
  const CPU_CELL = 'vec4 cell(vec2 uv){return texture2D(u_data,uv);}';
  const PAD = 3;
  // The solid block characters U+2580 to U+259F as [left, top, right, bottom] in parts of a cell; null for all others.
  function blockRects(code) {
    const n = code - 0x2580;
    if (n < 0 || n > 31 || n > 16 && n < 20) return null;
    if (n === 0) return [[0, 0, 1, .5]];
    if (n <= 8) return [[0, 1 - n / 8, 1, 1]];
    if (n < 16) return [[0, 0, (16 - n) / 8, 1]];
    if (n === 16) return [[.5, 0, 1, 1]];
    if (n === 20) return [[0, 0, 1, .125]];
    if (n === 21) return [[.875, 0, 1, 1]];
    const quarters = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14][n - 22];   // 1 top left, 2 top right, 4 bottom left, 8 bottom right
    return [[0, 0, .5, .5], [.5, 0, 1, .5], [0, .5, .5, 1], [.5, .5, 1, 1]].filter((_, i) => quarters >> i & 1);
  }
  // Look names, by index: the same tables as native/spec.c. A config may also give the index.
  const SHAPES = ['glyph', 'pixel', 'mosaic', 'dots', 'led', 'lego', 'cross', 'diamond', 'lines', 'diagonal', 'voxel', 'disco', 'cmyk', 'truchet', 'hex', 'crosshatch', 'stitch', 'stipple'];
  const DITHERS = ['none', 'bayer2', 'bayer4', 'bayer8', 'bayer16', 'halftone', 'radial', 'linesH', 'linesV', 'linesD', 'whiteNoise', 'blueNoise'];
  const INTERACTIONS = ['none', 'glow', 'magnify', 'repel', 'attract', 'swirl', 'ripple'];
  const FX = ['vignette', 'scanlines', '', 'rgbSplit', 'grain', 'glitch', 'bloom', 'dust', 'saturation', 'hue', 'flicker', 'posterize', 'edgeGlow', 'vhs', 'pixelSort', 'tiltShift', 'emboss', 'mirror', 'lightLeak', ''];
  const named = (v, names) => typeof v === 'number' ? v : Math.max(0, names.indexOf(v));
  const rgb = v => (v.match(/[0-9a-f]{2}/gi) || ['00', '00', '00']).map(h => parseInt(h, 16) / 255);
  let lastScene = null;
  let beat = 0;   // performance.now() of the last drawn frame; the macOS host watches it for stalls

  function ascii(config = {}) {
    const cfg = Object.assign({charset: ' .:-=+*#%@', cell: 8, aspect: .6, maxCells: 40000, background: '#080909',
      font: '"JetBrains Mono", ui-monospace, monospace', time: 0, period: 2000 * Math.PI, fill: 0}, config);
    const number = (v, lo, hi, fallback) => {
      if (v === undefined || v === null) return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
    };
    cfg.cell = number(cfg.cell, 1, Infinity, 8);
    cfg.aspect = number(cfg.aspect, .1, Infinity, .6);
    cfg.maxCells = number(cfg.maxCells, 100, Infinity, 40000);
    cfg.fill = number(cfg.fill, 0, 1, 0);
    cfg.weight = number(cfg.weight, 0, 900, 400);
    cfg.pace = number(cfg.pace, .05, 2, 1);
    cfg.time = number(cfg.time, -Infinity, Infinity, 0);
    cfg.period = number(cfg.period, 0, Infinity, 0) || 2000 * Math.PI;
    const chars = [...(cfg.charset || ' @')];
    if (chars.length > 256) throw new Error('asciipaper: charset is limited to 256 glyphs');
    const embedded = !!cfg.canvas;   // a canvas you placed yourself (a page section, a card): leave its layout alone
    const canvas = cfg.canvas || (document.body || document.documentElement).appendChild(document.createElement('canvas'));
    if (!embedded) canvas.style.cssText += ';position:fixed;inset:0;width:100vw;height:100vh;display:block';
    const onLost = e => e.preventDefault();
    const onRestored = () => location.reload();   // e.g. after suspend
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    const gl = canvas.getContext('webgl', {antialias: false, depth: false, stencil: false, alpha: false, preserveDrawingBuffer: !!window.__asciipaperThumbnail || /[?&]thumbnail\b/.test(location.search)});
    if (!gl) {
      canvas.removeEventListener('webglcontextlost', onLost); canvas.removeEventListener('webglcontextrestored', onRestored);
      if (!embedded) canvas.remove();
      throw new Error('asciipaper: WebGL is unavailable');
    }

    const compile = (type, code) => { const s = gl.createShader(type); gl.shaderSource(s, code); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('asciipaper shader: ' + gl.getShaderInfoLog(s)); return s; };
    const program = frag => { const p = gl.createProgram(); gl.attachShader(p, compile(gl.VERTEX_SHADER, QUAD));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag)); gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('asciipaper shader: ' + gl.getProgramInfoLog(p));
      const cache = {}; p.u = name => name in cache ? cache[name] : cache[name] = gl.getUniformLocation(p, name); return p; };
    const texture = (unit, filter) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
      for (const k of ['WRAP_S', 'WRAP_T']) gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${k}`], gl.CLAMP_TO_EDGE);
      for (const k of ['MIN_FILTER', 'MAG_FILTER']) gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${k}`], filter); return t; };

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const cellsTex = texture(0, gl.NEAREST), atlasTex = texture(1, gl.LINEAR), dataTex = texture(2, gl.NEAREST), lutTex = texture(3, gl.NEAREST);
    let glyphProg, cellProg;
    try { glyphProg = program(GLYPHS); cellProg = program(HEADER + (cfg.glsl || CPU_CELL) + CELL_MAIN); }
    catch (error) {
      for (const t of [cellsTex, atlasTex, dataTex, lutTex]) gl.deleteTexture(t);
      gl.deleteBuffer(quad);
      canvas.removeEventListener('webglcontextlost', onLost); canvas.removeEventListener('webglcontextrestored', onRestored);
      if (!embedded) canvas.remove();
      throw error;
    }
    const fbo = gl.createFramebuffer();
    const bg = (cfg.background.match(/[0-9a-f]{2}/gi) || ['08', '09', '09']).map(h => parseInt(h, 16) / 255);
    gl.useProgram(glyphProg);
    gl.uniform1i(glyphProg.u('cells'), 0); gl.uniform1i(glyphProg.u('atlas'), 1); gl.uniform3fv(glyphProg.u('bg'), bg);
    gl.uniform1f(glyphProg.u('fill'), cfg.fill); gl.uniform1f(glyphProg.u('glyphs'), chars.length);
    gl.uniform1f(glyphProg.u('shape'), named(cfg.shape || 0, SHAPES));
    const fx = FX.map(k => Number(cfg.effects?.[k]) || 0);
    ['fxA', 'fxB', 'fxC', 'fxD', 'fxE'].forEach((k, i) => gl.uniform4fv(glyphProg.u(k), fx.slice(i * 4, i * 4 + 4)));
    gl.useProgram(cellProg);
    const palette = (cfg.palette || []).slice(0, 16).map(rgb);
    // interaction: how the wallpaper answers the pointer, on top of whatever the scene does itself
    const interaction = typeof cfg.interaction === 'string' ? {mode: cfg.interaction} : cfg.interaction || {};
    // scenes lean towards the pointer, pictures stay still (bending a face is never a good default)
    gl.uniform1f(cellProg.u('u_interact'), named(interaction.mode ?? (cfg.media ? 'none' : 'repel'), INTERACTIONS));
    gl.uniform1f(cellProg.u('u_interactStrength'), interaction.strength ?? .5); gl.uniform1f(cellProg.u('u_interactRadius'), interaction.radius ?? .12);
    gl.uniform1f(cellProg.u('u_dither'), named(cfg.dither || 0, DITHERS)); gl.uniform1f(cellProg.u('u_paletteSize'), palette.length);
    if (palette.length) gl.uniform3fv(cellProg.u('u_palette'), palette.flat());
    gl.uniform1i(cellProg.u('u_data'), 2); gl.uniform1i(cellProg.u('u_lut'), 3);
    gl.uniform1f(cellProg.u('u_glyphs'), chars.length); gl.uniform1f(cellProg.u('u_useLut'), cfg.lut ? 1 : 0);
    if (cfg.lut) {   // lut[i] = glyph index for level i/255, for exact brightness ramps
      const bytes = new Uint8Array(256 * 4); for (let i = 0; i < 256; i++) bytes[i * 4 + 3] = cfg.lut[i] || 0;
      gl.activeTexture(gl.TEXTURE3); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    }

    const textures = {};
    const scene = {
      gl, canvas, cols: 0, rows: 0, width: 0, height: 0, time: cfg.time, pointer, options, uniforms: {}, data: null,
      // Write cell (col, row) for CPU-driven scenes: level 0..1 picks the glyph, r g b 0..1 its colour.
      put(col, row, level, r = 1, g = 1, b = 1) {
        const i = (row * scene.cols + col) * 4, d = scene.data;
        d[i] = r * 255; d[i + 1] = g * 255; d[i + 2] = b * 255; d[i + 3] = level * 255;
      },
      // Upload an RGBA byte image your GLSL reads as `uniform sampler2D <name>` (row 0 = top).
      texture(name, width, height, bytes, linear = true) {
        let t = textures[name];
        if (!t) t = textures[name] = {unit: 4 + Object.keys(textures).length, tex: texture(4 + Object.keys(textures).length, linear ? gl.LINEAR : gl.NEAREST)};
        gl.activeTexture(gl.TEXTURE0 + t.unit); gl.bindTexture(gl.TEXTURE_2D, t.tex);
        if (t.width === width && t.height === height) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        else { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes); t.width = width; t.height = height; }
        gl.useProgram(cellProg); gl.uniform1i(cellProg.u(name), t.unit);
      },
    };

    // A canvas with no CSS size takes its layout size from the bitmap, so every resize would measure the
    // bitmap it just got and the picture would double without end. Only a canvas that has already
    // outgrown the page is treated that way: a canvas the page did size, even one that fills the page,
    // is left alone, because its CSS box is a measurement rather than a symptom.
    let pinned = false;
    function pinPageCanvas() {
      if (pinned || !embedded || canvas.clientWidth !== canvas.width || canvas.clientHeight !== canvas.height) return;
      if (canvas.clientWidth <= innerWidth && canvas.clientHeight <= innerHeight) return;
      pinned = true;
      canvas.style.cssText += ';position:fixed;inset:0;width:100vw;height:100vh;display:block';
    }

    function resize() {
      pinPageCanvas();
      const measured = embedded && !pinned;
      const W = measured ? Math.max(1, canvas.clientWidth) : innerWidth, H = measured ? Math.max(1, canvas.clientHeight) : innerHeight;
      const dpr = devicePixelRatio || 1;
      const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      // Never ask for a bitmap bigger than the device can hold and draw: the atlas and the cell grid
      // both grow with it. A screen whose device pixels exceed this is rendered at this size and scaled
      // up by the compositor, which is a sharpness trade rather than a black screen.
      const cap = Math.min(maxTexture, 8192), k0 = Math.min(1, cap / (W * dpr), cap / (H * dpr));
      canvas.width = Math.max(1, Math.round(W * dpr * k0)); canvas.height = Math.max(1, Math.round(H * dpr * k0));
      // One glyph atlas holds every character, and a tile too large for it cannot be drawn at all, so
      // cells that do not fit are drawn finer until they do: a picture that fits beats a blank one.
      let cellW = Math.max(cfg.cell, Math.sqrt(W * H * cfg.aspect / cfg.maxCells)), cols = 1, rows = 1, atlasCols = 1, atlasRow = 1, tile = 1;
      for (let pass = 0; pass < 8; pass++, cellW /= 2) {
        cols = Math.max(1, Math.floor(W / cellW)); rows = Math.max(1, Math.floor(H * cfg.aspect / cellW));
        tile = Math.ceil(canvas.width / cols) + PAD * 2;
        atlasCols = Math.min(chars.length, Math.max(1, Math.floor(maxTexture / tile)));
        atlasRow = Math.ceil(canvas.height / rows) + PAD * 2;
        if (atlasRow * Math.ceil(chars.length / atlasCols) <= maxTexture) break;
      }
      Object.assign(scene, {width: W, height: H, cols, rows, maxTexture});
      if (!cfg.glsl) {
        scene.data = new Uint8Array(cols * rows * 4);
        gl.activeTexture(gl.TEXTURE2); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.activeTexture(gl.TEXTURE0); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cellsTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      // Glyphs are rasterized at the exact cell size in device pixels, as asciify.org does.
      const cw = canvas.width / cols, ch = canvas.height / rows;
      const atlas = document.createElement('canvas'), ax = atlas.getContext('2d');
      atlas.width = tile * atlasCols; atlas.height = atlasRow * Math.ceil(chars.length / atlasCols);
      const cjk = chars.some(c => /[\u2e80-\u9fff\uff65-\uff9f]/u.test(c));
      ax.font = `${cfg.weight || 400} ${.9 * Math.min(cw / (cjk ? 1 : .55), ch)}px ${cfg.font}`;
      ax.textAlign = 'center'; ax.textBaseline = 'middle'; ax.fillStyle = '#fff';
      // Block characters have to fit together to the pixel, and fonts do not agree on them (Consolas on Windows is
      // short and lacks most), so the solid ones are drawn here. The shades keep the font's texture, stretched over
      // what its full block leaves open. That is measured large, because some systems round it to a pixel.
      const font = ax.font, size = parseFloat(font.match(/([\d.]+)px/)[1]);
      ax.font = font.replace(/[\d.]+px/, '200px');
      const full = ax.measureText('\u2588'), k = size / 200; ax.font = font;
      const left = full.actualBoundingBoxLeft * k, right = full.actualBoundingBoxRight * k, up = full.actualBoundingBoxAscent * k, down = full.actualBoundingBoxDescent * k;
      const sx = left + right > 0 ? Math.max(1, (cw + 1) / (left + right)) : 1, sy = up + down > 0 ? Math.max(1, (ch + 1) / (up + down)) : 1;
      chars.forEach((c, i) => {
        const x = (i % atlasCols) * tile + PAD, y = Math.floor(i / atlasCols) * atlasRow + PAD, rects = blockRects(c.codePointAt(0));
        if (rects) {
          ax.globalCompositeOperation = 'lighter';   // two halves of a pixel make a whole one
          for (const [x0, y0, x1, y1] of rects) {   // outer edges reach into the padding, so neighbours touch
            const l = x0 ? x0 * cw : -1, t = y0 ? y0 * ch : -1;
            ax.fillRect(x + l, y + t, (x1 < 1 ? x1 * cw : cw + 1) - l, (y1 < 1 ? y1 * ch : ch + 1) - t);
          }
          ax.globalCompositeOperation = 'source-over';
        } else if (/[\u2591-\u2593]/.test(c)) {
          ax.setTransform(sx, 0, 0, sy, x + cw / 2 - (sx > 1 ? sx * (right - left) / 2 : 0), y + ch / 2 - (sy > 1 ? sy * (down - up) / 2 : 0));
          ax.fillText(c, 0, 0); ax.setTransform(1, 0, 0, 1, 0, 0);
        } else ax.fillText(c, x + cw / 2, y + ch / 2);
      });
      gl.activeTexture(gl.TEXTURE1); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      gl.useProgram(glyphProg);
      gl.uniform2f(glyphProg.u('grid'), cols, rows); gl.uniform2f(glyphProg.u('cell'), cw, ch);
      gl.uniform2f(glyphProg.u('atlasSize'), atlas.width, atlas.height);
      gl.uniform1f(glyphProg.u('tile'), tile); gl.uniform1f(glyphProg.u('pad'), PAD);
      gl.useProgram(cellProg);
      gl.uniform2f(cellProg.u('u_grid'), cols, rows); gl.uniform2f(cellProg.u('u_size'), W, H); gl.uniform1f(cellProg.u('u_aspect'), W / H);
      cfg.resize?.(scene);
    }
    addEventListener('resize', resize); resize();
    let observer = null;
    const onCanvasPointer = e => {
      const r = canvas.getBoundingClientRect();
      Object.assign(pointer, {x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, inside: true, moved: performance.now()});
    };
    if (embedded) {
      // Pointer over an embedded canvas is measured against the canvas, not the page.
      canvas.addEventListener('pointermove', onCanvasPointer, {passive: true});
      if (typeof ResizeObserver === 'function') { observer = new ResizeObserver(() => resize()); observer.observe(canvas); }
    }

    const clicks = new Float32Array(24);
    const captures = [];
    let dead = false, failure = null, rafId = 0;
    lastScene = scene;
    scene.capture = async () => {
      if (document.hidden) throw new Error('Open the preview before saving an image');
      const paused = options.paused;
      if (paused) set({paused: false});
      try {
        return await new Promise((resolve, reject) => {
          const entry = {done: false, timer: 0};
          const finish = (error, blob) => { if (entry.done) return; entry.done = true; clearTimeout(entry.timer); error ? reject(error) : resolve(blob); };
          entry.fail = finish;
          entry.timer = setTimeout(() => {
            const i = captures.indexOf(entry);
            if (i >= 0) captures.splice(i, 1);
            finish(new Error('Image capture timed out'));
          }, 10000);
          entry.run = () => clearTimeout(entry.timer) || canvas.toBlob(b => b ? finish(null, b) : finish(new Error('Image capture failed')), 'image/png');
          if (dead) finish(new Error('Scene was replaced'));
          else captures.push(entry);
        });
      } finally { if (paused) set({paused: true}); }
    };
    scene.destroy = () => {
      if (dead) return;
      dead = true;
      cancelAnimationFrame(rafId); rafId = 0;
      removeEventListener('resize', resize);
      if (observer) observer.disconnect();
      if (embedded) canvas.removeEventListener('pointermove', onCanvasPointer);
      canvas.removeEventListener('webglcontextlost', onLost); canvas.removeEventListener('webglcontextrestored', onRestored);
      for (const entry of captures.splice(0)) entry.fail(new Error('Scene was replaced'));
      try {
        for (const t of [cellsTex, atlasTex, dataTex, lutTex, ...Object.values(textures).map(t => t.tex)]) gl.deleteTexture(t);
        gl.deleteFramebuffer(fbo); gl.deleteBuffer(quad);
        gl.deleteProgram(glyphProg); gl.deleteProgram(cellProg);
      } catch (_) {}
      if (!embedded) canvas.remove();
      if (lastScene === scene) lastScene = null;
    };
    let previous = 0;
    function frame(now) {
      if (dead) return;
      rafId = requestAnimationFrame(frame);
      try {
        const dt = (previous ? Math.min(.1, (now - previous) / 1000) : 1 / 60) * options.speed * cfg.pace; previous = now;
        scene.time = cfg.time + (scene.time - cfg.time + dt) % cfg.period;   // wrapped: floats stay precise for weeks
        cfg.update?.(scene, dt);
        gl.useProgram(cellProg);
        if (scene.data) { gl.activeTexture(gl.TEXTURE2); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, scene.cols, scene.rows, gl.RGBA, gl.UNSIGNED_BYTE, scene.data); }
        clicks.fill(0);
        const shown = options.clicks ? pointer.clicks : [];
        shown.forEach((c, i) => clicks.set([c.x, c.y, (now - c.time) / 1000], i * 3));
        for (let i = shown.length; i < 8; i++) clicks[i * 3 + 2] = 1e4;
        gl.uniform1f(cellProg.u('u_time'), scene.time);
        gl.uniform2f(cellProg.u('u_tilt'), reactive.x, reactive.y); gl.uniform1f(cellProg.u('u_audio'), reactive.audio);
        gl.uniform2f(cellProg.u('u_pointer'), pointer.x, pointer.y); gl.uniform2f(cellProg.u('u_velocity'), pointer.vx, pointer.vy);
        gl.uniform1f(cellProg.u('u_down'), pointer.down ? 1 : 0); gl.uniform1f(cellProg.u('u_strength'), options.pointer);
        gl.uniform1f(cellProg.u('u_idle'), (now - pointer.moved) / 1000); gl.uniform3fv(cellProg.u('u_clicks'), clicks);
        for (const [name, value] of Object.entries(scene.uniforms)) {
          const v = typeof value === 'number' ? [value] : value;
          gl[`uniform${v.length}fv`](cellProg.u(name), v);
        }
        if (scene.clearUniforms) {
          for (const [name, n] of Object.entries(scene.clearUniforms)) gl[`uniform${n}fv`](cellProg.u(name), new Float32Array(n));
          scene.clearUniforms = null;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.viewport(0, 0, scene.cols, scene.rows); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
        gl.useProgram(glyphProg); gl.uniform1f(glyphProg.u('time'), scene.time); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        beat = now; failure = null;
        for (const entry of captures.splice(0)) entry.run();
      } catch (error) {
        // Said once, and tried again on the next frame: a passing problem must not freeze the wallpaper for good.
        if (!failure) reportError(error);
        failure = error;
      }
    }
    rafId = requestAnimationFrame(frame);
    return scene;
  }

  // ---- spec(runtime): the web version of a wallpaper spec (asciipaper writes the page, with the
  // shader inlined). The media, if any, is the page's #asciipaper-media <img> or <video>; each
  // frame is drawn small and handed to the shader as `media`, like asciipaper-engine does.
  const color = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16) / 255) : v;
  const LOOK = ['charset', 'cell', 'aspect', 'maxCells', 'background', 'font', 'time', 'period', 'fill', 'weight', 'shape', 'dither', 'palette', 'effects', 'interaction', 'pace', 'frameWidth'];
  let live = null;   // the running spec: {scene, uniforms, look} for patch()
  function teardownLive() {
    if (!live) return;
    const old = live; live = null;
    old.scene?.destroy?.();
    if (old.ownedMedia) old.media?.remove();
  }

  function spec(s, mediaEl, ownedMedia = false) {
    if (s.scene) {
      teardownLive();
      return import(window.__asciipaperLegacyURL || new URL('legacy.js', here)).then(module => {
        const scene = module.run(s.scene, s);
        if (scene) live = {scene, uniforms: {}, look: null, shader: s.glsl, sceneName: s.scene || null,
          mediaUrl: s.mediaUrl || null, mediaType: s.mediaType || null, media: null, ownedMedia: false, legacy: true};
        return scene;
      });
    }
    teardownLive();
    const uniforms = {};
    for (const [k, v] of Object.entries(s.uniforms || {})) uniforms[k] = typeof v === 'boolean' ? +v : color(v);
    const look = JSON.stringify(LOOK.map(k => s[k]));
    const config = {glsl: s.glsl, media: !!s.media};
    for (const k of LOOK) if (s[k] !== undefined) config[k] = s[k];
    const el = mediaEl || (s.media && document.getElementById('asciipaper-media')) || null;
    if (s.media && !el) throw new Error('asciipaper: media element #asciipaper-media is missing');
    if (el && 'playbackRate' in el) { el.playbackRate = uniforms.speed || 1; el.play?.().catch(() => {}); }
    let frame = null, placeholder = false, sent = false, mediaError = null;
    if (el) {
      const failed = () => {
        if (mediaError) return;
        mediaError = new Error('asciipaper: media failed to load');
        reportError(mediaError);
      };
      if (el instanceof HTMLImageElement && el.complete && !el.naturalWidth) failed();
      else if ('error' in el && el.error) failed();
      else if (typeof el.addEventListener === 'function') el.addEventListener('error', failed, {once: true});
    }
    // One still picture can hold every frame of an animation (`aframes` of them), so it is read once. Reading 8 MB of
    // pixels back on every frame took half a processor core. A GIF or a clip does change, and is read each time.
    const still = s.uniforms?.aframes && el instanceof HTMLImageElement;
    const scene = ascii(Object.assign(config, {
      update(scene) {
        if (mediaError) throw mediaError;
        for (const k of Object.keys(scene.uniforms)) if (!(k in uniforms) && k !== 'mediaSize') {
          const old = scene.uniforms[k];
          (scene.clearUniforms ||= {})[k] = Array.isArray(old) ? old.length : 1;
          delete scene.uniforms[k];
        }
        Object.assign(scene.uniforms, uniforms);
        if (sent) return;
        const w0 = el && (el.videoWidth || el.naturalWidth), h0 = el && (el.videoHeight || el.naturalHeight);
        if (!w0) {   // no media, or not loaded yet: bind something, or the sampler reads the frame being drawn
          if (!placeholder) { scene.texture('media', 1, 1, new Uint8Array([0, 0, 0, 255])); scene.uniforms.mediaSize = [1, 1]; placeholder = true; }
          return;
        }
        if (!frame) {
          // One budget for the longer side, so a portrait source cannot slip past it: 256 px, or the
          // width a 1:1 port asks for, and never more than the device can hold as a texture.
          const cap = Math.min(scene.maxTexture || 4096, s.frameWidth ? Math.min(2048, s.frameWidth) : 256);
          const k = Math.min(1, cap / Math.max(w0, h0)), w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
          frame = Object.assign(document.createElement('canvas'), {width: w, height: h}).getContext('2d', {willReadFrequently: true});
        }
        const {width, height} = frame.canvas;
        frame.drawImage(el, 0, 0, width, height);
        let pixels;
        try { pixels = frame.getImageData(0, 0, width, height).data; }
        catch (error) { throw new Error('asciipaper: media cannot be read (cross-origin media needs CORS): ' + (error?.message || error)); }
        scene.texture('media', width, height, new Uint8Array(pixels.buffer));
        scene.uniforms.mediaSize = [width, height];
        if (still && el.complete) { sent = true; frame = null; }   // complete: not while it is still arriving
      },
    }));
    live = {scene, uniforms, look, shader: s.glsl, sceneName: s.scene || null,
      mediaUrl: s.mediaUrl || null, mediaType: s.mediaType || null, media: el, ownedMedia};
    return scene;
  }

  // ---- load(url): run a wallpaper spec straight from its JSON (pages served over http(s), where
  // fetch works: the Windows app, a local server). Resolves the shader file or the built-in media
  // shader, its `// defaults:` line, and the media element.
  async function fetchResource(url, what) {
    const response = await fetch(url, {cache: 'no-store'});
    // WebKit answers a file:// request with status 0, and rejects the fetch when the file is missing.
    if (!response.ok && response.status !== 0) throw new Error(`asciipaper: could not load ${what}: HTTP ${response.status} ${url}`);
    return response;
  }
  async function resolveSpec(url) {
    const base = new URL(url, location.href), s = await (await fetchResource(base, 'spec')).json();
    let glsl = s.shader ?? (s.media ? 'media' : null);
    if (typeof glsl !== 'string') throw new Error('asciipaper: a spec needs "shader" or "media"');
    if (!/\bcell\s*\(/.test(glsl)) glsl = await (await fetchResource(glsl === 'media' ? new URL('media.glsl', here) : new URL(glsl, base), 'shader')).text();
    const first = glsl.split('\n', 1)[0];
    const defaults = first.startsWith('// defaults:') ? JSON.parse(first.slice(12)) : {};
    return {...s, glsl, uniforms: {...defaults, ...s.uniforms}, mediaUrl: s.media && new URL(s.media, base).href};
  }
  function whenMedia(el, url) {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = error => {
        if (done) return;
        done = true;
        clearTimeout(timer); el.removeEventListener('load', ok); el.removeEventListener('loadeddata', ok); el.removeEventListener('error', bad);
        error ? reject(error) : resolve();
      };
      const ok = () => {
        if (!(el instanceof HTMLImageElement) && !el.videoWidth) finish(new Error('asciipaper: media is not a video: ' + url));
        else finish();
      };
      const bad = () => finish(new Error('asciipaper: media failed to load: ' + url));
      // A browser that saves power may hold a clip back until somebody touches the page. Then the scene starts without it.
      const timer = setTimeout(finish, 10000);
      if (el instanceof HTMLImageElement) {
        if (el.complete) return el.naturalWidth ? finish() : bad();
        el.addEventListener('load', ok); el.addEventListener('error', bad);
      } else {
        if (el.readyState >= 2 && el.videoWidth) return finish();
        el.addEventListener('loadeddata', ok); el.addEventListener('error', bad);
      }
    });
  }
  async function load(url) {
    const s = await resolveSpec(url);
    if (s.scene) return spec(s);
    let el = null;
    if (s.mediaUrl) {
      teardownLive();
      const still = s.mediaType?.startsWith('image/') || /\.(gif|png|jpe?g|webp|bmp|avif|apng)$/i.test(new URL(s.mediaUrl).pathname);
      el = document.createElement(still ? 'img' : 'video');
      Object.assign(el, {id: 'asciipaper-media', hidden: true, src: s.mediaUrl, crossOrigin: 'anonymous'});
      if (!still) Object.assign(el, {muted: true, loop: true, autoplay: true, playsInline: true});
      document.body.append(el);
      try { await whenMedia(el, s.mediaUrl); }
      catch (error) { el.remove(); throw error; }
    }
    try { return spec(s, el, !!el); }
    catch (error) { if (el) el.remove(); throw error; }
  }
  // patch(url): after the spec changed on disk. Uniform-only changes apply live; returns false when
  // the page must reload (characters, size, shader, media, scene).
  async function patch(url) {
    if (!live || live.legacy) return false;
    const s = await resolveSpec(url);
    if (JSON.stringify(LOOK.map(k => s[k])) !== live.look || s.glsl !== live.shader ||
        (s.scene || null) !== live.sceneName || (s.mediaUrl || null) !== live.mediaUrl ||
        (s.mediaType || null) !== live.mediaType) return false;
    const next = {};
    for (const [k, v] of Object.entries(s.uniforms)) next[k] = typeof v === 'boolean' ? +v : color(v);
    for (const k of Object.keys(live.uniforms)) delete live.uniforms[k];
    Object.assign(live.uniforms, next);
    if (live.media && 'playbackRate' in live.media) live.media.playbackRate = live.uniforms.speed || 1;
    return true;
  }

  window.asciipaper = {options, pointer, set, ascii, spec, load, patch,
    get ready() { return !!lastScene; },
    get beat() { return beat; },
    capture: () => lastScene ? lastScene.capture() : Promise.reject(new Error('Preview is still loading')),
    onChange(callback) { addEventListener('asciipaper-settings', event => callback(event.detail)); }};
  set({});
})();
