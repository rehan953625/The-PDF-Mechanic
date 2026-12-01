import os
import re
import json
from pathlib import Path
from urllib.parse import urlparse, unquote

# Folders to ignore while scanning
IGNORE_DIRS = {'.git', '.github', 'node_modules', '__pycache__', '.vscode', '.idea', 'venv', 'env'}

# File extensions to analyze for outgoing links
TEXT_EXTS = {'.html', '.htm', '.css', '.js', '.php', '.json', '.xml', '.md', '.txt'}

def get_file_category(ext):
    ext = ext.lower()
    if ext in {'.html', '.htm', '.php'}:
        return 'page'
    elif ext == '.css':
        return 'style'
    elif ext == '.js':
        return 'script'
    elif ext in {'.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.ico', '.avif'}:
        return 'image'
    elif ext in {'.woff', '.woff2', '.ttf', '.eot', '.otf'}:
        return 'font'
    else:
        return 'other'

def extract_links(content, ext):
    links = set()
    # Match href="...", src="...", action="...", data-src="...", url(...)
    patterns = [
        r'(?:href|src|action|data-src|poster)\s*=\s*["\']([^"\'#\?]+)',
        r'url\(\s*["\']?([^"\'\)#\?]+)["\']?\s*\)',
    ]
    if ext == '.js':
        # Also catch fetch('/path'), window.location = '...', import '...'
        patterns.append(r'(?:fetch|location\.href|location\.replace|import)\s*\(?\s*["\']([^"\'#\?]+\.[a-zA-Z0-9]{2,5})["\']')

    for pat in patterns:
        for match in re.findall(pat, content, re.IGNORECASE):
            link = unquote(match.strip())
            if link and not link.startswith(('http://', 'https://', '//', 'mailto:', 'tel:', 'javascript:', 'data:', 'blob:')):
                links.add(link)
    return links

def resolve_target(source_rel_path, raw_link, all_files_set):
    # Clean query/hash if any slipped through
    raw_link = raw_link.split('#')[0].split('?')[0].strip()
    if not raw_link:
        return None

    source_dir = os.path.dirname(source_rel_path)

    if raw_link.startswith('/'):
        # Root-relative path
        candidate = raw_link.lstrip('/')
    else:
        # Document-relative path
        candidate = os.path.normpath(os.path.join(source_dir, raw_link)).replace('\\', '/')

    if candidate.startswith('../'):
        return None

    # Exact match
    if candidate in all_files_set:
        return candidate

    # Clean URLs (e.g. /about -> about.html or about/index.html)
    if candidate == '' or candidate == '.':
        if 'index.html' in all_files_set:
            return 'index.html'
    if candidate + '.html' in all_files_set:
        return candidate + '.html'
    if candidate.rstrip('/') + '/index.html' in all_files_set:
        return candidate.rstrip('/') + '/index.html'

    return f"BROKEN::{raw_link}"

def scan_website(root_dir):
    root_path = Path(root_dir).resolve()
    files_info = {}
    all_files_set = set()

    # 1. Collect all files
    for dirpath, dirnames, filenames in os.walk(root_path):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS]
        for fname in filenames:
            if fname in {'site_mapper.py', 'website_map.html'}:
                continue
            full_path = Path(dirpath) / fname
            rel_path = full_path.relative_to(root_path).as_posix()
            ext = full_path.suffix.lower()
            size_kb = round(full_path.stat().st_size / 1024, 2)

            all_files_set.add(rel_path)
            files_info[rel_path] = {
                'path': rel_path,
                'name': fname,
                'folder': os.path.dirname(rel_path) or 'root',
                'ext': ext or 'no-ext',
                'category': get_file_category(ext),
                'size_kb': size_kb,
                'links_to': [],
                'linked_from': [],
                'broken_links': []
            }

    # 2. Extract connections
    for rel_path, info in files_info.items():
        if info['ext'] in TEXT_EXTS:
            full_path = root_path / rel_path
            try:
                content = full_path.read_text(encoding='utf-8', errors='ignore')
                raw_links = extract_links(content, info['ext'])
                for rl in raw_links:
                    target = resolve_target(rel_path, rl, all_files_set)
                    if not target or target == rel_path:
                        continue
                    if target.startswith('BROKEN::'):
                        broken_raw = target.replace('BROKEN::', '', 1)
                        if broken_raw not in info['broken_links']:
                            info['broken_links'].append(broken_raw)
                    else:
                        if target not in info['links_to']:
                            info['links_to'].append(target)
                        if rel_path not in files_info[target]['linked_from']:
                            files_info[target]['linked_from'].append(rel_path)
            except Exception as e:
                print(f"Warning: Could not read {rel_path}: {e}")

    return files_info

def generate_html_report(files_info, root_name, output_file='website_map.html'):
    nodes = []
    edges = []
    folder_tree = {}

    total_files = len(files_info)
    total_size = round(sum(f['size_kb'] for f in files_info.values()), 2)
    orphans = []
    broken_count = 0

    for rel_path, info in sorted(files_info.items()):
        broken_count += len(info['broken_links'])
        is_root_index = rel_path in {'index.html', 'index.php', 'robots.txt', 'sitemap.xml', 'CNAME', 'favicon.ico'}
        is_orphan = (len(info['linked_from']) == 0) and (not is_root_index)
        if is_orphan:
            orphans.append(rel_path)

        nodes.append({
            'id': rel_path,
            'label': info['name'],
            'folder': info['folder'],
            'category': info['category'],
            'size_kb': info['size_kb'],
            'in_count': len(info['linked_from']),
            'out_count': len(info['links_to']),
            'broken_count': len(info['broken_links']),
            'is_orphan': is_orphan,
            'links_to': sorted(info['links_to']),
            'linked_from': sorted(info['linked_from']),
            'broken_links': sorted(info['broken_links'])
        })

        for target in info['links_to']:
            edges.append({'from': rel_path, 'to': target})

        folder_tree.setdefault(info['folder'], []).append(rel_path)

    data_payload = json.dumps({
        'root': root_name,
        'stats': {
            'total_files': total_files,
            'total_size_kb': total_size,
            'total_connections': len(edges),
            'orphan_files': len(orphans),
            'broken_links': broken_count
        },
        'nodes': nodes,
        'edges': edges
    })

    html_template = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Website Architecture & File Map — {root_name}</title>
<style>
  :root {{
    --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #f1f5f9; --muted: #94a3b8;
    --page: #38bdf8; --style: #a78bfa; --script: #facc15; --image: #4ade80; --other: #94a3b8; --danger: #f87171;
  }}
  * {{ box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }}
  body {{ background: var(--bg); color: var(--text); height: 100vh; display: flex; flex-direction: column; overflow: hidden; }}
  header {{ background: var(--panel); border-bottom: 1px solid var(--border); padding: 12px 20px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; }}
  .title h1 {{ font-size: 16px; font-weight: 700; }}
  .title span {{ font-size: 12px; color: var(--muted); }}
  .stats {{ display: flex; gap: 14px; flex-wrap: wrap; }}
  .stat-box {{ background: var(--bg); border: 1px solid var(--border); padding: 6px 12px; border-radius: 8px; font-size: 12px; }}
  .stat-box b {{ font-size: 14px; display: block; color: var(--page); }}
  .stat-box.warn b {{ color: var(--danger); }}
  .controls {{ display: flex; gap: 8px; align-items: center; }}
  input, select {{ background: var(--bg); border: 1px solid var(--border); color: var(--text); padding: 6px 10px; border-radius: 6px; font-size: 13px; }}
  .main {{ display: grid; grid-template-columns: 310px 1fr 340px; flex: 1; overflow: hidden; }}
  .sidebar, .inspector {{ background: var(--panel); overflow-y: auto; padding: 14px; }}
  .sidebar {{ border-right: 1px solid var(--border); }}
  .inspector {{ border-left: 1px solid var(--border); }}
  .folder-group {{ margin-bottom: 14px; }}
  .folder-title {{ font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-bottom: 6px; font-weight: 700; }}
  .file-item {{ padding: 6px 8px; border-radius: 6px; cursor: pointer; font-size: 13px; display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 2px; }}
  .file-item:hover, .file-item.active {{ background: #334155; }}
  .dot {{ width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }}
  .badge {{ font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--bg); color: var(--muted); }}
  .badge.orphan {{ color: #fbbf24; border: 1px solid #fbbf2444; }}
  .badge.broken {{ color: var(--danger); border: 1px solid #f8717144; }}
  .canvas-wrap {{ position: relative; overflow: hidden; background: radial-gradient(#1e293b 1px, transparent 1px); background-size: 20px 20px; }}
  canvas {{ width: 100%; height: 100%; display: block; cursor: grab; }}
  canvas:active {{ cursor: grabbing; }}
  .legend {{ position: absolute; bottom: 12px; left: 12px; background: #1e293bdd; border: 1px solid var(--border); padding: 8px 12px; border-radius: 8px; font-size: 11px; display: flex; gap: 12px; }}
  .legend span {{ display: flex; align-items: center; gap: 5px; }}
  .inspector h2 {{ font-size: 15px; word-break: break-all; margin-bottom: 4px; }}
  .meta {{ font-size: 12px; color: var(--muted); margin-bottom: 14px; }}
  .section-h {{ font-size: 12px; font-weight: 700; color: var(--muted); margin: 14px 0 6px; text-transform: uppercase; }}
  .link-list {{ list-style: none; font-size: 12px; }}
  .link-list li {{ padding: 5px 8px; background: var(--bg); border-radius: 5px; margin-bottom: 4px; cursor: pointer; word-break: break-all; }}
  .link-list li:hover {{ background: #334155; }}
  .link-list li.err {{ color: var(--danger); cursor: default; }}
  @media (max-width: 900px) {{ .main {{ grid-template-columns: 1fr; overflow-y: auto; }} body {{ overflow: auto; height: auto; }} .canvas-wrap {{ height: 420px; }} }}
</style>
</head>
<body>
<header>
  <div class="title">
    <h1>Website File & Connection Map</h1>
    <span id="rootLabel"></span>
  </div>
  <div class="stats" id="statsBar"></div>
  <div class="controls">
    <input type="text" id="searchBox" placeholder="Search file name...">
    <select id="filterType">
      <option value="all">All Files</option>
      <option value="page">HTML / PHP Pages</option>
      <option value="style">CSS Styles</option>
      <option value="script">JS Scripts</option>
      <option value="image">Images</option>
      <option value="orphan">Orphan (Unlinked)</option>
      <option value="broken">Has Broken Links</option>
    </select>
  </div>
</header>

<div class="main">
  <div class="sidebar" id="fileTree"></div>
  <div class="canvas-wrap">
    <canvas id="graphCanvas"></canvas>
    <div class="legend">
      <span><i class="dot" style="background:var(--page)"></i>Page</span>
      <span><i class="dot" style="background:var(--style)"></i>CSS</span>
      <span><i class="dot" style="background:var(--script)"></i>JS</span>
      <span><i class="dot" style="background:var(--image)"></i>Image</span>
      <span><i class="dot" style="background:var(--other)"></i>Other</span>
    </div>
  </div>
  <div class="inspector" id="inspector">
    <p style="color:var(--muted);font-size:13px;">Kisi bhi file par click karein uske incoming aur outgoing connections dekhne ke liye.</p>
  </div>
</div>

<script>
const DATA = {data_payload};
const COLORS = {{ page: '#38bdf8', style: '#a78bfa', script: '#facc15', image: '#4ade80', font: '#f472b6', other: '#94a3b8' }};

document.getElementById('rootLabel').textContent = 'Folder: ' + DATA.root;
const s = DATA.stats;
document.getElementById('statsBar').innerHTML = `
  <div class="stat-box"><b>${{s.total_files}}</b>Total Files</div>
  <div class="stat-box"><b>${{s.total_connections}}</b>Connections</div>
  <div class="stat-box"><b>${{s.total_size_kb}} KB</b>Total Size</div>
  <div class="stat-box warn"><b>${{s.orphan_files}}</b>Unlinked Files</div>
  <div class="stat-box warn"><b>${{s.broken_links}}</b>Broken Links</div>
`;

let selectedId = DATA.nodes[0]?.id || null;
let filteredNodes = [...DATA.nodes];

// Position nodes in a neat grouped circular/grid layout
function layoutNodes() {{
  const groups = {{}};
  DATA.nodes.forEach(n => (groups[n.folder] = groups[n.folder] || []).push(n));
  const folders = Object.keys(groups);
  const cols = Math.ceil(Math.sqrt(folders.length));
  folders.forEach((f, idx) => {{
    const gx = (idx % cols) * 380 + 220;
    const gy = Math.floor(idx / cols) * 320 + 180;
    const list = groups[f];
    list.forEach((n, i) => {{
      const angle = (i / Math.max(list.length, 1)) * Math.PI * 2;
      const radius = Math.min(120, 28 + list.length * 9);
      n.x = gx + Math.cos(angle) * radius;
      n.y = gy + Math.sin(angle) * radius;
    }});
  }});
}}
layoutNodes();

function renderTree() {{
  const q = document.getElementById('searchBox').value.toLowerCase();
  const type = document.getElementById('filterType').value;
  filteredNodes = DATA.nodes.filter(n => {{
    const matchText = n.id.toLowerCase().includes(q);
    if (!matchText) return false;
    if (type === 'all') return true;
    if (type === 'orphan') return n.is_orphan;
    if (type === 'broken') return n.broken_count > 0;
    return n.category === type;
  }});

  const byFolder = {{}};
  filteredNodes.forEach(n => (byFolder[n.folder] = byFolder[n.folder] || []).push(n));

  const container = document.getElementById('fileTree');
  container.innerHTML = '';
  Object.keys(byFolder).sort().forEach(folder => {{
    const div = document.createElement('div');
    div.className = 'folder-group';
    div.innerHTML = `<div class="folder-title">📁 ${{folder}} (${{byFolder[folder].length}})</div>`;
    byFolder[folder].forEach(n => {{
      const item = document.createElement('div');
      item.className = 'file-item' + (n.id === selectedId ? ' active' : '');
      item.innerHTML = `
        <span style="display:flex;align-items:center;gap:7px;overflow:hidden;">
          <i class="dot" style="background:${{COLORS[n.category]}}"></i>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${{n.label}}</span>
        </span>
        <span style="display:flex;gap:4px;">
          ${{n.broken_count ? `<span class="badge broken">!${{n.broken_count}}</span>` : ''}}
          ${{n.is_orphan ? `<span class="badge orphan">0 in</span>` : `<span class="badge">${{n.in_count}} in</span>`}}
        </span>
      `;
      item.onclick = () => selectNode(n.id);
      div.appendChild(item);
    }});
    container.appendChild(div);
  }});
  draw();
}}

function selectNode(id) {{
  selectedId = id;
  const n = DATA.nodes.find(x => x.id === id);
  if (!n) return;
  const insp = document.getElementById('inspector');
  insp.innerHTML = `
    <h2>${{n.id}}</h2>
    <div class="meta">Folder: <b>${{n.folder}}</b> • Type: <b>${{n.category.toUpperCase()}}</b> • Size: <b>${{n.size_kb}} KB</b></div>
    ${{n.broken_links.length ? `
      <div class="section-h" style="color:var(--danger)">⚠️ Broken Links (${{n.broken_links.length}})</div>
      <ul class="link-list">${{n.broken_links.map(l => `<li class="err">${{l}}</li>`).join('')}}</ul>
    ` : ''}}
    <div class="section-h">➡️ Connects To (${{n.links_to.length}})</div>
    <ul class="link-list">${{n.links_to.length ? n.links_to.map(l => `<li onclick="selectNode('${{l}}')">${{l}}</li>`).join('') : '<li style="cursor:default;color:var(--muted)">Koi outgoing link nahi</li>'}}</ul>
    <div class="section-h">⬅️ Used / Linked By (${{n.linked_from.length}})</div>
    <ul class="link-list">${{n.linked_from.length ? n.linked_from.map(l => `<li onclick="selectNode('${{l}}')">${{l}}</li>`).join('') : '<li style="cursor:default;color:var(--muted)">Kisi file ne link nahi kiya (Orphan)</li>'}}</ul>
  `;
  renderTree();
}}

// Interactive Canvas Graph
const canvas = document.getElementById('graphCanvas');
const ctx = canvas.getContext('2d');
let cam = {{ x: 40, y: 40, zoom: 0.9 }};
let dragging = false, dragNode = null, lastMouse = {{ x: 0, y: 0 }};

function resize() {{
  canvas.width = canvas.parentElement.clientWidth;
  canvas.height = canvas.parentElement.clientHeight;
  draw();
}}
window.addEventListener('resize', resize);

function toWorld(sx, sy) {{
  return {{ x: (sx - cam.x) / cam.zoom, y: (sy - cam.y) / cam.zoom }};
}}

function draw() {{
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.translate(cam.x, cam.y);
  ctx.scale(cam.zoom, cam.zoom);

  const visibleSet = new Set(filteredNodes.map(n => n.id));
  const nodeMap = Object.fromEntries(DATA.nodes.map(n => [n.id, n]));

  // Draw edges
  DATA.edges.forEach(e => {{
    if (!visibleSet.has(e.from) || !visibleSet.has(e.to)) return;
    const a = nodeMap[e.from], b = nodeMap[e.to];
    const isHighlighted = (e.from === selectedId || e.to === selectedId);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = isHighlighted ? (e.from === selectedId ? '#38bdf8' : '#4ade80') : 'rgba(148,163,184,0.16)';
    ctx.lineWidth = isHighlighted ? 2 : 1;
    ctx.stroke();
  }});

  // Draw nodes
  filteredNodes.forEach(n => {{
    const isSel = n.id === selectedId;
    const r = isSel ? 9 : 6;
    ctx.beginPath();
    ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fillStyle = COLORS[n.category];
    ctx.fill();
    if (isSel || n.broken_count > 0) {{
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = isSel ? '#ffffff' : '#f87171';
      ctx.stroke();
    }}
    ctx.fillStyle = isSel ? '#ffffff' : '#cbd5e1';
    ctx.font = isSel ? 'bold 12px sans-serif' : '11px sans-serif';
    ctx.fillText(n.label, n.x + r + 5, n.y + 4);
  }});
  ctx.restore();
}}

canvas.addEventListener('mousedown', e => {{
  const rect = canvas.getBoundingClientRect();
  const w = toWorld(e.clientX - rect.left, e.clientY - rect.top);
  dragNode = filteredNodes.find(n => Math.hypot(n.x - w.x, n.y - w.y) < 14);
  if (dragNode) {{
    selectNode(dragNode.id);
  }} else {{
    dragging = true;
  }}
  lastMouse = {{ x: e.clientX, y: e.clientY }};
}});

window.addEventListener('mousemove', e => {{
  if (dragNode) {{
    dragNode.x += (e.clientX - lastMouse.x) / cam.zoom;
    dragNode.y += (e.clientY - lastMouse.y) / cam.zoom;
    draw();
  }} else if (dragging) {{
    cam.x += e.clientX - lastMouse.x;
    cam.y += e.clientY - lastMouse.y;
    draw();
  }}
  lastMouse = {{ x: e.clientX, y: e.clientY }};
}});

window.addEventListener('mouseup', () => {{ dragging = false; dragNode = null; }});
canvas.addEventListener('wheel', e => {{
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 0.9;
  cam.zoom = Math.min(3, Math.max(0.25, cam.zoom * factor));
  draw();
}}, {{ passive: false }});

document.getElementById('searchBox').addEventListener('input', renderTree);
document.getElementById('filterType').addEventListener('change', renderTree);

resize();
if (selectedId) selectNode(selectedId);
else renderTree();
</script>
</body>
</html>
"""
    with open(output_file, 'w', encoding='utf-8') as f:
        f.write(html_template)

    print(f"\n✅ Website Map ban gaya hai: {os.path.abspath(output_file)}")
    print(f"📊 Total Files: {total_files} | Connections: {len(edges)} | Unlinked (Orphan): {len(orphans)} | Broken Links: {broken_count}")

if __name__ == '__main__':
    current_dir = os.getcwd()
    print(f"Scanning website folder: {current_dir} ...")
    data = scan_website(current_dir)
    generate_html_report(data, os.path.basename(current_dir))
