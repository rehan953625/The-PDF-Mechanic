# site-tools

Small Python scripts for the static site. Usage: `python3 script.py SITE_DIR` (see each script header). Python 3 only, no extra packages.

| Script | What it does |
|---|---|
| `site_audit.py` | Finds orphan pages, weak internal linking, broken links, duplicate titles/descriptions/H1, thin pages, noindex tags and pages missing from sitemap.xml. Writes `site_audit_report.md`. |
| `apply_footer.py` | Puts the shared footer link catalogue on every page. Dry run by default; add `--write` to save. |
| `add_related_links.py` | Adds a "Related tools and guides" block with six links to pages that do not have one. Dry run by default; `--write` saves. |
| `make_sitemap.py` | Builds `sitemap.xml`, `robots.txt` and `llms.txt` from the canonical URLs. `--write` saves. |
| `site-links.css` | Styles for the footer grid and related-links block. Link it from every page. |

Suggested order: `site_audit.py`, fix what it lists, `apply_footer.py --write`, `add_related_links.py --write`, `make_sitemap.py --write`, then submit sitemap.xml in Google Search Console and request indexing for the pages that were missing.
