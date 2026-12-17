"""Summarize aligned samples. Subtract nested durations only, never clocks on different hosts."""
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
    counts, rpc = collections.Counter(), collections.Counter()
    samples = collections.defaultdict(list)
    rows, bad, duplicates = {}, 0, set()
    for line in fileinput.input():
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
        counts[tag] += 1
        if tag == "mcp_http":
            rpc[row.get("rpc", "other")] += 1
        if tag == "mcp_client":
            for field in ["total_ms", "tcp_rtt_ms", "tcp_rttvar_ms", "tls_ms", "dns_tcp_ms"]:
                if field in row:
                    samples[field].append(row[field])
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
            for field in ["gateway_ms", "auth_ms", "session_ms", "audit_ms", "relay_ms"]:
                if field in g:
                    samples[field].append(g[field])
            a = g.get("agent", {})
            if "agent_ms" in a and "relay_ms" in g:
                samples["agent_ms"].append(a["agent_ms"])
                samples["relay_excluding_agent_ms"].append(g["relay_ms"] - a["agent_ms"])
            if "backend_ms" in a:
                samples["backend_ms"].append(a["backend_ms"])
        if c and e and g and c["status"] == e["status"] == g["status"] == 200 and not g["aborted"]:
            edge_ms = 1000 * float(e["total_s"])
            samples["edge_ms"].append(edge_ms)
            # Nginx rounds to ms. Retain negative residuals to reveal precision/overlap.
            samples["edge_minus_gateway_ms"].append(edge_ms - g["gateway_ms"])
            samples["caller_minus_edge_ms"].append(c["total_ms"] - edge_ms)
            matched += 1
    print(json.dumps(dict(counts=counts, rpc=rpc, non_json=bad, duplicate_ids=len(duplicates),
                          matched_200=matched, metrics={k: dist(v) for k, v in samples.items()}), indent=2))


if __name__ == "__main__":
    main()
