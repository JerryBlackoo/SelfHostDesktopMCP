"""Summarize aligned samples. Subtract nested durations only, never clocks on different hosts."""
import argparse
import collections
import fileinput
import json
import math
import re


def dist(values):
    values = sorted(values)
    return dict(n=len(values), **{f"p{p}": round(values[math.ceil(len(values)*p/100)-1], 3)
                                 for p in (50, 95, 99) if values})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace-id", action="append", default=[], help="Filter by exact 32-character trace ID")
    parser.add_argument("files", nargs="*", help="Sanitized JSONL files; defaults to stdin")
    args = parser.parse_args()
    if any(not re.fullmatch("[a-f0-9]{32}", key) for key in args.trace_id):
        parser.error("Invalid trace ID")
    selected = set(args.trace_id)
    by_kind = collections.defaultdict(lambda: collections.defaultdict(list))
    counts, rpc = collections.Counter(), collections.Counter()
    samples = collections.defaultdict(list)
    rows, bad, duplicates = {}, 0, set()
    for line in fileinput.input(files=args.files or ("-",)):
        try:
            row = json.loads(line)
        except ValueError:
            bad += 1
            continue
        if not isinstance(row, dict):
            continue
        tag, key = row.get("type"), row.get("trace_id")
        if tag not in ("mcp_client", "mcp_http", "mcp_edge"):
            continue
        if selected and key not in selected:
            continue
        counts[tag] += 1
        if tag == "mcp_http":
            rpc[row.get("rpc", "other")] += 1
        if tag == "mcp_client":
            for field in ["total_ms", "headers_ms", "tcp_rtt_ms", "tcp_rttvar_ms", "tls_ms", "dns_tcp_ms", "request_bytes", "response_bytes"]:
                if field in row:
                    samples[field].append(row[field])
                    kind = row.get("kind", "other")
                    mode = row.get("mode", "legacy")
                    if kind in ("health", "initialize", "initialized", "server/discover", "tools/list", "gateway_ping", "agent_ping", "delete") and mode in ("legacy", "stateless", "modern"):
                        key_kind = f"{mode}/{kind}/{'cold' if row.get('cold') else 'warm-run'}"
                        by_kind[key_kind][field].append(row[field])
        if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{32}", key):
            continue
        group = rows.setdefault(key, {})
        if tag in group:
            duplicates.add(key)
        group[tag] = row
    matched = 0
    for key, group in rows.items():
        if key in duplicates:
            continue
        c, g, e = (group.get(k) for k in ("mcp_client", "mcp_http", "mcp_edge"))
        if g and g.get("status") == 200 and not g.get("aborted"):
            for field in ["gateway_ms", "auth_ms", "body_ms", "session_ms", "rpc_ms", "serialization_ms", "audit_ms", "relay_ms"]:
                if field in g:
                    samples[field].append(g[field])
            a = g.get("agent", {})
            if "agent_ms" in a and "relay_ms" in g:
                samples["agent_ms"].append(a["agent_ms"])
                samples["relay_excluding_agent_ms"].append(g["relay_ms"] - a["agent_ms"])
            if "backend_ms" in a:
                samples["backend_ms"].append(a["backend_ms"])
        if c and e and g and c.get("status") == e.get("status") == g.get("status") == 200 and not g.get("aborted"):
            edge_ms = 1000 * float(e["total_s"])
            samples["edge_ms"].append(edge_ms)
            # Nginx rounds to ms. Retain negative residuals to reveal precision/overlap.
            samples["edge_minus_gateway_ms"].append(edge_ms - g["gateway_ms"])
            samples["caller_minus_edge_ms"].append(c["total_ms"] - edge_ms)
            matched += 1
    lookup = {}
    for key in sorted(selected):
        group = rows.get(key, {})
        lookup[key] = {
            "duplicate": key in duplicates,
            "missing_layers": [tag for tag in ("mcp_client", "mcp_edge", "mcp_http") if tag not in group],
            "layers": {
                tag: {k: v for k, v in row.items() if k in {
                    "status", "rpc", "kind", "request_id", "gateway_span_id", "relay_span_id",
                    "total_ms", "headers_ms", "gateway_ms", "body_ms", "auth_ms", "session_ms",
                    "rpc_ms", "serialization_ms", "relay_ms", "audit_ms", "total_s", "upstream_s",
                    "connect_s", "header_s", "request_bytes", "response_bytes", "connection_requests"}}
                for tag, row in group.items()
            }
        }
        if "mcp_http" in group:
            agent = group["mcp_http"].get("agent", {})
            lookup[key]["agent"] = {k: v for k, v in agent.items() if k in {
                "agent_ms", "backend_ms", "span_id", "parent_span_id"}}
    print(json.dumps(dict(counts=counts, rpc=rpc, non_json=bad, duplicate_ids=len(duplicates),
                          matched_200=matched, metrics={k: dist(v) for k, v in samples.items()},
                          by_kind={k: {f: dist(v) for f, v in fields.items()} for k, fields in sorted(by_kind.items())},
                          **({"lookup": lookup} if selected else {})), indent=2))


if __name__ == "__main__":
    main()
