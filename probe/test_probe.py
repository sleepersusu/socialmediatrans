# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["httpx>=0.27", "opencc-python-reimplemented>=0.1.7", "faster-whisper>=1.1", "av<16"]
# ///
"""離線測試，不會呼叫付費服務。用法：uv run probe/test_probe.py"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

import probe

CDN = "https://scontent.cdninstagram.com"


def fake_client(post):
    def handler(request):
        url = str(request.url)
        if probe.SCRAPER in url:
            return httpx.Response(200, json=[post])
        if probe.ONE_KEY in url:
            return httpx.Response(200, json=[{"status": "ok", "language": "zh", "transcript": "内容策略"}])
        if url.startswith(CDN):
            return httpx.Response(200, content=b"media")
        if url == probe.SCRIBE:
            assert b"scribe_v3" in request.read()
            return httpx.Response(200, json={"text": "这个 hook 很重要", "language_code": "zho"})
        raise AssertionError(url)
    return httpx.Client(transport=httpx.MockTransport(handler))


class ProbeTest(unittest.TestCase):
    def setUp(self):
        os.environ.update(APIFY_TOKEN="test", ELEVENLABS_API_KEY="test")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.out = Path(folder.name)
        patcher = mock.patch.object(probe, "has_audio", return_value=True)
        self.has_audio = patcher.start()
        self.addCleanup(patcher.stop)

    def test_parse_link(self):
        self.assertEqual(probe.parse_link("https://www.instagram.com/reels/Ab-1_/?igsh=x"),
                         ("Ab-1_", "https://www.instagram.com/reel/Ab-1_/"))
        self.assertEqual(probe.parse_link("https://instagram.com/some.user/p/Xyz/")[0], "Xyz")
        for bad in ("https://instagram.com.evil.test/p/a/", "https://www.instagram.com/natgeo/", "hello"):
            with self.assertRaises(ValueError):
                probe.parse_link(bad)

    def test_reel_runs_both_methods_in_traditional(self):
        post = {"shortCode": "A", "type": "Video", "videoUrl": CDN + "/v.mp4", "displayUrl": CDN + "/c.jpg"}
        result = probe.process(fake_client(post), "https://www.instagram.com/reel/A/", self.out)
        self.assertEqual(result["errors"], {})
        self.assertEqual(result["transcripts"][0]["text"], "這個 hook 很重要")
        self.assertEqual(result["one_key"]["text"], "內容策略")
        self.assertEqual(result["images"], [])
        self.assertIn("這個 hook 很重要", probe.report([result]))

    def test_silent_video_is_not_transcribed(self):
        self.has_audio.return_value = False
        post = {"shortCode": "S", "type": "Video", "videoUrl": CDN + "/v.mp4"}
        result = probe.process(fake_client(post), "https://www.instagram.com/p/S/", self.out)
        self.assertEqual((result["silent_videos"], result["transcripts"], result["errors"]), ([1], [], {}))
        self.assertIn("沒有取得聲音", probe.report([result]))

    def test_separate_audio_file_is_used(self):
        self.has_audio.side_effect = [False, True]
        post = {"shortCode": "T", "type": "Video", "videoUrl": CDN + "/v.mp4", "audioUrl": CDN + "/a.mp4"}
        result = probe.process(fake_client(post), "https://www.instagram.com/p/T/", self.out)
        self.assertEqual((len(result["transcripts"]), result["silent_videos"]), (1, []))

    def test_mixed_carousel(self):
        post = {"shortCode": "B", "type": "Sidecar", "childPosts": [
            {"displayUrl": CDN + "/1.jpg"}, {"videoUrl": CDN + "/2.mp4", "displayUrl": CDN + "/2.jpg"}]}
        result = probe.process(fake_client(post), "https://www.instagram.com/p/B/", self.out)
        self.assertEqual(result["images"], ["B-01.jpg"])
        self.assertEqual(len(result["transcripts"]), 1)
        self.assertNotIn("one_key", result)

    def test_missing_post_and_bad_media_host_are_reported(self):
        missing = probe.process(fake_client({"error": "not_found"}), "https://www.instagram.com/p/C/", self.out)
        self.assertIn("scrape", missing["errors"])
        self.assertIn("抓取失敗", probe.report([missing]))
        post = {"shortCode": "D", "type": "Image", "displayUrl": "https://evil.test/x.jpg"}
        bad = probe.process(fake_client(post), "https://www.instagram.com/p/D/", self.out)
        self.assertIn("image1", bad["errors"])


if __name__ == "__main__":
    unittest.main()
