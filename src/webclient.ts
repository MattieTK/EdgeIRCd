import aboutText from "./about.txt?raw";

/** The "*about" window: how the network works and where the code is (src/about.txt). */
function about(network: string, server: string): string {
	const text = aboutText.replaceAll("{network}", network).replaceAll("{server}", server);
	// Embedded in a <script> as a string literal, so no "<" may appear in it as written.
	return JSON.stringify(text).replaceAll("<", "\\u003c");
}

/** A deliberately small browser IRC client that speaks IRCv3-over-WebSocket to /ws. */
export function webClientHtml(network: string, server: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${network} web client</title>
<style>
  :root { --bg:#fbfaf7; --fg:#1d1c1a; --muted:#77736b; --line:#e4e0d8; --accent:#c2410c; --panel:#f3f0ea; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151412; --fg:#ece8e1; --muted:#9a948a; --line:#2c2a26; --accent:#fb923c; --panel:#1c1b18; } }
  * { box-sizing: border-box; }
  body { margin:0; height:100dvh; display:grid; grid-template-rows:auto 1fr auto; background:var(--bg); color:var(--fg);
         font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  header { display:flex; gap:12px; align-items:center; padding:10px 16px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  header b { color:var(--accent); }
  header span { color:var(--muted); }
  main { display:grid; grid-template-columns: 180px 1fr; min-height:0; }
  nav { border-right:1px solid var(--line); background:var(--panel); overflow:auto; padding:8px 0; }
  nav button { display:block; width:100%; text-align:left; background:none; border:0; color:inherit; font:inherit; padding:4px 14px; cursor:pointer; }
  nav button[aria-current="true"] { color:var(--accent); font-weight:600; }
  nav button.unread::after { content:" •"; color:var(--accent); }
  #log { overflow:auto; padding:10px 16px; white-space:pre-wrap; word-break:break-word; }
  .t { color:var(--muted); } .n { color:var(--accent); } .sys { color:var(--muted); }
  .about { white-space:pre; overflow-x:auto; line-height:1.3; padding-bottom:8px; }
  .about a { color:var(--accent); }
  form { display:flex; gap:8px; padding:10px 16px; border-top:1px solid var(--line); }
  input { flex:1; min-width:0; font:inherit; padding:8px 10px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:inherit; }
  button.go { font:inherit; padding:8px 14px; border-radius:6px; border:1px solid var(--accent); background:var(--accent); color:#fff; cursor:pointer; }
  @media (max-width: 640px) { main { grid-template-columns: 1fr; } nav { display:flex; overflow-x:auto; border-right:0; border-bottom:1px solid var(--line); padding:0; } nav button { width:auto; white-space:nowrap; } .about { font-size:11.5px; } }
</style>
</head>
<body>
<header><b>${network}</b><span id="status">disconnected</span><span>· IRC clients: <code>${server}:6667</code> · WebSocket: <code>/ws</code></span></header>
<main><nav id="bufs"></nav><div id="log" role="log" aria-live="polite"></div></main>
<form id="f"><input id="in" autocomplete="off" placeholder="Pick a nick and press Enter" autofocus><button class="go">Send</button></form>
<script>
const $ = (id) => document.getElementById(id);
const bufs = new Map(); let cur = "*status"; let ws; let me = "";
function buf(name) { if (!bufs.has(name)) { bufs.set(name, []); renderNav(); } return bufs.get(name); }
function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c])); }
function add(name, html) {
  const b = buf(name); b.push('<div><span class="t">' + new Date().toTimeString().slice(0,5) + '</span> ' + html + '</div>');
  if (b.length > 1000) b.shift();
  if (name === cur) { $("log").insertAdjacentHTML("beforeend", b[b.length-1]); $("log").scrollTop = 1e9; }
  else document.querySelector('nav button[data-b="' + CSS.escape(name) + '"]')?.classList.add("unread");
}
function renderNav() {
  $("bufs").innerHTML = [...bufs.keys()].map((n) => '<button data-b="' + esc(n) + '" aria-current="' + (n === cur) + '">' + esc(n) + '</button>').join("");
}
// IRC nicks and channel names compare case-insensitively.
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** Close a channel window (after PART or KICK) and fall back to *status if it was open. */
function closeBuf(name) {
  for (const k of [...bufs.keys()]) if (same(k, name)) bufs.delete(k);
  if (same(cur, name)) show("*status"); else renderNav();
}
function show(name) { cur = name; buf(name); renderNav(); $("log").innerHTML = bufs.get(name).join(""); $("log").scrollTop = 1e9; }
$("bufs").onclick = (e) => { const b = e.target.closest("button"); if (b) show(b.dataset.b); };
function parse(line) {
  let prefix = "", rest = line;
  if (rest[0] === "@") rest = rest.slice(rest.indexOf(" ") + 1);
  if (rest[0] === ":") { prefix = rest.slice(1, rest.indexOf(" ")); rest = rest.slice(rest.indexOf(" ") + 1); }
  const i = rest.indexOf(" :"); const trailing = i >= 0 ? rest.slice(i + 2) : null;
  const words = (i >= 0 ? rest.slice(0, i) : rest).split(" ").filter(Boolean);
  if (trailing !== null) words.push(trailing);
  return { nick: prefix.split("!")[0], cmd: words[0], p: words.slice(1) };
}
function onLine(line) {
  const m = parse(line); const who = '<span class="n">' + esc(m.nick) + '</span>';
  switch (m.cmd) {
    case "PING": ws.send("PONG :" + (m.p[0] || "")); return;
    case "001": me = m.p[0]; $("status").textContent = "connected as " + me; add("*status", esc(m.p[1])); return;
    case "PRIVMSG": case "NOTICE": {
      // Notices addressed to us (services, server) show in the current window; PMs get their own.
      const target = m.p[0] === me || m.p[0] === "*" ? (m.cmd === "NOTICE" ? cur : m.nick) : m.p[0];
      const text = m.p[1] || ""; const action = text.match(/^\\x01ACTION (.*)\\x01$/);
      add(m.nick && target ? target : "*status", action ? "* " + who + " " + esc(action[1]) : (m.cmd === "NOTICE" ? "-" + who + "- " : "&lt;" + who + "&gt; ") + esc(text)); return;
    }
    case "JOIN": if (same(m.nick, me)) show(m.p[0]); add(m.p[0], '<span class="sys">→ ' + who + ' joined</span>'); return;
    case "PART":
      if (same(m.nick, me)) { closeBuf(m.p[0]); add("*status", '<span class="sys">You left ' + esc(m.p[0]) + '</span>'); return; }
      add(m.p[0], '<span class="sys">← ' + who + ' left ' + esc(m.p[1] || "") + '</span>'); return;
    case "KICK":
      if (same(m.p[1], me)) {
        closeBuf(m.p[0]);
        add("*status", '<span class="sys">You were kicked from ' + esc(m.p[0]) + ' by ' + who + (m.p[2] ? ' (' + esc(m.p[2]) + ')' : '') + '</span>');
        return;
      }
      add(m.p[0], '<span class="sys">' + who + ' kicked ' + esc(m.p[1]) + ' (' + esc(m.p[2] || "") + ')</span>'); return;
    case "QUIT": for (const b of bufs.keys()) if (b.startsWith("#")) add(b, '<span class="sys">← ' + who + ' quit (' + esc(m.p[0] || "") + ')</span>'); return;
    case "NICK": if (same(m.nick, me)) { me = m.p[0]; $("status").textContent = "connected as " + me; } add(cur, '<span class="sys">' + who + ' is now ' + esc(m.p[0]) + '</span>'); return;
    case "TOPIC": add(m.p[0], '<span class="sys">' + who + ' set the topic: ' + esc(m.p[1]) + '</span>'); return;
    case "332": add(m.p[1], '<span class="sys">Topic: ' + esc(m.p[2]) + '</span>'); return;
    case "353": add(m.p[2], '<span class="sys">Users: ' + esc(m.p[3]) + '</span>'); return;
    case "366": case "333": case "329": return;
    case "704": case "705": case "706": add(cur, '<span class="sys">' + esc(m.p[2] || "") + '</span>'); return;
    case "433": add("*status", '<span class="sys">Nick in use, try another with /nick</span>'); return;
    default: add(m.p[0] && m.p[0].startsWith("#") ? m.p[0] : (m.p[1] && m.p[1].startsWith("#") ? m.p[1] : "*status"), '<span class="sys">' + esc(m.p.slice(1).join(" ") || line) + '</span>');
  }
}
function connect(nick) {
  show("*status");
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws", ["text.ircv3.net"]);
  $("status").textContent = "connecting…";
  ws.onopen = () => { ws.send("NICK " + nick); ws.send("USER " + nick + " 0 * :web user"); $("in").placeholder = "Message, or /join #lobby, /help, /ns, /cs, /msg, /me, /quit"; };
  ws.onmessage = (e) => e.data.split(/\\r?\\n/).filter(Boolean).forEach(onLine);
  ws.onclose = () => { $("status").textContent = "disconnected"; add("*status", '<span class="sys">Disconnected.</span>'); ws = null; $("in").placeholder = "Pick a nick and press Enter"; };
}
$("f").onsubmit = (e) => {
  e.preventDefault(); const v = $("in").value.trim(); $("in").value = ""; if (!v) return;
  if (v.toLowerCase() === "/about") return show("*about");
  if (!ws) return connect(v.replace(/\\s+/g, "_"));
  if (v[0] !== "/") { if (cur[0] === "*") { show("*status"); return add("*status", "Join a channel first: /join #lobby"); } ws.send("PRIVMSG " + cur + " :" + v); add(cur, "&lt;" + '<span class="n">' + esc(me) + "</span>&gt; " + esc(v)); return; }
  const [c, ...r] = v.slice(1).split(" "); const cmd = c.toLowerCase();
  if (cmd === "msg") { ws.send("PRIVMSG " + r[0] + " :" + r.slice(1).join(" ")); add(r[0], "&lt;" + esc(me) + "&gt; " + esc(r.slice(1).join(" "))); }
  else if (cmd === "me") { ws.send("PRIVMSG " + cur + " :\\x01ACTION " + r.join(" ") + "\\x01"); add(cur, "* " + esc(me) + " " + esc(r.join(" "))); }
  else if (cmd === "part" && !r.length) ws.send("PART " + cur);
  else if (cmd === "topic" && r.length && !r[0].startsWith("#")) ws.send("TOPIC " + cur + " :" + r.join(" "));
  else {
    // Commands whose last argument is free text: send it as a trailing parameter.
    const fixed = { topic: 1, part: 1, kick: 2, quit: 0, away: 0 }[cmd];
    const head = fixed === undefined ? r : r.slice(0, fixed); const tail = fixed === undefined ? [] : r.slice(fixed);
    ws.send([c.toUpperCase(), ...head].join(" ") + (tail.length ? " :" + tail.join(" ") : ""));
  }
};
show("*status");
add("*status", "Pick a nickname to connect. Every channel here is its own Durable Object. /about explains how.");
// The about text is fixed-width ASCII; links in it become clickable.
bufs.set("*about", ['<div class="about">' + esc(${about(network, server)}).replace(/https:\\/\\/[^\\s]+/g, (u) => '<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>') + '</div>']);
show("*about");
</script>
</body>
</html>`;
}
