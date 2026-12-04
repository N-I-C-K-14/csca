/* Supabase layer: login, answer sync, teacher dashboard.
   If config.js has no URL/key, everything here stays off and the site works offline as before. */
const CFG = window.CSCA_CONFIG || {};
const SB_CDN = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js";
const cloud = {
  on: !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY),
  sb: null, user: null, profile: null, ready: false,
  syncing: false, err: "", recovery: false, msg: "", msgBad: false, mode: "login",
};
const PENDING_KEY = "csca-pending", OWNER_KEY = "csca-owner";

function getPending() { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "[]") } catch (e) { return [] } }
function setPending(q) { try { localStorage.setItem(PENDING_KEY, JSON.stringify(q)) } catch (e) {} }
function getOwner() { try { return localStorage.getItem(OWNER_KEY) } catch (e) { return null } }
function setOwner(id) { try { id ? localStorage.setItem(OWNER_KEY, id) : localStorage.removeItem(OWNER_KEY) } catch (e) {} }
const isTeacher = () => !!(cloud.profile && cloud.profile.role === "teacher");
const T = (zh, th) => `${zh} · <span class="thai">${th}</span>`;

function rerender() {
  if (/^#(cn|ma|ph)-\d+$/.test(location.hash)) { if (view.sub && DATA[view.sub]) quiz(); }
  else route();
}
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s) });
}

async function cloudInit() {
  if (!cloud.on) { cloud.ready = true; return }
  try {
    if (!window.supabase) await loadScript(SB_CDN);
    cloud.sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
  } catch (e) { cloud.on = false; cloud.ready = true; cloud.err = "云端服务加载失败，答题记录暂存本机"; rerender(); return }
  cloud.sb.auth.onAuthStateChange((ev, s) => {
    // Supabase advises against awaiting its own calls inside this callback.
    setTimeout(() => {
      if (ev === "PASSWORD_RECOVERY") { cloud.recovery = true; location.hash = "#account" }
      setUser(s ? s.user : null);
    }, 0);
  });
  window.addEventListener("online", () => flush().then(rerender));
}

async function setUser(u) {
  const id = u ? u.id : null;
  if (cloud.ready && id === (cloud.user ? cloud.user.id : null)) return;
  cloud.user = u; cloud.profile = null;
  if (!u) { if (!getOwner()) setPending([]); cloud.ready = true; rerender(); return }
  try {
    const { data, error } = await cloud.sb.from("profiles").select("id,name,email,role").eq("id", u.id).maybeSingle();
    if (error) throw error;
    cloud.profile = data;
    await sync();
  } catch (e) { cloud.err = "同步失败：" + (e.message || e) }
  cloud.ready = true; rerender();
}

/* Pull the account's answers into the local cache.
   Answers made while logged out (no owner yet) are uploaded into the account first. */
async function sync() {
  const uid = cloud.user.id, owner = getOwner();
  cloud.syncing = true; cloud.err = "";
  if (owner && owner !== uid) { store = {}; setPending([]) }        // cache belonged to someone else
  if (!owner) {                                                    // guest answers → this account
    const q = getPending();
    for (const k in store) {
      const m = k.match(/^(cn|ma|ph)(\d+)$/); if (!m) continue;
      for (const i in store[k]) q.push({ op: "up", sub: m[1], s: +m[2], i: +i, c: store[k][i] });
    }
    setPending(q);
  }
  setOwner(uid);
  await flush();
  const rows = []; let from = 0;
  for (;;) {
    const { data, error } = await cloud.sb.from("answers").select("sub,set_no,q_idx,choice")
      .eq("user_id", uid).order("sub").order("set_no").order("q_idx").range(from, from + 999);
    if (error) throw error;
    rows.push(...data); if (data.length < 1000) break; from += 1000;
  }
  const fresh = {};
  for (const r of rows) (fresh[r.sub + r.set_no] || (fresh[r.sub + r.set_no] = {}))[r.q_idx] = r.choice;
  for (const op of getPending()) {                                 // keep anything still unsent
    if (op.op === "del") fresh[op.sub + op.s] = {};
    else (fresh[op.sub + op.s] || (fresh[op.sub + op.s] = {}))[op.i] = op.c;
  }
  store = fresh; save(); cloud.syncing = false;
}

let flushing = null;
function flush() {
  if (!cloud.sb || !cloud.user) return Promise.resolve();
  return flushing || (flushing = (async () => {
    try {
      let q = getPending();
      while (q.length) {
        const op = q[0], uid = cloud.user.id; let n = 1, res;
        if (op.op === "del") {
          res = await cloud.sb.from("answers").delete().eq("user_id", uid).eq("sub", op.sub).eq("set_no", op.s);
        } else {
          const batch = [];                                        // send consecutive answers together
          while (n <= q.length && q[n - 1].op === "up" && batch.length < 500) {
            const o = q[n - 1], d = await getData(o.sub);
            batch.push({ user_id: uid, sub: o.sub, set_no: o.s, q_idx: o.i, choice: o.c,
              correct: d[o.s - 1][o.i].a === o.c, updated_at: new Date().toISOString() });
            n++;
          }
          n--;
          const last = {};                                         // last write wins inside one batch
          for (const r of batch) last[r.sub + r.set_no + "-" + r.q_idx] = r;
          res = await cloud.sb.from("answers").upsert(Object.values(last));
        }
        if (res.error) throw res.error;
        q = getPending().slice(n); setPending(q);
      }
      cloud.err = "";
    } catch (e) { cloud.err = "有记录尚未同步，联网后会自动重试" }
    finally { flushing = null }
  })());
}

/* Called by the quiz page. */
// Queue while logged in, or while the session is still being restored so nothing is lost.
const queueing = () => cloud.on && (cloud.user || !cloud.ready);
function cloudRecord(sub, s, i, c) {
  if (!queueing()) return;
  const q = getPending(); q.push({ op: "up", sub, s, i, c }); setPending(q); flush();
}
function cloudReset(sub, s) {
  if (!queueing()) return;
  const q = getPending(); q.push({ op: "del", sub, s }); setPending(q); flush();
}

/* Strip shown on the home page. */
function accountBar() {
  if (!cloud.on) return cloud.err ? `<div class="acct"><span class="muted">${esc(cloud.err)}</span></div>` : "";
  if (!cloud.ready) return `<div class="acct"><span class="muted">正在连接…</span></div>`;
  const pend = getPending().length;
  if (!cloud.user) return `<div class="acct"><span class="muted">${T("登录后答题记录可在手机和电脑间同步", "ล็อกอินเพื่อเก็บประวัติข้ามอุปกรณ์")}</span>
    <a class="btn pri" href="#account">${T("登录 / 注册", "เข้าสู่ระบบ")}</a></div>`;
  const name = cloud.profile ? cloud.profile.name : cloud.user.email;
  const state = cloud.err ? `<span class="warn">${esc(cloud.err)}</span>`
    : pend ? `<span class="muted">待同步 ${pend}</span>` : `<span class="okc">✓ ${T("已同步", "ซิงก์แล้ว")}</span>`;
  return `<div class="acct"><b>${esc(name)}</b>${state}
    ${isTeacher() ? `<a class="btn pri" href="#teacher">${T("教师后台", "หน้าครู")}</a>` : ""}
    <a class="btn" href="#account">${T("账户", "บัญชี")}</a></div>`;
}

function setMsg(m, bad) { cloud.msg = m; cloud.msgBad = !!bad }
function msgHtml() { return cloud.msg ? `<p class="${cloud.msgBad ? "warn" : "okc"}" role="status">${cloud.msg}</p>` : "" }

function renderAccount() {
  view.sub = null;
  const app = document.getElementById("app");
  const head = `<div class="top"><a class="btn" href="#">← 返回</a><h2>${T("账户", "บัญชี")}</h2></div>`;
  if (!cloud.on) { app.innerHTML = head + `<div class="card"><p>${T("本站尚未连接云端（config.js 未填写）", "เว็บนี้ยังไม่ได้เชื่อม Supabase")}</p></div>`; return }
  if (!cloud.ready) { app.innerHTML = head + `<p class="loading">正在连接…</p>`; return }
  if (cloud.user && cloud.recovery) {
    app.innerHTML = head + `<form class="card form" id="f">
      <h3>${T("设置新密码", "ตั้งรหัสผ่านใหม่")}</h3>
      <label><span>${T("新密码", "รหัสผ่านใหม่")}</span><input name="pw" type="password" minlength="6" required autocomplete="new-password"></label>
      <button class="btn pri">${T("保存", "บันทึก")}</button>${msgHtml()}</form>`;
    app.querySelector("#f").onsubmit = async e => {
      e.preventDefault();
      const { error } = await cloud.sb.auth.updateUser({ password: e.target.pw.value });
      if (error) setMsg(esc(error.message), true); else { cloud.recovery = false; setMsg(T("密码已更新", "เปลี่ยนรหัสผ่านแล้ว")) }
      renderAccount();
    };
    return;
  }
  if (cloud.user) {
    const p = cloud.profile || {};
    app.innerHTML = head + `<form class="card form" id="f">
      <p class="muted">${esc(cloud.user.email)}${isTeacher() ? ` · <span class="tag ma">教师 ครู</span>` : ""}</p>
      <label><span>${T("姓名（老师看到的名字）", "ชื่อ (ที่ครูจะเห็น)")}</span><input name="name" value="${esc(p.name || "")}" required maxlength="60"></label>
      <button class="btn pri">${T("保存姓名", "บันทึกชื่อ")}</button>${msgHtml()}</form>
      <div class="confirm" style="margin-top:14px"><button class="btn" id="out">${T("退出登录", "ออกจากระบบ")}</button></div>`;
    app.querySelector("#f").onsubmit = async e => {
      e.preventDefault();
      const name = e.target.name.value.trim();
      const { error } = await cloud.sb.from("profiles").update({ name }).eq("id", cloud.user.id);
      if (error) setMsg(esc(error.message), true); else { cloud.profile = { ...p, name }; setMsg(T("已保存", "บันทึกแล้ว")) }
      renderAccount();
    };
    app.querySelector("#out").onclick = async () => {
      await flush();
      await cloud.sb.auth.signOut();
      store = {}; save(); setPending([]); setOwner(null); setMsg(""); cloud.mode = "login";
      location.hash = "";
    };
    return;
  }
  const m = cloud.mode;
  const tabs = [["login", T("登录", "เข้าสู่ระบบ")], ["signup", T("注册", "สมัคร")], ["forgot", T("忘记密码", "ลืมรหัสผ่าน")]]
    .map(([k, l]) => `<button type="button" class="chip-s" aria-pressed="${m === k}" data-m="${k}">${l}</button>`).join("");
  app.innerHTML = head + `<form class="card form" id="f">
    <div class="tabs">${tabs}</div>
    ${m === "signup" ? `<label><span>${T("姓名", "ชื่อ-นามสกุล")}</span><input name="name" required maxlength="60" autocomplete="name"></label>` : ""}
    <label><span>${T("邮箱", "อีเมล")}</span><input name="email" type="email" required autocomplete="email"></label>
    ${m !== "forgot" ? `<label><span>${T("密码（至少 6 位）", "รหัสผ่าน (อย่างน้อย 6 ตัว)")}</span><input name="pw" type="password" minlength="6" required autocomplete="${m === "signup" ? "new-password" : "current-password"}"></label>` : ""}
    <button class="btn pri" id="go">${m === "login" ? T("登录", "เข้าสู่ระบบ") : m === "signup" ? T("注册", "สมัครสมาชิก") : T("发送重置邮件", "ส่งลิงก์รีเซ็ตรหัสผ่าน")}</button>
    ${msgHtml()}</form>`;
  app.querySelectorAll("[data-m]").forEach(b => b.onclick = () => { cloud.mode = b.dataset.m; setMsg(""); renderAccount() });
  app.querySelector("#f").onsubmit = async e => {
    e.preventDefault();
    const f = e.target, email = f.email.value.trim(), btn = f.querySelector("#go");
    btn.disabled = true;
    let r;
    const back = location.origin + location.pathname;
    if (m === "login") r = await cloud.sb.auth.signInWithPassword({ email, password: f.pw.value });
    else if (m === "signup") r = await cloud.sb.auth.signUp({ email, password: f.pw.value, options: { data: { name: f.name.value.trim() }, emailRedirectTo: back } });
    else r = await cloud.sb.auth.resetPasswordForEmail(email, { redirectTo: back });
    if (r.error) { setMsg(esc(r.error.message), true); renderAccount(); return }
    if (m === "login" || (m === "signup" && r.data.session)) { setMsg(""); cloud.mode = "login"; location.hash = ""; return }
    setMsg(m === "signup" ? T("请到邮箱点击确认链接，然后回来登录", "กรุณากดลิงก์ยืนยันในอีเมล แล้วกลับมาเข้าสู่ระบบ")
      : T("重置链接已发送到邮箱", "ส่งลิงก์รีเซ็ตไปที่อีเมลแล้ว"));
    renderAccount();
  };
}

/* ---- teacher dashboard ---- */
const tview = { rows: null, q: "", open: null, sort: "last", err: "" };
async function loadTeacher() {
  const all = async (table, cols) => {
    const out = []; let from = 0;
    for (;;) {
      const { data, error } = await cloud.sb.from(table).select(cols).range(from, from + 999);
      if (error) throw error; out.push(...data); if (data.length < 1000) return out; from += 1000;
    }
  };
  const [profiles, stats] = await Promise.all([all("profiles", "id,name,email,role,created_at"), all("answer_stats", "user_id,sub,set_no,answered,correct,last_at")]);
  const by = {};
  for (const p of profiles) if (p.role !== "teacher") by[p.id] = { ...p, sets: {}, sub: { cn: [0, 0], ma: [0, 0], ph: [0, 0] }, tot: [0, 0], last: null };
  for (const r of stats) {
    const u = by[r.user_id]; if (!u) continue;
    u.sets[r.sub + r.set_no] = [r.answered, r.correct];
    u.sub[r.sub][0] += r.answered; u.sub[r.sub][1] += r.correct;
    u.tot[0] += r.answered; u.tot[1] += r.correct;
    if (!u.last || r.last_at > u.last) u.last = r.last_at;
  }
  tview.rows = Object.values(by);
}
const pct = ([n, c]) => n ? Math.round(c / n * 100) + "%" : "—";
const fmtDate = d => d ? new Date(d).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

async function renderTeacher(reload) {
  view.sub = null;
  const app = document.getElementById("app");
  const head = `<div class="top"><a class="btn" href="#">← 返回</a><h2>${T("教师后台", "หน้าครู")}</h2>
    ${isTeacher() ? `<button class="btn" id="csv">${T("导出 CSV", "ดาวน์โหลด CSV")}</button><button class="btn" id="re">${T("刷新", "รีเฟรช")}</button>` : ""}</div>`;
  if (!cloud.ready) { app.innerHTML = head + `<p class="loading">正在连接…</p>`; return }
  if (!isTeacher()) { app.innerHTML = head + `<div class="card"><p>${T("仅教师账户可查看", "เฉพาะบัญชีครูเท่านั้น")}</p></div>`; return }
  if (!tview.rows || reload) {
    app.innerHTML = head + `<p class="loading">正在加载…</p>`;
    try { await loadTeacher(); tview.err = "" } catch (e) { tview.err = e.message || String(e); tview.rows = tview.rows || [] }
    if (location.hash !== "#teacher") return;
  }
  const q = tview.q.toLowerCase();
  let rows = tview.rows.filter(u => !q || (u.name || "").toLowerCase().includes(q) || (u.email || "").toLowerCase().includes(q));
  const sorters = { last: (a, b) => (b.last || "").localeCompare(a.last || ""), name: (a, b) => (a.name || "").localeCompare(b.name || ""),
    done: (a, b) => b.tot[0] - a.tot[0], acc: (a, b) => (b.tot[0] ? b.tot[1] / b.tot[0] : -1) - (a.tot[0] ? a.tot[1] / a.tot[0] : -1) };
  rows.sort(sorters[tview.sort]);
  const active = tview.rows.filter(u => u.last && Date.now() - new Date(u.last) < 7 * 864e5).length;
  const totAns = tview.rows.reduce((s, u) => s + u.tot[0], 0), totC = tview.rows.reduce((s, u) => s + u.tot[1], 0);
  const sortBtn = (k, l) => `<button class="chip-s" aria-pressed="${tview.sort === k}" data-sort="${k}">${l}</button>`;
  const detail = u => `<tr class="det"><td colspan="7"><div class="detgrid">${Object.entries(SUBJ).map(([k, v]) => `<div><b class="tag ${k}">${v.name}</b><div class="sets">${
    Array.from({ length: 10 }, (_, i) => { const x = u.sets[k + (i + 1)]; return `<span class="${x ? "has" : ""}" title="第${i + 1}套"><small>${i + 1}</small>${x ? `${x[0]}<br><em>${pct(x)}</em>` : "—"}</span>` }).join("")}</div></div>`).join("")}</div></td></tr>`;
  app.innerHTML = head + `
  ${tview.err ? `<p class="warn">${esc(tview.err)}</p>` : ""}
  <section class="summary" style="margin-top:14px">
    <div class="sum"><small>${T("学生", "นักเรียน")}</small><span class="big">${tview.rows.length}</span></div>
    <div class="sum"><small>${T("近 7 天活跃", "ใช้งานใน 7 วัน")}</small><span class="big">${active}</span></div>
    <div class="sum"><small>${T("总答题数", "ข้อที่ทำทั้งหมด")}</small><span class="big">${totAns}</span></div>
    <div class="sum"><small>${T("平均正确率", "ความถูกต้องเฉลี่ย")}</small><span class="big">${pct([totAns, totC])}</span></div>
  </section>
  <div class="types"><input id="tq" type="search" placeholder="搜索姓名或邮箱 · ค้นหาชื่อหรืออีเมล" value="${esc(tview.q)}">
    <span>排序：</span>${sortBtn("last", "最近活动")}${sortBtn("done", "答题数")}${sortBtn("acc", "正确率")}${sortBtn("name", "姓名")}</div>
  <div class="tblwrap"><table class="tbl">
    <thead><tr><th>${T("姓名", "ชื่อ")}</th><th class="cn">理科中文</th><th class="ma">数学</th><th class="ph">物理</th><th>${T("合计", "รวม")}</th><th>${T("正确率", "ถูก")}</th><th>${T("最近", "ล่าสุด")}</th></tr></thead>
    <tbody>${rows.map(u => `<tr class="row" data-u="${u.id}" aria-expanded="${tview.open === u.id}"><td><b>${esc(u.name || "—")}</b><br><small>${esc(u.email || "")}</small></td>
      ${["cn", "ma", "ph"].map(k => `<td class="mono">${u.sub[k][0]}<br><small>${pct(u.sub[k])}</small></td>`).join("")}
      <td class="mono">${u.tot[0]}</td><td class="mono"><b>${pct(u.tot)}</b></td><td><small>${fmtDate(u.last)}</small></td></tr>${tview.open === u.id ? detail(u) : ""}`).join("")
      || `<tr><td colspan="7" class="muted">${T("还没有学生注册", "ยังไม่มีนักเรียนสมัคร")}</td></tr>`}</tbody>
  </table></div>
  <p class="note">${T("点击学生查看每套卷的答题数和正确率", "กดที่ชื่อนักเรียนเพื่อดูผลแยกรายชุด")}</p>`;
  app.querySelector("#re").onclick = () => renderTeacher(true);
  app.querySelector("#csv").onclick = () => downloadCsv(rows);
  const tq = app.querySelector("#tq");
  tq.oninput = () => { tview.q = tq.value; const p = tq.selectionStart; renderTeacher().then(() => { const n = document.getElementById("tq"); n.focus(); n.setSelectionRange(p, p) }) };
  app.querySelectorAll("[data-sort]").forEach(b => b.onclick = () => { tview.sort = b.dataset.sort; renderTeacher() });
  app.querySelectorAll("tr.row").forEach(tr => tr.onclick = () => { tview.open = tview.open === tr.dataset.u ? null : tr.dataset.u; renderTeacher() });
}

function downloadCsv(rows) {
  const head = ["name", "email", "last_active", "total_answered", "total_accuracy"];
  for (const k of ["cn", "ma", "ph"]) for (let i = 1; i <= 10; i++) head.push(`${k}${i}_answered`, `${k}${i}_correct`);
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [head.join(",")].concat(rows.map(u => {
    const r = [u.name, u.email, u.last || "", u.tot[0], pct(u.tot)];
    for (const k of ["cn", "ma", "ph"]) for (let i = 1; i <= 10; i++) { const x = u.sets[k + i] || [0, 0]; r.push(x[0], x[1]) }
    return r.map(cell).join(",");
  }));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\n")], { type: "text/csv" }));
  a.download = "csca-scores-" + new Date().toISOString().slice(0, 10) + ".csv";
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
