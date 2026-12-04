/*
 * 兒童白名單播放器：播放頁邏輯
 *
 * 流程：讀 approved.json → 排出大縮圖 → 點縮圖播放 → 播完回清單
 *
 * 防護重點：
 * 1. 播完（ENDED）立刻移除播放器，不讓 YouTube 的推薦畫面出現
 * 2. 暫停時拉上不透明窗簾，蓋住「更多影片」
 * 3. 透明玻璃（#shield）攔下所有點擊，點不到 YouTube 標誌與連結
 * 4. 影片不能播（錯誤）時回清單，並在這次開啟期間隱藏那支影片
 * 注意：依 YouTube 條款，不遮蔽、不移除廣告。
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const grid = $("grid");
  const message = $("message");
  const listView = $("list-view");
  const playerView = $("player-view");
  const shield = $("shield");
  const cover = $("cover");
  const coverThumb = $("cover-thumb");

  let videos = [];               // 已核准的影片
  const broken = new Set();      // 這次開啟期間播不出來的影片
  let player = null;             // YouTube 播放器物件
  let current = null;            // 正在播的影片
  let lastTile = null;           // 回清單時，把焦點放回這個縮圖
  let apiReady = false;
  let pendingVideo = null;       // API 還沒載完就被點的影片

  // ---------- 1. 讀取已核准清單 ----------

  async function loadList() {
    try {
      // 加上時間參數，避免瀏覽器拿到舊的快取
      const res = await fetch("approved.json?t=" + Date.now());
      if (!res.ok) throw new Error(res.status);
      const data = await res.json();
      videos = Array.isArray(data.videos) ? data.videos : [];
    } catch (e) {
      showMessage("影片清單讀取失敗。\n請家長確認 approved.json 是否存在。");
      return;
    }
    renderGrid();
  }

  function showMessage(text) {
    message.textContent = text;
    message.style.whiteSpace = "pre-line";
    message.hidden = false;
  }

  function renderGrid() {
    grid.textContent = "";
    const visible = videos.filter((v) => !broken.has(v.id));
    if (visible.length === 0) {
      showMessage("目前沒有可以看的影片。");
      return;
    }
    message.hidden = true;
    for (const v of visible) {
      const btn = document.createElement("button");
      btn.className = "tile";
      btn.setAttribute("role", "listitem");
      btn.dataset.id = v.id;
      btn.setAttribute("aria-label", v.title || "影片");

      const img = document.createElement("img");
      img.src = v.thumbnail;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";

      const title = document.createElement("span");
      title.className = "title";
      title.textContent = v.title || "";

      btn.append(img, title);
      btn.addEventListener("click", () => play(v, btn));
      grid.append(btn);
    }
    const first = grid.querySelector(".tile");
    // 只有在清單畫面時，才把遙控器焦點放到第一個縮圖
    if (first && playerView.hidden) first.focus();
  }

  // ---------- 2. 載入 YouTube IFrame API ----------

  function loadYouTubeApi() {
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.append(s);
  }

  // YouTube API 載完會自動呼叫這個全域函式
  window.onYouTubeIframeAPIReady = () => {
    apiReady = true;
    if (pendingVideo) {
      const v = pendingVideo;
      pendingVideo = null;
      createPlayer(v);
    }
  };

  // ---------- 3. 播放 ----------

  function play(video, tile) {
    current = video;
    lastTile = tile;
    listView.hidden = true;
    playerView.hidden = false;
    hideCover();
    coverThumb.src = video.thumbnail;

    // 讓遙控器的「返回」鍵（瀏覽器上一頁）回到清單，而不是離開網站
    history.pushState({ playing: video.id }, "");

    if (apiReady) createPlayer(video);
    else pendingVideo = video;

    $("home-btn").focus();
  }

  function createPlayer(video) {
    destroyPlayer();
    // YT.Player 會把 #player 換成 iframe，所以每次都放一個新的 div
    const box = $("player-box");
    box.textContent = "";
    const div = document.createElement("div");
    div.id = "player";
    box.append(div);

    player = new YT.Player("player", {
      host: "https://www.youtube-nocookie.com", // 隱私強化模式
      videoId: video.id,
      width: "100%",
      height: "100%",
      playerVars: {
        autoplay: 1,
        controls: 0,          // 不顯示 YouTube 控制列（改用我們自己的）
        disablekb: 1,         // 停用 YouTube 自己的鍵盤快捷鍵
        fs: 0,                // 不顯示全螢幕按鈕
        rel: 0,               // 相關影片只限同頻道（無法完全關閉，所以還有其他防護）
        modestbranding: 1,
        iv_load_policy: 3,    // 不顯示資訊卡
        playsinline: 1,
        cc_load_policy: 0,
        origin: location.origin,
      },
      events: {
        onReady: onReady,
        onStateChange: onStateChange,
        onError: onError,
      },
    });
  }

  function onReady(e) {
    e.target.playVideo();
    // 有些瀏覽器會擋自動播放：2 秒後還沒開始，就顯示「▶」讓人按
    setTimeout(() => {
      if (!player || player !== e.target) return;
      const s = player.getPlayerState();
      if (s !== YT.PlayerState.PLAYING && s !== YT.PlayerState.BUFFERING) {
        showCover();
      }
    }, 2000);
  }

  function onStateChange(e) {
    const S = YT.PlayerState;
    if (e.data === S.ENDED) {
      // 播完：立刻收掉播放器，不給 YouTube 顯示推薦的機會
      closePlayer();
    } else if (e.data === S.PAUSED) {
      showCover();
    } else if (e.data === S.PLAYING) {
      hideCover();
    }
  }

  function onError(e) {
    // 101、150：影片擁有者不允許內嵌；100：影片不存在或已設私人
    console.warn("影片無法播放", current && current.id, "錯誤碼", e.data);
    if (current) broken.add(current.id);
    closePlayer();
    renderGrid();
  }

  // ---------- 4. 暫停窗簾與按鈕 ----------

  function showCover() {
    cover.hidden = false;
    $("resume-btn").focus();
  }

  function hideCover() {
    cover.hidden = true;
    if (!playerView.hidden) $("home-btn").focus();
  }

  function togglePlay() {
    if (!player || typeof player.getPlayerState !== "function") return;
    const s = player.getPlayerState();
    if (s === YT.PlayerState.PLAYING || s === YT.PlayerState.BUFFERING) {
      player.pauseVideo();   // 會觸發 PAUSED → 顯示窗簾
    } else {
      player.playVideo();
    }
  }

  // 點透明玻璃 = 暫停
  shield.addEventListener("click", togglePlay);
  $("resume-btn").addEventListener("click", () => {
    hideCover();
    if (player) player.playVideo();
  });
  $("home-btn").addEventListener("click", () => closePlayer());
  $("cover-home-btn").addEventListener("click", () => closePlayer());

  // ---------- 5. 回到清單 ----------

  function destroyPlayer() {
    if (player && typeof player.destroy === "function") {
      try { player.destroy(); } catch (_) { /* 忽略 */ }
    }
    player = null;
    $("player-box").textContent = "";
  }

  function closePlayer(fromHistory = false) {
    destroyPlayer();
    pendingVideo = null;
    hideCover();
    playerView.hidden = true;
    listView.hidden = false;
    current = null;
    // 如果是按我們的按鈕回來，也把剛剛 push 的那一頁退掉，保持瀏覽紀錄乾淨
    if (!fromHistory && history.state && history.state.playing) {
      history.back();
    }
    const target =
      (lastTile && document.body.contains(lastTile) && lastTile) ||
      grid.querySelector(".tile");
    if (target) target.focus();
  }

  // 遙控器「返回」鍵 / 瀏覽器上一頁
  window.addEventListener("popstate", () => {
    if (!playerView.hidden) closePlayer(true);
  });

  // ---------- 6. 遙控器方向鍵 ----------

  document.addEventListener("keydown", (e) => {
    const key = e.key;

    // 播放中
    if (!playerView.hidden) {
      if (key === "Escape" || key === "Backspace" || key === "GoBack" || key === "BrowserBack") {
        e.preventDefault();
        closePlayer();
      } else if (cover.hidden && (key === "Enter" || key === " " ||
                 key === "MediaPlayPause" || key === "ArrowUp" || key === "ArrowDown")) {
        // 窗簾沒拉上時，按確定鍵 = 暫停
        e.preventDefault();
        togglePlay();
      } else if (!cover.hidden && (key === "ArrowLeft" || key === "ArrowRight")) {
        e.preventDefault();
        const a = $("resume-btn"), b = $("cover-home-btn");
        (document.activeElement === a ? b : a).focus();
      }
      return;
    }

    // 清單畫面：方向鍵在縮圖之間移動
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) return;
    const tiles = [...grid.querySelectorAll(".tile")];
    if (tiles.length === 0) return;
    e.preventDefault();
    let i = tiles.indexOf(document.activeElement);
    if (i < 0) { tiles[0].focus(); return; }

    // 算出一排有幾個（看有幾個縮圖跟第一個在同一高度）
    const top0 = tiles[0].offsetTop;
    let cols = tiles.findIndex((t) => t.offsetTop !== top0);
    if (cols <= 0) cols = tiles.length;

    if (key === "ArrowLeft") i -= 1;
    if (key === "ArrowRight") i += 1;
    if (key === "ArrowUp") i -= cols;
    if (key === "ArrowDown") i += cols;
    i = Math.max(0, Math.min(tiles.length - 1, i));
    tiles[i].focus();
    tiles[i].scrollIntoView({ block: "nearest", behavior: "smooth" });
  });

  // ---------- 開始 ----------
  loadYouTubeApi();
  loadList();
})();
