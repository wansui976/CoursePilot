import re
from pathlib import Path


root = Path(__file__).resolve().parent
html = (root / "index.html").read_text(encoding="utf-8")
studio = (root / "screenshot-studio.html").read_text(encoding="utf-8")
generator = (root / "generate_mock_screenshots.py").read_text(encoding="utf-8")

required_text = [
    "课程视频",
    "Bilibili",
    "llama.cpp",
    "OCR",
    "间隔复习",
    "AI 助手",
    "知识点",
    "Token",
    "data-animate",
    "data-parallax",
    "IntersectionObserver",
    "prefers-reduced-motion",
    "is-visible",
    "nav-scrolled",
    "screenshots/workbench-overview.webp",
    "screenshots/slides.webp",
    "screenshots/assistant.webp",
    "og-image.png",
    "releases/latest",
    "gsap@3.13",
    "ScrollTrigger.min.js",
    "DOMContentLoaded",
    "class=\"aurora\"",
    "auroraDrift",
    "coursepilot-intro-played",
    "playHeroIntro",
    "hero-word",
    "scroll-progress",
    "ScrollTrigger.create",
    "费曼复述",
    "拍题找讲解",
    "data-showcase",
    "screenshots/slide-ink.webp",
    "screenshots/code-run.webp",
    "screenshots/syllabus.webp",
    "screenshots/teach-classmate.webp",
    "screenshots/quiz-answered.webp",
    "screenshots/quiz-new-set.webp",
    "screenshots/course-folders.webp",
    "screenshots/gpu-asr.webp",
    "screenshots/local-asr.webp",
    "screenshots/multi-device-sync.webp",
    "screenshots/drive-import.webp",
    "screenshots/review-book.webp",
    "screenshots/review-cards.webp",
    "screenshots/collection-book.webp",
    "screenshots/desk.webp",
    "screenshots/notes-tabs.webp",
    "cloud.umami.is/script.js",
    "e9278e49-7d78-40fe-b60c-aea2e5b8b8bf",
    "data-umami-event=\"download\"",
    "api.github.com/repos/wansui976/CoursePilot/releases/latest",
    "class=\"lightbox\"",
    "favicon.png",
    "rel=\"canonical\"",
    "application/ld+json",
    "FAQPage",
    "id=\"faq\"",
    "data-mobile-dock",
    "download-cta",
    "google-site-verification",
]

missing = [text for text in required_text if text not in html]
if missing:
    raise SystemExit(f"Missing required page copy/assets: {missing}")

if html.count("var(--primary)") < 8:
    raise SystemExit("Expected page to use the single Action Blue design token throughout")

if html.count("data-animate") < 12:
    raise SystemExit("Expected restrained scroll reveal hooks across product page sections")

for platform in ["mac-arm", "mac-intel", "windows", "android", "ios"]:
    if f'data-platform="{platform}"' not in html:
        raise SystemExit(f"Missing download card for {platform}")

for seo_file, expected in [
    ("robots.txt", "Sitemap: https://wansui976.github.io/CoursePilot/sitemap.xml"),
    ("sitemap.xml", "<loc>https://wansui976.github.io/CoursePilot/</loc>"),
]:
    path = root / seo_file
    if not path.exists() or expected not in path.read_text(encoding="utf-8"):
        raise SystemExit(f"Missing or invalid SEO file: {seo_file}")

indexnow_key = "2464202f8a454733b1fbd2540d7a5986"
key_file = root / f"{indexnow_key}.txt"
if not key_file.exists() or key_file.read_text(encoding="utf-8").strip() != indexnow_key:
    raise SystemExit("Missing or invalid IndexNow key file")

if 'href="#"' in html:
    raise SystemExit("Found placeholder links (href=\"#\")")

if html.count("data-parallax") < 2:
    raise SystemExit("Expected subtle parallax hooks on primary product shots")

if "matchMedia(\"(prefers-reduced-motion: reduce)\")" not in html:
    raise SystemExit("Expected JavaScript to respect reduced motion preferences")

studio_required_text = [
    "真实 UI 截图工作室",
    "深度学习入门：梯度下降与反向传播",
    "损失函数的梯度指出当前点上升最快方向",
    "课件 18 / 32",
    "本节可复习材料",
    "回答按句标注出处",
    "导出 Markdown",
]

studio_missing = [text for text in studio_required_text if text not in studio]
if studio_missing:
    raise SystemExit(f"Missing screenshot studio mock data: {studio_missing}")

generator_required_text = [
    "generated promo images from real CoursePilot screenshots",
    "screenshots",
    "workbench-overview.webp",
    "promo-hero.png",
    "promo-workbench.png",
    "og-image.png",
]

generator_missing = [text for text in generator_required_text if text not in generator]
if generator_missing:
    raise SystemExit(f"Missing screenshot generator content: {generator_missing}")

for source in sorted(set(re.findall(r"\./screenshots/([\w-]+\.webp)", html))):
    path = root / "screenshots" / source
    if not path.exists() or path.stat().st_size < 10_000:
        raise SystemExit(f"Missing or tiny screenshot: {source}")
    data = path.read_bytes()
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise SystemExit(f"Screenshot is not a WebP file: {source}")

for asset in ["promo-hero.png", "promo-workbench.png", "og-image.png"]:
    path = root / asset
    if not path.exists() or path.stat().st_size < 10_000:
        raise SystemExit(f"Missing or tiny generated asset: {asset}")
    if path.read_bytes()[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit(f"Generated asset is not a PNG file: {asset}")

print("site checks passed")
