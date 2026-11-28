import os
import subprocess
from datetime import datetime
from urllib.parse import quote

DOMAIN = "https://thepdfmechanic.com"
OUTPUT_FILE = "sitemap.xml"

# Jin files ya folders ko sitemap mein nahi daalna hai
IGNORE_FILES = {"404.html", "google", "yandex"}
IGNORE_DIRS = {".git", ".github", "node_modules", "assets", "css", "js", "images"}

def get_git_lastmod(filepath):
    """Git history se file ki exact last update date nikalta hai."""
    try:
        date_str = subprocess.check_output(
            ["git", "log", "-1", "--format=%cs", filepath],
            stderr=subprocess.DEVNULL
        ).decode("utf-8").strip()
        if date_str:
            return date_str
    except Exception:
        pass
    return datetime.utcnow().strftime("%Y-%m-%d")

def generate_sitemap():
    urls = []

    for root, dirs, files in os.walk("."):
        # Hidden aur asset folders skip karein
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS and not d.startswith(".")]

        for file in files:
            if not file.endswith(".html"):
                continue
            if any(ignored in file.lower() for ignored in IGNORE_FILES):
                continue

            filepath = os.path.join(root, file)
            rel_path = os.path.relpath(filepath, ".").replace("\\", "/")

            # Clean URL banayein (index.html ko root / mein badlein)
            if rel_path == "index.html":
                url_path = "/"
                priority = "1.0"
            elif rel_path.endswith("/index.html"):
                url_path = "/" + rel_path[:-10]
                priority = "0.8"
            else:
                url_path = "/" + quote(rel_path)
                priority = "0.8"

            lastmod = get_git_lastmod(filepath)
            urls.append((f"{DOMAIN}{url_path}", lastmod, priority))

    # URLs ko alphabetically sort karein (homepage sabse upar)
    urls.sort(key=lambda x: (x[0] != f"{DOMAIN}/", x[0]))

    # XML format mein likhein
    xml_lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    ]

    for loc, lastmod, priority in urls:
        xml_lines.append("  <url>")
        xml_lines.append(f"    <loc>{loc}</loc>")
        xml_lines.append(f"    <lastmod>{lastmod}</lastmod>")
        xml_lines.append(f"    <priority>{priority}</priority>")
        xml_lines.append("  </url>")

    xml_lines.append("</urlset>")

    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        f.write("\n".join(xml_lines) + "\n")

    print(f"Success! {len(urls)} URLs ke saath {OUTPUT_FILE} update ho gayi hai.")

if __name__ == "__main__":
    generate_sitemap()