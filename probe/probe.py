# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["httpx>=0.27", "opencc-python-reimplemented>=0.1.7", "faster-whisper>=1.1", "av<16"]
# ///
"""可行性測試：IG 連結 -> 逐字稿／輪播圖，並比較不同轉錄做法。

用法：uv run --env-file .env probe/probe.py links.txt --local
"""
import argparse
import functools
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
from opencc import OpenCC

APIFY = "https://api.apify.com/v2/acts/{}/run-sync-get-dataset-items"
SCRAPER = "apify~instagram-scraper"
ONE_KEY = "tubetext~instagram-reels-transcript"
SCRIBE = "https://api.elevenlabs.io/v1/speech-to-text"
MEDIA_HOSTS = ("cdninstagram.com", "fbcdn.net")
LABELS = {"scribe": "ElevenLabs Scribe", "local": "本機 Whisper"}
MAX_MEDIA_BYTES = 300 * 1024 * 1024
# 只轉字形，不改用詞，避免動到講者原本的說法
to_traditional = OpenCC("s2tw").convert


def parse_link(text):
    """回傳 (shortcode, 標準網址)；不是 IG 貼文連結就丟 ValueError。"""
    url = urlparse(text.strip())
    if url.scheme not in ("http", "https") or url.hostname not in ("instagram.com", "www.instagram.com"):
        raise ValueError("不是 Instagram 連結")
    match = re.match(r"^/(?:[\w.]+/)?(p|reel|reels)/([\w-]+)/?$", url.path)
    if not match:
        raise ValueError("不是單篇貼文或 Reels 連結")
    kind = "p" if match[1] == "p" else "reel"
    return match[2], f"https://www.instagram.com/{kind}/{match[2]}/"


def collect_media(post):
    """回傳 ([(影片網址, 聲音網址)], 圖片網址)，支援影片和圖片混合的輪播。"""
    videos, images = [], []
    for part in post.get("childPosts") or [post]:
        if part.get("videoUrl"):
            videos.append((part["videoUrl"], part.get("audioUrl")))
        elif part.get("displayUrl"):
            images.append(part["displayUrl"])
    return videos, images


def check(response):
    if response.is_error:
        # 只印服務回覆，不印含金鑰的 request
        raise RuntimeError(f"HTTP {response.status_code}: {response.text[:300]}")
    return response


def run_actor(client, actor, payload):
    response = client.post(
        APIFY.format(actor),
        headers={"Authorization": f"Bearer {os.environ['APIFY_TOKEN']}"},
        json=payload,
        timeout=310,
    )
    return check(response).json()


def download(client, url, path):
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if parsed.scheme != "https" or not any(host == h or host.endswith("." + h) for h in MEDIA_HOSTS):
        raise RuntimeError(f"非預期的媒體網域：{host}")
    size = 0
    with client.stream("GET", url, timeout=120) as response:
        if response.status_code != 200:
            raise RuntimeError(f"媒體下載失敗：HTTP {response.status_code}")
        with open(path, "wb") as file:
            for chunk in response.iter_bytes():
                size += len(chunk)
                if size > MAX_MEDIA_BYTES:
                    raise RuntimeError("影片超過大小上限")
                file.write(chunk)


def scribe(client, path):
    with open(path, "rb") as file:
        response = client.post(
            SCRIBE,
            headers={"xi-api-key": os.environ["ELEVENLABS_API_KEY"]},
            data={"model_id": "scribe_v3", "tag_audio_events": "false"},
            files={"file": ("media.mp4", file, "video/mp4")},
            timeout=600,
        )
    data = check(response).json()
    return data.get("text", ""), data.get("language_code")


@functools.cache
def load_whisper(name):
    from faster_whisper import WhisperModel
    return WhisperModel(name, device="cpu", compute_type="int8")


def whisper(name, path):
    # vad_filter 濾掉沒人說話的片段；不參考前文可避免同一句不斷重複
    segments, info = load_whisper(name).transcribe(
        str(path), vad_filter=True, condition_on_previous_text=False)
    return "".join(segment.text for segment in segments).strip(), info.language


def has_audio(path):
    import av
    with av.open(str(path)) as container:
        return bool(container.streams.audio)


def transcribe_video(client, result, number, urls, local_model):
    with tempfile.TemporaryDirectory() as folder:  # 轉完就刪除影片
        path = Path(folder) / "media.mp4"
        # 有些影片的聲音和畫面是分開的檔案，影片檔沒聲音時改抓聲音檔
        for kind, url in zip(("download", "audio_download"), urls):
            if not url or not attempt(result, f"{kind}{number}", lambda: download(client, url, path) or True):
                continue
            if attempt(result, f"{kind}{number}_check", lambda: has_audio(path)):
                break
        else:
            result["silent_videos"].append(number)
            return
        methods = {}
        if os.environ.get("ELEVENLABS_API_KEY"):
            methods["scribe"] = lambda: scribe(client, path)
        if local_model:
            methods["local"] = lambda: whisper(local_model, path)
        for name, method in methods.items():
            value = attempt(result, f"{name}{number}", method)
            if value:
                raw, language = value
                result["transcripts"].append({"method": name, "video": number, "language": language,
                                              "raw": raw, "text": to_traditional(raw)})


def attempt(result, name, action):
    """執行一步並記錄耗時；失敗只影響這一步。"""
    start = time.monotonic()
    try:
        value = action()
    except Exception as error:  # 測試時要看到所有失敗，不能中斷整批
        result["errors"][name] = f"{type(error).__name__}: {error}"
        value = None
    result["seconds"][name] = round(time.monotonic() - start, 1)
    return value


def process(client, link, out, local_model=None):
    shortcode, url = parse_link(link)
    result = {"url": url, "shortcode": shortcode, "errors": {}, "seconds": {}}
    items = attempt(result, "scrape", lambda: run_actor(
        client, SCRAPER, {"directUrls": [url], "resultsType": "posts", "resultsLimit": 1}))
    post = next((i for i in items or [] if i.get("shortCode") == shortcode), None)
    if post is None:
        if items is not None:
            result["errors"]["scrape"] = f"沒有取得貼文：{json.dumps(items, ensure_ascii=False)[:300]}"
        return result

    videos, images = collect_media(post)
    result.update(type=post.get("type"), owner=post.get("ownerUsername"),
                  caption=post.get("caption") or "", videos=len(videos), images=[], transcripts=[], silent_videos=[])

    for number, image in enumerate(images, 1):
        path = out / f"{shortcode}-{number:02}.jpg"
        if attempt(result, f"image{number}", lambda: download(client, image, path) or True):
            result["images"].append(path.name)

    for number, video in enumerate(videos, 1):
        transcribe_video(client, result, number, video, local_model)

    if videos and not post.get("childPosts"):
        rows = attempt(result, "one_key", lambda: run_actor(
            client, ONE_KEY, {"urls": [url], "maxReelsPerProfile": 1}))
        if rows:
            row = rows[0]
            text = row.get("transcript") or ""
            result["one_key"] = {"status": row.get("status"), "language": row.get("language"),
                                 "raw": text, "text": to_traditional(text)}
    return result


def report(results):
    lines = ["# 測試結果", "", f"取得貼文：{sum('type' in r for r in results)} / {len(results)}", ""]
    for r in results:
        lines += [f"## {r['shortcode']}（{r.get('type', '抓取失敗')}）", "", r["url"], ""]
        if r["errors"]:
            lines += [f"- 錯誤 `{k}`：{v}" for k, v in r["errors"].items()] + [""]
        lines += [f"耗時（秒）：{r['seconds']}", ""]
        if r.get("caption"):
            lines += ["### 貼文文案", "", r["caption"], ""]
        for number in r.get("silent_videos", []):
            lines += [f"影片 {number} 沒有取得聲音，無法轉錄。", ""]
        for item in r.get("transcripts", []):
            lines += [f"### {LABELS[item['method']]}，影片 {item['video']}（{item['language']}）", "",
                      item["text"] or "（無語音）", ""]
        if "one_key" in r:
            lines += [f"### 只用 Apify（{r['one_key']['status']}）", "", r["one_key"]["text"] or "（無文字）", ""]
        lines += [f"![{name}]({name})" for name in r.get("images", [])] + [""]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("links", type=Path, help="每行一個 IG 連結")
    parser.add_argument("--out", type=Path, default=Path("out"))
    parser.add_argument("--limit", type=int, default=20, help="最多處理幾支，避免意外花費")
    parser.add_argument("--local", nargs="?", const="large-v3-turbo", metavar="MODEL",
                        help="加上本機 Whisper 轉錄")
    args = parser.parse_args()

    if not os.environ.get("APIFY_TOKEN"):
        sys.exit("缺少 APIFY_TOKEN，請填在 .env")

    links = {}
    for line in args.links.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        try:
            links.setdefault(parse_link(line)[0], line)
        except ValueError as error:
            print(f"略過 {line}：{error}", file=sys.stderr)
    if not links:
        sys.exit("沒有可處理的連結")

    args.out.mkdir(parents=True, exist_ok=True)
    saved = args.out / "results.json"
    # 已成功抓取的不重跑，避免重複扣額度
    results = [r for r in json.loads(saved.read_text(encoding="utf-8")) if "type" in r] if saved.exists() else []
    done = {r["shortcode"] for r in results}
    todo = [link for code, link in links.items() if code not in done][:args.limit]
    with httpx.Client(follow_redirects=False) as client:
        for number, link in enumerate(todo, 1):
            print(f"[{number}/{len(todo)}] {link}")
            results.append(process(client, link, args.out, args.local))
            # 每支都存檔，中途失敗也不會白花錢
            saved.write_text(
                json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
            (args.out / "report.md").write_text(report(results), encoding="utf-8")
    print(f"完成：{args.out / 'report.md'}")


if __name__ == "__main__":
    main()
