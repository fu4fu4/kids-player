"""抓取白名單頻道的新影片，放進 docs/pending.json（待審核）。

第二階段流程：
- 新影片 → pending.json（待審核）
- 家長在審核頁按「核准」→ approved.json；按「拒絕」→ rejected.json
- 三份清單裡已經有的影片不會重複加入；拒絕過的不會再出現

兩種模式：
- API 模式：有 YOUTUBE_API_KEY 時使用。可以排除不能內嵌、Shorts、直播。
- RSS 模式：沒有金鑰時使用。只能抓每個頻道最新 15 支，只能排除 Shorts。

只使用 Python 標準函式庫，不需要安裝任何套件。
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

# 專案根目錄（這個檔案在 scripts/ 底下，所以往上一層）
ROOT = Path(__file__).resolve().parent.parent
WHITELIST_PATH = ROOT / "data" / "whitelist.json"
APPROVED_PATH = ROOT / "docs" / "approved.json"   # 已核准：孩子看得到
PENDING_PATH = ROOT / "docs" / "pending.json"     # 待審核
REJECTED_PATH = ROOT / "docs" / "rejected.json"   # 已拒絕：只留紀錄，避免再出現
ENV_PATH = ROOT / ".env"

API_BASE = "https://www.googleapis.com/youtube/v3/"
RSS_URL = "https://www.youtube.com/feeds/videos.xml?channel_id={}"

# 片長小於等於這個秒數，直接當成 Shorts 排除
SHORTS_MAX_SECONDS = 60
# 片長在這個秒數以內的，再實際檢查一次是不是 Shorts（Shorts 最長可到 3 分鐘）
SHORTS_CHECK_SECONDS = 180

# RSS 模式分不出直播，只能看標題猜：
# 有 🔴、全大寫的 LIVE、livestream / live stream、直播 這些字就當成直播。
# 這只是猜測，標題沒寫這些字的直播還是擋不到（有 API 金鑰才擋得準）。
# LIVE 只認全大寫（避免誤擋 "Alive"、"live action" 這類字）
LIVE_TITLE_PATTERN = re.compile(r"🔴|\bLIVE\b|直播")
# livestream / live stream 不分大小寫
LIVESTREAM_PATTERN = re.compile(r"live\s?stream", re.IGNORECASE)


def looks_live(title: str) -> bool:
    """用標題猜這支影片是不是直播。"""
    title = title or ""
    return bool(LIVE_TITLE_PATTERN.search(title) or LIVESTREAM_PATTERN.search(title))


# ---------- 小工具 ----------

def load_api_key() -> str | None:
    """先找環境變數，再找專案根目錄的 .env 檔。找不到就回傳 None。"""
    key = os.environ.get("YOUTUBE_API_KEY")
    if key:
        return key.strip()
    if ENV_PATH.exists():
        # utf-8-sig：檔案開頭有沒有 BOM 記號都能正確讀取
        for line in ENV_PATH.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if line.startswith("YOUTUBE_API_KEY="):
                value = line.split("=", 1)[1].strip().strip('"').strip("'")
                if value and value != "請填入你的金鑰":
                    return value
    return None


def http_get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "kids-whitelist-player/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


def api_get(endpoint: str, params: dict, api_key: str) -> dict:
    """呼叫 YouTube Data API。金鑰只放在網址參數裡，不會印到畫面上。"""
    query = urllib.parse.urlencode({**params, "key": api_key})
    try:
        return json.loads(http_get(API_BASE + endpoint + "?" + query))
    except urllib.error.HTTPError as e:
        # 只印出狀態碼與錯誤原因，避免把含金鑰的網址印出來
        detail = e.read().decode("utf-8", "replace")[:300]
        raise SystemExit(f"YouTube API 錯誤（{endpoint}）：HTTP {e.code}\n{detail}")


def parse_iso_duration(text: str) -> int:
    """把 YouTube 的片長格式（例如 PT1H2M3S）轉成秒數。"""
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", text or "")
    if not m:
        return 0
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + s


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # 不跟著轉址，讓我們看到原始的回應碼


def is_short(video_id: str) -> bool:
    """打開 youtube.com/shorts/影片ID：
    是 Shorts 會直接回 200；一般影片會被轉址到 /watch。"""
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(
        f"https://www.youtube.com/shorts/{video_id}",
        method="HEAD",
        headers={"User-Agent": "kids-whitelist-player/1.0"},
    )
    try:
        with opener.open(req, timeout=10) as resp:
            return resp.status == 200
    except urllib.error.HTTPError:
        return False  # 3xx 轉址會以 HTTPError 形式出現 → 不是 Shorts
    except urllib.error.URLError:
        return False  # 網路問題時寧可保留，播放頁還有第二道防線


def thumbnail_url(video_id: str) -> str:
    # hqdefault 一定存在；網頁上會用 CSS 裁成 16:9
    return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"


# ---------- API 模式 ----------

def fetch_channel_api(channel: dict, limit: int, api_key: str) -> list[dict]:
    # 1. 取得頻道的「所有上傳影片」播放清單 ID
    data = api_get("channels", {"part": "contentDetails", "id": channel["channel_id"]}, api_key)
    items = data.get("items", [])
    if not items:
        print(f"  ⚠ 找不到頻道：{channel['name']}（{channel['channel_id']}）")
        return []
    uploads = items[0]["contentDetails"]["relatedPlaylists"]["uploads"]

    # 2. 抓最新的影片 ID（每次最多 50 支，每次花 1 點額度）
    data = api_get(
        "playlistItems",
        {"part": "contentDetails", "playlistId": uploads, "maxResults": min(limit * 2, 50)},
        api_key,
    )
    ids = [it["contentDetails"]["videoId"] for it in data.get("items", [])]
    if not ids:
        return []

    # 3. 一次查這些影片的詳細資料，用來過濾
    data = api_get(
        "videos",
        {"part": "snippet,contentDetails,status", "id": ",".join(ids)},
        api_key,
    )
    videos = []
    for v in data.get("items", []):
        vid = v["id"]
        sn, cd, st = v["snippet"], v["contentDetails"], v["status"]
        if not st.get("embeddable", False):
            continue  # 不能內嵌 → 播放器放不出來
        if st.get("privacyStatus") != "public":
            continue
        if sn.get("liveBroadcastContent", "none") != "none":
            continue  # 直播或預告中的直播
        seconds = parse_iso_duration(cd.get("duration", ""))
        if seconds <= SHORTS_MAX_SECONDS:
            continue
        if seconds <= SHORTS_CHECK_SECONDS and is_short(vid):
            continue
        videos.append({
            "id": vid,
            "title": sn.get("title", ""),
            "channel": channel["name"],
            "channel_id": channel["channel_id"],
            "published": sn.get("publishedAt", ""),
            "duration": seconds,
            "thumbnail": thumbnail_url(vid),
        })
        if len(videos) >= limit:
            break
    return videos


# ---------- RSS 模式 ----------

NS = {
    "atom": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
}


def fetch_channel_rss(channel: dict, limit: int) -> list[dict]:
    try:
        root = ET.fromstring(http_get(RSS_URL.format(channel["channel_id"])))
    except (urllib.error.URLError, ET.ParseError) as e:
        print(f"  ⚠ 讀取 RSS 失敗：{channel['name']}（{e}）")
        return []
    videos = []
    for entry in root.findall("atom:entry", NS):
        vid = entry.findtext("yt:videoId", default="", namespaces=NS)
        link = entry.find("atom:link", NS)
        href = link.get("href", "") if link is not None else ""
        if not vid or "/shorts/" in href:
            continue  # RSS 裡 Shorts 的連結會是 /shorts/ 開頭
        title = entry.findtext("atom:title", default="", namespaces=NS)
        if looks_live(title):
            continue  # 標題看起來是直播
        videos.append({
            "id": vid,
            "title": title,
            "channel": channel["name"],
            "channel_id": channel["channel_id"],
            "published": entry.findtext("atom:published", default="", namespaces=NS),
            "duration": None,
            "thumbnail": thumbnail_url(vid),
        })
        if len(videos) >= limit:
            break
    return videos


# ---------- 主程式 ----------

def main() -> int:
    whitelist = json.loads(WHITELIST_PATH.read_text(encoding="utf-8"))
    channels = whitelist.get("channels", [])
    limit = int(whitelist.get("max_videos_per_channel", 20))
    allowed_ids = {c["channel_id"] for c in channels}

    api_key = load_api_key()
    mode = "API" if api_key else "RSS"
    print(f"模式：{mode}（{'已找到金鑰' if api_key else '沒有金鑰，改用 RSS'}）")

    fetched: list[dict] = []
    for ch in channels:
        print(f"- 抓取：{ch['name']}")
        vids = fetch_channel_api(ch, limit, api_key) if api_key else fetch_channel_rss(ch, limit)
        print(f"  取得 {len(vids)} 支")
        fetched.extend(vids)

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    approved = load_list(APPROVED_PATH)
    pending = load_list(PENDING_PATH)
    rejected = load_list(REJECTED_PATH)

    # 第一階段「自動核准」的影片沒有 approved_at（家長沒審過）→ 移回待審核
    unreviewed = [v for v in approved if not v.get("approved_at")]
    if unreviewed:
        print(f"- 把 {len(unreviewed)} 支沒審核過的影片移回待審核")
    approved = [v for v in approved if v.get("approved_at")]
    pending = unreviewed + pending

    # 已經不在白名單的頻道：從「已核准」和「待審核」移除
    # （「已拒絕」保留，萬一之後把頻道加回來，拒絕過的也不會再出現）
    approved = [v for v in approved if v.get("channel_id") in allowed_ids]
    pending = [v for v in pending if v.get("channel_id") in allowed_ids]

    # 新影片：三份清單裡都沒有的才加進待審核
    known = {v["id"] for v in approved + pending + rejected}
    new = []
    for v in fetched:
        if v["id"] not in known:
            new.append({**v, "fetched_at": now})
            known.add(v["id"])
    pending = new + pending
    print(f"- 新加入待審核：{len(new)} 支")

    # RSS 模式：待審核裡標題像直播的拿掉（已核准的是家長親自按的，不動）
    if mode == "RSS":
        live = [v for v in pending if looks_live(v.get("title", ""))]
        if live:
            print(f"- 從待審核移除 {len(live)} 支疑似直播的影片")
            pending = [v for v in pending if not looks_live(v.get("title", ""))]

    # 待審核去除重複，新的排前面
    pending = sorted(dedupe(pending), key=lambda v: v.get("published", ""), reverse=True)

    for path, videos in ((APPROVED_PATH, approved), (PENDING_PATH, pending), (REJECTED_PATH, rejected)):
        changed = save_list(path, videos, now)
        mark = "已更新" if changed else "沒有變化"
        print(f"  {path.relative_to(ROOT)}：{len(videos)} 支（{mark}）")
    return 0


# ---------- 讀寫三份清單 ----------

def load_list(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf-8")).get("videos", [])


def dedupe(videos: list[dict]) -> list[dict]:
    seen, out = set(), []
    for v in videos:
        if v["id"] not in seen:
            seen.add(v["id"])
            out.append(v)
    return out


def save_list(path: Path, videos: list[dict], now: str) -> bool:
    """影片內容有變才寫檔，回傳有沒有寫。
    避免每天都產生一筆沒有意義的版本紀錄。"""
    if path.exists() and load_list(path) == videos:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"updated": now, "videos": videos}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return True


if __name__ == "__main__":
    sys.exit(main())
