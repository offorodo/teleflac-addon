// Layout pass for the manager dashboard. It only reorders, groups and restyles what the other UI modules already
// provide: no tab, control, id or script is added or removed here. Like the other UI modules, the css and js strings
// are spliced into the manager page, so they contain no backticks, no dollar-brace and no backslashes.

// Tabs in the order the README lists them, in four groups: overview, library, system tools, monitoring.
export const TAB_GROUPS = [
  ["overview"],
  ["sources", "library"],
  ["cachemgr", "temporary", "backup"],
  ["activity", "deployments"],
];

const NAV_OPEN = '<nav class="tabs">';
const TAB_RE = /<button class="tab( active)?" data-tab="([a-z]+)">([\s\S]*?)<\/button>/g;

// Rebuilds the tab bar in TAB_GROUPS order and moves it directly under the page header, so the navigation is the first
// thing on every screen instead of sitting below the hero. Tabs that are not listed are kept, after the last group.
// Throws (like the anchors in MANAGE_HTML) if the navigation markup is not what this expects, so a future edit cannot
// silently drop a tab.
export function arrangeManager(html) {
  if (html.split(NAV_OPEN).length !== 2) throw new Error("manager page navigation not found exactly once");
  if (html.split("</header>").length !== 2) throw new Error("manager page header not found exactly once");
  const nav = /<nav class="tabs">([\s\S]*?)<\/nav>/.exec(html);
  if (!nav) throw new Error("manager page navigation is not closed");

  const tabs = new Map();
  for (const m of nav[1].matchAll(TAB_RE)) {
    if (tabs.has(m[2])) throw new Error(`manager tab listed twice: ${m[2]}`);
    tabs.set(m[2], { active: Boolean(m[1]), label: m[3] });
  }
  if (nav[1].replace(TAB_RE, "").trim() !== "") throw new Error("manager navigation holds markup other than tab buttons");

  const listed = new Set(TAB_GROUPS.flat());
  const groups = [...TAB_GROUPS, [...tabs.keys()].filter((id) => !listed.has(id))];
  const out = [];
  for (const group of groups) {
    let first = true;
    for (const id of group) {
      const tab = tabs.get(id);
      if (!tab) continue;
      const cls = ["tab", tab.active ? "active" : "", first && out.length ? "gs" : ""].filter(Boolean).join(" ");
      out.push(`<button class="${cls}" data-tab="${id}">${tab.label}</button>`);
      first = false;
    }
  }
  if (out.length !== tabs.size) throw new Error("manager tab bar lost a tab while being rearranged");

  const bar = `${NAV_OPEN}${out.join("")}</nav>`;
  return html.replace(nav[0], () => "").replace("</header>", () => `</header>\n${bar}`);
}

const css = `
.top{margin-bottom:14px!important;padding-bottom:14px!important}
.tabs{flex-wrap:nowrap!important;gap:4px!important;margin:0 0 18px!important;padding:5px!important;scroll-snap-type:x proximity;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.tabs::-webkit-scrollbar{display:none}
.tab{flex:none;white-space:nowrap;scroll-snap-align:center;padding:8px 15px!important;font-size:14px}
.tab.gs{margin-left:10px;position:relative}
.tab.gs::before{content:"";position:absolute;left:-8px;top:26%;height:48%;width:1px;background:#d2d2d7}

.hero.hero2{grid-template-columns:auto minmax(0,1fr)!important;gap:20px!important;padding:14px 20px!important;margin-bottom:20px!important;border-radius:20px!important;min-height:0!important;box-shadow:none!important}
.hero.hero2 .heroText h2,.hero.hero2 .heroText p{display:none}
.hero.hero2 .heroText .actions{margin-top:0!important}
.hero.hero2 .now{min-height:0;padding:12px 16px;gap:8px;border-radius:16px;box-shadow:none}
.hero.hero2 .nowlist{max-height:110px}
.hero.hero2 .nowlist[data-mode=text]{padding:2px 0 0;font-size:13px}
body:has(#overview.active) .hero.hero2{grid-template-columns:minmax(0,1.1fr) minmax(300px,.9fr)!important;gap:36px!important;padding:32px 40px!important;margin-bottom:24px!important;border-radius:26px!important;box-shadow:0 12px 40px #00000008!important}
body:has(#overview.active) .hero.hero2 .heroText h2{display:block;font-size:clamp(28px,3.6vw,42px)!important}
body:has(#overview.active) .hero.hero2 .heroText p{display:block;font-size:15px!important}
body:has(#overview.active) .hero.hero2 .heroText .actions{margin-top:20px!important}
body:has(#overview.active) .hero.hero2 .now{min-height:150px;padding:20px 22px;gap:14px;border-radius:22px;box-shadow:0 22px 48px #00000030}
body:has(#overview.active) .hero.hero2 .nowlist{max-height:240px}
body:has(#overview.active) .hero.hero2 .nowlist[data-mode=text]{padding:14px 0 4px;font-size:15px}

#minSize,#maxSize,#minDuration,#maxDuration{max-width:none!important;flex:1 1 140px;min-width:120px}
#library>.card.panel.section{padding:14px 20px!important}
#library>.card.panel .metric{font-size:24px!important}

@media(max-width:700px){
.hero.hero2,body:has(#overview.active) .hero.hero2{grid-template-columns:1fr!important;gap:12px!important;padding:14px!important;border-radius:18px!important}
body:has(#overview.active) .hero.hero2{padding:22px 18px!important}
body:has(#overview.active) .hero.hero2 .heroText h2{font-size:28px!important}
.tab{padding:8px 13px!important}
}
/* Apple finish: quiet surfaces, one segmented control, motion only in response to a tap */
.top .eyebrow,.top .brand .sub{display:none}
.tabs{background:rgba(232,232,237,.82)!important;border-color:transparent!important;box-shadow:none!important;-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);width:fit-content;max-width:100%;margin-left:auto!important;margin-right:auto!important}
.tabs.slide::before{content:"";position:absolute;left:0;top:5px;bottom:5px;width:var(--w);transform:translateX(var(--x));background:#fff;border-radius:999px;box-shadow:0 1px 3px #0000001a,0 3px 10px #00000012;transition:transform .42s cubic-bezier(.32,.72,0,1),width .42s cubic-bezier(.32,.72,0,1)}
.tabs .tab{position:relative;z-index:1;transition:color .2s,transform .2s}
.tabs .tab:hover{background:transparent!important;color:#1d1d1f!important}
.tabs .tab.active{background:#fff!important;color:#1d1d1f!important;box-shadow:0 1px 4px #0000001f!important}
.tabs.slide .tab.active{background:transparent!important;box-shadow:none!important}
.tab.gs::before{background:#0000001a}
button{border-color:transparent!important;background:#e8e8ed!important}
button:hover{background:#dedee3!important;box-shadow:none}
button:active{transform:scale(.97)}
button.danger:hover{background:#ffe5e3!important}
button.quiet:hover{background:#0071e314!important}
.card,.channel,.hero{background:#fff!important;border-color:transparent!important;box-shadow:0 0 0 1px #0000000a,0 1px 3px #0000000a!important}
.card,.channel{border-radius:18px!important}
.grid,.cols,.channels{gap:14px!important}
.metric,.channelstats strong{font-variant-numeric:tabular-nums}
.sectionhead strong{font-size:22px;letter-spacing:-.022em}
.input,select{background:#fff!important;color:#1d1d1f!important;border:1px solid #d2d2d7!important;border-radius:12px!important;transition:border-color .2s,box-shadow .2s}
.input:focus,select:focus{border-color:#0071e3!important;box-shadow:0 0 0 4px #0071e326;outline:none}
button:focus-visible,summary:focus-visible{outline:3px solid #0071e380!important;outline-offset:2px}
.track{background:#e8e8ed!important;height:6px}
.bar{background:#0071e3!important;transition:width .6s cubic-bezier(.32,.72,0,1)}
.view.active{animation:viewIn .36s cubic-bezier(.32,.72,0,1) backwards}
@keyframes viewIn{from{opacity:0;transform:translateY(8px)}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.view.active{animation:none}.tabs.slide::before{transition:none}}
.formcard{max-width:none!important}
.sectionhead{flex-wrap:wrap}
.hero button,.sectionhead button,.top button{white-space:nowrap}
@media(max-width:600px){.top{flex-direction:row!important;flex-wrap:wrap;align-items:center!important}.hero.hero2 .actions{flex-wrap:nowrap}.hero.hero2 .actions button{padding-left:12px!important;padding-right:12px!important}}
/* apple.com palette: white, light grey, near-black text; blue is kept for actions */
.now,body:has(#overview.active) .hero.hero2 .now{background:#f5f5f7!important;color:#1d1d1f;box-shadow:none!important}
.now::after{display:none}
.now .nowtitle{font-size:17px;letter-spacing:-.02em;color:#1d1d1f}
.now .nowvia{color:#86868b}
.now.live .eq i{background:#1d1d1f}
.now .nowlist{color:#1d1d1f}
.now .nowlist[data-mode=text]{color:#6e6e73}
.now .skel{background:#e8e8ed}
.now.live .nowtitle::after{content:attr(data-count);font-size:12px;letter-spacing:0;padding:0 8px;border-radius:99px;background:#e8e8ed;color:#6e6e73}
.now .nowtitle[data-count="1"]::after{display:none}
.nowlist[data-mode=list]{display:grid;gap:8px;align-content:start}
.now .trk,.now .trk:first-child{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:2px 14px;min-width:0;padding:12px;border:0;border-radius:18px;background:#fff}
.trkart{grid-row:span 4;width:64px;height:64px;border-radius:12px;display:grid;place-items:center;font-size:24px;color:#86868b;background:#f0f0f2}
.now .trkname,.trkartist{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.trkartist,.now .trkmeta{font-size:12px;color:#6e6e73}
.now .trkbar{margin:4px 0 2px;background:#e8e8ed}.now .trkbar i{background:#1d1d1f}
@media(min-width:601px){.nowlist[data-n="2"]{grid-template-columns:repeat(auto-fit,minmax(170px,1fr))}.nowlist[data-n="2"] .trk{grid-template-columns:minmax(0,1fr)!important}.nowlist[data-n="2"] .trkart{grid-row:auto;width:48px;height:48px;margin-bottom:6px}}
.nowlist[data-n="3"] .trkart{width:44px;height:44px;font-size:17px;border-radius:10px}
.hero.hero2 .nowlist[data-mode=list]{max-height:210px}
body:has(#overview.active) .hero.hero2 .nowlist[data-mode=list]{max-height:300px}
body:not(:has(#overview.active)) .nowlist .trk .trkart{width:36px;height:36px;font-size:15px;margin:0}
body:not(:has(#overview.active)) .now .nowlist .trk{padding:6px 10px;border-radius:14px}
body:not(:has(#overview.active)) .hero.hero2 .nowlist[data-mode=list]{gap:6px;max-height:240px}
.kpis .chip{background:#f5f5f7;color:#1d1d1f}
body:not(:has(#overview.active)) .now .nowlist .trk{padding:5px 10px;gap:0 12px;line-height:1.3}
body:not(:has(#overview.active)) .now .nowlist :is(.trkartist,.trkmeta){font-size:11px}
body:not(:has(#overview.active)) .now .nowlist .trkbar{margin:2px 0 1px}
`;

// Slides the segmented-control thumb to the active tab and keeps that tab in view.
const js = `
(function(){var nav=document.querySelector(".tabs");if(!nav)return;
var tabs=nav.querySelectorAll(".tab"),calm=window.matchMedia("(prefers-reduced-motion: reduce)");
function move(){var t=nav.querySelector(".tab.active");if(!t){nav.classList.remove("slide");return}
nav.style.setProperty("--x",t.offsetLeft+"px");nav.style.setProperty("--w",t.offsetWidth+"px");nav.classList.add("slide")}
nav.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button[data-tab]");if(!b)return;try{b.scrollIntoView({inline:"center",block:"nearest",behavior:calm.matches?"auto":"smooth"})}catch(_){}});
var mo=new MutationObserver(move),ro=window.ResizeObserver?new ResizeObserver(move):null;
tabs.forEach(function(t){mo.observe(t,{attributes:true,attributeFilter:["class"]});if(ro)ro.observe(t)});
if(ro)ro.observe(nav);window.addEventListener("resize",move);move()})();
`;

export const LAYOUT_UI = { css, js };
