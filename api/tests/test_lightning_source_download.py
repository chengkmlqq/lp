from __future__ import annotations

from urllib.parse import quote

from app.api.v1.lightning import _ascii_safe_download_filename, _stream_source_file_download


def test_ascii_safe_filename_pure_chinese_falls_back() -> None:
    assert _ascii_safe_download_filename("地闪密度源文件.csv", "lightning_distribution_123") == "lightning_distribution_123"


def test_ascii_safe_filename_mixed_keeps_ascii_only() -> None:
    assert _ascii_safe_download_filename("2025年地闪密度.csv", "fallback") == "2025.csv"


def test_ascii_safe_filename_without_non_ascii_unchanged() -> None:
    assert _ascii_safe_download_filename("report_2025.csv", "fallback") == "report_2025.csv"


def test_stream_source_file_download_headers_latin1_encodable_and_keep_chinese() -> None:
    filename = "地闪密度源文件.csv"
    response = _stream_source_file_download(b"content", filename, "lightning_distribution_123")
    disposition = response.headers["Content-Disposition"]

    # Starlette 响应头使用 latin-1 编码，必须能编码成功
    disposition.encode("latin-1")

    assert "filename=\"lightning_distribution_123\"" in disposition
    assert f"filename*=UTF-8''{quote(filename)}" in disposition
