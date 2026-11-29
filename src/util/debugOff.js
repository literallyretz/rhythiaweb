// Diagnostics only (not in the original): ?off=blur,mask,masklist,maskring,maskcov,maskbtn,blend,stroke,outline,mapinfo,cursor,hover,list,menu,bg turns the menu effect off so ?perf=1 shows what it costs.
// (the game renderer reads the same ?off list for prepass,notes,grid,hud)
const OFF = new Set((new URLSearchParams(location.search).get('off') || '').split(','));
const CSS = {
  blur: '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}',                       // the ui_blur panels behind the top bar, list and jukebox
  mask: '*,*::before,*::after{-webkit-mask:none!important;mask:none!important}',                         // outline rings and the cover tint
  // the masks one group at a time (to find which one costs the time)
  masklist: '#mlMask{-webkit-mask:none!important;mask:none!important}',                                   // the map list's fade mask (maplist_mask.png)
  maskring: '.mb .out{-webkit-mask:none!important;mask:none!important}',                                  // the map buttons' outline rings (cursor light inside)
  maskcov: '.mb .cov{-webkit-mask:none!important;mask:none!important}',                                   // the map buttons' cover fade
  maskbtn: '.gb::before,.tbtn::before,.mi-start::after{-webkit-mask:none!important;mask:none!important}', // the theme button rings
  blend: '*,*::before,*::after{mix-blend-mode:normal!important}',                                         // cover tint multiply
  stroke: '*{-webkit-text-stroke:0!important}',                                                           // text outlines
  outline: '.mi-ol{display:none!important}',                                                              // cursor-lit outlines of the map info panels
  mapinfo: '#mapInfo{display:none!important}',                                                            // the whole map info panel
  cursor: '#menuCursor{display:none!important}body.noNative,body.noNative *{cursor:auto!important}',     // the in-game cursor image drawn in menus (shows the native one)
  hover: '#menu *{pointer-events:none!important}',                                                        // no hover or hit-testing inside the menu
  list: '#mapList{display:none!important}',                                                               // the map list
  menu: '#menu{visibility:hidden!important}',                                                             // the whole menu layer (background and cursor remain)
};
const css = Object.keys(CSS).filter((k) => OFF.has(k)).map((k) => CSS[k]).join('\n');
if (css) { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); }
export const offBackground = OFF.has('bg');                                                               // skip drawing the menu background shader
