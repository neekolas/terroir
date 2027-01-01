export const page = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Migration assistant · Terroir</title>
<link rel="stylesheet" href="/style.css"><script defer src="/app.js"></script>
</head><body>
<header><div class="wrap row"><strong class="brand">
<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 16 16" role="img"><title>Le Béret</title><g transform="translate(0 0) scale(0.16)"><path d="M18 45C-9 40 2 19 35 13Q44 11 50 11L54 3Q56 .5 59 2Q62 3 60 7L58 11C77 11 93 21 95 31Q96 34 93 34Z" fill="#DF382B" fill-rule="evenodd"/><path d="M18 51L88 41L88 68Q88 95 54 95Q18 95 18 67ZM33.6 60a5.4 5.4 0 1 0 10.8 0a5.4 5.4 0 1 0 -10.8 0zM61.6 60a5.4 5.4 0 1 0 10.8 0a5.4 5.4 0 1 0 -10.8 0zM53 70Q45 65 28 76Q32 86 53 81Q74 86 78 76Q62 65 53 70Z" fill="#203B83" fill-rule="evenodd"/></g></svg>Terroir</strong><span class="slash">/</span> Migration assistant<span id="mode" class="push"></span></div></header>
<main class="wrap">
<div id="route"></div>
<ol aria-label="Migration steps"></ol>
<div id="error" role="alert"></div>
<section id="content" aria-label="Migration"><p role="status">Opening the local assistant…</p></section>
<footer>Runs on this computer. Keep this tab and the terminal open.</footer>
</main></body></html>`;

export const css = `
:root{color-scheme:light;--ink:#161d29;--muted:#5e697a;--line:#e0e4e9;--green:#007854;--soft:#ebf8f2;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--ink);background:#f8f9fb;font-variant-numeric:tabular-nums}
*{box-sizing:border-box}
body,h1,h2,ol,p{margin:0}
.wrap{width:min(1040px,93%);margin:auto}
header{background:white;border-bottom:1px solid var(--line)}
header .wrap{height:64px;font-weight:510}
.row,.brand,.bar,.actions,.check,.steps li,ol,ol li,summary{display:flex;align-items:center;gap:11px}
.row,.bar,.actions{flex-wrap:wrap}
.brand{font-size:20px;letter-spacing:-.85px;gap:6px}
.slash{color:#b8bec8;font-size:20px;margin:0 3px}
.push{margin-left:auto}
#route{margin:29px 0 18px;font:13px ui-monospace,monospace;color:#445061;overflow-wrap:anywhere}
.arrow{color:var(--green);font-size:18px;margin:0 12px}
ol{padding:0;gap:0;list-style:none;margin-bottom:32px}
ol li{font-size:13px;font-weight:550;color:var(--muted);white-space:nowrap;gap:8px}
ol li:not(:last-child){flex:1}
ol li:not(:last-child):after{content:'';flex:1;height:1px;background:#d9dfe5;margin:0 16px 0 6px}
ol b{border-radius:50%;border:1px solid #cdd3db;background:white;width:25px;height:25px;display:grid;place-items:center;font-size:12px}
ol [aria-current]{color:var(--green)}
ol [aria-current] b{color:white;background:var(--green);border-color:var(--green)}
.done b{background:var(--soft);color:var(--green);border-color:#b9e1d2}
h1{font-size:29px;letter-spacing:-1.1px;line-height:1.25;font-weight:660}
h2{font-size:15px;letter-spacing:-.2px;font-weight:625}
p,footer,.muted,small{color:var(--muted)}
p{margin:7px 0 18px;max-width:85ch}
footer{font-size:12px;margin:22px 0 38px;text-align:center}
button,input,.button{font:inherit}
button,.button{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;color:#303849;border:1px solid #cdd4dc;background:white;box-shadow:0 1px 2px #1724380b;border-radius:7px;font-weight:560;line-height:1.5;padding:8px 15px;text-decoration:none;font-size:13px}
button:hover,.button:hover{background:#f0f3f6}
.primary{color:white;background:var(--green);border-color:#006e4d}
.primary:hover{background:#006246}
button:disabled{cursor:default;opacity:.55}
input[type=checkbox]{width:16px;height:16px;accent-color:var(--green);margin:0;flex:none;cursor:pointer}
input[type=search]{border:1px solid #d2d8e0;background:#fff;border-radius:6px;padding:7px 10px;width:min(244px,100%);font-size:13px}
button:focus-visible,a:focus-visible,input:focus-visible,summary:focus-visible{outline:3px solid #86c8ff;outline-offset:2px}
.card{border:1px solid var(--line);border-radius:11px;box-shadow:0 2px 5px #253b5605;background:white;overflow:hidden;margin:15px 0}
.pad,.bar,.actions,summary{padding:15px 20px}
.bar{border-bottom:1px solid var(--line);min-height:57px}
.bar button{padding:6px 11px}
.actions{border-top:1px solid var(--line);background:#fcfdfd}
summary{cursor:pointer;list-style:none;font-weight:600}
summary::-webkit-details-marker{display:none}
summary:before{content:'›';color:var(--muted);font-size:19px;line-height:1}
details[open] summary:before{transform:rotate(90deg)}
details[open] summary{border-bottom:1px solid var(--line)}
.summary{font-weight:450;color:var(--muted);font-size:13px}
.scroll{overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left;font-size:13px;white-space:nowrap}
th{font-size:12px;font-weight:530;color:var(--muted);background:#f7f8fa}
th,td{padding:11px 15px;border-bottom:1px solid #eceef1}
th:first-child,td:first-child{padding-left:20px}
tr:last-child td{border-bottom:0}
td:first-child{font-weight:570}
td .check{min-height:24px}
tr:hover td{background:#f9fcfb}
tr.blocked{color:var(--muted);background:#fcfcfc}
td .note{white-space:normal;max-width:280px;font-size:12px;color:#8b5113;display:block;margin-top:4px}
.tag{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;border-radius:50px;padding:3px 9px;font-size:12px;font-weight:540;color:#485568;background:#eef1f5}
.tag:before{content:'';width:6px;height:6px;background:currentColor;border-radius:50%}
.ok{background:var(--soft);color:var(--green)}
.warn{background:#fff4dd;color:#86520c}
.bad{background:#fff0ed;color:#ac3428}
.info{background:#edf2ff;color:#3356a3}
.check{cursor:pointer;gap:11px}
.options{display:flex;flex-wrap:wrap;gap:22px}
.callout,#error:not(:empty){border-radius:8px;padding:14px 18px;margin:15px 0;border:1px solid #dae1eb;background:#f2f5f9;font-size:13px;overflow-wrap:anywhere}
#error:not(:empty){background:#fff2ed;color:#902e19;border-color:#f7d5c8}
.callout p:last-child,.pad p:last-child{margin-bottom:0}
code,pre,.mono{font-family:ui-monospace,"SFMono-Regular",Consolas,monospace;font-size:12px}
pre{margin:0;overflow:auto;max-height:390px;background:#151d2a;color:#e0edf5;padding:20px;line-height:1.7}
.pad li{margin:9px 0}
.report{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.report strong{display:block;font-size:24px}
aside{margin:20px 0}
progress{accent-color:var(--green);width:100%;height:10px}
[hidden]{display:none!important}
@media(max-width:720px){
.wrap{width:94%}
header .wrap{gap:6px;font-size:12px}
.brand{font-size:17px}
#route{line-height:1.8;margin:18px 0;font-size:11px}
.arrow{margin:0 5px}
ol{margin-bottom:24px;justify-content:space-between}
ol li{flex-direction:column;gap:5px;font-size:11px}
ol li:not(:last-child){flex:none}
ol li:not(:last-child):after{display:none}
h1{font-size:24px}
.pad,.bar,.actions,summary{padding:13px}
.actions .muted{width:100%}
.bar input[type=search]{width:100%;order:3}
table,thead,tbody{display:block;font-size:12px}
tr{display:grid;grid-template-columns:auto 1fr 1fr;align-items:center;gap:3px 12px;padding:11px 13px;border-bottom:1px solid var(--line);position:relative}
tr:last-child{border:0}
thead tr{background:#f7f8fa}
th:not(:first-child){display:none}
th,td,th:first-child,td:first-child{padding:0;border:0}
td:first-child,th:first-child{grid-column:1/-1;white-space:normal;overflow-wrap:anywhere;padding-right:100px;font-size:14px}
td:nth-child(2),td:nth-child(3),td:nth-child(4){color:var(--muted);white-space:normal;overflow-wrap:anywhere}
td:nth-child(2){padding-left:27px}
td:last-child{grid-column:1/-1}
td .tag{position:absolute;right:13px;top:11px}
td .note{padding-left:27px;max-width:100%}
td code{font-size:11px}
.bar .push{margin-left:auto}
.bar h2+.summary+input+button{margin-left:auto}
.bar code{overflow-wrap:anywhere}
.report{gap:10px;font-size:12px}
.summary{font-size:12px}
#mode .tag{padding:3px 7px;font-size:11px}
}
`;
