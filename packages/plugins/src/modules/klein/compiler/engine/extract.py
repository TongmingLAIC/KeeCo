"""Analyze only authorized project files. Never execute project code or read build secrets."""

import json
import os
import re
import sys
from collections import Counter
from hashlib import sha256
from pathlib import Path

config = json.loads(sys.stdin.readline())
sys.path.insert(0, config["compiler"])
from fcompiler.frontend import SUFFIXES, EXCLUDED, MINIFIED, analyze_sources
from fcompiler.interfaces import compile_interfaces

project = Path(config["source"]).resolve(strict=True)
options = config["options"]
sources = {}
skipped = []
size = 0


def relative_path(name):
    path = Path(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name or not name:
        raise ValueError("Expected a project-relative source path")
    candidate = project / path
    if candidate.resolve() != candidate:
        raise ValueError("Source path must not traverse symlinks: " + name)
    return candidate


def included_directory(path):
    return not path.name.startswith(".") and path.name not in EXCLUDED and not path.is_symlink()


def budget_error():
    source_roots = list(dict.fromkeys(relative_path(name) for name in options["sourceRoots"]))
    if len(source_roots) > 1:
        candidates = [path for path in source_roots if path.is_dir()]
    else:
        candidates = [
            path for path in sorted(source_roots[0].iterdir())
            if included_directory(path) and path.is_dir()
        ]
    paths = [path.relative_to(project).as_posix() for path in candidates if path != project]
    choices = [name for name in paths if len(name) <= 512 and "\\" not in name][:12]
    if choices:
        return (
            "Source budget exceeded. Retry with a narrower sourceRoots selection, including "
            "the relevant directory and its needed local dependencies. Candidate directories: "
            + json.dumps(choices, ensure_ascii=False)
        )
    return "Source budget exceeded. No narrower source directory is available for this scan."


def add(path):
    global size
    name = path.relative_to(project).as_posix()
    if name in sources or path.is_symlink() or not path.is_file():
        return
    if MINIFIED.search(path.name):
        skipped.append({"path": name, "reason": "minified_library_file"})
        return
    length = path.stat().st_size
    if length > 2_000_000:
        skipped.append({"path": name, "reason": "file_size_limit"})
        return
    size += length
    if size > 30_000_000 or len(sources) >= 10000:
        sys.exit(budget_error())
    sources[name] = {
        "path": name,
        "text": path.read_text(encoding="utf8", errors="replace"),
    }


for name in options["sourceRoots"]:
    directory = relative_path(name)
    if not directory.is_dir():
        raise ValueError("Source directory missing: " + name)
    for root, dirs, files in os.walk(directory, followlinks=False):
        dirs[:] = sorted(d for d in dirs if included_directory(Path(root) / d))
        for filename in sorted(files):
            path = Path(root) / filename
            if not filename.startswith(".") and (
                path.suffix in SUFFIXES
                or filename in ("package.json", "jsconfig.json")
                or (filename.startswith("tsconfig") and path.suffix == ".json")
            ):
                add(path)
    parent = directory
    while parent.is_relative_to(project):
        for filename in ("package.json", "tsconfig.json", "jsconfig.json"):
            add(parent / filename)
        if parent == project:
            break
        parent = parent.parent


# Source locations are analysis results for the current project session only.
# Compiled packages carry the portable runtime contract.
def source_evidence(findings, limit=24):
    items = []
    seen = set()
    for evidence, fields in findings:
        path = evidence.get("path")
        line = evidence.get("start")
        if path not in sources or type(line) is not int or line < 1:
            continue
        if (path, line) in seen:
            continue
        seen.add((path, line))
        if len(items) == limit:
            return {"items": items, "truncated": True}
        lines = sources[path]["text"].splitlines()
        snippet = "\n".join(lines[max(0, line - 2):line + 1])[:2048]
        items.append({
            "kind": "source", "id": f"source-{len(items) + 1}", "path": path, "line": line,
            "text": snippet, "sha256": sha256(snippet.encode()).hexdigest(), **fields,
        })
    return {"items": items, "truncated": False}


query = options.get("query") or {}
compiler = options.get("compiler") or {}
targets = options.get("targets")


def matching_targets(method, path_text):
    path_text = re.sub(r"\$\{\s*([A-Za-z_$][\w$]*)\s*\}", r"{\1}", path_text)
    return list(dict.fromkeys(
        target["path"]
        for target in targets
        if method == target["method"]
        and re.search(
            r"""(?:^|['"`])""" + re.escape(target["path"]) + r"""(?:$|[?'"`\n])""", path_text
        )
    ))


def wanted(method, path_text, names):
    if targets is not None:
        return bool(matching_targets(method, path_text))
    if query.get("method") and method != query["method"]:
        return False
    if query.get("pathContains") and query["pathContains"] not in path_text:
        return False
    if query.get("nameContains") and not any(query["nameContains"] in n for n in names):
        return False
    return True


def literals(value):
    if isinstance(value, dict):
        if value.get("kind") == "literal" and isinstance(value.get("value"), str):
            yield value["value"]
        else:
            for item in value.values():
                yield from literals(item)
    elif isinstance(value, list):
        for item in value:
            yield from literals(item)


def interface_method(item):
    candidate = item.get("candidate") or {}
    return item["method"] or candidate.get("method_hint")


def interface_text(item):
    # Everything the compiler kept about the request line, so a site it could not resolve is
    # still found by a fragment of its path.
    parts = [item["path_template"] or ""]
    parts += [a for a in (item.get("candidate") or {}).get("arguments", []) if isinstance(a, str)]
    for variant in item["variants"]:
        parts += list(literals((variant.get("request") or {}).get("url")))
    return "\n".join(parts)


def route_map(name):
    path = relative_path(name)
    if not path.is_file() or path.stat().st_size > 4_000_000:
        raise ValueError("Invalid compiler route map: " + name)
    routes = json.loads(path.read_text(encoding="utf8").lstrip("\ufeff"))
    return routes["routes"] if isinstance(routes, dict) and "routes" in routes else routes


report = analyze_sources([sources[n] for n in sorted(sources)], inventory=True)
inventory, graph, catalog = compile_interfaces(
    report,
    origin=compiler.get("origin"),
    descriptor_base=compiler.get("descriptorBase"),
    route_map=(route_map(compiler["routeMap"]) if compiler.get("routeMap") else None),
)
tools = [
    t for t in catalog["tools"]
    if wanted(t["request"].get("method"), t["request"].get("path") or "", [t["name"]])
]
# The inventory keeps every request site with the reason it could not become a tool. Resolved
# endpoints come first; what follows is what the compiler stopped short of, with its raw material.
interfaces = sorted(
    (
        i for i in inventory["interfaces"]
        if wanted(
            interface_method(i),
            interface_text(i),
            i["tools"] + [str((i.get("candidate") or {}).get("callee"))],
        )
    ),
    key=lambda i: (
        i["path_template"] is None,
        i["status"] != "callable",
        i["path_template"] or "",
        interface_method(i) or "",
    ),
)
by_id = {item["id"]: item for item in inventory["interfaces"]}
offset = query.get("offset", options.get("offset", 0))
limit = max(1, min(int(query.get("limit", 24)), 48))


def endpoint(interface_id, tool):
    item = by_id.get(interface_id)
    if not item:
        return {"tool": tool}
    return {"tool": tool, "method": item["method"], "path": item["path_template"]}


# Without a query only resolved tool-to-tool flows are useful; with one, every flow that
# touches a matched interface explains how the task's requests depend on each other.
selected = {item["id"] for item in interfaces}
edges = [
    edge for edge in graph["edges"]
    if ((query or targets) and (edge.get("source_interface") in selected or edge.get("target_interface") in selected))
    or (not (query or targets) and edge.get("source_tool") and edge.get("target_tool"))
]


def interface_view(item):
    candidate = item.get("candidate") or {}
    view = {
        "id": item["id"],
        "status": item["status"],
        "method": interface_method(item),
        "path": item["path_template"],
        "evidence": {k: v for k, v in item["evidence"].items() if k in ("path", "start", "end")},
        "tools": item["tools"][:4],
        "blockers": item["blockers"][:3],
    }
    if item.get("covered_by"):
        view["coveredBy"] = item["covered_by"][:4]
    if targets is not None:
        view["matchedPaths"] = matching_targets(interface_method(item), interface_text(item))
    if candidate.get("kind") == "call":
        # The compiler keeps the call as source text: the request line and the payload.
        view["call"] = {
            "callee": candidate.get("callee"),
            "arguments": [
                a[:200] for a in candidate.get("arguments", []) if isinstance(a, str)
            ][:3],
            "certainty": candidate.get("certainty"),
        }
    elif candidate:
        view["site"] = {"kind": candidate.get("kind"), "certainty": candidate.get("certainty")}
    elif item["variants"] and not item["tools"]:
        # A resolved request that could not be lowered; its literal parts still show the route.
        request = item["variants"][0].get("request") or {}
        method = request.get("method")
        view["request"] = {
            "transport": request.get("transport"),
            "method": method.get("value") if isinstance(method, dict) else None,
            "urlParts": [part[:120] for part in literals(request.get("url"))][:12],
            "encoding": request.get("encoding"),
        }
        view["variants"] = len(item["variants"])
    return view


def evidence_findings():
    if targets is not None:
        for tool in tools[:limit]:
            for evidence in tool.get("evidence", []):
                yield evidence, {"method": tool["request"]["method"], "status": "callable"}
    for entry in (interfaces[:limit] if targets is not None else inventory["interfaces"]):
        yield entry.get("evidence") or {}, {"method": entry.get("method"), "status": entry.get("status")}


reasons = Counter(reason for item in inventory["interfaces"] for reason in set(item["blockers"]))
print(json.dumps({
    "coverage": inventory["coverage"],
    "tools": tools[offset:offset + limit],
    "totalTools": len(tools),
    "nextOffset": offset + limit if len(tools) > offset + limit else None,
    "interfaces": [interface_view(i) for i in interfaces[offset:offset + limit]],
    "totalInterfaces": len(interfaces),
    "nextInterfaceOffset": offset + limit if len(interfaces) > offset + limit else None,
    "dependencies": [
        {
            "from": endpoint(edge.get("source_interface"), edge.get("source_tool")),
            "to": endpoint(edge.get("target_interface"), edge.get("target_tool")),
            "kind": edge["kind"],
            "certainty": edge["certainty"],
            "outputPointer": edge.get("tool_output_pointer"),
            "arguments": (edge.get("target_parameters") or [])[:8],
        }
        for edge in edges[:32]
    ],
    "totalDependencies": len(edges),
    "blockers": [{"reason": reason, "interfaces": count} for reason, count in reasons.most_common(8)],
    "skipped": skipped[:24],
    "sourceEvidence": source_evidence(evidence_findings(), limit=limit if targets is not None else 24),
}))
