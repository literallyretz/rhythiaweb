// WebGL2 renderer for the gameplay view: the game space (Spaces.js / MenuBackground.js), 3x3 grid quad + guides, cursor, instanced notes.
// Notes are drawn exactly as NoteRenderer.Render computes them (depth, fade-in/out, opacity exponent).
import { compile, perspective, translate, loadImage, makeTexture, parseOBJ, GLSL_COLOR } from './gl.js';
import { HIT_WINDOW, CURSOR_SIZE } from '../constants.js';
import { HitResult } from '../map/Note.js';
import { SpaceRenderer } from './Spaces.js';
import { MenuBackground } from './MenuBackground.js';
import { COMBO_VS, COMBO_FS, drawComboRing } from './ComboRing.js';

const QUAD_VS = `#version 300 es
layout(location=0) in vec2 aPos;
uniform mat4 uVP; uniform mat4 uView; uniform vec3 uCenter; uniform vec2 uSize; uniform float uRot; out vec2 vUV; out vec3 vView;
void main(){ vUV = aPos + 0.5; vUV.y = 1.0 - vUV.y; vec2 p = aPos * uSize; float c = cos(uRot), s = sin(uRot); p = vec2(p.x * c - p.y * s, p.x * s + p.y * c); vec3 w = uCenter + vec3(p, 0.0); vView = (uView * vec4(w, 1.0)).xyz; gl_Position = uVP * vec4(w, 1.0); }`;
const QUAD_FS = `#version 300 es
precision highp float; ${GLSL_COLOR}
in vec2 vUV; in vec3 vView; uniform sampler2D uTex; uniform float uAlpha; uniform float uFogOn; uniform vec3 uFog; uniform float uFogBegin, uFogEnd, uFogCurve, uFogDensity; out vec4 o;   // uFogOn: material without disable_fog
void main(){ vec4 t = texture(uTex, vUV); vec3 c = t.rgb;
  if (uFogOn > 0.5) { float f = pow(smoothstep(uFogBegin, uFogEnd, length(vView)), uFogCurve) * uFogDensity; c = mix(c, uFog, clamp(f, 0.0, 1.0)); }   // uFog: linear fog_light_color x fog_light_energy
  o = vec4(c, t.a * uAlpha); }`;
const NOTE_VS = `#version 300 es
layout(location=0) in vec3 aPos; layout(location=1) in vec4 iPos; layout(location=2) in vec4 iColor;   // iPos.w: rotation about +Z (Vortex)
uniform mat4 uVP; uniform float uScale; out vec4 vColor;
void main(){ vColor = iColor; float c = cos(iPos.w), s = sin(iPos.w); vec3 p = aPos * uScale;
  gl_Position = uVP * vec4(iPos.xyz + vec3(p.x * c - p.y * s, p.x * s + p.y * c, p.z), 1.0); }`;
const NOTE_FS = `#version 300 es
precision highp float; ${GLSL_COLOR} in vec4 vColor; uniform bool uPrepass; out vec4 o;
// vertex_color_is_srgb: COLOR.rgb sRGB -> linear. depth_prepass_alpha: depth pass discards alpha < opaque_prepass_threshold (0.99)
void main(){ if (uPrepass && vColor.a < 0.99) discard; o = vec4(srgb2lin(vColor.rgb), vColor.a); }`;
// HUD quads (StandardMaterial3D unshaded alpha with a SubViewport texture, Label3D, Sprite3D): full Transform3D basis
const HUD_VS = `#version 300 es
layout(location=0) in vec2 aPos;
uniform mat4 uVP; uniform vec3 uO, uBX, uBY; uniform vec2 uSize; out vec2 vUV;
void main(){ vUV = vec2(aPos.x + 0.5, 0.5 - aPos.y); gl_Position = uVP * vec4(uO + uBX * (aPos.x * uSize.x) + uBY * (aPos.y * uSize.y), 1.0); }`;
const HUD_FS = `#version 300 es
precision highp float; in vec2 vUV; uniform sampler2D uTex; uniform float uAlpha; out vec4 o;
void main(){ vec4 t = texture(uTex, vUV); o = vec4(t.rgb, t.a * uAlpha); }`;
const BLIT_VS = `#version 300 es
out vec2 vUV; void main(){ vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vUV = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const BLIT_FS = `#version 300 es
precision highp float; ${GLSL_COLOR} in vec2 vUV; uniform sampler2D uTex; out vec4 o;
// Environment tonemap_mode default = Linear (exposure 1, white 1): clamp, then linear -> sRGB for the 8-bit screen
void main(){ o = vec4(lin2srgb(clamp(texture(uTex, vUV).rgb, 0.0, 1.0)), 1.0); }`;

// HUD panel viewports (PanelLeftViewport / PanelRightViewport, 250x625): layers composited source-over in premultiplied 8-bit, the way the
// 2D canvas they used to be drawn in stores them; rows are kept top-down (canvas order), so texelFetch at gl_FragCoord copies 1:1
const LAYER_FS = `#version 300 es
precision highp float; uniform sampler2D uTex; uniform float uAlpha; out vec4 o;
void main(){ o = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0) * uAlpha; }`;
// then into the sRGB texture the quad samples: unpremultiplied as a canvas upload is, sRGB bytes kept (decoded here, encoded again by the sRGB target)
const PANEL_OUT_FS = `#version 300 es
precision highp float; ${GLSL_COLOR} uniform sampler2D uTex; out vec4 o;
void main(){ vec4 t = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0); o = t.a > 0.0 ? vec4(srgb2lin(clamp(t.rgb / t.a, 0.0, 1.0)), t.a) : vec4(0.0); }`;

// Replay viewer OrthogonalPanel (game.tscn): a StyleBoxFlat panel and the SubViewport's texture, drawn over the 3D view in screen (sRGB) space
const UI_VS = `#version 300 es
uniform vec4 uRect; out vec2 vUV;
void main(){ vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1); vUV = c; gl_Position = vec4(mix(uRect.xy, uRect.zw, c), 0.0, 1.0); }`;
const UI_FS = `#version 300 es
precision highp float; ${GLSL_COLOR} in vec2 vUV; out vec4 o;
uniform int uMode; uniform sampler2D uTex; uniform vec4 uBox; uniform float uRadius, uBorder; uniform vec4 uFill, uBorderCol;
float sdBox(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
void main(){
  if (uMode == 0) { vec4 t = texture(uTex, vUV); vec3 c = t.a > 0.0 ? t.rgb / t.a : vec3(0.0); o = vec4(lin2srgb(clamp(c, 0.0, 1.0)) * t.a, t.a); return; }
  vec2 p = gl_FragCoord.xy - (uBox.xy + uBox.zw * 0.5);
  float outer = clamp(0.5 - sdBox(p, uBox.zw * 0.5, uRadius), 0.0, 1.0);
  float inner = clamp(0.5 - sdBox(p, uBox.zw * 0.5 - uBorder, max(uRadius - uBorder, 0.0)), 0.0, 1.0);
  vec4 col = mix(uBorderCol, uFill, inner); col.a *= outer; o = vec4(col.rgb * col.a, col.a);
}`;

// GridGuides (settings): the + marks and faint lines; the corner brackets always draw
// Diagnostics only (not in the original): ?hdr=0 uses an 8-bit render target, ?off=prepass,notes,grid,hud skips those draws
const Q = new URLSearchParams(location.search), OFF = new Set((Q.get('off') || '').split(','));
export class GameRenderer {
  constructor(canvas) {
    const gl = this.gl = canvas.getContext('webgl2', { antialias: false,   // project.godot sets no msaa_3d / screen_space_aa: Godot default is no anti-aliasing
      alpha: false, premultipliedAlpha: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.canvas = canvas;
    this.cam = { position: [0, 0, 3.75], rotation: [0, 0, 0] };
    this.cursor = { position: [0, 0, 0], rotation: 0 };
    this.noteHitColor = [1, 1, 1]; this.space = null;
    this.quadP = compile(gl, QUAD_VS, QUAD_FS, 'quad');
    this.noteP = compile(gl, NOTE_VS, NOTE_FS, 'note');
    this.blitP = compile(gl, BLIT_VS, BLIT_FS, 'blit');
    this.uiP = compile(gl, UI_VS, UI_FS, 'ui'); this.uiVAO = gl.createVertexArray();
    this.cursors = [this.cursor]; this.cursorAlphas = null; this.fov = null; this.showOrtho = false;
    this.hudP = compile(gl, HUD_VS, HUD_FS, 'hud'); this.hudTex = new Map();
    this.layerP = compile(gl, BLIT_VS, LAYER_FS, 'panel layer'); this.panelOutP = compile(gl, BLIT_VS, PANEL_OUT_FS, 'panel out'); this.comboP = compile(gl, COMBO_VS, COMBO_FS, 'combo ring');
    this.panelBufs = new Map(); this.layerTex = new Map();
    this.hdr = !!gl.getExtension('EXT_color_buffer_float') && Q.get('hdr') !== '0';   // RGBA16F render target (Forward+ 3D buffer format)
    this.fbo = null; this.fbW = 0; this.fbH = 0; this.samples = 0; this.msFbo = null;   // AntiAliasing: Msaa3D sample count
    this.instBuf = gl.createBuffer(); this.maxInst = 0;
  }

  async load(base = 'assets/') {
    const gl = this.gl;
    const [grid, guides, cursor, obj, vis] = await Promise.all([
      loadImage(base + 'skin/game/grid.png'), loadImage(base + 'skin/game/grid_guides.png'), loadImage(base + 'skin/game/cursor.png'),
      fetch(base + 'meshes/squircle.obj').then((r) => r.text()), loadImage(base + 'skin/game/visibility_assist.png')]);
    this.tex = { grid: makeTexture(gl, grid), guides: makeTexture(gl, guides), cursor: makeTexture(gl, cursor), vis: makeTexture(gl, vis) };
    // quad geometry (unit square centred on origin)
    this.quadVAO = gl.createVertexArray(); gl.bindVertexArray(this.quadVAO);
    const qb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, qb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5, -.5, .5, -.5, -.5, .5, .5, .5]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.setNoteMesh(obj);   // note mesh (squircle.obj unless the NoteMesh setting says otherwise) + instance buffer
  }

  // SkinManager.loadMesh -> Runner: MultiMesh.Mesh = Skin.NoteMesh. Only the geometry changes; instances and materials stay.
  setNoteMesh(obj) {
    const gl = this.gl;
    const pos = parseOBJ(obj); this.noteVerts = pos.length / 3;
    if (this.noteVAO) { gl.deleteVertexArray(this.noteVAO); gl.deleteBuffer(this.noteMeshBuf); }
    this.noteVAO = gl.createVertexArray(); gl.bindVertexArray(this.noteVAO);
    const nb = this.noteMeshBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
  }

  resize() {
    // ?scale=0.75 renders the 3D view at 75% resolution and lets the browser stretch it (not in the original; default 1 = window size)
    const sc = Math.min(1, Math.max(0.25, parseFloat(new URLSearchParams(location.search).get('scale')) || 1));
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * sc;
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr)), h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  ensureTarget(w, h) {
    const gl = this.gl;
    if (this.fbo && this.fbW === w && this.fbH === h) return;
    if (this.fbo) { gl.deleteFramebuffer(this.fbo); gl.deleteTexture(this.fbTex); gl.deleteRenderbuffer(this.fbDepth); }
    this.fbTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this.hdr ? gl.RGBA16F : gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.fbDepth = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, this.fbDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    this.fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fbTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.fbDepth);
    this.fbW = w; this.fbH = h;
    this.ensureMsaa(w, h, true);
  }
  // Anti Aliasing (Viewport.Msaa3D): draw into multisampled buffers, then resolve into the target texture before the output blit
  setMsaa(n) { this.samples = Math.min(n, this.gl.getParameter(this.gl.MAX_SAMPLES)); if (this.fbW) this.ensureMsaa(this.fbW, this.fbH, true); }
  ensureMsaa(w, h, force) {
    const gl = this.gl;
    if (!force && (!!this.msFbo === this.samples > 0)) return;
    if (this.msFbo) { gl.deleteFramebuffer(this.msFbo); gl.deleteRenderbuffer(this.msColor); gl.deleteRenderbuffer(this.msDepth); this.msFbo = null; }
    if (!this.samples) return;
    this.msColor = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, this.msColor);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, this.hdr ? gl.RGBA16F : gl.RGBA8, w, h);
    this.msDepth = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, this.msDepth);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.DEPTH_COMPONENT24, w, h);
    this.msFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.msFbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.msColor);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.msDepth);
  }

  // ---- Game Space (SkinManager: settings.GameSpace, "skin" = the skin's GameSpace; default skin: grid) ----
  // SceneManager.addSpace -> BaseSpace.Load: NoteHitColor = skin.NoteColors[^1]; Game: UpdateState(true), UpdateMap(map)
  beginSpace(name, app, settings, coverBuffer) {
    this.noteHitColor = (app.noteColors?.[app.noteColors.length - 1] ?? [1, 1, 1]).slice(0, 3);
    if (name === 'waves') { (this.waves ??= new MenuBackground(this.canvas)).gameBegin(settings, coverBuffer); this.space = { name }; }
    else if (name === 'void' || name === 'solid') this.space = { name };
    else { this.spaces ??= new SpaceRenderer(this.gl, app, true); this.space = { name, s: this.spaces.gameBegin(name) }; }
  }
  // port-only: create the game space (shaders, textures, meshes, particle pre-simulation) during loading instead of on the first Play, so the first
  // song doesn't start with a stutter. The same instance is used when the game starts, as before.
  static spaceName(settings) { return settings.GameSpace === 'skin' ? 'grid' : settings.GameSpace; }   // "skin": the default skin's GameSpace (SkinConfig: grid)
  warmSpace(app) {
    const name = GameRenderer.spaceName(app.settings);
    if (name === 'waves') this.waves ??= new MenuBackground(this.canvas);
    else if (name !== 'void' && name !== 'solid') (this.spaces ??= new SpaceRenderer(this.gl, app, true)).scene(name);
  }
  // SkinManager.Load (Game Space changed): new space instances
  resetSpaces() { this.waves = null; this.spaces = null; this.space = null; }
  // BaseSpace._Process: while Playing, NoteHitColor = NoteHitColor.Lerp(LastHitColour, min(1, delta * 8)) when SpaceHitEffects; then the space's _Process
  updateSpace(deltaSec, lastHitColour, settings) {
    if (settings.SpaceHitEffects && lastHitColour) { const t = Math.min(1, deltaSec * 8); for (let i = 0; i < 3; i++) this.noteHitColor[i] += (lastHitColour[i] - this.noteHitColor[i]) * t; }
    if (this.space?.s) { this.space.s.hit = [...this.noteHitColor, 1]; this.spaces.step(this.space.s, deltaSec, settings, performance.now()); }   // Time.GetTicksMsec
  }
  // the world's background (linear): the space's WorldEnvironment
  spaceBackground() {
    const sp = this.space;
    if (sp?.s) return this.spaces.background(sp.s);
    if (sp?.name === 'solid') {   // Solid.updateColor(NoteHitColor) while Playing: Darkened(0.9), background_energy_multiplier 1.2
      return this.noteHitColor.map((v) => { v *= 0.1; return (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)) * 1.2; });
    }
    return [0, 0, 0];   // void (custom colour, black); waves: the sky covers it
  }
  spaceFog() { return this.space?.s ? this.spaces.fog(this.space.s) : { on: false }; }
  drawSpace(proj, vp, view, cp, camRot, sky) {
    const sp = this.space; if (!sp) return [];
    if (sp.s) return this.spaces.gameDraw(sp.s, proj, view, cp, camRot, sky);
    // the water plane is edge-on to the orthographic replay camera: nothing to draw there
    if (sp.name === 'waves' && sky) {
      this.waves.gameSky(this.msFbo || this.fbo, this.fbW, this.fbH, proj, camRot);
      return [{ p: 0, d: Math.hypot(cp[0], cp[1] + 2.01, cp[2]), draw: () => this.waves.gameWater(vp, cp, this.fbW, this.fbH) }];   // Water AABB centre (0, -2.01, 0)
    }
    return [];
  }

  // Builds the instance list exactly like NoteRenderer.Render and draws a frame.
  render(attempt, runner, progress, settings, noteColors, hudItems = []) {
    const gl = this.gl; this.resize();
    if (!OFF.has('hud')) for (const it of hudItems) if (it.panel) it.tex = this.compositePanel(it.panel);   // SubViewports render before the 3D view
    const w = this.canvas.width, h = this.canvas.height;
    this.ensureTarget(w, h); gl.bindFramebuffer(gl.FRAMEBUFFER, this.msFbo || this.fbo);
    gl.viewport(0, 0, w, h);
    const bg = this.spaceBackground();
    gl.clearColor(bg[0], bg[1], bg[2], 1); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const proj = perspective(this.fov ?? settings.FoV, w / h, 0.05, 4000);   // Camera.Fov = Runner settings.FoV (a replay's own FoV while watching one)
    const [cx, cy, cz] = this.cam.position, [rx, ry] = this.cam.rotation ?? [0, 0, 0];
    // view = inverse(camera transform); basis = Basis.FromEuler(rotation, YXZ) (Camera3D.Rotation; z is always 0 here)
    const sx = Math.sin(rx), cxr = Math.cos(rx), sy = Math.sin(ry), cyr = Math.cos(ry);
    const X = [cyr, 0, -sy], Y = [sy * sx, cxr, cyr * sx], Z = [sy * cxr, -sx, cyr * cxr];   // basis columns
    const dot = (a) => a[0] * cx + a[1] * cy + a[2] * cz;
    const view = new Float32Array([X[0], Y[0], Z[0], 0, X[1], Y[1], Z[1], 0, X[2], Y[2], Z[2], 0, -dot(X), -dot(Y), -dot(Z), 1]);
    const vp = mulMat(proj, view);

    // --- alpha list (RenderForwardClustered: sort_by_reverse_depth_and_priority). Every object here is an alpha material:
    // priority ascending, then farthest first by distance camera -> AABB centre. Depth test on, no depth write
    // (depth_draw_opaque); the note MultiMesh (ALPHA_DEPTH_PRE_PASS) first writes depth for alpha >= 0.99 in the depth prepass.
    const inst = this.buildNotes(attempt, runner, progress, settings, noteColors); this.lastNoteCount = inst.length / 8;
    const camRot = new Float32Array([...X, ...Y, ...Z]), fog = this.spaceFog();
    const drawWorld = (vp, view, cx, cy, cz, proj, sky) => {
    // the space's own geometry: opaque now (before the depth prepass), its transparent draws into this alpha list
    const spaceTrans = OFF.has('space') ? [] : this.drawSpace(proj, vp, view, [cx, cy, cz], camRot, sky);
    gl.depthFunc(gl.LEQUAL);                                   // Godot reverse-Z GREATER_OR_EQUAL
    gl.colorMask(false, false, false, false); gl.depthMask(true); gl.disable(gl.BLEND);
    if (!OFF.has('prepass')) this.drawNotes(vp, inst, settings, true);
    gl.colorMask(true, true, true, true); gl.depthMask(false);
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const dist = (x, y, z) => Math.hypot(x - cx, y - cy, z - cz), list = [...spaceTrans];
    if (inst.length && !OFF.has('notes')) { // MultiMesh AABB from this frame's instances (mesh extent noteSize/2 in x/y/z)
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < inst.length; i += 8) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], inst[i + k]); mx[k] = Math.max(mx[k], inst[i + k]); }
      list.push({ p: 0, d: dist((mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2), draw: () => this.drawNotes(vp, inst, settings, false) });
    }
    const quad = (tex, cxq, cyq, czq, sx, sy, a, rot = 0, fogged = false) => { const qu = this.quadP.u; gl.useProgram(this.quadP.program); gl.uniformMatrix4fv(qu.uVP, false, vp); gl.uniform1i(qu.uTex, 0); gl.bindVertexArray(this.quadVAO);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform3f(qu.uCenter, cxq, cyq, czq); gl.uniform2f(qu.uSize, sx, sy); gl.uniform1f(qu.uAlpha, a); gl.uniform1f(qu.uRot, rot * Math.PI / 180); gl.uniformMatrix4fv(qu.uView, false, view); const fogOn = fogged && fog.on; gl.uniform1f(qu.uFogOn, fogOn ? 1 : 0); if (fogOn) { gl.uniform3fv(qu.uFog, fog.color); gl.uniform1f(qu.uFogBegin, fog.begin); gl.uniform1f(qu.uFogEnd, fog.end); gl.uniform1f(qu.uFogCurve, fog.curve); gl.uniform1f(qu.uFogDensity, fog.density); } gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); };
    // Grid/VisibilityAssist (game.tscn): 300x300 quad at z=-140, unshaded alpha, GeometryInstance Transparency 0.25, fog NOT disabled: the game space's
    // WorldEnvironment depth fog applies to it, per fragment
    if (this.visAssist && !OFF.has('grid')) list.push({ p: 0, d: dist(0, 0, -140), draw: () => quad(this.tex.vis, 0, 0, -140, 300, 300, 0.75, 0, true) });
    if (settings.GridGuides && !OFF.has('grid')) list.push({ p: 0, d: dist(0, 0, -0.2), draw: () => quad(this.tex.guides, 0, 0, -0.2, 4.04, 4.04, 1) });   // GridGuides: scale 1.01, z=-0.2
    if (!OFF.has('grid')) list.push({ p: 0, d: dist(0, 0, 0), draw: () => quad(this.tex.grid, 0, 0, 0, 4, 4, 1) });                                    // Grid quad 4x4
    const cs = CURSOR_SIZE * settings.CursorScale;                                                                          // Grid.Init: CURSOR_SIZE * CursorScale
    // cursors: cursorMesh (+ one duplicate per extra replay being watched); alpha = 1 - Transparency (Grid.Init, or CursorManager.ShowCursor / HideCursor during replays)
    this.cursors.forEach((c, i) => { const [kx, ky] = c.position, al = this.cursorAlphas ? this.cursorAlphas[i] : Math.min(Math.max(settings.CursorOpacity, 0), 1);
      if (c.visible !== false) list.push({ p: 0, d: dist(kx, ky, 0), draw: () => quad(this.tex.cursor, kx, ky, 0, cs, cs, al, c.rotation ?? 0) }); });   // cursorMesh.RotationDegrees about +Z
    // TrailRenderer's CursorTrail MultiMesh (game.tscn): unshaded alpha-blended 1x1 quads scaled by the cursor size, rotated about +Z, drawn in instance order; its
    // sort depth uses the MultiMesh AABB (union of the transformed 1x1 quads) like the notes; GeometryInstance Transparency = 1 - CursorOpacity
    const tmm = this.trail?.mm;
    if (tmm && tmm.inst.length) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const t of tmm.inst) { const h = tmm.size * (Math.abs(Math.cos(t.rot)) + Math.abs(Math.sin(t.rot))) / 2; x0 = Math.min(x0, t.x - h); x1 = Math.max(x1, t.x + h); y0 = Math.min(y0, t.y - h); y1 = Math.max(y1, t.y + h); }
      const co = Math.min(Math.max(settings.CursorOpacity, 0), 1);
      list.push({ p: 0, d: dist((x0 + x1) / 2, (y0 + y1) / 2, 0), draw: () => { for (const t of tmm.inst) if (t.a > 0) quad(this.tex.cursor, t.x, t.y, 0, tmm.size, tmm.size, t.a * co, t.rot * 180 / Math.PI); } });
    }
    if (!OFF.has('hud')) for (const it of hudItems) list.push({ p: it.priority, d: dist(it.o[0], it.o[1], it.o[2]), draw: () => this.drawHudItem(vp, it) });
    list.sort((A, B) => (A.p === B.p ? B.d - A.d : A.p - B.p));
    gl.disable(gl.CULL_FACE);
    for (const e of list) e.draw();
    gl.depthMask(true);
    };
    drawWorld(vp, view, cx, cy, cz, proj, true);
    if (this.msFbo) {   // MSAA resolve
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msFbo); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    }
    // --- output: linear buffer -> sRGB screen ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.blitP.program); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.fbTex); gl.uniform1i(this.blitP.u.uTex, 0);
    gl.bindVertexArray(this.quadVAO); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    if (this.showOrtho) this.drawOrtho(drawWorld, w, h);
  }

  // OrthogonalPanel: Panel at ReplayViewer (32, H - 84) + (-5, -310)..(259, -46); its SubViewportContainer (256 x 256 at (-20, -20) of the
  // panel, scale 1.2) shows a SubViewport (256 x 256, transparent) of the same world seen by an orthographic Camera3D (size 4.5, z 0.609, far 139)
  drawOrtho(drawWorld, w, h) {
    const gl = this.gl, S = 256;
    if (!this.orthoFbo) {
      this.orthoTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.orthoTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, this.hdr ? gl.RGBA16F : gl.RGBA8, S, S);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const depth = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, depth); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, S, S);
      this.orthoFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.orthoFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.orthoTex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.orthoFbo); gl.viewport(0, 0, S, S);
    gl.clearColor(0, 0, 0, 0); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST);
    const half = 4.5 / 2, n = 0.05, fa = 139, cz = 0.60892284;
    const proj = new Float32Array([1 / half, 0, 0, 0, 0, 1 / half, 0, 0, 0, 0, -2 / (fa - n), 0, 0, 0, -(fa + n) / (fa - n), 1]);
    const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -cz, 1]);
    drawWorld(mulMat(proj, view), view, 0, 0, cz, proj, false);   // transparent_bg: no background or sky
    // composite on the screen (sRGB), premultiplied
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.uiP.program); gl.bindVertexArray(this.uiVAO); const u = this.uiP.u;
    const k = w / (this.canvas.clientWidth || w), H = h / k;   // CSS px -> framebuffer px
    const rect = (x0, y0, x1, y1) => gl.uniform4f(u.uRect, (x0 * k) / w * 2 - 1, 1 - (y1 * k) / h * 2, (x1 * k) / w * 2 - 1, 1 - (y0 * k) / h * 2);
    const px = 27, py = H - 394, pw = 264;   // panel
    rect(px - 2, py - 2, px + pw + 2, py + pw + 2);
    gl.uniform1i(u.uMode, 1); gl.uniform4f(u.uBox, px * k, h - (py + pw) * k, pw * k, pw * k); gl.uniform1f(u.uRadius, 12 * k); gl.uniform1f(u.uBorder, 2 * k);
    gl.uniform4f(u.uFill, 0, 0, 0, 0.8784314); gl.uniform4f(u.uBorderCol, 0, 0, 0, 0.6);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const cx0 = px - 20, cy0 = py - 20, cs = S * 1.2;   // SubViewportContainer
    rect(cx0, cy0, cx0 + cs, cy0 + cs); gl.uniform1i(u.uMode, 0);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.orthoTex); gl.uniform1i(u.uTex, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND); gl.bindVertexArray(null);
  }

  buildNotes(attempt, runner, progress, settings, noteColors) {
    const notes = attempt.Objects.Note, start = runner.ObjectIndicesStart.Note, end = runner.ObjectIndicesEnd.Note;
    const ar = settings.ApproachRate, ad = settings.ApproachDistance, at = settings.ApproachTime;
    const fadeIn = settings.FadeIn / 100, fadeOut = settings.FadeOut / 100;
    const noteOpacity = settings.NoteOpacity, exp = Math.max(Number.EPSILON, settings.NoteOpacityExponent);
    const pushback = settings.Pushback, speed = attempt.Speed;
    const hitWindowDepth = pushback ? HIT_WINDOW * ar / 1000 : 0;
    const out = [], mods = attempt.Modifiers.filter((m) => m.render);
    const note = { X: 0, Y: 0, Index: 0, Transform: { x: 0, y: 0, z: 0, rot: 0 }, Opacity: 1 };   // the Note as render modifiers see it
    for (let i = start; i < end; i++) {                      // NoteRenderer.Process: notes[start..end], instance i = note start+i
      const n = notes[i];
      // NoteRenderer.doRender
      if (!(n.Millisecond - progress >= (pushback ? -HIT_WINDOW * speed : 0) && n.Millisecond - progress <= at * 1000 * speed) || n.LastResult === HitResult.Hit) continue;
      const depth = (n.Millisecond - progress) / (1000 * at) * ad / speed;
      const p = 1 - Math.max(0, (depth + hitWindowDepth) / (ad + hitWindowDepth));
      let opacity = 1;
      if (fadeIn > 0) opacity = Math.min(1, p / fadeIn);
      if (fadeOut > 0 && attempt.UseFadeOut) opacity -= 1 - Math.min(1, (1 - p) / fadeOut);
      // note.Transform.Origin = (X, Y, -depth); then every IObjectRenderModifier<Note>.ModifyRenderObject
      const T = note.Transform; T.x = n.X; T.y = n.Y; T.z = -depth; T.rot = 0;
      if (mods.length) { note.X = n.X; note.Y = n.Y; note.Index = n.Index; note.Opacity = opacity; for (const m of mods) m.ModifyRenderObject(note, attempt); opacity = note.Opacity; }
      const c = noteColors[n.Index % noteColors.length];
      const a = Math.min(Math.max(Math.pow(Math.max(0, opacity * noteOpacity), exp), 0), 1);
      out.push(T.x, T.y, T.z, T.rot, c[0], c[1], c[2], a);
    }
    return out;
  }

  hudTexture(it) { // ViewportTexture / font atlas / imported texture: sampled as sRGB (source_color), linear filter (+ mipmaps for imported textures that have them)
    const gl = this.gl; let e = this.hudTex.get(it.src);
    if (!e) { e = { tex: gl.createTexture(), ver: -1 }; this.hudTex.set(it.src, e); }
    if (e.ver !== it.ver) {
      gl.bindTexture(gl.TEXTURE_2D, e.tex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, it.src);
      if (it.mips) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, it.mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      e.ver = it.ver;
    }
    return e.tex;
  }

  // A HUD panel viewport: its layers (Hud.panels) composited into a 250x625 buffer, then into the sRGB texture its quad samples.
  // Only redone when a layer's content, opacity or the ring's values change; label layers are uploaded only when their text was redrawn.
  compositePanel(panel) {
    const gl = this.gl, W = 250, H = 625;
    let b = this.panelBufs.get(panel.id);
    if (!b) {
      const tex = (fmt) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, W, H);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t; };
      const fb = (t) => { const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return f; };
      b = { work: tex(gl.RGBA8), out: tex(gl.SRGB8_ALPHA8), key: null }; b.workFb = fb(b.work); b.outFb = fb(b.out);
      this.panelBufs.set(panel.id, b);
    }
    const key = panel.layers.map((l) => l.key).join(';');
    if (key === b.key) return b.out;
    b.key = key;
    const blend = gl.isEnabled(gl.BLEND), depth = gl.isEnabled(gl.DEPTH_TEST), cull = gl.isEnabled(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.colorMask(true, true, true, true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.workFb); gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);   // source-over, premultiplied
    gl.bindVertexArray(this.uiVAO); gl.activeTexture(gl.TEXTURE0);
    for (const l of panel.layers) {
      if (l.ring) { drawComboRing(gl, this.comboP, l.ring.progress, l.ring.colour, l.ring.sides); continue; }
      if (l.alpha <= 0) continue;
      let e = this.layerTex.get(l.src);
      if (!e) { e = { tex: gl.createTexture(), ver: null }; this.layerTex.set(l.src, e); }
      gl.bindTexture(gl.TEXTURE_2D, e.tex);
      const ver = l.key.slice(0, l.key.indexOf('|'));
      if (e.ver !== ver) {   // the canvas is premultiplied already, so this upload is exact
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, l.src);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        e.ver = ver;
      }
      gl.useProgram(this.layerP.program); gl.uniform1i(this.layerP.u.uTex, 0); gl.uniform1f(this.layerP.u.uAlpha, l.alpha);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.outFb);
    gl.useProgram(this.panelOutP.program); gl.bindTexture(gl.TEXTURE_2D, b.work); gl.uniform1i(this.panelOutP.u.uTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    if (blend) gl.enable(gl.BLEND); if (depth) gl.enable(gl.DEPTH_TEST); if (cull) gl.enable(gl.CULL_FACE);
    return b.out;
  }

  drawHudItem(vp, it) {
    if (it.alpha <= 0) return;
    const gl = this.gl, u = this.hudP.u, tex = it.tex ?? this.hudTexture(it);
    gl.useProgram(this.hudP.program); gl.uniformMatrix4fv(u.uVP, false, vp);
    gl.uniform3fv(u.uO, it.o); gl.uniform3fv(u.uBX, it.b[0]); gl.uniform3fv(u.uBY, it.b[1]); gl.uniform2f(u.uSize, it.w, it.h);
    gl.uniform1f(u.uAlpha, it.alpha); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(u.uTex, 0);
    if (it.cull) { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); } else gl.disable(gl.CULL_FACE);
    const depth = it.noDepth && gl.isEnabled(gl.DEPTH_TEST); if (depth) gl.disable(gl.DEPTH_TEST);   // no_depth_test
    gl.bindVertexArray(this.quadVAO); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.disable(gl.CULL_FACE);
    if (depth) gl.enable(gl.DEPTH_TEST);
  }

  drawNotes(vp, arr, settings, prepass) {
    const gl = this.gl, count = arr.length / 8; if (!count) return;
    gl.useProgram(this.noteP.program); gl.uniformMatrix4fv(this.noteP.u.uVP, false, vp);
    gl.uniform1f(this.noteP.u.uScale, settings.NoteSize / 2);   // Transform3D basis = noteSize/2
    gl.uniform1i(this.noteP.u.uPrepass, prepass ? 1 : 0);
    gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
    gl.bindVertexArray(this.noteVAO); gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    // reuse one staging array and GPU buffer; grow (x2) only when a frame needs more notes than before
    if (!this.instArr || this.instArr.length < arr.length) { this.instArr = new Float32Array(Math.max(arr.length, (this.instArr?.length || 64) * 2)); gl.bufferData(gl.ARRAY_BUFFER, this.instArr.byteLength, gl.DYNAMIC_DRAW); }
    this.instArr.set(arr); gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instArr, 0, arr.length);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, this.noteVerts, count);
    gl.disable(gl.CULL_FACE);
  }
}

function mulMat(a, b) { const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; }
