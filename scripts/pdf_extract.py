#!/usr/bin/env python3
import json, sys
import pymupdf

path = sys.argv[1]
max_chars = int(sys.argv[2]) if len(sys.argv) > 2 else 8000
doc = pymupdf.open(path)
parts = []
for page in doc:
    parts.append(page.get_text("text"))
text = "\n".join(parts)
text = "\n".join(line.rstrip() for line in text.splitlines() if line.strip())
print(json.dumps({
    "pages": doc.page_count,
    "chars": len(text),
    "text": text[:max_chars],
}, ensure_ascii=False))
