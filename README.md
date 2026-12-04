# 兒童影片白名單播放器

只播放「家長核准過的頻道影片」的兒童播放器。
孩子端沒有搜尋、沒有推薦、播完不會自動跳下一部。

> 目前是**第二階段（自動化＋審核）**：
> 每天自動抓新影片放進「待審核」，家長在審核頁逐支核准後，孩子才看得到。

---

## 資料夾結構

```
08_兒童播放器/
├─ data/
│  └─ whitelist.json      頻道白名單（家長維護）
├─ scripts/
│  └─ fetch_videos.py     抓新影片 → 放進 docs/pending.json
├─ docs/                  網站（GitHub Pages 從這裡發佈）
│  ├─ index.html          孩子播放頁
│  ├─ style.css
│  ├─ player.js
│  ├─ approved.json       已核准：孩子看得到
│  ├─ pending.json        待審核
│  ├─ rejected.json       已拒絕：只留紀錄，不會再出現
│  └─ admin/              家長審核頁
├─ .github/workflows/
│  └─ fetch.yml           每天台灣時間早上 6 點自動抓新影片
├─ .env                   API 金鑰（自己建立，不會被存進 git）
└─ .gitignore
```

## 使用方式

### 1. 編輯白名單

打開 `data/whitelist.json`，每個頻道一筆：

```json
{ "channel_id": "UC開頭的頻道 ID", "name": "自己看得懂的名稱" }
```

頻道 ID 的找法：在 YouTube 打開頻道 →「關於」→「分享頻道」→「複製頻道 ID」。

### 2. 抓影片

```
python scripts/fetch_videos.py
```

- **有 API 金鑰**（建議）：會用 YouTube Data API 抓影片，
  並排除「不能內嵌播放」的影片、Shorts、直播。
- **沒有 API 金鑰**：改用 YouTube 公開的 RSS 抓最新 15 支，
  能排除 Shorts；直播只能看標題猜（有 🔴、LIVE、livestream、直播 就跳過），
  標題沒寫這些字的直播擋不到；也無法事先檢查能不能內嵌
  （播放頁遇到不能播的影片會自動跳回清單）。

API 金鑰的放法：在專案資料夾新增一個叫 `.env` 的文字檔，內容只有一行：

```
YOUTUBE_API_KEY=你的金鑰
```

`.env` 已列在 `.gitignore`，不會被存進版本紀錄。

### 3. 在電腦上預覽播放頁

播放頁要透過「網址」開啟，不能直接雙擊 html 檔：

```
python -m http.server 8000 --directory docs
```

然後用瀏覽器打開 <http://localhost:8000>。

## 審核流程

1. GitHub Actions 每天早上 6 點自動抓新影片，放進「待審核」。
   也可以到 GitHub 專案的 Actions 分頁 →「每日抓取新影片」→ Run workflow 手動執行。
2. 家長用手機打開 `網站網址/admin/`。
3. 看縮圖（點縮圖可以預覽），按「✅ 核准」或「❌ 拒絕」。再按一次可以取消。
4. 按下方的「儲存」，結果會存回 GitHub，播放頁約 1～2 分鐘後更新。
5. 「已核准」分頁可以把不想要的影片「⛔ 下架」。

第一次使用審核頁要先設定 **GitHub 權杖**（右上角 ⚙️，頁面裡有申請步驟）：

- 權杖只給「這一個專案」的「Contents：Read and write」權限。
- 權杖只存在那台手機的瀏覽器裡，不會進到程式碼。
- 手機遺失時，到 GitHub → Settings → Developer settings → Personal access tokens 把它刪掉。

API 金鑰（選用）：到 GitHub 專案的 Settings → Secrets and variables → Actions，
新增名稱為 `YOUTUBE_API_KEY` 的 secret。沒設定就用 RSS 模式。

> 注意：公開專案如果 60 天都沒有任何更新，GitHub 會自動暫停排程，
> 到 Actions 分頁按「Enable workflow」就能恢復。

## 播放頁的防護設計

| 漏洞 | 處理方式 |
|---|---|
| 播完出現推薦影片 | 偵測到「播放結束」立刻移除播放器，回到清單 |
| 暫停時出現「更多影片」 | 暫停時用不透明的遮罩蓋住整個播放器 |
| 點 YouTube 標誌、標題、片尾卡片跳出去 | 播放器上方蓋一層透明的「點擊攔截層」，所有點擊都由我們處理 |
| 影片不能內嵌 | 播放器回報錯誤時自動回清單，並把那支影片從本次清單隱藏 |
| 廣告 | **不處理**（YouTube 條款不允許遮蔽或移除廣告） |

## 注意事項

- 不要把任何家人的姓名、年齡、住址寫進這個專案。
- API 金鑰、token 一律不要存進 git。
