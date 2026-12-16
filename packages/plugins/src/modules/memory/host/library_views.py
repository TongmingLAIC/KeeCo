"""Read-only views of the personal profile served by the managed LinkeeMem process."""

from contextlib import closing
import json
import sqlite3

from jsonschema import Draft202012Validator
from linkeemem.auth import current_auth
from linkeemem.engine.capabilities.graph.service import build_graph_service
from linkeemem.engine.mcp import load_settings
from linkeemem.engine.operations import OperationStore
from linkeemem.memory_port import _public_hit


def graph_overview(settings, operation_id):
    _, revision, mode = OperationStore(settings).load(operation_id)
    if revision or mode != "read":
        raise ValueError("The graph overview requires a live read operation")
    store = build_graph_service(settings).store
    graph = store._g
    ids = sorted(graph, key=lambda node: (-graph.degree(node), node))[:300]
    retained = set(ids)
    nodes = [
        {
            "id": node,
            "label": str(graph.nodes[node].get("label") or node),
            "type": str(graph.nodes[node].get("type") or "entity"),
        }
        for node in ids
    ]
    edges = []
    for source, target, data in graph.edges(data=True):
        if source in retained and target in retained:
            edges.append(
                {
                    "source": source,
                    "target": target,
                    "relation": data["relation"],
                    "weight": data.get("weight", 1),
                }
            )
            if len(edges) == 1500:
                break
    schema = store.schema()
    return {
        **schema,
        "graph": {
            "nodes": nodes,
            "edges": edges,
            "truncated": len(nodes) < schema["nodes"] or len(edges) < schema["edges"],
        },
    }


def memory_list(settings, limit=20, offset=0):
    database = settings.data.storage_dir / "memory.db"
    if not database.is_file():
        return {"total": 0, "results": []}
    # A library list has no conversation binding, so session-scoped or archived rows stay private.
    where = "WHERE status='active' AND (scope='global' OR (scope='profile' AND profile=?))"
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        columns = {row[1] for row in db.execute("PRAGMA table_info(memory_v2)")}
        if not columns:
            return {"total": 0, "results": []}
        (total,) = db.execute(
            "SELECT COUNT(*) FROM memory_v2 " + where, (settings.data.profile,)
        ).fetchone()
        event_time = "occurred_at" if "occurred_at" in columns else "created_at"
        rows = db.execute(
            "SELECT id, kind, content, metadata, created_at, "
            + event_time
            + " FROM memory_v2 "
            + where
            + " ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
            (settings.data.profile, limit, offset),
        )
        results = []
        for item_id, kind, content, raw_meta, created, occurred in rows:
            try:
                metadata = json.loads(raw_meta or "{}")
            except (ValueError, TypeError):
                metadata = {}
            hit = _public_hit(
                {
                    "id": item_id,
                    "kind": kind,
                    "content": content,
                    "metadata": metadata,
                    "created_at": created,
                    "occurred_at": occurred,
                }
            )
            results.append(
                {
                    key: hit[key]
                    for key in (
                        "id",
                        "kind",
                        "content",
                        "person",
                        "layer",
                        "agent",
                        "createdAt",
                        "occurredAt",
                    )
                }
            )
    return {"total": total, "results": results}


class LibraryBrowserServer:
    def __init__(self, server):
        self.server = server
        self.tools = {
            "graph_overview": {
                "description": "Read the entities and directed relationships in the current library.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {"operation_id": {"type": "string"}},
                    "required": ["operation_id"],
                },
            },
            "memory_list": {
                "description": "Page through active library memories in write order.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20},
                        "offset": {"type": "integer", "minimum": 0},
                    },
                },
            },
        }

    def tool_definitions(self):
        tools = self.server.tool_definitions()
        if current_auth.get() is None:
            tools.extend(
                {"name": name, **spec, "annotations": {"readOnlyHint": True}}
                for name, spec in self.tools.items()
            )
        return tools

    def call_tool(self, name, arguments, caller="agent"):
        if name not in self.tools:
            return self.server.call_tool(name, arguments, caller)
        # This adapter is bound to the per-owner child and its transport token.
        # A team bearer requires upstream per-member visibility checks.
        if current_auth.get() is not None:
            raise PermissionError("This view is only available on the managed personal library")
        Draft202012Validator(self.tools[name]["inputSchema"]).validate(arguments)
        settings = load_settings(self.server.profile)
        if name == "graph_overview":
            return graph_overview(settings, **arguments)
        return memory_list(settings, **arguments)
