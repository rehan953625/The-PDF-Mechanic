import xml.etree.ElementTree as ET
import urllib.request
import json

DOMAIN = "thepdfmechanic.com"
API_KEY = "05b7e566002c496aa5fa562e25676ffe"
SITEMAP_FILE = "sitemap.xml"

def get_urls_from_sitemap(file_path):
    tree = ET.parse(file_path)
    root = tree.getroot()
    urls = [elem.text.strip() for elem in root.iter() if elem.tag.endswith('loc')]
    return urls

def submit_to_indexnow(urls):
    if not urls:
        print("Sitemap mein koi URL nahi mila.")
        return

    endpoint = "https://api.indexnow.org/indexnow"
    payload = {
        "host": DOMAIN,
        "key": API_KEY,
        "keyLocation": f"https://{DOMAIN}/{API_KEY}.txt",
        "urlList": urls
    }

    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        endpoint, 
        data=data, 
        headers={"Content-Type": "application/json; charset=utf-8"}
    )

    try:
        with urllib.request.urlopen(req) as response:
            print(f"Success! Status Code: {response.status} - {len(urls)} URLs Bing ko bhej diye gaye hain.")
    except Exception as e:
        print(f"Error aaya hai: {e}")

if __name__ == "__main__":
    all_urls = get_urls_from_sitemap(SITEMAP_FILE)
    print(f"Total {len(all_urls)} URLs mile hain...")
    submit_to_indexnow(all_urls)