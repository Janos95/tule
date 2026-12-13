// The site's own pages, rendered here (the viewer, /p/<project>, is the
// static app in web/): the landing page, the projects list, Settings (RunPod,
// API keys, SSH keys, usage), and the pages auth.ts shows.
import { GPUS } from "./runpod";
import type { ProjectRef, User } from "./accounts";
import PALETTE from "../../web/src/palette.css"; // Tule's colors, shared with the viewer

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A trusted HTML fragment. */
class Html {
  constructor(readonly s: string) {}
  toString() {
    return this.s;
  }
}

/** html`...${x}...`: interpolated values are escaped unless they are html`` fragments (or arrays of them). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  const part = (v: unknown): string =>
    v instanceof Html ? v.s : Array.isArray(v) ? v.map(part).join("") : v === false || v == null ? "" : esc(v);
  return new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ""), ""));
}

const CSS = `${PALETTE}
:root{--fs-title:18px;--fs-body:14px;--fs-small:13px;--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;color-scheme:light dark}
*{box-sizing:border-box}body{margin:0;font:var(--fs-body)/1.5 var(--sans);color:var(--text);background:var(--bg)}
header{display:flex;align-items:center;gap:14px;height:52px;padding:0 16px;border-bottom:1px solid var(--line)}
header .brand{display:flex;gap:8px;align-items:center;color:inherit;text-decoration:none;font-weight:700;font-size:17px}
header nav{display:flex;gap:14px;margin-left:auto;align-items:center}header nav a{color:var(--muted);text-decoration:none}header nav a:not(.button):hover{color:var(--text)}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}h1{font-size:var(--fs-title);font-weight:600;letter-spacing:-0.01em;margin:8px 0 12px}h2{font-size:var(--fs-body);font-weight:600;margin:32px 0 10px}
a{color:var(--link)}code{font:13px var(--mono);background:var(--panel);padding:1px 5px;border-radius:4px}
pre{font:13px/1.45 var(--mono);background:var(--panel);padding:12px;border-radius:8px;overflow-x:auto;white-space:pre-wrap;word-break:break-all}
.muted{color:var(--muted)}.warn{color:var(--warn)}
button,.button{font:inherit;font-size:var(--fs-body);padding:6px 14px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--text);cursor:pointer;text-decoration:none;display:inline-block}
button.primary,.button.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:500}
button.primary:hover,.button.primary:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
button:focus-visible,.button:focus-visible,input:focus-visible,a:focus-visible{outline:none;box-shadow:0 0 0 3px var(--focus)}
input:focus{border-color:var(--accent)}
.button.small{padding:3px 10px;font-size:var(--fs-small)}button.danger{color:var(--danger)}
input{font:inherit;padding:7px 10px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--text);width:100%}
label{display:flex;flex-direction:column;gap:4px;font-size:var(--fs-body)}
.stack{display:flex;flex-direction:column;gap:12px;max-width:520px}.row{display:flex;gap:8px;align-items:end;flex-wrap:wrap}.row>label{flex:1;min-width:200px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--idle);margin-right:6px}.dot.running{background:var(--ok-fill)}.dot.starting{background:var(--warn-fill)}.dot.failed{background:var(--danger)}
.plist{display:flex;flex-direction:column;border-top:1px solid var(--line)}
.pgroup{border-bottom:1px solid var(--line)}
.prow{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:16px;padding:12px 8px;color:inherit;text-decoration:none}
.prow:hover{background:var(--hover)}.prow.head:hover{background:none}.prow.sub{padding:7px 8px 7px 28px;margin-top:-4px}.prow.sub:last-child{padding-bottom:12px}
.pname{font-weight:500}.pstate{color:var(--muted);font-size:var(--fs-body);white-space:nowrap}.pstate .unsaved{color:var(--warn)}.pgpu{margin-left:-1px;opacity:.75}.pgpu::before{content:"·";margin-right:6px}.pmachine{color:var(--muted);font-size:var(--fs-body);display:flex;align-items:center;gap:7px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ic{flex:none;width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;opacity:.85}.pdate{color:var(--muted);font-size:var(--fs-small);text-align:right}
.newp{border-bottom:1px solid var(--line)}
.newp summary,.newp-go{all:unset;box-sizing:border-box;display:block;width:100%;cursor:pointer;padding:12px 8px;color:var(--muted)}
.newp summary::-webkit-details-marker{display:none}
.newp summary:hover,.newp-go:hover{color:var(--text);background:var(--hover)}
.newp[open] summary{display:none}
.newp .plus{display:inline-block;width:20px}
.newp-form{display:flex;align-items:center;padding:12px 8px;margin:0}
.newp-form .plus{color:var(--muted)}
.newp-form input,.newp-form input:focus,.newp-form input:focus-visible{flex:1;min-width:0;border:0;border-radius:0;padding:0;font:inherit;line-height:inherit;background:transparent;outline:none;box-shadow:none;caret-color:var(--accent)}
.newp-form input::placeholder{color:var(--faint)}
.newp-note{margin:0;padding:0 8px 12px 28px;color:var(--muted);font-size:var(--fs-small)}
.ex{margin-top:36px}.ex h2,.project-head h2{font-size:var(--fs-title);letter-spacing:-.02em;margin:0}
.ex-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:12px}
.ex-card{display:block;background:var(--bg);border:1px solid var(--line);border-radius:12px;overflow:hidden;text-decoration:none;color:inherit}
.ex-card:hover{border-color:var(--line-strong);box-shadow:0 3px 14px color-mix(in srgb,var(--shadow) 35%,transparent)}
.ex-card img{display:block;width:100%;aspect-ratio:1200/630;object-fit:cover;background:var(--view-mid)}
.ex-copy{display:block;border-top:1px solid var(--line);padding:12px 14px 15px}
.ex-copy b{display:flex;align-items:center;justify-content:space-between;gap:4px;font-weight:600}
.ex-copy svg{color:var(--muted);flex:none}.ex-card:hover svg{color:var(--link)}
.ex-copy span{display:block;margin-top:4px;font-size:var(--fs-small);color:var(--secondary)}
.sect{margin-top:28px}.sect h2{margin:0 0 2px}.hint{color:var(--muted);font-size:var(--fs-small);margin:0 0 8px}
.list{display:flex;flex-direction:column;border-top:1px solid var(--line)}
.item{display:grid;grid-template-columns:minmax(120px,auto) 1fr auto;align-items:center;gap:16px;padding:10px 8px;border-bottom:1px solid var(--line);min-height:44px}
.item-label{font-weight:500;overflow:hidden;text-overflow:ellipsis}.item-meta{color:var(--muted);font-size:var(--fs-body);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item-action form{margin:0}.item-block{grid-template-columns:1fr auto}.item-block pre,.item-block .copyfield,.item-block .hint{grid-column:1/-1;margin:0}
.newkey{background:var(--selected)}
button.small{padding:3px 10px;font-size:var(--fs-small)}
.guestbar{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);padding:6px 14px;border-radius:999px;background:var(--warn-bg);border:1px solid var(--warn-fill);color:var(--warn);font-size:var(--fs-small);font-weight:500;white-space:nowrap;box-shadow:0 2px 8px var(--shadow)}
body:has(.guestbar) main{padding-bottom:64px}
.welcome,.setup,.ex{--secondary:color-mix(in srgb,var(--muted) 77%,var(--text))}
.welcome{background:var(--panel)}.welcome header{background:var(--bg)}
.welcome main{max-width:900px;padding:48px 20px 46px}
.welcome h1{margin:0;font-size:clamp(26px,4vw,32px);line-height:1.17;font-weight:600;letter-spacing:-.025em;text-wrap:balance}
.intro{color:var(--secondary);font-size:15px;margin:10px 0 22px;text-wrap:pretty}
.project-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;margin:34px 0 12px}
.guest-note{margin:0;color:var(--secondary);font-size:var(--fs-small)}
.welcome .plist{border-color:var(--line-strong)}.welcome .newp{border:0}
.welcome .newp summary{padding-left:0;color:var(--secondary)}
.welcome .newp summary:hover{color:var(--text)}
.welcome .newp-form{padding-left:0}.welcome .newp-form input{background:transparent}
.welcome .foot a{color:var(--secondary)}
.foot{text-align:center;font-size:var(--fs-small);padding:0 16px 24px}.foot a{color:var(--muted)}.legal{max-width:680px}.legal ul{padding-left:20px}.legal li{margin:4px 0}
.setup{margin-top:14px}
.compose{padding:18px 18px 14px;border:1px solid var(--line-strong);border-radius:14px;background:var(--bg);box-shadow:0 2px 6px color-mix(in srgb,var(--shadow) 24%,transparent)}
.compose:has(textarea:focus){border-color:var(--accent);box-shadow:0 0 0 3px var(--focus)}
.compose textarea{display:block;resize:vertical;min-height:58px;width:100%;font:16px/1.5 var(--sans);background:transparent;color:inherit;border:0;outline:none;padding:0;margin:0 0 12px}
@supports(field-sizing:content){.compose textarea{field-sizing:content;resize:none;max-height:40vh}}
.compose .actions{display:flex;align-items:center;justify-content:space-between;gap:10px}
.compose .actions button.primary{display:inline-flex;align-items:center;gap:8px;padding:8px 15px;font-weight:600}
.compose button.primary.copied{background:var(--ok-bg);color:var(--ok);border-color:var(--ok)}
.setup summary,.compose button.preview{display:flex;align-items:center;gap:7px;cursor:pointer;color:var(--secondary);font-size:var(--fs-small);border:0;background:none;padding:6px 0}
.setup summary::-webkit-details-marker{display:none}
.setup summary:hover,.compose button.preview:hover,.compose button.preview[aria-expanded=true]{color:var(--text)}
.setup summary svg{transition:transform .15s}.setup details[open] summary svg{transform:rotate(180deg)}
.setup pre{font:var(--fs-small)/1.65 var(--sans);word-break:normal;overflow-wrap:anywhere;margin:14px 0 0;user-select:all}
.setup .notes{display:grid;margin:6px 2px 0;font-size:var(--fs-small);color:var(--secondary)}
.notes>span,.notes details{grid-area:1/1}
.notes>span{align-self:start;justify-self:start;padding-top:6px}
.notes summary{display:flex;width:fit-content;margin-left:auto}
.notes details{min-width:0}
.methods{padding:16px 0 4px;display:grid;grid-template-columns:1fr 1fr;gap:24px;color:var(--text)}
.methods p{margin:4px 0 10px;color:var(--secondary)}
.methods .copyfield{background:var(--bg);width:100%;justify-content:space-between}.methods .copyfield span{white-space:normal;overflow-wrap:anywhere;text-align:left}
.agentbtns{display:inline-flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
.agenthint b{font-weight:500;color:var(--text)}
.setup .copy-failure{color:var(--warn);margin:8px 0 0}
@media(max-width:680px){
  header nav{gap:10px;font-size:var(--fs-small)}header{padding:0 14px;gap:6px}
  .welcome main{padding:30px 16px 32px}.intro{margin:10px 0 18px;font-size:14px}
  .compose{padding:14px}.compose textarea{min-height:76px;resize:none;field-sizing:content}
  .compose .actions button.primary{min-height:40px;padding:8px 12px}.compose button.preview{min-height:40px}
  .setup .notes{display:block;margin-top:9px}.notes>span{display:block;margin-top:2px;padding-top:0}
  .notes summary{padding:8px 0;margin-left:0}.methods{grid-template-columns:minmax(0,1fr);gap:18px;padding-top:6px}
  .ex,.project-head{margin-top:26px}.ex-grid{grid-template-columns:1fr;gap:10px}
  .ex-card{display:grid;grid-template-columns:32% 1fr;align-items:stretch}
  .ex-card img{height:100%;object-fit:contain;background:var(--bg)}
  .ex-copy{border-top:none;border-left:1px solid var(--line);padding:10px 12px}
  .ex-copy span{margin-top:3px;line-height:1.4}
}
@media(max-width:360px){.compose .actions button.primary{font-size:13px;padding:6px 10px}.preview svg{display:none}}
.copyfield{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:8px;min-width:0;max-width:100%;padding:5px 10px;border:1px solid var(--line-strong);border-radius:7px;background:var(--bg);color:var(--text);font:13px var(--mono);cursor:pointer}
.copyfield:hover{border-color:var(--faint)}.copyfield:focus-visible{box-shadow:0 0 0 3px var(--focus)}
.copyfield span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.copyfield.wrap{justify-content:space-between}.copyfield.wrap span{white-space:normal;word-break:break-all}
.copyfield svg{flex:none;width:14px;height:14px;fill:none;stroke:var(--muted);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.copyfield .ck,.copyfield.copied .cp{display:none}.copyfield.copied .ck{display:block;stroke:var(--ok)}
.notice{padding:8px 12px;border-radius:8px;background:var(--panel);border:1px solid var(--line)}
@media (max-width:600px){.item{grid-template-columns:1fr auto}.item-meta{grid-column:1/-1;grid-row:2}}
@media (max-width:600px){.prow.sub{padding-left:20px}.pmachine,.pstate{font-size:var(--fs-small)}}
`;

const LOGO = `<svg width="22" height="22" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#23344a"/><path d="M325.4 222.0 L274.5 253.8" stroke="#e0a45a" stroke-width="13" stroke-linecap="round"/><ellipse cx="234.7" cy="278.7" rx="47.0" ry="26.0" transform="rotate(148 234.7 278.7)" fill="#e0a45a"/><path d="M325.4 222.0 L267.2 207.5" stroke="#e0a45a" stroke-width="13" stroke-linecap="round"/><ellipse cx="221.6" cy="196.1" rx="47.0" ry="26.0" transform="rotate(194 221.6 196.1)" fill="#e0a45a"/><path d="M325.4 222.0 L295.4 170.0" stroke="#e0a45a" stroke-width="13" stroke-linecap="round"/><ellipse cx="271.9" cy="129.3" rx="47.0" ry="26.0" transform="rotate(240 271.9 129.3)" fill="#e0a45a"/><path d="M336 452 Q323.5 257.0 323 62" fill="none" stroke="#8fc46a" stroke-width="32" stroke-linecap="round"/></svg>`;

export function layout(title: string, body: Html | string, user?: User | null, welcome = false): string {
  const nav = user
    ? html`<nav>${user.agent && title === "Projects" ? html`<a href="/start">Set up agent</a>` : ""}<a href="/settings">Settings</a>${user.guest ? html`<a class="button primary" href="/auth/login">Sign in</a>` : ""}</nav>`
    : html`<nav><a class="button" href="/auth/login">Sign in</a></nav>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Tule</title><link rel="icon" href="/favicon.svg"><style>${CSS}</style></head>
<body${welcome ? ' class="welcome"' : ""}><header><a class="brand" href="/">${LOGO}tule</a>${nav}</header><main>${welcome ? "" : `<h1>${esc(title)}</h1>`}${body}</main><footer class="foot"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></footer>${
    user?.guest && !welcome ? `<div class="guestbar">Guest projects are deleted after a day.</div>` : ""
  }<script>${NEWP_JS}</script></body></html>`;
}

/** Copy buttons; "+ New …" rows: opening focuses the field, Esc closes it again. */
const NEWP_JS = `
function setupEvent(k){navigator.sendBeacon?.("/e?k="+k)}
document.querySelectorAll(".setup").forEach(card=>{
  const task=card.querySelector("textarea"),preview=card.querySelector("pre"),copy=card.querySelector("[data-prompt]");
  const update=()=>{
    const request=task.value.trim();
    preview.textContent=request?copy.dataset.prompt+"\\n\\n"+request:copy.dataset.setup;
    copy.dataset.copy=preview.textContent;
    copy.querySelector("span").textContent=request?"Copy prompt":"Copy setup";
    copy.classList.remove("copied");
    card.querySelector(".copy-failure").hidden=true;
  };
  const toggle=card.querySelector(".preview");
  const show=open=>{
    preview.hidden=!open;
    toggle.setAttribute("aria-expanded",String(open));
    toggle.querySelector("span").textContent=open?"Hide prompt":"Preview prompt";
  };
  toggle.addEventListener("click",()=>show(preview.hidden));
  task.addEventListener("input",update);
  update();
});
document.addEventListener("click",async(e)=>{
  const b=e.target.closest?.("a,button");
  if(!b)return;
  if(b.href?.includes("claude.ai/customize"))setupEvent("add_claude");
  if(b.dataset.chatgpt){
    setupEvent("add_chatgpt");
    const h=b.closest(".setup").querySelector(".agenthint");
    try{await navigator.clipboard.writeText(b.dataset.chatgpt)}
    catch{h.textContent="Copy the address above and paste it into ChatGPT’s custom MCP server settings."}
    h.hidden=false;
    return;
  }
  if(!b.dataset.copy)return;
  const prompt=b.hasAttribute("data-prompt"),card=b.closest(".setup");
  try{await navigator.clipboard.writeText(b.dataset.copy)}
  catch{
    const field=prompt?card.querySelector("pre"):b.querySelector("span");
    if(prompt){if(field.hidden)card.querySelector(".preview").click();card.querySelector(".copy-failure").hidden=false}
    if(field){const r=document.createRange();r.selectNodeContents(field);const s=window.getSelection();s.removeAllRanges();s.addRange(r)}
    return;
  }
  if(prompt)setupEvent("copy_prompt");
  else if(b.dataset.copy.endsWith("/mcp"))setupEvent("copy_mcp");
  else if(b.dataset.copy.endsWith("/cli.sh | sh"))setupEvent("copy_cli");
  const label=prompt&&b.querySelector("span");
  if(label){label.textContent="Copied";card.querySelector(".copy-failure").hidden=true}
  b.classList.add("copied");
  clearTimeout(b.restore);
  b.restore=setTimeout(()=>{b.classList.remove("copied");if(label)label.textContent=card.querySelector("textarea").value.trim()?"Copy prompt":"Copy setup"},2200);
});
document.addEventListener("click",(e)=>{const s=e.target.closest?.(".newp summary");if(s){e.preventDefault();s.parentElement.open=true;s.parentElement.querySelector("input")?.focus()}});
document.addEventListener("keydown",(e)=>{const d=e.key==="Escape"&&e.target.closest?.(".newp");if(d){e.target.value="";d.open=false;d.querySelector("summary").focus()}})`;

export function page(title: string, body: Html | string, status = 200, user?: User | null, welcome = false): Response {
  return new Response(layout(title, body, user, welcome), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" },
  });
}

/** A project made with Tule, shown to newcomers: a view-only link, its title and one line. */
export type Example = { token: string; title: string; text: string };

/** Example projects: the examples' links, each with its preview picture. */
function examples(list: Example[]): Html | string {
  if (!list.length) return "";
  return html`<section class="ex"><h2>Made with Tule</h2>
    <div class="ex-grid">${list.map((e) => html`<a class="ex-card" href="/s/${e.token}"><img src="/api/share/${e.token}/preview.png" alt="" loading="lazy" />
      <span class="ex-copy"><b>${e.title}<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12l8-8M4 4h8v8"/></svg></b><span>${e.text}</span></span></a>`)}</div></section>`;
}

/** Keep the same introduction when a guest session isn't available. */
export function landing(origin: string, note = "", shown: Example[] = []): Response {
  return page("Design in 3D", html`${note ? html`<p class="notice">${note} <a href="/auth/login">Sign in with Google</a></p>` : ""}${agentStart(origin, shown)}`, 200, null, true);
}

/** A copy of the project on a machine (project.ts machineStatus). */
export type MachineRow = { id: string; kind: string; size: string; state: string; unsaved: { files: number; commits: number } | null; gpu?: string; computer?: string; os?: string; gpus?: string[]; lastError?: string };
export type ProjectRow = ProjectRef & { machines: MachineRow[] };

/** The last row of a list: "+ New …", which turns into a one-line field in place.
    Enter submits, Esc closes. */
function addRow(label: string, actionUrl: string, field: Html, open = false, note: Html | string = "") {
  return html`<details class="newp"${open ? html` open` : ""}><summary><span class="plus">+</span>${label}</summary>
    <form method="post" action="${actionUrl}" class="newp-form" autocomplete="off"><span class="plus">+</span>${field}</form>
    ${note ? html`<p class="newp-note">${note}</p>` : ""}</details>`;
}

// Outline icons from Tabler (MIT), 24×24, drawn in currentColor.
const ICONS: Record<string, string> = {
  cloud: '<path d="M6.657 18c-2.572 0 -4.657 -2.007 -4.657 -4.483c0 -2.475 2.085 -4.482 4.657 -4.482c.393 -1.762 1.794 -3.2 3.675 -3.773c1.88 -.572 3.956 -.193 5.444 1c1.488 1.19 2.162 3.007 1.77 4.769h.99c1.913 0 3.464 1.56 3.464 3.486c0 1.927 -1.551 3.487 -3.465 3.487h-11.878"/>',
  apple: '<path d="M8.286 7.008c-3.216 0 -4.286 3.23 -4.286 5.92c0 3.229 2.143 8.072 4.286 8.072c1.165 -.05 1.799 -.538 3.214 -.538c1.406 0 1.607 .538 3.214 .538s4.286 -3.229 4.286 -5.381c-.03 -.011 -2.649 -.434 -2.679 -3.23c-.02 -2.335 2.589 -3.179 2.679 -3.228c-1.096 -1.606 -3.162 -2.113 -3.75 -2.153c-1.535 -.12 -3.032 1.077 -3.75 1.077c-.729 0 -2.036 -1.077 -3.214 -1.077z"/><path d="M12 4a2 2 0 0 0 2 -2a2 2 0 0 0 -2 2"/>',
  windows: '<path d="M17.8 20l-12 -1.5c-1 -.1 -1.8 -.9 -1.8 -1.9v-9.2c0 -1 .8 -1.8 1.8 -1.9l12 -1.5c1.2 -.1 2.2 .8 2.2 1.9v12.1c0 1.2 -1.1 2.1 -2.2 1.9z"/><path d="M12 5l0 14"/><path d="M4 12l16 0"/>',
  server: '<path d="M3 7a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v2a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3z"/><path d="M3 15a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v2a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3z"/><path d="M7 8v.01"/><path d="M7 16v.01"/>',
  desktop: '<path d="M3 5a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1v-10z"/><path d="M7 20h10"/><path d="M9 16v4"/><path d="M15 16v4"/>',
  gpu: '<path d="M5 6a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1z"/><path d="M9 9h6v6h-6z"/><path d="M3 10h2"/><path d="M3 14h2"/><path d="M10 3v2"/><path d="M14 3v2"/><path d="M21 10h-2"/><path d="M21 14h-2"/><path d="M14 21v-2"/><path d="M10 21v-2"/>',
  plug: '<path d="M7 12l5 5l-1.5 1.5a3.536 3.536 0 1 1 -5 -5l1.5 -1.5z"/><path d="M17 12l-5 -5l1.5 -1.5a3.536 3.536 0 1 1 5 5l-1.5 1.5z"/><path d="M3 21l2.5 -2.5"/><path d="M18.5 5.5l2.5 -2.5"/><path d="M10 11l-2 2"/><path d="M13 14l-2 2"/>',
};
const icon = (name: string) => new Html(`<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`);

/** "RTX 4090", "2× RTX 4090, RTX 3090": GPUs by their short names, counted. */
function gpuNames(names: unknown[]): string {
  const n = new Map<string, number>();
  for (const x of names) {
    const g = typeof x === "string" ? x.replace(/^NVIDIA (GeForce )?/, "") : "";
    if (g) n.set(g, (n.get(g) ?? 0) + 1);
  }
  return [...n].map(([g, k]) => (k > 1 ? `${k}× ${g}` : g)).join(", ");
}

/** A machine's GPUs, muted after its name. */
function gpuTag(names: string[]): Html | string {
  const g = gpuNames(names);
  return g ? html`<span class="pgpu">${g}</span>` : "";
}

/** Where a copy runs: an icon (Tule's cloud, a RunPod pod, a machine that joined with
    a token, or one of your computers by its OS), the name, and its GPU if it has one. */
function machineLabel(m: MachineRow): Html {
  if (m.kind === "cloud") return html`${icon("cloud")}Tule cloud`;
  if (m.kind === "gpu") return html`${icon("gpu")}RunPod${gpuTag([GPUS[m.id.slice(4)] ?? m.id.slice(4)])}`;
  if (m.kind === "joined") return html`<span title="started with a join token">${icon("plug")}joined machine</span>`;
  const os = (m.os ?? "").toLowerCase();
  const kind = os.startsWith("darwin") ? "apple" : /^windows|microsoft|wsl/.test(os) ? "windows" : os.startsWith("linux") ? "server" : "desktop";
  return html`${icon(kind)}${m.computer ?? m.id}${gpuTag(m.gpus ?? [])}`;
}

const isDirty = (m: MachineRow) => !!m.unsaved && m.unsaved.files + m.unsaved.commits > 0;

/** "running", "starting", "running · unsaved", "stopped · unsaved", "failed to start". */
function machineState(m: MachineRow): Html {
  if (m.state === "stopped" && m.lastError) return html`<span class="dot failed"></span><span title="${m.lastError}">failed to start</span>`;
  const tail = m.state !== "starting" && isDirty(m) ? html` · <span class="unsaved">unsaved</span>` : "";
  return html`<span class="dot ${m.state}"></span>${m.state}${tail}`;
}

export type ProjectsOptions = { error?: string; shown?: Example[]; machines?: MachinesData; message?: string };

export function projectsPage(user: User, rows: ProjectRow[], origin: string, o: ProjectsOptions = {}): Response {
  const { error, shown = [], machines, message } = o;
  const names = Object.fromEntries(rows.map((p) => [p.id, p.name]));
  const create = addRow(
    "New project",
    "/projects/new",
    html`<input name="name" pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="camera-bracket" aria-label="Project name" required${error ? html` autofocus` : ""} />`,
    !!error,
    error ? html`<span class="warn">${error}</span>` : "",
  );
  const body = html`<div class="plist">
        ${rows.map(
          // with several machines there is no one state to open: each machine's copy is its own row
          (p) => html`<div class="pgroup">${
            p.machines.length > 1
              ? html`<div class="prow head">
            <span class="pname">${p.name}</span>
            <span class="pdate">${new Date(p.created).toISOString().slice(0, 10)}</span></div>`
              : html`<a class="prow" href="/p/${p.name}">
            <span class="pname">${p.name}</span>
            <span class="pdate">${new Date(p.created).toISOString().slice(0, 10)}</span></a>`
          }
            ${p.machines.map(
              (m) => html`<a class="prow sub" href="/p/${p.name}?machine=${encodeURIComponent(m.id)}">
              <span class="pmachine">${machineLabel(m)}</span><span class="pstate">${machineState(m)}</span></a>`,
            )}</div>`,
        )}
        ${create}
      </div>${machines && (user.agent || machines.hostKey || machines.runpod.error) ? machinesSection(user, machines, true, names) : ""}`;
  // after a form (a new project, a RunPod key) the address is the page's own again, so a reload does not resend it
  const home = new Html(`<script>if(location.pathname!=="/")history.replaceState(null,"","/")</script>`);
  const intro = user.agent ? "" : html`${agentStart(origin, shown)}
    <div class="project-head"><h2>Your projects</h2>${user.guest ? guestNote : ""}</div>`;
  return page("Projects", html`${intro}${message ? html`<p class="notice">${message}</p>` : ""}${body}${home}`, 200, user, !user.agent);
}

/** Where projects can run: Tule cloud, the user's computers, their RunPod account. */
export type MachinesData = {
  runpod: { connected: boolean; updated: number | null; balance?: string | null; error?: string };
  hosts: { id: string; name: string; online: unknown; specs: unknown; running?: unknown }[];
  usage: { month: string; cpuHours: number; gpuHours: number; gpuCost: number };
  quota: number;
  hostKey?: string;
  origin: string;
};

export type SettingsData = MachinesData & {
  apiKeys: { id: string; name: string; prefix: string; created: number; last_used: number | null }[];
  sshKeys: { id: string; key: string; name: string; created: number }[];
  newKey?: string;
  message?: string;
};

const day = (t: number | null) => (t ? new Date(t).toISOString().slice(0, 10) : "never");

/** A settings section: a heading, one line of help, then rows. */
const section = (title: string, hint: Html | string, rows: Html | string) =>
  html`<section class="sect"><h2>${title}</h2>${hint ? html`<p class="hint">${hint}</p>` : ""}<div class="list">${rows}</div></section>`;

/** A row: what it is, details, and an action (a small button or form). */
const item = (label: Html | string, meta: Html | string = "", action: Html | string = "") =>
  html`<div class="item"><span class="item-label">${label}</span><span class="item-meta">${meta}</span><span class="item-action">${action}</span></div>`;

/** A post button for one row. */
const rowButton = (actionUrl: string, text: string, id?: string, danger = false) =>
  html`<form method="post" action="${actionUrl}">${id ? html`<input type="hidden" name="id" value="${id}">` : ""}<button class="small${danger ? " danger" : ""}">${text}</button></form>`;



/** A value shown as a field: clicking anywhere copies it (the icon turns into a check). */
const copyField = (text: string) =>
  html`<button type="button" class="copyfield" data-copy="${text}" title="Copy"><span>${text}</span><svg class="cp" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg><svg class="ck" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg></button>`;

/** Claude's own link that opens "Add custom connector" with Tule's name and address filled in
    (claude.com/docs/connectors/custom/add-unlisted). Connectors live on the Claude account, so this covers
    claude.ai, the desktop and mobile apps, and Claude Code signed in with that account. */
const addToClaude = (origin: string) =>
  html`<a class="button small" target="_blank" rel="noopener" href="https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Tule&connectorUrl=${encodeURIComponent(`${origin}/mcp`)}">Add to Claude</a>`;

/** ChatGPT has no such link: the button copies the address, opens ChatGPT's plugins page and says what to click. */
const addToChatGPT = (origin: string) =>
  html`<a class="button small" target="_blank" rel="noopener" href="https://chatgpt.com/plugins" data-chatgpt="${origin}/mcp">Add to ChatGPT</a>`;

const agentButtons = (origin: string) => html`<span class="agentbtns">${addToClaude(origin)}${addToChatGPT(origin)}</span>`;
const agentHint = html`<p class="agenthint" hidden>Address copied. In ChatGPT, click <b>+</b> → <b>Add custom MCP server</b> and paste it.</p>`;

/** The public installer uses browser approval. Never put a login code or an API key in chat. */
function agentSetup(origin: string): Html {
  const command = `curl -fsSL ${origin}/cli.sh | sh`;
  const setup = `Set up the Tule CLI. If \`tule ls\` fails, run \`${command}\` and show me the browser link for approval. Verify with \`tule ls\` and read \`tule docs index\`.`;
  const prompt = `${setup} Build and verify the design below on Tule cloud, save it and give me the viewer link. If you can't run commands, use ${origin}/guide.md to write a script I can review and run locally.`;
  return html`<div class="setup">
    <div class="compose">
      <textarea rows="2" aria-label="What should your agent build?" placeholder="Describe a project or leave blank to copy just the setup.">Design a 3D-printable phone stand with a slot for the charging cable.</textarea>
      <div class="actions">
        <button type="button" class="preview" aria-controls="prompt-text" aria-expanded="false">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M1 10Q10-3 19 10Q10 23 1 10Z"/><circle cx="10" cy="10" r="2.7"/></svg>
          <span>Preview prompt</span>
        </button>
        <button type="button" class="primary" data-prompt="${prompt}" data-setup="${setup} If you can't run commands, give me the install command.">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5"/><path d="M10.5 4V3A1 1 0 0 0 9.5 2H3a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h1"/></svg>
          <span aria-live="polite">Copy prompt</span>
        </button>
      </div>
      <p class="copy-failure" role="status" hidden>Clipboard unavailable. Copy the selected prompt below.</p>
      <pre id="prompt-text" hidden></pre>
    </div>
    <div class="notes">
      <span>You’ll approve access once in your browser.</span>
      <details>
        <summary>Other setup options <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg></summary>
        <div class="methods">
          <div><b>Terminal</b>
            <p>Run this once on macOS, Linux or Windows with WSL. Then ask your agent to use Tule.</p>
            ${copyField(command)}
          </div>
          <div><b>ChatGPT, Claude &amp; other chats</b>
            <p>Connect Tule to manage projects in chat. If your chat has web access but no terminal, the prompt asks for a script you can run yourself.</p>
            ${agentButtons(origin)}${copyField(`${origin}/mcp`)}${agentHint}
          </div>
        </div>
      </details>
    </div>
  </div>`;
}

const guestNote = html`<p class="guest-note">Guest projects expire after a day. <a href="/auth/login">Sign in to keep them</a>.</p>`;

const agentStart = (origin: string, shown: Example[]) =>
  html`<h1>Design in 3D with your AI agent</h1>
    <p class="intro">Describe your idea, then paste the prompt into Codex, Claude Code or Cursor.</p>
    ${agentSetup(origin)}
    ${examples(shown)}`;

export function startPage(user: User | null, origin: string, shown: Example[]): Response {
  return page("Set up your agent", html`${agentStart(origin, shown)}
    <div class="project-head"><a href="/">View projects</a>${user?.guest ? guestNote : ""}</div>`, 200, user, true);
}

/** A value to copy, shown in full under its label (an install command, a new key). */
const copyBlock = (label: string, text: string, note: Html | string = "", id = "") =>
  html`<div class="item item-block newkey"${id ? html` id="${id}"` : ""}><span class="item-label">${label}</span><button type="button" class="copyfield wrap" data-copy="${text}" title="Copy"><span>${text}</span><svg class="cp" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg><svg class="ck" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg></button>${note ? html`<p class="hint">${note}</p>` : ""}</div>`;

/** The machines a project can run on: Tule cloud with this month's hours, the user's computers
    (online, specs, what they run), RunPod with its balance; and adding a computer or a RunPod key.
    On the projects page (back) its forms come back there. */
function machinesSection(user: User, d: MachinesData, back = false, names: Record<string, string> = {}, hint: Html | string = ""): Html {
  const u = d.usage;
  const rp = d.runpod;
  const ret = back ? html`<input type="hidden" name="back" value="projects">` : "";
  const spec = (s: unknown) => {
    const x = (s ?? {}) as { cpus?: number; memoryGb?: number; gpus?: unknown; arch?: string };
    const gpus = Array.isArray(x.gpus) ? gpuNames(x.gpus) : "";
    return [x.cpus ? `${x.cpus} cores` : "", x.memoryGb ? `${x.memoryGb} GB` : "", gpus, x.arch ?? ""].filter(Boolean).join(" · ");
  };
  const runs = (r: unknown) => {
    const ps = (Array.isArray(r) ? r : []).map((id) => names[String(id)]).filter(Boolean);
    return ps.length ? ` · running ${ps.join(", ")}` : "";
  };
  const install = (key: string) => `curl -fsSL ${d.origin}/install.sh | sh -s -- ${key}`;
  const gpu = u.gpuHours ? ` · ${u.gpuHours} h this month${u.gpuCost ? ` (about $${u.gpuCost.toFixed(2)})` : ""}` : "";
  return section(
    "Machines",
    hint,
    html`${item("Tule cloud", `${u.cpuHours} h of ${d.quota} h this month`)}
      ${user.guest
        ? item("Your computers and cloud GPUs", "sign in to connect them", html`<a class="button small primary" href="/auth/login">Sign in</a>`)
        : html`${d.hosts.map((h) => item(h.name, html`<span class="dot ${h.online ? "running" : ""}"></span>${h.online ? "online" : "offline"}${spec(h.specs) ? ` · ${spec(h.specs)}` : ""}${h.online ? runs(h.running) : ""}`, back ? "" : rowButton("/settings/hosts/remove", "Remove", h.id, true)))}
      ${rp.connected ? item("RunPod", html`connected${rp.balance ? html` · ${rp.balance} balance` : ""}${gpu}`, back ? "" : rowButton("/settings/runpod/remove", "Disconnect", undefined, true)) : ""}
      ${d.hostKey
        ? html`${copyBlock("Paste this into a terminal on the computer", install(d.hostKey), "Works on Linux, macOS and Windows (WSL). Expires in an hour. The computer shows up here once it connects.", "add-computer")}<script>${new Html(HOST_WAIT_JS(d.hosts.length, back ? "/" : "/settings"))}</script>`
        : html`<form method="post" action="/settings/hosts/new" class="newp">${ret}<button class="newp-go"><span class="plus">+</span>Connect a computer</button></form>`}
      ${addRow(
        rp.connected ? "Replace RunPod key" : "Connect RunPod",
        "/settings/runpod",
        html`${ret}<input name="key" type="password" placeholder="RunPod API key, rpa_…" aria-label="RunPod API key" required />`,
        !!rp.error,
        rp.error ? html`<span class="warn">${rp.error}</span>` : "A read/write key from runpod.io → Settings → API Keys. Billed to your RunPod balance.",
      )}`}`,
  );
}

/** While the install command shows: the address is the page's own (a reload does not make another
    command), and the page reloads once a new computer has connected. */
const HOST_WAIT_JS = (n: number, to: string) =>
  `history.replaceState(null,"","${to}");(function w(){setTimeout(async()=>{try{const j=await (await fetch("/api/hosts")).json();if((j.hosts||[]).length>${n}){location.href="${to}";return}}catch{}w()},3000)})()`;

export function settingsPage(user: User, d: SettingsData): Response {
  const agent = html`<section class="sect" id="agent"><h2>Set up your agent</h2><p class="hint">Paste the prompt into your agent. Clear the example to copy just the setup.</p>${agentSetup(d.origin)}</section>`;

  const machines = machinesSection(user, d);

  // Keys: agents and the CLI add their own; this is mostly for removing them
  const keys = section(
    "Keys",
    "",
    html`${d.newKey ? copyBlock("New API key, shown once", d.newKey) : ""}
      ${d.sshKeys.map((k) => item(k.name, html`SSH · <code>${k.key.slice(0, 20)}…</code> · ${day(k.created)}`, rowButton("/settings/ssh/remove", "Remove", k.id, true)))}
      ${d.apiKeys.map((k) => item(k.name, html`API · <code>${k.prefix}…</code> · used ${day(k.last_used)}`, rowButton("/settings/keys/revoke", "Revoke", k.id, true)))}
      ${addRow("Add SSH key", "/settings/ssh/add", html`<input name="key" placeholder="ssh-ed25519 AAAA… you@laptop" aria-label="Public key" required />`)}
      ${addRow("Create API key", "/settings/keys/new", html`<input name="name" placeholder="Name, like CI" aria-label="Key name" required />`)}`,
  );

  const account = user.guest
    ? section("Account", "", item("Guest", "", html`<a class="button small primary" href="/auth/login">Sign in</a>`))
    : section("Account", "", item(user.email, "", html`<form method="post" action="/auth/logout"><button class="small">Sign out</button></form>`));

  const body = html`${d.message ? html`<p class="notice">${d.message}</p>` : ""}${agent}${machines}${keys}${account}`;
  return page("Settings", body, 200, user);
}

// ------------------------------------------------------------ admin dashboard

export type Metrics = ReturnType<import("./accounts").Accounts["metrics"]>;

const ADMIN_CSS = `.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:4px 0 8px}
.tile{border:1px solid var(--line);border-radius:10px;padding:12px 14px;background:var(--bg)}.tile span{display:block;color:var(--muted);font-size:var(--fs-small)}
.tile b{display:block;font-size:24px;font-weight:600;margin:2px 0;font-variant-numeric:tabular-nums}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:10px}
.chart{border:1px solid var(--line);border-radius:10px;padding:10px 12px 8px;background:var(--bg)}
.chart-head{display:flex;justify-content:space-between;gap:8px;font-size:var(--fs-small)}.chart-head b{font-weight:600}.chart-head span{color:var(--muted);font-variant-numeric:tabular-nums}
.chart svg{display:block;width:100%;height:72px;margin-top:6px}.chart .bar{fill:var(--accent)}.chart .hit{fill:transparent}.chart .d:hover .bar{fill:var(--accent-hover)}
.chart .base{stroke:var(--line-strong);stroke-width:1}.chart-axis{display:flex;justify-content:space-between;color:var(--faint);font-size:11px;margin-top:3px}
table.t{width:100%;border-collapse:collapse;font-size:var(--fs-body)}table.t th{text-align:left;font-weight:500;color:var(--muted);font-size:var(--fs-small);padding:6px 8px;border-bottom:1px solid var(--line)}
table.t td{padding:7px 8px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}table.t td.r,table.t th.r{text-align:right}.tablewrap{overflow-x:auto}`;

/** The day's value as the pointer moves over a chart's bars. */
const ADMIN_JS = `document.querySelectorAll(".chart").forEach((c)=>{const out=c.querySelector(".chart-head span"),idle=out.textContent;
c.querySelectorAll(".d").forEach((h)=>{h.addEventListener("mouseenter",()=>{out.textContent=h.dataset.v});h.addEventListener("mouseleave",()=>{out.textContent=idle})})})`;

const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const num = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toFixed(1))));

/** One daily series as thin bars on a shared baseline; hovering a day shows its value. */
function dayChart(title: string, unit: string, days: { day: string; v: number }[], distinct?: number): Html {
  const W = 300, H = 72, gap = 2, bw = (W - gap * (days.length - 1)) / days.length;
  const max = Math.max(...days.map((d) => d.v), 0);
  // Daily active accounts overlap. Only additive series can be summed across days.
  const total = distinct === undefined ? num(days.reduce((a, d) => a + d.v, 0)) + unit : distinct + " distinct";
  const bars = days.map((d, i) => {
    const x = i * (bw + gap);
    const h = max ? Math.max((d.v / max) * (H - 4), d.v > 0 ? 2 : 0) : 0;
    const label = `${fmtDay(d.day)}: ${num(d.v)}${unit}`;
    return `<g class="d" data-v="${label}"><title>${label}</title>` +
      (h ? `<rect class="bar" x="${x.toFixed(2)}" y="${(H - h).toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" rx="1.5"/>` : "") +
      `<rect class="hit" x="${(x - gap / 2).toFixed(2)}" y="0" width="${(bw + gap).toFixed(2)}" height="${H}"/></g>`;
  });
  const svg = new Html(`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${title}, last 30 days">${bars.join("")}<line class="base" x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}"/></svg>`);
  return html`<div class="chart"><div class="chart-head"><b>${title}</b><span>${total} in 30 days</span></div>${svg}
    <div class="chart-axis"><span>${fmtDay(days[0].day)}</span><span>${fmtDay(days[days.length - 1].day)}</span></div></div>`;
}

const tile = (label: string, value: string | number, sub: string) => html`<div class="tile"><span>${label}</span><b>${String(value)}</b><span>${sub}</span></div>`;

/** Admins only: who signs up, connects an agent, comes back, and what they run. */
export function adminPage(user: User, m: Metrics): Response {
  const connected = (n: number, total: number) => total ? `${n} of ${total} (${num(100 * n / total)}%)` : "No accounts";
  const tiles = html`<div class="tiles">
    ${tile("Accounts", m.people.total, `${m.people.week} new in 7 days`)}
    ${tile("Ever connected", m.people.agents, m.people.total ? `${num(100 * m.people.agents / m.people.total)}% of accounts · CLI or MCP` : "No accounts yet")}
    ${tile("Active in 7 days", m.active.week, `${m.active.day} today · ${m.active.month} in 30 days`)}
    ${tile("New guests in 7 days", m.guests.week, `${m.guests.now} guest accounts now`)}
    ${tile("Account projects", m.projects.total, `${m.projects.week} created in 7 days`)}
    ${tile("Running projects", m.running.accounts + m.running.guests, `${m.running.accounts} signed-in · ${m.running.guests} guest`)}
    ${tile("Cloud CPU this month", `${num(m.month.cpuHours)} h`, m.month.gpuHours ? `GPU ${num(m.month.gpuHours)} h · $${m.month.gpuCost.toFixed(2)}` : "No GPU hours")}
    ${tile("Link views in 7 days", m.funnel.shareViews, `${m.funnel.shareClicks} “Make your own” visits`)}
    ${tile("Computers", m.machines.computers, `${m.machines.runpod} RunPod accounts · ${m.machines.shares} shares`)}
  </div>`;
  const series = (k: "signups" | "guests" | "agents" | "active" | "cpuHours" | "shareViews") => m.days.map((d) => ({ day: d.day, v: d[k] }));
  const charts = html`<div class="charts">
    ${dayChart("Sign-ups", "", series("signups"))}${dayChart("First connections", "", series("agents"))}
    ${dayChart("Active accounts", "", series("active"), m.active.month)}${dayChart("Guests", "", series("guests"))}
    ${dayChart("Cloud CPU", " h", series("cpuHours"))}${dayChart("Link views", "", series("shareViews"))}</div>`;
  const yes = (b: boolean) => (b ? "yes" : "no");
  const last = (d: string | null) => (d ? fmtDay(d) : "–");
  const top = m.top.length
    ? html`<div class="tablewrap"><table class="t"><tr><th>Account</th><th class="r">CPU h</th><th class="r">GPU h</th><th class="r">GPU $</th><th class="r">Projects</th><th>CLI or MCP</th><th>Last active</th></tr>
      ${m.top.map((r) => html`<tr><td>${r.email}</td><td class="r">${num(r.cpuHours)}</td><td class="r">${num(r.gpuHours)}</td><td class="r">${r.gpuCost.toFixed(2)}</td><td class="r">${String(r.projects)}</td><td>${yes(r.agent)}</td><td>${last(r.last)}</td></tr>`)}</table></div>`
    : html`<p class="hint">No compute this month yet.</p>`;
  const recent = html`<div class="tablewrap"><table class="t"><tr><th>Account</th><th>Signed up</th><th>CLI or MCP</th><th class="r">Projects</th><th>Last active</th></tr>
      ${m.recent.map((r) => html`<tr><td>${r.email}</td><td>${fmtDay(r.created)}</td><td>${yes(r.agent)}</td><td class="r">${String(r.projects)}</td><td>${last(r.last)}</td></tr>`)}</table></div>`;
  // The event counters have no visitor identifier. A click, a reload and a direct visit
  // cannot be joined into a visitor journey. Show counts and a separate account-based rate.
  const events: [string, keyof Metrics["funnel"]][] = [
    ["Shared link views", "shareViews"],
    ["Visits from “Make your own”", "shareClicks"],
    ["Setup page views", "welcomeViews"],
    ["Prompt copies", "copyPrompt"],
    ["Terminal command copies", "copyCli"],
    ["Add to Claude clicks", "addClaude"],
    ["Add to ChatGPT clicks", "addChatgpt"],
    ["MCP address copies", "copyMcp"],
    ["Approval page views", "connectViews"],
    ["Guest sessions started during approval", "connectGuests"],
    ["Approvals", "connectAllows"],
    ["First CLI or MCP connections", "agents"],
    ["Guest projects created", "guestProjects"],
  ];
  const traffic = html`<div class="tablewrap"><table class="t"><tr><th>Event</th><th class="r">Today</th><th class="r">Last 7 days</th></tr>
    ${events.map(([label, k]) => html`<tr><td>${label}</td><td class="r">${m.today[k]}</td><td class="r">${m.funnel[k]}</td></tr>`)}</table></div>`;
  const since = m.since ? `Daily records start on ${fmtDay(m.since)}. ` : "";
  const body = html`<p class="hint">UTC calendar days, including today so far. Account totals exclude your account, development and support.</p>${tiles}
    <section class="sect"><h2>Account activity · last 7 days</h2>
      <div class="tablewrap"><table class="t">
        <tr><td>New accounts with a recorded CLI or MCP connection</td><td class="r">${connected(m.people.newConnected, m.people.week)}</td></tr>
        <tr><td>Signed-in accounts that first connected in this period</td><td class="r">${m.people.agentsWeek}</td></tr>
        <tr><td>Guest sessions merged into accounts</td><td class="r">${m.guests.converted}</td></tr>
      </table></div></section>
    <section class="sect"><h2>Traffic and setup</h2>
      <p class="hint">Each row counts events independently. Views include repeat visits and can include internal tests. People can go straight to setup or connect from an app.</p>
      ${traffic}</section>
    <section class="sect"><h2>Last 30 days</h2>
      <p class="hint">${since}Site-wide events can include internal activity. First connections include guests. The daily CPU chart includes internal usage and expired guests. Active accounts count each signed-in account once per period.</p>
      ${charts}</section>
    <section class="sect"><h2>Most compute this month</h2>${top}</section>
    <section class="sect"><h2>Latest sign-ups</h2>${recent}</section>
    ${new Html(`<style>${ADMIN_CSS}</style><script>${ADMIN_JS}</script>`)}`;
  return page("Dashboard", body, 200, user);
}

// ------------------------------------------------------------ legal pages (/privacy, /terms)

/** How to reach whoever runs this deployment: CONTACT_EMAIL, or the project's GitHub issues. */
function contact(email: string): Html {
  return email
    ? html`<a href="mailto:${email}">${email}</a>`
    : html`<a href="https://github.com/Janos95/tule/issues">github.com/Janos95/tule/issues</a>`;
}

const UPDATED = "16 November 2026";

export function privacyPage(email: string, user?: User | null): Response {
  return page(
    "Privacy policy",
    html`<div class="legal">
      <p class="muted">Last updated ${UPDATED}.</p>
      <p>Tule gives your AI agent an engineering computer: projects with a machine, saved files and a viewer. This page
      says what Tule stores about you, why, and for how long. Tule does not sell data, does not show ads, and does not
      use your projects to train models.</p>

      <h2>What Tule stores</h2>
      <ul>
        <li><b>Your account.</b> When you sign in with Google: your Google account ID, email address and name. Guests
        (no sign-in) have no identity, only a random ID.</li>
        <li><b>Your projects.</b> The files in each project's <code>/workspace</code>, its git history and snapshots,
        and the meshes and pictures the viewer shows.</li>
        <li><b>Keys you add.</b> SSH public keys; API keys and connector tokens (stored as hashes, never in plain text);
        your RunPod API key if you add one (encrypted).</li>
        <li><b>Computers you add.</b> Their name and hardware (CPU, memory, GPU) as reported by <code>tule host</code>.</li>
        <li><b>Usage.</b> How long your machines ran each day and month, and GPU cost, to apply limits and show you your
        usage. Daily counts across all users (sign-ups, projects, machine time) for running the service.</li>
        <li><b>Abuse limits.</b> The IP address of a guest's first visit, counted per day and deleted the next day.</li>
        <li><b>Server logs.</b> Cloudflare keeps request logs for a short time for security and debugging.</li>
      </ul>

      <h2>What Tule does not collect</h2>
      <p>Tule's connector (the MCP server used by Claude, ChatGPT and other agents) receives only the arguments of each
      tool call, such as a project name or an action. It does not read your conversations, chat history, memories or
      files outside your Tule projects. Tule does not use tracking cookies; the only cookies are your sign-in session
      and a short-lived one while you sign in.</p>

      <h2>Why</h2>
      <p>Only to run Tule for you: to sign you in, keep your projects and run your machines, connect your agent, apply
      fair-use limits, and fix problems. The operator may open a project only to help you with a problem you
      report or to stop abuse; such access is logged.</p>

      <h2>Who else processes it</h2>
      <ul>
        <li><b>Cloudflare</b> hosts Tule: the website, accounts database, project storage and CPU machines.</li>
        <li><b>Google</b> signs you in (Tule receives only your ID, email and name).</li>
        <li><b>RunPod</b> runs GPU machines, under your own RunPod account and key, when you start one.</li>
        <li><b>Your own computers</b>, when you add one, run your projects' machines.</li>
      </ul>
      <p>Your agent's provider (for example Anthropic or OpenAI) sees what Tule's tools return to your agent, under
      that provider's own privacy policy.</p>

      <h2>View-only links</h2>
      <p>If you share a project, anyone with the link can view and download a frozen copy of its outputs, work and inputs until you stop sharing.</p>

      <h2>How long</h2>
      <ul>
        <li>Guest accounts and their projects are deleted a day after the last visit.</li>
        <li>A project is deleted, with its files and snapshots, when you delete it.</li>
        <li>Your account and everything in it are kept until you ask to delete it; deletion is done within 30 days.</li>
      </ul>

      <h2>Your choices</h2>
      <p>You can copy your project files out at any time (your agent, SSH or <code>tule</code> CLI), revoke API keys
      in Settings, and delete projects. To disconnect an app, remove the connector in that app. To get a copy of your data, correct it, or delete your account, contact ${contact(email)}.</p>

      <h2>Contact</h2>
      <p>${contact(email)}. If this policy changes, the date above changes.</p>
    </div>`,
    200,
    user,
  );
}

export function termsPage(email: string, user?: User | null): Response {
  return page(
    "Terms of use",
    html`<div class="legal">
      <p class="muted">Last updated ${UPDATED}.</p>
      <p>By using Tule you agree to these terms. Tule is an early, free service run by an individual developer.</p>

      <h2>The service</h2>
      <p>Tule gives you projects with machines, saved files, a viewer and a connector for your AI agent. It may change,
      be limited (for example machine hours per month) or stop. It is provided as is, without warranties of any kind.
      Keep copies of anything important.</p>

      <h2>Your account and agent</h2>
      <p>You are responsible for your account, its keys, and what your agent does with them. Connecting an agent lets
      it create and delete your projects and start and stop machines, as you allowed when you connected it.</p>

      <h2>Your content</h2>
      <p>What you make in Tule is yours. You give Tule only the permission it needs to store, process and show it for
      you, and to show a project to people you share it with.</p>

      <h2>Fair use</h2>
      <p>Do not use Tule to break the law, attack other systems, mine cryptocurrency, send spam, get around limits, or
      store content you have no right to. Tule may stop machines or close accounts that do.</p>

      <h2>Costs</h2>
      <p>Tule's own machines are free within their limits. GPU machines run on your RunPod account and RunPod bills
      you for them; machines on your own computers use your hardware.</p>

      <h2>Liability</h2>
      <p>To the extent the law allows, Tule's operator is not liable for lost data, lost profits or indirect damages,
      and designs made with Tule must be checked by you before anything is built from them.</p>

      <h2>Privacy and contact</h2>
      <p>See the <a href="/privacy">privacy policy</a>. Questions: ${contact(email)}.</p>
    </div>`,
    200,
    user,
  );
}
