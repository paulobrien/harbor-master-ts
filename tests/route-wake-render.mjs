// Synthetic checks for the route and wake appearance in default and high-contrast cue modes; no original game files.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'harbor-route-render-'));
try {
  let source = (await readFile('src/game.ts', 'utf8')).replace(/\r\n/g, '\n');
  const marker = '  reset();\n  render();\n  return {';
  assert.ok(source.includes(marker));
  source = source.replace(marker, `  reset();\n  render();\n  (globalThis as any).__renderTest = {level, update, render, pushShip:(s:any)=>ships.push(s)};\n  return {`);
  const output = join(dir, 'game.cjs');
  await build({stdin:{contents:source, sourcefile:'game.ts', resolveDir:resolve('src'), loader:'ts'},outfile:output,bundle:true,platform:'node',format:'cjs',logLevel:'silent'});
  const { createGame } = await import(pathToFileURL(output).href);

  const strokes = [], images = [], stack = [];
  let ops = [];
  const context = {
    globalAlpha: 1, lineWidth: 1, strokeStyle: '', fillStyle: '', dash: [],
    save() { stack.push({globalAlpha:this.globalAlpha,lineWidth:this.lineWidth,strokeStyle:this.strokeStyle,fillStyle:this.fillStyle,dash:[...this.dash]}); },
    restore() { Object.assign(this, stack.pop()); },
    setLineDash(dash) { this.dash = [...dash]; },
    beginPath() { ops = []; },
    moveTo(x, y) { ops.push({op:'moveTo', x, y}); },
    lineTo(x, y) { ops.push({op:'lineTo', x, y}); },
    arc(x, y, r) { ops.push({op:'arc', x, y, r}); },
    ellipse(x, y, rx, ry) { ops.push({op:'ellipse', x, y, rx, ry}); },
    closePath() { ops.push({op:'closePath'}); },
    stroke() { strokes.push({color:this.strokeStyle,width:this.lineWidth,dash:[...this.dash],ops:[...ops]}); },
    drawImage(...args) { images.push({args,alpha:this.globalAlpha}); },
    clearRect() {}, fillRect() {}, translate() {}, rotate() {}, fill() {}, strokeRect() {}, fillText() {},
  };
  const events = {};
  const canvas = {style:{},getContext:()=>context,addEventListener(name,handler){events[name]=handler},removeEventListener(){},
    getBoundingClientRect:()=>({left:0,top:0,width:1024,height:768}),setPointerCapture(){},hasPointerCapture(){return true},releasePointerCapture(){}};
  const sprites = {complete:true,naturalWidth:512,naturalHeight:512};
  const assets = {background:{complete:false,naturalWidth:0},sprites,music:new Blob(),sounds:{},
    levelText:'mapSize 1024 768\ndockElement\n900 700\n0\n0\n1\n1\n0\ndockElement\n600 700\n0\n0\n1\n1\n1\ndockElement\n300 700\n0\n0\n1\n1\n2\n'};
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const game = createGame(canvas, assets);
  const test = globalThis.__renderTest;
  const boat = {id:1,x:100,y:100,angle:0,speed:40,size:0,cargoType:0,cargo:1,state:'sailing',
    path:[{x:900,y:68}],dock:null,targetDock:test.level.docks[0],unloadTime:0,entered:true};
  test.pushShip(boat);

  // --- Default mode (classic continuous blue/red routes, no extra dock/hull/crate markings) ---
  const summary = list => list.map(({color, width, dash}) => ({color, width, dash}));
  strokes.length = 0;
  test.render();
  assert.deepEqual(summary(strokes), [{color:'rgba(166, 196, 227, .4)',width:4,dash:[]}], 'a valid route is one continuous translucent line by default');
  boat.path = [{x:300,y:100}];
  boat.targetDock = null;
  strokes.length = 0;
  test.render();
  assert.deepEqual(summary(strokes), [{color:'rgb(217, 85, 77)',width:3,dash:[]}], 'an unfinished route is one continuous red line by default');

  boat.path = [];
  test.update(.16);
  images.length = 0;
  test.render();
  const foam = () => images.filter(({args}) => args[0] === sprites && args[1] === 146 && args[2] === 22 && args[3] === 29 && args[4] === 22);
  assert.equal(foam().length, 1, 'a moving small boat leaves a wake sprite');
  const originalAlpha = foam()[0].alpha;
  assert.ok(originalAlpha > .9 && originalAlpha <= 1);
  test.update(.1);
  images.length = 0;
  test.render();
  assert.equal(foam().length, 1);
  assert.ok(foam()[0].alpha < originalAlpha, 'existing wake fades with time');

  boat.speed = 0;
  test.update(.2);
  images.length = 0;
  test.render();
  assert.equal(foam().length, 1, 'a stationary boat does not create new wake');
  game.restart();
  images.length = 0;
  test.render();
  assert.equal(foam().length, 0, 'a new shift clears the previous wake');

  boat.x = 100; boat.y = 100; boat.speed = 40; boat.path = [];
  test.pushShip(boat);
  const pointer = (x,y) => ({pointerId:7,clientX:x,clientY:y,preventDefault(){}});
  const flashes = () => images.filter(({args}) => args[0] === sprites && args[1] === 0 && args[2] === 96 && args[3] === 32 && args[4] === 32);
  events.pointerdown(pointer(100,100));
  images.length = 0;
  test.render();
  assert.equal(flashes().length, 1, 'starting a touch produces the original feedback flash');
  assert.equal(flashes()[0].alpha, .75);
  assert.deepEqual(flashes()[0].args.slice(5), [52,52,96,96], 'the flash starts centred on the touch at triple size');
  events.pointermove(pointer(590,68));
  images.length = 0;
  test.render();
  assert.deepEqual(flashes()[0].args.slice(5), [52,52,96,96], 'a non-matching dock does not trigger a target flash');
  events.pointermove(pointer(890,68));
  images.length = 0;
  strokes.length = 0;
  test.render();
  assert.deepEqual(flashes()[0].args.slice(5), [852,20,96,96], 'a matching dock receives a centred flash');
  assert.equal(strokes[0].color,'rgba(166, 196, 227, .4)', 'an accepted dock target changes the route to the original valid colour');
  assert.deepEqual(boat.path.at(-1),{x:900,y:68}, 'the displayed route ends at the dock center');
  events.pointerup(pointer(890,68));
  test.update(.1);
  images.length = 0;
  test.render();
  assert.ok(Math.abs(flashes()[0].alpha - .55) < 1e-9, 'the dock flash fades');
  assert.ok(Math.abs(flashes()[0].args[7] - 89.6) < 1e-9, 'the dock flash shrinks');
  test.update(.3);
  images.length = 0;
  test.render();
  assert.equal(flashes().length, 0, 'the dock flash disappears after 0.375 seconds');

  // --- Opt-in high-contrast canvas cues mode ---
  const shapeOf = strokeOps => {
    if (strokeOps.some(o => o.op === 'arc')) return 'circle';
    const lines = strokeOps.filter(o => o.op === 'lineTo').length;
    if (lines === 3) return 'triangle';
    if (lines === 4) return 'square';
    return 'other';
  };
  const unroutedMarkers = () => strokes.filter(s => s.ops.some(o => o.op === 'ellipse') && s.dash.length === 2);

  boat.x = 100; boat.y = 100;
  boat.path = [{x:900,y:68}];
  boat.targetDock = test.level.docks[0];
  strokes.length = 0;
  game.setCanvasCues(true);
  const validLineStrokes = strokes.filter(s => s.ops[0]?.op === 'moveTo' && s.ops[0].x === 100 && s.ops[0].y === 100);
  assert.deepEqual(summary(validLineStrokes), [
    {color:'#092b35', width:7, dash:[]},
    {color:'#ffffff', width:3.5, dash:[]},
  ], 'high-contrast mode renders a valid route with a dark casing under a solid white stroke');
  const validRing = strokes.filter(s => s.ops[0]?.op === 'arc' && s.ops[0].x === 900 && s.ops[0].y === 68 && s.ops[0].r === 7);
  assert.deepEqual(summary(validRing), [
    {color:'#092b35', width:5, dash:[]},
    {color:'#ffffff', width:2.5, dash:[]},
  ], 'high-contrast mode ends a valid route with a dark-cased solid endpoint ring');
  assert.equal(unroutedMarkers().length, 0, 'a validly routed boat does not show the unrouted marker');

  boat.path = [{x:300,y:100}];
  boat.targetDock = null;
  strokes.length = 0;
  test.render();
  const invalidLineStrokes = strokes.filter(s => s.ops[0]?.op === 'moveTo' && s.ops[0].x === 100 && s.ops[0].y === 100);
  assert.deepEqual(summary(invalidLineStrokes), [
    {color:'#092b35', width:6, dash:[]},
    {color:'#ff8b82', width:3, dash:[10, 8]},
  ], 'high-contrast mode renders an invalid route with a dark casing under a dashed inner stroke');
  const invalidCross = strokes.filter(s => s.ops.filter(o => o.op === 'moveTo').length === 2 && s.ops[0].x === 294 && s.ops[0].y === 94);
  assert.deepEqual(summary(invalidCross), [
    {color:'#092b35', width:5, dash:[]},
    {color:'#ff8b82', width:2.5, dash:[]},
  ], 'high-contrast mode ends an invalid route with a dark-cased endpoint cross');
  assert.equal(unroutedMarkers().length, 1, 'an unrouted sailing boat shows a dashed non-color hull marker');
  assert.deepEqual(unroutedMarkers()[0].dash, [5, 4]);

  boat.state = 'docking';
  strokes.length = 0;
  test.render();
  assert.equal(unroutedMarkers().length, 0, 'the unrouted marker disappears once the boat docks');
  boat.state = 'sailing';

  // Verify matching geometric symbols for cargo types 0, 1, 2 on docks and crates in both sprite and fallback modes.
  for (const loaded of [true, false]) {
    sprites.complete = loaded;
    sprites.naturalWidth = loaded ? 512 : 0;
    for (const [cargoType, expectedShape] of [[0, 'circle'], [1, 'triangle'], [2, 'square']]) {
      boat.cargoType = cargoType;
      boat.cargo = 1;
      boat.path = [];
      boat.targetDock = null;
      strokes.length = 0;
      test.render();
      const dock = test.level.docks[cargoType];
      const dockSymbol = strokes.find(s => s.width === 2 && s.color === '#092b35' && s.ops.every(o => (o.x === undefined || Math.abs(o.x - dock.x) < 10) && (o.y === undefined || Math.abs(o.y - dock.y) < 10)) && (!s.ops[0] || s.ops[0].r !== 11));
      const crateSymbol = strokes.find(s => s.width === 1.5 && s.color === '#092b35');
      assert.equal(shapeOf(dockSymbol.ops), expectedShape, `dock cargo ${cargoType} renders ${expectedShape} (sprites=${loaded})`);
      assert.equal(shapeOf(crateSymbol.ops), expectedShape, `crate cargo ${cargoType} renders ${expectedShape} (sprites=${loaded})`);
      assert.equal(unroutedMarkers().length, 1, `unrouted marker renders in ${loaded ? 'sprite' : 'fallback'} mode`);
    }
  }
  sprites.complete = true;
  sprites.naturalWidth = 512;
  boat.cargoType = 0;

  // Disabling high-contrast canvas cues restores the default continuous route and removes overlay markings.
  boat.path = [{x:900,y:68}];
  boat.targetDock = test.level.docks[0];
  strokes.length = 0;
  game.setCanvasCues(false);
  assert.deepEqual(summary(strokes), [{color:'rgba(166, 196, 227, .4)',width:4,dash:[]}], 'disabling canvas cues restores the original continuous route with no extra overlays');

  game.destroy();
  console.log('PASS: default continuous routes/wakes/flashes and opt-in high-contrast canvas cues');
} finally {
  await rm(dir, {recursive:true,force:true});
}
