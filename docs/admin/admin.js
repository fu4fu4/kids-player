/*
 * 家長審核頁
 *
 * - 讀取：有權杖 → 直接向 GitHub 讀最新的三份清單；沒權杖 → 讀網站上的檔案（只能看）
 * - 審核：按「核准／拒絕／下架」先記在手機上，按「儲存」才一次寫回 GitHub
 * - 寫回：用 GitHub 的 Git Data API 把三個檔案包成「一個版本」（commit）
 *         存之前會先拿最新的清單再套用決定，不會蓋掉自動抓片剛加入的影片
 *
 * 權杖只存在這台裝置的瀏覽器裡，不會出現在程式碼或網址中。
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const API = "https://api.github.com";
  const FILES = ["docs/pending.json", "docs/approved.json", "docs/rejected.json"];
  const SITE_FILES = ["../pending.json", "../approved.json", "../rejected.json"];
  const KEY_REPO = "kp.repo";
  const KEY_TOKEN = "kp.token";

  // ---------- 1. 在瀏覽器裡記住設定（每次讀寫都防呆） ----------

  function storeGet(key) {
    try {
      return localStorage.getItem(key) || sessionStorage.getItem(key) || "";
    } catch (_) {
      return "";
    }
  }

  function storeSet(key, value, remember) {
    try {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
      if (value) (remember ? localStorage : sessionStorage).setItem(key, value);
    } catch (_) { /* 私密瀏覽等情況存不了，就只留在這次的記憶體裡 */ }
  }

  function isRemembered(key) {
    try { return !!localStorage.getItem(key); } catch (_) { return false; }
  }

  // 從網址猜專案名稱：https://帳號.github.io/專案名稱/admin/
  function guessRepo() {
    const host = location.hostname;
    if (!host.endsWith(".github.io")) return "";
    const owner = host.slice(0, -".github.io".length);
    const seg = location.pathname.split("/").filter(Boolean);
    return seg.length >= 2 ? `${owner}/${seg[0]}` : `${owner}/${host}`;
  }

  const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

  let repo = storeGet(KEY_REPO) || guessRepo();
  let token = storeGet(KEY_TOKEN);
  let branch = null;

  // ---------- 2. 畫面狀態 ----------

  const state = { pending: [], approved: [], rejected: [] };
  const decisions = new Map();   // 影片 ID → { action: approve|reject|unapprove, video }
  let tab = "pending";
  let channelFilter = "";
  let canSave = false;           // 有成功用權杖讀到資料才能存

  // ---------- 3. 呼叫 GitHub ----------

  function headers(accept = "application/vnd.github+json") {
    return {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  async function ghError(res) {
    const e = new Error(`HTTP ${res.status}`);
    e.status = res.status;
    try { e.detail = (await res.json()).message; } catch (_) { /* 忽略 */ }
    return e;
  }

  async function gh(path, method = "GET", body) {
    const h = headers();
    if (body) h["Content-Type"] = "application/json";
    const res = await fetch(API + path, {
      method,
      headers: h,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    if (!res.ok) throw await ghError(res);
    return res.status === 204 ? null : res.json();
  }

  // 讀某個版本（commit）裡的檔案原文
  async function readFileAt(sha, path) {
    const res = await fetch(`${API}/repos/${repo}/contents/${path}?ref=${sha}`, {
      headers: headers("application/vnd.github.raw+json"),
      cache: "no-store",
    });
    if (res.status === 404) return { videos: [] };   // 檔案還不存在
    if (!res.ok) throw await ghError(res);
    return JSON.parse(await res.text());
  }

  async function getHeadSha() {
    if (!branch) branch = (await gh(`/repos/${repo}`)).default_branch;
    const ref = await gh(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    return ref.object.sha;
  }

  function errorText(e) {
    if (e && e.status === 401) return "GitHub 權杖錯誤或已過期，請按 ⚙️ 重新貼上。";
    if (e && (e.status === 403 || e.status === 404)) {
      return "權杖沒有這個專案的權限，或專案名稱打錯了。請按 ⚙️ 檢查。";
    }
    if (e instanceof TypeError) return "連不上 GitHub，請檢查網路。";
    return `發生錯誤（${e && e.message}${e && e.detail ? "：" + e.detail : ""}）`;
  }

  // ---------- 4. 讀取清單 ----------

  async function load() {
    showNotice("");
    canSave = false;
    let loaded = false;

    if (token && repo) {
      try {
        const sha = await getHeadSha();
        const [p, a, r] = await Promise.all(FILES.map((f) => readFileAt(sha, f)));
        setState(p, a, r);
        canSave = true;
        loaded = true;
      } catch (e) {
        showNotice(errorText(e) + "\n目前先顯示網站上的版本，只能看、不能存。");
      }
    } else {
      showNotice("還沒設定 GitHub 權杖：可以先看、先按，但要按右上角 ⚙️ 設定權杖後才能儲存。");
    }

    if (!loaded) {
      try {
        const [p, a, r] = await Promise.all(
          SITE_FILES.map((f) =>
            fetch(f + "?t=" + Date.now()).then((res) => (res.ok ? res.json() : { videos: [] }))
          )
        );
        setState(p, a, r);
      } catch (e) {
        showNotice("清單讀取失敗：" + errorText(e));
      }
    }
    render();
  }

  function setState(p, a, r) {
    state.pending = (p && p.videos) || [];
    state.approved = (a && a.videos) || [];
    state.rejected = (r && r.videos) || [];
  }

  // ---------- 5. 套用審核決定（儲存時用最新的清單來套） ----------

  const byPublishedDesc = (x, y) => (y.published || "").localeCompare(x.published || "");

  function rejectRecord(v, now) {
    return { id: v.id, title: v.title, channel: v.channel, channel_id: v.channel_id, rejected_at: now };
  }

  function applyDecisions(data, now) {
    let pending = [...data.pending];
    let approved = [...data.approved];
    const rejected = [...data.rejected];
    const has = (list, id) => list.some((v) => v.id === id);

    for (const [id, { action, video }] of decisions) {
      if (action === "approve") {
        pending = pending.filter((v) => v.id !== id);
        if (!has(approved, id)) approved.push({ ...video, approved_at: now });
      } else if (action === "reject") {
        pending = pending.filter((v) => v.id !== id);
        if (!has(rejected, id)) rejected.unshift(rejectRecord(video, now));
      } else if (action === "unapprove") {
        approved = approved.filter((v) => v.id !== id);
        if (!has(rejected, id)) rejected.unshift(rejectRecord(video, now));
      }
    }
    approved.sort(byPublishedDesc);
    return { pending, approved, rejected };
  }

  function countActions() {
    const c = { approve: 0, reject: 0, unapprove: 0 };
    for (const d of decisions.values()) c[d.action] += 1;
    return c;
  }

  function commitMessage() {
    const c = countActions();
    const parts = [];
    if (c.approve) parts.push(`核准 ${c.approve} 支`);
    if (c.reject) parts.push(`拒絕 ${c.reject} 支`);
    if (c.unapprove) parts.push(`下架 ${c.unapprove} 支`);
    return "審核：" + parts.join("、");
  }

  // ---------- 6. 儲存回 GitHub ----------

  async function save() {
    if (decisions.size === 0) return;
    if (!token || !repo || !canSave) {
      toast("要先在 ⚙️ 設定 GitHub 權杖，並成功連線後才能儲存。", 5000);
      openSettings();
      return;
    }
    setSaving(true);
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const now = new Date().toISOString().replace(/\.\d+Z$/, "+00:00");
        const headSha = await getHeadSha();
        const commit = await gh(`/repos/${repo}/git/commits/${headSha}`);
        const [p, a, r] = await Promise.all(FILES.map((f) => readFileAt(headSha, f)));
        const next = applyDecisions(
          { pending: p.videos || [], approved: a.videos || [], rejected: r.videos || [] },
          now
        );
        const contents = [next.pending, next.approved, next.rejected];

        // 三個檔案包成一個新版本
        const tree = await gh(`/repos/${repo}/git/trees`, "POST", {
          base_tree: commit.tree.sha,
          tree: FILES.map((path, i) => ({
            path,
            mode: "100644",
            type: "blob",
            content: JSON.stringify({ updated: now, videos: contents[i] }, null, 2) + "\n",
          })),
        });
        const newCommit = await gh(`/repos/${repo}/git/commits`, "POST", {
          message: commitMessage(),
          tree: tree.sha,
          parents: [headSha],
        });
        try {
          await gh(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, "PATCH", {
            sha: newCommit.sha,
            force: false,   // 不強制覆蓋：如果剛好有別的更新，就重來一次
          });
        } catch (e) {
          if (e.status === 422 && attempt < 3) continue;
          throw e;
        }

        Object.assign(state, next);
        decisions.clear();
        render();
        toast("已儲存！孩子的播放頁大約 1～2 分鐘後更新。", 4000);
        return;
      }
    } catch (e) {
      toast("儲存失敗：" + errorText(e), 6000);
    } finally {
      setSaving(false);
    }
  }

  function setSaving(on) {
    $("save-btn").disabled = on;
    $("save-btn").textContent = on ? "儲存中…" : "儲存";
  }

  // ---------- 7. 畫面 ----------

  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }

  function render() {
    $("count-pending").textContent = state.pending.length;
    $("count-approved").textContent = state.approved.length;

    for (const b of document.querySelectorAll(".tab")) {
      b.classList.toggle("active", b.dataset.tab === tab);
    }

    // 頻道篩選選單
    const select = $("channel-filter");
    const names = [...new Set([...state.pending, ...state.approved].map((v) => v.channel))].sort();
    select.textContent = "";
    select.append(new Option("全部", ""));
    for (const n of names) select.append(new Option(n, n));
    if (!names.includes(channelFilter)) channelFilter = "";
    select.value = channelFilter;

    const list = tab === "pending" ? state.pending : state.approved;
    const shown = channelFilter ? list.filter((v) => v.channel === channelFilter) : list;

    const box = $("cards");
    box.textContent = "";
    if (shown.length === 0) {
      const p = document.createElement("p");
      p.className = "empty";
      p.textContent = tab === "pending" ? "沒有待審核的影片 🎉" : "還沒有核准任何影片。";
      box.append(p);
    }
    for (const v of shown) box.append(card(v));
    updateSavebar();
  }

  function card(v) {
    const d = decisions.get(v.id);
    const el = document.createElement("article");
    el.className = "card" + (d ? ` decided-${d.action}` : "");

    const thumb = document.createElement("button");
    thumb.className = "thumb";
    thumb.setAttribute("aria-label", "預覽影片");
    const img = document.createElement("img");
    img.src = v.thumbnail;
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    thumb.append(img);
    thumb.addEventListener("click", () => openPreview(v));

    const body = document.createElement("div");
    body.className = "card-body";
    const title = document.createElement("h3");
    title.className = "card-title";
    title.textContent = v.title || "（沒有標題）";
    const meta = document.createElement("p");
    meta.className = "card-meta";
    meta.textContent = [v.channel, formatDate(v.published)].filter(Boolean).join(" · ");

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const buttons =
      tab === "pending"
        ? [["approve", "✅ 核准"], ["reject", "❌ 拒絕"]]
        : [["unapprove", "⛔ 下架"]];
    for (const [action, label] of buttons) {
      const b = document.createElement("button");
      b.className = `btn-${action}` + (d && d.action === action ? " on" : "");
      b.textContent = label;
      b.addEventListener("click", () => toggle(v, action, el));
      actions.append(b);
    }

    body.append(title, meta, actions);
    el.append(thumb, body);
    return el;
  }

  // 再按一次同一顆按鈕 = 取消
  function toggle(v, action, el) {
    const d = decisions.get(v.id);
    if (d && d.action === action) decisions.delete(v.id);
    else decisions.set(v.id, { action, video: v });
    el.replaceWith(card(v));
    updateSavebar();
  }

  function updateSavebar() {
    const bar = $("savebar");
    if (decisions.size === 0) {
      bar.hidden = true;
      return;
    }
    const c = countActions();
    const parts = [];
    if (c.approve) parts.push(`核准 ${c.approve}`);
    if (c.reject) parts.push(`拒絕 ${c.reject}`);
    if (c.unapprove) parts.push(`下架 ${c.unapprove}`);
    $("savebar-text").textContent = `已選 ${decisions.size} 支：${parts.join("、")}`;
    bar.hidden = false;
  }

  function showNotice(text) {
    const n = $("notice");
    n.textContent = text;
    n.style.whiteSpace = "pre-line";
    n.hidden = !text;
  }

  let toastTimer = null;
  function toast(text, ms = 3000) {
    const t = $("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ---------- 8. 預覽 ----------

  function openPreview(v) {
    $("preview-frame").src =
      `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?rel=0&autoplay=1`;
    $("preview-title").textContent = v.title || "";
    $("preview").showModal();
  }
  $("preview").addEventListener("close", () => {
    $("preview-frame").src = "about:blank";   // 關掉時停止播放
  });

  // ---------- 9. 設定 ----------

  function openSettings() {
    $("repo-input").value = repo;
    $("token-input").value = "";
    $("remember-input").checked = token ? isRemembered(KEY_TOKEN) : true;
    $("token-status").textContent = token ? "✅ 已設定權杖（為了安全不會顯示出來）" : "尚未設定權杖";
    $("settings").returnValue = "";   // 清掉上次的結果，避免按 Esc 被當成「儲存」
    $("settings").showModal();
  }

  $("settings-cancel").addEventListener("click", () => $("settings").close("cancel"));

  $("settings").addEventListener("close", async () => {
    if ($("settings").returnValue !== "save") return;
    const newRepo = $("repo-input").value.trim();
    const newToken = $("token-input").value.trim();
    const remember = $("remember-input").checked;

    if (newRepo && !REPO_PATTERN.test(newRepo)) {
      toast("專案名稱格式要像「帳號/專案名稱」。", 5000);
      return;
    }
    if (newRepo !== repo) branch = null;
    repo = newRepo;
    storeSet(KEY_REPO, repo, true);
    if (newToken) token = newToken;
    storeSet(KEY_TOKEN, token, remember);

    if (token && repo) {
      try {
        await gh(`/repos/${repo}`);
        toast("設定已儲存，連線成功 ✅");
      } catch (e) {
        toast("設定已儲存，但連線失敗：" + errorText(e), 6000);
      }
    }
    load();
  });

  $("clear-token-btn").addEventListener("click", () => {
    token = "";
    storeSet(KEY_TOKEN, "", false);
    $("settings").close("cancel");
    toast("已從這台裝置清除權杖。");
    load();
  });

  // ---------- 10. 按鈕與事件 ----------

  $("settings-btn").addEventListener("click", openSettings);
  $("save-btn").addEventListener("click", save);
  $("discard-btn").addEventListener("click", () => {
    decisions.clear();
    render();
  });
  $("reload-btn").addEventListener("click", () => {
    if (decisions.size && !confirm("還有沒儲存的選擇，確定要重新載入嗎？")) return;
    decisions.clear();
    load();
  });
  $("channel-filter").addEventListener("change", (e) => {
    channelFilter = e.target.value;
    render();
  });
  for (const b of document.querySelectorAll(".tab")) {
    b.addEventListener("click", () => {
      tab = b.dataset.tab;
      render();
      window.scrollTo(0, 0);
    });
  }

  // 有沒儲存的選擇時，離開頁面前提醒
  window.addEventListener("beforeunload", (e) => {
    if (decisions.size) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  load();
})();
