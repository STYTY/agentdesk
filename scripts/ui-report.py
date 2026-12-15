"""Convert verify-ui AUDIT output into a text-free geometry inventory and fail on defects."""
import csv
import json
import sys
from pathlib import Path

source = Path(sys.argv[1])
rows = json.loads(source.read_text(encoding="utf-8"))
assert len(rows) == 30, "缺少页面"
problems = 0
count = 0
with Path(sys.argv[2]).open("w", encoding="utf-8-sig", newline="") as f:
    table = csv.writer(f,lineterminator="\n")
    table.writerow(["页面", "窗口宽", "窗口高", "序号", "元素与样式类", "X", "Y", "宽", "高", "字号", "字重", "行高", "几何检查"])
    for page in rows:
        overlaps = len(page["overlaps"])
        problems += overlaps
        cuts = 0
        for index, e in enumerate(page["details"], 1):
            count += 1
            status = "通过"
            if e["outside"] or e["tall"] or (e["clipped"] and not e["ellipsis"]):
                status = "复查"
                problems += 1
            elif e["clipped"]:
                status = "省略显示"
                cuts += 1
            table.writerow([page["key"], page["w"], page["h"], index, e["node"], e["x"], e["y"],
                            e["w"], e["h"], e["font"], e["weight"], e["line"], status])
        print(page["key"], page["w"], len(page["details"]), "ellipsis", cuts, "overlap", overlaps)
print("elements", count, "problems", problems)
if problems:
    sys.exit(1)
